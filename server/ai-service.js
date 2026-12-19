import dns from "node:dns/promises";
import net from "node:net";

import { decryptSecret, encryptSecret, maskSecret } from "./crypto-utils.js";
import { beijingTodayKey, diffIsoDays, isValidIsoDay, shiftIsoDay } from "./date-utils.js";
import { getDbPool } from "./db.js";

export const AI_PROVIDER_PRESETS = {
  dashscope: {
    label: "阿里云百炼（通义千问）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen4-max",
    models: ["qwen4-max", "qwen3.8-max", "qwen3.7-plus", "qwen4-35b-a3b", "qwen3.8-flash", "qwen3.5-plus", "qwen-plus", "qwen-max", "deepseek-v4-pro"],
    modelHints: {
      "qwen4-max": "首推 · 智能体实测 100% 稳定旗舰",
      "qwen3.8-max": "旗舰 · 响应更快的多轮主力",
      "qwen3.7-plus": "均衡 · 经典主力版",
      "qwen4-35b-a3b": "极速轻量 · 适合简单单轮",
      "qwen3.8-flash": "低成本极速 · 适合简单单轮"
    }
  },
  deepseek: {
    label: "DeepSeek 官方",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"]
  },
  kimi: {
    label: "月之暗面 Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k2-0905-preview",
    models: ["kimi-k2-0905-preview", "moonshot-v1-32k", "moonshot-v1-8k"]
  },
  zhipu: {
    label: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4.5",
    models: ["glm-4.5", "glm-4-plus", "glm-4-flash"]
  },
  custom: {
    label: "自定义 OpenAI 兼容接口",
    baseUrl: "",
    defaultModel: "qwen4-max",
    models: []
  }
};

const AI_TIMEOUT_MS = 40000;
const MAX_CONCURRENT_AI_PER_USER = 4;
const activeAiCallsByUser = new Map();

const PRESET_ALLOWED_HOSTS = new Set(
  Object.values(AI_PROVIDER_PRESETS)
    .map((p) => {
      try {
        return p.baseUrl ? new URL(p.baseUrl).hostname.toLowerCase() : "";
      } catch {
        return "";
      }
    })
    .filter(Boolean)
);

function isPrivateOrBlockedIp(ip) {
  const raw = String(ip || "").trim().toLowerCase();
  if (!raw) return true;
  if (net.isIPv4(raw)) {
    const parts = raw.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT & Alibaba Cloud metadata 100.100.100.200
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (net.isIPv6(raw)) {
    const clean = raw.replace(/^::ffff:/, "");
    if (net.isIPv4(clean)) return isPrivateOrBlockedIp(clean);
    if (raw === "::" || raw === "::1") return true;
    if (raw.startsWith("fc") || raw.startsWith("fd")) return true; // Unique local
    if (raw.startsWith("fe8") || raw.startsWith("fe9") || raw.startsWith("fea") || raw.startsWith("feb")) return true; // Link-local
    if (raw.startsWith("ff")) return true; // Multicast
    return false;
  }
  return true;
}

export async function validateSafeAiBaseUrl(rawUrl, { resolveDns = true } = {}) {
  const value = String(rawUrl || "").trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw Object.assign(new Error("请填写合法的 API Base URL（以 https:// 开头）"), { code: "INVALID_AI_CONFIG" });
  }
  if (parsed.protocol !== "https:") {
    throw Object.assign(new Error("API Base URL 必须使用 https:// 加密协议"), { code: "INVALID_AI_CONFIG" });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error("API Base URL 不允许包含账号密码凭证"), { code: "INVALID_AI_CONFIG" });
  }
  if (parsed.port && parsed.port !== "443") {
    throw Object.assign(new Error("API Base URL 仅允许标准 HTTPS 443 端口"), { code: "INVALID_AI_CONFIG" });
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw Object.assign(new Error("API Base URL 不允许指向本机或内网域名"), { code: "INVALID_AI_CONFIG" });
  }
  if (net.isIP(hostname) && isPrivateOrBlockedIp(hostname)) {
    throw Object.assign(new Error("API Base URL 不允许指向内网或保留 IP 地址"), { code: "INVALID_AI_CONFIG" });
  }
  if (resolveDns && !PRESET_ALLOWED_HOSTS.has(hostname) && !net.isIP(hostname)) {
    let records;
    try {
      records = await dns.lookup(hostname, { all: true });
    } catch {
      throw Object.assign(new Error("无法解析该 API 域名，请检查拼写"), { code: "INVALID_AI_CONFIG" });
    }
    if (!records.length || records.some((r) => isPrivateOrBlockedIp(r.address))) {
      throw Object.assign(new Error("API Base URL 解析结果命中受限内网地址，已拒绝"), { code: "INVALID_AI_CONFIG" });
    }
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function sanitizeCategories(categories) {
  const fallback = ["日常任务", "紧急任务", "临时事项", "行政商务流程"];
  if (!Array.isArray(categories) || !categories.length) return fallback;
  const cleaned = categories
    .map((c) => String(c || "").replace(/[\r\n]+/g, " ").trim().slice(0, 40))
    .filter(Boolean);
  return cleaned.length ? [...new Set(cleaned)].slice(0, 30) : fallback;
}

export function pickDefaultCategory(categories, priority = "中") {
  const safeCategories = sanitizeCategories(categories);
  if (priority === "高") {
    const urgent = safeCategories.find((c) => c === "紧急任务") || safeCategories.find((c) => /紧急|加急/.test(c));
    if (urgent) return urgent;
  }
  const normal = safeCategories.find((c) => /日常|常规|普通|一般/.test(c));
  if (normal) return normal;
  const nonUrgent = safeCategories.find((c) => !/紧急|加急/.test(c));
  return nonUrgent || safeCategories[0] || "日常事务";
}

function resolveSafeTodayKey(todayKey) {
  const clean = String(todayKey || "").trim();
  return isValidIsoDay(clean) ? clean : beijingTodayKey();
}

export async function ensureAiSchema() {
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      setting_key VARCHAR(64) NOT NULL PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_by INT UNSIGNED NULL DEFAULT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_usage_logs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id INT UNSIGNED NOT NULL,
      feature VARCHAR(40) NOT NULL,
      model VARCHAR(80) NOT NULL DEFAULT '',
      prompt_tokens INT UNSIGNED NOT NULL DEFAULT 0,
      completion_tokens INT UNSIGNED NOT NULL DEFAULT 0,
      duration_ms INT UNSIGNED NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT 'ok',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ai_usage_user_time (user_id, created_at),
      INDEX idx_ai_usage_created (created_at),
      CONSTRAINT fk_ai_usage_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_conversations (
      id VARCHAR(40) NOT NULL PRIMARY KEY,
      user_id INT UNSIGNED NOT NULL,
      title VARCHAR(120) NOT NULL DEFAULT '新会话',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_ai_conv_user_updated (user_id, updated_at),
      CONSTRAINT fk_ai_conv_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_messages (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      conversation_id VARCHAR(40) NOT NULL,
      user_id INT UNSIGNED NOT NULL,
      role VARCHAR(16) NOT NULL,
      content MEDIUMTEXT NOT NULL,
      tool_steps_json MEDIUMTEXT NULL,
      proposals_json MEDIUMTEXT NULL,
      model VARCHAR(80) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ai_msg_conv (conversation_id, id),
      CONSTRAINT fk_ai_msg_conv FOREIGN KEY (conversation_id) REFERENCES ai_conversations(id) ON DELETE CASCADE,
      CONSTRAINT fk_ai_msg_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

async function readSettingsMap(keys) {
  const pool = getDbPool();
  const [rows] = await pool.query(
    "SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN (?)",
    [keys]
  );
  return new Map(rows.map((r) => [r.setting_key, r.setting_value]));
}

async function upsertSetting(key, value, userId) {
  const pool = getDbPool();
  await pool.query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_by)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
    [key, String(value ?? ""), userId || null]
  );
}

export async function loadAiRuntimeConfig() {
  const keys = ["ai_provider", "ai_base_url", "ai_model", "ai_api_key_enc", "ai_enabled", "ai_hourly_limit"];
  const map = await readSettingsMap(keys);

  const envApiKey = String(process.env.AI_API_KEY || process.env.DASHSCOPE_API_KEY || "").trim();
  const dbApiKey = decryptSecret(map.get("ai_api_key_enc") || "");

  const provider = map.get("ai_provider") || process.env.AI_PROVIDER || "dashscope";
  const preset = AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.dashscope;
  const baseUrl = (map.get("ai_base_url") || process.env.AI_BASE_URL || preset.baseUrl || "").replace(/\/+$/, "");

  // Security: only allow .env fallback key when targeting the trusted env/dashscope origin,
  // never transmit process.env.DASHSCOPE_API_KEY to a custom or switched provider host.
  const envAllowedOrigin = (() => {
    try {
      const envUrl = process.env.AI_BASE_URL || AI_PROVIDER_PRESETS[process.env.AI_PROVIDER || "dashscope"]?.baseUrl || AI_PROVIDER_PRESETS.dashscope.baseUrl;
      return new URL(envUrl).origin;
    } catch {
      return "";
    }
  })();
  const currentOrigin = (() => {
    try {
      return baseUrl ? new URL(baseUrl).origin : "";
    } catch {
      return "";
    }
  })();
  const canUseEnvKey = Boolean(envApiKey && provider !== "custom" && currentOrigin && currentOrigin === envAllowedOrigin);
  const apiKey = dbApiKey || (canUseEnvKey ? envApiKey : "");
  const keySource = dbApiKey ? "db" : (canUseEnvKey ? "env" : "none");
  const model = map.get("ai_model") || process.env.AI_MODEL || preset.defaultModel || "qwen3.7-plus";
  const enabledSetting = map.get("ai_enabled");
  const enabled = enabledSetting === undefined ? Boolean(apiKey) : enabledSetting === "true";

  return {
    provider,
    baseUrl,
    model,
    apiKey,
    keySource,
    enabled,
    configured: Boolean(apiKey && baseUrl && model),
    unlimited: true
  };
}

export async function saveAiConfig(actorUserId, payload = {}) {
  const current = await loadAiRuntimeConfig();
  const provider = Object.hasOwn(AI_PROVIDER_PRESETS, payload.provider) ? payload.provider : "dashscope";
  const preset = AI_PROVIDER_PRESETS[provider];

  // For preset providers, enforce preset baseUrl so callers cannot redirect preset keys to arbitrary hosts.
  const rawBaseUrl = provider === "custom" ? String(payload.baseUrl || "").trim() : preset.baseUrl;
  const baseUrl = await validateSafeAiBaseUrl(rawBaseUrl, { resolveDns: provider === "custom" });

  const model = String(payload.model || preset.defaultModel || "qwen3.7-plus").replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  if (!model) throw Object.assign(new Error("请填写模型名称（如 qwen3.7-plus）"), { code: "INVALID_AI_CONFIG" });

  const hostChanged = (() => {
    try {
      return new URL(baseUrl).origin !== new URL(current.baseUrl || preset.baseUrl).origin;
    } catch {
      return baseUrl !== current.baseUrl;
    }
  })();
  const suppliedApiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";

  // Prevent SSRF/key-exfiltration: never silently reuse an existing DB or .env API key against a newly changed host
  if (hostChanged && !suppliedApiKey && !payload.clearApiKey) {
    throw Object.assign(
      new Error("切换接口地址或服务商时，为防止密钥泄露，请重新填写对应的新 API Key"),
      { code: "INVALID_AI_CONFIG" }
    );
  }

  const enabled = payload.enabled === false ? "false" : "true";

  await upsertSetting("ai_provider", provider, actorUserId);
  await upsertSetting("ai_base_url", baseUrl, actorUserId);
  await upsertSetting("ai_model", model, actorUserId);
  await upsertSetting("ai_enabled", enabled, actorUserId);

  if (payload.clearApiKey) {
    await upsertSetting("ai_api_key_enc", "", actorUserId);
  } else if (suppliedApiKey) {
    await upsertSetting("ai_api_key_enc", encryptSecret(suppliedApiKey), actorUserId);
  }

  return getAdminAiConfigView();
}

export async function listProviderModels() {
  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured) {
    throw Object.assign(new Error("请先保存有效的 API Key 后再拉取线上模型列表"), { code: "AI_NOT_CONFIGURED" });
  }
  const safeBaseUrl = await validateSafeAiBaseUrl(cfg.baseUrl, { resolveDns: cfg.provider === "custom" });
  let response;
  try {
    response = await fetch(`${safeBaseUrl}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`
      },
      redirect: "error",
      signal: AbortSignal.timeout(15000)
    });
  } catch {
    throw Object.assign(new Error("拉取模型列表超时或网络异常"), { code: "AI_UPSTREAM_ERROR" });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(`拉取模型列表失败（HTTP ${response.status}）`), { code: "AI_UPSTREAM_ERROR" });
  }
  const rawList = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
  const ids = [...new Set(
    rawList
      .map((item) => String(item?.id || item?.name || "").trim())
      .filter((id) => id && !/embedding|rerank|tts|asr|audio|speech|livetranslate|realtime|s2s|character|ocr|gui|caption|deep-research|deep-search|wanx|wan\d|image|video|vl-ocr|stable-diffusion|flux/i.test(id))
  )].sort((a, b) => a.localeCompare(b));
  return { models: ids.slice(0, 80) };
}

