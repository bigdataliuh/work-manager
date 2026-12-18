import { decryptSecret, encryptSecret, maskSecret } from "./crypto-utils.js";
import { getDbPool } from "./db.js";

export const AI_PROVIDER_PRESETS = {
  dashscope: {
    label: "阿里云百炼（通义千问）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: ["qwen-plus", "qwen-turbo", "qwen-max", "deepseek-v3"]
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
    defaultModel: "moonshot-v1-8k",
    models: ["moonshot-v1-8k", "moonshot-v1-32k"]
  },
  zhipu: {
    label: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4-plus",
    models: ["glm-4-plus", "glm-4-flash"]
  },
  custom: {
    label: "自定义 OpenAI 兼容接口",
    baseUrl: "",
    defaultModel: "qwen-plus",
    models: []
  }
};

const DEFAULT_HOURLY_LIMIT = 30;
const AI_TIMEOUT_MS = 35000;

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
  const apiKey = dbApiKey || envApiKey;
  const keySource = dbApiKey ? "db" : (envApiKey ? "env" : "none");

  const provider = map.get("ai_provider") || process.env.AI_PROVIDER || "dashscope";
  const preset = AI_PROVIDER_PRESETS[provider] || AI_PROVIDER_PRESETS.dashscope;
  const baseUrl = (map.get("ai_base_url") || process.env.AI_BASE_URL || preset.baseUrl || "").replace(/\/+$/, "");
  const model = map.get("ai_model") || process.env.AI_MODEL || preset.defaultModel || "qwen-plus";
  const enabledSetting = map.get("ai_enabled");
  const enabled = enabledSetting === undefined ? Boolean(apiKey) : enabledSetting === "true";
  const rawLimit = Number(map.get("ai_hourly_limit") || process.env.AI_HOURLY_LIMIT || DEFAULT_HOURLY_LIMIT);
  const hourlyLimit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 500 ? rawLimit : DEFAULT_HOURLY_LIMIT;

  return {
    provider,
    baseUrl,
    model,
    apiKey,
    keySource,
    enabled,
    configured: Boolean(apiKey && baseUrl && model),
    hourlyLimit
  };
}

export async function saveAiConfig(actorUserId, payload = {}) {
  const provider = AI_PROVIDER_PRESETS[payload.provider] ? payload.provider : "dashscope";
  const preset = AI_PROVIDER_PRESETS[provider];
  const baseUrl = String(payload.baseUrl || preset.baseUrl || "").trim().replace(/\/+$/, "");
  if (!baseUrl || !/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
    throw Object.assign(new Error("请填写合法的 API Base URL（以 https:// 开头）"), { code: "INVALID_AI_CONFIG" });
  }
  const model = String(payload.model || preset.defaultModel || "qwen-plus").trim().slice(0, 80);
  if (!model) throw Object.assign(new Error("请填写模型名称（如 qwen-plus）"), { code: "INVALID_AI_CONFIG" });

  const hourlyLimit = Number(payload.hourlyLimit || DEFAULT_HOURLY_LIMIT);
  const safeLimit = Number.isInteger(hourlyLimit) && hourlyLimit >= 1 && hourlyLimit <= 500 ? hourlyLimit : DEFAULT_HOURLY_LIMIT;
  const enabled = payload.enabled === false ? "false" : "true";

  await upsertSetting("ai_provider", provider, actorUserId);
  await upsertSetting("ai_base_url", baseUrl, actorUserId);
  await upsertSetting("ai_model", model, actorUserId);
  await upsertSetting("ai_enabled", enabled, actorUserId);
  await upsertSetting("ai_hourly_limit", String(safeLimit), actorUserId);

  if (payload.clearApiKey) {
    await upsertSetting("ai_api_key_enc", "", actorUserId);
  } else if (typeof payload.apiKey === "string" && payload.apiKey.trim()) {
    await upsertSetting("ai_api_key_enc", encryptSecret(payload.apiKey.trim()), actorUserId);
  }

  return getAdminAiConfigView();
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
    hourlyLimit: cfg.hourlyLimit,
    presets: AI_PROVIDER_PRESETS,
    usage7d: {
      totalCalls: Number(summaryRows[0]?.total_calls || 0),
      activeUsers: Number(summaryRows[0]?.active_users || 0),
      totalTokens: Number(summaryRows[0]?.total_tokens || 0),
      byFeature: byFeatureRows.map((r) => ({ feature: r.feature, calls: Number(r.calls) }))
    }
  };
}

