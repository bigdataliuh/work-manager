import { getFirstAdminUser, maskUsernameForActor } from "./auth-repository.js";
import {
  beijingDateKeyFromValue,
  beijingTodayKey,
  clampInt,
  diffIsoDays,
  getMonthBoundsFromDay,
  getWeekBoundsFromDay,
  isValidIsoDay,
  shiftIsoDay
} from "./date-utils.js";
import { getDbPool } from "./db.js";
import { createMentionNotifications } from "./notification-repository.js";
import {
  ensureWorkspaceMigratedInTx,
  loadWorkspaceRelationalTasks,
  mergeWorkspaceStatesThreeWay,
  normalizeTaskServer,
  syncWorkspaceTasksDiff
} from "./task-repository.js";

const LEGACY_WORKSPACE_ROW_ID = 1;
const DEFAULT_CATEGORIES = [
  "项目推进",
  "日常事务",
  "商务行政",
  "临时协同"
];

function normalizeCategoryName(category) {
  if (typeof category !== "string") return "";
  return category.trim();
}

function normalizeCategories(rawCategories, taskLists = []) {
  const categories = [];
  const seen = new Set();

  function pushCategory(category) {
    const normalized = normalizeCategoryName(category);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    categories.push(normalized);
  }

  if (Array.isArray(rawCategories) && rawCategories.length) {
    rawCategories.forEach(pushCategory);
  } else {
    DEFAULT_CATEGORIES.forEach(pushCategory);
  }

  taskLists.flat().forEach((task) => pushCategory(task?.category));

  return categories.length ? categories : [...DEFAULT_CATEGORIES];
}

function normalizeStateShape(state) {
  if (!state || typeof state !== "object") {
    return {
      schemaVersion: 4,
      _lastModified: 0,
      categories: [...DEFAULT_CATEGORIES],
      categoryColors: {},
      tasks: [],
      archivedTasks: [],
      inbox: []
    };
  }

  const rawTasks = Array.isArray(state.tasks) ? state.tasks : [];
  const rawArchivedTasks = Array.isArray(state.archivedTasks) ? state.archivedTasks : [];
  const rawInbox = Array.isArray(state.inbox) ? state.inbox : [];
  const rawCategoryColors = state.categoryColors && typeof state.categoryColors === "object" && !Array.isArray(state.categoryColors)
    ? state.categoryColors
    : {};

  return {
    schemaVersion: typeof state.schemaVersion === "number" ? state.schemaVersion : 4,
    _lastModified: typeof state._lastModified === "number" ? state._lastModified : Date.now(),
    categories: normalizeCategories(state.categories, [rawTasks, rawArchivedTasks]),
    categoryColors: rawCategoryColors,
    tasks: rawTasks,
    archivedTasks: rawArchivedTasks,
    inbox: rawInbox
  };
}