export async function getAdminAiConfigView() {
  const cfg = await loadAiRuntimeConfig();
  const pool = getDbPool();
  const [summaryRows] = await pool.query(`
    SELECT COUNT(*) AS total_calls,
           COUNT(DISTINCT user_id) AS active_users,
           COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens
      FROM ai_usage_logs
     WHERE created_at >= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 7 DAY)
       AND status = 'ok'
  `);
  const [byFeatureRows] = await pool.query(`
    SELECT feature, COUNT(*) AS calls
      FROM ai_usage_logs
     WHERE created_at >= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 7 DAY)
       AND status = 'ok'
     GROUP BY feature
     ORDER BY calls DESC
  `);

  return {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    enabled: cfg.enabled,
    configured: cfg.configured,
    keySource: cfg.keySource,
    apiKeyMasked: maskSecret(cfg.apiKey, { prefix: 5, suffix: 4 }),
    unlimited: true,
    presets: AI_PROVIDER_PRESETS,
    usage7d: {
      totalCalls: Number(summaryRows[0]?.total_calls || 0),
      activeUsers: Number(summaryRows[0]?.active_users || 0),
      totalTokens: Number(summaryRows[0]?.total_tokens || 0),
      byFeature: byFeatureRows.map((r) => ({ feature: r.feature, calls: Number(r.calls) }))
    }
  };
}

export async function getUserAiStatus() {
  const cfg = await loadAiRuntimeConfig();
  return {
    available: Boolean(cfg.configured && cfg.enabled),
    configured: cfg.configured,
    enabled: cfg.enabled,
    provider: cfg.provider,
    providerLabel: AI_PROVIDER_PRESETS[cfg.provider]?.label || cfg.provider,
    model: cfg.model,
    unlimited: true
  };
}

export function normalizeAiText(raw, { stripMarkdown = false } = {}) {
  let text = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    // LLMs in JSON mode (notably Qwen) sometimes double-escape newlines as "\\n" or "\\\\n"
    .replace(/\\+r\\+n/g, "\n")
    .replace(/\\+n/g, "\n")
    .replace(/\\+t/g, "  ");

  if (stripMarkdown) {
    text = text
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/\*\*([^*\n]+)\*\*/g, "$1")
      .replace(/__([^_\n]+)__/g, "$1")
      .replace(/^[-*]\s+/gm, "· ");
  }

  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractCompletionMessageText(message) {
  const raw = message?.content;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part === "string" ? part : String(part?.text || part?.content || "")))
      .join("");
  }
  return "";
}

