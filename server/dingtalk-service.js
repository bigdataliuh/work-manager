import crypto from "node:crypto";

import {
  canAccessUserWorkspace,
  getHierarchyRank,
  getUserById,
  isDepartmentManager,
  isSuperAdmin,
  listUsers,
  resolveAllowedDepartmentIds
} from "./auth-repository.js";
import { decryptSecret, encryptSecret, maskSecret } from "./crypto-utils.js";
import { getBeijingClock } from "./date-utils.js";
import { getDbPool } from "./db.js";
import { canManageProject, getDepartmentSubtreeIds, getProjectById, listDepartments, listVisibleProjects } from "./org-repository.js";
import { buildTeamReport } from "./state-repository.js";

const VALID_SCOPES = new Set(["personal", "department", "project", "company"]);
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ACCESS_TOKEN_RE = /^[A-Za-z0-9_-]{16,200}$/;
const MAX_PERSONAL_WEBHOOKS = 10;
const SCHEDULE_WINDOW_MINUTES = 15;

export function escapeDingTalkMarkdown(text) {
  return String(text ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "［")
    .replace(/\]/g, "］")
    .replace(/\(/g, "（")
    .replace(/\)/g, "）")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function decodeStoredWebhookUrl(stored) {
  const raw = String(stored || "").trim();
  if (!raw) return "";
  if (raw.startsWith("enc1:") || raw.startsWith("enc2:")) {
    return decryptSecret(raw);
  }
  return raw;
}

function encodeWebhookUrlForStorage(cleanUrl) {
  return encryptSecret(cleanUrl) || cleanUrl;
}

function hhmmToMinutes(hhmm) {
  const m = TIME_RE.exec(String(hhmm || ""));
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isWithinScheduleWindow(currentHhmm, targetHhmm, windowMinutes = SCHEDULE_WINDOW_MINUTES) {
  const cur = hhmmToMinutes(currentHhmm);
  const tgt = hhmmToMinutes(targetHhmm);
  if (cur < 0 || tgt < 0) return false;
  return cur >= tgt && cur - tgt <= windowMinutes;
}

export function validateDingTalkWebhookUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw Object.assign(new Error("钉钉 Webhook 地址格式不正确"), { code: "INVALID_WEBHOOK" });
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "oapi.dingtalk.com" || parsed.pathname !== "/robot/send") {
    throw Object.assign(new Error("仅允许官方钉钉群机器人地址（https://oapi.dingtalk.com/robot/send）"), { code: "INVALID_WEBHOOK" });
  }
  const token = parsed.searchParams.get("access_token");
  if (!token || !ACCESS_TOKEN_RE.test(token)) {
    throw Object.assign(new Error("Webhook 缺少有效的 access_token 参数"), { code: "INVALID_WEBHOOK" });
  }
  return `https://oapi.dingtalk.com/robot/send?access_token=${encodeURIComponent(token)}`;
}

export function signDingTalkUrl(webhookUrl, secret, timestamp = Date.now()) {
  if (!secret) return webhookUrl;
  const stringToSign = `${timestamp}\n${secret}`;
  const sign = crypto.createHmac("sha256", secret).update(stringToSign, "utf8").digest("base64");
  return `${webhookUrl}&timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
}

function maskWebhookUrl(url) {
  try {
    const decoded = decodeStoredWebhookUrl(url);
    const parsed = new URL(decoded);
    const token = parsed.searchParams.get("access_token") || "";
    return `https://oapi.dingtalk.com/robot/send?access_token=${maskSecret(token, { prefix: 6, suffix: 4 })}`;
  } catch {
    return "https://oapi.dingtalk.com/robot/send?access_token=****";
  }
}