export async function ensureSchema() {
  const pool = getDbPool();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_states (
      user_id INT UNSIGNED NOT NULL PRIMARY KEY,
      data_json LONGTEXT NOT NULL,
      revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_user_states_user_id FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_state_history (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id INT UNSIGNED NOT NULL,
      revision BIGINT UNSIGNED NOT NULL,
      data_json LONGTEXT NOT NULL,
      actor_user_id INT UNSIGNED NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_state_history_user_revision (user_id, revision),
      CONSTRAINT fk_state_history_user_id FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_state (
      id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      data_json LONGTEXT NOT NULL,
      revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

export async function migrateLegacyStateToAdmin() {
  const admin = await getFirstAdminUser();
  if (!admin) return;

  const pool = getDbPool();
  const [existingRows] = await pool.query(
    "SELECT user_id FROM user_states WHERE user_id = ? LIMIT 1",
    [admin.id]
  );
  if (existingRows.length) return;

  const [legacyRows] = await pool.query(
    "SELECT data_json, revision FROM app_state WHERE id = ? LIMIT 1",
    [LEGACY_WORKSPACE_ROW_ID]
  );
  if (!legacyRows.length) return;

  const legacy = legacyRows[0];
  let parsedLegacy;
  try {
    parsedLegacy = normalizeStateShape(JSON.parse(legacy.data_json));
  } catch (err) {
    console.warn("[state] skipping malformed legacy app_state row:", err?.message || err);
    return;
  }
  await pool.query(
    "INSERT IGNORE INTO user_states (user_id, data_json, revision) VALUES (?, ?, ?)",
    [admin.id, JSON.stringify(parsedLegacy), Number(legacy.revision || 1)]
  );
}

function parseStoredState(raw, userId) {
  try {
    return normalizeStateShape(JSON.parse(raw));
  } catch (error) {
    console.error(`[state] corrupted data_json for user ${userId}`, error);
    throw Object.assign(new Error("Stored workspace data is corrupted."), { code: "STATE_CORRUPTED" });
  }
}

const MAX_TASKS = 5000;
const MAX_ID_LENGTH = 64;
const MAX_TEXT_LENGTH = 5000;
const STATE_HISTORY_KEEP = 50;

function invalidState(message) {
  return Object.assign(new Error(message), { code: "INVALID_STATE" });
}

// Structural validation only: reject payloads that would break every client,
// without being so strict that existing saved data stops syncing.
export function validateStatePayload(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw invalidState("state must be an object.");
  }
  let totalPlanItems = 0;
  for (const listName of ["tasks", "archivedTasks"]) {
    const list = state[listName];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw invalidState(`${listName} must be an array.`);
    if (list.length > MAX_TASKS) throw invalidState(`${listName} exceeds ${MAX_TASKS} items.`);
    for (const task of list) {
      if (!task || typeof task !== "object" || Array.isArray(task)) throw invalidState(`${listName} contains a non-object item.`);
      if (typeof task.id !== "string" || !task.id.trim() || task.id.length > MAX_ID_LENGTH) throw invalidState(`${listName} contains an invalid id.`);
      if (task.name !== undefined && (typeof task.name !== "string" || task.name.length > MAX_TEXT_LENGTH)) {
        throw invalidState(`${listName} contains an invalid name.`);
      }
      if (task.dailyActions !== undefined) {
        if (typeof task.dailyActions !== "object" || task.dailyActions === null || Array.isArray(task.dailyActions)) {
          throw invalidState(`${listName} contains invalid dailyActions.`);
        }
        const days = Object.keys(task.dailyActions);
        if (days.length > 1000) throw invalidState(`${listName} task has too many dailyAction days.`);
        for (const day of days) {
          const val = task.dailyActions[day];
          const count = Array.isArray(val) ? val.length : (val ? 1 : 0);
          if (count > 100) throw invalidState(`${listName} task exceeds 100 plans on ${day}.`);
          totalPlanItems += count;
        }
      }
    }
  }
  if (totalPlanItems > 25000) {
    throw invalidState("total dailyActions items exceed maximum limit (25000).");
  }
  if (state.categories !== undefined) {
    if (!Array.isArray(state.categories) || state.categories.length > 200 || state.categories.some((item) => typeof item !== "string" || item.length > 100)) {
      throw invalidState("categories must be an array of short strings.");
    }
  }
  if (state.inbox !== undefined) {
    if (!Array.isArray(state.inbox) || state.inbox.length > 1000) {
      throw invalidState("inbox must be an array of at most 1000 items.");
    }
  }
  if (state.categoryColors !== undefined) {
    if (typeof state.categoryColors !== "object" || state.categoryColors === null || Array.isArray(state.categoryColors)) {
      throw invalidState("categoryColors must be an object.");
    }
    if (Object.keys(state.categoryColors).length > 300) {
      throw invalidState("categoryColors exceeds maximum key limit.");
    }
  }
}

export async function getTeamOverview(users, { todayKey, weekStart, weekEnd } = {}) {
  if (!Array.isArray(users) || !users.length) return [];
  const pool = getDbPool();
  const ids = users.map((user) => Number(user.id)).filter((id) => Number.isInteger(id) && id > 0);
  if (!ids.length) return [];

  const safeToday = isValidIsoDay(todayKey) ? String(todayKey) : beijingTodayKey();
  const defaultWeek = getWeekBoundsFromDay(safeToday);
  const safeWeekStart = isValidIsoDay(weekStart) ? String(weekStart) : defaultWeek.weekStart;
  const safeWeekEnd = isValidIsoDay(weekEnd) ? String(weekEnd) : defaultWeek.weekEnd;

  const [metaRows] = await pool.query(
    "SELECT user_id, data_json, revision, updated_at FROM user_states WHERE user_id IN (?)",
    [ids]
  );
  const metaByUser = new Map(metaRows.map((r) => [Number(r.user_id), r]));

  // Single indexed scan of visible members' tasks (no JSON.parse, no dialect-sensitive CASE/GROUP BY)
  const [taskRows] = await pool.query(
    `SELECT workspace_user_id, id, name, category, priority, status, blocked, blocker_reason,
            deadline_mode, deadline_date, is_archived
       FROM tasks
      WHERE workspace_user_id IN (?)
      ORDER BY workspace_user_id ASC, is_archived ASC, sort_order ASC, created_at ASC`,
    [ids]
  );

  const statsByUser = new Map();
  const getStats = (uid) => {
    let s = statsByUser.get(uid);
    if (!s) {
      s = {
        activeTaskCount: 0,
        archivedTaskCount: 0,
        highPriorityCount: 0,
        blockedCount: 0,
        overdueCount: 0,
        dueSoonCount: 0,
        todayPlanTotal: 0,
        todayPlanDone: 0,
        weekPlanTotal: 0,
        weekPlanDone: 0,
        _candidateTasks: [],
        topTasks: []
      };
      statsByUser.set(uid, s);
    }
    return s;
  };

  for (const r of taskRows) {
    const uid = Number(r.workspace_user_id);
    const s = getStats(uid);
    if (r.is_archived) {
      s.archivedTaskCount += 1;
      continue;
    }
    const isDone = r.status === "已完成";
    if (!isDone) {
      // Unified activeTaskCount: non-archived AND unfinished (matches Project Board & Analytics)
      s.activeTaskCount += 1;
      if (r.priority === "高") s.highPriorityCount += 1;
      if (r.blocked) s.blockedCount += 1;
      let isOverdue = false;
      if (r.deadline_mode === "date" && r.deadline_date && safeToday) {
        if (r.deadline_date < safeToday) {
          s.overdueCount += 1;
          isOverdue = true;
        } else if (safeWeekEnd && r.deadline_date <= safeWeekEnd) {
          s.dueSoonCount += 1;
        }
      }
      if (r.name) {
        s._candidateTasks.push({
          id: r.id,
          name: r.name,
          category: r.category || "",
          priority: r.priority || "中",
          status: r.status || "进行中",
          blocked: Boolean(r.blocked),
          blockerReason: r.blocker_reason || "",
          isOverdue
        });
      }
    }
  }

  // Sort topTasks by blocked -> overdue -> priority so P0 blockers always surface first
  const pRank = { 高: 0, 中: 1, 低: 2 };
  for (const s of statsByUser.values()) {
    s._candidateTasks.sort((a, b) => {
      if (b.blocked !== a.blocked) return b.blocked ? 1 : -1;
      if (b.isOverdue !== a.isOverdue) return b.isOverdue ? 1 : -1;
      return (pRank[a.priority] ?? 9) - (pRank[b.priority] ?? 9);
    });
    s.topTasks = s._candidateTasks.slice(0, 3).map(({ isOverdue: _unused, ...rest }) => rest);
  }

  // Indexed date-window scan of daily actions for today & current week
  // Includes archived tasks' daily actions so promptly archiving completed tasks preserves completion rates
  const [planRows] = await pool.query(
    `SELECT tda.workspace_user_id, tda.day_key, tda.status, tda.done
       FROM task_daily_actions tda
       JOIN tasks t ON t.workspace_user_id = tda.workspace_user_id AND t.id = tda.task_id
      WHERE tda.workspace_user_id IN (?)
        AND tda.status <> 'canceled'
        AND (tda.day_key = ? OR tda.day_key BETWEEN ? AND ?)`,
    [ids, safeToday, safeWeekStart, safeWeekEnd]
  );

  for (const r of planRows) {
    const s = getStats(Number(r.workspace_user_id));
    const isDone = Boolean(r.done) || r.status === "done";
    if (r.day_key === safeToday) {
      s.todayPlanTotal += 1;
      if (isDone) s.todayPlanDone += 1;
    }
    if (r.day_key >= safeWeekStart && r.day_key <= safeWeekEnd) {
      s.weekPlanTotal += 1;
      if (isDone) s.weekPlanDone += 1;
    }
  }

  // Include lightweight daily items ("今日小事" / inbox) so team stats match personal/leadership/report counts
  for (const mRow of metaRows) {
    let parsed = null;
    try {
      parsed = JSON.parse(mRow.data_json || "{}");
    } catch {
      parsed = null;
    }
    const inboxList = Array.isArray(parsed?.inbox) ? parsed.inbox : [];
    if (!inboxList.length) continue;
    const s = getStats(Number(mRow.user_id));
    for (const item of inboxList) {
      if (!String(item?.text || "").trim()) continue;
      const isDone = Boolean(item.done);
      const itemDay = isValidIsoDay(item.day) ? item.day : "";
      const effectiveDay = isDone && isValidIsoDay(item.doneDay) ? item.doneDay : itemDay;
      if (!effectiveDay) continue;
      if (effectiveDay === safeToday) {
        s.todayPlanTotal += 1;
        if (isDone) s.todayPlanDone += 1;
      }
      if (effectiveDay >= safeWeekStart && effectiveDay <= safeWeekEnd) {
        s.weekPlanTotal += 1;
        if (isDone) s.weekPlanDone += 1;
      }
    }
  }

  return users.map((user) => {
    const uid = Number(user.id);
    const meta = metaByUser.get(uid);
    const s = statsByUser.get(uid);

    return {
      user,
      revision: Number(meta?.revision || 0),
      updatedAt: meta?.updated_at ? new Date(meta.updated_at).toISOString() : null,
      activeTaskCount: s?.activeTaskCount || 0,
      archivedTaskCount: s?.archivedTaskCount || 0,
      highPriorityCount: s?.highPriorityCount || 0,
      blockedCount: s?.blockedCount || 0,
      overdueCount: s?.overdueCount || 0,
      dueSoonCount: s?.dueSoonCount || 0,
      todayPlanTotal: s?.todayPlanTotal || 0,
      todayPlanDone: s?.todayPlanDone || 0,
      weekPlanTotal: s?.weekPlanTotal || 0,
      weekPlanDone: s?.weekPlanDone || 0,
      topTasks: s?.topTasks || []
    };
  });
}

function formatPlanItemText(item) {
  if (!item) return "";
  if (typeof item === "string") return item.trim();
  const title = typeof item.title === "string" ? item.title.trim() : "";
  const content = typeof item.content === "string" ? item.content.trim().replace(/\s+/g, " ") : "";
  if (title && content) return `${title}（${content}）`;
  return title || content;
}

function isoWeekInfoServer(dayStr) {
  const safe = isValidIsoDay(dayStr) ? dayStr : beijingTodayKey();
  const [y, m, d] = safe.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1, d));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((target - yearStart) / 86400000) + 1) / 7);
  return { year: target.getUTCFullYear(), week };
}

