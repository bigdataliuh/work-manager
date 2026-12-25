import dns from "node:dns/promises";
import net from "node:net";

import { decryptSecret, encryptSecret, maskSecret } from "./crypto-utils.js";
import { beijingTodayKey, isValidIsoDay } from "./date-utils.js";
import { getDbPool } from "./db.js";

export const AI_PROVIDER_PRESETS = {
  dashscope: {
    label: "阿里云百炼（通义千问）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen4-max",
    defaultFastModel: "qwen3.8-flash",
    fastModels: ["qwen3.8-flash", "qwen4-35b-a3b", "qwen3.7-plus"],
    models: ["qwen4-max", "qwen3.8-max", "qwen3.7-plus", "qwen4-35b-a3b", "qwen3.8-flash", "qwen3.5-plus", "qwen-plus", "qwen-max", "deepseek-v4-pro"],
    modelHints: {
      "qwen4-max": "首推 · 智能体实测 100% 稳定旗舰",
      "qwen3.8-max": "旗舰 · 响应更快的多轮主力",
      "qwen3.7-plus": "均衡 · 经典主力版",
      "qwen4-35b-a3b": "极速轻量 · 适合简单单轮",
      "qwen3.8-flash": "低成本极速 · 适合表格提炼/任务拆解/降级兜底"
    }
  },
  deepseek: {
    label: "DeepSeek 官方",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    defaultFastModel: "deepseek-chat",
    fastModels: ["deepseek-chat"],
    models: ["deepseek-chat", "deepseek-reasoner"]
  },
  kimi: {
    label: "月之暗面 Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k2-0905-preview",
    defaultFastModel: "moonshot-v1-8k",
    fastModels: ["moonshot-v1-8k", "moonshot-v1-32k"],
    models: ["kimi-k2-0905-preview", "moonshot-v1-32k", "moonshot-v1-8k"]
  },
  zhipu: {
    label: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4.5",
    defaultFastModel: "glm-4-flash",
    fastModels: ["glm-4-flash"],
    models: ["glm-4.5", "glm-4-plus", "glm-4-flash"]
  },
  custom: {
    label: "自定义 OpenAI 兼容接口",
    baseUrl: "",
    defaultModel: "qwen4-max",
    defaultFastModel: "",
    fastModels: [],
    models: []
  }
};

const AI_TIMEOUT_MS = 60000;
const AI_REPORT_TIMEOUT_MS = 90000;
const AI_TABLE_BATCH_TIMEOUT_MS = 65000;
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

function resolveSafeTodayKey(todayKey) {
  const clean = String(todayKey || "").trim();
  return isValidIsoDay(clean) ? clean : beijingTodayKey();
}

async function ensureAiColumn(pool, tableName, columnName, ddl) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
      LIMIT 1`,
    [tableName, columnName]
  );
  if (rows.length) return;
  try {
    await pool.query(ddl);
  } catch (err) {
    if (err?.code !== "ER_DUP_FIELDNAME") throw err;
  }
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

  // Idempotent silent-engine column upgrades (backwards-compatible with existing databases)
  await ensureAiColumn(pool, "ai_conversations", "summary_text", "ALTER TABLE ai_conversations ADD COLUMN summary_text MEDIUMTEXT NULL");
  await ensureAiColumn(pool, "ai_conversations", "summarized_until_msg_id", "ALTER TABLE ai_conversations ADD COLUMN summarized_until_msg_id BIGINT UNSIGNED NOT NULL DEFAULT 0");
  await ensureAiColumn(pool, "ai_conversations", "attachments_json", "ALTER TABLE ai_conversations ADD COLUMN attachments_json MEDIUMTEXT NULL");
  await ensureAiColumn(pool, "ai_conversations", "title_auto_refined", "ALTER TABLE ai_conversations ADD COLUMN title_auto_refined TINYINT(1) NOT NULL DEFAULT 0");
  await ensureAiColumn(pool, "ai_messages", "entity_refs_json", "ALTER TABLE ai_messages ADD COLUMN entity_refs_json TEXT NULL");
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

export function resolveModelForTier(cfg, tier = "primary") {
  const primaryModel = String(cfg?.model || "").trim();
  const fastModel = String(cfg?.fastModel || "").trim();
  const hasDistinctFast = Boolean(fastModel && fastModel !== primaryModel);
  if (tier === "fast" && hasDistinctFast) {
    return {
      model: fastModel,
      fallbackModel: primaryModel,
      tier: "fast"
    };
  }
  return {
    model: primaryModel,
    fallbackModel: hasDistinctFast ? fastModel : "",
    tier: "primary"
  };
}

export async function loadAiRuntimeConfig() {
  const keys = ["ai_provider", "ai_base_url", "ai_model", "ai_fast_model", "ai_api_key_enc", "ai_enabled", "ai_hourly_limit"];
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
  const fastModelRaw = map.has("ai_fast_model")
    ? map.get("ai_fast_model")
    : (process.env.AI_FAST_MODEL || "");
  const fastModel = String(fastModelRaw || "").replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  const enabledSetting = map.get("ai_enabled");
  const enabled = enabledSetting === undefined ? Boolean(apiKey) : enabledSetting === "true";

  return {
    provider,
    baseUrl,
    model,
    fastModel,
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

  const fastModel = typeof payload.fastModel === "string"
    ? payload.fastModel.replace(/[\r\n]+/g, " ").trim().slice(0, 80)
    : (hostChanged ? "" : current.fastModel);

  const enabled = payload.enabled === false ? "false" : "true";

  await upsertSetting("ai_provider", provider, actorUserId);
  await upsertSetting("ai_base_url", baseUrl, actorUserId);
  await upsertSetting("ai_model", model, actorUserId);
  await upsertSetting("ai_fast_model", fastModel, actorUserId);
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
    SELECT COUNT(*) AS attempt_calls,
           SUM(CASE WHEN status IN ('ok', 'fallback_ok') THEN 1 ELSE 0 END) AS ok_calls,
           SUM(CASE WHEN status = 'fallback_ok' THEN 1 ELSE 0 END) AS fallback_calls,
           SUM(CASE WHEN status NOT IN ('ok', 'fallback_ok') THEN 1 ELSE 0 END) AS error_calls,
           COUNT(DISTINCT CASE WHEN status IN ('ok', 'fallback_ok') THEN user_id END) AS active_users,
           COALESCE(SUM(CASE WHEN status IN ('ok', 'fallback_ok') THEN prompt_tokens + completion_tokens ELSE 0 END), 0) AS total_tokens,
           COALESCE(ROUND(AVG(CASE WHEN status IN ('ok', 'fallback_ok') AND duration_ms > 0 THEN duration_ms END)), 0) AS avg_duration_ms
      FROM ai_usage_logs
     WHERE created_at >= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 7 DAY)
  `);
  const [byFeatureRows] = await pool.query(`
    SELECT feature,
           COUNT(*) AS calls,
           COALESCE(ROUND(AVG(CASE WHEN duration_ms > 0 THEN duration_ms END)), 0) AS avg_duration_ms
      FROM ai_usage_logs
     WHERE created_at >= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 7 DAY)
       AND status IN ('ok', 'fallback_ok')
     GROUP BY feature
     ORDER BY calls DESC
  `);

  const attemptCalls = Number(summaryRows[0]?.attempt_calls || 0);
  const okCalls = Number(summaryRows[0]?.ok_calls || 0);
  const fallbackCalls = Number(summaryRows[0]?.fallback_calls || 0);
  const errorCalls = Number(summaryRows[0]?.error_calls || 0);
  const successRate = attemptCalls > 0 ? Math.round((okCalls / attemptCalls) * 1000) / 10 : 100;

  return {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    fastModel: cfg.fastModel,
    enabled: cfg.enabled,
    configured: cfg.configured,
    keySource: cfg.keySource,
    apiKeyMasked: maskSecret(cfg.apiKey, { prefix: 5, suffix: 4 }),
    unlimited: true,
    presets: AI_PROVIDER_PRESETS,
    usage7d: {
      totalCalls: okCalls,
      attemptCalls,
      fallbackCalls,
      errorCalls,
      successRate,
      avgDurationMs: Number(summaryRows[0]?.avg_duration_ms || 0),
      activeUsers: Number(summaryRows[0]?.active_users || 0),
      totalTokens: Number(summaryRows[0]?.total_tokens || 0),
      byFeature: byFeatureRows.map((r) => ({
        feature: r.feature,
        calls: Number(r.calls),
        avgDurationMs: Number(r.avg_duration_ms || 0)
      }))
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
    fastModel: cfg.fastModel,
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

function buildCombinedSignal(timeoutMs, parentSignal = null) {
  const safeTimeout = Math.max(5000, Number(timeoutMs) || AI_TIMEOUT_MS);
  const timeoutSignal = AbortSignal.timeout(safeTimeout);
  if (!parentSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, parentSignal]);
  }
  return timeoutSignal;
}