function presentWebhook(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    scopeType: row.scope_type,
    scopeId: Number(row.scope_id),
    name: row.name,
    webhookUrlMasked: maskWebhookUrl(row.webhook_url),
    hasSecret: Boolean(row.secret_enc),
    keyword: row.keyword || "",
    isEnabled: Boolean(row.is_enabled),
    notifyMentions: Boolean(row.notify_mentions),
    notifyBlockers: Boolean(row.notify_blockers),
    morningEnabled: Boolean(row.morning_enabled),
    morningTime: row.morning_time || "09:00",
    weeklyEnabled: Boolean(row.weekly_enabled),
    weeklyDay: Number(row.weekly_day || 5),
    weeklyTime: row.weekly_time || "16:30",
    lastMorningDate: row.last_morning_date || null,
    lastWeeklyDate: row.last_weekly_date || null,
    createdByUserId: Number(row.created_by_user_id),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

export async function ensureDingTalkSchema() {
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dingtalk_webhooks (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      scope_type VARCHAR(20) NOT NULL,
      scope_id INT UNSIGNED NOT NULL DEFAULT 0,
      name VARCHAR(100) NOT NULL,
      webhook_url VARCHAR(500) NOT NULL,
      secret_enc TEXT NULL,
      keyword VARCHAR(64) NOT NULL DEFAULT '',
      is_enabled TINYINT(1) NOT NULL DEFAULT 1,
      notify_mentions TINYINT(1) NOT NULL DEFAULT 1,
      notify_blockers TINYINT(1) NOT NULL DEFAULT 1,
      morning_enabled TINYINT(1) NOT NULL DEFAULT 0,
      morning_time CHAR(5) NOT NULL DEFAULT '09:00',
      weekly_enabled TINYINT(1) NOT NULL DEFAULT 0,
      weekly_day TINYINT UNSIGNED NOT NULL DEFAULT 5,
      weekly_time CHAR(5) NOT NULL DEFAULT '16:30',
      last_morning_date CHAR(10) NULL DEFAULT NULL,
      last_weekly_date CHAR(10) NULL DEFAULT NULL,
      created_by_user_id INT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_dt_scope (scope_type, scope_id),
      INDEX idx_dt_enabled (is_enabled),
      CONSTRAINT fk_dt_created_by FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

export async function canManageWebhookScope(actor, scopeType, scopeId) {
  if (!actor || !actor.isActive || !VALID_SCOPES.has(scopeType)) return false;

  const sid = Number(scopeId || 0);
  // Personal webhooks are strictly private to their owner — even super admins cannot hijack another executive's personal webhook.
  if (scopeType === "personal") return sid === Number(actor.id);
  if (scopeType === "department" || scopeType === "project") {
    if (!Number.isInteger(sid) || sid <= 0 || sid > 4294967295) return false;
  }
  if (isSuperAdmin(actor)) return true;
  if (scopeType === "company") return false;
  if (scopeType === "department") {
    if (!sid) return false;
    if (!isDepartmentManager(actor) && actor.role !== "admin") return false;
    const allowed = await resolveAllowedDepartmentIds(actor);
    return allowed ? allowed.has(sid) : false;
  }
  if (scopeType === "project") {
    if (!sid) return false;
    return canManageProject(actor, sid);
  }
  return false;
}

async function canManageWebhookRow(actor, row, creatorMap = null) {
  if (!(await canManageWebhookScope(actor, row.scope_type, row.scope_id))) return false;
  if (row.scope_type === "personal") return Number(row.scope_id) === Number(actor.id);
  if (Number(row.created_by_user_id) === Number(actor.id)) return true;
  const creator = creatorMap
    ? creatorMap.get(Number(row.created_by_user_id))
    : await getUserById(row.created_by_user_id);
  if (!creator) return true;
  // Prevent a lower-ranked manager/super-admin from editing or hijacking a higher-ranked leader's webhook.
  return getHierarchyRank(actor) <= getHierarchyRank(creator);
}

export async function listManageableWebhooks(actor) {
  const pool = getDbPool();
  // Prefer personal -> project -> department -> company order so default picks stay narrowest first
  const [rows] = await pool.query(
    `SELECT * FROM dingtalk_webhooks
      ORDER BY CASE scope_type
        WHEN 'personal' THEN 1
        WHEN 'project' THEN 2
        WHEN 'department' THEN 3
        WHEN 'company' THEN 4
        ELSE 5
      END ASC, id DESC`
  );
  const allUsers = await listUsers();
  const creatorMap = new Map(allUsers.map((u) => [Number(u.id), u]));
  const visible = [];
  for (const row of rows) {
    if (await canManageWebhookRow(actor, row, creatorMap)) {
      visible.push(presentWebhook(row));
    }
  }
  return visible;
}

export async function createWebhook(actor, payload = {}) {
  const scopeType = String(payload.scopeType || "personal");
  const scopeId = scopeType === "personal" ? actor.id : (scopeType === "company" ? 0 : Number(payload.scopeId || 0));
  if ((scopeType === "department" || scopeType === "project") && (!Number.isInteger(scopeId) || scopeId <= 0 || scopeId > 4294967295)) {
    throw Object.assign(new Error("请选择有效的部门或项目组范围"), { code: "INVALID_WEBHOOK" });
  }
  if (!(await canManageWebhookScope(actor, scopeType, scopeId))) {
    throw Object.assign(new Error("你没有权限为该范围配置钉钉机器人"), { code: "FORBIDDEN" });
  }

  const name = String(payload.name || "").trim().slice(0, 100);
  if (!name) throw Object.assign(new Error("请填写机器人名称"), { code: "INVALID_WEBHOOK" });

  const pool = getDbPool();
  if (scopeType === "personal") {
    const [countRows] = await pool.query(
      "SELECT COUNT(*) AS total FROM dingtalk_webhooks WHERE scope_type = 'personal' AND scope_id = ?",
      [actor.id]
    );
    if (Number(countRows[0]?.total || 0) >= MAX_PERSONAL_WEBHOOKS) {
      throw Object.assign(new Error(`个人专属机器人最多配置 ${MAX_PERSONAL_WEBHOOKS} 个`), { code: "INVALID_WEBHOOK" });
    }
  }

  const webhookUrl = encodeWebhookUrlForStorage(validateDingTalkWebhookUrl(payload.webhookUrl));
  const secretRaw = String(payload.secret || "").trim();
  const secretEnc = secretRaw ? encryptSecret(secretRaw) : null;
  const keyword = String(payload.keyword || "").trim().slice(0, 64);
  const morningTime = TIME_RE.test(String(payload.morningTime || "")) ? String(payload.morningTime) : "09:00";
  const weeklyTime = TIME_RE.test(String(payload.weeklyTime || "")) ? String(payload.weeklyTime) : "16:30";
  const weeklyDay = Number(payload.weeklyDay);
  const safeWeeklyDay = Number.isInteger(weeklyDay) && weeklyDay >= 1 && weeklyDay <= 7 ? weeklyDay : 5;

  // Prevent immediate catch-up blast if created after today's scheduled time window
  const clock = getBeijingClock();
  const initMorningDate = payload.morningEnabled && hhmmToMinutes(clock.hhmm) > hhmmToMinutes(morningTime) ? clock.dateStr : null;
  const initWeeklyDate = payload.weeklyEnabled && clock.dow === safeWeeklyDay && hhmmToMinutes(clock.hhmm) > hhmmToMinutes(weeklyTime) ? clock.dateStr : null;

  const [result] = await pool.query(
    `INSERT INTO dingtalk_webhooks
      (scope_type, scope_id, name, webhook_url, secret_enc, keyword, is_enabled, notify_mentions, notify_blockers, morning_enabled, morning_time, weekly_enabled, weekly_day, weekly_time, last_morning_date, last_weekly_date, created_by_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      scopeType,
      scopeId,
      name,
      webhookUrl,
      secretEnc,
      keyword,
      payload.isEnabled === false ? 0 : 1,
      payload.notifyMentions === false ? 0 : 1,
      payload.notifyBlockers === false ? 0 : 1,
      payload.morningEnabled ? 1 : 0,
      morningTime,
      payload.weeklyEnabled ? 1 : 0,
      safeWeeklyDay,
      weeklyTime,
      initMorningDate,
      initWeeklyDate,
      actor.id
    ]
  );

  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [result.insertId]);
  return presentWebhook(rows[0]);
}

export async function updateWebhook(actor, webhookId, payload = {}) {
  const id = Number(webhookId);
  if (!Number.isInteger(id) || id <= 0) throw Object.assign(new Error("无效的机器人 ID"), { code: "INVALID_WEBHOOK" });
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) throw Object.assign(new Error("未找到该钉钉机器人配置"), { code: "WEBHOOK_NOT_FOUND" });

  const current = rows[0];
  if (!(await canManageWebhookRow(actor, current))) {
    throw Object.assign(new Error("无权修改该钉钉机器人"), { code: "FORBIDDEN" });
  }

  const nextName = payload.name === undefined ? current.name : String(payload.name || "").trim().slice(0, 100);
  if (!nextName) throw Object.assign(new Error("机器人名称不能为空"), { code: "INVALID_WEBHOOK" });

  const nextUrl = payload.webhookUrl
    ? encodeWebhookUrlForStorage(validateDingTalkWebhookUrl(payload.webhookUrl))
    : current.webhook_url;
  let nextSecretEnc = current.secret_enc;
  if (payload.clearSecret) nextSecretEnc = null;
  else if (typeof payload.secret === "string" && payload.secret.trim()) nextSecretEnc = encryptSecret(payload.secret.trim());

  const nextKeyword = payload.keyword === undefined ? current.keyword : String(payload.keyword || "").trim().slice(0, 64);
  const nextEnabled = payload.isEnabled === undefined ? current.is_enabled : (payload.isEnabled ? 1 : 0);
  const nextMentions = payload.notifyMentions === undefined ? current.notify_mentions : (payload.notifyMentions ? 1 : 0);
  const nextBlockers = payload.notifyBlockers === undefined ? current.notify_blockers : (payload.notifyBlockers ? 1 : 0);
  const nextMorning = payload.morningEnabled === undefined ? current.morning_enabled : (payload.morningEnabled ? 1 : 0);
  const nextMorningTime = payload.morningTime && TIME_RE.test(String(payload.morningTime)) ? String(payload.morningTime) : current.morning_time;
  const nextWeekly = payload.weeklyEnabled === undefined ? current.weekly_enabled : (payload.weeklyEnabled ? 1 : 0);
  const nextWeeklyDay = Number.isInteger(Number(payload.weeklyDay)) && Number(payload.weeklyDay) >= 1 && Number(payload.weeklyDay) <= 7
    ? Number(payload.weeklyDay)
    : current.weekly_day;
  const nextWeeklyTime = payload.weeklyTime && TIME_RE.test(String(payload.weeklyTime)) ? String(payload.weeklyTime) : current.weekly_time;

  // Avoid surprise catch-up send when re-enabling a webhook after today's scheduled slot
  const clock = getBeijingClock();
  let nextLastMorningDate = current.last_morning_date;
  if (nextEnabled && nextMorning && (!current.is_enabled || !current.morning_enabled) && hhmmToMinutes(clock.hhmm) > hhmmToMinutes(nextMorningTime)) {
    nextLastMorningDate = clock.dateStr;
  }
  let nextLastWeeklyDate = current.last_weekly_date;
  if (nextEnabled && nextWeekly && (!current.is_enabled || !current.weekly_enabled) && clock.dow === nextWeeklyDay && hhmmToMinutes(clock.hhmm) > hhmmToMinutes(nextWeeklyTime)) {
    nextLastWeeklyDate = clock.dateStr;
  }

  await pool.query(
    `UPDATE dingtalk_webhooks
        SET name = ?, webhook_url = ?, secret_enc = ?, keyword = ?, is_enabled = ?,
            notify_mentions = ?, notify_blockers = ?, morning_enabled = ?, morning_time = ?,
            weekly_enabled = ?, weekly_day = ?, weekly_time = ?,
            last_morning_date = ?, last_weekly_date = ?
      WHERE id = ?`,
    [
      nextName, nextUrl, nextSecretEnc, nextKeyword, nextEnabled,
      nextMentions, nextBlockers, nextMorning, nextMorningTime,
      nextWeekly, nextWeeklyDay, nextWeeklyTime,
      nextLastMorningDate, nextLastWeeklyDate, id
    ]
  );

  const [updated] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  if (!updated.length) throw Object.assign(new Error("未找到该钉钉机器人配置"), { code: "WEBHOOK_NOT_FOUND" });
  return presentWebhook(updated[0]);
}

export async function deleteWebhook(actor, webhookId) {
  const id = Number(webhookId);
  if (!Number.isInteger(id) || id <= 0) throw Object.assign(new Error("无效的机器人 ID"), { code: "INVALID_WEBHOOK" });
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) throw Object.assign(new Error("未找到该钉钉机器人配置"), { code: "WEBHOOK_NOT_FOUND" });
  if (!(await canManageWebhookRow(actor, rows[0]))) {
    throw Object.assign(new Error("无权删除该钉钉机器人"), { code: "FORBIDDEN" });
  }
  await pool.query("DELETE FROM dingtalk_webhooks WHERE id = ?", [id]);
  return { id };
}

export async function sendDingTalkMarkdown(webhookRow, { title, text, msgType = "markdown" }) {
  const rawWebhookUrl = decodeStoredWebhookUrl(webhookRow.webhook_url);
  if (!rawWebhookUrl) {
    throw Object.assign(new Error("钉钉 Webhook 地址解密失败，请重新配置该机器人"), { code: "DINGTALK_SEND_FAILED" });
  }
  const secret = decryptSecret(webhookRow.secret_enc);
  const keyword = String(webhookRow.keyword || "").trim();
  const safeTitle = keyword && !String(title || "").includes(keyword) ? `[${keyword}] ${title}` : String(title || "工作台通知");
  const normalizedRaw = String(text || "").replace(/\r\n/g, "\n");
  const targetUrl = signDingTalkUrl(rawWebhookUrl, secret);

  let payloadBody;
  if (msgType === "text") {
    const contentText = keyword && !normalizedRaw.includes(keyword) ? `[${keyword}]\n${normalizedRaw}` : normalizedRaw;
    payloadBody = {
      msgtype: "text",
      text: { content: contentText.slice(0, 18000) }
    };
  } else {
    const baseText = keyword && !normalizedRaw.includes(keyword) ? `> ${keyword}\n\n${normalizedRaw}` : normalizedRaw;
    // Prevent >=4 leading spaces (formal report indentation) from rendering as Markdown code blocks,
    // and preserve single newlines with DingTalk's two-trailing-spaces convention.
    const safeText = baseText
      .replace(/^ {4,}/gm, (spaces) => "　".repeat(Math.min(4, Math.ceil(spaces.length / 2))))
      .replace(/(?<! {2})\n/g, "  \n");
    payloadBody = {
      msgtype: "markdown",
      markdown: {
        title: safeTitle.slice(0, 120),
        text: safeText.slice(0, 18000)
      }
    };
  }

  const response = await fetch(targetUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payloadBody),
    redirect: "error",
    signal: AbortSignal.timeout(8000)
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok || (body.errcode !== undefined && body.errcode !== 0)) {
    throw Object.assign(
      new Error(`钉钉发送失败：${body.errmsg || `HTTP ${response.status}`}`),
      { code: "DINGTALK_SEND_FAILED" }
    );
  }
  return body;
}

export async function testWebhook(actor, webhookId) {
  const id = Number(webhookId);
  if (!Number.isInteger(id) || id <= 0) throw Object.assign(new Error("无效的机器人 ID"), { code: "INVALID_WEBHOOK" });
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) throw Object.assign(new Error("未找到该钉钉机器人配置"), { code: "WEBHOOK_NOT_FOUND" });
  if (!(await canManageWebhookRow(actor, rows[0]))) {
    throw Object.assign(new Error("无权测试该钉钉机器人"), { code: "FORBIDDEN" });
  }
  const appUrl = process.env.PUBLIC_APP_URL || "";
  const linkLine = appUrl ? `\n\n[打开工作台](${appUrl})` : "";
  await sendDingTalkMarkdown(rows[0], {
    title: "工作台钉钉机器人连通测试",
    text: `### ✅ 钉钉推送连通成功\n- **配置名称**：${escapeDingTalkMarkdown(rows[0].name)}\n- **操作人**：${escapeDingTalkMarkdown(actor.displayName || actor.username)}\n- **时间**：${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}${linkLine}`
  });
  return { ok: true };
}

export async function pushReportToWebhook(actor, webhookId, { title, text }) {
  const id = Number(webhookId);
  if (!Number.isInteger(id) || id <= 0) throw Object.assign(new Error("无效的机器人 ID"), { code: "INVALID_WEBHOOK" });
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) throw Object.assign(new Error("未找到该钉钉机器人配置"), { code: "WEBHOOK_NOT_FOUND" });
  if (!(await canManageWebhookRow(actor, rows[0]))) {
    throw Object.assign(new Error("你没有权限向该钉钉机器人推送"), { code: "FORBIDDEN" });
  }
  const cleanText = String(text || "").trim();
  if (!cleanText) throw Object.assign(new Error("汇报内容为空，无法推送"), { code: "INVALID_REPORT" });
  // Report previews are plain-text by default; use text msgtype so Chinese indentation renders cleanly on mobile & desktop DingTalk.
  const looksLikeMarkdown = /(^|\n)#{1,4}\s|\*\*[^*\n]+\*\*/.test(cleanText);
  await sendDingTalkMarkdown(rows[0], {
    title: String(title || "工作汇报").slice(0, 100),
    text: cleanText,
    msgType: looksLikeMarkdown ? "markdown" : "text"
  });
  return { ok: true, webhookName: rows[0].name, pushedAt: new Date().toISOString() };
}

// ---- Real-time event dispatchers (fire-and-forget safe) ----

async function isActiveProjectMember(projectId, userId) {
  const pid = Number(projectId);
  const uid = Number(userId);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(uid) || uid <= 0) return false;
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT pm.user_id
       FROM project_members pm
       JOIN projects p ON p.id = pm.project_id
      WHERE pm.project_id = ? AND pm.user_id = ? AND p.status = 'active'
      LIMIT 1`,
    [pid, uid]
  );
  return rows.length > 0;
}

async function getDepartmentAncestorIds(departmentId) {
  const startId = Number(departmentId);
  if (!Number.isInteger(startId) || startId <= 0) return [];
  const depts = await listDepartments();
  const byId = new Map(depts.map((d) => [Number(d.id), d]));
  const ids = [];
  const visited = new Set();
  let cur = startId;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    ids.push(cur);
    const node = byId.get(cur);
    cur = node?.parentId ? Number(node.parentId) : 0;
  }
  return ids;
}

async function verifyWebhookCreatorActiveAndAuthorized(wh, userMap) {
  const creator = userMap.get(Number(wh.created_by_user_id));
  if (!creator || !creator.isActive) return null;
  if (!(await canManageWebhookScope(creator, wh.scope_type, wh.scope_id))) return null;
  return creator;
}

export async function dispatchMentionDingTalk({ actorUser, mentions = [], projectId = null }) {
  if (!mentions.length) return;
  try {
    const pool = getDbPool();
    const recipientIds = [...new Set(mentions.map((m) => Number(m.recipientUserId)).filter(Boolean))];
    const conditions = [];
    const params = [];

    if (recipientIds.length) {
      conditions.push("(scope_type = 'personal' AND scope_id IN (?))");
      params.push(recipientIds);
    }
    // Only route to a project webhook if the actor/workspace owner actually belongs to that active project
    let verifiedProjectId = null;
    if (projectId) {
      const wsIds = [...new Set(mentions.map((m) => Number(m.workspaceUserId)).filter(Boolean))];
      const memberChecks = await Promise.all([
        actorUser?.id ? isActiveProjectMember(projectId, actorUser.id) : Promise.resolve(false),
        ...wsIds.map((uid) => isActiveProjectMember(projectId, uid))
      ]);
      if (memberChecks.some(Boolean) || isSuperAdmin(actorUser)) {
        verifiedProjectId = Number(projectId);
        conditions.push("(scope_type = 'project' AND scope_id = ?)");
        params.push(verifiedProjectId);
      }
    }
    if (!conditions.length) return;

    const [webhooks] = await pool.query(
      `SELECT * FROM dingtalk_webhooks WHERE is_enabled = 1 AND notify_mentions = 1 AND (${conditions.join(" OR ")})`,
      params
    );
    if (!webhooks.length) return;

    const allUsers = await listUsers();
    const userMap = new Map(allUsers.map((u) => [Number(u.id), u]));
    const actorName = escapeDingTalkMarkdown(actorUser?.displayName || actorUser?.username || "同事");
    const appUrl = process.env.PUBLIC_APP_URL || "";
    const linkLine = appUrl ? `\n\n[前往工作台查看](${appUrl})` : "";

    for (const wh of webhooks) {
      const creator = await verifyWebhookCreatorActiveAndAuthorized(wh, userMap);
      if (!creator) continue;
      if (wh.scope_type === "personal") {
        const owner = userMap.get(Number(wh.scope_id));
        if (!owner || !owner.isActive) continue;
      }
      const matched = wh.scope_type === "personal"
        ? mentions.filter((m) => Number(m.recipientUserId) === Number(wh.scope_id))
        : mentions;
      if (!matched.length) continue;
      const summaryLines = matched.slice(0, 3).map((m) => {
        const titleStr = escapeDingTalkMarkdown(m.sourceTitle);
        const metaStr = escapeDingTalkMarkdown(m.sourceMeta);
        const contentStr = escapeDingTalkMarkdown(String(m.sourceContent || "").slice(0, 140));
        return `- **${titleStr}**${metaStr ? `（${metaStr}）` : ""}${contentStr ? `\n  > ${contentStr}` : ""}`;
      });
      await sendDingTalkMarkdown(wh, {
        title: `${actorName} 在工作台 @ 提及了你`,
        text: `### 🔔 协同 @ 提醒\n**${actorName}** 在工作台提及了相关协作事项：\n\n${summaryLines.join("\n")}${linkLine}`
      }).catch((err) => console.warn(`[dingtalk] mention push failed id=${wh.id}:`, err?.message));
    }
  } catch (error) {
    console.warn("[dingtalk] dispatchMentionDingTalk error:", error?.message || error);
  }
}