async function getUserHourlyUsage(userId) {
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total
       FROM ai_usage_logs
      WHERE user_id = ?
        AND created_at >= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 1 HOUR)
        AND status = 'ok'`,
    [userId]
  );
  return Number(rows[0]?.total || 0);
}

export async function getUserAiStatus(userId) {
  const [cfg, usedThisHour] = await Promise.all([loadAiRuntimeConfig(), getUserHourlyUsage(userId)]);
  return {
    available: Boolean(cfg.configured && cfg.enabled),
    configured: cfg.configured,
    enabled: cfg.enabled,
    provider: cfg.provider,
    providerLabel: AI_PROVIDER_PRESETS[cfg.provider]?.label || cfg.provider,
    model: cfg.model,
    hourlyLimit: cfg.hourlyLimit,
    usedThisHour,
    remainingThisHour: Math.max(0, cfg.hourlyLimit - usedThisHour)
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

export function extractJsonFromText(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Strip ```json ... ``` fences or locate outermost {...}
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // continue
      }
    }
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function recordAiUsage({ userId, feature, model, promptTokens = 0, completionTokens = 0, durationMs = 0, status = "ok" }) {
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

async function callChatCompletion({ userId, feature, systemPrompt, userPrompt, expectJson = true, temperature = 0.25, bypassLimit = false }) {
  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured || !cfg.enabled) {
    throw Object.assign(new Error("AI 服务尚未配置或已关闭，请联系超级管理员在设置中心配置阿里云百炼 API Key"), { code: "AI_NOT_CONFIGURED" });
  }

  if (!bypassLimit) {
    const used = await getUserHourlyUsage(userId);
    if (used >= cfg.hourlyLimit) {
      throw Object.assign(new Error(`你本小时的 AI 调用次数已达上限（${cfg.hourlyLimit} 次/小时），请稍后再试`), { code: "AI_RATE_LIMITED" });
    }
  }

  const started = Date.now();
  const body = {
    model: cfg.model,
    temperature,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ]
  };
  if (expectJson) {
    body.response_format = { type: "json_object" };
  }

  let response;
  try {
    response = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(AI_TIMEOUT_MS)
    });
  } catch (error) {
    await recordAiUsage({ userId, feature, model: cfg.model, durationMs: Date.now() - started, status: "network_error" });
    throw Object.assign(new Error(`AI 接口请求超时或网络异常：${error?.message || "连接失败"}`), { code: "AI_UPSTREAM_ERROR" });
  }

  const data = await response.json().catch(() => ({}));
  const durationMs = Date.now() - started;

  if (!response.ok) {
    await recordAiUsage({ userId, feature, model: cfg.model, durationMs, status: `http_${response.status}` });
    const msg = data?.error?.message || data?.message || `HTTP ${response.status}`;
    throw Object.assign(new Error(`AI 模型返回错误：${msg}`), { code: "AI_UPSTREAM_ERROR" });
  }

  const content = data?.choices?.[0]?.message?.content || "";
  const promptTokens = Number(data?.usage?.prompt_tokens || 0);
  const completionTokens = Number(data?.usage?.completion_tokens || 0);
  await recordAiUsage({ userId, feature, model: cfg.model, promptTokens, completionTokens, durationMs, status: "ok" });

  return { content, model: cfg.model, durationMs, promptTokens, completionTokens };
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
  const dt = new Date(`${dayKey}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return dayKey;
  dt.setDate(dt.getDate() + delta);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

