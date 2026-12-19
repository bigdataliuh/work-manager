import crypto from "node:crypto";

import { maskUsernameForActor } from "./auth-repository.js";
import { clampInt, safeClipUnicode } from "./date-utils.js";
import { getDbPool } from "./db.js";

const SUPER_ADMIN_USERNAME = String(process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();

function parseSourceLocation(sourceType, sourceKey) {
  const parts = String(sourceKey || "").split(":");
  // task format: `${workspaceUserId}:task:${taskId}:${signature}`
  // plan format: `${workspaceUserId}:plan:${taskId}:${day}:${index}:${signature}`
  // comment format: `${workspaceUserId}:comment:${taskId}:${commentId}`
  // receipt format: `${workspaceUserId}:receipt:${taskId}:${originId}`
  if ((sourceType === "task" || sourceType === "comment" || sourceType === "mention_done") && parts.length >= 4) {
    return { sourceTaskId: parts[2] || null, sourceDay: null };
  }
  if (sourceType === "plan" && parts.length >= 6) {
    return { sourceTaskId: parts[2] || null, sourceDay: parts[3] || null };
  }
  return { sourceTaskId: null, sourceDay: null };
}

function normalizeNotification(row, actor = null) {
  if (!row) return null;
  const location = parseSourceLocation(row.source_type, row.source_key);
  return {
    id: Number(row.id),
    sourceKey: row.source_key,
    sourceType: row.source_type,
    sourceTaskId: location.sourceTaskId,
    sourceDay: location.sourceDay,
    sourceTitle: row.source_title,
    sourceContent: row.source_content,
    sourceMeta: row.source_meta,
    actorUser: {
      id: row.actor_user_id ? Number(row.actor_user_id) : null,
      username: maskUsernameForActor(actor, row.actor_username || ""),
      displayName: row.actor_display_name || ""
    },
    workspaceUser: {
      id: row.workspace_user_id ? Number(row.workspace_user_id) : null,
      username: maskUsernameForActor(actor, row.workspace_username || ""),
      displayName: row.workspace_display_name || ""
    },
    completedByUser: {
      id: row.completed_by_user_id ? Number(row.completed_by_user_id) : null,
      username: maskUsernameForActor(actor, row.completed_by_username || ""),
      displayName: row.completed_by_display_name || ""
    },
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

function textHash(parts) {
  return crypto
    .createHash("sha256")
    .update(parts.filter(Boolean).join("\n"))
    .digest("hex")
    .slice(0, 20);
}

const MENTION_STOP_RE = /[\s@,，。；;:：、()（）[\]【】「」『』{}<>《》"'“”‘’!?！？/—–·~]/;
const EMAIL_LOCAL_RE = /[A-Za-z0-9._+-]/;
const CJK_RE = /[\u4e00-\u9fff]/;

function normalizeMentionIdentifier(value) {
  return String(value || "").trim().toLowerCase();
}

export function extractMentionTokens(text) {
  const tokens = new Set();
  const input = String(text || "");
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] !== "@") continue;
    if (i > 0 && EMAIL_LOCAL_RE.test(input[i - 1])) continue;
    let end = i + 1;
    while (end < input.length && !MENTION_STOP_RE.test(input[end])) {
      end += 1;
    }
    const token = normalizeMentionIdentifier(input.slice(i + 1, end));
    if (token) tokens.add(token);
    i = end - 1;
  }
  return tokens;
}

function taskText(task = {}) {
  return [task.name, task.responsible, task.participants, task.description].filter(Boolean).join("\n");
}

function planText(item = {}) {
  return [item.title, item.content].filter(Boolean).join("\n");
}

function taskSignature(task = {}) {
  return textHash([task.name, task.responsible, task.participants, task.description]);
}

function planSignature(item = {}) {
  return textHash([item.title, item.content]);
}

export function buildUserMentionMap(users = []) {
  const exactMap = new Map();
  const chinesePrefixes = [];
  const seenPrefix = new Set();

  // Filter out hidden ops root admin so @admin / @管理员 never resolves or leaks
  const mentionableUsers = users.filter((u) => normalizeMentionIdentifier(u?.username) !== SUPER_ADMIN_USERNAME);

  // Detect duplicate display names so ambiguous @姓名 never silently routes to the wrong employee
  const displayNameCounts = new Map();
  mentionableUsers.forEach((user) => {
    const displayName = normalizeMentionIdentifier(user.display_name ?? user.displayName ?? "");
    if (displayName) {
      displayNameCounts.set(displayName, (displayNameCounts.get(displayName) || 0) + 1);
    }
  });

  mentionableUsers.forEach((user) => {
    const username = normalizeMentionIdentifier(user.username);
    const displayNameRaw = String(user.display_name ?? user.displayName ?? "").trim();
    const displayName = normalizeMentionIdentifier(displayNameRaw);
    if (username) {
      exactMap.set(username, user);
    }
    if (displayName && displayNameCounts.get(displayName) === 1) {
      exactMap.set(displayName, user);
      if (CJK_RE.test(displayNameRaw) && displayNameRaw.length >= 2 && !seenPrefix.has(displayName)) {
        seenPrefix.add(displayName);
        chinesePrefixes.push({ name: displayName, user });
      }
    }
  });

  chinesePrefixes.sort((a, b) => b.name.length - a.name.length);
  return { exactMap, chinesePrefixes };
}

export function resolveMentionedUsers(text, mentionIndex) {
  const recipients = new Map();
  const exactMap = mentionIndex?.exactMap instanceof Map
    ? mentionIndex.exactMap
    : (mentionIndex instanceof Map ? mentionIndex : new Map());
  const chinesePrefixes = Array.isArray(mentionIndex?.chinesePrefixes) ? mentionIndex.chinesePrefixes : [];

  extractMentionTokens(text).forEach((token) => {
    const direct = exactMap.get(token);
    if (direct) {
      recipients.set(Number(direct.id), direct);
      return;
    }
    const asciiPrefix = /^[a-z0-9._-]+/.exec(token);
    if (asciiPrefix && asciiPrefix[0].length < token.length && CJK_RE.test(token[asciiPrefix[0].length])) {
      const asciiMatched = exactMap.get(asciiPrefix[0]);
      if (asciiMatched) {
        recipients.set(Number(asciiMatched.id), asciiMatched);
        return;
      }
    }
    const prefixMatch = chinesePrefixes.find((entry) => token.startsWith(entry.name));
    if (prefixMatch) {
      recipients.set(Number(prefixMatch.user.id), prefixMatch.user);
    }
  });
  return recipients;
}

function normalizeTaskMap(state = {}) {
  const map = new Map();
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  tasks.forEach((task) => {
    if (task?.id) map.set(String(task.id), task);
  });
  return map;
}

function normalizePlanMap(task = {}) {
  const map = new Map();
  Object.entries(task.dailyActions || {}).forEach(([day, items]) => {
    if (!Array.isArray(items)) return;
    items.forEach((item, index) => {
      map.set(`${day}:${index}`, { day, index, item });
    });
  });
  return map;
}

function clip(value, max) {
  return safeClipUnicode(value, max);
}

async function insertNotifications(connection, notifications) {
  const valid = (notifications || []).filter((n) => n && n.sourceKey && n.sourceKey.length <= 160);
  if (!valid.length) return [];

  // Check which (recipient, sourceKey) pairs already exist so callers only dispatch DingTalk for truly new notifications
  const uniqueKeys = [...new Set(valid.map((n) => n.sourceKey))];
  const uniqueRecipients = [...new Set(valid.map((n) => Number(n.recipientUserId)))];
  const [existingRows] = await connection.query(
    `SELECT recipient_user_id, source_key
       FROM notifications
      WHERE recipient_user_id IN (?)
        AND source_key IN (?)`,
    [uniqueRecipients, uniqueKeys]
  );
  const existingSet = new Set(existingRows.map((r) => `${r.recipient_user_id}::${r.source_key}`));
  const trulyNew = [];
  const batchSeen = new Set();
  for (const n of valid) {
    const pairKey = `${Number(n.recipientUserId)}::${n.sourceKey}`;
    if (existingSet.has(pairKey) || batchSeen.has(pairKey)) continue;
    batchSeen.add(pairKey);
    trulyNew.push(n);
  }
  if (!trulyNew.length) return [];

  const rows = trulyNew.map((notification) => [
    notification.recipientUserId,
    notification.actorUserId,
    notification.workspaceUserId,
    notification.sourceType,
    notification.sourceKey,
    clip(notification.sourceTitle, 255),
    clip(notification.sourceContent, 10000),
    clip(notification.sourceMeta, 255)
  ]);

  await connection.query(
    `INSERT INTO notifications
      (recipient_user_id, actor_user_id, workspace_user_id, source_type, source_key, source_title, source_content, source_meta)
     VALUES ?
     ON DUPLICATE KEY UPDATE id = id`,
    [rows]
  );
  return trulyNew;
}

function collectMentionNotifications(target, users, notification) {
  for (const user of users.values()) {
    const recipientUserId = Number(user.id);
    if (recipientUserId === notification.actorUserId) continue;
    target.push({ ...notification, recipientUserId });
  }
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (char) => `\\${char}`);
}