export async function dispatchBlockerDingTalk({ actorUser, workspaceUser, tasks = [] }) {
  if (!tasks.length) return;
  try {
    const pool = getDbPool();
    const conditions = ["scope_type = 'company'"];
    const params = [];

    // Walk full department ancestor chain so sub-department blockers notify parent department webhooks too
    const ancestorDeptIds = workspaceUser?.departmentId
      ? await getDepartmentAncestorIds(workspaceUser.departmentId)
      : [];
    if (ancestorDeptIds.length) {
      conditions.push("(scope_type = 'department' AND scope_id IN (?))");
      params.push(ancestorDeptIds);
    }

    // Only dispatch to project webhooks where workspaceUser is an active member
    const rawProjectIds = [...new Set(tasks.map((t) => Number(t.projectId)).filter((id) => Number.isInteger(id) && id > 0))];
    const allowedProjectIds = [];
    for (const pid of rawProjectIds) {
      if (isSuperAdmin(workspaceUser) || await isActiveProjectMember(pid, workspaceUser?.id)) {
        allowedProjectIds.push(pid);
      }
    }
    if (allowedProjectIds.length) {
      conditions.push("(scope_type = 'project' AND scope_id IN (?))");
      params.push(allowedProjectIds);
    }

    const [webhooks] = await pool.query(
      `SELECT * FROM dingtalk_webhooks WHERE is_enabled = 1 AND notify_blockers = 1 AND (${conditions.join(" OR ")})`,
      params
    );
    if (!webhooks.length) return;

    const allUsers = await listUsers();
    const userMap = new Map(allUsers.map((u) => [Number(u.id), u]));
    const targetUserFull = userMap.get(Number(workspaceUser?.id)) || workspaceUser;
    const actorName = escapeDingTalkMarkdown(actorUser?.displayName || actorUser?.username || "成员");
    const ownerName = escapeDingTalkMarkdown(targetUserFull?.displayName || targetUserFull?.username || actorName);
    const appUrl = process.env.PUBLIC_APP_URL || "";
    const linkLine = appUrl ? `\n\n[前往工作台协调](${appUrl})` : "";

    for (const wh of webhooks) {
      const creator = await verifyWebhookCreatorActiveAndAuthorized(wh, userMap);
      if (!creator) continue;

      // Enforce hierarchy & org isolation for company/department webhooks so lower-rank creators never receive superior executives' blockers
      if ((wh.scope_type === "company" || wh.scope_type === "department") && targetUserFull) {
        const creatorAllowedDepts = await resolveAllowedDepartmentIds(creator);
        if (!canAccessUserWorkspace(creator, targetUserFull, { allowedDeptIds: creatorAllowedDepts })) {
          continue;
        }
      }

      const relevant = wh.scope_type === "project"
        ? tasks.filter((t) => Number(t.projectId) === Number(wh.scope_id))
        : tasks;
      if (!relevant.length) continue;
      const lines = relevant.slice(0, 5).map((t) => {
        const tName = escapeDingTalkMarkdown(t.name);
        const resp = escapeDingTalkMarkdown(t.responsible || ownerName);
        const reason = escapeDingTalkMarkdown(t.blockerReason);
        return `- **${tName}**（负责人：${resp}）${reason ? `\n  > 阻塞原因：${reason}` : ""}`;
      });
      await sendDingTalkMarkdown(wh, {
        title: `⚠️ 任务阻塞预警（${ownerName}）`,
        text: `### ⚠️ 任务阻塞告警\n以下任务被标记为阻塞，需要协助疏通：\n\n${lines.join("\n")}${linkLine}`
      }).catch((err) => console.warn(`[dingtalk] blocker push failed id=${wh.id}:`, err?.message));
    }
  } catch (error) {
    console.warn("[dingtalk] dispatchBlockerDingTalk error:", error?.message || error);
  }
}