const MENTION_STOP_RE = /[\s@,，。；;:：、()[\]{}<>《》"'“”‘’!?！？]/;
const EMAIL_LOCAL_RE = /[A-Za-z0-9._+-]/;

export function normalizeMentionTextToChinese(text, mentionUsers = []) {
  const input = String(text || "");
  if (!input || !input.includes("@") || !Array.isArray(mentionUsers) || !mentionUsers.length) return input;
  const byUsername = new Map();
  for (const u of mentionUsers) {
    const uname = String(u?.username || "").trim().toLowerCase();
    const label = String(u?.displayName || u?.display_name || "").trim();
    if (uname && label) byUsername.set(uname, label);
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

export function localParseNaturalInput({ text, todayKey, categories = ["日常任务"], projects = [], mentionUsers = [] }) {
  const raw = String(text || "").trim();
  const baseDay = /^\d{4}-\d{2}-\d{2}$/.test(todayKey) ? todayKey : new Date().toISOString().slice(0, 10);
  const baseDate = new Date(`${baseDay}T00:00:00`);
  const baseDow = baseDate.getDay() === 0 ? 7 : baseDate.getDay(); // 1..7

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
        const y = baseDate.getFullYear();
        const m = String(Number(mdMatch[1])).padStart(2, "0");
        const d = String(Number(mdMatch[2])).padStart(2, "0");
        deadlineDate = `${y}-${m}-${d}`;
        planDay = deadlineDate;
      }
    }
  }

  let priority = "中";
  if (/紧急|加急|立刻|马上|高优|重要|务必|P0|P1/i.test(raw)) priority = "高";
  else if (/低优|不急|有空|P3/i.test(raw)) priority = "低";

  let category = categories[0] || "日常任务";
  if (priority === "高" && categories.includes("紧急任务")) category = "紧急任务";
  else if (/审批|盖章|合同|报销|财务|发票|采购|行政/.test(raw) && categories.includes("行政商务流程")) category = "行政商务流程";
  else if (/临时|顺便|杂事/.test(raw) && categories.includes("临时事项")) category = "临时事项";

  let projectId = null;
  for (const p of projects) {
    if (p?.name && raw.includes(p.name)) {
      projectId = Number(p.id);
      break;
    }
  }

  const mentioned = [];
  const seenMentionIds = new Set();
  for (const u of mentionUsers) {
    if (!u) continue;
    const uname = String(u.username || "").trim();
    const dname = String(u.displayName || "").trim();
    const matched = (uname && raw.toLowerCase().includes(`@${uname.toLowerCase()}`)) || (dname && raw.includes(`@${dname}`));
    if (matched && !seenMentionIds.has(u.id ?? uname)) {
      seenMentionIds.add(u.id ?? uname);
      mentioned.push(`@${dname || uname}`);
    }
  }

  const cleanedTitle = raw
    .replace(/(本|这|下)?周[一二三四五六日天](前|之前|截止)?/g, "")
    .replace(/(今天|今日|明天|后天)(前|之前|截止)?/g, "")
    .replace(/\d{1,2}月\d{1,2}[日号]?(前|之前|截止)?/g, "")
    .replace(/(高优先级|高优|紧急|加急|低优先级|低优)/g, "")
    .replace(/[，,。；;]+/g, " ")
    .trim()
    .slice(0, 80) || raw.slice(0, 80);

  return {
    engine: "rules",
    summary: "已使用本地智能语义规则解析（配置阿里云百炼 API Key 后可解锁深度多任务拆解与语境理解）",
    tasks: [
      {
        name: cleanedTitle,
        category,
        projectId,
        priority,
        status: "进行中",
        deadlineMode: deadlineDate ? "date" : "none",
        deadlineDate,
        deadlineText: "",
        responsible: "我",
        participants: mentioned.join(" "),
        description: raw.length > 60 ? raw : "",
        checklist: [],
        dailyPlans: [{ day: planDay, title: cleanedTitle, content: "" }]
      }
    ]
  };
}