function tryParseBalancedJson(text) {
  let attempts = 0;
  for (let i = 0; i < text.length && attempts < 20; i += 1) {
    const opener = text[i];
    if (opener !== "{" && opener !== "[") continue;
    attempts += 1;
    const stack = [opener];
    let inString = false;
    let escaped = false;
    for (let j = i + 1; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === "\"") inString = false;
        continue;
      }
      if (ch === "\"") {
        inString = true;
      } else if (ch === "{" || ch === "[") {
        stack.push(ch);
      } else if (ch === "}" || ch === "]") {
        const expected = ch === "}" ? "{" : "[";
        if (stack[stack.length - 1] !== expected) break;
        stack.pop();
        if (stack.length === 0) {
          try {
            return JSON.parse(text.slice(i, j + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

export function extractJsonFromText(rawText) {
  const text = String(rawText || "")
    .replace(/^\uFEFF/, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Try fenced ```json ... ``` blocks first
    const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
    let match;
    while ((match = fenceRegex.exec(text)) !== null) {
      const inner = match[1].trim();
      if (!inner) continue;
      try {
        return JSON.parse(inner);
      } catch {
        // continue
      }
    }
    // Scan for the first valid balanced {...} or [...] JSON block
    const balanced = tryParseBalancedJson(text);
    if (balanced !== null) return balanced;

    const candidates = [
      [text.indexOf("{"), text.lastIndexOf("}")],
      [text.indexOf("["), text.lastIndexOf("]")]
    ].filter(([s, e]) => s >= 0 && e > s).sort((a, b) => a[0] - b[0]);

    for (const [start, end] of candidates) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        // continue
      }
    }
    return null;
  }
}

export function extractParsedTaskArray(parsed) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed.filter((item) => item && typeof item === "object");
  if (typeof parsed !== "object") return [];
  const listCandidates = [
    parsed.tasks,
    parsed.items,
    parsed.actionItems,
    parsed.todos,
    parsed.data?.tasks,
    parsed.data?.items,
    Array.isArray(parsed.data) ? parsed.data : null
  ];
  for (const candidate of listCandidates) {
    if (Array.isArray(candidate) && candidate.length) {
      return candidate.filter((item) => item && typeof item === "object");
    }
  }
  if (parsed.task && typeof parsed.task === "object" && !Array.isArray(parsed.task)) {
    return [parsed.task];
  }
  if (typeof parsed.name === "string" || typeof parsed.title === "string") {
    return [parsed];
  }
  return [];
}

export async function recordAiUsage({ userId, feature, model, promptTokens = 0, completionTokens = 0, durationMs = 0, status = "ok" }) {
  try {
    await getDbPool().query(
      `INSERT INTO ai_usage_logs (user_id, feature, model, prompt_tokens, completion_tokens, duration_ms, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [userId, feature, model, promptTokens, completionTokens, durationMs, status]
    );
  } catch (err) {
    console.warn("[ai] failed to record usage:", err?.message);
  }
}

async function callChatCompletion({ userId, feature, systemPrompt, userPrompt, expectJson = true, temperature = 0.25, maxTokens = 2000, bypassLimit = false }) {
  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured || !cfg.enabled) {
    throw Object.assign(new Error("AI 服务尚未配置或已关闭，请联系超级管理员在设置中心配置模型 API Key"), { code: "AI_NOT_CONFIGURED" });
  }

  // Re-validate baseUrl at call time (guards against DNS rebinding on custom endpoints)
  const safeBaseUrl = await validateSafeAiBaseUrl(cfg.baseUrl, { resolveDns: cfg.provider === "custom" });

  const inFlight = activeAiCallsByUser.get(userId) || 0;
  if (!bypassLimit && inFlight >= MAX_CONCURRENT_AI_PER_USER) {
    throw Object.assign(new Error("你有多个 AI 请求正在处理中，请稍候完成后再试"), { code: "AI_RATE_LIMITED" });
  }

  activeAiCallsByUser.set(userId, inFlight + 1);
  const started = Date.now();
  try {
    const isDashScope = /dashscope\.aliyuncs\.com/i.test(safeBaseUrl);
    const buildBody = ({ withDisableThinking, withResponseFormat }) => {
      const payload = {
        model: cfg.model,
        temperature,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ]
      };
      if (withResponseFormat) payload.response_format = { type: "json_object" };
      if (withDisableThinking) payload.enable_thinking = false;
      return payload;
    };

    const doRequest = (opts) => fetch(`${safeBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify(buildBody(opts)),
      redirect: "error",
      signal: AbortSignal.timeout(AI_TIMEOUT_MS)
    });

    let response;
    let usedDisableThinking = isDashScope;
    let usedResponseFormat = Boolean(expectJson);
    try {
      response = await doRequest({ withDisableThinking: usedDisableThinking, withResponseFormat: usedResponseFormat });
      if (response.status === 400 && (usedDisableThinking || usedResponseFormat)) {
        const probeData = await response.clone().text().catch(() => "");
        const dropThinking = usedDisableThinking && /enable_thinking|thinking|unknown|unsupported/i.test(probeData);
        const dropFormat = usedResponseFormat && /response_format|json_object|json mode|unsupported|invalid/i.test(probeData);
        if (dropThinking || dropFormat) {
          usedDisableThinking = dropThinking ? false : usedDisableThinking;
          usedResponseFormat = dropFormat ? false : usedResponseFormat;
          response = await doRequest({ withDisableThinking: usedDisableThinking, withResponseFormat: usedResponseFormat });
        }
      }
    } catch (error) {
      console.warn(`[ai] upstream network error feature=${feature}:`, error?.message || error);
      await recordAiUsage({ userId, feature, model: cfg.model, durationMs: Date.now() - started, status: "network_error" });
      throw Object.assign(new Error("AI 服务连接超时或网络异常，请稍后重试"), { code: "AI_UPSTREAM_ERROR" });
    }

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const durationMs = Date.now() - started;
      const rawMsg = data?.error?.message || data?.message || `HTTP ${response.status}`;
      console.warn(`[ai] upstream HTTP ${response.status} feature=${feature}:`, rawMsg);
      await recordAiUsage({ userId, feature, model: cfg.model, durationMs, status: `http_${response.status}` });
      const clientHint = response.status === 401 || response.status === 403
        ? "模型 API Key 无效或权限不足，请在设置中心核对"
        : response.status === 429
          ? "上游模型调用频率受限，请稍后重试"
          : `AI 模型服务暂时不可用（HTTP ${response.status}）`;
      throw Object.assign(new Error(clientHint), { code: "AI_UPSTREAM_ERROR" });
    }

    let message = data?.choices?.[0]?.message || {};
    let content = extractCompletionMessageText(message);
    let finishReason = String(data?.choices?.[0]?.finish_reason || "");
    let promptTokens = Number(data?.usage?.prompt_tokens || 0);
    let completionTokens = Number(data?.usage?.completion_tokens || 0);

    // Guard against upstream models returning empty content under response_format=json_object
    if (usedResponseFormat && !content.trim()) {
      console.warn(
        `[ai] empty content under json_object mode feature=${feature} model=${cfg.model} finish=${finishReason || "unknown"} hasReasoning=${Boolean(message?.reasoning_content)}; retrying without response_format`
      );
      try {
        const retryResp = await doRequest({ withDisableThinking: usedDisableThinking, withResponseFormat: false });
        const retryData = await retryResp.json().catch(() => ({}));
        if (retryResp.ok) {
          const retryMsg = retryData?.choices?.[0]?.message || {};
          const retryContent = extractCompletionMessageText(retryMsg);
          if (retryContent.trim()) {
            message = retryMsg;
            content = retryContent;
            finishReason = String(retryData?.choices?.[0]?.finish_reason || "");
          }
          promptTokens += Number(retryData?.usage?.prompt_tokens || 0);
          completionTokens += Number(retryData?.usage?.completion_tokens || 0);
        }
      } catch (retryErr) {
        console.warn(`[ai] json_object empty-content retry error feature=${feature}:`, retryErr?.message || retryErr);
      }
    }

    const durationMs = Date.now() - started;
    await recordAiUsage({ userId, feature, model: cfg.model, promptTokens, completionTokens, durationMs, status: "ok" });

    return { content, model: cfg.model, durationMs, promptTokens, completionTokens, finishReason };
  } finally {
    const cur = activeAiCallsByUser.get(userId) || 1;
    if (cur <= 1) activeAiCallsByUser.delete(userId);
    else activeAiCallsByUser.set(userId, cur - 1);
  }
}

export async function testAiConnection(actorUserId) {
  const result = await callChatCompletion({
    userId: actorUserId,
    feature: "test",
    systemPrompt: "You are a connectivity test. Reply with valid JSON: {\"ok\":true,\"reply\":\"连通正常\"}",
    userPrompt: "ping",
    expectJson: true,
    temperature: 0,
    bypassLimit: true
  });
  return {
    ok: true,
    model: result.model,
    durationMs: result.durationMs
  };
}

// ---- Local Chinese NLP fallback parser (works even without API key!) ----

function addDaysIso(dayKey, delta) {
  return shiftIsoDay(dayKey, delta) || dayKey;
}

const MENTION_STOP_RE = /[\s@,，。；;:：、()（）[\]【】「」『』{}<>《》"'“”‘’!?！？/—–·~]/;
const EMAIL_LOCAL_RE = /[A-Za-z0-9._+-]/;

function extractMentionMatches(text, mentionUsers = []) {
  const input = String(text || "");
  if (!input || !input.includes("@") || !Array.isArray(mentionUsers) || !mentionUsers.length) return [];

  const exactMap = new Map();
  const displayCounts = new Map();
  for (const u of mentionUsers) {
    const label = String(u?.displayName || u?.display_name || "").trim().toLowerCase();
    if (label) displayCounts.set(label, (displayCounts.get(label) || 0) + 1);
  }
  const chinesePrefixes = [];
  const seenPrefix = new Set();
  for (const u of mentionUsers) {
    const uname = String(u?.username || "").trim().toLowerCase();
    const label = String(u?.displayName || u?.display_name || "").trim();
    const labelLower = label.toLowerCase();
    if (uname) exactMap.set(uname, u);
    if (labelLower && displayCounts.get(labelLower) === 1) {
      exactMap.set(labelLower, u);
      if (/[\u4e00-\u9fff]/.test(label) && !seenPrefix.has(labelLower)) {
        seenPrefix.add(labelLower);
        chinesePrefixes.push({ name: labelLower, user: u });
      }
    }
  }
  chinesePrefixes.sort((a, b) => b.name.length - a.name.length);

  const matched = [];
  const seen = new Set();
  let i = 0;
  while (i < input.length) {
    if (input[i] === "@" && (i === 0 || !EMAIL_LOCAL_RE.test(input[i - 1]))) {
      let end = i + 1;
      while (end < input.length && !MENTION_STOP_RE.test(input[end])) end += 1;
      const token = input.slice(i + 1, end).toLowerCase();
      let user = token ? exactMap.get(token) : null;
      if (!user && token) {
        for (const entry of chinesePrefixes) {
          if (token.startsWith(entry.name)) {
            user = entry.user;
            break;
          }
        }
      }
      if (user) {
        const uid = user.id ?? user.username;
        if (!seen.has(uid)) {
          seen.add(uid);
          matched.push(user);
        }
      }
      i = end;
      continue;
    }
    i += 1;
  }
  return matched;
}

export function normalizeMentionTextToChinese(text, mentionUsers = []) {
  const input = String(text || "");
  if (!input || !input.includes("@") || !Array.isArray(mentionUsers) || !mentionUsers.length) return input;
  const displayCounts = new Map();
  for (const u of mentionUsers) {
    const label = String(u?.displayName || u?.display_name || "").trim().toLowerCase();
    if (label) displayCounts.set(label, (displayCounts.get(label) || 0) + 1);
  }
  const byUsername = new Map();
  for (const u of mentionUsers) {
    const uname = String(u?.username || "").trim().toLowerCase();
    const label = String(u?.displayName || u?.display_name || "").trim();
    // Only replace @username with @ChineseName when the Chinese displayName is unique
    if (uname && label && displayCounts.get(label.toLowerCase()) === 1) {
      byUsername.set(uname, label);
    }
  }
  if (!byUsername.size) return input;

  let out = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] === "@" && (i === 0 || !EMAIL_LOCAL_RE.test(input[i - 1]))) {
      let end = i + 1;
      while (end < input.length && !MENTION_STOP_RE.test(input[end])) end += 1;
      const token = input.slice(i + 1, end);
      const mapped = byUsername.get(token.toLowerCase());
      if (mapped) {
        out += `@${mapped}`;
        i = end;
        continue;
      }
    }
    out += input[i];
    i += 1;
  }
  return out;
}

