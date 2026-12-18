import { getFirstAdminUser, maskUsernameForActor } from "./auth-repository.js";
import { getDbPool } from "./db.js";
import { createMentionNotifications } from "./notification-repository.js";

const LEGACY_WORKSPACE_ROW_ID = 1;
const DEFAULT_CATEGORIES = [
  "\u65e5\u5e38\u4efb\u52a1",
  "\u7d27\u6025\u4efb\u52a1",
  "\u4e34\u65f6\u4e8b\u9879",
  "\u884c\u653f\u5546\u52a1\u6d41\u7a0b"
];

function normalizeCategoryName(category) {
  if (typeof category !== "string") return "";
  const trimmed = category.trim();
  return trimmed === "\u6d3b\u52a8" ? "\u673a\u5668\u4eba" : trimmed;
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
  await pool.query(
    "INSERT INTO user_states (user_id, data_json, revision) VALUES (?, ?, ?)",
    [admin.id, JSON.stringify(normalizeStateShape(JSON.parse(legacy.data_json))), Number(legacy.revision || 1)]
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
  for (const listName of ["tasks", "archivedTasks"]) {
    const list = state[listName];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw invalidState(`${listName} must be an array.`);
    if (list.length > MAX_TASKS) throw invalidState(`${listName} exceeds ${MAX_TASKS} items.`);
    for (const task of list) {
      if (!task || typeof task !== "object" || Array.isArray(task)) throw invalidState(`${listName} contains a non-object item.`);
      if (typeof task.id !== "string" || !task.id || task.id.length > MAX_ID_LENGTH) throw invalidState(`${listName} contains an invalid id.`);
      if (task.name !== undefined && (typeof task.name !== "string" || task.name.length > MAX_TEXT_LENGTH)) {
        throw invalidState(`${listName} contains an invalid name.`);
      }
      if (task.dailyActions !== undefined && (typeof task.dailyActions !== "object" || task.dailyActions === null || Array.isArray(task.dailyActions))) {
        throw invalidState(`${listName} contains invalid dailyActions.`);
      }
    }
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
  if (state.categoryColors !== undefined && (typeof state.categoryColors !== "object" || state.categoryColors === null || Array.isArray(state.categoryColors))) {
    throw invalidState("categoryColors must be an object.");
  }
}

export async function getTeamOverview(users, { todayKey, weekStart, weekEnd }) {
  if (!Array.isArray(users) || !users.length) return [];
  const pool = getDbPool();
  const ids = users.map((user) => Number(user.id)).filter((id) => Number.isInteger(id) && id > 0);
  if (!ids.length) return [];

  const [rows] = await pool.query(
    "SELECT user_id, data_json, revision, updated_at FROM user_states WHERE user_id IN (?)",
    [ids]
  );
  const byUserId = new Map(rows.map((row) => [Number(row.user_id), row]));

  return users.map((user) => {
    const row = byUserId.get(Number(user.id));
    let state = normalizeStateShape(null);
    if (row?.data_json) {
      try {
        state = normalizeStateShape(JSON.parse(row.data_json));
      } catch {
        state = normalizeStateShape(null);
      }
    }

    const tasks = state.tasks || [];
    const archivedTasks = state.archivedTasks || [];
    let highPriorityCount = 0;
    let blockedCount = 0;
    let overdueCount = 0;
    let dueSoonCount = 0;
    let todayPlanTotal = 0;
    let todayPlanDone = 0;
    let weekPlanTotal = 0;
    let weekPlanDone = 0;

    for (const task of tasks) {
      if (task?.priority === "高" && task?.status !== "已完成") highPriorityCount += 1;
      if (task?.blocked && task?.status !== "已完成") blockedCount += 1;
      if (task?.deadlineMode === "date" && task?.deadlineDate && task?.status !== "已完成") {
        if (todayKey && task.deadlineDate < todayKey) overdueCount += 1;
        else if (todayKey && weekEnd && task.deadlineDate <= weekEnd) dueSoonCount += 1;
      }
      const daily = task?.dailyActions || {};
      for (const [day, rawItems] of Object.entries(daily)) {
        const items = Array.isArray(rawItems) ? rawItems : [rawItems];
        for (const item of items) {
          if (!item) continue;
          const status = typeof item === "object" ? (item.status || (item.done ? "done" : "pending")) : "pending";
          if (status === "canceled") continue;
          const isDone = status === "done" || (typeof item === "object" && Boolean(item.done));
          if (todayKey && day === todayKey) {
            todayPlanTotal += 1;
            if (isDone) todayPlanDone += 1;
          }
          if (weekStart && weekEnd && day >= weekStart && day <= weekEnd) {
            weekPlanTotal += 1;
            if (isDone) weekPlanDone += 1;
          }
        }
      }
    }

    const topTasks = tasks
      .filter((task) => task?.name && task?.status !== "已完成")
      .slice(0, 3)
      .map((task) => ({
        id: task.id,
        name: task.name,
        category: task.category || "",
        priority: task.priority || "中",
        status: task.status || "进行中",
        blocked: Boolean(task.blocked),
        blockerReason: task.blockerReason || ""
      }));

    return {
      user,
      revision: Number(row?.revision || 0),
      updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
      activeTaskCount: tasks.length,
      archivedTaskCount: archivedTasks.length,
      highPriorityCount,
      blockedCount,
      overdueCount,
      dueSoonCount,
      todayPlanTotal,
      todayPlanDone,
      weekPlanTotal,
      weekPlanDone,
      topTasks
    };
  });
}

function shiftIsoDay(day, delta) {
  const dt = new Date(`${day}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return day;
  dt.setDate(dt.getDate() + delta);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function diffIsoDays(fromDay, toDay) {
  const a = new Date(`${fromDay}T00:00:00`).getTime();
  const b = new Date(`${toDay}T00:00:00`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86400000);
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
  const dt = new Date(`${dayStr}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return { year: new Date().getFullYear(), week: 1 };
  const target = new Date(Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((target - yearStart) / 86400000) + 1) / 7);
  return { year: target.getUTCFullYear(), week };
}

function nextMonthBoundsServer(monthStartStr) {
  const [yy, mm] = String(monthStartStr || "").split("-").map(Number);
  if (!yy || !mm) return { nextStart: "", nextEnd: "" };
  const nextFirst = new Date(yy, mm, 1);
  const nextLast = new Date(yy, mm + 1, 0);
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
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
  format = "chat", // "chat" | "markdown" | "compact"
  includeUpcoming = true,
  includeRisks = true
}) {
  const isMonthly = mode === "monthly";
  const isWeekly = mode === "weekly";
  const rangeStart = isMonthly ? monthStart : isWeekly ? weekStart : dayKey;
  const rangeEnd = isMonthly ? monthEnd : isWeekly ? weekEnd : dayKey;
  let nextStart = shiftIsoDay(dayKey, 1);
  let nextEnd = shiftIsoDay(dayKey, 1);
  if (isWeekly) {
    nextStart = shiftIsoDay(weekEnd, 1);
    nextEnd = shiftIsoDay(weekEnd, 7);
  } else if (isMonthly) {
    const nb = nextMonthBoundsServer(monthStart);
    nextStart = nb.nextStart;
    nextEnd = nb.nextEnd;
  }
  const projectFilter = projectId ? Number(projectId) : null;

  const ids = users.map((u) => Number(u.id)).filter((id) => Number.isInteger(id) && id > 0);
  const byUserId = new Map();
  if (ids.length) {
    const pool = getDbPool();
    const [rows] = await pool.query(
      "SELECT user_id, data_json FROM user_states WHERE user_id IN (?)",
      [ids]
    );
    for (const row of rows) byUserId.set(Number(row.user_id), row.data_json);
  }

  const doneEntries = [];
  const inProgressEntries = [];
  const nextEntries = [];
  const riskEntries = [];
  const blockerEntries = [];
  const activeMembers = new Set();

  for (const user of users) {
    const raw = byUserId.get(Number(user.id));
    if (!raw) continue;
    let state;
    try {
      state = normalizeStateShape(JSON.parse(raw));
    } catch {
      continue;
    }
    const memberLabel = user.displayName || user.username;
    const deptSuffix = user.departmentName ? `/${user.departmentName}` : "";
    const tasks = (state.tasks || []).filter((t) => !projectFilter || Number(t?.projectId) === projectFilter);
    const archivedTasks = (state.archivedTasks || []).filter((t) => !projectFilter || Number(t?.projectId) === projectFilter);

    for (const task of [...tasks, ...archivedTasks]) {
      const isArchived = !tasks.includes(task);
      const taskName = task.name || "未命名任务";
      const category = task.category || "未分类";

      for (const [day, rawItems] of Object.entries(task.dailyActions || {})) {
        const list = Array.isArray(rawItems) ? rawItems : [rawItems];
        for (const item of list) {
          if (!item) continue;
          const status = typeof item === "object" ? (item.status || (item.done ? "done" : "pending")) : "pending";
          if (status === "canceled") continue;
          const text = formatPlanItemText(item);
          if (!text) continue;
          const isDone = status === "done" || (typeof item === "object" && Boolean(item.done));

          if (rangeStart && rangeEnd && day >= rangeStart && day <= rangeEnd) {
            activeMembers.add(user.id);
            const entry = { member: memberLabel, deptSuffix, task: taskName, category, day, text, waiting: status === "waiting" };
            if (isDone) doneEntries.push(entry);
            else inProgressEntries.push(entry);
          }

          if (!isArchived && includeUpcoming && nextStart && nextEnd && day >= nextStart && day <= nextEnd && !isDone) {
            nextEntries.push({ member: memberLabel, deptSuffix, task: taskName, category, day, text });
          }
        }
      }

      if (isArchived && task.archivedAt && rangeStart && rangeEnd) {
        const d = new Date(task.archivedAt);
        if (!Number.isNaN(d.getTime())) {
          const archDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
          if (archDay >= rangeStart && archDay <= rangeEnd) {
            activeMembers.add(user.id);
            doneEntries.push({ member: memberLabel, deptSuffix, task: taskName, category, day: archDay, text: "任务已完结归档" });
          }
        }
      }

      if (!isArchived && includeRisks && task.status !== "已完成") {
        if (task.blocked) {
          blockerEntries.push(`[${memberLabel}] ${taskName}${task.blockerReason ? `（阻塞：${task.blockerReason}）` : "（已标记阻塞）"}`);
        }
        if (task.deadlineMode === "date" && task.deadlineDate && rangeEnd) {
          const delta = diffIsoDays(rangeEnd, task.deadlineDate);
          if (delta < 0) riskEntries.push(`[${memberLabel}] ${taskName}（已逾期 ${Math.abs(delta)} 天，截止 ${task.deadlineDate}）`);
          else if (delta <= 3) riskEntries.push(`[${memberLabel}] ${taskName}（${delta === 0 ? "今日截止" : `${delta} 天后截止`}，${task.deadlineDate}）`);
        }
      }
    }
  }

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
    }
  };
}