async function callChatCompletion({
  userId,
  feature,
  systemPrompt,
  userPrompt,
  expectJson = true,
  temperature = 0.25,
  maxTokens = 2000,
  bypassLimit = false,
  timeoutMs = AI_TIMEOUT_MS,
  modelTier = "primary",
  overrideModel = "",
  disableFallback = false,
  signal = null
}) {
  if (signal?.aborted) {
    throw Object.assign(new Error("请求已取消"), { code: "CLIENT_ABORTED" });
  }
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
  const effectiveTimeout = Math.max(10000, Number(timeoutMs) || AI_TIMEOUT_MS);
  const deadlineAt = started + effectiveTimeout;

  const routed = overrideModel
    ? { model: String(overrideModel).trim(), fallbackModel: "", tier: "override" }
    : resolveModelForTier(cfg, modelTier);
  const initialModel = routed.model;
  const fallbackModel = disableFallback ? "" : routed.fallbackModel;

  try {
    const isDashScope = /dashscope\.aliyuncs\.com/i.test(safeBaseUrl);

    const runSingleModelAttempt = async (targetModel, attemptDeadlineAt) => {
      const buildBody = ({ withDisableThinking, withResponseFormat }) => {
        const payload = {
          model: targetModel,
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

      const doRequest = (opts) => {
        const remaining = Math.max(8000, attemptDeadlineAt - Date.now());
        return fetch(`${safeBaseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.apiKey}`
          },
          body: JSON.stringify(buildBody(opts)),
          redirect: "error",
          signal: buildCombinedSignal(remaining, signal)
        });
      };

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
        if (signal?.aborted) {
          throw Object.assign(new Error("请求已取消"), { code: "CLIENT_ABORTED" });
        }
        const isTimeout = error?.name === "TimeoutError" || /timed out|timeout|aborted/i.test(String(error?.message || ""));
        console.warn(`[ai] upstream ${isTimeout ? "timeout" : "network error"} feature=${feature} model=${targetModel} ms=${Date.now() - started}:`, error?.message || error);
        return {
          ok: false,
          retryable: true,
          isTimeout,
          statusTag: isTimeout ? "timeout" : "network_error",
          clientHint: isTimeout ? "AI 响应超时，请稍后重试" : "AI 服务连接异常，请稍后重试"
        };
      }

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        const rawMsg = data?.error?.message || data?.message || `HTTP ${response.status}`;
        console.warn(`[ai] upstream HTTP ${response.status} feature=${feature} model=${targetModel}:`, rawMsg);
        const clientHint = response.status === 401 || response.status === 403
          ? "模型 API Key 无效或权限不足，请在设置中心核对"
          : response.status === 429
            ? "上游模型调用频率受限，请稍后重试"
            : `AI 模型服务暂时不可用（HTTP ${response.status}）`;
        const isFastModelMissing = response.status === 404 && targetModel !== cfg.model;
        return {
          ok: false,
          retryable: response.status === 429 || response.status >= 500 || isFastModelMissing,
          isTimeout: false,
          statusTag: `http_${response.status}`,
          clientHint
        };
      }

      let message = data?.choices?.[0]?.message || {};
      let content = extractCompletionMessageText(message);
      let finishReason = String(data?.choices?.[0]?.finish_reason || "");
      let promptTokens = Number(data?.usage?.prompt_tokens || 0);
      let completionTokens = Number(data?.usage?.completion_tokens || 0);

      // Guard against upstream models returning empty content under response_format=json_object
      if (usedResponseFormat && !content.trim() && (attemptDeadlineAt - Date.now()) > 12000 && !signal?.aborted) {
        console.warn(
          `[ai] empty content under json_object mode feature=${feature} model=${targetModel} finish=${finishReason || "unknown"} hasReasoning=${Boolean(message?.reasoning_content)}; retrying without response_format`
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

      return {
        ok: true,
        content,
        model: targetModel,
        promptTokens,
        completionTokens,
        finishReason
      };
    };

    // Reserve ~35% budget for automatic fallback when a secondary model is configured
    const firstDeadlineAt = fallbackModel
      ? started + Math.min(effectiveTimeout, Math.max(18000, Math.floor(effectiveTimeout * 0.65)))
      : deadlineAt;

    let attempt = await runSingleModelAttempt(initialModel, firstDeadlineAt);
    let usedFallback = false;

    if (!attempt.ok && attempt.retryable && fallbackModel && !signal?.aborted && (deadlineAt - Date.now()) > 10000) {
      console.warn(`[ai] fallback feature=${feature} from=${initialModel} to=${fallbackModel} reason=${attempt.statusTag}`);
      const second = await runSingleModelAttempt(fallbackModel, deadlineAt);
      if (second.ok) {
        attempt = second;
        usedFallback = true;
      } else {
        attempt = second;
      }
    }

    const durationMs = Date.now() - started;
    if (!attempt.ok) {
      await recordAiUsage({
        userId,
        feature,
        model: usedFallback ? fallbackModel : initialModel,
        durationMs,
        status: attempt.statusTag || "error"
      });
      throw Object.assign(
        new Error(attempt.clientHint || "AI 服务暂时不可用，请稍后重试"),
        { code: "AI_UPSTREAM_ERROR", isTimeout: Boolean(attempt.isTimeout) }
      );
    }

    await recordAiUsage({
      userId,
      feature,
      model: attempt.model,
      promptTokens: attempt.promptTokens,
      completionTokens: attempt.completionTokens,
      durationMs,
      status: usedFallback ? "fallback_ok" : "ok"
    });

    return {
      content: attempt.content,
      model: attempt.model,
      usedFallback,
      durationMs,
      promptTokens: attempt.promptTokens,
      completionTokens: attempt.completionTokens,
      finishReason: attempt.finishReason
    };
  } finally {
    const cur = activeAiCallsByUser.get(userId) || 1;
    if (cur <= 1) activeAiCallsByUser.delete(userId);
    else activeAiCallsByUser.set(userId, cur - 1);
  }
}