function escapeRegExp(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function filterGroundedParticipants(participantsText, rawInput, mentionUsers = []) {
  const cleanParticipants = String(participantsText || "").trim();
  const raw = String(rawInput || "").trim();
  if (!cleanParticipants || !raw) return "";
  const tokens = cleanParticipants.match(/@[^\s@，,。；;、()（）【】[\]]+/g) || [];
  if (!tokens.length) return "";

  const users = Array.isArray(mentionUsers) ? mentionUsers : [];
  const rawLower = raw.toLowerCase();
  const kept = [];
  const seen = new Set();

  for (const token of tokens) {
    const label = token.slice(1).trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;

    const matchedUser = users.find((u) => {
      const d = String(u?.displayName || "").trim();
      const un = String(u?.username || "").trim();
      return (d && d.toLowerCase() === key) || (un && un.toLowerCase() === key);
    });

    let grounded = false;
    if (matchedUser) {
      const d = String(matchedUser.displayName || "").trim();
      const un = String(matchedUser.username || "").trim();
      if (d && raw.includes(d)) {
        grounded = true;
      } else if (un && new RegExp(`(^|[^a-z0-9_])${escapeRegExp(un.toLowerCase())}([^a-z0-9_]|$)`, "i").test(rawLower)) {
        grounded = true;
      } else if (d.length >= 3 && raw.includes(d.slice(1))) {
        grounded = true;
      } else if (d.length >= 2) {
        const surname = escapeRegExp(d[0]);
        if (new RegExp(`(${surname}(?:总|老师|姐|哥|部长|总监|经理|主任|同事)|(?:小|老)${surname})`).test(raw)) {
          grounded = true;
        }
      }
    } else if (raw.includes(label)) {
      grounded = true;
    }

    if (grounded) {
      seen.add(key);
      kept.push(token);
    }
  }
  return kept.join(" ");
}

export function inferCaptureKind(item, rawText = "") {
  if (item?.kind === "inbox" || item?.kind === "task") return item.kind;
  const text = String(rawText || item?.name || "").trim();
  if (item?.projectId !== null && item?.projectId !== undefined && Number.isFinite(Number(item.projectId))) return "task";
  if (item?.priority === "高") return "task";
  if (String(item?.participants || "").trim()) return "task";
  if (Array.isArray(item?.dailyPlans) && item.dailyPlans.length >= 2) return "task";
  if (Array.isArray(item?.checklist) && item.checklist.length >= 2) return "task";
  if (/项目|方案|交付|上线|评审|打样|采集|开发|设计|研发|撰写|编制|专项|招标|投标|推进|攻关/.test(text)) return "task";
  return "inbox";
}

function parseSingleNaturalLine(raw, { baseDay, by, bm, baseDow, safeCategories, projects, mentionUsers, displayCounts }) {
  let deadlineDate = "";
  let planDay = baseDay;

  if (/后天/.test(raw)) {
    deadlineDate = addDaysIso(baseDay, 2);
    planDay = deadlineDate;
  } else if (/明天/.test(raw)) {
    deadlineDate = addDaysIso(baseDay, 1);
    planDay = deadlineDate;
  } else if (/今天|今日/.test(raw)) {
    deadlineDate = baseDay;
    planDay = baseDay;
  } else {
    const weekMatch = raw.match(/(本|这|下)?周([一二三四五六日天])/);
    if (weekMatch) {
      const dowMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
      const targetDow = dowMap[weekMatch[2]];
      let diff = targetDow - baseDow;
      if (weekMatch[1] === "下") diff += 7;
      else if (diff < 0) diff += 7;
      deadlineDate = addDaysIso(baseDay, diff);
      planDay = deadlineDate;
    } else {
      const mdMatch = raw.match(/(\d{1,2})月(\d{1,2})[日号]?/);
      if (mdMatch) {
        const mNum = Number(mdMatch[1]);
        const dNum = Number(mdMatch[2]);
        const m = String(mNum).padStart(2, "0");
        const d = String(dNum).padStart(2, "0");
        let candidate = `${by}-${m}-${d}`;
        // If month/day is valid, handle Dec->Jan year rollover cleanly when month is far in the past
        if (isValidIsoDay(candidate)) {
          if (mNum < bm && bm - mNum >= 6 && isValidIsoDay(`${by + 1}-${m}-${d}`)) {
            candidate = `${by + 1}-${m}-${d}`;
          }
          deadlineDate = candidate;
          planDay = candidate;
        }
      }
    }
  }

  let priority = "中";
  if (/紧急|加急|立刻|马上|高优|重要|务必|P0|P1/i.test(raw)) priority = "高";
  else if (/低优|不急|有空|P3/i.test(raw)) priority = "低";

  let category = pickDefaultCategory(safeCategories, priority);
  if (priority === "高" && safeCategories.includes("紧急任务")) category = "紧急任务";
  else if (/审批|盖章|合同|报销|财务|发票|采购|行政|商务/.test(raw) && (safeCategories.includes("商务行政") || safeCategories.includes("行政商务流程"))) {
    category = safeCategories.includes("商务行政") ? "商务行政" : "行政商务流程";
  } else if (/临时|顺便|杂事|配合|协同/.test(raw) && (safeCategories.includes("临时协同") || safeCategories.includes("临时事项"))) {
    category = safeCategories.includes("临时协同") ? "临时协同" : "临时事项";
  } else if (/项目|方案|交付|上线|评审|打样|采集/.test(raw) && safeCategories.includes("项目推进")) {
    category = "项目推进";
  }

  let projectId = null;
  for (const p of projects) {
    if (p?.name && raw.includes(p.name)) {
      projectId = Number(p.id);
      break;
    }
  }

  const mentioned = extractMentionMatches(raw, mentionUsers).map((u) => {
    const dname = String(u.displayName || "").trim();
    const uname = String(u.username || "").trim();
    if (dname && displayCounts.get(dname.toLowerCase()) === 1) return `@${dname}`;
    return `@${uname || dname}`;
  });

  const cleanedTitle = raw
    .replace(/(本|这|下)?周[一二三四五六日天](前|之前|截止)?/g, "")
    .replace(/(今天|今日|明天|后天)(前|之前|截止)?/g, "")
    .replace(/\d{1,2}月\d{1,2}[日号]?(前|之前|截止)?/g, "")
    .replace(/(高优先级|高优|紧急|加急|低优先级|低优)/g, "")
    .replace(/[，,。；;]+/g, " ")
    .trim()
    .slice(0, 80) || raw.slice(0, 80);

  const participants = mentioned.join(" ");
  const draft = {
    name: cleanedTitle,
    category,
    projectId,
    priority,
    status: "进行中",
    deadlineMode: deadlineDate ? "date" : "none",
    deadlineDate,
    deadlineText: "",
    day: deadlineDate || planDay,
    responsible: "我",
    participants,
    description: raw.length > 60 ? raw : "",
    checklist: [],
    dailyPlans: [{ day: planDay, title: cleanedTitle, content: "" }]
  };
  return {
    ...draft,
    kind: inferCaptureKind(draft, raw)
  };
}

export function localParseNaturalInput({ text, todayKey, categories = ["日常任务"], projects = [], mentionUsers = [], fallbackReason = "unconfigured" }) {
  const raw = String(text || "").trim();
  const safeCategories = sanitizeCategories(categories);
  const baseDay = resolveSafeTodayKey(todayKey);
  const [by, bm, bd] = baseDay.split("-").map(Number);
  const utcDow = new Date(Date.UTC(by, bm - 1, bd)).getUTCDay();
  const baseDow = utcDow === 0 ? 7 : utcDow; // 1..7

  const displayCounts = new Map();
  for (const u of mentionUsers || []) {
    const d = String(u?.displayName || "").trim().toLowerCase();
    if (d) displayCounts.set(d, (displayCounts.get(d) || 0) + 1);
  }

  const ctx = { baseDay, by, bm, baseDow, safeCategories, projects, mentionUsers, displayCounts };
  const multiLines = raw
    .split(/\r?\n+/)
    .map((line) => line.replace(/^\s*(?:[-*•·☐☑✓]|\[\s?[xX]?\s?\]|\d+[.、)）])\s*/, "").trim())
    .filter(Boolean);

  const isParseFallback = fallbackReason === "parse_failed";

  if (multiLines.length >= 2) {
    const tasks = multiLines.slice(0, 10).map((line) => parseSingleNaturalLine(line, ctx));
    return {
      engine: "rules",
      summary: isParseFallback
        ? `已按本地规则拆分出 ${tasks.length} 项任务（模型本次返回格式异常，已自动兜底）`
        : `已按规则拆分出 ${tasks.length} 项任务（管理员在设置中心配置大模型后全员可用）`,
      tasks
    };
  }

  return {
    engine: "rules",
    summary: isParseFallback
      ? "已使用本地规则解析（模型本次返回格式异常，已自动兜底）"
      : "已使用本地智能语义规则解析（管理员在设置中心配置大模型 API Key 后全员可用）",
    tasks: [parseSingleNaturalLine(raw, ctx)]
  };
}