// ---- Cloud Version History ("时光机") ----

export async function listStateHistory(userId, limit = 50, actor = null) {
  const pool = getDbPool();
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 50));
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
          planCount += Array.isArray(list) ? list.length : (list ? 1 : 0);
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
  return {
    revision: Number(row.revision),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    actorDisplayName: row.actor_display_name || maskUsernameForActor(actor, row.actor_username || ""),
    state: parseStoredState(row.data_json, userId)
  };
}

export async function restoreStateFromHistory(userId, revision, { actorUserId = userId } = {}) {
  const snapshot = await getStateHistorySnapshot(userId, revision);
  const current = await getStateMeta(userId);
  const saved = await saveStateRecord(userId, snapshot.state, current.revision, { actorUserId });
  return {
    ...saved,
    state: snapshot.state,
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

export async function getStateRecord(userId) {
  const pool = getDbPool();
  const [rows] = await pool.query(
    "SELECT data_json, revision, updated_at FROM user_states WHERE user_id = ? LIMIT 1",
    [userId]
  );

  if (!rows.length) {
    return {
      state: normalizeStateShape(null),
      revision: 0,
      updatedAt: null
    };
  }

  const row = rows[0];
  return {
    state: parseStoredState(row.data_json, userId),
    revision: Number(row.revision || 0),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

export async function saveStateRecord(userId, state, baseRevision, { actorUserId = userId } = {}) {
  const pool = getDbPool();

  // Make sure the row exists before locking it, so concurrent first saves
  // serialize on the row lock instead of deadlocking on a gap lock.
  await pool.query(
    "INSERT IGNORE INTO user_states (user_id, data_json, revision) VALUES (?, '{}', 0)",
    [userId]
  );

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      "SELECT data_json, revision, updated_at FROM user_states WHERE user_id = ? FOR UPDATE",
      [userId]
    );

    const currentRow = rows[0];
    const currentRevision = Number(currentRow?.revision || 0);
    const previousState = currentRow ? parseStoredState(currentRow.data_json, userId) : normalizeStateShape(null);

    if (Number(baseRevision || 0) !== currentRevision) {
      throw Object.assign(new Error("Revision conflict"), {
        code: "REVISION_CONFLICT",
        latest: {
          state: previousState,
          revision: currentRevision,
          updatedAt: currentRow?.updated_at ? new Date(currentRow.updated_at).toISOString() : null
        }
      });
    }

    // The server owns the modification time; client clocks are not trusted.
    const normalizedState = { ...normalizeStateShape(state), _lastModified: Date.now() };
    const nextRevision = currentRevision + 1;

    if (currentRevision > 0) {
      await connection.query(
        "INSERT INTO user_state_history (user_id, revision, data_json, actor_user_id) VALUES (?, ?, ?, ?)",
        [userId, currentRevision, currentRow.data_json, actorUserId]
      );
      if (currentRevision > STATE_HISTORY_KEEP) {
        await connection.query(
          "DELETE FROM user_state_history WHERE user_id = ? AND revision <= ?",
          [userId, currentRevision - STATE_HISTORY_KEEP]
        );
      }
    }

    await connection.query(
      "UPDATE user_states SET data_json = ?, revision = ? WHERE user_id = ?",
      [JSON.stringify(normalizedState), nextRevision, userId]
    );
    const createdMentions = await createMentionNotifications(connection, {
      actorUserId,
      workspaceUserId: userId,
      beforeState: previousState,
      afterState: normalizedState
    });

    // Detect newly flagged blockers for real-time DingTalk alerts
    const prevTaskMap = new Map((previousState.tasks || []).map((t) => [String(t?.id), t]));
    const newlyBlocked = (normalizedState.tasks || []).filter((t) => {
      if (!t?.blocked || t.status === "已完成") return false;
      const prev = prevTaskMap.get(String(t.id));
      return !prev?.blocked || prev.blockerReason !== t.blockerReason;
    });

    await connection.commit();
    return {
      revision: nextRevision,
      lastModified: normalizedState._lastModified,
      updatedAt: new Date().toISOString(),
      events: {
        createdMentions,
        newlyBlocked
      }
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