export async function ensureNotificationSchema() {
  const pool = getDbPool();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      recipient_user_id INT UNSIGNED NOT NULL,
      actor_user_id INT UNSIGNED NOT NULL,
      workspace_user_id INT UNSIGNED NOT NULL,
      source_type VARCHAR(20) NOT NULL,
      source_key VARCHAR(160) NOT NULL,
      source_title VARCHAR(255) NOT NULL,
      source_content TEXT NOT NULL,
      source_meta VARCHAR(255) NOT NULL DEFAULT '',
      completed_at TIMESTAMP NULL DEFAULT NULL,
      completed_by_user_id INT UNSIGNED NULL DEFAULT NULL,
      read_at TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_notifications_recipient_source (recipient_user_id, source_key),
      INDEX idx_notifications_recipient_created (recipient_user_id, created_at),
      INDEX idx_notifications_recipient_read (recipient_user_id, read_at),
      INDEX idx_notifications_source_key (source_key),
      INDEX idx_notifications_completed_at (completed_at),
      CONSTRAINT fk_notifications_recipient FOREIGN KEY (recipient_user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_notifications_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_notifications_workspace FOREIGN KEY (workspace_user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  const [columns] = await pool.query(
    `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'notifications'
        AND COLUMN_NAME IN ('completed_at', 'completed_by_user_id')`
  );
  const existingColumns = new Set(columns.map((column) => column.COLUMN_NAME));

  if (!existingColumns.has("completed_at")) {
    await pool.query("ALTER TABLE notifications ADD COLUMN completed_at TIMESTAMP NULL DEFAULT NULL AFTER source_meta");
  }

  if (!existingColumns.has("completed_by_user_id")) {
    await pool.query("ALTER TABLE notifications ADD COLUMN completed_by_user_id INT UNSIGNED NULL DEFAULT NULL AFTER completed_at");
  }

  const [indexes] = await pool.query(
    `SELECT INDEX_NAME
       FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'notifications'
        AND INDEX_NAME IN ('idx_notifications_source_key', 'idx_notifications_completed_at', 'idx_notifications_workspace_source')`
  );
  const existingIndexes = new Set(indexes.map((index) => index.INDEX_NAME));

  if (!existingIndexes.has("idx_notifications_source_key")) {
    await pool.query("CREATE INDEX idx_notifications_source_key ON notifications (source_key)");
  }

  if (!existingIndexes.has("idx_notifications_completed_at")) {
    await pool.query("CREATE INDEX idx_notifications_completed_at ON notifications (completed_at)");
  }

  if (!existingIndexes.has("idx_notifications_workspace_source")) {
    await pool.query("CREATE INDEX idx_notifications_workspace_source ON notifications (workspace_user_id, source_type, source_key)");
  }
}

export async function createMentionNotifications(connection, { actorUserId, workspaceUserId, beforeState, afterState }) {
  const [users] = await connection.query(
    "SELECT id, username, display_name FROM users WHERE is_active = 1 AND LOWER(username) <> ?",
    [SUPER_ADMIN_USERNAME]
  );
  if (!users.length) return [];

  const mentionMap = buildUserMentionMap(users);
  const beforeTasks = normalizeTaskMap(beforeState);
  // Also index previously archived tasks so unarchiving an already-mentioned task does not re-spam existing mentions
  const beforeArchivedTasks = new Map();
  for (const t of Array.isArray(beforeState?.archivedTasks) ? beforeState.archivedTasks : []) {
    if (t?.id) beforeArchivedTasks.set(String(t.id), t);
  }
  const afterTasks = normalizeTaskMap(afterState);
  const pending = [];

  for (const [taskId, task] of afterTasks.entries()) {
    const currentTaskText = taskText(task);
    const currentTaskSignature = taskSignature(task);
    const previousTask = beforeTasks.get(taskId) || beforeArchivedTasks.get(taskId);

    const prevTaskMentioned = previousTask ? resolveMentionedUsers(taskText(previousTask), mentionMap) : new Map();
    const currTaskMentioned = resolveMentionedUsers(currentTaskText, mentionMap);

    // Only notify NEWLY added @mentioned recipients on task edits (prevents autosave notification/DingTalk spam)
    if (currentTaskSignature !== taskSignature(previousTask)) {
      const newlyMentioned = new Map();
      for (const [uid, u] of currTaskMentioned.entries()) {
        if (!prevTaskMentioned.has(uid)) newlyMentioned.set(uid, u);
      }
      if (newlyMentioned.size > 0) {
        collectMentionNotifications(pending, newlyMentioned, {
          actorUserId,
          workspaceUserId,
          sourceType: "task",
          sourceKey: `${workspaceUserId}:task:${taskId}:${currentTaskSignature}`,
          sourceTitle: task.name || "未命名任务",
          sourceContent: [
            task.responsible ? `负责人：${task.responsible}` : "",
            task.participants ? `参与人：${task.participants}` : "",
            task.description ? `说明：${clip(task.description, 200)}` : ""
          ]
            .filter(Boolean)
            .join("\n"),
          sourceMeta: task.category || ""
        });
      }
    }

    // Revoke unread task-mention grants if an accidental @mention was removed before being read
    const removedTaskRecipientIds = [];
    for (const uid of prevTaskMentioned.keys()) {
      if (!currTaskMentioned.has(uid)) removedTaskRecipientIds.push(uid);
    }
    if (removedTaskRecipientIds.length) {
      await connection.query(
        `DELETE FROM notifications
          WHERE workspace_user_id = ?
            AND recipient_user_id IN (?)
            AND source_type = 'task'
            AND read_at IS NULL
            AND completed_at IS NULL
            AND source_key LIKE ? ESCAPE '\\\\'`,
        [workspaceUserId, removedTaskRecipientIds, `${escapeLike(`${workspaceUserId}:task:${taskId}:`)}%`]
      );
    }

    // Compare plans by day + recipient set (independent of array index so reordering/deleting plan[0] never spams)
    const prevPlansByDay = new Map();
    for (const [, p] of normalizePlanMap(previousTask).entries()) {
      if (p.item?.status === "canceled") continue;
      if (!prevPlansByDay.has(p.day)) prevPlansByDay.set(p.day, new Set());
      const mentioned = resolveMentionedUsers(planText(p.item), mentionMap);
      for (const uid of mentioned.keys()) prevPlansByDay.get(p.day).add(uid);
    }

    const currentPlans = normalizePlanMap(task);
    for (const [planKey, plan] of currentPlans.entries()) {
      if (plan.item?.status === "canceled") continue;
      const currentPlanText = planText(plan.item);
      const currentPlanSignature = planSignature(plan.item);
      const currMentioned = resolveMentionedUsers(currentPlanText, mentionMap);
      if (!currMentioned.size) continue;

      const prevDayRecipients = prevPlansByDay.get(plan.day) || new Set();
      const newlyMentioned = new Map();
      for (const [uid, u] of currMentioned.entries()) {
        if (!prevDayRecipients.has(uid)) newlyMentioned.set(uid, u);
      }
      if (!newlyMentioned.size) continue;

      collectMentionNotifications(pending, newlyMentioned, {
        actorUserId,
        workspaceUserId,
        sourceType: "plan",
        sourceKey: `${workspaceUserId}:plan:${taskId}:${planKey}:${currentPlanSignature}`,
        sourceTitle: task.name || "未命名任务",
        sourceContent: [plan.item?.title, plan.item?.content].filter(Boolean).join("\n"),
        sourceMeta: plan.day
      });
    }
  }

  return insertNotifications(connection, pending);
}

export async function createTaskAssignmentNotification(
  connection,
  { actorUserId, targetUserId, taskId, taskName, description = "", actorName = "" }
) {
  const recipientId = Number(targetUserId);
  const senderId = Number(actorUserId);
  if (!Number.isInteger(recipientId) || recipientId <= 0 || recipientId === senderId) return [];
  const safeTitle = clip(taskName || "新指派任务", 255);
  const prefix = actorName ? `${actorName} 指派给你：` : "新指派任务：";
  const body = description ? `${prefix}${clip(description, 400)}` : `${actorName || "主管"} 指派了一项新任务给你`;
  return insertNotifications(connection, [{
    recipientUserId: recipientId,
    actorUserId: senderId,
    workspaceUserId: recipientId,
    sourceType: "task",
    sourceKey: `${recipientId}:task:${taskId}:assigned`,
    sourceTitle: safeTitle,
    sourceContent: body,
    sourceMeta: "任务指派"
  }]);
}

export async function createCommentNotifications(
  connection,
  { commentId, actorUserId, workspaceUserId, taskId, taskName, content, allowedRecipientIds = null }
) {
  const [users] = await connection.query(
    "SELECT id, username, display_name FROM users WHERE is_active = 1 AND LOWER(username) <> ?",
    [SUPER_ADMIN_USERNAME]
  );
  if (!users.length) return [];

  const mentionMap = buildUserMentionMap(users);
  const rawRecipients = resolveMentionedUsers(content, mentionMap);
  const recipients = new Map();
  for (const [uid, user] of rawRecipients.entries()) {
    // Prevent viaMention-only guests from expanding confidential task ACLs to third-party outsiders
    if (allowedRecipientIds && !allowedRecipientIds.has(Number(uid))) continue;
    recipients.set(uid, user);
  }
  // Always notify the workspace owner when someone else comments on their task
  if (Number(workspaceUserId) !== Number(actorUserId)) {
    const owner = users.find((u) => Number(u.id) === Number(workspaceUserId));
    if (owner) recipients.set(Number(owner.id), owner);
  }

  const pending = [];
  collectMentionNotifications(pending, recipients, {
    actorUserId,
    workspaceUserId,
    sourceType: "comment",
    sourceKey: `${workspaceUserId}:comment:${taskId}:${commentId}`,
    sourceTitle: taskName || "未命名任务",
    sourceContent: content,
    sourceMeta: "任务评论"
  });

  return insertNotifications(connection, pending);
}

export async function hasNotificationForTask(userId, workspaceUserId, taskId) {
  const pool = getDbPool();
  const safeTaskId = String(taskId || "").trim();
  if (!safeTaskId) return false;
  const [rows] = await pool.query(
    `SELECT id
       FROM notifications
      WHERE recipient_user_id = ?
        AND workspace_user_id = ?
        AND (
          source_key LIKE ? ESCAPE '\\\\'
          OR source_key LIKE ? ESCAPE '\\\\'
          OR source_key LIKE ? ESCAPE '\\\\'
          OR source_key LIKE ? ESCAPE '\\\\'
        )
      LIMIT 1`,
    [
      userId,
      workspaceUserId,
      `${escapeLike(`${workspaceUserId}:task:${safeTaskId}:`)}%`,
      `${escapeLike(`${workspaceUserId}:plan:${safeTaskId}:`)}%`,
      `${escapeLike(`${workspaceUserId}:comment:${safeTaskId}:`)}%`,
      `${escapeLike(`${workspaceUserId}:receipt:${safeTaskId}:`)}%`
    ]
  );
  return rows.length > 0;
}

export async function listExistingTaskCollaboratorIds(connection, workspaceUserId, taskId) {
  const safeTaskId = String(taskId || "").trim();
  const ids = new Set([Number(workspaceUserId)]);
  if (!safeTaskId) return ids;
  const [rows] = await connection.query(
    `SELECT DISTINCT recipient_user_id, actor_user_id
       FROM notifications
      WHERE workspace_user_id = ?
        AND (
          source_key LIKE ? ESCAPE '\\\\'
          OR source_key LIKE ? ESCAPE '\\\\'
          OR source_key LIKE ? ESCAPE '\\\\'
        )`,
    [
      workspaceUserId,
      `${escapeLike(`${workspaceUserId}:task:${safeTaskId}:`)}%`,
      `${escapeLike(`${workspaceUserId}:plan:${safeTaskId}:`)}%`,
      `${escapeLike(`${workspaceUserId}:comment:${safeTaskId}:`)}%`
    ]
  );
  for (const r of rows) {
    if (r.recipient_user_id) ids.add(Number(r.recipient_user_id));
    if (r.actor_user_id) ids.add(Number(r.actor_user_id));
  }
  return ids;
}

export async function listNotifications(userId, { limit = 50, offset = 0, actor = null } = {}) {
  const pool = getDbPool();
  const safeLimit = clampInt(limit, 50, 1, 100);
  const safeOffset = clampInt(offset, 0, 0, 5000);
  const [rows] = await pool.query(
    `SELECT notifications.*,
            actor.username AS actor_username,
            actor.display_name AS actor_display_name,
            workspace.username AS workspace_username,
            workspace.display_name AS workspace_display_name,
            completed_by.username AS completed_by_username,
            completed_by.display_name AS completed_by_display_name
       FROM notifications
       JOIN users actor ON actor.id = notifications.actor_user_id
       JOIN users workspace ON workspace.id = notifications.workspace_user_id
       LEFT JOIN users completed_by ON completed_by.id = notifications.completed_by_user_id
      WHERE notifications.recipient_user_id = ?
      ORDER BY notifications.created_at DESC, notifications.id DESC
      LIMIT ? OFFSET ?`,
    [userId, safeLimit + 1, safeOffset]
  );

  const hasMore = rows.length > safeLimit;
  const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;

  const [countRows] = await pool.query(
    "SELECT COUNT(*) AS total FROM notifications WHERE recipient_user_id = ? AND read_at IS NULL",
    [userId]
  );

  return {
    notifications: pageRows.map((row) => normalizeNotification(row, actor)),
    unreadCount: Number(countRows[0]?.total || 0),
    hasMore
  };
}

export async function completeNotificationSourceById(userId, notificationId) {
  const id = Number(notificationId);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error("Invalid notification id."), { code: "INVALID_NOTIFICATION_ID" });
  }

  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT id, source_key, source_type, source_title, source_content, source_meta, actor_user_id, workspace_user_id, completed_at
       FROM notifications
      WHERE id = ? AND recipient_user_id = ?
      LIMIT 1`,
    [id, userId]
  );
  if (!rows.length) {
    throw Object.assign(new Error("Notification not found."), { code: "NOTIFICATION_NOT_FOUND" });
  }

  const origin = rows[0];
  // Only mark read_at for the acting recipient — never mark other recipients' unseen notifications as read
  await pool.query(
    "UPDATE notifications SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP) WHERE id = ? AND recipient_user_id = ?",
    [id, userId]
  );

  // Atomically claim completion so concurrent clicks never emit duplicate receipts
  const [completeResult] = await pool.query(
    `UPDATE notifications
        SET completed_at = CURRENT_TIMESTAMP,
            completed_by_user_id = ?
      WHERE source_key = ?
        AND completed_at IS NULL`,
    [userId, origin.source_key]
  );

  // Send a single completion receipt back to the original sender keyed by source_key hash
  if (
    Number(completeResult.affectedRows || 0) > 0 &&
    origin.source_type !== "mention_done" &&
    Number(origin.actor_user_id) !== Number(userId)
  ) {
    const location = parseSourceLocation(origin.source_type, origin.source_key);
    const taskId = location.sourceTaskId || "item";
    const receiptHash = textHash([origin.source_key]);
    await insertNotifications(pool, [{
      recipientUserId: Number(origin.actor_user_id),
      actorUserId: Number(userId),
      workspaceUserId: Number(origin.workspace_user_id),
      sourceType: "mention_done",
      sourceKey: `${origin.workspace_user_id}:receipt:${taskId}:${receiptHash}`,
      sourceTitle: origin.source_title,
      sourceContent: origin.source_content ? `已完成协作事项：${origin.source_content}` : "已完成你提及的协作事项",
      sourceMeta: origin.source_meta || "完成回执"
    }]);
  }
}

export async function completeNotificationSourceByTask({ actorUserId, workspaceUserId, taskId }) {
  const safeWorkspaceUserId = Number(workspaceUserId);
  const safeTaskId = String(taskId || "").trim();
  if (!Number.isInteger(safeWorkspaceUserId) || safeWorkspaceUserId <= 0 || !safeTaskId) {
    throw Object.assign(new Error("Invalid mention source."), { code: "INVALID_MENTION_SOURCE" });
  }

  const sourcePrefix = `${safeWorkspaceUserId}:task:${safeTaskId}:`;
  const pool = getDbPool();
  const [result] = await pool.query(
    `UPDATE notifications
        SET completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
            completed_by_user_id = COALESCE(completed_by_user_id, ?)
      WHERE workspace_user_id = ?
        AND source_type = 'task'
        AND source_key LIKE ? ESCAPE '\\\\'`,
    [actorUserId, safeWorkspaceUserId, `${escapeLike(sourcePrefix)}%`]
  );

  return Number(result.affectedRows || 0);
}

export async function completeNotificationSourceByPlan({ actorUserId, workspaceUserId, taskId, day, index }) {
  const safeWorkspaceUserId = Number(workspaceUserId);
  const safeTaskId = String(taskId || "").trim();
  const safeDay = String(day || "").trim();
  const safeIndex = Number(index);
  if (
    !Number.isInteger(safeWorkspaceUserId) ||
    safeWorkspaceUserId <= 0 ||
    !safeTaskId ||
    !safeDay ||
    !Number.isInteger(safeIndex) ||
    safeIndex < 0
  ) {
    throw Object.assign(new Error("Invalid mention source."), { code: "INVALID_MENTION_SOURCE" });
  }

  const sourcePrefix = `${safeWorkspaceUserId}:plan:${safeTaskId}:${safeDay}:${safeIndex}:`;
  const pool = getDbPool();
  const [result] = await pool.query(
    `UPDATE notifications
        SET completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
            completed_by_user_id = COALESCE(completed_by_user_id, ?)
      WHERE workspace_user_id = ?
        AND source_type = 'plan'
        AND source_key LIKE ? ESCAPE '\\\\'`,
    [actorUserId, safeWorkspaceUserId, `${escapeLike(sourcePrefix)}%`]
  );

  let affected = Number(result.affectedRows || 0);
  // Fallback: if items on that day were reordered after mention creation, complete pending plan notifications for that day
  if (affected === 0) {
    const dayPrefix = `${safeWorkspaceUserId}:plan:${safeTaskId}:${safeDay}:`;
    const [fallbackRes] = await pool.query(
      `UPDATE notifications
          SET completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
              completed_by_user_id = COALESCE(completed_by_user_id, ?)
        WHERE workspace_user_id = ?
          AND source_type = 'plan'
          AND completed_at IS NULL
          AND source_key LIKE ? ESCAPE '\\\\'`,
      [actorUserId, safeWorkspaceUserId, `${escapeLike(dayPrefix)}%`]
    );
    affected = Number(fallbackRes.affectedRows || 0);
  }

  return affected;
}

export async function markNotificationsRead(userId, ids = []) {
  const pool = getDbPool();
  const requestedIds = Array.isArray(ids) ? ids : [];
  const safeIds = requestedIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);

  // Ids were provided but none are valid: do nothing rather than marking everything read.
  if (requestedIds.length && !safeIds.length) return;

  if (!safeIds.length) {
    await pool.query(
      "UPDATE notifications SET read_at = CURRENT_TIMESTAMP WHERE recipient_user_id = ? AND read_at IS NULL",
      [userId]
    );
    return;
  }

  await pool.query(
    "UPDATE notifications SET read_at = CURRENT_TIMESTAMP WHERE recipient_user_id = ? AND id IN (?)",
    [userId, safeIds]
  );
}