// ---- 1. Natural Language / Voice Quick Capture (TickTick AI Capture) ----

export async function aiParseNaturalInput(user, { text, todayKey, categories = [], projects = [], mentionUsers = [] }) {
  const cleanText = String(text || "").trim();
  if (!cleanText || cleanText.length > 4000) {
    throw Object.assign(new Error("请输入要解析的内容（不超过 4000 字）"), { code: "INVALID_INPUT" });
  }
  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured || !cfg.enabled) {
    return localParseNaturalInput({ text: cleanText, todayKey, categories, projects, mentionUsers });
  }

  const weekdayName = ["日", "一", "二", "三", "四", "五", "六"][new Date(`${todayKey}T00:00:00`).getDay()] || "";
  const systemPrompt = `你是专业高效的中文工作任务智能解析助手（对标滴答清单 AI）。
当前日期是 ${todayKey}（周${weekdayName}）。
可用分类列表：${JSON.stringify(categories.length ? categories : ["日常任务", "紧急任务", "临时事项", "行政商务流程"])}
可用项目组列表：${JSON.stringify(projects.map((p) => ({ id: p.id, name: p.name })))}
可 @ 同事列表：${JSON.stringify(mentionUsers.slice(0, 60).map((u) => ({ username: u.username, name: u.displayName, dept: u.departmentName || "" })))}

请将用户输入的一句话、语音转写或安排拆解为结构化 JSON：
{
  "summary": "一句话概括解析结果",
  "tasks": [
    {
      "name": "清晰简洁的任务标题（不超过40字）",
      "category": "必须从可用分类列表选一项",
      "projectId": null或匹配到的项目组数字id,
      "priority": "高"|"中"|"低",
      "deadlineMode": "none"|"date"|"text",
      "deadlineDate": "YYYY-MM-DD或空字符串",
      "deadlineText": "仅当deadlineMode为text时填写",
      "responsible": "负责人姓名，未指定填 我",
      "participants": "若提到同事请转为 @中文姓名 空格分隔（使用同事列表中的 name 字段，严禁使用拼音 username），否则空字符串",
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
2. 如果输入包含多个独立事项，拆分成多条 tasks；如果是一个任务配多天动作，拆成 1 条 task + 多条 dailyPlans。
3. 只输出合法 JSON，不要额外解释。`;

  const result = await callChatCompletion({
    userId: user.id,
    feature: "parse_input",
    systemPrompt,
    userPrompt: cleanText,
    expectJson: true
  });

  const parsed = extractJsonFromText(result.content);
  if (!parsed || !Array.isArray(parsed.tasks) || !parsed.tasks.length) {
    return localParseNaturalInput({ text: cleanText, todayKey, categories, projects, mentionUsers });
  }

  const validProjectIds = new Set(projects.map((p) => Number(p.id)));
  const safeTasks = parsed.tasks.slice(0, 12).map((t) => ({
    name: normalizeMentionTextToChinese(String(t?.name || "").trim(), mentionUsers).slice(0, 100),
    category: categories.includes(t?.category) ? t.category : (categories[0] || "日常任务"),
    projectId: validProjectIds.has(Number(t?.projectId)) ? Number(t.projectId) : null,
    priority: ["高", "中", "低"].includes(t?.priority) ? t.priority : "中",
    status: "进行中",
    deadlineMode: ["none", "date", "text"].includes(t?.deadlineMode) ? t.deadlineMode : (t?.deadlineDate ? "date" : "none"),
    deadlineDate: /^\d{4}-\d{2}-\d{2}$/.test(String(t?.deadlineDate || "")) ? String(t.deadlineDate) : "",
    deadlineText: String(t?.deadlineText || "").trim().slice(0, 60),
    responsible: normalizeMentionTextToChinese(String(t?.responsible || "我").trim(), mentionUsers).slice(0, 40),
    participants: normalizeMentionTextToChinese(String(t?.participants || "").trim(), mentionUsers).slice(0, 200),
    description: normalizeMentionTextToChinese(normalizeAiText(t?.description || ""), mentionUsers).slice(0, 1000),
    checklist: Array.isArray(t?.checklist) ? t.checklist.map((s) => normalizeAiText(s || "")).filter(Boolean).slice(0, 10) : [],
    dailyPlans: Array.isArray(t?.dailyPlans)
      ? t.dailyPlans
          .filter((p) => p && (p.title || p.content))
          .slice(0, 10)
          .map((p) => ({
            day: /^\d{4}-\d{2}-\d{2}$/.test(String(p.day || "")) ? String(p.day) : todayKey,
            title: normalizeMentionTextToChinese(normalizeAiText(p.title || p.content || ""), mentionUsers).slice(0, 100),
            content: normalizeMentionTextToChinese(normalizeAiText(p.content || ""), mentionUsers).slice(0, 300)
          }))
      : []
  })).filter((t) => t.name);

  return {
    engine: "ai",
    model: result.model,
    summary: normalizeAiText(parsed.summary || `AI 已解析出 ${safeTasks.length} 项任务`),
    tasks: safeTasks
  };
}