export async function callBackgroundLightLlm({
  userId,
  feature,
  systemPrompt,
  userPrompt,
  temperature = 0.15,
  maxTokens = 700,
  timeoutMs = 18000,
  signal = null
}) {
  return callChatCompletion({
    userId,
    feature,
    systemPrompt,
    userPrompt,
    expectJson: false,
    temperature,
    maxTokens,
    bypassLimit: true,
    timeoutMs,
    modelTier: "fast",
    signal
  });
}

export async function testAiConnection(actorUserId) {
  const cfg = await loadAiRuntimeConfig();
  const result = await callChatCompletion({
    userId: actorUserId,
    feature: "test",
    systemPrompt: "You are a connectivity test. Reply with valid JSON: {\"ok\":true,\"reply\":\"连通正常\"}",
    userPrompt: "ping",
    expectJson: true,
    temperature: 0,
    bypassLimit: true,
    disableFallback: true
  });

  const out = {
    ok: true,
    model: result.model,
    durationMs: result.durationMs
  };

  if (cfg.fastModel && cfg.fastModel !== cfg.model) {
    out.fastModel = cfg.fastModel;
    try {
      const fastRes = await callChatCompletion({
        userId: actorUserId,
        feature: "test",
        systemPrompt: "You are a connectivity test. Reply with valid JSON: {\"ok\":true,\"reply\":\"连通正常\"}",
        userPrompt: "ping",
        expectJson: true,
        temperature: 0,
        bypassLimit: true,
        overrideModel: cfg.fastModel,
        disableFallback: true,
        timeoutMs: 25000
      });
      out.fastOk = true;
      out.fastDurationMs = fastRes.durationMs;
    } catch (err) {
      out.fastOk = false;
      out.fastError = err?.message || "轻量模型测试失败";
    }
  }

  return out;
}


