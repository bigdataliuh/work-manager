import { getFirstAdminUser } from "./auth-repository.js";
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
      tasks: [],
      archivedTasks: []
    };
  }

  const rawTasks = Array.isArray(state.tasks) ? state.tasks : [];
  const rawArchivedTasks = Array.isArray(state.archivedTasks) ? state.archivedTasks : [];

  return {
    schemaVersion: typeof state.schemaVersion === "number" ? state.schemaVersion : 4,
    _lastModified: typeof state._lastModified === "number" ? state._lastModified : Date.now(),
    categories: normalizeCategories(state.categories, [rawTasks, rawArchivedTasks]),
    tasks: rawTasks,
    archivedTasks: rawArchivedTasks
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
    let overdueCount = 0;
    let dueSoonCount = 0;
    let todayPlanTotal = 0;
    let todayPlanDone = 0;
    let weekPlanTotal = 0;
    let weekPlanDone = 0;

    for (const task of tasks) {
      if (task?.priority === "高" && task?.status !== "已完成") highPriorityCount += 1;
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
        status: task.status || "进行中"
      }));

    return {
      user,
      revision: Number(row?.revision || 0),
      updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
      activeTaskCount: tasks.length,
      archivedTaskCount: archivedTasks.length,
      highPriorityCount,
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
    await createMentionNotifications(connection, {
      actorUserId,
      workspaceUserId: userId,
      beforeState: previousState,
      afterState: normalizedState
    });

    await connection.commit();
    return {
      revision: nextRevision,
      lastModified: normalizedState._lastModified,
      updatedAt: new Date().toISOString()
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