// ---- Built-in Scheduled Morning / Weekly Pusher (Asia/Shanghai) ----

async function resolveScopeUsersAndLabel(wh, allUsersCache = null) {
  const allUsers = (allUsersCache || await listUsers()).filter((u) => u.isActive);
  const userMap = new Map(allUsers.map((u) => [Number(u.id), u]));
  const creator = await verifyWebhookCreatorActiveAndAuthorized(wh, userMap);
  if (!creator) {
    return { users: [], scopeLabel: "", projectId: null, authorized: false };
  }

  if (wh.scope_type === "personal") {
    const u = userMap.get(Number(wh.scope_id));
    return { users: u ? [u] : [], scopeLabel: u ? (u.displayName || u.username) : "个人", projectId: null, authorized: Boolean(u) };
  }
  if (wh.scope_type === "department") {
    const depts = await listDepartments();
    const dept = depts.find((d) => d.id === Number(wh.scope_id));
    if (!dept) return { users: [], scopeLabel: "部门", projectId: null, authorized: false };
    const subtree = await getDepartmentSubtreeIds(wh.scope_id);
    const creatorAllowedDepts = await resolveAllowedDepartmentIds(creator);
    const users = allUsers.filter(
      (u) => u.departmentId && subtree.has(Number(u.departmentId)) && canAccessUserWorkspace(creator, u, { allowedDeptIds: creatorAllowedDepts })
    );
    return { users, scopeLabel: dept.name, projectId: null, authorized: true };
  }
  if (wh.scope_type === "project") {
    const project = await getProjectById(wh.scope_id);
    if (!project || project.status !== "active") {
      return { users: [], scopeLabel: "项目组", projectId: Number(wh.scope_id), authorized: false };
    }
    const memberIdSet = new Set((project.members || []).map((m) => Number(m.userId)));
    const users = allUsers.filter((u) => memberIdSet.has(u.id));
    return { users, scopeLabel: `项目「${project.name}」`, projectId: project.id, authorized: true };
  }
  // Company webhook: strictly filter through creator's workspace access (so lower-rank super admin cannot exfiltrate Chairman)
  const creatorAllowedDepts = await resolveAllowedDepartmentIds(creator);
  const users = allUsers.filter((u) => canAccessUserWorkspace(creator, u, { allowedDeptIds: creatorAllowedDepts }));
  return { users, scopeLabel: "全公司", projectId: null, authorized: true };
}