// ---- 2. AI Task Breakdown (TickTick AI Breakdown) ----

export async function aiBreakdownTask(user, { name, description = "", category = "", deadlineDate = "", todayKey }) {
  const cleanName = String(name || "").trim();
  if (!cleanName) throw Object.assign(new Error("请先填写任务名称"), { code: "INVALID_INPUT" });

  const systemPrompt = `你是擅长项目推进与任务拆解的中文效率专家（对标滴答清单 AI 拆解）。
当前日期：${todayKey}。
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
分类：${category || "日常任务"}
截止日期：${deadlineDate || "未指定"}
任务说明：${description || "无"}`;

  const result = await callChatCompletion({
    userId: user.id,
    feature: "breakdown",
    systemPrompt,
    userPrompt,
    expectJson: true
  });

  const parsed = extractJsonFromText(result.content);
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
            day: /^\d{4}-\d{2}-\d{2}$/.test(String(p.day || "")) ? String(p.day) : todayKey,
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

  const systemPrompt = `你是企业级会议纪要与行动项提炼专家（对标滴答清单 AI 摘要与飞书妙记）。
当前日期：${todayKey}。
可用分类：${JSON.stringify(categories.length ? categories : ["日常任务", "紧急任务", "临时事项", "行政商务流程"])}
可用项目组：${JSON.stringify(projects.map((p) => ({ id: p.id, name: p.name })))}
团队成员：${JSON.stringify(mentionUsers.slice(0, 60).map((u) => ({ username: u.username, name: u.displayName, dept: u.departmentName || "" })))}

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
      "participants": "若提到同事请用 @中文姓名 空格分隔（使用团队成员列表中的 name 字段，严禁使用拼音 username）",
      "description": "任务背景与交付要求",
      "firstDayPlan": { "day": "YYYY-MM-DD", "title": "第一步落地动作" }
    }
  ]
}`;

  const result = await callChatCompletion({
    userId: user.id,
    feature: "meeting_extract",
    systemPrompt,
    userPrompt: cleanText,
    expectJson: true
  });

  const parsed = extractJsonFromText(result.content);
  if (!parsed) throw Object.assign(new Error("AI 纪要解析异常，请重试"), { code: "AI_PARSE_ERROR" });

  const validProjectIds = new Set(projects.map((p) => Number(p.id)));
  const actionItems = (Array.isArray(parsed.actionItems) ? parsed.actionItems : []).slice(0, 15).map((item) => ({
    name: normalizeMentionTextToChinese(String(item?.name || "").trim(), mentionUsers).slice(0, 100),
    category: categories.includes(item?.category) ? item.category : (categories[0] || "日常任务"),
    projectId: validProjectIds.has(Number(item?.projectId)) ? Number(item.projectId) : null,
    priority: ["高", "中", "低"].includes(item?.priority) ? item.priority : "中",
    deadlineMode: /^\d{4}-\d{2}-\d{2}$/.test(String(item?.deadlineDate || "")) ? "date" : "none",
    deadlineDate: /^\d{4}-\d{2}-\d{2}$/.test(String(item?.deadlineDate || "")) ? String(item.deadlineDate) : "",
    deadlineText: "",
    responsible: normalizeMentionTextToChinese(String(item?.responsible || "我").trim(), mentionUsers).slice(0, 40),
    participants: normalizeMentionTextToChinese(String(item?.participants || "").trim(), mentionUsers).slice(0, 200),
    description: normalizeMentionTextToChinese(String(item?.description || "").trim(), mentionUsers).slice(0, 800),
    dailyPlans: item?.firstDayPlan?.title
      ? [{
          day: /^\d{4}-\d{2}-\d{2}$/.test(String(item.firstDayPlan.day || "")) ? String(item.firstDayPlan.day) : todayKey,
          title: normalizeMentionTextToChinese(String(item.firstDayPlan.title).trim(), mentionUsers).slice(0, 100),
          content: ""
        }]
      : []
  })).filter((i) => i.name);

  return {
    model: result.model,
    summary: normalizeAiText(parsed.summary || ""),
    decisions: Array.isArray(parsed.decisions) ? parsed.decisions.map((d) => normalizeAiText(d || "")).filter(Boolean).slice(0, 10) : [],
    actionItems
  };
}