// ---- 1. Natural Language / Voice Quick Capture ----

function normalizeAiParsedTasks(rawTasks, { safeCategories, validProjectIds, mentionUsers, safeToday, cleanText = "" }) {
  return rawTasks.slice(0, 12).map((t) => {
    const rawDeadlineDate = isValidIsoDay(t?.deadlineDate) ? String(t.deadlineDate).trim() : "";
    const rawDay = isValidIsoDay(t?.day) ? String(t.day).trim() : "";
    const rawDeadlineText = String(t?.deadlineText || "").trim().slice(0, 60);
    let deadlineMode = ["none", "date", "text"].includes(t?.deadlineMode) ? t.deadlineMode : (rawDeadlineDate ? "date" : "none");
    if (deadlineMode === "date" && !rawDeadlineDate) deadlineMode = "none";
    if (deadlineMode === "text" && !rawDeadlineText) deadlineMode = "none";
    const priority = ["高", "中", "低"].includes(t?.priority) ? t.priority : "中";
    const rawTitle = String(t?.name || t?.title || "").trim();
    const rawParticipants = normalizeMentionTextToChinese(String(t?.participants || "").trim(), mentionUsers).slice(0, 200);
    const participants = cleanText
      ? filterGroundedParticipants(rawParticipants, cleanText, mentionUsers)
      : rawParticipants;
    const dailyPlans = Array.isArray(t?.dailyPlans)
      ? t.dailyPlans
          .filter((p) => p && (p.title || p.content))
          .slice(0, 10)
          .map((p) => ({
            day: isValidIsoDay(p.day) ? String(p.day).trim() : safeToday,
            title: normalizeMentionTextToChinese(normalizeAiText(p.title || p.content || ""), mentionUsers).slice(0, 100),
            content: normalizeMentionTextToChinese(normalizeAiText(p.content || ""), mentionUsers).slice(0, 300)
          }))
      : [];
    const effectiveDay = rawDay || (deadlineMode === "date" ? rawDeadlineDate : "") || dailyPlans[0]?.day || safeToday;
    const normalized = {
      name: normalizeMentionTextToChinese(rawTitle, mentionUsers).slice(0, 100),
      category: safeCategories.includes(t?.category) ? t.category : pickDefaultCategory(safeCategories, priority),
      projectId: validProjectIds.has(Number(t?.projectId)) ? Number(t.projectId) : null,
      priority,
      status: "进行中",
      deadlineMode,
      deadlineDate: deadlineMode === "date" ? rawDeadlineDate : "",
      deadlineText: deadlineMode === "text" ? rawDeadlineText : "",
      day: effectiveDay,
      responsible: normalizeMentionTextToChinese(String(t?.responsible || "我").trim(), mentionUsers).slice(0, 40),
      participants,
      description: normalizeMentionTextToChinese(normalizeAiText(t?.description || ""), mentionUsers).slice(0, 1000),
      checklist: Array.isArray(t?.checklist) ? t.checklist.map((s) => normalizeAiText(s || "")).filter(Boolean).slice(0, 10) : [],
      dailyPlans
    };
    const explicitKind = t?.kind === "inbox" || t?.kind === "task" ? t.kind : undefined;
    return {
      ...normalized,
      kind: inferCaptureKind({ ...normalized, kind: explicitKind }, normalized.name || cleanText)
    };
  }).filter((t) => t.name);
}