function nextMonthBoundsServer(monthStartStr) {
  const [yy, mm] = String(monthStartStr || "").split("-").map(Number);
  if (!yy || !mm) return { nextStart: "", nextEnd: "" };
  const nextFirst = new Date(Date.UTC(yy, mm, 1));
  const nextLast = new Date(Date.UTC(yy, mm + 1, 0));
  const fmt = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return { nextStart: fmt(nextFirst), nextEnd: fmt(nextLast) };
}

export async function buildTeamReport({
  users = [],
  scopeLabel = "团队",
  projectId = null,
  mode = "weekly",
  dayKey = "",
  weekStart = "",
  weekEnd = "",
  monthStart = "",
  monthEnd = "",
  groupBy = "member", // "member" | "category"
  format = "chat", // "chat" | "markdown" | "compact" | "formal"
  includeUpcoming = true,
  includeRisks = true
}) {
  const todayBeijing = beijingTodayKey();
  const isMonthly = mode === "monthly";
  const isWeekly = mode === "weekly";

  const safeDayKey = isValidIsoDay(dayKey) ? dayKey : todayBeijing;
  const defWeek = getWeekBoundsFromDay(safeDayKey);
  const safeWeekStart = isValidIsoDay(weekStart) ? weekStart : defWeek.weekStart;
  const safeWeekEnd = isValidIsoDay(weekEnd) ? weekEnd : defWeek.weekEnd;
  const defMonth = getMonthBoundsFromDay(safeDayKey);
  const safeMonthStart = isValidIsoDay(monthStart) ? monthStart : defMonth.monthStart;
  const safeMonthEnd = isValidIsoDay(monthEnd) ? monthEnd : defMonth.monthEnd;

  const rangeStart = isMonthly ? safeMonthStart : isWeekly ? safeWeekStart : safeDayKey;
  const rangeEnd = isMonthly ? safeMonthEnd : isWeekly ? safeWeekEnd : safeDayKey;
  let nextStart = shiftIsoDay(safeDayKey, 1);
  let nextEnd = shiftIsoDay(safeDayKey, 1);
  if (isWeekly) {
    nextStart = shiftIsoDay(safeWeekEnd, 1);
    nextEnd = shiftIsoDay(safeWeekEnd, 7);
  } else if (isMonthly) {
    const nb = nextMonthBoundsServer(safeMonthStart);
    nextStart = nb.nextStart;
    nextEnd = nb.nextEnd;
  }
  const projectFilter = projectId ? Number(projectId) : null;

  const ids = users.map((u) => Number(u.id)).filter((id) => Number.isInteger(id) && id > 0);
  const userById = new Map(users.map((u) => [Number(u.id), u]));

  const doneEntries = [];
  const inProgressEntries = [];
  const nextEntries = [];
  const riskEntries = [];
  const blockerEntries = [];
  const activeMembers = new Set();
  const tasksWithDoneActionsInPeriod = new Set();
  const structuredTaskMap = new Map();
  const structuredInboxItems = [];

  const ensureStructuredTask = (row, user) => {
    const composite = `${row.workspace_user_id}:${row.task_id || row.id}`;
    let item = structuredTaskMap.get(composite);
    if (!item) {
      const memberLabel = user.displayName || user.username;
      const rawResp = String(row.responsible || "").trim();
      const ownerName = rawResp && rawResp !== "我" ? rawResp : memberLabel;
      item = {
        id: `task:${composite}`,
        kind: "task",
        workspaceUserId: Number(row.workspace_user_id),
        taskId: String(row.task_id || row.id),
        name: row.task_name || row.name || "未命名任务",
        description: String(row.description || "").trim(),
        category: row.category || "未分类",
        projectId: row.project_id ? Number(row.project_id) : null,
        projectName: String(row.project_name || "").trim(),
        projectColor: String(row.project_color || "").trim(),
        status: row.is_archived ? "已完成" : (row.status || "进行中"),
        priority: row.priority || "中",
        blocked: Boolean(!row.is_archived && row.blocked),
        blockerReason: String(row.blocker_reason || "").trim(),
        deadlineMode: row.deadline_mode || "none",
        deadlineDate: row.deadline_date || "",
        deadlineText: String(row.deadline_text || "").trim(),
        ownerName,
        workspaceUserName: memberLabel,
        departmentName: user.departmentName || "",
        participants: String(row.participants || "").trim(),
        isCollab: false,
        collabOwner: "",
        startDay: "",
        endDay: "",
        periodPlans: [],
        nextPlans: [],
        archivedInPeriod: false
      };
      structuredTaskMap.set(composite, item);
    }
    return item;
  };

  if (ids.length) {
    const pool = getDbPool();
    const projectSql = projectFilter ? " AND t.project_id = ?" : "";

    // 1. Indexed SQL range scan over task_daily_actions for report period & upcoming window
    if (rangeStart && rangeEnd) {
      const actionParams = [ids, rangeStart, rangeEnd];
      let dateCondition = "(tda.day_key BETWEEN ? AND ?)";
      if (includeUpcoming && nextStart && nextEnd) {
        dateCondition = "((tda.day_key BETWEEN ? AND ?) OR (tda.day_key BETWEEN ? AND ?))";
        actionParams.push(nextStart, nextEnd);
      }
      if (projectFilter) actionParams.push(projectFilter);

      const [actionRows] = await pool.query(
        `SELECT tda.workspace_user_id, tda.task_id, tda.day_key, tda.title, tda.content, tda.status, tda.done,
                t.name AS task_name, t.category, t.status AS task_status, t.priority, t.responsible, t.participants,
                t.project_id, t.description, t.blocked, t.blocker_reason, t.deadline_mode, t.deadline_date,
                t.deadline_text, t.is_archived,
                p.name AS project_name, p.color AS project_color
           FROM task_daily_actions tda
           JOIN tasks t ON t.workspace_user_id = tda.workspace_user_id AND t.id = tda.task_id
           LEFT JOIN projects p ON p.id = t.project_id
          WHERE tda.workspace_user_id IN (?)
            AND tda.status <> 'canceled'
            AND ${dateCondition}${projectSql}
          ORDER BY tda.workspace_user_id ASC, tda.day_key ASC, tda.sort_order ASC`,
        actionParams
      );

      for (const row of actionRows) {
        const user = userById.get(Number(row.workspace_user_id));
        if (!user) continue;
        const text = formatPlanItemText({ title: row.title, content: row.content });
        if (!text) continue;
        const memberLabel = user.displayName || user.username;
        const deptSuffix = user.departmentName ? `/${user.departmentName}` : "";
        const taskName = row.task_name || "未命名任务";
        const category = row.category || "未分类";
        const isDone = Boolean(row.done) || row.status === "done";
        const isArchived = Boolean(row.is_archived);
        const day = row.day_key;

        if (day >= rangeStart && day <= rangeEnd) {
          // Do not list unchecked historical daily actions of an already-archived completed task as "in progress"
          if (isArchived && !isDone) continue;
          activeMembers.add(user.id);
          const entry = { member: memberLabel, deptSuffix, task: taskName, category, day, text, waiting: row.status === "waiting" };
          if (isDone) {
            doneEntries.push(entry);
            tasksWithDoneActionsInPeriod.add(`${row.workspace_user_id}:${row.task_id}`);
          } else {
            inProgressEntries.push(entry);
          }
          const stItem = ensureStructuredTask({ ...row, status: row.task_status }, user);
          stItem.periodPlans.push({
            day,
            title: row.title || "",
            content: row.content || "",
            text,
            done: isDone,
            status: row.status || (isDone ? "done" : "pending")
          });
        }

        if (!isArchived && includeUpcoming && nextStart && nextEnd && day >= nextStart && day <= nextEnd && !isDone) {
          nextEntries.push({ member: memberLabel, deptSuffix, task: taskName, category, day, text });
          const stItem = ensureStructuredTask({ ...row, status: row.task_status }, user);
          stItem.nextPlans.push({
            day,
            title: row.title || "",
            content: row.content || "",
            text,
            done: false,
            status: row.status || "pending"
          });
        }
      }
    }

    // 2. Indexed SQL query for archived tasks in period + active blockers/deadline risks
    // Filter archived_at roughly in SQL (rangeStart - 1d .. rangeEnd + 1d) to avoid scanning all historical archives forever
    const archStartBound = shiftIsoDay(rangeStart, -1);
    const archEndBound = `${shiftIsoDay(rangeEnd, 1)}T23:59:59Z`;
    const taskParams = projectFilter
      ? [ids, projectFilter, archStartBound, archEndBound, "已完成"]
      : [ids, archStartBound, archEndBound, "已完成"];
    const [taskRows] = await pool.query(
      `SELECT t.workspace_user_id, t.id, t.name, t.category, t.status, t.priority, t.responsible, t.participants,
              t.project_id, t.description, t.blocked, t.blocker_reason,
              t.deadline_mode, t.deadline_date, t.deadline_text, t.is_archived, t.archived_at,
              p.name AS project_name, p.color AS project_color
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.workspace_user_id IN (?)${projectSql}
          AND (
            (t.is_archived = 1 AND t.archived_at >= ? AND t.archived_at <= ?)
            OR (t.is_archived = 0 AND t.status <> ? AND (t.blocked = 1 OR (t.deadline_mode = 'date' AND t.deadline_date IS NOT NULL)))
          )`,
      taskParams
    );

    for (const row of taskRows) {
      const user = userById.get(Number(row.workspace_user_id));
      if (!user) continue;
      const memberLabel = user.displayName || user.username;
      const deptSuffix = user.departmentName ? `/${user.departmentName}` : "";
      const taskName = row.name || "未命名任务";
      const category = row.category || "未分类";

      if (row.is_archived && row.archived_at && rangeStart && rangeEnd) {
        // Compute archived day explicitly in Asia/Shanghai (fixes 00:00-08:00 CST UTC drift)
        const archDay = beijingDateKeyFromValue(row.archived_at);
        if (archDay && archDay >= rangeStart && archDay <= rangeEnd) {
          activeMembers.add(user.id);
          const composite = `${row.workspace_user_id}:${row.id}`;
          const stItem = ensureStructuredTask(row, user);
          stItem.archivedInPeriod = true;
          if (!tasksWithDoneActionsInPeriod.has(composite)) {
            doneEntries.push({ member: memberLabel, deptSuffix, task: taskName, category, day: archDay, text: "任务已完结归档" });
            stItem.periodPlans.push({
              day: archDay,
              title: "任务已完结归档",
              content: "",
              text: "任务已完结归档",
              done: true,
              status: "done"
            });
          }
        }
      }

      if (!row.is_archived && includeRisks && row.status !== "已完成") {
        if (row.blocked) {
          blockerEntries.push(`[${memberLabel}] ${taskName}${row.blocker_reason ? `（阻塞：${row.blocker_reason}）` : "（已标记阻塞）"}`);
          ensureStructuredTask(row, user);
        }
        // Always evaluate overdue/due-soon relative to Beijing today (NOT rangeEnd, so future tasks in weekly/monthly reports are never mislabeled overdue!)
        if (row.deadline_mode === "date" && row.deadline_date) {
          const delta = diffIsoDays(todayBeijing, row.deadline_date);
          if (delta < 0) riskEntries.push(`[${memberLabel}] ${taskName}（已逾期 ${Math.abs(delta)} 天，截止 ${row.deadline_date}）`);
          else if (delta <= 3) riskEntries.push(`[${memberLabel}] ${taskName}（${delta === 0 ? "今日截止" : `${delta} 天后截止`}，${row.deadline_date}）`);
        }
      }
    }

    // 3. Include personal/department quick todos (`inbox`) in non-project reports so light daily items are never lost
    if (!projectFilter && rangeStart && rangeEnd) {
      const [metaRows] = await pool.query(
        "SELECT user_id, data_json FROM user_states WHERE user_id IN (?)",
        [ids]
      );
      for (const mRow of metaRows) {
        const user = userById.get(Number(mRow.user_id));
        if (!user) continue;
        let parsed = null;
        try {
          parsed = JSON.parse(mRow.data_json || "{}");
        } catch {
          parsed = null;
        }
        const inboxList = Array.isArray(parsed?.inbox) ? parsed.inbox : [];
        if (!inboxList.length) continue;
        const memberLabel = user.displayName || user.username;
        const deptSuffix = user.departmentName ? `/${user.departmentName}` : "";
        for (const item of inboxList) {
          const text = String(item?.text || "").trim();
          if (!text) continue;
          const itemDay = isValidIsoDay(item.day) ? item.day : "";
          const doneDay = isValidIsoDay(item.doneDay) ? item.doneDay : itemDay;
          const periodPlans = [];
          const nextPlans = [];
          if (item.done) {
            if (doneDay && doneDay >= rangeStart && doneDay <= rangeEnd) {
              activeMembers.add(user.id);
              doneEntries.push({ member: memberLabel, deptSuffix, task: "今日小事", category: "今日小事", day: doneDay, text, waiting: false });
              periodPlans.push({ day: doneDay, title: text, content: "", text, done: true, status: "done" });
            }
          } else if (itemDay) {
            if (itemDay >= rangeStart && itemDay <= rangeEnd) {
              activeMembers.add(user.id);
              inProgressEntries.push({ member: memberLabel, deptSuffix, task: "今日小事", category: "今日小事", day: itemDay, text, waiting: false });
              periodPlans.push({ day: itemDay, title: text, content: "", text, done: false, status: "pending" });
            } else if (includeUpcoming && nextStart && nextEnd && itemDay >= nextStart && itemDay <= nextEnd) {
              nextEntries.push({ member: memberLabel, deptSuffix, task: "今日小事", category: "今日小事", day: itemDay, text });
              nextPlans.push({ day: itemDay, title: text, content: "", text, done: false, status: "pending" });
            }
          }
          if (periodPlans.length || nextPlans.length) {
            const refDay = doneDay || itemDay || rangeStart;
            structuredInboxItems.push({
              id: `inbox:${user.id}:${item.id || `${refDay}:${text.slice(0, 24)}`}`,
              kind: "inbox",
              workspaceUserId: user.id,
              taskId: null,
              name: text,
              description: "",
              category: "今日小事",
              projectId: null,
              projectName: "",
              projectColor: "",
              status: item.done ? "已完成" : "进行中",
              priority: "低",
              blocked: false,
              blockerReason: "",
              deadlineMode: "none",
              deadlineDate: "",
              deadlineText: "",
              ownerName: memberLabel,
              workspaceUserName: memberLabel,
              departmentName: user.departmentName || "",
              participants: "",
              isCollab: false,
              collabOwner: "",
              startDay: refDay,
              endDay: refDay,
              periodPlans,
              nextPlans,
              archivedInPeriod: false
            });
          }
        }
      }
    }
  }

  // Finalize startDay / endDay on each structured task item
  const structuredItems = [];
  for (const st of structuredTaskMap.values()) {
    const startCandidates = [
      ...st.periodPlans.map((p) => p.day),
      ...st.nextPlans.map((p) => p.day)
    ].filter(isValidIsoDay).sort();
    const endCandidates = [
      st.deadlineMode === "date" && isValidIsoDay(st.deadlineDate) ? st.deadlineDate : "",
      ...st.periodPlans.map((p) => p.day),
      ...st.nextPlans.map((p) => p.day)
    ].filter(isValidIsoDay).sort();
    st.startDay = startCandidates[0] || rangeStart;
    st.endDay = endCandidates[endCandidates.length - 1] || st.startDay || rangeEnd;
    structuredItems.push(st);
  }
  structuredItems.push(...structuredInboxItems);

  const CN_NUM = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
  const formal = format === "formal";
  const md = format === "markdown";
  const compact = format === "compact";
  let title;
  if (isMonthly) {
    const [yy, mm] = String(rangeStart || "").split("-");
    title = `${scopeLabel}工作月报汇总（${yy}年${mm}月 · ${rangeStart} ~ ${rangeEnd}）`;
  } else if (isWeekly) {
    const wk = isoWeekInfoServer(rangeStart);
    title = `${scopeLabel}工作周报汇总（${wk.year}年第${wk.week}周 · ${rangeStart} ~ ${rangeEnd}）`;
  } else {
    title = `${scopeLabel}工作日报汇总（${rangeStart}）`;
  }
  const lines = [md ? `# ${title}` : title, ""];
  let sectionIdx = 0;

  const groupKeyOf = (entry) => (groupBy === "category" ? entry.category : `${entry.member}${entry.deptSuffix}`);

  const renderSection = (sectionTitle, list, emptyText) => {
    const num = CN_NUM[sectionIdx] || String(sectionIdx + 1);
    sectionIdx += 1;
    if (formal) {
      lines.push(`${num}、${sectionTitle}${list.length ? `（共 ${list.length} 项）` : ""}`);
    } else {
      lines.push(md ? `## ${sectionTitle}` : `【${sectionTitle}】`);
    }
    if (!list.length) {
      lines.push(md ? `- ${emptyText}` : `  ${emptyText}`);
      lines.push("");
      return;
    }
    if (compact) {
      list.forEach((e, idx) => {
        const suffix = e.waiting ? " [待跟进]" : "";
        lines.push(`${idx + 1}. [${e.member}] ${e.task}：${e.text}${suffix}`);
      });
    } else {
      const grouped = new Map();
      for (const entry of list) {
        const key = groupKeyOf(entry);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(entry);
      }
      let gIdx = 0;
      for (const [key, items] of grouped.entries()) {
        gIdx += 1;
        lines.push(formal ? `  ${gIdx}. ${key}` : md ? `### ${key}` : `${gIdx}. ${key}`);
        items.forEach((entry, subIdx) => {
          const who = groupBy === "category" ? `[${entry.member}] ` : "";
          const suffix = entry.waiting ? "（待跟进）" : "";
          if (formal) {
            lines.push(`     (${subIdx + 1}) ${who}${entry.task}：${entry.text}${suffix}`);
          } else {
            lines.push(md ? `- ${who}**${entry.task}**：${entry.text}${suffix}` : `   · ${who}${entry.task}：${entry.text}${suffix}`);
          }
        });
      }
    }
    lines.push("");
  };

  renderSection(isMonthly ? "本月核心完成" : isWeekly ? "本周核心完成" : "今日已完成", doneEntries, "暂无已完成记录");
  renderSection(isMonthly ? "本月推进中与待跟进" : isWeekly ? "推进中与待跟进" : "推进中 / 待跟进", inProgressEntries, "暂无进行中事项");
  if (includeUpcoming) {
    renderSection(isMonthly ? "下月重点计划" : isWeekly ? "下周重点计划" : "明日计划", nextEntries, "暂未排期");
  }
  if (includeRisks && (blockerEntries.length || riskEntries.length)) {
    const num = CN_NUM[sectionIdx] || String(sectionIdx + 1);
    lines.push(formal ? `${num}、阻塞与需协调风险` : md ? "## 阻塞与临期风险" : "【阻塞与临期风险】");
    [...blockerEntries, ...riskEntries].forEach((risk, idx) => {
      lines.push(formal ? `  ${idx + 1}. ${risk}` : md ? `- ${risk}` : `${idx + 1}. ${risk}`);
    });
    lines.push("");
  }

  return {
    title,
    text: lines.join("\n").trim(),
    stats: {
      memberCount: users.length,
      activeMemberCount: activeMembers.size,
      doneCount: doneEntries.length,
      inProgressCount: inProgressEntries.length,
      nextPlanCount: nextEntries.length,
      riskCount: blockerEntries.length + riskEntries.length,
      blockerCount: blockerEntries.length
    },
    structured: {
      rangeStart,
      rangeEnd,
      nextStart,
      nextEnd,
      scopeLabel,
      items: structuredItems
    }
  };
}