// ---- 4. AI Smart Daily/Weekly Report Polish & Review ----

export async function aiPolishReport(user, { rawReport, mode = "weekly", style = "executive", format = "chat", scopeLabel = "个人" }) {
  const cleanRaw = String(rawReport || "").trim();
  if (!cleanRaw || cleanRaw.length > 16000) {
    throw Object.assign(new Error("汇报原文不能为空且不超过 16000 字"), { code: "INVALID_INPUT" });
  }

  const styleDesc = {
    executive: "向管理层/老板汇报：结论先行、突出核心交付成果与量化结果、风险与需要协调的事项清晰置顶，语言精炼专业。",
    team: "团队内部同步：结构清晰、分模块列出已完成/推进中/下阶段计划与配合节点，方便跨部门对齐。",
    dingtalk: "钉钉/微信群快报：言简意赅、每条控制在 1~2 行内，手机端一眼扫完重点，不啰嗦。"
  }[style] || "结构清晰、语言精炼专业。";

  const formatRule = format === "formal"
    ? "排版要求：使用正式中文汇报结构（一、核心成果 / 二、推进中事项 / 三、下阶段计划 / 四、风险与需协调，子项用 1. 2. 编号），严禁出现 ###、##、** 等任何 Markdown 源码符号！"
    : format === "compact"
      ? "排版要求：使用精简清单体（用【模块名】+ 1. 2. 一行一条），严禁出现 ###、##、** 等任何 Markdown 源码符号！"
      : "排版要求：使用适合直接发钉钉/微信群聊的纯中文清爽排版（使用【模块名】、1. 2. 编号与 · 子项），严禁出现 ###、##、** 等任何 Markdown 源码符号！";

  const modeLabel = mode === "monthly" ? "月报" : mode === "weekly" ? "周报" : "日报";
  const systemPrompt = `你是资深企业运营与汇报顾问（对标滴答清单 AI 复盘与飞书汇报）。
请基于用户提供的原始${scopeLabel}${modeLabel}素材，在不编造任何不存在事实的前提下，提炼润色为高质量工作汇报，并给出复盘洞察与下阶段优先建议。
风格要求：${styleDesc}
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

  const result = await callChatCompletion({
    userId: user.id,
    feature: "polish_report",
    systemPrompt,
    userPrompt: cleanRaw,
    expectJson: true
  });

  const parsed = extractJsonFromText(result.content);
  if (!parsed?.polishedText) throw Object.assign(new Error("AI 润色结果格式异常，请重试"), { code: "AI_PARSE_ERROR" });

  return {
    model: result.model,
    polishedText: normalizeAiText(parsed.polishedText, { stripMarkdown: true }),
    highlights: Array.isArray(parsed.highlights) ? parsed.highlights.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : [],
    risks: Array.isArray(parsed.risks) ? parsed.risks.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : [],
    nextSuggestions: Array.isArray(parsed.nextSuggestions) ? parsed.nextSuggestions.map((s) => normalizeAiText(s, { stripMarkdown: true })).filter(Boolean).slice(0, 5) : []
  };
}

// ---- 5. AI Today Planning Copilot (TickTick + Sunsama Today Planner) ----

export async function aiPlanToday(user, { todayKey, tasks = [], pastUnfinished = [] }) {
  const activeBrief = (tasks || [])
    .filter((t) => t?.status !== "已完成")
    .slice(0, 30)
    .map((t) => ({
      id: t.id,
      name: t.name,
      category: t.category,
      priority: t.priority,
      status: t.status,
      blocked: Boolean(t.blocked),
      blockerReason: t.blockerReason || "",
      deadlineDate: t.deadlineMode === "date" ? t.deadlineDate : (t.deadlineText || ""),
      todayCount: Array.isArray(t.dailyActions?.[todayKey]) ? t.dailyActions[todayKey].length : 0
    }));

  if (!activeBrief.length && !pastUnfinished.length) {
    throw Object.assign(new Error("当前没有待推进的活跃任务，请先创建任务后再让 AI 规划今天"), { code: "INVALID_INPUT" });
  }

  const pastBrief = (pastUnfinished || []).slice(0, 15).map((p) => ({
    taskId: p.taskId,
    taskName: p.taskName,
    fromDay: p.day,
    title: p.title
  }));

  const systemPrompt = `你是专业高效的个人今日排期规划师（对标滴答清单 + Sunsama）。
当前日期：${todayKey}。
请结合用户所有活跃任务（含优先级、截止时间、阻塞情况）和近 7 天未完成顺延事项，筛选并规划今天最应该聚焦的 3~5 项具体行动（优先处理已逾期/临期/高优/解除阻塞事项，避免一天排过载）。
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

  const result = await callChatCompletion({
    userId: user.id,
    feature: "plan_today",
    systemPrompt,
    userPrompt: JSON.stringify({ todayKey, activeTasks: activeBrief, pastUnfinished: pastBrief }),
    expectJson: true
  });

  const parsed = extractJsonFromText(result.content);
  if (!parsed || !Array.isArray(parsed.recommendations)) {
    throw Object.assign(new Error("AI 今日规划格式异常，请重试"), { code: "AI_PARSE_ERROR" });
  }

  const validTaskIds = new Set(activeBrief.map((t) => String(t.id)));
  const recommendations = parsed.recommendations
    .filter((r) => r && validTaskIds.has(String(r.taskId)) && r.planTitle)
    .slice(0, 6)
    .map((r) => ({
      taskId: String(r.taskId),
      taskName: String(r.taskName || "").trim(),
      planTitle: String(r.planTitle).trim().slice(0, 100),
      reason: String(r.reason || "").trim().slice(0, 60),
      priorityTag: String(r.priorityTag || "重点推进").trim().slice(0, 20)
    }));

  return {
    model: result.model,
    greetingAdvice: String(parsed.greetingAdvice || "建议先集中攻克前 3 项核心事项。").trim(),
    recommendations
  };
}
