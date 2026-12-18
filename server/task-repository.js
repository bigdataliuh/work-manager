import crypto from "node:crypto";

import { maskUsernameForActor } from "./auth-repository.js";
import { getDbPool } from "./db.js";
import { createMentionNotifications } from "./notification-repository.js";

const DEFAULT_CATEGORIES = [
  "\u65e5\u5e38\u4efb\u52a1",
  "\u7d27\u6025\u4efb\u52a1",
  "\u4e34\u65f6\u4e8b\u9879",
  "\u884c\u653f\u5546\u52a1\u6d41\u7a0b"
];
const VALID_STATUSES = new Set(["进行中", "待启动", "已完成", "已搁置"]);
const VALID_PRIORITIES = new Set(["高", "中", "低"]);
const VALID_DEADLINE_MODES = new Set(["none", "date", "text"]);
const VALID_PLAN_STATUSES = new Set(["pending", "done", "waiting", "canceled"]);
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STATE_HISTORY_KEEP = 50;

function clip(value, max) {
  const s = String(value ?? "");
  return s.length > max ? s.slice(0, max) : s;
}

function genTaskId() {
  return Date.now().toString(36) + crypto.randomBytes(4).toString("hex").slice(0, 6);
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function normalizePlanItemServer(item) {
  if (!item) return null;
  if (typeof item === "string") {
    const content = item.trim();
    return content ? { title: "", content, done: false, status: "pending" } : null;
  }
  if (typeof item !== "object") return null;
  const title = typeof item.title === "string" ? item.title.trim() : "";
  const content = typeof item.content === "string" ? item.content.trim() : "";
  if (!title && !content) return null;
  const status = VALID_PLAN_STATUSES.has(item.status) ? item.status : (item.done ? "done" : "pending");
  const out = {
    title: clip(title, 500),
    content: clip(content, 5000),
    done: status === "done",
    status
  };
  if (typeof item.handledAt === "string" && item.handledAt) out.handledAt = clip(item.handledAt, 40);
  if (typeof item.handledReason === "string" && item.handledReason) out.handledReason = clip(item.handledReason, 64);
  if (typeof item.deferredFrom === "string" && DAY_KEY_RE.test(item.deferredFrom)) out.deferredFrom = item.deferredFrom;
  return out;
}

function normalizeDailyActionsServer(rawDaily = {}) {
  const out = {};
  if (!rawDaily || typeof rawDaily !== "object" || Array.isArray(rawDaily)) return out;
  for (const [day, rawList] of Object.entries(rawDaily)) {
    if (!DAY_KEY_RE.test(String(day))) continue;
    const arr = Array.isArray(rawList) ? rawList : [rawList];
    const items = arr.map(normalizePlanItemServer).filter(Boolean);
    if (items.length) out[day] = items;
  }
  return out;
}

function normalizeChecklistServer(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (typeof item === "string") {
        const text = item.trim();
        return text ? { id: genTaskId(), text: clip(text, 300), done: false } : null;
      }
      if (!item || typeof item !== "object") return null;
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (!text) return null;
      return { id: clip(item.id || genTaskId(), 64), text: clip(text, 300), done: Boolean(item.done) };
    })
    .filter(Boolean)
    .slice(0, 100);
}

function normalizeLinksServer(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const url = typeof item.url === "string" ? item.url.trim() : "";
      if (!url) return null;
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : url;
      return { id: clip(item.id || genTaskId(), 64), title: clip(title, 200), url: clip(url, 1000) };
    })
    .filter(Boolean)
    .slice(0, 50);
}

export function normalizeTaskServer(raw = {}, { isArchived = false, validProjectIds = null } = {}) {
  const id = clip(String(raw?.id || genTaskId()).trim(), 64) || genTaskId();
  const name = clip(typeof raw?.name === "string" ? raw.name.trim() : "", 500);
  const category = clip(
    typeof raw?.category === "string" && raw.category.trim()
      ? (raw.category.trim() === "活动" ? "机器人" : raw.category.trim())
      : DEFAULT_CATEGORIES[0],
    100
  );
  const status = isArchived
    ? "已完成"
    : (VALID_STATUSES.has(raw?.status) ? raw.status : "进行中");
  const priority = VALID_PRIORITIES.has(raw?.priority) ? raw.priority : "高";
  const responsible = clip(typeof raw?.responsible === "string" ? raw.responsible.trim() : "", 120);
  const participants = clip(typeof raw?.participants === "string" ? raw.participants.trim() : "", 500);
  const rawPid = raw?.projectId !== undefined && raw?.projectId !== null && raw?.projectId !== "" ? Number(raw.projectId) : null;
  let projectId = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  if (projectId && validProjectIds instanceof Set && !validProjectIds.has(projectId)) {
    projectId = null;
  }
  const description = clip(typeof raw?.description === "string" ? raw.description : "", 5000);
  const checklist = normalizeChecklistServer(raw?.checklist);
  const links = normalizeLinksServer(raw?.links);
  const blocked = Boolean(raw?.blocked);
  const blockerReason = blocked ? clip(typeof raw?.blockerReason === "string" ? raw.blockerReason.trim() : "", 500) : "";

  let deadlineMode = VALID_DEADLINE_MODES.has(raw?.deadlineMode) ? raw.deadlineMode : "none";
  let deadlineDate = deadlineMode === "date" && DAY_KEY_RE.test(String(raw?.deadlineDate || "")) ? String(raw.deadlineDate) : "";
  let deadlineText = deadlineMode === "text" ? clip(typeof raw?.deadlineText === "string" ? raw.deadlineText.trim() : "", 120) : "";
  if (deadlineMode === "date" && !deadlineDate) deadlineMode = "none";
  if (deadlineMode === "text" && !deadlineText && typeof raw?.deadline === "string" && raw.deadline.trim()) {
    deadlineText = clip(raw.deadline.trim(), 120);
  }

  const archivedAt = isArchived
    ? clip(typeof raw?.archivedAt === "string" && raw.archivedAt ? raw.archivedAt : new Date().toISOString(), 40)
    : undefined;

  const task = {
    id,
    name,
    category,
    status,
    priority,
    responsible,
    participants,
    dailyActions: normalizeDailyActionsServer(raw?.dailyActions),
    deadlineMode,
    deadlineDate,
    deadlineText
  };
  if (projectId) task.projectId = projectId;
  if (description) task.description = description;
  if (checklist.length) task.checklist = checklist;
  if (links.length) task.links = links;
  if (blocked) {
    task.blocked = true;
    if (blockerReason) task.blockerReason = blockerReason;
  }
  if (archivedAt) task.archivedAt = archivedAt;
  if (Number.isInteger(Number(raw?.version)) && Number(raw.version) >= 1) {
    task.version = Number(raw.version);
  }
  if (raw?.updatedByUserId) task.updatedByUserId = Number(raw.updatedByUserId);
  if (raw?.updatedByName) task.updatedByName = String(raw.updatedByName);
  if (raw?.updatedAt) task.updatedAt = String(raw.updatedAt);
  return task;
}

// ---- Fingerprinting & Task-Level 3-Way Merge Engine ----

export function taskFieldsFingerprint(task, isArchived = false) {
  if (!task) return "";
  const norm = normalizeTaskServer(task, { isArchived });
  return JSON.stringify({
    name: norm.name,
    category: norm.category,
    status: norm.status,
    priority: norm.priority,
    responsible: norm.responsible,
    participants: norm.participants,
    projectId: norm.projectId || null,
    description: norm.description || "",
    checklist: norm.checklist || [],
    links: norm.links || [],
    blocked: Boolean(norm.blocked),
    blockerReason: norm.blockerReason || "",
    deadlineMode: norm.deadlineMode,
    deadlineDate: norm.deadlineDate,
    deadlineText: norm.deadlineText,
    isArchived: Boolean(isArchived),
    archivedAt: isArchived ? (norm.archivedAt || "") : ""
  });
}