export async function aiParseNaturalInput(user, { text, todayKey, categories = [], projects = [], mentionUsers = [] }) {
  const cleanText = String(text || "").trim();
  if (!cleanText || cleanText.length > 4000) {
    throw Object.assign(new Error("请输入要解析的内容（不超过 4000 字）"), { code: "INVALID_INPUT" });
  }
  const safeToday = resolveSafeTodayKey(todayKey);
  const safeCategories = sanitizeCategories(categories);
  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured || !cfg.enabled) {
    return localParseNaturalInput({ text: cleanText, todayKey: safeToday, categories: safeCategories, projects, mentionUsers, fallbackReason: "unconfigured" });
  }

  const [ty, tm, td] = safeToday.split("-").map(Number);
  const weekdayName = ["日", "一", "二", "三", "四", "五", "六"][new Date(Date.UTC(ty, tm - 1, td)).getUTCDay()] || "";
  const systemPrompt = `你是专业高效的中文工作任务智能解析助手。
当前日期是 ${safeToday}（周${weekdayName}）。
可用分类列表：${JSON.stringify(safeCategories)}
可用项目组列表：${JSON.stringify((projects || []).slice(0, 40).map((p) => ({ id: p.id, name: String(p.name || "").slice(0, 60) })))}
可 @ 同事列表：${JSON.stringify((mentionUsers || []).slice(0, 60).map((u) => ({ username: u.username, name: u.displayName, dept: u.departmentName || "" })))}

请将用户输入的一句话、语音转写或安排拆解为结构化 JSON：
{
  "summary": "一句话概括解析结果",
  "tasks": [
    {
      "name": "清晰简洁的事项标题（不超过40字）",
      "kind": "inbox"|"task",
      "day": "YYYY-MM-DD（该事项发生的计划日期，未提及则填今天）",
      "category": "必须从可用分类列表选一项",
      "projectId": null或匹配到的项目组数字id,
      "priority": "高"|"中"|"低",
      "deadlineMode": "none"|"date"|"text",
      "deadlineDate": "YYYY-MM-DD或空字符串",
      "deadlineText": "仅当deadlineMode为text时填写",
      "responsible": "负责人姓名，未指定填 我",
      "participants": "仅当用户原文明确点名具体同事或写了 @ 时才转为 @中文姓名 空格分隔，严禁因提到部门名而自动 @ 部门成员，未点名具体同事时必须为空字符串",
      "description": "补充背景说明（可选）",
      "checklist": ["子步骤1", "子步骤2"],
      "dailyPlans": [
        { "day": "YYYY-MM-DD", "title": "当天具体动作", "content": "可选补充" }
      ]
    }
  ]
}
规则：
1. 准确换算相对时间（今天/明天/后天/本周五/下周三/月底等）为 YYYY-MM-DD。
2. 必须返回包含非空 tasks 数组的 JSON 对象，哪怕只有 1 条事项也要放在 tasks 数组中；如果包含多个独立事项，拆分成多条；如果是一个跨天任务配多天动作，拆成 1 条 task + 多条 dailyPlans。
3. 准确判断 kind：
   - "inbox"（临时待办）：单日可完成的轻量小事、随手提醒或单次沟通（如开会、打电话、发消息、寄快递、报销、盖章、约时间、确认一下等，不需要跨天跟进或拆步骤）。
   - "task"（正式任务）：需要跨天推进、有明确交付物/多步骤拆解、归属项目组、或高优/多人协同跟踪的工作任务。
4. 普通会议、沟通或常规事项优先选择日常类分类，仅在明确紧急/加急时选择紧急任务。
5. 严禁因提到部门或团队名称（如“文旅事业部”“产品部”）而自动 @ 该部门里的同事！
6. 只输出合法 JSON，不要额外解释。`;

  const validProjectIds = new Set((projects || []).map((p) => Number(p.id)));
  const normalizeOpts = { safeCategories, validProjectIds, mentionUsers, safeToday, cleanText };

  let result = await callChatCompletion({
    userId: user.id,
    feature: "parse_input",
    systemPrompt,
    userPrompt: cleanText,
    expectJson: true,
    maxTokens: 2000
  });

  let parsed = extractJsonFromText(result.content);
  let safeTasks = normalizeAiParsedTasks(extractParsedTaskArray(parsed), normalizeOpts);

  if (!safeTasks.length) {
    console.warn("[ai] parse_input initial response yielded no valid tasks; retrying without response_format", {
      model: result.model,
      finishReason: result.finishReason || "unknown",
      contentLen: result.content.length,
      parsedKeys: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed).slice(0, 8) : typeof parsed
    });
    result = await callChatCompletion({
      userId: user.id,
      feature: "parse_input",
      systemPrompt,
      userPrompt: cleanText,
      expectJson: false,
      temperature: 0.1,
      maxTokens: 2000
    });
    parsed = extractJsonFromText(result.content);
    safeTasks = normalizeAiParsedTasks(extractParsedTaskArray(parsed), normalizeOpts);
  }

  if (!safeTasks.length) {
    console.warn("[ai] parse_input falling back to local rules after retry", {
      model: result.model,
      finishReason: result.finishReason || "unknown",
      contentLen: result.content.length
    });
    return localParseNaturalInput({ text: cleanText, todayKey: safeToday, categories: safeCategories, projects, mentionUsers, fallbackReason: "parse_failed" });
  }

  return {
    engine: "ai",
    model: result.model,
    summary: normalizeAiText((parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.summary : "") || `AI 已识别 ${safeTasks.length} 项安排`),
    tasks: safeTasks
  };
}

// ---- 2. AI Task Breakdown ----

export async function aiBreakdownTask(user, { name, description = "", category = "", deadlineDate = "", todayKey }) {
  const cleanName = String(name || "").trim().slice(0, 200);
  if (!cleanName) throw Object.assign(new Error("请先填写任务名称"), { code: "INVALID_INPUT" });
  const safeToday = resolveSafeTodayKey(todayKey);
  const safeDesc = String(description || "").trim().slice(0, 2000);
  const safeCategory = String(category || "日常任务").replace(/[\r\n]+/g, " ").trim().slice(0, 40);
  const safeDeadline = isValidIsoDay(deadlineDate) ? String(deadlineDate).trim() : String(deadlineDate || "").trim().slice(0, 40);

  const systemPrompt = `你是擅长项目推进与任务拆解的中文效率专家。
当前日期：${safeToday}。
请将目标任务拆解为可立即执行的检查清单（4~7步）和按工作日铺排的每日行动计划（3~5天内完成，如果给了截止日期则不超过截止日期）。
严格输出 JSON：
{
  "advice": "一句话执行关键提示",
  "checklist": ["具体可勾选的子步骤1", "子步骤2"],
  "dailyPlans": [
    { "day": "YYYY-MM-DD", "title": "该日具体推进动作", "content": "交付物或检查点" }
  ]
}`;

  const userPrompt = `任务名称：${cleanName}
分类：${safeCategory || "日常任务"}
截止日期：${safeDeadline || "未指定"}
任务说明：${safeDesc || "无"}`;

  let result = await callChatCompletion({
    userId: user.id,
    feature: "breakdown",
    systemPrompt,
    userPrompt,
    expectJson: true,
    maxTokens: 1600
  });

  let parsed = extractJsonFromText(result.content);
  if (!parsed) {
    result = await callChatCompletion({
      userId: user.id,
      feature: "breakdown",
      systemPrompt,
      userPrompt,
      expectJson: false,
      temperature: 0.1,
      maxTokens: 1600
    });
    parsed = extractJsonFromText(result.content);
  }
  if (!parsed) throw Object.assign(new Error("AI 返回格式异常，请重试"), { code: "AI_PARSE_ERROR" });

  return {
    model: result.model,
    advice: String(parsed.advice || "").trim(),
    checklist: Array.isArray(parsed.checklist)
      ? parsed.checklist.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 10)
      : [],
    dailyPlans: Array.isArray(parsed.dailyPlans)
      ? parsed.dailyPlans
          .filter((p) => p && (p.title || p.content))
          .slice(0, 8)
          .map((p) => ({
            day: isValidIsoDay(p.day) ? String(p.day).trim() : safeToday,
            title: String(p.title || p.content || "").trim().slice(0, 100),
            content: String(p.content || "").trim().slice(0, 300)
          }))
      : []
  };
}

// ---- 3. Meeting Notes / Chat Dump -> Summary + Action Items ----

export async function aiExtractMeetingNotes(user, { text, todayKey, categories = [], projects = [], mentionUsers = [] }) {
  const cleanText = String(text || "").trim();
  if (!cleanText || cleanText.length > 12000) {
    throw Object.assign(new Error("请粘贴会议纪要或聊天记录（不超过 12000 字）"), { code: "INVALID_INPUT" });
  }
  const safeToday = resolveSafeTodayKey(todayKey);
  const safeCategories = sanitizeCategories(categories);

  const systemPrompt = `你是企业级会议纪要与行动项提炼专家。
当前日期：${safeToday}。
可用分类：${JSON.stringify(safeCategories)}
可用项目组：${JSON.stringify((projects || []).slice(0, 40).map((p) => ({ id: p.id, name: String(p.name || "").slice(0, 60) })))}
团队成员：${JSON.stringify((mentionUsers || []).slice(0, 60).map((u) => ({ username: u.username, name: u.displayName, dept: u.departmentName || "" })))}

请提取会议摘要、关键结论和所有明确可落地的行动项（Action Items），严格输出 JSON：
{
  "summary": "2~3句话总结会议核心议题与结果",
  "decisions": ["达成的关键共识/结论1", "结论2"],
  "actionItems": [
    {
      "name": "明确的任务名称",
      "category": "可用分类之一",
      "projectId": null或匹配到的项目数字id,
      "priority": "高"|"中"|"低",
      "deadlineDate": "YYYY-MM-DD或空字符串",
      "responsible": "负责人姓名",
      "participants": "仅当纪要原文明确点名具体同事时用 @中文姓名 空格分隔（严禁因提到部门名而自动 @ 部门成员），否则空字符串",
      "description": "任务背景与交付要求",
      "firstDayPlan": { "day": "YYYY-MM-DD", "title": "第一步落地动作" }
    }
  ]
}`;

  let result = await callChatCompletion({
    userId: user.id,
    feature: "meeting_extract",
    systemPrompt,
    userPrompt: cleanText,
    expectJson: true,
    maxTokens: 2500
  });

  let parsed = extractJsonFromText(result.content);
  if (!parsed) {
    result = await callChatCompletion({
      userId: user.id,
      feature: "meeting_extract",
      systemPrompt,
      userPrompt: cleanText,
      expectJson: false,
      temperature: 0.1,
      maxTokens: 2500
    });
    parsed = extractJsonFromText(result.content);
  }
  if (!parsed) throw Object.assign(new Error("AI 纪要解析异常，请重试"), { code: "AI_PARSE_ERROR" });

  const validProjectIds = new Set((projects || []).map((p) => Number(p.id)));
  const actionItems = (Array.isArray(parsed.actionItems) ? parsed.actionItems : []).slice(0, 15).map((item) => {
    const validDue = isValidIsoDay(item?.deadlineDate) ? String(item.deadlineDate).trim() : "";
    const priority = ["高", "中", "低"].includes(item?.priority) ? item.priority : "中";
    return {
      name: normalizeMentionTextToChinese(String(item?.name || item?.title || "").trim(), mentionUsers).slice(0, 100),
      category: safeCategories.includes(item?.category) ? item.category : pickDefaultCategory(safeCategories, priority),
      projectId: validProjectIds.has(Number(item?.projectId)) ? Number(item.projectId) : null,
      priority,
      deadlineMode: validDue ? "date" : "none",
      deadlineDate: validDue,
      deadlineText: "",
      responsible: normalizeMentionTextToChinese(String(item?.responsible || "我").trim(), mentionUsers).slice(0, 40),
      participants: normalizeMentionTextToChinese(String(item?.participants || "").trim(), mentionUsers).slice(0, 200),
      description: normalizeMentionTextToChinese(String(item?.description || "").trim(), mentionUsers).slice(0, 800),
      dailyPlans: item?.firstDayPlan?.title
        ? [{
            day: isValidIsoDay(item.firstDayPlan.day) ? String(item.firstDayPlan.day).trim() : safeToday,
            title: normalizeMentionTextToChinese(String(item.firstDayPlan.title).trim(), mentionUsers).slice(0, 100),
            content: ""
          }]
        : []
    };
  }).filter((i) => i.name);

  return {
    model: result.model,
    summary: normalizeAiText(parsed.summary || ""),
    decisions: Array.isArray(parsed.decisions) ? parsed.decisions.map((d) => normalizeAiText(d || "")).filter(Boolean).slice(0, 10) : [],
    actionItems
  };
}