// ---- Cloud Version History ("时光机") ----

export async function listStateHistory(userId, limit = 50, actor = null) {
  const pool = getDbPool();
  const safeLimit = clampInt(limit, 50, 1, 50);
  const [rows] = await pool.query(
    `SELECT h.id, h.revision, h.data_json, h.actor_user_id, h.created_at,
            u.username AS actor_username, u.display_name AS actor_display_name
       FROM user_state_history h
       LEFT JOIN users u ON u.id = h.actor_user_id
      WHERE h.user_id = ?
      ORDER BY h.revision DESC
      LIMIT ?`,
    [userId, safeLimit]
  );

  return rows.map((row) => {
    let taskCount = 0;
    let archivedCount = 0;
    let planCount = 0;
    try {
      const parsed = JSON.parse(row.data_json);
      const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
      const archived = Array.isArray(parsed?.archivedTasks) ? parsed.archivedTasks : [];
      taskCount = tasks.length;
      archivedCount = archived.length;
      for (const t of tasks) {
        for (const list of Object.values(t?.dailyActions || {})) {
          if (Array.isArray(list)) {
            planCount += list.filter((it) => it && it.status !== "canceled").length;
          } else if (list && list.status !== "canceled") {
            planCount += 1;
          }
        }
      }
    } catch {
      // ignore malformed historical row
    }
    return {
      id: Number(row.id),
      revision: Number(row.revision),
      taskCount,
      archivedCount,
      planCount,
      actorUser: row.actor_user_id
        ? { id: Number(row.actor_user_id), username: maskUsernameForActor(actor, row.actor_username || ""), displayName: row.actor_display_name || "" }
        : null,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
    };
  });
}