export function dailyActionsFingerprint(dailyActions = {}) {
  const norm = normalizeDailyActionsServer(dailyActions);
  const sortedKeys = Object.keys(norm).sort();
  const canonical = {};
  for (const k of sortedKeys) canonical[k] = norm[k];
  return JSON.stringify(canonical);
}

function stableJson(value) {
  return JSON.stringify(value ?? null);
}

const MERGEABLE_TASK_FIELDS = [
  "name",
  "category",
  "status",
  "priority",
  "responsible",
  "participants",
  "projectId",
  "description",
  "checklist",
  "links",
  "blocked",
  "blockerReason",
  "deadlineMode",
  "deadlineDate",
  "deadlineText"
];

function mergeSingleTaskThreeWay(ancEntry, srvEntry, cliEntry) {
  // Exact equality shortcuts
  const ancKey = ancEntry ? `${taskFieldsFingerprint(ancEntry.task, ancEntry.isArchived)}|${dailyActionsFingerprint(ancEntry.task.dailyActions)}` : "";
  const srvKey = srvEntry ? `${taskFieldsFingerprint(srvEntry.task, srvEntry.isArchived)}|${dailyActionsFingerprint(srvEntry.task.dailyActions)}` : "";
  const cliKey = cliEntry ? `${taskFieldsFingerprint(cliEntry.task, cliEntry.isArchived)}|${dailyActionsFingerprint(cliEntry.task.dailyActions)}` : "";

  if (cliKey === ancKey) return { ok: true, entry: srvEntry, changedByServer: srvKey !== ancKey };
  if (srvKey === ancKey) return { ok: true, entry: cliEntry, changedByServer: false };
  if (cliKey === srvKey) return { ok: true, entry: srvEntry, changedByServer: false };

  // If one side deleted the task while the other side modified it -> true conflict
  if (!ancEntry || !srvEntry || !cliEntry) {
    return { ok: false };
  }

  const anc = normalizeTaskServer(ancEntry.task, { isArchived: ancEntry.isArchived });
  const srv = normalizeTaskServer(srvEntry.task, { isArchived: srvEntry.isArchived });
  const cli = normalizeTaskServer(cliEntry.task, { isArchived: cliEntry.isArchived });

  // Merge archived flag
  let isArchived = srvEntry.isArchived;
  if (cliEntry.isArchived !== ancEntry.isArchived && srvEntry.isArchived === ancEntry.isArchived) {
    isArchived = cliEntry.isArchived;
  } else if (cliEntry.isArchived !== ancEntry.isArchived && srvEntry.isArchived !== ancEntry.isArchived && cliEntry.isArchived !== srvEntry.isArchived) {
    return { ok: false };
  }

  const merged = {
    id: srv.id,
    version: srv.version,
    updatedByUserId: srv.updatedByUserId,
    updatedByName: srv.updatedByName,
    updatedAt: srv.updatedAt,
    archivedAt: isArchived ? (cli.archivedAt || srv.archivedAt || new Date().toISOString()) : undefined
  };

  for (const field of MERGEABLE_TASK_FIELDS) {
    const aVal = anc[field] ?? null;
    const sVal = srv[field] ?? null;
    const cVal = cli[field] ?? null;
    const aStr = stableJson(aVal);
    const sStr = stableJson(sVal);
    const cStr = stableJson(cVal);

    if (cStr === aStr) merged[field] = srv[field];
    else if (sStr === aStr) merged[field] = cli[field];
    else if (cStr === sStr) merged[field] = srv[field];
    else return { ok: false };
  }

  // Day-by-day 3-way merge of dailyActions
  const allDays = new Set([
    ...Object.keys(anc.dailyActions || {}),
    ...Object.keys(srv.dailyActions || {}),
    ...Object.keys(cli.dailyActions || {})
  ]);
  const mergedDaily = {};
  for (const day of [...allDays].sort()) {
    const aItems = anc.dailyActions?.[day] || [];
    const sItems = srv.dailyActions?.[day] || [];
    const cItems = cli.dailyActions?.[day] || [];
    const aStr = stableJson(aItems);
    const sStr = stableJson(sItems);
    const cStr = stableJson(cItems);

    let chosen;
    if (cStr === aStr) chosen = sItems;
    else if (sStr === aStr) chosen = cItems;
    else if (cStr === sStr) chosen = sItems;
    else return { ok: false };

    if (chosen.length) mergedDaily[day] = chosen;
  }
  merged.dailyActions = mergedDaily;

  return {
    ok: true,
    entry: {
      task: normalizeTaskServer(merged, { isArchived }),
      isArchived
    },
    changedByServer: true
  };
}

function indexTasksForMerge(state) {
  const map = new Map();
  const activeOrder = [];
  const archivedOrder = [];
  for (const t of Array.isArray(state?.tasks) ? state.tasks : []) {
    if (!t?.id || map.has(t.id)) continue;
    map.set(t.id, { task: t, isArchived: false });
    activeOrder.push(t.id);
  }
  for (const t of Array.isArray(state?.archivedTasks) ? state.archivedTasks : []) {
    if (!t?.id || map.has(t.id)) continue;
    map.set(t.id, { task: t, isArchived: true });
    archivedOrder.push(t.id);
  }
  return { map, activeOrder, archivedOrder };
}

function mergeInboxThreeWay(ancList = [], srvList = [], cliList = []) {
  const byId = (arr) => new Map((Array.isArray(arr) ? arr : []).filter((i) => i?.id).map((i) => [String(i.id), i]));
  const ancMap = byId(ancList);
  const srvMap = byId(srvList);
  const cliMap = byId(cliList);
  const order = [...new Set([
    ...(Array.isArray(cliList) ? cliList : []).map((i) => String(i?.id || "")),
    ...(Array.isArray(srvList) ? srvList : []).map((i) => String(i?.id || ""))
  ].filter(Boolean))];

  const out = [];
  for (const id of order) {
    const a = ancMap.get(id) || null;
    const s = srvMap.get(id) || null;
    const c = cliMap.get(id) || null;
    const aStr = stableJson(a);
    const sStr = stableJson(s);
    const cStr = stableJson(c);
    let chosen = null;
    if (cStr === aStr) chosen = s;
    else if (sStr === aStr) chosen = c;
    else if (cStr === sStr) chosen = s;
    else return { ok: false };
    if (chosen) out.push(chosen);
  }
  return { ok: true, items: out };
}

/**
 * Deterministic task-level & field-level 3-way workspace merge.
 * Allows concurrent edits on different tasks (or different fields/days of the same task)
 * to merge seamlessly without triggering false 409 conflicts.
 */