let schedulerInFlight = false;

async function runSchedulerTick() {
  if (schedulerInFlight) return;
  schedulerInFlight = true;
  try {
    const clock = getBeijingClock();
    const pool = getDbPool();
    const [webhooks] = await pool.query(
      "SELECT * FROM dingtalk_webhooks WHERE is_enabled = 1 AND (morning_enabled = 1 OR weekly_enabled = 1)"
    );
    if (!webhooks.length) return;

    const allUsers = await listUsers();
    const appUrl = process.env.PUBLIC_APP_URL || "";
    const linkLine = appUrl ? `\n\n[打开工作台](${appUrl})` : "";

    for (const wh of webhooks) {
      // Morning briefing on Mon-Fri within a bounded 15-minute window
      if (
        wh.morning_enabled &&
        clock.dow >= 1 &&
        clock.dow <= 5 &&
        isWithinScheduleWindow(clock.hhmm, wh.morning_time) &&
        wh.last_morning_date !== clock.dateStr
      ) {
        const [claim] = await pool.query(
          "UPDATE dingtalk_webhooks SET last_morning_date = ? WHERE id = ? AND (last_morning_date IS NULL OR last_morning_date <> ?)",
          [clock.dateStr, wh.id, clock.dateStr]
        );
        if (claim.affectedRows > 0) {
          try {
            const { users, scopeLabel, projectId, authorized } = await resolveScopeUsersAndLabel(wh, allUsers);
            if (!authorized || !users.length) continue;
            const report = await buildTeamReport({
              users,
              scopeLabel,
              projectId,
              mode: "daily",
              dayKey: clock.dateStr,
              format: "standard",
              includeUpcoming: false,
              includeRisks: true
            });
            await sendDingTalkMarkdown(wh, {
              title: `☀️ ${scopeLabel}今日工作晨报（${clock.dateStr}）`,
              text: `### ☀️ ${escapeDingTalkMarkdown(scopeLabel)}今日工作晨报（${clock.dateStr}）\n- 今日待推进：**${report.stats.inProgressCount}** 项 · 已完成：**${report.stats.doneCount}** 项 · 风险/阻塞：**${report.stats.riskCount}** 项\n\n${report.text}${linkLine}`
            });
          } catch (err) {
            console.warn(`[dingtalk] morning push failed id=${wh.id}:`, err?.message || err);
            // Roll back claim so transient failures can retry within the 15-minute window
            await pool.query(
              "UPDATE dingtalk_webhooks SET last_morning_date = ? WHERE id = ? AND last_morning_date = ?",
              [wh.last_morning_date || null, wh.id, clock.dateStr]
            ).catch(() => {});
          }
        }
      }

      // Weekly summary push within bounded 15-minute window
      if (
        wh.weekly_enabled &&
        clock.dow === Number(wh.weekly_day || 5) &&
        isWithinScheduleWindow(clock.hhmm, wh.weekly_time) &&
        wh.last_weekly_date !== clock.dateStr
      ) {
        const [claim] = await pool.query(
          "UPDATE dingtalk_webhooks SET last_weekly_date = ? WHERE id = ? AND (last_weekly_date IS NULL OR last_weekly_date <> ?)",
          [clock.dateStr, wh.id, clock.dateStr]
        );
        if (claim.affectedRows > 0) {
          try {
            const { users, scopeLabel, projectId, authorized } = await resolveScopeUsersAndLabel(wh, allUsers);
            if (!authorized || !users.length) continue;
            const report = await buildTeamReport({
              users,
              scopeLabel,
              projectId,
              mode: "weekly",
              weekStart: clock.weekStart,
              weekEnd: clock.weekEnd,
              format: "standard",
              includeUpcoming: true,
              includeRisks: true
            });
            await sendDingTalkMarkdown(wh, {
              title: `📊 ${scopeLabel}本周工作汇总（${clock.weekStart} ~ ${clock.weekEnd}）`,
              text: `${report.text}${linkLine}`
            });
          } catch (err) {
            console.warn(`[dingtalk] weekly push failed id=${wh.id}:`, err?.message || err);
            await pool.query(
              "UPDATE dingtalk_webhooks SET last_weekly_date = ? WHERE id = ? AND last_weekly_date = ?",
              [wh.last_weekly_date || null, wh.id, clock.dateStr]
            ).catch(() => {});
          }
        }
      }
    }
  } finally {
    schedulerInFlight = false;
  }
}