const MENTION_STOP_RE = /[\s@,，。；;:：、()（）[\]【】「」『』{}<>《》"'“”‘’!?！？/—–·~]/;
const EMAIL_LOCAL_RE = /[A-Za-z0-9._+-]/;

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


// ---- 2. AI Task Breakdown ----

export async function aiBreakdownTask(user, { name, description = "", category = "", deadlineDate = "", todayKey }, { signal = null } = {}) {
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

  const started = Date.now();
  let result = await callChatCompletion({
    userId: user.id,
    feature: "breakdown",
    systemPrompt,
    userPrompt,
    expectJson: true,
    maxTokens: 1600,
    timeoutMs: AI_TIMEOUT_MS,
    modelTier: "fast",
    signal
  });

  let parsed = extractJsonFromText(result.content);
  if (!parsed && (Date.now() - started) < 75000 && !signal?.aborted) {
    result = await callChatCompletion({
      userId: user.id,
      feature: "breakdown",
      systemPrompt,
      userPrompt,
      expectJson: false,
      temperature: 0.1,
      maxTokens: 1600,
      timeoutMs: Math.max(20000, 95000 - (Date.now() - started)),
      modelTier: "primary",
      signal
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


// ---- 4. AI Smart Daily/Weekly Report Polish & Review ----

export function buildReportPolishSystemPrompt({ mode = "weekly", style = "executive", format = "chat", scope = "", scopeLabel = "个人", refine = "" } = {}) {
  const safeScopeLabel = String(scopeLabel || "个人").replace(/[\r\n]+/g, " ").trim().slice(0, 40) || "个人";
  const isAggregate = scope === "department" || scope === "project" || (!scope && /部门|团队|项目/.test(safeScopeLabel));

  const styleMap = {
    executive: "向管理层/老板汇报：结论先行、突出核心交付成果与量化结果、风险与需要协调的事项清晰置顶，语言精炼专业。",
    team: "团队内部同步：结构清晰、分模块列出已完成/推进中/下阶段计划与配合节点，方便跨部门对齐。",
    dingtalk: "钉钉/微信群快报：言简意赅、每条控制在 1~2 行内，手机端一眼扫完重点，不啰嗦。"
  };
  const styleDesc = Object.hasOwn(styleMap, style) ? styleMap[style] : "结构清晰、语言精炼专业。";

  const refineNote = refine === "compact"
    ? "额外精简指令：在原稿基础上进一步压缩篇幅约 40%，去掉重复铺垫与过程细节，每项工作尽量用 1 句凝练表达。"
    : refine === "result"
      ? "额外成果强化指令：优先把已完成的交付结果、关键进展与数据节点往前放，弱化日常琐碎动作，凸显实际产出。"
      : "";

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
1. 零散待办成果化：将零碎的今日小事与日常推进按项目或业务主题归类合并，提炼为清晰的阶段成果与推进结果，避免机械照抄流水账。
2. 严守事实边界：严格基于原文记录润色，绝不虚构未完成的指标、数据或结论。`;

  const modeLabel = mode === "monthly" ? "月报" : mode === "weekly" ? "周报" : "日报";
  return `你是资深企业运营与汇报顾问。
请基于用户提供的原始${safeScopeLabel}${modeLabel}素材，在不编造任何不存在事实的前提下，提炼润色为高质量工作汇报，并给出复盘洞察与下阶段优先建议。
风格要求：${styleDesc}
${refineNote ? `${refineNote}\n` : ""}${scopeGuidance}
${formatRule}
JSON 格式要求：
1. 严格输出合法 JSON 对象，字符串内的换行使用单个标准 JSON 换行转义，绝对不要双重转义成 "\\\\n"。
2. 篇幅控制：${isAggregate ? "多人/部门汇总请高度浓缩合并同类项，正文控制在 800~1500 字以内，切忌逐条流水账照搬导致输出被截断；" : ""}文中引用名称请优先使用中文引号「」或『』，避免在 JSON 字符串内直接输出未转义的英文双引号 "。
3. JSON 结构如下：
{
  "polishedText": "完整可直接复制或发群聊的纯中文汇报文本（不含任何 Markdown 符号）",
  "highlights": ["核心亮点1", "核心亮点2"],
  "risks": ["值得关注的风险或卡点（无则空数组）"],
  "nextSuggestions": ["下阶段推进优先级建议1", "建议2"]
}`;
}

function unescapeLooseJsonString(raw) {
  return String(raw || "")
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\n")
    .replace(/\\t/g, "  ")
    .replace(/\\"/g, "\"")
    .replace(/\\\\/g, "\\")
    .trim();
}

function tryExtractStringArray(text, key) {
  const re = new RegExp(`"${key}"\\s*:\\s*(\\[[\\s\\S]*?\\])`);
  const m = re.exec(text);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[1]);
    return Array.isArray(arr) ? arr.map((s) => String(s || "").trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * Tolerant extractor for aiPolishReport LLM output:
 * 1. Standard strict JSON via extractJsonFromText
 * 2. Resilient field recovery when JSON fails due to unescaped ASCII quotes (e.g. "大报恩寺"智能馆长)
 *    or literal newlines inside polishedText
 * 3. Optional plain-text fallback when the model returns clean prose without a JSON wrapper
 */
export function extractPolishedReportPayload(rawContent, { allowPlainText = false } = {}) {
  const stripped = String(rawContent || "")
    .replace(/^\uFEFF/, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json|text|markdown)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!stripped) return null;

  const strict = extractJsonFromText(stripped);
  if (strict && typeof strict.polishedText === "string" && strict.polishedText.trim()) {
    return {
      polishedText: strict.polishedText,
      highlights: Array.isArray(strict.highlights) ? strict.highlights : [],
      risks: Array.isArray(strict.risks) ? strict.risks : [],
      nextSuggestions: Array.isArray(strict.nextSuggestions) ? strict.nextSuggestions : []
    };
  }

  const keyMatch = /"polishedText"\s*:\s*"/.exec(stripped);
  if (keyMatch) {
    const bodyStart = keyMatch.index + keyMatch[0].length;
    const afterStart = stripped.slice(bodyStart);
    const nextFieldMatch = /"\s*,\s*"(?:highlights|risks|nextSuggestions)"\s*:/.exec(afterStart);
    let rawBody = "";
    if (nextFieldMatch) {
      rawBody = afterStart.slice(0, nextFieldMatch.index);
    } else {
      const endBrace = /"\s*\}\s*$/.exec(afterStart);
      if (endBrace) rawBody = afterStart.slice(0, endBrace.index);
    }
    const recovered = unescapeLooseJsonString(rawBody);
    if (recovered) {
      return {
        polishedText: recovered,
        highlights: tryExtractStringArray(stripped, "highlights"),
        risks: tryExtractStringArray(stripped, "risks"),
        nextSuggestions: tryExtractStringArray(stripped, "nextSuggestions")
      };
    }
  }

  if (
    allowPlainText &&
    !stripped.startsWith("{") &&
    !stripped.startsWith("[") &&
    !/"polishedText"/.test(stripped) &&
    stripped.length >= 20
  ) {
    return {
      polishedText: stripped,
      highlights: [],
      risks: [],
      nextSuggestions: []
    };
  }

  return null;
}

export async function aiPolishReport(user, { rawReport, mode = "weekly", style = "executive", format = "chat", scope = "", scopeLabel = "个人", refine = "" }, { signal = null } = {}) {
  const cleanRaw = String(rawReport || "").trim();
  if (!cleanRaw || cleanRaw.length > 30000) {
    throw Object.assign(new Error("汇报原文不能为空且不超过 30000 字"), { code: "INVALID_INPUT" });
  }

  const systemPrompt = buildReportPolishSystemPrompt({ mode, style, format, scope, scopeLabel, refine });
  const started = Date.now();
  const totalBudgetMs = 105000;
  const maxTokens = cleanRaw.length > 4000 ? 4500 : 3200;

  let result = await callChatCompletion({
    userId: user.id,
    feature: "polish_report",
    systemPrompt,
    userPrompt: cleanRaw,
    expectJson: true,
    maxTokens,
    timeoutMs: AI_REPORT_TIMEOUT_MS,
    signal
  });

  let parsed = result.finishReason === "length"
    ? null
    : extractPolishedReportPayload(result.content, { allowPlainText: false });

  const remaining = totalBudgetMs - (Date.now() - started);
  if (!parsed?.polishedText && remaining > 15000 && !signal?.aborted) {
    const retryHint = result.finishReason === "length"
      ? "\n\n重要补充：原稿条目较多，请务必进一步高度浓缩合并，将 polishedText 正文严格控制在 1000 字以内，确保 JSON 完整闭合，且正文内用「」代替英文双引号。"
      : "\n\n重要补充：请严格输出完整闭合的 JSON 对象，正文内用「」代替英文双引号。";
    console.warn(
      `[ai] polish_report retry model=${result.model} finish=${result.finishReason || "unknown"} rawLen=${cleanRaw.length} outLen=${String(result.content || "").length}`
    );
    result = await callChatCompletion({
      userId: user.id,
      feature: "polish_report",
      systemPrompt: `${systemPrompt}${retryHint}`,
      userPrompt: cleanRaw,
      expectJson: false,
      temperature: 0.1,
      maxTokens: 4500,
      timeoutMs: remaining,
      signal
    });
    parsed = extractPolishedReportPayload(result.content, { allowPlainText: result.finishReason !== "length" });
  }
  if (!parsed?.polishedText) {
    console.warn(
      `[ai] polish_report parse failed model=${result.model} finish=${result.finishReason || "unknown"} rawLen=${cleanRaw.length} outLen=${String(result.content || "").length}`
    );
    const msg = result.finishReason === "length"
      ? "汇报内容过长导致 AI 输出被截断，建议取消勾选部分事项或先点「更精简」后重试"
      : "AI 润色结果格式异常，请重试";
    throw Object.assign(new Error(msg), { code: "AI_PARSE_ERROR" });
  }

  return {
    model: result.model,
    polishedText: normalizeAiText(parsed.polishedText, { stripMarkdown: true }),
    highlights: Array.isArray(parsed.highlights) ? parsed.highlights.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : [],
    risks: Array.isArray(parsed.risks) ? parsed.risks.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : [],
    nextSuggestions: Array.isArray(parsed.nextSuggestions) ? parsed.nextSuggestions.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : []
  };
}

const REPORT_INSIGHTS_MARKER = "<<<复盘要点>>>";

export function buildReportPolishStreamSystemPrompt({ mode = "weekly", style = "executive", format = "chat", scope = "", scopeLabel = "个人", refine = "" } = {}) {
  const safeScopeLabel = String(scopeLabel || "个人").replace(/[\r\n]+/g, " ").trim().slice(0, 40) || "个人";
  const isAggregate = scope === "department" || scope === "project" || (!scope && /部门|团队|项目/.test(safeScopeLabel));

  const styleMap = {
    executive: "向管理层/老板汇报：结论先行、突出核心交付成果与量化结果、风险与需要协调的事项清晰置顶，语言精炼专业。",
    team: "团队内部同步：结构清晰、分模块列出已完成/推进中/下阶段计划与配合节点，方便跨部门对齐。",
    dingtalk: "钉钉/微信群快报：言简意赅、每条控制在 1~2 行内，手机端一眼扫完重点，不啰嗦。"
  };
  const styleDesc = Object.hasOwn(styleMap, style) ? styleMap[style] : "结构清晰、语言精炼专业。";

  const refineNote = refine === "compact"
    ? "额外精简指令：在原稿基础上进一步压缩篇幅约 40%，去掉重复铺垫与过程细节，每项工作尽量用 1 句凝练表达。"
    : refine === "result"
      ? "额外成果强化指令：优先把已完成的交付结果、关键进展与数据节点往前放，弱化日常琐碎动作，凸显实际产出。"
      : "";

  const formatRule = format === "formal"
    ? "排版要求：使用正式中文汇报结构（一、核心成果 / 二、推进中事项 / 三、下阶段计划 / 四、风险与需协调，子项用 1. 2. 编号），严禁出现 ###、##、** 等任何 Markdown 源码符号！"
    : format === "compact"
      ? "排版要求：使用精简清单体（用【模块名】+ 1. 2. 一行一条），严禁出现 ###、##、** 等任何 Markdown 源码符号！"
      : "排版要求：使用适合直接发钉钉/微信群聊的纯中文清爽排版（使用【模块名】、1. 2. 编号与 · 子项），严禁出现 ###、##、** 等任何 Markdown 源码符号！";

  const scopeGuidance = isAggregate
    ? `汇总专项要求（当前为多人/跨团队汇总，务必执行）：
1. 跨人合并去重：多位成员围绕同一项目或同一事项的零散进度，必须合并成一条主线进展（可在句尾括号简注主要参与人），绝不按人头机械罗列流水账。
2. 核心交付与卡点置顶：优先提炼整体交付结果；把所有阻塞卡点、逾期风险以及需要管理层拍板/跨部门协调的事项单独集中写清（注明涉及事项、责任人与卡点）。
3. 便于管理层 30 秒速览：高度浓缩合并同类常规事务，正文控制在 800~1600 字以内。`
    : `个人汇报专项要求：
1. 零散待办成果化：将零碎的今日小事与日常推进按项目或业务主题归类合并，提炼为清晰的阶段成果与推进结果，避免机械照抄流水账。
2. 严守事实边界：严格基于原文记录润色，绝不虚构未完成的指标、数据或结论。`;

  const modeLabel = mode === "monthly" ? "月报" : mode === "weekly" ? "周报" : "日报";
  return `你是资深企业运营与汇报顾问。
请基于用户提供的原始${safeScopeLabel}${modeLabel}素材，在不编造任何不存在事实的前提下，提炼润色为高质量工作汇报，并在正文结束后附简明复盘要点。
风格要求：${styleDesc}
${refineNote ? `${refineNote}\n` : ""}${scopeGuidance}
${formatRule}
输出格式要求（严格遵守，不要输出 JSON，不要加任何开场白或解释）：
1. 直接从第一行开始输出完整可直接复制或发群聊的纯中文汇报正文（禁止 Markdown 源码符号如 ###、**、\`\`\`）。
2. 正文全部写完后，另起一行输出独立分隔符 ${REPORT_INSIGHTS_MARKER}，并在其后按以下结构列出精炼复盘要点（每类 1~3 条，无风险则省略该类）：
${REPORT_INSIGHTS_MARKER}
【核心亮点】
- 亮点1
【需关注风险】
- 风险1
【下阶段建议】
- 建议1`;
}

export function splitStreamedPolishedReport(rawOutput) {
  const cleaned = String(rawOutput || "")
    .replace(/^\uFEFF/, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  if (!cleaned) {
    return { polishedText: "", highlights: [], risks: [], nextSuggestions: [] };
  }

  const markerIdx = cleaned.indexOf(REPORT_INSIGHTS_MARKER);
  const rawBody = markerIdx >= 0 ? cleaned.slice(0, markerIdx) : cleaned;
  const rawInsights = markerIdx >= 0 ? cleaned.slice(markerIdx + REPORT_INSIGHTS_MARKER.length) : "";

  const polishedText = normalizeAiText(rawBody, { stripMarkdown: true });
  const highlights = [];
  const risks = [];
  const nextSuggestions = [];

  if (rawInsights.trim()) {
    let bucket = null;
    for (const rawLine of rawInsights.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^[【[]?\s*(?:核心亮点|亮点)/.test(line)) { bucket = highlights; continue; }
      if (/^[【[]?\s*(?:需关注风险|风险|卡点)/.test(line)) { bucket = risks; continue; }
      if (/^[【[]?\s*(?:下阶段建议|建议|下周建议|下月建议)/.test(line)) { bucket = nextSuggestions; continue; }
      if (!bucket) continue;
      const item = normalizeAiText(
        line.replace(/^[-·•*]\s*/, "").replace(/^\d+[.、)）]\s*/, ""),
        { stripMarkdown: true }
      );
      if (!item || /^(?:无|暂无|暂无风险|无明显风险)[。.]?$/.test(item)) continue;
      if (bucket.length < 5) bucket.push(item);
    }
  }

  return { polishedText, highlights, risks, nextSuggestions };
}

export async function aiPolishReportStream(
  user,
  { rawReport, mode = "weekly", style = "executive", format = "chat", scope = "", scopeLabel = "个人", refine = "" } = {},
  { signal = null, emit = () => {} } = {}
) {
  const cleanRaw = String(rawReport || "").trim();
  if (!cleanRaw || cleanRaw.length > 30000) {
    throw Object.assign(new Error("汇报原文不能为空且不超过 30000 字"), { code: "INVALID_INPUT" });
  }
  if (signal?.aborted) {
    throw Object.assign(new Error("请求已取消"), { code: "CLIENT_ABORTED" });
  }

  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured || !cfg.enabled) {
    throw Object.assign(new Error("AI 服务尚未配置或已关闭，请联系超级管理员在设置中心配置模型 API Key"), { code: "AI_NOT_CONFIGURED" });
  }

  const safeBaseUrl = await validateSafeAiBaseUrl(cfg.baseUrl, { resolveDns: cfg.provider === "custom" });
  const inFlight = activeAiCallsByUser.get(user.id) || 0;
  if (inFlight >= MAX_CONCURRENT_AI_PER_USER) {
    throw Object.assign(new Error("你有多个 AI 请求正在处理中，请稍候完成后再试"), { code: "AI_RATE_LIMITED" });
  }

  activeAiCallsByUser.set(user.id, inFlight + 1);
  const started = Date.now();
  const systemPrompt = buildReportPolishStreamSystemPrompt({ mode, style, format, scope, scopeLabel, refine });
  const maxTokens = cleanRaw.length > 4000 ? 4800 : 3400;
  const routed = resolveModelForTier(cfg, "primary");
  const initialModel = routed.model;
  const fallbackModel = routed.fallbackModel;
  const isDashScope = /dashscope\.aliyuncs\.com/i.test(safeBaseUrl);
  const totalBudgetMs = 115000;
  const deadlineAt = started + totalBudgetMs;

  const streamSingleModel = async (targetModel, attemptDeadlineAt) => {
    const buildBody = (withDisableThinking) => {
      const body = {
        model: targetModel,
        temperature: 0.25,
        max_tokens: maxTokens,
        stream: true,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: cleanRaw }
        ]
      };
      if (withDisableThinking) body.enable_thinking = false;
      return body;
    };

    const doFetch = (withDisableThinking) => {
      const remaining = Math.max(10000, attemptDeadlineAt - Date.now());
      return fetch(`${safeBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify(buildBody(withDisableThinking)),
        redirect: "error",
        signal: buildCombinedSignal(remaining, signal)
      });
    };

    let response;
    let usedDisableThinking = isDashScope;
    try {
      response = await doFetch(usedDisableThinking);
      if (response.status === 400 && usedDisableThinking) {
        const probe = await response.clone().text().catch(() => "");
        if (/enable_thinking|thinking|unknown|unsupported/i.test(probe)) {
          usedDisableThinking = false;
          response = await doFetch(false);
        }
      }
    } catch (error) {
      if (signal?.aborted) throw Object.assign(new Error("请求已取消"), { code: "CLIENT_ABORTED" });
      const isTimeout = error?.name === "TimeoutError" || /timed out|timeout|aborted/i.test(String(error?.message || ""));
      return {
        ok: false,
        retryable: true,
        statusTag: isTimeout ? "timeout" : "network_error",
        clientHint: isTimeout ? "AI 响应超时，请稍后重试" : "AI 服务连接异常，请稍后重试"
      };
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      const rawMsg = errData?.error?.message || errData?.message || `HTTP ${response.status}`;
      console.warn(`[ai] stream polish HTTP ${response.status} model=${targetModel}:`, rawMsg);
      const clientHint = response.status === 401 || response.status === 403
        ? "模型 API Key 无效或权限不足，请在设置中心核对"
        : response.status === 429
          ? "上游模型调用频率受限，请稍后重试"
          : `AI 模型服务暂时不可用（HTTP ${response.status}）`;
      return {
        ok: false,
        retryable: response.status === 429 || response.status >= 500 || (response.status === 404 && targetModel !== cfg.model),
        statusTag: `http_${response.status}`,
        clientHint
      };
    }

    if (!response.body) {
      return { ok: false, retryable: true, statusTag: "no_stream_body", clientHint: "模型响应流异常，请稍后重试" };
    }

    emit("start", { model: targetModel });

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let sseBuffer = "";
    let rawAcc = "";
    let emittedLen = 0;
    let emittedAnyDelta = false;
    let reachedInsights = false;
    let insideThink = false;
    let promptTokens = 0;
    let completionTokens = 0;
    const guardLen = REPORT_INSIGHTS_MARKER.length;

    const pushDelta = (deltaText) => {
      if (!deltaText) return;
      rawAcc += deltaText;

      if (rawAcc.includes("<think>")) {
        const endIdx = rawAcc.indexOf("</think>");
        if (endIdx < 0) {
          insideThink = true;
          return;
        }
        rawAcc = rawAcc.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^\s+/, "");
        insideThink = false;
      }
      if (insideThink || reachedInsights) return;

      const markerIdx = rawAcc.indexOf(REPORT_INSIGHTS_MARKER);
      if (markerIdx >= 0) {
        const safeDelta = rawAcc.slice(emittedLen, markerIdx);
        if (safeDelta) {
          emittedLen = markerIdx;
          emittedAnyDelta = true;
          emit("delta", { text: safeDelta });
        }
        reachedInsights = true;
        emit("stage", { stage: "insights" });
        return;
      }

      const safeEnd = Math.max(emittedLen, rawAcc.length - guardLen);
      if (safeEnd > emittedLen) {
        const safeDelta = rawAcc.slice(emittedLen, safeEnd);
        emittedLen = safeEnd;
        emittedAnyDelta = true;
        emit("delta", { text: safeDelta });
      }
    };

    const consumeDataLine = (rawPayload) => {
      const payload = rawPayload.trim();
      if (!payload || payload === "[DONE]") return;
      let parsed;
      try { parsed = JSON.parse(payload); } catch { return; }
      if (parsed?.usage) {
        if (parsed.usage.prompt_tokens) promptTokens = Number(parsed.usage.prompt_tokens) || promptTokens;
        if (parsed.usage.completion_tokens) completionTokens = Number(parsed.usage.completion_tokens) || completionTokens;
      }
      const delta = parsed?.choices?.[0]?.delta;
      if (typeof delta?.content === "string" && delta.content) {
        pushDelta(delta.content);
      } else if (Array.isArray(delta?.content)) {
        for (const part of delta.content) {
          if (typeof part === "string" && part) pushDelta(part);
          else if (part && typeof part.text === "string" && part.text) pushDelta(part.text);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        const lines = sseBuffer.split(/\r?\n/);
        sseBuffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          consumeDataLine(trimmed.slice(5));
        }
      }
      if (sseBuffer.trim().startsWith("data:")) {
        consumeDataLine(sseBuffer.trim().slice(5));
      }
    } catch (error) {
      if (signal?.aborted) throw Object.assign(new Error("请求已取消"), { code: "CLIENT_ABORTED" });
      console.warn(`[ai] stream polish interrupted model=${targetModel} emitted=${emittedAnyDelta}:`, error?.message || error);
      return {
        ok: false,
        retryable: !emittedAnyDelta,
        statusTag: "stream_error",
        clientHint: "AI 流式生成中断，请稍后重试"
      };
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }

    // Flush any tail text left in the guard buffer if marker never appeared
    if (!reachedInsights && !insideThink && rawAcc.length > emittedLen) {
      const tail = rawAcc.slice(emittedLen);
      if (tail) {
        emittedLen = rawAcc.length;
        emit("delta", { text: tail });
      }
    }

    const finalParsed = splitStreamedPolishedReport(rawAcc);
    if (!finalParsed.polishedText) {
      return {
        ok: false,
        retryable: !emittedAnyDelta,
        statusTag: "empty_stream",
        clientHint: "AI 未返回有效润色内容，请稍后重试"
      };
    }

    return {
      ok: true,
      model: targetModel,
      promptTokens,
      completionTokens,
      ...finalParsed
    };
  };

  try {
    const firstDeadlineAt = fallbackModel
      ? started + Math.min(totalBudgetMs, Math.max(25000, Math.floor(totalBudgetMs * 0.65)))
      : deadlineAt;

    let attempt = await streamSingleModel(initialModel, firstDeadlineAt);
    let usedFallback = false;

    if (!attempt.ok && attempt.retryable && fallbackModel && !signal?.aborted && (deadlineAt - Date.now()) > 12000) {
      console.warn(`[ai] stream polish fallback from=${initialModel} to=${fallbackModel} reason=${attempt.statusTag}`);
      const second = await streamSingleModel(fallbackModel, deadlineAt);
      attempt = second;
      if (second.ok) usedFallback = true;
    }

    const durationMs = Date.now() - started;
    if (!attempt.ok) {
      await recordAiUsage({
        userId: user.id,
        feature: "polish_report",
        model: usedFallback ? fallbackModel : initialModel,
        durationMs,
        status: attempt.statusTag || "error"
      });
      throw Object.assign(
        new Error(attempt.clientHint || "AI 润色失败，请稍后重试"),
        { code: "AI_UPSTREAM_ERROR" }
      );
    }

    await recordAiUsage({
      userId: user.id,
      feature: "polish_report",
      model: attempt.model,
      promptTokens: attempt.promptTokens,
      completionTokens: attempt.completionTokens,
      durationMs,
      status: usedFallback ? "fallback_ok" : "ok"
    });

    const payload = {
      model: attempt.model,
      polishedText: attempt.polishedText,
      highlights: attempt.highlights,
      risks: attempt.risks,
      nextSuggestions: attempt.nextSuggestions
    };
    emit("done", payload);
    return payload;
  } finally {
    const cur = activeAiCallsByUser.get(user.id) || 1;
    if (cur <= 1) activeAiCallsByUser.delete(user.id);
    else activeAiCallsByUser.set(user.id, cur - 1);
  }
}

/**
 * Slim table rows before sending to the LLM:
 * - In monthly assessment mode, keep ONLY non-empty week entries as `{ i, p, d }` and omit redundant progress/next fields.
 * - Separates all-empty rows so they never consume LLM tokens.
 */
export function compactTableRowsForAi(rows = [], { isAssessment = false, weekCount = 4 } = {}) {
  const safeWeekCount = Math.max(1, Math.min(6, Number(weekCount) || 4));
  const activeRows = [];
  const passthroughRows = [];

  for (const r of Array.isArray(rows) ? rows : []) {
    const id = String(r?.id || "").slice(0, 120);
    const name = String(r?.name || "").trim().slice(0, 160);
    if (!id || !name) continue;

    if (isAssessment) {
      const compactWeeks = [];
      if (Array.isArray(r?.weeks)) {
        r.weeks.forEach((w, idx) => {
          if (!w || typeof w !== "object") return;
          const wi = Number.isInteger(Number(w.i)) ? Number(w.i) : idx;
          if (wi < 0 || wi >= safeWeekCount) return;
          const p = String(w.p ?? w.plan ?? "").trim().slice(0, 360);
          const d = String(w.d ?? w.done ?? "").trim().slice(0, 360);
          if (p || d) compactWeeks.push({ i: wi, p, d });
        });
      }
      if (!compactWeeks.length) {
        passthroughRows.push({
          id,
          weeks: Array.from({ length: safeWeekCount }, () => ({ plan: "", done: "" }))
        });
      } else {
        activeRows.push({ id, name, w: compactWeeks });
      }
    } else {
      const p = String(r?.progress ?? r?.p ?? "").trim().slice(0, 900);
      const n = String(r?.next ?? r?.n ?? "").trim().slice(0, 400);
      const s = String(r?.status ?? r?.s ?? "").trim().slice(0, 20);
      const hasProgress = Boolean(p && p !== "—" && p !== "-");
      const hasNext = Boolean(n && n !== "—" && n !== "-");
      if (!hasProgress && !hasNext) {
        passthroughRows.push({ id, progress: p || "—", next: n || "—" });
      } else {
        activeRows.push({ id, name, s, p: p || "—", n: n || "—" });
      }
    }
  }

  return { activeRows, passthroughRows, weekCount: safeWeekCount };
}

async function runWithConcurrency(items, maxWorkers, workerFn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(maxWorkers, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const current = nextIdx;
        nextIdx += 1;
        results[current] = await workerFn(items[current], current);
      }
    })
  );
  return results;
}