export function mergeWorkspaceStatesThreeWay(ancestor, serverCurrent, clientIncoming) {
  if (!ancestor || !serverCurrent || !clientIncoming) {
    return { ok: false, conflictingTaskIds: [] };
  }

  const ancIdx = indexTasksForMerge(ancestor);
  const srvIdx = indexTasksForMerge(serverCurrent);
  const cliIdx = indexTasksForMerge(clientIncoming);

  const allIds = [...new Set([...cliIdx.activeOrder, ...srvIdx.activeOrder, ...cliIdx.archivedOrder, ...srvIdx.archivedOrder, ...ancIdx.map.keys()])];
  const mergedActive = [];
  const mergedArchived = [];
  const conflictingTaskIds = [];
  const autoMergedTaskIds = [];

  for (const id of allIds) {
    const res = mergeSingleTaskThreeWay(ancIdx.map.get(id) || null, srvIdx.map.get(id) || null, cliIdx.map.get(id) || null);
    if (!res.ok) {
      conflictingTaskIds.push(id);
      continue;
    }
    if (res.changedByServer) autoMergedTaskIds.push(id);
    if (res.entry) {
      if (res.entry.isArchived) mergedArchived.push(res.entry.task);
      else mergedActive.push(res.entry.task);
    }
  }

  if (conflictingTaskIds.length) {
    return { ok: false, conflictingTaskIds };
  }

  const inboxMerge = mergeInboxThreeWay(ancestor.inbox, serverCurrent.inbox, clientIncoming.inbox);
  if (!inboxMerge.ok) {
    return { ok: false, conflictingTaskIds: ["__inbox__"] };
  }

  const categories = [...new Set([
    ...(Array.isArray(clientIncoming.categories) ? clientIncoming.categories : []),
    ...(Array.isArray(serverCurrent.categories) ? serverCurrent.categories : [])
  ].filter(Boolean))];

  const ancColors = ancestor.categoryColors || {};
  const srvColors = serverCurrent.categoryColors || {};
  const cliColors = clientIncoming.categoryColors || {};
  const mergedColors = { ...srvColors };
  for (const key of new Set([...Object.keys(ancColors), ...Object.keys(srvColors), ...Object.keys(cliColors)])) {
    if (cliColors[key] !== ancColors[key] && srvColors[key] === ancColors[key]) {
      if (cliColors[key] === undefined) delete mergedColors[key];
      else mergedColors[key] = cliColors[key];
    }
  }

  return {
    ok: true,
    autoMergedTaskIds,
    mergedState: {
      schemaVersion: 4,
      _lastModified: Date.now(),
      categories: categories.length ? categories : [...DEFAULT_CATEGORIES],
      categoryColors: mergedColors,
      tasks: mergedActive,
      archivedTasks: mergedArchived,
      inbox: inboxMerge.items
    }
  };
}

// ---- Relational Schema & Online Migration ----