export async function getStateHistorySnapshot(userId, revision, actor = null) {
  const rev = Number(revision);
  if (!Number.isInteger(rev) || rev <= 0) {
    throw Object.assign(new Error("无效的历史版本号"), { code: "INVALID_REVISION" });
  }
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT h.revision, h.data_json, h.created_at,
            u.username AS actor_username, u.display_name AS actor_display_name
       FROM user_state_history h
       LEFT JOIN users u ON u.id = h.actor_user_id
      WHERE h.user_id = ? AND h.revision = ?
      ORDER BY h.id DESC
      LIMIT 1`,
    [userId, rev]
  );
  if (!rows.length) {
    throw Object.assign(new Error("未找到对应的历史版本"), { code: "HISTORY_NOT_FOUND" });
  }
  const row = rows[0];
  let liveTaskIds = [];
  try {
    const live = await getStateRecord(userId, actor);
    const activeIds = Array.isArray(live?.state?.tasks) ? live.state.tasks.map((t) => String(t?.id || "")).filter(Boolean) : [];
    const archivedIds = Array.isArray(live?.state?.archivedTasks) ? live.state.archivedTasks.map((t) => String(t?.id || "")).filter(Boolean) : [];
    liveTaskIds = [...new Set([...activeIds, ...archivedIds])];
  } catch {
    liveTaskIds = [];
  }
  return {
    revision: Number(row.revision),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    actorDisplayName: row.actor_display_name || maskUsernameForActor(actor, row.actor_username || ""),
    state: parseStoredState(row.data_json, userId),
    liveTaskIds
  };
}

/**
 * Pure helper: merge a single deleted task from a historical snapshot into current live state
 * without overwriting any other active/archived tasks or subsequent edits.
 */
export function mergeSingleTaskFromSnapshot(liveState, snapshotState, taskId, { preferredBucket = "" } = {}) {
  const cleanTaskId = String(taskId || "").trim();
  if (!cleanTaskId) {
    throw Object.assign(new Error("缺少要恢复的任务 ID"), { code: "INVALID_TASK" });
  }
  const snapTasks = Array.isArray(snapshotState?.tasks) ? snapshotState.tasks : [];
  const snapArchived = Array.isArray(snapshotState?.archivedTasks) ? snapshotState.archivedTasks : [];
  const liveTasks = Array.isArray(liveState?.tasks) ? liveState.tasks : [];
  const liveArchived = Array.isArray(liveState?.archivedTasks) ? liveState.archivedTasks : [];

  const searchOrder = preferredBucket === "archivedTasks"
    ? [["archivedTasks", snapArchived], ["tasks", snapTasks]]
    : [["tasks", snapTasks], ["archivedTasks", snapArchived]];

  let foundTask = null;
  let foundBucket = "tasks";
  for (const [bucket, list] of searchOrder) {
    const match = list.find((t) => String(t?.id || "") === cleanTaskId);
    if (match) {
      foundTask = match;
      foundBucket = bucket;
      break;
    }
  }
  if (!foundTask) {
    throw Object.assign(new Error("该历史快照中未找到指定任务"), { code: "TASK_NOT_FOUND_IN_HISTORY" });
  }

  const alreadyExists = [...liveTasks, ...liveArchived].some((t) => String(t?.id || "") === cleanTaskId);
  if (alreadyExists) {
    throw Object.assign(new Error("该任务当前已在工作台中，无需重复恢复"), { code: "TASK_ALREADY_EXISTS" });
  }

  const recoveredTask = structuredClone(foundTask);
  const nextCategories = Array.isArray(liveState?.categories) ? [...liveState.categories] : [];
  if (recoveredTask.category && !nextCategories.includes(recoveredTask.category)) {
    nextCategories.push(recoveredTask.category);
  }

  const nextState = {
    ...liveState,
    categories: nextCategories,
    tasks: foundBucket === "tasks" ? [recoveredTask, ...liveTasks] : [...liveTasks],
    archivedTasks: foundBucket === "archivedTasks" ? [recoveredTask, ...liveArchived] : [...liveArchived],
    _lastModified: Date.now()
  };

  return { nextState, recoveredTask, bucket: foundBucket };
}

export async function restoreSingleTaskFromHistory(userId, revision, taskId, { bucket = "", actorUserId = userId, actor = null } = {}) {
  const snapshot = await getStateHistorySnapshot(userId, revision, actor);
  const current = await getStateRecord(userId, actor);
  const { nextState, recoveredTask, bucket: resolvedBucket } = mergeSingleTaskFromSnapshot(
    current.state,
    snapshot.state,
    taskId,
    { preferredBucket: bucket }
  );

  const saved = await saveStateRecord(userId, nextState, current.revision, {
    actorUserId,
    actor,
    forceReplace: true,
    returnHydratedState: true
  });
  return {
    ...saved,
    state: saved.state || nextState,
    recoveredTask,
    bucket: resolvedBucket,
    restoredFromRevision: snapshot.revision
  };
}

export async function restoreStateFromHistory(userId, revision, { actorUserId = userId, actor = null } = {}) {
  const snapshot = await getStateHistorySnapshot(userId, revision, actor);
  // Perform atomic forceReplace inside saveStateRecord's FOR UPDATE transaction and return freshly hydrated relational DB state
  const saved = await saveStateRecord(userId, snapshot.state, null, {
    actorUserId,
    actor,
    forceReplace: true,
    returnHydratedState: true
  });
  return {
    ...saved,
    state: saved.state || snapshot.state,
    restoredFromRevision: snapshot.revision
  };
}

export async function getStateMeta(userId) {
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT revision, updated_at FROM user_states WHERE user_id = ? LIMIT 1", [userId]);
  if (!rows.length) return { revision: 0, updatedAt: null };
  return {
    revision: Number(rows[0].revision || 0),
    updatedAt: rows[0].updated_at ? new Date(rows[0].updated_at).toISOString() : null
  };
}

export async function getStateRecord(userId, actor = null) {
  const pool = getDbPool();
  const conn = await pool.getConnection();
  try {
    // Single MVCC read-only transaction prevents torn reads between user_states.revision and relational tasks
    await conn.query("SET TRANSACTION READ ONLY");
    await conn.beginTransaction();
    const [rows] = await conn.query(
      "SELECT data_json, revision, tasks_migrated, updated_at FROM user_states WHERE user_id = ? LIMIT 1",
      [userId]
    );

    if (!rows.length) {
      await conn.commit();
      return {
        state: normalizeStateShape(null),
        revision: 0,
        updatedAt: null
      };
    }

    const row = rows[0];
    const parsedMeta = parseStoredState(row.data_json, userId);

    if (Number(row.tasks_migrated) === 1) {
      const { tasks, archivedTasks } = await loadWorkspaceRelationalTasks(conn, userId, actor);
      await conn.commit();
      const mergedState = normalizeStateShape({
        ...parsedMeta,
        tasks,
        archivedTasks
      });
      return {
        state: mergedState,
        revision: Number(row.revision || 0),
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
      };
    }

    await conn.commit();
    return {
      state: parsedMeta,
      revision: Number(row.revision || 0),
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

export async function saveStateRecord(
  userId,
  state,
  baseRevision,
  { actorUserId = userId, actor = null, forceReplace = false, returnHydratedState = false } = {}
) {
  const pool = getDbPool();

  // Make sure the row exists before locking it, so concurrent first saves
  // serialize on the row lock instead of deadlocking on a gap lock.
  await pool.query(
    "INSERT IGNORE INTO user_states (user_id, data_json, revision, tasks_migrated) VALUES (?, '{}', 0, 1)",
    [userId]
  );

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    let [rows] = await connection.query(
      "SELECT data_json, revision, tasks_migrated, updated_at FROM user_states WHERE user_id = ? FOR UPDATE",
      [userId]
    );

    let currentRow = rows[0];
    // Safeguard: if an unmigrated row (tasks_migrated = 0) arrives, migrate it inline before diffing so unchanged tasks are never lost
    if (currentRow && Number(currentRow.tasks_migrated) === 0) {
      await ensureWorkspaceMigratedInTx(connection, userId, currentRow);
      [rows] = await connection.query(
        "SELECT data_json, revision, tasks_migrated, updated_at FROM user_states WHERE user_id = ? FOR UPDATE",
        [userId]
      );
      currentRow = rows[0];
    }

    const currentRevision = Number(currentRow?.revision || 0);
    const metaParsed = currentRow ? parseStoredState(currentRow.data_json, userId) : normalizeStateShape(null);
    const relPrev = await loadWorkspaceRelationalTasks(connection, userId, actor);
    const previousState = normalizeStateShape({
      ...metaParsed,
      tasks: relPrev.tasks,
      archivedTasks: relPrev.archivedTasks
    });

    let incomingNormalized = normalizeStateShape(state);
    let wasAutoMerged = false;

    if (!forceReplace && Number(baseRevision || 0) !== currentRevision) {
      // Attempt deterministic task-level & field-level 3-way auto-merge using history ancestor
      let merged = null;
      const baseRevNum = Number(baseRevision || 0);
      if (baseRevNum === 0) {
        // Fresh workspace whose server revision advanced (e.g. via project task assignment) merges against empty ancestor
        const attempt = mergeWorkspaceStatesThreeWay(normalizeStateShape(null), previousState, incomingNormalized);
        if (attempt.ok) merged = attempt.mergedState;
      } else if (baseRevNum > 0) {
        const [histRows] = await connection.query(
          "SELECT data_json FROM user_state_history WHERE user_id = ? AND revision = ? ORDER BY id DESC LIMIT 1",
          [userId, baseRevNum]
        );
        if (histRows.length) {
          try {
            const ancestorState = parseStoredState(histRows[0].data_json, userId);
            const attempt = mergeWorkspaceStatesThreeWay(ancestorState, previousState, incomingNormalized);
            if (attempt.ok) merged = attempt.mergedState;
          } catch {
            merged = null;
          }
        }
      }

      if (merged) {
        incomingNormalized = normalizeStateShape(merged);
        wasAutoMerged = true;
      } else {
        throw Object.assign(new Error("Revision conflict"), {
          code: "REVISION_CONFLICT",
          latest: {
            state: previousState,
            revision: currentRevision,
            updatedAt: currentRow?.updated_at ? new Date(currentRow.updated_at).toISOString() : null
          }
        });
      }
    }

    // The server owns the modification time; client clocks are not trusted.
    const normalizedState = { ...incomingNormalized, _lastModified: Date.now() };
    const nextRevision = currentRevision + 1;

    if (currentRevision > 0) {
      await connection.query(
        "INSERT INTO user_state_history (user_id, revision, data_json, actor_user_id) VALUES (?, ?, ?, ?)",
        [userId, currentRevision, JSON.stringify(previousState), actorUserId]
      );
      if (currentRevision > STATE_HISTORY_KEEP) {
        await connection.query(
          "DELETE FROM user_state_history WHERE user_id = ? AND revision <= ?",
          [userId, currentRevision - STATE_HISTORY_KEEP]
        );
      }
    }

    // Persist relational diff to `tasks` + `task_daily_actions` (passing real DB sort_order & actor for project scoping)
    await syncWorkspaceTasksDiff(connection, userId, previousState, normalizedState, actorUserId, {
      actor,
      dbSortOrderMap: relPrev.sortOrderMap,
      skipActivityLog: Boolean(forceReplace)
    });

    // Keep lightweight workspace metadata (categories, colors, inbox) in `user_states.data_json`
    const metadataOnly = {
      schemaVersion: 4,
      _lastModified: normalizedState._lastModified,
      categories: normalizedState.categories,
      categoryColors: normalizedState.categoryColors,
      inbox: normalizedState.inbox
    };

    await connection.query(
      "UPDATE user_states SET data_json = ?, revision = ?, tasks_migrated = 1 WHERE user_id = ?",
      [JSON.stringify(metadataOnly), nextRevision, userId]
    );

    // Normalize afterState tasks before computing mentions/blockers so leading/trailing whitespace diffs never trigger spam
    const normalizedAfterTasks = (normalizedState.tasks || [])
      .map((t) => normalizeTaskServer(t, { isArchived: false }))
      .filter((t) => t.name);
    const normalizedAfterState = { ...normalizedState, tasks: normalizedAfterTasks };

    const createdMentions = await createMentionNotifications(connection, {
      actorUserId,
      workspaceUserId: userId,
      beforeState: previousState,
      afterState: normalizedAfterState
    });

    // Detect newly flagged blockers for real-time DingTalk alerts
    const prevTaskMap = new Map((previousState.tasks || []).map((t) => [String(t?.id), t]));
    const newlyBlocked = normalizedAfterTasks.filter((t) => {
      if (!t?.blocked || t.status === "已完成") return false;
      const prev = prevTaskMap.get(String(t.id));
      return !prev?.blocked || prev.blockerReason !== t.blockerReason;
    });

    let hydratedState = null;
    if (wasAutoMerged || returnHydratedState) {
      const rel = await loadWorkspaceRelationalTasks(connection, userId, actor);
      hydratedState = normalizeStateShape({ ...metadataOnly, tasks: rel.tasks, archivedTasks: rel.archivedTasks });
    }

    await connection.commit();
    return {
      revision: nextRevision,
      lastModified: normalizedState._lastModified,
      updatedAt: new Date().toISOString(),
      ...(wasAutoMerged ? { merged: true, state: hydratedState } : returnHydratedState ? { state: hydratedState } : {}),
      events: {
        createdMentions,
        newlyBlocked
      }
    };
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}
