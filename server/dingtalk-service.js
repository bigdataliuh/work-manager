import crypto from "node:crypto";

import {
  isDepartmentManager,
  isSuperAdmin,
  listUsers,
  resolveAllowedDepartmentIds
} from "./auth-repository.js";
import { decryptSecret, encryptSecret, maskSecret } from "./crypto-utils.js";
import { getDbPool } from "./db.js";
import { canManageProject, getDepartmentSubtreeIds, getProjectById, listDepartments, listVisibleProjects } from "./org-repository.js";
import { buildTeamReport } from "./state-repository.js";

const VALID_SCOPES = new Set(["personal", "department", "project", "company"]);
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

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
  if (!token || token.length < 16 || token.length > 200) {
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
    const parsed = new URL(url);
    const token = parsed.searchParams.get("access_token") || "";
    return `https://oapi.dingtalk.com/robot/send?access_token=${maskSecret(token, { prefix: 6, suffix: 4 })}`;
  } catch {
    return "https://oapi.dingtalk.com/robot/send?access_token=****";
  }
}

function presentWebhook(row) {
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
  if (!actor || !VALID_SCOPES.has(scopeType)) return false;
  if (isSuperAdmin(actor)) return true;

  const sid = Number(scopeId || 0);
  if (scopeType === "personal") return sid === Number(actor.id);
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

export async function listManageableWebhooks(actor) {
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks ORDER BY scope_type ASC, id DESC");
  const visible = [];
  for (const row of rows) {
    if (await canManageWebhookScope(actor, row.scope_type, row.scope_id)) {
      visible.push(presentWebhook(row));
    }
  }
  return visible;
}

export async function createWebhook(actor, payload = {}) {
  const scopeType = String(payload.scopeType || "personal");
  const scopeId = scopeType === "personal" ? actor.id : (scopeType === "company" ? 0 : Number(payload.scopeId || 0));
  if (!(await canManageWebhookScope(actor, scopeType, scopeId))) {
    throw Object.assign(new Error("你没有权限为该范围配置钉钉机器人"), { code: "FORBIDDEN" });
  }

  const name = String(payload.name || "").trim().slice(0, 100);
  if (!name) throw Object.assign(new Error("请填写机器人名称"), { code: "INVALID_WEBHOOK" });

  const webhookUrl = validateDingTalkWebhookUrl(payload.webhookUrl);
  const secretRaw = String(payload.secret || "").trim();
  const secretEnc = secretRaw ? encryptSecret(secretRaw) : null;
  const keyword = String(payload.keyword || "").trim().slice(0, 64);
  const morningTime = TIME_RE.test(String(payload.morningTime || "")) ? String(payload.morningTime) : "09:00";
  const weeklyTime = TIME_RE.test(String(payload.weeklyTime || "")) ? String(payload.weeklyTime) : "16:30";
  const weeklyDay = Number(payload.weeklyDay);
  const safeWeeklyDay = Number.isInteger(weeklyDay) && weeklyDay >= 1 && weeklyDay <= 7 ? weeklyDay : 5;

  const pool = getDbPool();
  const [result] = await pool.query(
    `INSERT INTO dingtalk_webhooks
      (scope_type, scope_id, name, webhook_url, secret_enc, keyword, is_enabled, notify_mentions, notify_blockers, morning_enabled, morning_time, weekly_enabled, weekly_day, weekly_time, created_by_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  if (!(await canManageWebhookScope(actor, current.scope_type, current.scope_id))) {
    throw Object.assign(new Error("无权修改该钉钉机器人"), { code: "FORBIDDEN" });
  }

  const nextName = payload.name === undefined ? current.name : String(payload.name || "").trim().slice(0, 100);
  if (!nextName) throw Object.assign(new Error("机器人名称不能为空"), { code: "INVALID_WEBHOOK" });

  const nextUrl = payload.webhookUrl ? validateDingTalkWebhookUrl(payload.webhookUrl) : current.webhook_url;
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

  await pool.query(
    `UPDATE dingtalk_webhooks
        SET name = ?, webhook_url = ?, secret_enc = ?, keyword = ?, is_enabled = ?,
            notify_mentions = ?, notify_blockers = ?, morning_enabled = ?, morning_time = ?,
            weekly_enabled = ?, weekly_day = ?, weekly_time = ?
      WHERE id = ?`,
    [
      nextName, nextUrl, nextSecretEnc, nextKeyword, nextEnabled,
      nextMentions, nextBlockers, nextMorning, nextMorningTime,
      nextWeekly, nextWeeklyDay, nextWeeklyTime, id
    ]
  );

  const [updated] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  return presentWebhook(updated[0]);
}

export async function deleteWebhook(actor, webhookId) {
  const id = Number(webhookId);
  if (!Number.isInteger(id) || id <= 0) throw Object.assign(new Error("无效的机器人 ID"), { code: "INVALID_WEBHOOK" });
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) throw Object.assign(new Error("未找到该钉钉机器人配置"), { code: "WEBHOOK_NOT_FOUND" });
  if (!(await canManageWebhookScope(actor, rows[0].scope_type, rows[0].scope_id))) {
    throw Object.assign(new Error("无权删除该钉钉机器人"), { code: "FORBIDDEN" });
  }
  await pool.query("DELETE FROM dingtalk_webhooks WHERE id = ?", [id]);
  return { id };
}

export async function sendDingTalkMarkdown(webhookRow, { title, text }) {
  const secret = decryptSecret(webhookRow.secret_enc);
  const keyword = String(webhookRow.keyword || "").trim();
  const safeTitle = keyword && !String(title || "").includes(keyword) ? `[${keyword}] ${title}` : String(title || "工作台通知");
  const baseText = keyword && !String(text || "").includes(keyword) ? `> ${keyword}\n\n${text}` : String(text || "");
  // DingTalk Markdown collapses single '\n' unless terminated with two trailing spaces.
  const safeText = baseText.replace(/\r\n/g, "\n").replace(/(?<! {2})\n/g, "  \n");

  const targetUrl = signDingTalkUrl(webhookRow.webhook_url, secret);
  const response = await fetch(targetUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      msgtype: "markdown",
      markdown: {
        title: safeTitle.slice(0, 120),
        text: safeText.slice(0, 18000)
      }
    }),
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
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) throw Object.assign(new Error("未找到该钉钉机器人配置"), { code: "WEBHOOK_NOT_FOUND" });
  if (!(await canManageWebhookScope(actor, rows[0].scope_type, rows[0].scope_id))) {
    throw Object.assign(new Error("无权测试该钉钉机器人"), { code: "FORBIDDEN" });
  }
  const appUrl = process.env.PUBLIC_APP_URL || "";
  const linkLine = appUrl ? `\n\n[打开工作台](${appUrl})` : "";
  await sendDingTalkMarkdown(rows[0], {
    title: "工作台钉钉机器人连通测试",
    text: `### ✅ 钉钉推送连通成功\n- **配置名称**：${rows[0].name}\n- **操作人**：${actor.displayName || actor.username}\n- **时间**：${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}${linkLine}`
  });
  return { ok: true };
}