export async function aiPolishReportTable(user, {
  rows = [],
  mode = "weekly",
  scopeLabel = "个人",
  layout = "standard", // "standard" | "assessment"
  weekLabels = [],
  weekCount = 0,
  refine = "" // "" | "compact" | "result"
} = {}, { signal = null } = {}) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 80) {
    throw Object.assign(new Error("表格汇报项数量需在 1~80 项之间"), { code: "INVALID_INPUT" });
  }

  const isAssessment = mode === "monthly" && layout === "assessment";
  const inferredWeekCount = Number(weekCount) || (Array.isArray(weekLabels) && weekLabels.length ? weekLabels.length : 4);
  const { activeRows, passthroughRows, weekCount: safeWeekCount } = compactTableRowsForAi(rows, {
    isAssessment,
    weekCount: inferredWeekCount
  });

  if (!activeRows.length && !passthroughRows.length) {
    throw Object.assign(new Error("没有可提炼的表格内容"), { code: "INVALID_INPUT" });
  }

  if (!activeRows.length) {
    return {
      model: "",
      summary: "当前表格项暂无待提炼的进展文本",
      rows: passthroughRows
    };
  }

  // Reserve a single outer concurrency slot so internal parallel chunks never exceed per-user guard
  const inFlight = activeAiCallsByUser.get(user.id) || 0;
  if (inFlight >= MAX_CONCURRENT_AI_PER_USER) {
    throw Object.assign(new Error("你有多个 AI 请求正在处理中，请稍候完成后再试"), { code: "AI_RATE_LIMITED" });
  }
  activeAiCallsByUser.set(user.id, inFlight + 1);

  try {
    const safeScope = String(scopeLabel || "个人").replace(/[\r\n]+/g, " ").trim().slice(0, 40) || "个人";
    const modeLabel = mode === "monthly" ? "月报" : mode === "weekly" ? "周报" : "日报";
    const refineInstruction = refine === "compact"
      ? "精简要求：每个单元格压到 1 句凝练短语（15~40字），去掉一切冗余过程词。"
      : refine === "result"
        ? "成果要求：优先突出已交付成果、量化结果和推进状态，结论前置。"
        : "提炼要求：将多日零散流水账压缩为适合直接填进 Excel 考核表的干练中文短句，去除重复与口语词。";

    const weekIndexHint = Array.isArray(weekLabels) && weekLabels.length
      ? weekLabels.slice(0, safeWeekCount).map((lbl, idx) => `${idx}=${lbl}`).join("，")
      : `0..${safeWeekCount - 1}`;

    const systemPrompt = isAssessment
      ? `你是企业运营与 Excel 月报提炼助手。请把用户提供的${safeScope}${modeLabel}表格行中非空周次提炼为干净、紧凑、可直接填进公司月报考核表的表述。
输入格式：每行含 id、name 与仅包含非空周次的数组 w（元素字段 i=周次索引[${weekIndexHint}]，p=工作计划，d=完成情况）。
规则：
1. 严守事实边界，绝不编造不存在的数据或进度。
2. ${refineInstruction}
3. 严格保留输入每条 id 及每个非空周次的索引 i，严禁 Markdown 符号（###、** 等）。
4. 严格输出合法 JSON：
{
  "summary": "一句话概括提炼重点（25字内）",
  "rows": [
    { "id": "原样id", "w": [{ "i": 0, "p": "提炼后的计划", "d": "提炼后的完成情况" }] }
  ]
}`
      : `你是企业运营与 Excel 汇报提炼助手。请把用户提供的${safeScope}${modeLabel}表格行内容提炼为干净、紧凑、可直接填进公司工作汇报 Excel 表的表述。
输入格式：每行含 id、name、s(状态)、p(本期进展)、n(下阶段计划)。
规则：
1. 严守事实边界，绝不编造不存在的数据或完成状态；原为 "—" 的计划保持 "—"。
2. ${refineInstruction}
3. 严格保留输入每条 id，严禁 Markdown 符号（###、** 等）。
4. 严格输出合法 JSON：
{
  "summary": "一句话概括提炼重点（25字内）",
  "rows": [
    { "id": "原样id", "p": "提炼后的本期进展与完成情况", "n": "提炼后的下阶段计划（无则写 —）" }
  ]
}`;

    const batchSize = isAssessment ? 6 : 8;
    const chunks = [];
    for (let i = 0; i < activeRows.length; i += batchSize) {
      chunks.push(activeRows.slice(i, i + batchSize));
    }

    const totalStart = Date.now();
    const totalDeadlineAt = totalStart + 105000;

    const processChunk = async (chunk) => {
      const userPrompt = JSON.stringify({ rows: chunk });
      const callOnce = async (expectJson, temperature) => {
        const remaining = totalDeadlineAt - Date.now();
        if (remaining < 6000) {
          throw Object.assign(new Error("AI 表格提炼超时，请稍后重试"), { code: "AI_UPSTREAM_ERROR", isTimeout: true });
        }
        return callChatCompletion({
          userId: user.id,
          feature: "polish_report_table",
          systemPrompt,
          userPrompt,
          expectJson,
          temperature,
          maxTokens: 3600,
          bypassLimit: true,
          timeoutMs: Math.min(AI_TABLE_BATCH_TIMEOUT_MS, remaining),
          modelTier: "fast",
          signal
        });
      };

      let result;
      try {
        result = await callOnce(true, 0.2);
      } catch (err) {
        if (signal?.aborted || err?.code === "CLIENT_ABORTED") throw err;
        // One automatic retry on transient timeout/upstream hiccup if enough time budget remains
        if ((totalDeadlineAt - Date.now()) > 18000) {
          result = await callOnce(true, 0.15);
        } else {
          throw err;
        }
      }

      let parsed = extractJsonFromText(result.content);
      if (!Array.isArray(parsed?.rows) && (totalDeadlineAt - Date.now()) > 15000 && !signal?.aborted) {
        result = await callOnce(false, 0.1);
        parsed = extractJsonFromText(result.content);
      }
      if (!Array.isArray(parsed?.rows)) {
        throw Object.assign(new Error("AI 表格提炼结果格式异常，请重试"), { code: "AI_PARSE_ERROR" });
      }

      const chunkAllowedIds = new Set(chunk.map((r) => r.id));
      const chunkOut = [];
      for (const r of parsed.rows) {
        const id = String(r?.id || "");
        if (!chunkAllowedIds.has(id)) continue;
        if (isAssessment) {
          const fullWeeks = Array.from({ length: safeWeekCount }, () => ({ plan: "", done: "" }));
          const rawWeeks = Array.isArray(r?.w) ? r.w : (Array.isArray(r?.weeks) ? r.weeks : []);
          rawWeeks.forEach((w, idx) => {
            if (!w || typeof w !== "object") return;
            const wi = Number.isInteger(Number(w.i)) ? Number(w.i) : idx;
            if (wi < 0 || wi >= safeWeekCount) return;
            fullWeeks[wi] = {
              plan: normalizeAiText(w.p ?? w.plan ?? "", { stripMarkdown: true }),
              done: normalizeAiText(w.d ?? w.done ?? "", { stripMarkdown: true })
            };
          });
          chunkOut.push({ id, weeks: fullWeeks });
        } else {
          chunkOut.push({
            id,
            progress: normalizeAiText(r?.p ?? r?.progress ?? "", { stripMarkdown: true }),
            next: normalizeAiText(r?.n ?? r?.next ?? "—", { stripMarkdown: true }) || "—"
          });
        }
      }

      return {
        model: result.model,
        summary: normalizeAiText(parsed.summary || "", { stripMarkdown: true }),
        rows: chunkOut
      };
    };

    const batchResults = await runWithConcurrency(chunks, 3, processChunk);
    const outRows = [...passthroughRows];
    let model = "";
    let summary = "";

    for (const br of batchResults) {
      if (!model && br.model) model = br.model;
      if (!summary && br.summary) summary = br.summary;
      outRows.push(...br.rows);
    }

    return {
      model,
      summary: summary || `已完成 ${activeRows.length} 项表格内容提炼去重`,
      rows: outRows
    };
  } finally {
    const cur = activeAiCallsByUser.get(user.id) || 1;
    if (cur <= 1) activeAiCallsByUser.delete(user.id);
    else activeAiCallsByUser.set(user.id, cur - 1);
  }
}

