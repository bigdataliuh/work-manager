import {
  canAccessUserWorkspace,
  getUserById,
  maskUsernameForActor,
  resolveAllowedDepartmentIds
} from "./auth-repository.js";
import { beijingTodayKey, getWeekBoundsFromDay, isValidIsoDay } from "./date-utils.js";
import { getDbPool } from "./db.js";
import { createCommentNotifications, hasNotificationForTask, listExistingTaskCollaboratorIds } from "./notification-repository.js";
import { canViewProject, getProjectById } from "./org-repository.js";
import { getSingleRelationalTask, hydrateActionRow, hydrateTaskRow } from "./task-repository.js";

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

export async function verifyCollabTaskAccess(actor, workspaceUserId, taskId) {
  const wsId = Number(workspaceUserId);
  const safeTaskId = String(taskId || "").trim();
  if (!Number.isInteger(wsId) || wsId <= 0 || !safeTaskId) {
    throw Object.assign(new Error("无效的任务定位参数"), { code: "INVALID_TARGET" });
  }

  const targetUser = await getUserById(wsId);
  if (!targetUser) {
    throw Object.assign(new Error("你没有权限查看该任务"), { code: "FORBIDDEN" });
  }

  const allowedDeptIds = await resolveAllowedDepartmentIds(actor);
  const canEditWorkspace = canAccessUserWorkspace(actor, targetUser, { allowedDeptIds });
  const { task, archived } = await getSingleRelationalTask(wsId, safeTaskId, actor);

  if (!task) {
    if (!canEditWorkspace) {
      const viaMention = await hasNotificationForTask(actor.id, wsId, safeTaskId);
      if (!viaMention) {
        throw Object.assign(new Error("你没有权限查看该任务"), { code: "FORBIDDEN" });
      }
    }
    throw Object.assign(new Error("该任务已被删除或不存在"), { code: "NOT_FOUND" });
  }

  const viaProject = task.projectId ? await canViewProject(actor, task.projectId) : false;
  let projectActive = true;
  if (viaProject && task.projectId) {
    const project = await getProjectById(task.projectId);
    projectActive = project?.status === "active";
  }

  if (!canEditWorkspace && !viaProject) {
    const viaMention = await hasNotificationForTask(actor.id, wsId, safeTaskId);
    if (!viaMention) {
      throw Object.assign(new Error("你没有权限查看该任务"), { code: "FORBIDDEN" });
    }
  }

  // Active project members and workspace owners/managers can co-edit non-archived tasks in active projects
  const canCoEdit = Boolean(
    targetUser.isActive &&
    !archived &&
    (canEditWorkspace || (viaProject && projectActive))
  );

  return {
    task,
    archived,
    canEditWorkspace,
    canCoEdit,
    viaProject,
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
  const canonicalTaskId = access.task.id;
  const comments = await listTaskComments(access.workspaceUser.id, canonicalTaskId, actor);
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
  const canonicalTaskId = access.task.id;
  const pool = getDbPool();
  const connection = await pool.getConnection();
  let commentId;
  let createdMentions = [];

  try {
    await connection.beginTransaction();
    // Re-verify task existence inside transaction to prevent orphan comments on concurrent delete
    const [existsRows] = await connection.query(
      "SELECT 1 FROM tasks WHERE workspace_user_id = ? AND id = ? LIMIT 1 FOR SHARE",
      [access.workspaceUser.id, canonicalTaskId]
    );
    if (!existsRows.length) {
      throw Object.assign(new Error("该任务已被删除或不存在"), { code: "NOT_FOUND" });
    }

    // If commenter is a viaMention-only guest (not workspace manager or project member),
    // restrict comment @mentions to existing task collaborators so outsiders cannot gain unauthorized access.
    const allowedRecipientIds = access.canEditWorkspace || access.viaProject
      ? null
      : await listExistingTaskCollaboratorIds(connection, access.workspaceUser.id, canonicalTaskId);

    const [result] = await connection.query(
      "INSERT INTO task_comments (workspace_user_id, task_id, author_user_id, content) VALUES (?, ?, ?, ?)",
      [access.workspaceUser.id, canonicalTaskId, actor.id, cleanContent]
    );
    commentId = Number(result.insertId);
    createdMentions = await createCommentNotifications(connection, {
      commentId,
      actorUserId: actor.id,
      workspaceUserId: access.workspaceUser.id,
      taskId: canonicalTaskId,
      taskName: access.task.name || "未命名任务",
      content: cleanContent,
      allowedRecipientIds
    });
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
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

// Aggregates ONLY tasks tagged with projectId across all members of that project
// using direct indexed SQL queries on `tasks` and `task_daily_actions`.
export async function getProjectBoard(project, { todayKey = "", weekStart = "", weekEnd = "", actor = null } = {}) {
  const safeToday = isValidIsoDay(todayKey) ? todayKey : beijingTodayKey();
  const defaultWeek = getWeekBoundsFromDay(safeToday);
  const safeWeekStart = isValidIsoDay(weekStart) ? weekStart : defaultWeek.weekStart;
  const safeWeekEnd = isValidIsoDay(weekEnd) ? weekEnd : defaultWeek.weekEnd;

  // Use project_members consistently across Board, Report, and Analytics
  const memberIds = [...new Set(
    (project.members || [])
      .map((m) => Number(m.userId))
      .filter((id) => Number.isInteger(id) && id > 0)
  )];

  if (!memberIds.length) {
    return {
      project,
      stats: { totalTasks: 0, activeTasks: 0, completedTasks: 0, blockedTasks: 0, overdueTasks: 0, weekPlanTotal: 0, weekPlanDone: 0 },
      tasks: [],
      archivedTasks: []
    };
  }

  const pool = getDbPool();
  const projectIdNum = Number(project.id);
  const conn = await pool.getConnection();
  let taskRows;
  let actionRows;
  try {
    await conn.query("SET TRANSACTION READ ONLY");
    await conn.beginTransaction();
    [taskRows] = await conn.query(
      `SELECT t.*,
              u.username AS owner_username,
              u.display_name AS owner_display_name,
              u.department_id AS owner_department_id,
              d.name AS owner_department_name,
              upd.username AS updated_by_username,
              upd.display_name AS updated_by_display_name
         FROM tasks t
         JOIN users u ON u.id = t.workspace_user_id AND u.is_active = 1
         LEFT JOIN departments d ON d.id = u.department_id
         LEFT JOIN users upd ON upd.id = t.updated_by_user_id
        WHERE t.project_id = ?
          AND t.workspace_user_id IN (?)
        ORDER BY t.is_archived ASC, t.sort_order ASC, t.created_at ASC`,
      [projectIdNum, memberIds]
    );

    // Include archived tasks' daily actions so archiving completed tasks preserves weekly completion metrics
    [actionRows] = await conn.query(
      `SELECT tda.workspace_user_id, tda.task_id, tda.day_key, tda.sort_order,
              tda.title, tda.content, tda.status, tda.done,
              tda.handled_at, tda.handled_reason, tda.deferred_from
         FROM task_daily_actions tda
         JOIN tasks t ON t.workspace_user_id = tda.workspace_user_id AND t.id = tda.task_id
         JOIN users u ON u.id = t.workspace_user_id AND u.is_active = 1
        WHERE t.project_id = ?
          AND t.workspace_user_id IN (?)
        ORDER BY tda.day_key ASC, tda.sort_order ASC, tda.id ASC`,
      [projectIdNum, memberIds]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  const actionsByCompositeKey = new Map();
  for (const r of actionRows) {
    const key = `${r.workspace_user_id}:${r.task_id}`;
    let daily = actionsByCompositeKey.get(key);
    if (!daily) {
      daily = {};
      actionsByCompositeKey.set(key, daily);
    }
    if (!daily[r.day_key]) daily[r.day_key] = [];
    daily[r.day_key].push(hydrateActionRow(r));
  }

  const activeList = [];
  const archivedList = [];
  let blockedTasks = 0;
  let overdueTasks = 0;
  let weekPlanTotal = 0;
  let weekPlanDone = 0;
  let completedTasks = 0;

  for (const row of taskRows) {
    const owner = {
      id: Number(row.workspace_user_id),
      username: maskUsernameForActor(actor, row.owner_username),
      displayName: row.owner_display_name,
      departmentId: row.owner_department_id ? Number(row.owner_department_id) : null,
      departmentName: row.owner_department_name || ""
    };

    const dailyActions = actionsByCompositeKey.get(`${row.workspace_user_id}:${row.id}`) || {};
    const task = hydrateTaskRow(row, dailyActions, actor);

    let taskWeekTotal = 0;
    let taskWeekDone = 0;
    const todayItems = [];
    for (const [day, items] of Object.entries(dailyActions)) {
      for (const item of items) {
        if (!item || item.status === "canceled") continue;
        const itemDone = item.status === "done" || Boolean(item.done);
        if (day >= safeWeekStart && day <= safeWeekEnd) {
          weekPlanTotal += 1;
          taskWeekTotal += 1;
          if (itemDone) {
            weekPlanDone += 1;
            taskWeekDone += 1;
          }
        }
        if (day === safeToday) {
          todayItems.push({ title: item.title || item.content || "", done: itemDone, status: item.status });
        }
      }
    }

    if (row.is_archived) {
      completedTasks += 1;
      const checklist = Array.isArray(task.checklist) ? task.checklist : [];
      archivedList.push({
        ...task,
        isArchived: true,
        workspaceUser: owner,
        isOverdue: false,
        weekPlanTotal: taskWeekTotal,
        weekPlanDone: taskWeekDone,
        todayItems,
        checklistTotal: checklist.length,
        checklistDone: checklist.filter((c) => c?.done).length
      });
      continue;
    }

    const isDone = task.status === "已完成";
    if (isDone) completedTasks += 1;
    if (task.blocked && !isDone) blockedTasks += 1;
    const isOverdue = !isDone && task.deadlineMode === "date" && task.deadlineDate && task.deadlineDate < safeToday;
    if (isOverdue) overdueTasks += 1;

    const checklist = Array.isArray(task.checklist) ? task.checklist : [];
    activeList.push({
      ...task,
      isArchived: false,
      workspaceUser: owner,
      isOverdue: Boolean(isOverdue),
      weekPlanTotal: taskWeekTotal,
      weekPlanDone: taskWeekDone,
      todayItems,
      checklistTotal: checklist.length,
      checklistDone: checklist.filter((c) => c?.done).length
    });
  }

  // Sort: active blockers first, then overdue, then high priority, then name
  const pRank = { 高: 0, 中: 1, 低: 2 };
  activeList.sort((a, b) => {
    const aBlocked = Boolean(a.blocked && a.status !== "已完成");
    const bBlocked = Boolean(b.blocked && b.status !== "已完成");
    if (bBlocked !== aBlocked) return bBlocked ? 1 : -1;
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