export async function pushReportToWebhook(actor, webhookId, { title, text }) {
  const id = Number(webhookId);
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM dingtalk_webhooks WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) throw Object.assign(new Error("未找到该钉钉机器人配置"), { code: "WEBHOOK_NOT_FOUND" });
  if (!(await canManageWebhookScope(actor, rows[0].scope_type, rows[0].scope_id))) {
    throw Object.assign(new Error("你没有权限向该钉钉机器人推送"), { code: "FORBIDDEN" });
  }
  const cleanText = String(text || "").trim();
  if (!cleanText) throw Object.assign(new Error("汇报内容为空，无法推送"), { code: "INVALID_REPORT" });
  await sendDingTalkMarkdown(rows[0], {
    title: String(title || "工作汇报").slice(0, 100),
    text: cleanText
  });
  return { ok: true, webhookName: rows[0].name };
}

// ---- Real-time event dispatchers (fire-and-forget safe) ----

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
    if (projectId) {
      conditions.push("(scope_type = 'project' AND scope_id = ?)");
      params.push(Number(projectId));
    }
    if (!conditions.length) return;

    const [webhooks] = await pool.query(
      `SELECT * FROM dingtalk_webhooks WHERE is_enabled = 1 AND notify_mentions = 1 AND (${conditions.join(" OR ")})`,
      params
    );
    if (!webhooks.length) return;

    const actorName = actorUser?.displayName || actorUser?.username || "同事";
    const appUrl = process.env.PUBLIC_APP_URL || "";
    const linkLine = appUrl ? `\n\n[前往工作台查看](${appUrl})` : "";

    for (const wh of webhooks) {
      const matched = wh.scope_type === "personal"
        ? mentions.filter((m) => Number(m.recipientUserId) === Number(wh.scope_id))
        : mentions;
      if (!matched.length) continue;
      const summaryLines = matched.slice(0, 3).map((m) =>
        `- **${m.sourceTitle}**${m.sourceMeta ? `（${m.sourceMeta}）` : ""}${m.sourceContent ? `\n  > ${String(m.sourceContent).slice(0, 140)}` : ""}`
      );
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

    if (workspaceUser?.departmentId) {
      conditions.push("(scope_type = 'department' AND scope_id = ?)");
      params.push(Number(workspaceUser.departmentId));
    }
    const projectIds = [...new Set(tasks.map((t) => Number(t.projectId)).filter((id) => Number.isInteger(id) && id > 0))];
    if (projectIds.length) {
      conditions.push("(scope_type = 'project' AND scope_id IN (?))");
      params.push(projectIds);
    }

    const [webhooks] = await pool.query(
      `SELECT * FROM dingtalk_webhooks WHERE is_enabled = 1 AND notify_blockers = 1 AND (${conditions.join(" OR ")})`,
      params
    );
    if (!webhooks.length) return;

    const actorName = actorUser?.displayName || actorUser?.username || "成员";
    const ownerName = workspaceUser?.displayName || workspaceUser?.username || actorName;
    const appUrl = process.env.PUBLIC_APP_URL || "";
    const linkLine = appUrl ? `\n\n[前往工作台协调](${appUrl})` : "";

    for (const wh of webhooks) {
      const relevant = wh.scope_type === "project"
        ? tasks.filter((t) => Number(t.projectId) === Number(wh.scope_id))
        : tasks;
      if (!relevant.length) continue;
      const lines = relevant.slice(0, 5).map((t) =>
        `- **${t.name}**（负责人：${t.responsible || ownerName}）${t.blockerReason ? `\n  > 阻塞原因：${t.blockerReason}` : ""}`
      );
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

function getBeijingClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    weekday: "short"
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const dowMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  const hhmm = `${map.hour === "24" ? "00" : map.hour}:${map.minute}`;
  const dow = dowMap[map.weekday] || 1;
  // Monday of current week
  const dt = new Date(`${dateStr}T00:00:00`);
  dt.setDate(dt.getDate() - (dow - 1));
  const weekStart = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  dt.setDate(dt.getDate() + 6);
  const weekEnd = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  return { dateStr, hhmm, dow, weekStart, weekEnd };
}

async function resolveScopeUsersAndLabel(wh) {
  const allUsers = (await listUsers()).filter((u) => u.isActive);
  if (wh.scope_type === "personal") {
    const u = allUsers.find((item) => item.id === Number(wh.scope_id));
    return { users: u ? [u] : [], scopeLabel: u ? (u.displayName || u.username) : "个人", projectId: null };
  }
  if (wh.scope_type === "department") {
    const depts = await listDepartments();
    const dept = depts.find((d) => d.id === Number(wh.scope_id));
    const subtree = await getDepartmentSubtreeIds(wh.scope_id);
    const users = allUsers.filter((u) => u.departmentId && subtree.has(Number(u.departmentId)));
    return { users, scopeLabel: dept ? dept.name : "部门", projectId: null };
  }
  if (wh.scope_type === "project") {
    const project = await getProjectById(wh.scope_id);
    if (!project) return { users: [], scopeLabel: "项目组", projectId: Number(wh.scope_id) };
    const memberIdSet = new Set((project.members || []).map((m) => Number(m.userId)));
    const users = allUsers.filter((u) => memberIdSet.has(u.id));
    return { users, scopeLabel: `项目「${project.name}」`, projectId: project.id };
  }
  return { users: allUsers, scopeLabel: "全公司", projectId: null };
}

async function runSchedulerTick() {
  const clock = getBeijingClock();
  const pool = getDbPool();
  const [webhooks] = await pool.query(
    "SELECT * FROM dingtalk_webhooks WHERE is_enabled = 1 AND (morning_enabled = 1 OR weekly_enabled = 1)"
  );
  if (!webhooks.length) return;

  const appUrl = process.env.PUBLIC_APP_URL || "";
  const linkLine = appUrl ? `\n\n[打开工作台](${appUrl})` : "";

  for (const wh of webhooks) {
    // Morning briefing on Mon-Fri
    if (wh.morning_enabled && clock.dow >= 1 && clock.dow <= 5 && clock.hhmm >= wh.morning_time && wh.last_morning_date !== clock.dateStr) {
      const [claim] = await pool.query(
        "UPDATE dingtalk_webhooks SET last_morning_date = ? WHERE id = ? AND (last_morning_date IS NULL OR last_morning_date <> ?)",
        [clock.dateStr, wh.id, clock.dateStr]
      );
      if (claim.affectedRows > 0) {
        try {
          const { users, scopeLabel, projectId } = await resolveScopeUsersAndLabel(wh);
          const report = await buildTeamReport({
            users,
            scopeLabel,
            projectId,
            mode: "daily",
            dayKey: clock.dateStr,
            format: "markdown",
            includeUpcoming: false,
            includeRisks: true
          });
          await sendDingTalkMarkdown(wh, {
            title: `☀️ ${scopeLabel}今日工作晨报（${clock.dateStr}）`,
            text: `### ☀️ ${scopeLabel}今日工作晨报（${clock.dateStr}）\n- 今日待推进：**${report.stats.inProgressCount}** 项 · 已完成：**${report.stats.doneCount}** 项 · 风险/阻塞：**${report.stats.riskCount}** 项\n\n${report.text}${linkLine}`
          });
        } catch (err) {
          console.warn(`[dingtalk] morning push failed id=${wh.id}:`, err?.message || err);
        }
      }
    }

    // Weekly summary push
    if (wh.weekly_enabled && clock.dow === Number(wh.weekly_day || 5) && clock.hhmm >= wh.weekly_time && wh.last_weekly_date !== clock.dateStr) {
      const [claim] = await pool.query(
        "UPDATE dingtalk_webhooks SET last_weekly_date = ? WHERE id = ? AND (last_weekly_date IS NULL OR last_weekly_date <> ?)",
        [clock.dateStr, wh.id, clock.dateStr]
      );
      if (claim.affectedRows > 0) {
        try {
          const { users, scopeLabel, projectId } = await resolveScopeUsersAndLabel(wh);
          const report = await buildTeamReport({
            users,
            scopeLabel,
            projectId,
            mode: "weekly",
            weekStart: clock.weekStart,
            weekEnd: clock.weekEnd,
            format: "markdown",
            includeUpcoming: true,
            includeRisks: true
          });
          await sendDingTalkMarkdown(wh, {
            title: `📊 ${scopeLabel}本周工作汇总（${clock.weekStart} ~ ${clock.weekEnd}）`,
            text: `${report.text}${linkLine}`
          });
        } catch (err) {
          console.warn(`[dingtalk] weekly push failed id=${wh.id}:`, err?.message || err);
        }
      }
    }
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
