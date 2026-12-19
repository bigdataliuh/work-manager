import "dotenv/config";
import { pathToFileURL } from "node:url";

import { getUserById, listActiveUsers, listVisibleUsers, presentUserForActor } from "./auth-repository.js";
import { getDbPool } from "./db.js";

const ROOT_USERNAME = String(process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
const TARGET_USERNAME = "liuhao";
const TARGET_DISPLAY_NAME = "刘昊";
const TARGET_JOB_TITLE = "数智拓展总监";
const TARGET_DEPARTMENT_NAME = "数智拓展";
const OPS_DISPLAY_NAME = "管理员";

async function tableExists(connection, tableName) {
  const [rows] = await connection.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
      LIMIT 1`,
    [tableName]
  );
  return rows.length > 0;
}

export async function migrateAdminToLiuhao({ dryRun = false } = {}) {
  const pool = getDbPool();
  const connection = await pool.getConnection();
  const summary = {
    dryRun: Boolean(dryRun),
    adminId: null,
    liuhaoId: null,
    liuhaoCreated: false,
    departmentId: null,
    migrated: {}
  };

  try {
    await connection.beginTransaction();

    const [adminRows] = await connection.query(
      "SELECT * FROM users WHERE LOWER(username) = ? LIMIT 1 FOR UPDATE",
      [ROOT_USERNAME]
    );
    if (!adminRows.length) {
      throw new Error(`Root admin account '${ROOT_USERNAME}' not found.`);
    }
    const adminRow = adminRows[0];
    const adminId = Number(adminRow.id);
    summary.adminId = adminId;

    const [deptRows] = await connection.query(
      "SELECT id FROM departments WHERE name = ? LIMIT 1",
      [TARGET_DEPARTMENT_NAME]
    );
    if (!deptRows.length) {
      throw new Error(`Target department '${TARGET_DEPARTMENT_NAME}' not found.`);
    }
    const departmentId = Number(deptRows[0].id);
    summary.departmentId = departmentId;

    const [existingTarget] = await connection.query(
      "SELECT * FROM users WHERE LOWER(username) = ? LIMIT 1 FOR UPDATE",
      [TARGET_USERNAME]
    );

    let liuhaoId;
    if (existingTarget.length) {
      liuhaoId = Number(existingTarget[0].id);
      if (liuhaoId === adminId) {
        throw new Error("Target user ID unexpectedly equals admin user ID.");
      }
      await connection.query(
        `UPDATE users
            SET display_name = ?, job_title = ?, role = 'user', admin_level = 3,
                is_super_admin = 0, department_id = ?, dept_role = 'manager', is_active = 1
          WHERE id = ?`,
        [TARGET_DISPLAY_NAME, TARGET_JOB_TITLE, departmentId, liuhaoId]
      );
    } else {
      const [inserted] = await connection.query(
        `INSERT INTO users (
           username, display_name, job_title, role, admin_level, is_super_admin,
           department_id, dept_role, password_hash, must_change_password, is_active
         ) VALUES (?, ?, ?, 'user', 3, 0, ?, 'manager', ?, 0, 1)`,
        [TARGET_USERNAME, TARGET_DISPLAY_NAME, TARGET_JOB_TITLE, departmentId, adminRow.password_hash]
      );
      liuhaoId = Number(inserted.insertId);
      summary.liuhaoCreated = true;
    }
    summary.liuhaoId = liuhaoId;

    // 1. Tasks & daily actions (FK task_daily_actions -> tasks has no ON UPDATE CASCADE, so copy then delete)
    const [adminTaskCountRows] = await connection.query(
      "SELECT COUNT(*) AS cnt FROM tasks WHERE workspace_user_id = ?",
      [adminId]
    );
    const adminTaskCount = Number(adminTaskCountRows[0]?.cnt || 0);
    if (adminTaskCount > 0) {
      const [taskInsertRes] = await connection.query(
        `INSERT IGNORE INTO tasks (
           workspace_user_id, id, name, category, status, priority, responsible, participants,
           project_id, description, checklist_json, links_json, blocked, blocker_reason,
           deadline_mode, deadline_date, deadline_text, is_archived, archived_at,
           sort_order, version, updated_by_user_id, created_at, updated_at
         )
         SELECT
           ?, id, name, category, status, priority, responsible, participants,
           project_id, description, checklist_json, links_json, blocked, blocker_reason,
           deadline_mode, deadline_date, deadline_text, is_archived, archived_at,
           sort_order, version,
           CASE WHEN updated_by_user_id = ? THEN ? ELSE updated_by_user_id END,
           created_at, updated_at
           FROM tasks
          WHERE workspace_user_id = ?`,
        [liuhaoId, adminId, liuhaoId, adminId]
      );
      const [actionInsertRes] = await connection.query(
        `INSERT INTO task_daily_actions (
           workspace_user_id, task_id, day_key, sort_order, title, content,
           status, done, handled_at, handled_reason, deferred_from, updated_at
         )
         SELECT
           ?, task_id, day_key, sort_order, title, content,
           status, done, handled_at, handled_reason, deferred_from, updated_at
           FROM task_daily_actions
          WHERE workspace_user_id = ?`,
        [liuhaoId, adminId]
      );
      await connection.query("DELETE FROM tasks WHERE workspace_user_id = ?", [adminId]);
      summary.migrated.tasks = Number(taskInsertRes.affectedRows || 0);
      summary.migrated.taskDailyActions = Number(actionInsertRes.affectedRows || 0);
    } else {
      summary.migrated.tasks = 0;
      summary.migrated.taskDailyActions = 0;
    }
    const [updTaskAuthorRes] = await connection.query(
      "UPDATE tasks SET updated_by_user_id = ? WHERE updated_by_user_id = ?",
      [liuhaoId, adminId]
    );
    summary.migrated.tasksUpdatedBy = Number(updTaskAuthorRes.affectedRows || 0);

    // 2. Workspace state (inbox, categories, categoryColors) & history
    const [adminStateRows] = await connection.query(
      "SELECT user_id FROM user_states WHERE user_id = ? LIMIT 1",
      [adminId]
    );
    const [targetStateRows] = await connection.query(
      "SELECT user_id FROM user_states WHERE user_id = ? LIMIT 1",
      [liuhaoId]
    );
    if (adminStateRows.length && !targetStateRows.length) {
      const [stateInsertRes] = await connection.query(
        `INSERT INTO user_states (user_id, data_json, revision, tasks_migrated, updated_at)
         SELECT ?, data_json, revision, tasks_migrated, updated_at
           FROM user_states
          WHERE user_id = ?`,
        [liuhaoId, adminId]
      );
      summary.migrated.userStates = Number(stateInsertRes.affectedRows || 0);
    } else {
      summary.migrated.userStates = 0;
    }
    await connection.query("DELETE FROM user_states WHERE user_id = ?", [adminId]);

    const [histUserRes] = await connection.query(
      "UPDATE user_state_history SET user_id = ? WHERE user_id = ?",
      [liuhaoId, adminId]
    );
    const [histActorRes] = await connection.query(
      "UPDATE user_state_history SET actor_user_id = ? WHERE actor_user_id = ?",
      [liuhaoId, adminId]
    );
    summary.migrated.userStateHistory = Number(histUserRes.affectedRows || 0);
    summary.migrated.userStateHistoryActor = Number(histActorRes.affectedRows || 0);

    // 3. Projects & project members (admin exits all business projects)
    const [projOwnerRes] = await connection.query(
      "UPDATE projects SET owner_user_id = ? WHERE owner_user_id = ?",
      [liuhaoId, adminId]
    );
    const [projMemberInsertRes] = await connection.query(
      `INSERT IGNORE INTO project_members (project_id, user_id, member_role, joined_at)
       SELECT project_id, ?, member_role, joined_at
         FROM project_members
        WHERE user_id = ?`,
      [liuhaoId, adminId]
    );
    await connection.query("DELETE FROM project_members WHERE user_id = ?", [adminId]);
    summary.migrated.projectsOwned = Number(projOwnerRes.affectedRows || 0);
    summary.migrated.projectMemberships = Number(projMemberInsertRes.affectedRows || 0);

    // 4. Task comments
    const [commentWsRes] = await connection.query(
      "UPDATE task_comments SET workspace_user_id = ? WHERE workspace_user_id = ?",
      [liuhaoId, adminId]
    );
    const [commentAuthorRes] = await connection.query(
      "UPDATE task_comments SET author_user_id = ? WHERE author_user_id = ?",
      [liuhaoId, adminId]
    );
    summary.migrated.taskCommentsWorkspace = Number(commentWsRes.affectedRows || 0);
    summary.migrated.taskCommentsAuthor = Number(commentAuthorRes.affectedRows || 0);

    // 5. Notifications (including source_key workspace prefix `${adminId}:` -> `${liuhaoId}:`)
    const oldPrefix = `${adminId}:`;
    const newPrefix = `${liuhaoId}:`;
    const [notifKeyRes] = await connection.query(
      `UPDATE IGNORE notifications
          SET source_key = CONCAT(?, SUBSTRING(source_key, ?))
        WHERE source_key LIKE ?`,
      [newPrefix, oldPrefix.length + 1, `${oldPrefix}%`]
    );
    const [notifWsRes] = await connection.query(
      "UPDATE notifications SET workspace_user_id = ? WHERE workspace_user_id = ?",
      [liuhaoId, adminId]
    );
    const [notifActorRes] = await connection.query(
      "UPDATE notifications SET actor_user_id = ? WHERE actor_user_id = ?",
      [liuhaoId, adminId]
    );
    const [notifRecipientRes] = await connection.query(
      "UPDATE IGNORE notifications SET recipient_user_id = ? WHERE recipient_user_id = ?",
      [liuhaoId, adminId]
    );
    await connection.query("DELETE FROM notifications WHERE recipient_user_id = ?", [adminId]);
    const [notifDoneRes] = await connection.query(
      "UPDATE notifications SET completed_by_user_id = ? WHERE completed_by_user_id = ?",
      [liuhaoId, adminId]
    );
    summary.migrated.notificationsSourceKey = Number(notifKeyRes.affectedRows || 0);
    summary.migrated.notificationsWorkspace = Number(notifWsRes.affectedRows || 0);
    summary.migrated.notificationsActor = Number(notifActorRes.affectedRows || 0);
    summary.migrated.notificationsRecipient = Number(notifRecipientRes.affectedRows || 0);
    summary.migrated.notificationsCompletedBy = Number(notifDoneRes.affectedRows || 0);

    // 6. AI conversations, messages & usage logs
    if (await tableExists(connection, "ai_conversations")) {
      const [aiConvRes] = await connection.query(
        "UPDATE ai_conversations SET user_id = ? WHERE user_id = ?",
        [liuhaoId, adminId]
      );
      summary.migrated.aiConversations = Number(aiConvRes.affectedRows || 0);
    }
    if (await tableExists(connection, "ai_messages")) {
      const [aiMsgRes] = await connection.query(
        "UPDATE ai_messages SET user_id = ? WHERE user_id = ?",
        [liuhaoId, adminId]
      );
      summary.migrated.aiMessages = Number(aiMsgRes.affectedRows || 0);
    }
    if (await tableExists(connection, "ai_usage_logs")) {
      const [aiUsageRes] = await connection.query(
        "UPDATE ai_usage_logs SET user_id = ? WHERE user_id = ?",
        [liuhaoId, adminId]
      );
      summary.migrated.aiUsageLogs = Number(aiUsageRes.affectedRows || 0);
    }

    // 7. DingTalk webhooks
    if (await tableExists(connection, "dingtalk_webhooks")) {
      const [dtCreatorRes] = await connection.query(
        "UPDATE dingtalk_webhooks SET created_by_user_id = ? WHERE created_by_user_id = ?",
        [liuhaoId, adminId]
      );
      const [dtPersonalRes] = await connection.query(
        "UPDATE dingtalk_webhooks SET scope_id = ? WHERE scope_type = 'personal' AND scope_id = ?",
        [liuhaoId, adminId]
      );
      summary.migrated.dingtalkCreator = Number(dtCreatorRes.affectedRows || 0);
      summary.migrated.dingtalkPersonalScope = Number(dtPersonalRes.affectedRows || 0);
    }

    // 8. Finalize hidden ops admin identity (renamed to 管理员, detached from departments)
    await connection.query(
      `UPDATE users
          SET display_name = ?, job_title = '', department_id = NULL, dept_role = 'member',
              role = 'admin', admin_level = 1, is_super_admin = 1, must_change_password = 0
        WHERE id = ?`,
      [OPS_DISPLAY_NAME, adminId]
    );

    if (dryRun) {
      await connection.rollback();
    } else {
      await connection.commit();
    }
    return summary;
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function verifyMigration(adminId, liuhaoId) {
  const pool = getDbPool();
  const [adminUser, liuhaoUser] = await Promise.all([getUserById(adminId), getUserById(liuhaoId)]);

  const countFor = async (sql, params) => {
    const [rows] = await pool.query(sql, params);
    return Number(rows[0]?.cnt || 0);
  };

  const counts = async (uid) => ({
    tasks: await countFor("SELECT COUNT(*) AS cnt FROM tasks WHERE workspace_user_id = ?", [uid]),
    dailyActions: await countFor("SELECT COUNT(*) AS cnt FROM task_daily_actions WHERE workspace_user_id = ?", [uid]),
    userStates: await countFor("SELECT COUNT(*) AS cnt FROM user_states WHERE user_id = ?", [uid]),
    projectsOwned: await countFor("SELECT COUNT(*) AS cnt FROM projects WHERE owner_user_id = ?", [uid]),
    projectMembers: await countFor("SELECT COUNT(*) AS cnt FROM project_members WHERE user_id = ?", [uid]),
    notificationsRecipient: await countFor("SELECT COUNT(*) AS cnt FROM notifications WHERE recipient_user_id = ?", [uid]),
    aiConversations: await countFor("SELECT COUNT(*) AS cnt FROM ai_conversations WHERE user_id = ?", [uid]).catch(() => 0)
  });

  const [adminCounts, liuhaoCounts] = await Promise.all([counts(adminId), counts(liuhaoId)]);

  const [chenhongRows] = await pool.query("SELECT id FROM users WHERE LOWER(username) = 'chenhong' LIMIT 1");
  const chenhongUser = chenhongRows.length ? await getUserById(Number(chenhongRows[0].id)) : null;

  const [visibleToChenhong, visibleToLiuhao, visibleToAdmin, activeListForLiuhao] = await Promise.all([
    chenhongUser ? listVisibleUsers(chenhongUser) : Promise.resolve([]),
    listVisibleUsers(liuhaoUser),
    listVisibleUsers(adminUser),
    listActiveUsers(liuhaoUser)
  ]);

  const liuhaoSeenByChenhong = visibleToChenhong.find((u) => u.id === liuhaoId);
  return {
    adminProfile: {
      id: adminUser?.id,
      username: adminUser?.username,
      displayName: adminUser?.displayName,
      role: adminUser?.role,
      isSuperAdmin: adminUser?.isSuperAdmin,
      departmentId: adminUser?.departmentId,
      jobTitle: adminUser?.jobTitle
    },
    liuhaoProfile: {
      id: liuhaoUser?.id,
      username: liuhaoUser?.username,
      displayName: liuhaoUser?.displayName,
      role: liuhaoUser?.role,
      isSuperAdmin: liuhaoUser?.isSuperAdmin,
      departmentId: liuhaoUser?.departmentId,
      departmentName: liuhaoUser?.departmentName,
      deptRole: liuhaoUser?.deptRole,
      jobTitle: liuhaoUser?.jobTitle
    },
    adminCounts,
    liuhaoCounts,
    visibilityChecks: {
      chenhongSeesAdmin: visibleToChenhong.some((u) => u.id === adminId),
      chenhongSeesLiuhao: Boolean(liuhaoSeenByChenhong),
      liuhaoPresentedToChenhong: liuhaoSeenByChenhong
        ? (() => {
            const p = presentUserForActor(chenhongUser, liuhaoSeenByChenhong);
            return { username: p.username, displayName: p.displayName, role: p.role, isSuperAdmin: p.isSuperAdmin, departmentName: p.departmentName };
          })()
        : null,
      liuhaoSeesAdmin: visibleToLiuhao.some((u) => u.id === adminId),
      liuhaoSeesChenhong: visibleToLiuhao.some((u) => u.username === "chenhong"),
      liuhaoVisibleCount: visibleToLiuhao.length,
      liuhaoVisibleDepts: [...new Set(visibleToLiuhao.map((u) => u.departmentName || ""))],
      adminVisibleCount: visibleToAdmin.length,
      activeMentionListCount: activeListForLiuhao.length,
      activeMentionListHasAdmin: activeListForLiuhao.some((u) => u.id === adminId || u.username === ROOT_USERNAME),
      activeMentionListHasLiuhao: activeListForLiuhao.some((u) => u.id === liuhaoId && u.username === TARGET_USERNAME)
    }
  };
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  const dryRun = process.argv.includes("--dry-run");
  try {
    const result = await migrateAdminToLiuhao({ dryRun });
    if (!dryRun) {
      result.verification = await verifyMigration(result.adminId, result.liuhaoId);
    }
    console.log("[migrate-admin-to-liuhao]", JSON.stringify(result, null, 2));
  } finally {
    await getDbPool().end();
  }
}