// ---- 4. AI Smart Daily/Weekly Report Polish & Review ----

export function buildReportPolishSystemPrompt({ mode = "weekly", style = "executive", format = "chat", scope = "", scopeLabel = "个人" } = {}) {
  const safeScopeLabel = String(scopeLabel || "个人").replace(/[\r\n]+/g, " ").trim().slice(0, 40) || "个人";
  const isAggregate = scope === "department" || scope === "project" || (!scope && /部门|团队|项目/.test(safeScopeLabel));

  const styleMap = {
    executive: "向管理层/老板汇报：结论先行、突出核心交付成果与量化结果、风险与需要协调的事项清晰置顶，语言精炼专业。",
    team: "团队内部同步：结构清晰、分模块列出已完成/推进中/下阶段计划与配合节点，方便跨部门对齐。",
    dingtalk: "钉钉/微信群快报：言简意赅、每条控制在 1~2 行内，手机端一眼扫完重点，不啰嗦。"
  };
  const styleDesc = Object.hasOwn(styleMap, style) ? styleMap[style] : "结构清晰、语言精炼专业。";

  const formatRule = format === "formal"
    ? "排版要求：使用正式中文汇报结构（一、核心成果 / 二、推进中事项 / 三、下阶段计划 / 四、风险与需协调，子项用 1. 2. 编号），严禁出现 ###、##、** 等任何 Markdown 源码符号！"
    : format === "compact"
      ? "排版要求：使用精简清单体（用【模块名】+ 1. 2. 一行一条），严禁出现 ###、##、** 等任何 Markdown 源码符号！"
      : "排版要求：使用适合直接发钉钉/微信群聊的纯中文清爽排版（使用【模块名】、1. 2. 编号与 · 子项），严禁出现 ###、##、** 等任何 Markdown 源码符号！";

  const scopeGuidance = isAggregate
    ? `汇总专项要求（当前为多人/跨团队汇总，务必执行）：
1. 跨人合并去重：多位成员围绕同一项目或同一事项的零散进度，必须合并成一条主线进展（可在句尾括号简注主要参与人），绝不按人头机械罗列流水账。
2. 核心交付与卡点置顶：优先提炼整体交付结果；把所有阻塞卡点、逾期风险以及需要管理层拍板/跨部门协调的事项单独集中写清（注明涉及事项、责任人与卡点）。
3. 便于管理层 30 秒速览：控制冗余细节，同类常规事务高度概括。`
    : `个人汇报专项要求：
1. 零散待办成果化：将零碎的临时待办与日常推进按项目或业务主题归类合并，提炼为清晰的阶段成果与推进结果，避免机械照抄流水账。
2. 严守事实边界：严格基于原文记录润色，绝不虚构未完成的指标、数据或结论。`;

  const modeLabel = mode === "monthly" ? "月报" : mode === "weekly" ? "周报" : "日报";
  return `你是资深企业运营与汇报顾问。
请基于用户提供的原始${safeScopeLabel}${modeLabel}素材，在不编造任何不存在事实的前提下，提炼润色为高质量工作汇报，并给出复盘洞察与下阶段优先建议。
风格要求：${styleDesc}
${scopeGuidance}
${formatRule}
JSON 格式要求：
1. 严格输出合法 JSON 对象，字符串内的换行使用单个标准 JSON 换行转义，绝对不要双重转义成 "\\\\n"。
2. JSON 结构如下：
{
  "polishedText": "完整可直接复制或发群聊的纯中文汇报文本（不含任何 Markdown 符号）",
  "highlights": ["核心亮点1", "核心亮点2"],
  "risks": ["值得关注的风险或卡点（无则空数组）"],
  "nextSuggestions": ["下阶段推进优先级建议1", "建议2"]
}`;
}

export async function aiPolishReport(user, { rawReport, mode = "weekly", style = "executive", format = "chat", scope = "", scopeLabel = "个人" }) {
  const cleanRaw = String(rawReport || "").trim();
  if (!cleanRaw || cleanRaw.length > 16000) {
    throw Object.assign(new Error("汇报原文不能为空且不超过 16000 字"), { code: "INVALID_INPUT" });
  }

  const systemPrompt = buildReportPolishSystemPrompt({ mode, style, format, scope, scopeLabel });

  let result = await callChatCompletion({
    userId: user.id,
    feature: "polish_report",
    systemPrompt,
    userPrompt: cleanRaw,
    expectJson: true,
    maxTokens: 2500
  });

  let parsed = extractJsonFromText(result.content);
  if (!parsed?.polishedText) {
    result = await callChatCompletion({
      userId: user.id,
      feature: "polish_report",
      systemPrompt,
      userPrompt: cleanRaw,
      expectJson: false,
      temperature: 0.1,
      maxTokens: 2500
    });
    parsed = extractJsonFromText(result.content);
  }
  if (!parsed?.polishedText) throw Object.assign(new Error("AI 润色结果格式异常，请重试"), { code: "AI_PARSE_ERROR" });

  return {
    model: result.model,
    polishedText: normalizeAiText(parsed.polishedText, { stripMarkdown: true }),
    highlights: Array.isArray(parsed.highlights) ? parsed.highlights.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : [],
    risks: Array.isArray(parsed.risks) ? parsed.risks.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : [],
    nextSuggestions: Array.isArray(parsed.nextSuggestions) ? parsed.nextSuggestions.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : []
  };
}

// ---- 5. AI Today Planning Copilot ----

