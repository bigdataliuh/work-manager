import {
  canAccessUserWorkspace,
  getUserById,
  maskUsernameForActor,
  resolveAllowedDepartmentIds
} from "./auth-repository.js";
import { getDbPool } from "./db.js";
import { createCommentNotifications, hasNotificationForTask } from "./notification-repository.js";
import { canViewProject } from "./org-repository.js";
import { getStateRecord } from "./state-repository.js";

function normalizeComment(row, actor = null) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspaceUserId: Number(row.workspace_user_id),
    taskId: row.task_id,
    content: row.content,
    author: {
      id: Number(row.author_user_id),
      username: maskUsernameForActor(actor, row.author_username || ""),
      displayName: row.author_display_name || "",
      departmentName: row.author_department_name || ""
    },
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

export async function ensureCollabSchema() {
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_comments (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      workspace_user_id INT UNSIGNED NOT NULL,
      task_id VARCHAR(64) NOT NULL,
      author_user_id INT UNSIGNED NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_task_comments_target (workspace_user_id, task_id, created_at),
      CONSTRAINT fk_task_comments_workspace FOREIGN KEY (workspace_user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_task_comments_author FOREIGN KEY (author_user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

function findTaskInState(state, taskId) {
  const active = (state?.tasks || []).find((t) => String(t?.id) === String(taskId));
  if (active) return { task: active, archived: false };
  const archived = (state?.archivedTasks || []).find((t) => String(t?.id) === String(taskId));
  if (archived) return { task: archived, archived: true };
  return { task: null, archived: false };
}

export async function verifyCollabTaskAccess(actor, workspaceUserId, taskId) {
  const wsId = Number(workspaceUserId);
  const safeTaskId = String(taskId || "").trim();
  if (!Number.isInteger(wsId) || wsId <= 0 || !safeTaskId) {
    throw Object.assign(new Error("无效的任务定位参数"), { code: "INVALID_TARGET" });
  }

  const targetUser = await getUserById(wsId);
  if (!targetUser) {
    throw Object.assign(new Error("目标工作台不存在"), { code: "NOT_FOUND" });
  }

  const allowedDeptIds = await resolveAllowedDepartmentIds(actor);
  const canEditWorkspace = canAccessUserWorkspace(actor, targetUser, { allowedDeptIds });
  const record = await getStateRecord(wsId);
  const { task, archived } = findTaskInState(record.state, safeTaskId);

  if (!task) {
    throw Object.assign(new Error("该任务已被删除或不存在"), { code: "NOT_FOUND" });
  }

  if (!canEditWorkspace) {
    const viaProject = task.projectId ? await canViewProject(actor, task.projectId) : false;
    const viaMention = viaProject ? true : await hasNotificationForTask(actor.id, wsId, safeTaskId);
    if (!viaProject && !viaMention) {
      throw Object.assign(new Error("你没有权限查看该任务"), { code: "FORBIDDEN" });
    }
  }

  return {
    task,
    archived,
    canEditWorkspace,
    workspaceUser: {
      id: targetUser.id,
      username: maskUsernameForActor(actor, targetUser.username),
      displayName: targetUser.displayName,
      departmentId: targetUser.departmentId,
      departmentName: targetUser.departmentName
    }
  };
}

export async function listTaskComments(workspaceUserId, taskId, actor = null) {
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT c.*,
            u.username AS author_username,
            u.display_name AS author_display_name,
            d.name AS author_department_name
       FROM task_comments c
       JOIN users u ON u.id = c.author_user_id
       LEFT JOIN departments d ON d.id = u.department_id
      WHERE c.workspace_user_id = ?
        AND c.task_id = ?
      ORDER BY c.created_at ASC, c.id ASC
      LIMIT 200`,
    [workspaceUserId, String(taskId)]
  );
  return rows.map((row) => normalizeComment(row, actor));
}

export async function getCollabTaskDetail(actor, { workspaceUserId, taskId, day = null }) {
  const access = await verifyCollabTaskAccess(actor, workspaceUserId, taskId);
  const comments = await listTaskComments(access.workspaceUser.id, taskId, actor);
  return {
    ...access,
    day: day || null,
    comments
  };
}

export async function addTaskComment(actor, { workspaceUserId, taskId, content }) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent || cleanContent.length > 4000) {
    throw Object.assign(new Error("评论内容不能为空且不超过 4000 字"), { code: "INVALID_COMMENT" });
  }

  const access = await verifyCollabTaskAccess(actor, workspaceUserId, taskId);
  const pool = getDbPool();
  const connection = await pool.getConnection();
  let commentId;
  let createdMentions = [];

  try {
    await connection.beginTransaction();
    const [result] = await connection.query(
      "INSERT INTO task_comments (workspace_user_id, task_id, author_user_id, content) VALUES (?, ?, ?, ?)",
      [access.workspaceUser.id, String(taskId), actor.id, cleanContent]
    );
    commentId = Number(result.insertId);
    createdMentions = await createCommentNotifications(connection, {
      commentId,
      actorUserId: actor.id,
      workspaceUserId: access.workspaceUser.id,
      taskId: String(taskId),
      taskName: access.task.name || "未命名任务",
      content: cleanContent
    });
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  const [rows] = await pool.query(
    `SELECT c.*,
            u.username AS author_username,
            u.display_name AS author_display_name,
            d.name AS author_department_name
       FROM task_comments c
       JOIN users u ON u.id = c.author_user_id
       LEFT JOIN departments d ON d.id = u.department_id
      WHERE c.id = ?
      LIMIT 1`,
    [commentId]
  );

  return {
    comment: normalizeComment(rows[0], actor),
    task: access.task,
    workspaceUser: access.workspaceUser,
    createdMentions
  };
}

// Aggregates ONLY tasks tagged with projectId across all members of that project.
// Strictly isolates non-project tasks so cross-department teammates never see private/other-project work.
export async function getProjectBoard(project, { todayKey = "", weekStart = "", weekEnd = "", actor = null } = {}) {
  const memberIds = [...new Set([
    ...(project.members || []).map((m) => Number(m.userId)),
    Number(project.ownerUserId)
  ].filter((id) => Number.isInteger(id) && id > 0))];

  if (!memberIds.length) {
    return {
      project,
      stats: { totalTasks: 0, activeTasks: 0, completedTasks: 0, blockedTasks: 0, overdueTasks: 0, weekPlanTotal: 0, weekPlanDone: 0 },
      tasks: [],
      archivedTasks: []
    };
  }

  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT s.user_id, s.data_json, s.updated_at,
            u.username, u.display_name, u.department_id,
            d.name AS department_name
       FROM user_states s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN departments d ON d.id = u.department_id
      WHERE s.user_id IN (?)`,
    [memberIds]
  );

  const projectIdNum = Number(project.id);
  const activeList = [];
  const archivedList = [];
  let blockedTasks = 0;
  let overdueTasks = 0;
  let weekPlanTotal = 0;
  let weekPlanDone = 0;
  let completedTasks = 0;

  for (const row of rows) {
    let state = null;
    try {
      state = JSON.parse(row.data_json);
    } catch {
      continue;
    }
    const owner = {
      id: Number(row.user_id),
      username: maskUsernameForActor(actor, row.username),
      displayName: row.display_name,
      departmentId: row.department_id ? Number(row.department_id) : null,
      departmentName: row.department_name || ""
    };

    for (const task of Array.isArray(state?.tasks) ? state.tasks : []) {
      if (Number(task?.projectId) !== projectIdNum) continue;
      const isDone = task.status === "已完成";
      if (isDone) completedTasks += 1;
      if (task.blocked && !isDone) blockedTasks += 1;
      const isOverdue = !isDone && task.deadlineMode === "date" && task.deadlineDate && todayKey && task.deadlineDate < todayKey;
      if (isOverdue) overdueTasks += 1;

      let taskWeekTotal = 0;
      let taskWeekDone = 0;
      let todayItems = [];
      for (const [day, rawItems] of Object.entries(task.dailyActions || {})) {
        const items = Array.isArray(rawItems) ? rawItems : [rawItems];
        for (const item of items) {
          if (!item) continue;
          const status = typeof item === "object" ? (item.status || (item.done ? "done" : "pending")) : "pending";
          if (status === "canceled") continue;
          const itemDone = status === "done" || Boolean(item.done);
          if (weekStart && weekEnd && day >= weekStart && day <= weekEnd) {
            weekPlanTotal += 1;
            taskWeekTotal += 1;
            if (itemDone) {
              weekPlanDone += 1;
              taskWeekDone += 1;
            }
          }
          if (todayKey && day === todayKey) {
            todayItems.push({
              title: typeof item === "string" ? item : (item.title || item.content || ""),
              done: itemDone,
              status
            });
          }
        }
      }

      const checklist = Array.isArray(task.checklist) ? task.checklist : [];
      activeList.push({
        ...task,
        workspaceUser: owner,
        isOverdue: Boolean(isOverdue),
        weekPlanTotal: taskWeekTotal,
        weekPlanDone: taskWeekDone,
        todayItems,
        checklistTotal: checklist.length,
        checklistDone: checklist.filter((c) => c?.done).length
      });
    }

    for (const task of Array.isArray(state?.archivedTasks) ? state.archivedTasks : []) {
      if (Number(task?.projectId) !== projectIdNum) continue;
      completedTasks += 1;
      archivedList.push({
        ...task,
        workspaceUser: owner
      });
    }
  }

  // Sort: blocked first, then overdue, then high priority, then deadline
  const pRank = { 高: 0, 中: 1, 低: 2 };
  activeList.sort((a, b) => {
    if (Boolean(b.blocked) !== Boolean(a.blocked)) return b.blocked ? 1 : -1;
    if (Boolean(b.isOverdue) !== Boolean(a.isOverdue)) return b.isOverdue ? 1 : -1;
    const pd = (pRank[a.priority] ?? 9) - (pRank[b.priority] ?? 9);
    if (pd !== 0) return pd;
    return String(a.name || "").localeCompare(String(b.name || ""), "zh-CN");
  });

  return {
    project,
    stats: {
      totalTasks: activeList.length + archivedList.length,
      activeTasks: activeList.filter((t) => t.status !== "已完成").length,
      completedTasks,
      blockedTasks,
      overdueTasks,
      weekPlanTotal,
      weekPlanDone
    },
    tasks: activeList,
    archivedTasks: archivedList
  };
}