export async function ensureTaskSchema() {
  const pool = getDbPool();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      workspace_user_id INT UNSIGNED NOT NULL,
      id VARCHAR(64) NOT NULL,
      name VARCHAR(500) NOT NULL DEFAULT '',
      category VARCHAR(100) NOT NULL DEFAULT '日常任务',
      status VARCHAR(32) NOT NULL DEFAULT '进行中',
      priority VARCHAR(16) NOT NULL DEFAULT '高',
      responsible VARCHAR(120) NOT NULL DEFAULT '',
      participants VARCHAR(500) NOT NULL DEFAULT '',
      project_id INT UNSIGNED NULL DEFAULT NULL,
      description TEXT NULL,
      checklist_json MEDIUMTEXT NULL,
      links_json MEDIUMTEXT NULL,
      blocked TINYINT(1) NOT NULL DEFAULT 0,
      blocker_reason VARCHAR(500) NOT NULL DEFAULT '',
      deadline_mode VARCHAR(16) NOT NULL DEFAULT 'none',
      deadline_date CHAR(10) NULL DEFAULT NULL,
      deadline_text VARCHAR(120) NOT NULL DEFAULT '',
      is_archived TINYINT(1) NOT NULL DEFAULT 0,
      archived_at VARCHAR(40) NULL DEFAULT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      version INT UNSIGNED NOT NULL DEFAULT 1,
      updated_by_user_id INT UNSIGNED NULL DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (workspace_user_id, id),
      INDEX idx_tasks_project (project_id, is_archived, status),
      INDEX idx_tasks_workspace_archived (workspace_user_id, is_archived, sort_order),
      INDEX idx_tasks_deadline (is_archived, status, deadline_date),
      INDEX idx_tasks_blocked (is_archived, blocked),
      INDEX idx_tasks_category (category, is_archived),
      CONSTRAINT fk_tasks_workspace_user FOREIGN KEY (workspace_user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_tasks_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL,
      CONSTRAINT fk_tasks_updated_by FOREIGN KEY (updated_by_user_id) REFERENCES users(id) ON DELETE SET NULL
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_daily_actions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      workspace_user_id INT UNSIGNED NOT NULL,
      task_id VARCHAR(64) NOT NULL,
      day_key CHAR(10) NOT NULL,
      sort_order SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      title VARCHAR(500) NOT NULL DEFAULT '',
      content TEXT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      done TINYINT(1) NOT NULL DEFAULT 0,
      handled_at VARCHAR(40) NULL DEFAULT NULL,
      handled_reason VARCHAR(64) NULL DEFAULT NULL,
      deferred_from CHAR(10) NULL DEFAULT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_tda_workspace_day (workspace_user_id, day_key),
      INDEX idx_tda_task_day (workspace_user_id, task_id, day_key, sort_order),
      INDEX idx_tda_day_status (day_key, status, done),
      CONSTRAINT fk_tda_task FOREIGN KEY (workspace_user_id, task_id) REFERENCES tasks(workspace_user_id, id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  const [cols] = await pool.query(
    `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'user_states'
        AND COLUMN_NAME = 'tasks_migrated'`
  );
  if (!cols.length) {
    await pool.query("ALTER TABLE user_states ADD COLUMN tasks_migrated TINYINT(1) NOT NULL DEFAULT 0 AFTER revision");
  }
}

async function loadValidProjectIds(conn) {
  const [rows] = await conn.query("SELECT id FROM projects");
  return new Set(rows.map((r) => Number(r.id)));
}

function buildTaskInsertTuple(workspaceUserId, task, { isArchived, sortOrder, actorUserId }) {
  return [
    workspaceUserId,
    task.id,
    task.name,
    task.category,
    task.status,
    task.priority,
    task.responsible,
    task.participants,
    task.projectId || null,
    task.description || null,
    task.checklist?.length ? JSON.stringify(task.checklist) : null,
    task.links?.length ? JSON.stringify(task.links) : null,
    task.blocked ? 1 : 0,
    task.blockerReason || "",
    task.deadlineMode,
    task.deadlineDate || null,
    task.deadlineText || "",
    isArchived ? 1 : 0,
    isArchived ? (task.archivedAt || new Date().toISOString()) : null,
    sortOrder,
    Number(task.version || 1),
    actorUserId || null
  ];
}

function buildDailyActionTuples(workspaceUserId, taskId, dailyActions = {}) {
  const rows = [];
  for (const [day, items] of Object.entries(dailyActions || {})) {
    if (!DAY_KEY_RE.test(day) || !Array.isArray(items)) continue;
    items.forEach((item, idx) => {
      const norm = normalizePlanItemServer(item);
      if (!norm) return;
      rows.push([
        workspaceUserId,
        taskId,
        day,
        idx,
        norm.title,
        norm.content || null,
        norm.status,
        norm.done ? 1 : 0,
        norm.handledAt || null,
        norm.handledReason || null,
        norm.deferredFrom || null
      ]);
    });
  }
  return rows;
}

const TASK_INSERT_SQL = `INSERT INTO tasks (
  workspace_user_id, id, name, category, status, priority, responsible, participants,
  project_id, description, checklist_json, links_json, blocked, blocker_reason,
  deadline_mode, deadline_date, deadline_text, is_archived, archived_at, sort_order,
  version, updated_by_user_id
) VALUES ?`;

const DAILY_INSERT_SQL = `INSERT INTO task_daily_actions (
  workspace_user_id, task_id, day_key, sort_order, title, content,
  status, done, handled_at, handled_reason, deferred_from
) VALUES ?`;

function extractMetadataPayload(state) {
  return {
    schemaVersion: 4,
    _lastModified: typeof state?._lastModified === "number" ? state._lastModified : Date.now(),
    categories: Array.isArray(state?.categories) && state.categories.length ? state.categories : [...DEFAULT_CATEGORIES],
    categoryColors: state?.categoryColors && typeof state.categoryColors === "object" && !Array.isArray(state.categoryColors)
      ? state.categoryColors
      : {},
    inbox: Array.isArray(state?.inbox) ? state.inbox : []
  };
}

/**
 * Idempotent one-time online migration from legacy user_states.data_json blobs
 * into normalized `tasks` and `task_daily_actions` tables.
 */
export async function migrateJsonWorkspacesToRelational() {
  const pool = getDbPool();
  const [pendingRows] = await pool.query(
    "SELECT user_id FROM user_states WHERE tasks_migrated = 0"
  );
  if (!pendingRows.length) return { migratedUsers: 0, migratedTasks: 0, migratedActions: 0 };

  const validProjectIds = await loadValidProjectIds(pool);
  let migratedUsers = 0;
  let migratedTasks = 0;
  let migratedActions = 0;

  for (const row of pendingRows) {
    const userId = Number(row.user_id);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [locked] = await conn.query(
        "SELECT data_json, tasks_migrated FROM user_states WHERE user_id = ? FOR UPDATE",
        [userId]
      );
      if (!locked.length || Number(locked[0].tasks_migrated) === 1) {
        await conn.commit();
        continue;
      }

      const parsed = parseJsonSafe(locked[0].data_json, {});
      const seenIds = new Set();
      const taskTuples = [];
      const actionTuples = [];

      const rawTasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
      rawTasks.forEach((raw, idx) => {
        const norm = normalizeTaskServer(raw, { isArchived: false, validProjectIds });
        if (!norm.name) return;
        let id = norm.id;
        while (seenIds.has(id)) id = genTaskId();
        seenIds.add(id);
        norm.id = id;
        taskTuples.push(buildTaskInsertTuple(userId, norm, { isArchived: false, sortOrder: idx, actorUserId: userId }));
        actionTuples.push(...buildDailyActionTuples(userId, norm.id, norm.dailyActions));
      });

      const rawArchived = Array.isArray(parsed?.archivedTasks) ? parsed.archivedTasks : [];
      rawArchived.forEach((raw, idx) => {
        const norm = normalizeTaskServer(raw, { isArchived: true, validProjectIds });
        if (!norm.name) return;
        let id = norm.id;
        while (seenIds.has(id)) id = genTaskId();
        seenIds.add(id);
        norm.id = id;
        taskTuples.push(buildTaskInsertTuple(userId, norm, { isArchived: true, sortOrder: idx, actorUserId: userId }));
        actionTuples.push(...buildDailyActionTuples(userId, norm.id, norm.dailyActions));
      });

      // Clear any partial prior rows for this user before inserting cleanly
      await conn.query("DELETE FROM tasks WHERE workspace_user_id = ?", [userId]);
      if (taskTuples.length) {
        await conn.query(TASK_INSERT_SQL, [taskTuples]);
      }
      if (actionTuples.length) {
        for (let offset = 0; offset < actionTuples.length; offset += 500) {
          await conn.query(DAILY_INSERT_SQL, [actionTuples.slice(offset, offset + 500)]);
        }
      }

      const meta = extractMetadataPayload(parsed);
      await conn.query(
        "UPDATE user_states SET data_json = ?, tasks_migrated = 1 WHERE user_id = ?",
        [JSON.stringify(meta), userId]
      );

      await conn.commit();
      migratedUsers += 1;
      migratedTasks += taskTuples.length;
      migratedActions += actionTuples.length;
    } catch (error) {
      await conn.rollback();
      console.error(`[migration] failed migrating tasks for user ${userId}:`, error);
      throw error;
    } finally {
      conn.release();
    }
  }

  if (migratedUsers > 0) {
    console.log(`[migration] migrated ${migratedUsers} workspace(s), ${migratedTasks} task(s), ${migratedActions} daily action(s) to relational tables.`);
  }
  return { migratedUsers, migratedTasks, migratedActions };
}

// ---- Hydration & Relational Diff Persistence ----

export function hydrateTaskRow(row, dailyActions = {}, actor = null) {
  const checklist = parseJsonSafe(row.checklist_json, []);
  const links = parseJsonSafe(row.links_json, []);
  const isArchived = Boolean(row.is_archived);
  const task = {
    id: row.id,
    name: row.name || "",
    category: row.category || DEFAULT_CATEGORIES[0],
    status: isArchived ? "已完成" : (row.status || "进行中"),
    priority: row.priority || "高",
    responsible: row.responsible || "",
    participants: row.participants || "",
    dailyActions,
    deadlineMode: row.deadline_mode || "none",
    deadlineDate: row.deadline_date || "",
    deadlineText: row.deadline_text || "",
    version: Number(row.version || 1)
  };
  if (row.project_id) task.projectId = Number(row.project_id);
  if (row.description) task.description = row.description;
  if (Array.isArray(checklist) && checklist.length) task.checklist = checklist;
  if (Array.isArray(links) && links.length) task.links = links;
  if (row.blocked) {
    task.blocked = true;
    if (row.blocker_reason) task.blockerReason = row.blocker_reason;
  }
  if (isArchived && row.archived_at) task.archivedAt = row.archived_at;
  if (row.updated_by_user_id) task.updatedByUserId = Number(row.updated_by_user_id);
  if (row.updated_by_display_name || row.updated_by_username) {
    task.updatedByName = row.updated_by_display_name || maskUsernameForActor(actor, row.updated_by_username || "");
  }
  if (row.updated_at) task.updatedAt = new Date(row.updated_at).toISOString();
  return task;
}

export function hydrateActionRow(row) {
  const item = {
    title: row.title || "",
    content: row.content || "",
    done: Boolean(row.done) || row.status === "done",
    status: row.status || (row.done ? "done" : "pending")
  };
  if (row.handled_at) item.handledAt = row.handled_at;
  if (row.handled_reason) item.handledReason = row.handled_reason;
  if (row.deferred_from) item.deferredFrom = row.deferred_from;
  return item;
}

export async function loadWorkspaceRelationalTasks(conn, userId, actor = null) {
  const [taskRows] = await conn.query(
    `SELECT t.*,
            upd.username AS updated_by_username,
            upd.display_name AS updated_by_display_name
       FROM tasks t
       LEFT JOIN users upd ON upd.id = t.updated_by_user_id
      WHERE t.workspace_user_id = ?
      ORDER BY t.is_archived ASC, t.sort_order ASC, t.created_at ASC`,
    [userId]
  );

  const [actionRows] = await conn.query(
    `SELECT task_id, day_key, sort_order, title, content, status, done, handled_at, handled_reason, deferred_from
       FROM task_daily_actions
      WHERE workspace_user_id = ?
      ORDER BY day_key ASC, sort_order ASC, id ASC`,
    [userId]
  );

  const actionsByTask = new Map();
  for (const row of actionRows) {
    let map = actionsByTask.get(row.task_id);
    if (!map) {
      map = {};
      actionsByTask.set(row.task_id, map);
    }
    if (!map[row.day_key]) map[row.day_key] = [];
    map[row.day_key].push(hydrateActionRow(row));
  }

  const tasks = [];
  const archivedTasks = [];
  for (const row of taskRows) {
    const hydrated = hydrateTaskRow(row, actionsByTask.get(row.id) || {}, actor);
    if (row.is_archived) archivedTasks.push(hydrated);
    else tasks.push(hydrated);
  }
  return { tasks, archivedTasks };
}

/**
 * Syncs only added / modified / removed tasks and daily actions into MySQL
 * inside an active transaction, preserving untouched task versions and metadata.
 */
export async function syncWorkspaceTasksDiff(conn, userId, previousState, nextState, actorUserId) {
  const validProjectIds = await loadValidProjectIds(conn);

  const prevMap = new Map();
  (previousState?.tasks || []).forEach((t, idx) => {
    if (t?.id) prevMap.set(String(t.id), { task: t, isArchived: false, sortOrder: idx });
  });
  (previousState?.archivedTasks || []).forEach((t, idx) => {
    if (t?.id && !prevMap.has(String(t.id))) prevMap.set(String(t.id), { task: t, isArchived: true, sortOrder: idx });
  });

  const nextEntries = [];
  const seenIds = new Set();
  (nextState?.tasks || []).forEach((raw, idx) => {
    const norm = normalizeTaskServer(raw, { isArchived: false, validProjectIds });
    if (!norm.name || seenIds.has(norm.id)) return;
    seenIds.add(norm.id);
    nextEntries.push({ task: norm, isArchived: false, sortOrder: idx });
  });
  (nextState?.archivedTasks || []).forEach((raw, idx) => {
    const norm = normalizeTaskServer(raw, { isArchived: true, validProjectIds });
    if (!norm.name || seenIds.has(norm.id)) return;
    seenIds.add(norm.id);
    nextEntries.push({ task: norm, isArchived: true, sortOrder: idx });
  });

  const deletedIds = [];
  for (const prevId of prevMap.keys()) {
    if (!seenIds.has(prevId)) deletedIds.push(prevId);
  }
  if (deletedIds.length) {
    await conn.query(
      "DELETE FROM tasks WHERE workspace_user_id = ? AND id IN (?)",
      [userId, deletedIds]
    );
  }

  const insertTaskTuples = [];
  const insertActionTuples = [];

  for (const entry of nextEntries) {
    const { task, isArchived, sortOrder } = entry;
    const prev = prevMap.get(task.id);

    if (!prev) {
      task.version = 1;
      insertTaskTuples.push(buildTaskInsertTuple(userId, task, { isArchived, sortOrder, actorUserId }));
      insertActionTuples.push(...buildDailyActionTuples(userId, task.id, task.dailyActions));
      continue;
    }

    const fieldsChanged = taskFieldsFingerprint(prev.task, prev.isArchived) !== taskFieldsFingerprint(task, isArchived);
    const actionsChanged = dailyActionsFingerprint(prev.task.dailyActions) !== dailyActionsFingerprint(task.dailyActions);
    const orderChanged = prev.sortOrder !== sortOrder;

    if (fieldsChanged || actionsChanged) {
      await conn.query(
        `UPDATE tasks
            SET name = ?, category = ?, status = ?, priority = ?, responsible = ?, participants = ?,
                project_id = ?, description = ?, checklist_json = ?, links_json = ?,
                blocked = ?, blocker_reason = ?, deadline_mode = ?, deadline_date = ?, deadline_text = ?,
                is_archived = ?, archived_at = ?, sort_order = ?,
                version = version + 1, updated_by_user_id = ?
          WHERE workspace_user_id = ? AND id = ?`,
        [
          task.name,
          task.category,
          task.status,
          task.priority,
          task.responsible,
          task.participants,
          task.projectId || null,
          task.description || null,
          task.checklist?.length ? JSON.stringify(task.checklist) : null,
          task.links?.length ? JSON.stringify(task.links) : null,
          task.blocked ? 1 : 0,
          task.blockerReason || "",
          task.deadlineMode,
          task.deadlineDate || null,
          task.deadlineText || "",
          isArchived ? 1 : 0,
          isArchived ? (task.archivedAt || new Date().toISOString()) : null,
          sortOrder,
          actorUserId || null,
          userId,
          task.id
        ]
      );
      if (actionsChanged) {
        await conn.query(
          "DELETE FROM task_daily_actions WHERE workspace_user_id = ? AND task_id = ?",
          [userId, task.id]
        );
        insertActionTuples.push(...buildDailyActionTuples(userId, task.id, task.dailyActions));
      }
    } else if (orderChanged) {
      await conn.query(
        "UPDATE tasks SET sort_order = ? WHERE workspace_user_id = ? AND id = ?",
        [sortOrder, userId, task.id]
      );
    }
  }

  if (insertTaskTuples.length) {
    await conn.query(TASK_INSERT_SQL, [insertTaskTuples]);
  }
  if (insertActionTuples.length) {
    for (let offset = 0; offset < insertActionTuples.length; offset += 500) {
      await conn.query(DAILY_INSERT_SQL, [insertActionTuples.slice(offset, offset + 500)]);
    }
  }
}

// ---- Single-Task Atomic Co-Editing (Project & Multi-User Safe) ----

export async function getSingleRelationalTask(workspaceUserId, taskId, actor = null) {
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT t.*,
            upd.username AS updated_by_username,
            upd.display_name AS updated_by_display_name
       FROM tasks t
       LEFT JOIN users upd ON upd.id = t.updated_by_user_id
      WHERE t.workspace_user_id = ? AND t.id = ?
      LIMIT 1`,
    [workspaceUserId, String(taskId)]
  );
  if (!rows.length) return { task: null, archived: false };

  const [actionRows] = await pool.query(
    `SELECT day_key, sort_order, title, content, status, done, handled_at, handled_reason, deferred_from
       FROM task_daily_actions
      WHERE workspace_user_id = ? AND task_id = ?
      ORDER BY day_key ASC, sort_order ASC, id ASC`,
    [workspaceUserId, String(taskId)]
  );

  const dailyActions = {};
  for (const r of actionRows) {
    if (!dailyActions[r.day_key]) dailyActions[r.day_key] = [];
    dailyActions[r.day_key].push(hydrateActionRow(r));
  }

  return {
    task: hydrateTaskRow(rows[0], dailyActions, actor),
    archived: Boolean(rows[0].is_archived)
  };
}

async function snapshotWorkspaceHistoryBeforeMutation(conn, workspaceUserId, actorUserId) {
  await conn.query(
    "INSERT IGNORE INTO user_states (user_id, data_json, revision, tasks_migrated) VALUES (?, '{}', 0, 1)",
    [workspaceUserId]
  );
  const [wsRows] = await conn.query(
    "SELECT data_json, revision FROM user_states WHERE user_id = ? FOR UPDATE",
    [workspaceUserId]
  );
  const currentRevision = Number(wsRows[0]?.revision || 0);
  const meta = extractMetadataPayload(parseJsonSafe(wsRows[0]?.data_json, {}));
  const { tasks, archivedTasks } = await loadWorkspaceRelationalTasks(conn, workspaceUserId);
  const fullBeforeState = { ...meta, tasks, archivedTasks };

  if (currentRevision > 0) {
    await conn.query(
      "INSERT INTO user_state_history (user_id, revision, data_json, actor_user_id) VALUES (?, ?, ?, ?)",
      [workspaceUserId, currentRevision, JSON.stringify(fullBeforeState), actorUserId]
    );
    if (currentRevision > STATE_HISTORY_KEEP) {
      await conn.query(
        "DELETE FROM user_state_history WHERE user_id = ? AND revision <= ?",
        [workspaceUserId, currentRevision - STATE_HISTORY_KEEP]
      );
    }
  }

  const nextRevision = currentRevision + 1;
  meta._lastModified = Date.now();
  await conn.query(
    "UPDATE user_states SET data_json = ?, revision = ?, tasks_migrated = 1 WHERE user_id = ?",
    [JSON.stringify(meta), nextRevision, workspaceUserId]
  );

  return { currentRevision, nextRevision, meta, fullBeforeState };
}

export async function patchTaskRelational({
  workspaceUserId,
  taskId,
  patch = {},
  baseVersion = null,
  actorUserId,
  allowProjectChange = false,
  actor = null
}) {
  const wsId = Number(workspaceUserId);
  const safeTaskId = String(taskId || "").trim();
  const pool = getDbPool();
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const { nextRevision, fullBeforeState } = await snapshotWorkspaceHistoryBeforeMutation(conn, wsId, actorUserId);

    const [rows] = await conn.query(
      "SELECT * FROM tasks WHERE workspace_user_id = ? AND id = ? FOR UPDATE",
      [wsId, safeTaskId]
    );
    if (!rows.length) {
      throw Object.assign(new Error("该任务已被删除或不存在"), { code: "NOT_FOUND" });
    }

    const row = rows[0];
    const currentVersion = Number(row.version || 1);
    const [actionRows] = await conn.query(
      "SELECT day_key, sort_order, title, content, status, done, handled_at, handled_reason, deferred_from FROM task_daily_actions WHERE workspace_user_id = ? AND task_id = ? ORDER BY day_key ASC, sort_order ASC, id ASC",
      [wsId, safeTaskId]
    );
    const dailyActions = {};
    for (const r of actionRows) {
      if (!dailyActions[r.day_key]) dailyActions[r.day_key] = [];
      dailyActions[r.day_key].push(hydrateActionRow(r));
    }
    const existingTask = hydrateTaskRow(row, dailyActions, actor);

    if (baseVersion !== null && baseVersion !== undefined && Number(baseVersion) !== currentVersion) {
      throw Object.assign(new Error("该任务已被其他成员更新，请刷新后重试"), {
        code: "TASK_CONFLICT",
        latestTask: existingTask
      });
    }

    const validProjectIds = allowProjectChange ? await loadValidProjectIds(conn) : null;
    const isArchived = patch.isArchived !== undefined && allowProjectChange
      ? Boolean(patch.isArchived)
      : Boolean(row.is_archived);

    const mergedRaw = {
      ...existingTask,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.category !== undefined ? { category: patch.category } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.responsible !== undefined ? { responsible: patch.responsible } : {}),
      ...(patch.participants !== undefined ? { participants: patch.participants } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.checklist !== undefined ? { checklist: patch.checklist } : {}),
      ...(patch.links !== undefined ? { links: patch.links } : {}),
      ...(patch.blocked !== undefined ? { blocked: patch.blocked } : {}),
      ...(patch.blockerReason !== undefined ? { blockerReason: patch.blockerReason } : {}),
      ...(patch.deadlineMode !== undefined ? { deadlineMode: patch.deadlineMode } : {}),
      ...(patch.deadlineDate !== undefined ? { deadlineDate: patch.deadlineDate } : {}),
      ...(patch.deadlineText !== undefined ? { deadlineText: patch.deadlineText } : {}),
      ...(allowProjectChange && patch.projectId !== undefined ? { projectId: patch.projectId } : {})
    };

    const nextTask = normalizeTaskServer(mergedRaw, { isArchived, validProjectIds });
    if (!nextTask.name) {
      throw Object.assign(new Error("任务名称不能为空"), { code: "INVALID_TASK" });
    }

    await conn.query(
      `UPDATE tasks
          SET name = ?, category = ?, status = ?, priority = ?, responsible = ?, participants = ?,
              project_id = ?, description = ?, checklist_json = ?, links_json = ?,
              blocked = ?, blocker_reason = ?, deadline_mode = ?, deadline_date = ?, deadline_text = ?,
              is_archived = ?, archived_at = ?, version = version + 1, updated_by_user_id = ?
        WHERE workspace_user_id = ? AND id = ?`,
      [
        nextTask.name,
        nextTask.category,
        nextTask.status,
        nextTask.priority,
        nextTask.responsible,
        nextTask.participants,
        nextTask.projectId || null,
        nextTask.description || null,
        nextTask.checklist?.length ? JSON.stringify(nextTask.checklist) : null,
        nextTask.links?.length ? JSON.stringify(nextTask.links) : null,
        nextTask.blocked ? 1 : 0,
        nextTask.blockerReason || "",
        nextTask.deadlineMode,
        nextTask.deadlineDate || null,
        nextTask.deadlineText || "",
        isArchived ? 1 : 0,
        isArchived ? (nextTask.archivedAt || new Date().toISOString()) : null,
        actorUserId || null,
        wsId,
        safeTaskId
      ]
    );

    const afterStateForMentions = {
      ...fullBeforeState,
      tasks: isArchived
        ? fullBeforeState.tasks.filter((t) => t.id !== safeTaskId)
        : fullBeforeState.tasks.map((t) => (t.id === safeTaskId ? nextTask : t))
    };
    const createdMentions = await createMentionNotifications(conn, {
      actorUserId,
      workspaceUserId: wsId,
      beforeState: fullBeforeState,
      afterState: afterStateForMentions
    });

    const newlyBlocked = nextTask.blocked && nextTask.status !== "已完成" && (!existingTask.blocked || existingTask.blockerReason !== nextTask.blockerReason)
      ? [nextTask]
      : [];

    const [updatedRows] = await conn.query(
      `SELECT t.*, upd.username AS updated_by_username, upd.display_name AS updated_by_display_name
         FROM tasks t
         LEFT JOIN users upd ON upd.id = t.updated_by_user_id
        WHERE t.workspace_user_id = ? AND t.id = ? LIMIT 1`,
      [wsId, safeTaskId]
    );

    await conn.commit();

    return {
      task: hydrateTaskRow(updatedRows[0], dailyActions, actor),
      archived: isArchived,
      revision: nextRevision,
      events: { createdMentions, newlyBlocked }
    };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

export async function saveTaskDayPlansRelational({
  workspaceUserId,
  taskId,
  day,
  items = [],
  baseVersion = null,
  actorUserId,
  actor = null
}) {
  const wsId = Number(workspaceUserId);
  const safeTaskId = String(taskId || "").trim();
  const safeDay = String(day || "").trim();
  if (!DAY_KEY_RE.test(safeDay)) {
    throw Object.assign(new Error("日期格式必须为 YYYY-MM-DD"), { code: "INVALID_DAY" });
  }

  const normalizedItems = (Array.isArray(items) ? items : [items]).map(normalizePlanItemServer).filter(Boolean).slice(0, 50);
  const pool = getDbPool();
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const { nextRevision, fullBeforeState } = await snapshotWorkspaceHistoryBeforeMutation(conn, wsId, actorUserId);

    const [rows] = await conn.query(
      "SELECT * FROM tasks WHERE workspace_user_id = ? AND id = ? FOR UPDATE",
      [wsId, safeTaskId]
    );
    if (!rows.length) {
      throw Object.assign(new Error("该任务已被删除或不存在"), { code: "NOT_FOUND" });
    }

    const row = rows[0];
    const currentVersion = Number(row.version || 1);
    if (baseVersion !== null && baseVersion !== undefined && Number(baseVersion) !== currentVersion) {
      const latest = await getSingleRelationalTask(wsId, safeTaskId, actor);
      throw Object.assign(new Error("该任务已被其他成员更新，请刷新后重试"), {
        code: "TASK_CONFLICT",
        latestTask: latest.task
      });
    }

    await conn.query(
      "DELETE FROM task_daily_actions WHERE workspace_user_id = ? AND task_id = ? AND day_key = ?",
      [wsId, safeTaskId, safeDay]
    );

    if (normalizedItems.length) {
      const tuples = normalizedItems.map((norm, idx) => [
        wsId,
        safeTaskId,
        safeDay,
        idx,
        norm.title,
        norm.content || null,
        norm.status,
        norm.done ? 1 : 0,
        norm.handledAt || null,
        norm.handledReason || null,
        norm.deferredFrom || null
      ]);
      await conn.query(DAILY_INSERT_SQL, [tuples]);
    }

    await conn.query(
      "UPDATE tasks SET version = version + 1, updated_by_user_id = ? WHERE workspace_user_id = ? AND id = ?",
      [actorUserId || null, wsId, safeTaskId]
    );

    const [allActions] = await conn.query(
      "SELECT day_key, sort_order, title, content, status, done, handled_at, handled_reason, deferred_from FROM task_daily_actions WHERE workspace_user_id = ? AND task_id = ? ORDER BY day_key ASC, sort_order ASC, id ASC",
      [wsId, safeTaskId]
    );
    const dailyActions = {};
    for (const r of allActions) {
      if (!dailyActions[r.day_key]) dailyActions[r.day_key] = [];
      dailyActions[r.day_key].push(hydrateActionRow(r));
    }

    const [updatedRows] = await conn.query(
      `SELECT t.*, upd.username AS updated_by_username, upd.display_name AS updated_by_display_name
         FROM tasks t
         LEFT JOIN users upd ON upd.id = t.updated_by_user_id
        WHERE t.workspace_user_id = ? AND t.id = ? LIMIT 1`,
      [wsId, safeTaskId]
    );
    const hydratedTask = hydrateTaskRow(updatedRows[0], dailyActions, actor);

    const afterState = {
      ...fullBeforeState,
      tasks: fullBeforeState.tasks.map((t) => (t.id === safeTaskId ? hydratedTask : t))
    };
    const createdMentions = await createMentionNotifications(conn, {
      actorUserId,
      workspaceUserId: wsId,
      beforeState: fullBeforeState,
      afterState
    });

    await conn.commit();

    return {
      task: hydratedTask,
      day: safeDay,
      items: normalizedItems,
      revision: nextRevision,
      events: { createdMentions }
    };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

export async function createProjectTaskRelational({ actor, projectId, payload = {} }) {
  const wsId = Number(actor.id);
  const pid = Number(projectId);
  const pool = getDbPool();
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const { nextRevision, fullBeforeState } = await snapshotWorkspaceHistoryBeforeMutation(conn, wsId, actor.id);
    const validProjectIds = await loadValidProjectIds(conn);
    if (!validProjectIds.has(pid)) {
      throw Object.assign(new Error("项目组不存在"), { code: "PROJECT_NOT_FOUND" });
    }

    const task = normalizeTaskServer(
      {
        ...payload,
        id: genTaskId(),
        projectId: pid,
        responsible: payload.responsible || actor.displayName || actor.username || "我"
      },
      { isArchived: false, validProjectIds }
    );
    if (!task.name) {
      throw Object.assign(new Error("任务名称不能为空"), { code: "INVALID_TASK" });
    }

    const [orderRows] = await conn.query(
      "SELECT COALESCE(MIN(sort_order), 0) - 1 AS next_sort FROM tasks WHERE workspace_user_id = ? AND is_archived = 0",
      [wsId]
    );
    const sortOrder = Number(orderRows[0]?.next_sort ?? 0);

    await conn.query(TASK_INSERT_SQL, [[buildTaskInsertTuple(wsId, task, { isArchived: false, sortOrder, actorUserId: actor.id })]]);
    const actionTuples = buildDailyActionTuples(wsId, task.id, task.dailyActions);
    if (actionTuples.length) {
      await conn.query(DAILY_INSERT_SQL, [actionTuples]);
    }

    const afterState = { ...fullBeforeState, tasks: [task, ...fullBeforeState.tasks] };
    const createdMentions = await createMentionNotifications(conn, {
      actorUserId: actor.id,
      workspaceUserId: wsId,
      beforeState: fullBeforeState,
      afterState
    });
    const newlyBlocked = task.blocked && task.status !== "已完成" ? [task] : [];

    const [inserted] = await conn.query(
      `SELECT t.*, upd.username AS updated_by_username, upd.display_name AS updated_by_display_name
         FROM tasks t
         LEFT JOIN users upd ON upd.id = t.updated_by_user_id
        WHERE t.workspace_user_id = ? AND t.id = ? LIMIT 1`,
      [wsId, task.id]
    );

    await conn.commit();
    return {
      task: hydrateTaskRow(inserted[0], task.dailyActions, actor),
      revision: nextRevision,
      events: { createdMentions, newlyBlocked }
    };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

// ---- Pure SQL Indexed BI Analytics Engine ----

function shiftIsoDayLocal(dayStr, delta) {
  const dt = new Date(`${dayStr}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return dayStr;
  dt.setDate(dt.getDate() + delta);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

export async function getAnalyticsOverview({ users = [], projectId = null, todayKey = "", days = 14 }) {
  const safeDays = Math.max(7, Math.min(Number(days) || 14, 30));
  const today = DAY_KEY_RE.test(todayKey) ? todayKey : new Date().toISOString().slice(0, 10);
  const startDay = shiftIsoDayLocal(today, -(safeDays - 1));
  const soonEnd = shiftIsoDayLocal(today, 3);
  const userIds = users.map((u) => Number(u.id)).filter((id) => Number.isInteger(id) && id > 0);
  const pid = projectId ? Number(projectId) : null;

  const emptyTrend = [];
  for (let i = 0; i < safeDays; i += 1) {
    emptyTrend.push({ day: shiftIsoDayLocal(startDay, i), total: 0, done: 0 });
  }

  if (!userIds.length) {
    return {
      range: { startDay, endDay: today, days: safeDays },
      summary: {
        memberCount: 0,
        activeTasks: 0,
        completedTasks: 0,
        blockedTasks: 0,
        overdueTasks: 0,
        dueSoonTasks: 0,
        periodPlanTotal: 0,
        periodPlanDone: 0,
        periodCompletionRate: null
      },
      statusBreakdown: [],
      priorityBreakdown: [],
      categoryBreakdown: [],
      dailyTrend: emptyTrend,
      departmentBreakdown: [],
      projectBreakdown: []
    };
  }

  const pool = getDbPool();
  const projectClause = pid ? " AND t.project_id = ?" : "";
  const baseParams = pid ? [userIds, pid] : [userIds];

  // 1. Summary KPIs
  const [summaryRows] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN t.is_archived = 0 THEN 1 ELSE 0 END), 0) AS active_tasks,
       COALESCE(SUM(CASE WHEN t.is_archived = 1 OR t.status = '已完成' THEN 1 ELSE 0 END), 0) AS completed_tasks,
       COALESCE(SUM(CASE WHEN t.is_archived = 0 AND t.blocked = 1 AND t.status <> '已完成' THEN 1 ELSE 0 END), 0) AS blocked_tasks,
       COALESCE(SUM(CASE WHEN t.is_archived = 0 AND t.status <> '已完成' AND t.deadline_mode = 'date' AND t.deadline_date IS NOT NULL AND t.deadline_date < ? THEN 1 ELSE 0 END), 0) AS overdue_tasks,
       COALESCE(SUM(CASE WHEN t.is_archived = 0 AND t.status <> '已完成' AND t.deadline_mode = 'date' AND t.deadline_date IS NOT NULL AND t.deadline_date BETWEEN ? AND ? THEN 1 ELSE 0 END), 0) AS due_soon_tasks
     FROM tasks t
    WHERE t.workspace_user_id IN (?)${projectClause}`,
    [today, today, soonEnd, ...baseParams]
  );

  // 2. Status breakdown (active tasks)
  const [statusRows] = await pool.query(
    `SELECT t.status, COUNT(*) AS cnt
       FROM tasks t
      WHERE t.workspace_user_id IN (?) AND t.is_archived = 0${projectClause}
      GROUP BY t.status`,
    baseParams
  );

  // 3. Priority breakdown (active unfinished tasks)
  const [priorityRows] = await pool.query(
    `SELECT t.priority, COUNT(*) AS cnt
       FROM tasks t
      WHERE t.workspace_user_id IN (?) AND t.is_archived = 0 AND t.status <> '已完成'${projectClause}
      GROUP BY t.priority`,
    baseParams
  );

  // 4. Category distribution (top 10)
  const [categoryRows] = await pool.query(
    `SELECT t.category,
            COUNT(*) AS total_cnt,
            SUM(CASE WHEN t.is_archived = 0 AND t.status <> '已完成' THEN 1 ELSE 0 END) AS active_cnt,
            SUM(CASE WHEN t.is_archived = 1 OR t.status = '已完成' THEN 1 ELSE 0 END) AS done_cnt,
            SUM(CASE WHEN t.is_archived = 0 AND t.blocked = 1 AND t.status <> '已完成' THEN 1 ELSE 0 END) AS blocked_cnt
       FROM tasks t
      WHERE t.workspace_user_id IN (?)${projectClause}
      GROUP BY t.category
      ORDER BY total_cnt DESC
      LIMIT 10`,
    baseParams
  );

  // 5. Daily plan trend over last N days
  const [trendRows] = await pool.query(
    `SELECT tda.day_key,
            COUNT(*) AS total_plans,
            SUM(CASE WHEN tda.done = 1 OR tda.status = 'done' THEN 1 ELSE 0 END) AS done_plans
       FROM task_daily_actions tda
       JOIN tasks t ON t.workspace_user_id = tda.workspace_user_id AND t.id = tda.task_id
      WHERE tda.workspace_user_id IN (?)
        AND tda.status <> 'canceled'
        AND tda.day_key BETWEEN ? AND ?${projectClause}
      GROUP BY tda.day_key
      ORDER BY tda.day_key ASC`,
    pid ? [userIds, startDay, today, pid] : [userIds, startDay, today]
  );

  const trendMap = new Map(trendRows.map((r) => [r.day_key, { total: Number(r.total_plans || 0), done: Number(r.done_plans || 0) }]));
  let periodPlanTotal = 0;
  let periodPlanDone = 0;
  const dailyTrend = emptyTrend.map((slot) => {
    const hit = trendMap.get(slot.day);
    const total = hit?.total || 0;
    const done = hit?.done || 0;
    periodPlanTotal += total;
    periodPlanDone += done;
    return { day: slot.day, total, done };
  });

  // 6. Department workload & completion breakdown
  const [deptTaskRows] = await pool.query(
    `SELECT u.department_id AS dept_id,
            d.name AS dept_name,
            COUNT(DISTINCT u.id) AS active_members,
            COALESCE(SUM(CASE WHEN t.id IS NOT NULL AND t.is_archived = 0 AND t.status <> '已完成' THEN 1 ELSE 0 END), 0) AS active_tasks,
            COALESCE(SUM(CASE WHEN t.id IS NOT NULL AND (t.is_archived = 1 OR t.status = '已完成') THEN 1 ELSE 0 END), 0) AS completed_tasks,
            COALESCE(SUM(CASE WHEN t.id IS NOT NULL AND t.is_archived = 0 AND t.blocked = 1 AND t.status <> '已完成' THEN 1 ELSE 0 END), 0) AS blocked_tasks,
            COALESCE(SUM(CASE WHEN t.id IS NOT NULL AND t.is_archived = 0 AND t.status <> '已完成' AND t.deadline_mode = 'date' AND t.deadline_date IS NOT NULL AND t.deadline_date < ? THEN 1 ELSE 0 END), 0) AS overdue_tasks
       FROM users u
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN tasks t ON t.workspace_user_id = u.id${pid ? " AND t.project_id = ?" : ""}
      WHERE u.id IN (?)
      GROUP BY u.department_id, d.name
      ORDER BY active_tasks DESC, active_members DESC`,
    pid ? [today, pid, userIds] : [today, userIds]
  );

  const [deptPlanRows] = await pool.query(
    `SELECT u.department_id AS dept_id,
            COUNT(*) AS plan_total,
            SUM(CASE WHEN tda.done = 1 OR tda.status = 'done' THEN 1 ELSE 0 END) AS plan_done
       FROM task_daily_actions tda
       JOIN tasks t ON t.workspace_user_id = tda.workspace_user_id AND t.id = tda.task_id
       JOIN users u ON u.id = tda.workspace_user_id
      WHERE tda.workspace_user_id IN (?)
        AND tda.status <> 'canceled'
        AND tda.day_key BETWEEN ? AND ?${projectClause}
      GROUP BY u.department_id`,
    pid ? [userIds, startDay, today, pid] : [userIds, startDay, today]
  );
  const deptPlanMap = new Map(deptPlanRows.map((r) => [Number(r.dept_id || 0), { total: Number(r.plan_total || 0), done: Number(r.plan_done || 0) }]));

  const departmentBreakdown = deptTaskRows.map((r) => {
    const deptId = Number(r.dept_id || 0);
    const plans = deptPlanMap.get(deptId) || { total: 0, done: 0 };
    return {
      departmentId: deptId || null,
      departmentName: r.dept_name || "公司管理层 / 未分配",
      memberCount: Number(r.active_members || 0),
      activeTasks: Number(r.active_tasks || 0),
      completedTasks: Number(r.completed_tasks || 0),
      blockedTasks: Number(r.blocked_tasks || 0),
      overdueTasks: Number(r.overdue_tasks || 0),
      planTotal: plans.total,
      planDone: plans.done,
      completionRate: plans.total > 0 ? Math.round((plans.done / plans.total) * 100) : null
    };
  });

  // 7. Project breakdown across visible tasks
  const [projectRows] = await pool.query(
    `SELECT p.id AS project_id, p.name, p.color, p.code,
            COUNT(*) AS total_tasks,
            SUM(CASE WHEN t.is_archived = 0 AND t.status <> '已完成' THEN 1 ELSE 0 END) AS active_tasks,
            SUM(CASE WHEN t.is_archived = 1 OR t.status = '已完成' THEN 1 ELSE 0 END) AS completed_tasks,
            SUM(CASE WHEN t.is_archived = 0 AND t.blocked = 1 AND t.status <> '已完成' THEN 1 ELSE 0 END) AS blocked_tasks,
            SUM(CASE WHEN t.is_archived = 0 AND t.status <> '已完成' AND t.deadline_mode = 'date' AND t.deadline_date IS NOT NULL AND t.deadline_date < ? THEN 1 ELSE 0 END) AS overdue_tasks
       FROM tasks t
       JOIN projects p ON p.id = t.project_id
      WHERE t.workspace_user_id IN (?) AND p.status = 'active'${projectClause}
      GROUP BY p.id, p.name, p.color, p.code
      ORDER BY active_tasks DESC, total_tasks DESC
      LIMIT 12`,
    [today, ...baseParams]
  );

  const s = summaryRows[0] || {};
  return {
    range: { startDay, endDay: today, days: safeDays },
    summary: {
      memberCount: userIds.length,
      activeTasks: Number(s.active_tasks || 0),
      completedTasks: Number(s.completed_tasks || 0),
      blockedTasks: Number(s.blocked_tasks || 0),
      overdueTasks: Number(s.overdue_tasks || 0),
      dueSoonTasks: Number(s.due_soon_tasks || 0),
      periodPlanTotal,
      periodPlanDone,
      periodCompletionRate: periodPlanTotal > 0 ? Math.round((periodPlanDone / periodPlanTotal) * 100) : null
    },
    statusBreakdown: ["进行中", "待启动", "已搁置", "已完成"].map((st) => ({
      status: st,
      count: Number(statusRows.find((r) => r.status === st)?.cnt || 0)
    })),
    priorityBreakdown: ["高", "中", "低"].map((pr) => ({
      priority: pr,
      count: Number(priorityRows.find((r) => r.priority === pr)?.cnt || 0)
    })),
    categoryBreakdown: categoryRows.map((r) => ({
      category: r.category,
      active: Number(r.active_cnt || 0),
      done: Number(r.done_cnt || 0),
      blocked: Number(r.blocked_cnt || 0)
    })),
    dailyTrend,
    departmentBreakdown,
    projectBreakdown: projectRows.map((r) => ({
      projectId: Number(r.project_id),
      name: r.name,
      color: r.color || "#2563EB",
      code: r.code || "",
      totalTasks: Number(r.total_tasks || 0),
      activeTasks: Number(r.active_tasks || 0),
      completedTasks: Number(r.completed_tasks || 0),
      blockedTasks: Number(r.blocked_tasks || 0),
      overdueTasks: Number(r.overdue_tasks || 0)
    }))
  };
}