export function localPlanToday({ todayKey, tasks = [], pastUnfinished = [] } = {}) {
  const safeToday = resolveSafeTodayKey(todayKey);
  const safeTasks = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t === "object") : [];
  const safePast = Array.isArray(pastUnfinished) ? pastUnfinished.filter((p) => p && typeof p === "object") : [];
  const pastByTaskId = new Map();
  for (const entry of safePast) {
    const tid = String(entry?.taskId || "");
    if (!tid || pastByTaskId.has(tid)) continue;
    pastByTaskId.set(tid, {
      day: String(entry?.day || ""),
      title: String(entry?.title || "").trim()
    });
  }

  const activeTasks = safeTasks.filter((t) => t.status !== "已完成" && String(t.id || "").trim());
  let overdueCount = 0;
  let blockedCount = 0;
  let dueSoonCount = 0;

  const scored = activeTasks.map((t) => {
    const tid = String(t.id);
    const name = String(t.name || "").trim().slice(0, 100);
    const deadlineDate = t.deadlineMode === "date" && isValidIsoDay(t.deadlineDate) ? String(t.deadlineDate).trim() : "";
    const delta = deadlineDate ? diffIsoDays(safeToday, deadlineDate) : null;
    const isOverdue = delta !== null && delta < 0;
    const isDueSoon = delta !== null && delta >= 0 && delta <= 3;
    const isDueWeek = delta !== null && delta > 3 && delta <= 7;
    const isBlocked = Boolean(t.blocked);
    const pastEntry = pastByTaskId.get(tid) || null;
    const todayItems = Array.isArray(t.dailyActions?.[safeToday])
      ? t.dailyActions[safeToday].filter((item) => item && item.status !== "canceled")
      : [];
    const alreadyScheduledToday = todayItems.length > 0;

    if (isOverdue) overdueCount += 1;
    if (isBlocked) blockedCount += 1;
    if (isDueSoon) dueSoonCount += 1;

    let score = 0;
    if (isOverdue) score += 100 + Math.min(30, Math.abs(delta) * 3);
    if (isBlocked) score += 85;
    if (isDueSoon) score += 75 - delta * 6;
    if (pastEntry) score += 60;
    if (isDueWeek) score += 45 - delta * 2;
    if (t.priority === "高") score += 40;
    else if (t.priority === "中") score += 15;
    if (t.status === "进行中") score += 10;
    if (alreadyScheduledToday) score -= 65;

    let priorityTag = "稳步推进";
    let reason = "推进中的活跃任务";
    if (isOverdue) {
      priorityTag = "逾期必做";
      reason = `已逾期 ${Math.abs(delta)} 天，优先收口`;
    } else if (isBlocked) {
      priorityTag = "解除阻塞";
      const blockerText = String(t.blockerReason || "").trim();
      reason = blockerText ? `阻塞：${blockerText.slice(0, 14)}` : "当前阻塞，优先推进解卡";
    } else if (isDueSoon) {
      priorityTag = "高优核心";
      reason = delta === 0 ? "今日截止，务必完成" : `剩 ${delta} 天截止`;
    } else if (pastEntry) {
      priorityTag = "顺延收尾";
      reason = pastEntry.day ? `原定 ${pastEntry.day.slice(5)} 未完成` : "近期顺延未完成";
    } else if (t.priority === "高") {
      priorityTag = "高优核心";
      reason = isDueWeek ? `高优先级，剩 ${delta} 天截止` : "高优先级核心事项";
    } else if (isDueWeek) {
      priorityTag = "稳步推进";
      reason = `剩 ${delta} 天截止，提前推进`;
    }

    const planTitle = (pastEntry?.title || (isBlocked ? `协调解除阻塞：${name}` : name)).slice(0, 100);

    return {
      score,
      alreadyScheduledToday,
      rec: {
        taskId: tid,
        taskName: name,
        planTitle,
        reason,
        priorityTag
      }
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const unscheduled = scored.filter((item) => !item.alreadyScheduledToday);
  const pool = unscheduled.length ? unscheduled : scored;
  const recommendations = pool.slice(0, 5).map((item) => item.rec);

  const highlights = [];
  if (overdueCount > 0) highlights.push(`${overdueCount} 项已逾期`);
  if (blockedCount > 0) highlights.push(`${blockedCount} 项阻塞中`);
  if (dueSoonCount > 0) highlights.push(`${dueSoonCount} 项 3 天内截止`);

  const greetingAdvice = highlights.length
    ? `当前有 ${highlights.join("、")}，建议先集中推进前 ${Math.min(3, recommendations.length)} 项，避免今日过载。`
    : `已按优先级与截止时间为你筛选出今日最值得推进的 ${recommendations.length} 项重点。`;

  return {
    engine: "rules",
    model: "local-rules",
    greetingAdvice,
    recommendations
  };
}

export async function aiPlanToday(user, { todayKey, tasks = [], pastUnfinished = [] } = {}) {
  const safeToday = resolveSafeTodayKey(todayKey);
  const safeTasks = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t === "object") : [];
  const safePast = Array.isArray(pastUnfinished) ? pastUnfinished.filter((p) => p && typeof p === "object") : [];
  const activeBrief = safeTasks
    .filter((t) => t.status !== "已完成" && String(t.id || "").trim())
    .slice(0, 30)
    .map((t) => ({
      id: String(t.id || "").slice(0, 80),
      name: String(t.name || "").slice(0, 120),
      category: String(t.category || "").slice(0, 40),
      priority: String(t.priority || "中").slice(0, 10),
      status: String(t.status || "进行中").slice(0, 20),
      blocked: Boolean(t.blocked),
      blockerReason: String(t.blockerReason || "").slice(0, 120),
      deadlineDate: t.deadlineMode === "date" ? String(t.deadlineDate || "").slice(0, 20) : String(t.deadlineText || "").slice(0, 40),
      todayCount: Array.isArray(t.dailyActions?.[safeToday]) ? t.dailyActions[safeToday].length : 0
    }));

  if (!activeBrief.length && !safePast.length) {
    throw Object.assign(new Error("当前没有待推进的活跃任务，请先创建任务后再安排今日重点"), { code: "INVALID_INPUT" });
  }

  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured || !cfg.enabled) {
    return localPlanToday({ todayKey: safeToday, tasks: safeTasks, pastUnfinished: safePast });
  }

  const pastBrief = safePast.slice(0, 15).map((p) => ({
    taskId: String(p.taskId || "").slice(0, 80),
    taskName: String(p.taskName || "").slice(0, 100),
    fromDay: String(p.day || "").slice(0, 20),
    title: String(p.title || "").slice(0, 120)
  }));

  const systemPrompt = `你是专业高效的个人今日排期规划师。
当前日期：${safeToday}。
请结合用户所有活跃任务（含优先级、截止时间、阻塞情况）和近期未完成顺延事项，筛选并规划今天最应该聚焦的 3~5 项具体行动（优先处理已逾期/临期/高优/解除阻塞/未排入今天的事项，避免一天排过载）。
严格输出 JSON：
{
  "greetingAdvice": "1~2句今日节奏建议与负荷提醒",
  "recommendations": [
    {
      "taskId": "必须来自输入活跃任务的真实 id",
      "taskName": "任务名称",
      "planTitle": "今天具体要完成的一步动作（动词开头，清晰可执行）",
      "reason": "为什么今天优先做这件事（15字以内）",
      "priorityTag": "逾期必做"|"高优核心"|"解除阻塞"|"顺延收尾"|"稳步推进"
    }
  ]
}`;

  const validTaskIds = new Set(activeBrief.map((t) => String(t.id)));
  const extractRecs = (obj) => {
    const list = Array.isArray(obj)
      ? obj
      : (Array.isArray(obj?.recommendations) ? obj.recommendations : (Array.isArray(obj?.items) ? obj.items : []));
    return list
      .filter((r) => r && validTaskIds.has(String(r.taskId)) && (r.planTitle || r.title))
      .slice(0, 6)
      .map((r) => ({
        taskId: String(r.taskId),
        taskName: String(r.taskName || "").trim(),
        planTitle: String(r.planTitle || r.title).trim().slice(0, 100),
        reason: String(r.reason || "").trim().slice(0, 60),
        priorityTag: String(r.priorityTag || "重点推进").trim().slice(0, 20)
      }));
  };

  let result = await callChatCompletion({
    userId: user.id,
    feature: "plan_today",
    systemPrompt,
    userPrompt: JSON.stringify({ todayKey: safeToday, activeTasks: activeBrief, pastUnfinished: pastBrief }),
    expectJson: true,
    maxTokens: 1600
  });

  let parsed = extractJsonFromText(result.content);
  let recommendations = extractRecs(parsed);

  if (!recommendations.length) {
    console.warn("[ai] plan_today initial response yielded no valid recommendations; retrying without response_format", {
      model: result.model,
      finishReason: result.finishReason || "unknown",
      contentLen: result.content.length
    });
    result = await callChatCompletion({
      userId: user.id,
      feature: "plan_today",
      systemPrompt,
      userPrompt: JSON.stringify({ todayKey: safeToday, activeTasks: activeBrief, pastUnfinished: pastBrief }),
      expectJson: false,
      temperature: 0.1,
      maxTokens: 1600
    });
    parsed = extractJsonFromText(result.content);
    recommendations = extractRecs(parsed);
  }

  if (!recommendations.length) {
    console.warn("[ai] plan_today falling back to local rules after retry", {
      model: result.model,
      finishReason: result.finishReason || "unknown",
      contentLen: result.content.length
    });
    return localPlanToday({ todayKey: safeToday, tasks: safeTasks, pastUnfinished: safePast });
  }

  return {
    engine: "ai",
    model: result.model,
    greetingAdvice: String((parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.greetingAdvice : "") || "建议先集中攻克前 3 项核心事项。").trim(),
    recommendations
  };
}