let schedulerTimer = null;

export function startDingTalkScheduler() {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    runSchedulerTick().catch((err) => console.warn("[dingtalk] scheduler tick error:", err?.message || err));
  }, 60 * 1000);
  schedulerTimer.unref();
}

export function stopDingTalkScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

// Re-export helper so routes can list available scopes for DingTalk configuration
export async function listDingTalkScopeOptions(actor) {
  const scopes = [{ scopeType: "personal", scopeId: actor.id, label: "个人专属群（仅推送我的提醒）" }];
  if (isSuperAdmin(actor)) {
    scopes.push({ scopeType: "company", scopeId: 0, label: "全公司公告群" });
  }
  const [depts, projects] = await Promise.all([listDepartments(), listVisibleProjects(actor)]);
  if (isSuperAdmin(actor)) {
    depts.forEach((d) => scopes.push({ scopeType: "department", scopeId: d.id, label: `部门群 · ${d.name}` }));
  } else if (isDepartmentManager(actor) || actor.role === "admin") {
    const allowed = await resolveAllowedDepartmentIds(actor);
    depts
      .filter((d) => !allowed || allowed.has(d.id))
      .forEach((d) => scopes.push({ scopeType: "department", scopeId: d.id, label: `部门群 · ${d.name}` }));
  }
  projects
    .filter((p) => p.status === "active" && (isSuperAdmin(actor) || p.memberRole === "lead"))
    .forEach((p) => scopes.push({ scopeType: "project", scopeId: p.id, label: `项目群 · ${p.name}` }));
  return scopes;
}
