import { getDbPool } from "./db.js";
import { clampInt } from "./date-utils.js";
import { isSuperAdmin, maskUsernameForActor } from "./auth-repository.js";

const PROJECT_COLORS = ["#2563EB", "#0F766E", "#7C3AED", "#D97706", "#DC2626", "#0284C7", "#059669", "#DB2777"];

function normalizeDepartment(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name,
    parentId: row.parent_id ? Number(row.parent_id) : null,
    description: row.description || "",
    sortOrder: Number(row.sort_order || 0),
    memberCount: row.member_count !== undefined ? Number(row.member_count) : undefined,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

function normalizeProject(row, members = []) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name,
    code: row.code || "",
    description: row.description || "",
    color: row.color || "#2563EB",
    status: row.status === "archived" ? "archived" : "active",
    ownerUserId: Number(row.owner_user_id),
    memberRole: row.member_role || null,
    memberCount: row.member_count !== undefined ? Number(row.member_count) : members.length,
    members,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

export async function ensureOrgSchema() {
  const pool = getDbPool();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS departments (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) NOT NULL UNIQUE,
      parent_id INT UNSIGNED NULL DEFAULT NULL,
      description VARCHAR(255) NOT NULL DEFAULT '',
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_departments_parent (parent_id),
      CONSTRAINT fk_departments_parent FOREIGN KEY (parent_id) REFERENCES departments(id) ON DELETE SET NULL
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  // Add department columns on users idempotently
  const [userCols] = await pool.query(
    `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'users'
        AND COLUMN_NAME IN ('department_id', 'dept_role')`
  );
  const existingUserCols = new Set(userCols.map((c) => c.COLUMN_NAME));
  if (!existingUserCols.has("department_id")) {
    await pool.query("ALTER TABLE users ADD COLUMN department_id INT UNSIGNED NULL DEFAULT NULL AFTER admin_level");
    await pool.query("ALTER TABLE users ADD INDEX idx_users_department_id (department_id)");
    await pool.query("ALTER TABLE users ADD CONSTRAINT fk_users_department_id FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE SET NULL");
  }
  if (!existingUserCols.has("dept_role")) {
    await pool.query("ALTER TABLE users ADD COLUMN dept_role VARCHAR(20) NOT NULL DEFAULT 'member' AFTER department_id");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS projects (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      code VARCHAR(32) NOT NULL DEFAULT '',
      description VARCHAR(500) NOT NULL DEFAULT '',
      color VARCHAR(20) NOT NULL DEFAULT '#2563EB',
      status VARCHAR(20) NOT NULL DEFAULT 'active',
      owner_user_id INT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_projects_status (status),
      INDEX idx_projects_owner (owner_user_id),
      CONSTRAINT fk_projects_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_members (
      project_id INT UNSIGNED NOT NULL,
      user_id INT UNSIGNED NOT NULL,
      member_role VARCHAR(20) NOT NULL DEFAULT 'member',
      joined_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (project_id, user_id),
      INDEX idx_project_members_user (user_id),
      CONSTRAINT fk_project_members_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_project_members_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

// ---- Departments ----

export async function listDepartments() {
  const pool = getDbPool();
  const [rows] = await pool.query(`
    SELECT d.*,
           (SELECT COUNT(*) FROM users u WHERE u.department_id = d.id AND u.is_active = 1) AS member_count
      FROM departments d
     ORDER BY d.sort_order ASC, d.id ASC
  `);
  return rows.map(normalizeDepartment);
}

export async function getDepartmentSubtreeIds(rootDepartmentId) {
  const rootId = Number(rootDepartmentId);
  if (!Number.isInteger(rootId) || rootId <= 0) return new Set();
  const departments = await listDepartments();
  const childrenMap = new Map();
  for (const dept of departments) {
    if (!dept.parentId) continue;
    if (!childrenMap.has(dept.parentId)) childrenMap.set(dept.parentId, []);
    childrenMap.get(dept.parentId).push(dept.id);
  }
  const visited = new Set([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const current = queue.shift();
    for (const childId of childrenMap.get(current) || []) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
      }
    }
  }
  return visited;
}

export async function createDepartment({ name, parentId = null, description = "", sortOrder = 0 } = {}) {
  const cleanName = String(name || "").trim();
  if (!cleanName || cleanName.length > 100) {
    throw Object.assign(new Error("部门名称不能为空且不超过 100 字"), { code: "INVALID_DEPARTMENT" });
  }
  const safeParent = parentId === null || parentId === undefined || parentId === "" ? null : Number(parentId);
  if (safeParent !== null && (!Number.isInteger(safeParent) || safeParent <= 0 || safeParent > 4294967295)) {
    throw Object.assign(new Error("无效的上级部门"), { code: "INVALID_DEPARTMENT" });
  }
  const safeSortOrder = clampInt(sortOrder, 0, -100000, 100000);
  const pool = getDbPool();
  try {
    const [result] = await pool.query(
      "INSERT INTO departments (name, parent_id, description, sort_order) VALUES (?, ?, ?, ?)",
      [cleanName, safeParent, String(description || "").trim().slice(0, 255), safeSortOrder]
    );
    const [rows] = await pool.query("SELECT * FROM departments WHERE id = ? LIMIT 1", [result.insertId]);
    return normalizeDepartment({ ...rows[0], member_count: 0 });
  } catch (error) {
    if (error?.code === "ER_DUP_ENTRY") {
      throw Object.assign(new Error("部门名称已存在"), { code: "DEPARTMENT_EXISTS" });
    }
    if (error?.code === "ER_NO_REFERENCED_ROW_2") {
      throw Object.assign(new Error("指定的上级部门不存在"), { code: "INVALID_DEPARTMENT" });
    }
    throw error;
  }
}

export async function updateDepartment(departmentId, { name, parentId, description, sortOrder } = {}) {
  const id = Number(departmentId);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error("无效的部门 ID"), { code: "INVALID_DEPARTMENT" });
  }
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM departments WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) {
    throw Object.assign(new Error("部门不存在"), { code: "DEPARTMENT_NOT_FOUND" });
  }
  const current = rows[0];
  const nextName = name === undefined ? current.name : String(name || "").trim();
  if (!nextName || nextName.length > 100) {
    throw Object.assign(new Error("部门名称不能为空且不超过 100 字"), { code: "INVALID_DEPARTMENT" });
  }
  let nextParent = current.parent_id;
  if (parentId !== undefined) {
    nextParent = parentId === null || parentId === "" ? null : Number(parentId);
    if (nextParent !== null && (!Number.isInteger(nextParent) || nextParent <= 0 || nextParent > 4294967295)) {
      throw Object.assign(new Error("无效的上级部门"), { code: "INVALID_DEPARTMENT" });
    }
  }
  if (nextParent === id) {
    throw Object.assign(new Error("不能将部门设为自己的上级部门"), { code: "INVALID_DEPARTMENT" });
  }
  if (nextParent) {
    const subtree = await getDepartmentSubtreeIds(id);
    if (subtree.has(nextParent)) {
      throw Object.assign(new Error("不能将子部门设为上级部门"), { code: "INVALID_DEPARTMENT" });
    }
  }
  const nextDesc = description === undefined ? current.description : String(description || "").trim().slice(0, 255);
  const nextOrder = sortOrder === undefined ? current.sort_order : clampInt(sortOrder, 0, -100000, 100000);

  try {
    await pool.query(
      "UPDATE departments SET name = ?, parent_id = ?, description = ?, sort_order = ? WHERE id = ?",
      [nextName, nextParent, nextDesc, nextOrder, id]
    );
    const [updated] = await pool.query(
      `SELECT d.*, (SELECT COUNT(*) FROM users u WHERE u.department_id = d.id AND u.is_active = 1) AS member_count
         FROM departments d WHERE d.id = ? LIMIT 1`,
      [id]
    );
    return normalizeDepartment(updated[0]);
  } catch (error) {
    if (error?.code === "ER_DUP_ENTRY") {
      throw Object.assign(new Error("部门名称已存在"), { code: "DEPARTMENT_EXISTS" });
    }
    if (error?.code === "ER_NO_REFERENCED_ROW_2") {
      throw Object.assign(new Error("指定的上级部门不存在"), { code: "INVALID_DEPARTMENT" });
    }
    throw error;
  }
}

export async function deleteDepartment(departmentId) {
  const id = Number(departmentId);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error("无效的部门 ID"), { code: "INVALID_DEPARTMENT" });
  }
  const pool = getDbPool();
  // Prevent ON DELETE SET NULL from turning a department-scoped sub-admin into an unscoped admin
  const [scopedAdmins] = await pool.query(
    "SELECT id, display_name FROM users WHERE department_id = ? AND role = 'admin' AND is_super_admin = 0 LIMIT 3",
    [id]
  );
  if (scopedAdmins.length) {
    const names = scopedAdmins.map((u) => u.display_name).join("、");
    throw Object.assign(
      new Error(`该部门下仍有部门管理员（${names}），请先调整其所属部门后再删除`),
      { code: "INVALID_DEPARTMENT" }
    );
  }
  const [kbDeptDocs] = await pool.query(
    "SELECT id, title FROM kb_documents WHERE major_department_id = ? AND scope_type = 'department' LIMIT 3",
    [id]
  ).catch(() => [[]]);
  if (kbDeptDocs.length) {
    const names = kbDeptDocs.map((d) => `《${d.title}》`).join("、");
    throw Object.assign(
      new Error(`该部门知识库下仍有未清理文档（${names}等），为防止文档失联，请先调整归属或归档清理后再删除部门`),
      { code: "INVALID_DEPARTMENT" }
    );
  }
  const [kbFolders] = await pool.query(
    "SELECT id, name FROM kb_folders WHERE major_department_id = ? LIMIT 3",
    [id]
  ).catch(() => [[]]);
  if (kbFolders.length) {
    const names = kbFolders.map((f) => `「${f.name}」`).join("、");
    throw Object.assign(
      new Error(`该部门在知识库中仍有专属目录（${names}等），请先删除或整理目录后再删除部门`),
      { code: "INVALID_DEPARTMENT" }
    );
  }
  const [result] = await pool.query("DELETE FROM departments WHERE id = ?", [id]);
  if (!result.affectedRows) {
    throw Object.assign(new Error("部门不存在"), { code: "DEPARTMENT_NOT_FOUND" });
  }
  await pool.query("UPDATE dingtalk_webhooks SET is_enabled = 0 WHERE scope_type = 'department' AND scope_id = ?", [id]).catch(() => {});
  await pool.query("DELETE FROM kb_doc_acl WHERE target_type = 'department' AND target_id = ?", [id]).catch(() => {});
  return { id };
}

// ---- Projects (Cross-department matrix isolation) ----

async function loadProjectMembersMap(projectIds, actor = null) {
  const map = new Map();
  if (!projectIds.length) return map;
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT pm.project_id, pm.user_id, pm.member_role, pm.joined_at,
            u.username, u.display_name, u.department_id, u.job_title, u.is_active,
            d.name AS department_name
       FROM project_members pm
       JOIN users u ON u.id = pm.user_id
       LEFT JOIN departments d ON d.id = u.department_id
      WHERE pm.project_id IN (?)
      ORDER BY pm.member_role = 'lead' DESC, u.display_name ASC`,
    [projectIds]
  );
  for (const row of rows) {
    const pid = Number(row.project_id);
    if (!map.has(pid)) map.set(pid, []);
    map.get(pid).push({
      userId: Number(row.user_id),
      username: maskUsernameForActor(actor, row.username),
      displayName: row.display_name,
      departmentId: row.department_id ? Number(row.department_id) : null,
      departmentName: row.department_name || "",
      jobTitle: String(row.job_title || "").trim(),
      memberRole: row.member_role === "lead" ? "lead" : "member",
      isActive: Boolean(row.is_active)
    });
  }
  return map;
}

export async function listVisibleProjects(actor, { targetUser = null } = {}) {
  if (!actor) return [];
  const pool = getDbPool();
  const viewingOther = Boolean(targetUser && Number(targetUser.id) !== Number(actor.id));
  const subject = viewingOther ? targetUser : actor;
  let rows;

  if (!viewingOther) {
    if (isSuperAdmin(actor)) {
      [rows] = await pool.query(
        `SELECT p.*, pm.member_role
           FROM projects p
           LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
          ORDER BY p.status = 'active' DESC, p.updated_at DESC, p.id DESC`,
        [actor.id]
      );
    } else {
      [rows] = await pool.query(
        `SELECT p.*, pm.member_role
           FROM projects p
           JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
          ORDER BY p.status = 'active' DESC, p.updated_at DESC, p.id DESC`,
        [actor.id]
      );
    }
  } else if (isSuperAdmin(actor)) {
    // Super admin previewing another user sees that user's exact project visibility.
    if (isSuperAdmin(subject)) {
      [rows] = await pool.query(
        `SELECT p.*, pm.member_role
           FROM projects p
           LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
          ORDER BY p.status = 'active' DESC, p.updated_at DESC, p.id DESC`,
        [subject.id]
      );
    } else {
      [rows] = await pool.query(
        `SELECT p.*, pm.member_role
           FROM projects p
           JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
          ORDER BY p.status = 'active' DESC, p.updated_at DESC, p.id DESC`,
        [subject.id]
      );
    }
  } else {
    // Non-super-admin manager previewing a subordinate: preserve strict project isolation
    // by only returning projects where BOTH the subordinate and the manager are members.
    [rows] = await pool.query(
      `SELECT p.*, pm_actor.member_role
         FROM projects p
         JOIN project_members pm_target ON pm_target.project_id = p.id AND pm_target.user_id = ?
         JOIN project_members pm_actor ON pm_actor.project_id = p.id AND pm_actor.user_id = ?
        ORDER BY p.status = 'active' DESC, p.updated_at DESC, p.id DESC`,
      [subject.id, actor.id]
    );
  }

  if (!rows.length) return [];
  const membersMap = await loadProjectMembersMap(rows.map((r) => Number(r.id)), actor);
  return rows.map((row) => normalizeProject(row, membersMap.get(Number(row.id)) || []));
}

export async function getProjectById(projectId, actor = null) {
  const id = Number(projectId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM projects WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) return null;
  const membersMap = await loadProjectMembersMap([id], actor);
  return normalizeProject(rows[0], membersMap.get(id) || []);
}

export async function getUserProjectMembership(projectId, userId) {
  const pid = Number(projectId);
  const uid = Number(userId);
  if (!Number.isInteger(pid) || !Number.isInteger(uid)) return null;
  const pool = getDbPool();
  const [rows] = await pool.query(
    "SELECT member_role FROM project_members WHERE project_id = ? AND user_id = ? LIMIT 1",
    [pid, uid]
  );
  return rows[0] ? { memberRole: rows[0].member_role === "lead" ? "lead" : "member" } : null;
}

export async function canViewProject(actor, projectId) {
  const pid = Number(projectId);
  if (!actor || !Number.isInteger(pid) || pid <= 0 || pid > 4294967295) return false;
  if (isSuperAdmin(actor)) return true;
  const membership = await getUserProjectMembership(pid, actor.id);
  return Boolean(membership);
}

export async function canManageProject(actor, projectId) {
  const pid = Number(projectId);
  if (!actor || !Number.isInteger(pid) || pid <= 0 || pid > 4294967295) return false;
  if (isSuperAdmin(actor)) return true;
  const membership = await getUserProjectMembership(pid, actor.id);
  return membership?.memberRole === "lead";
}

export async function getUserProjectIds(userId) {
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT project_id FROM project_members WHERE user_id = ?", [userId]);
  return new Set(rows.map((r) => Number(r.project_id)));
}

export async function createProject(actor, { name, code = "", description = "", color, memberIds = [], leadUserIds = [] } = {}) {
  const cleanName = String(name || "").trim();
  if (!cleanName || cleanName.length > 120) {
    throw Object.assign(new Error("项目组名称不能为空且不超过 120 字"), { code: "INVALID_PROJECT" });
  }
  const safeColor = PROJECT_COLORS.includes(color) ? color : PROJECT_COLORS[Math.floor(Math.random() * PROJECT_COLORS.length)];
  const connection = await getDbPool().getConnection();
  try {
    await connection.beginTransaction();
    const [result] = await connection.query(
      "INSERT INTO projects (name, code, description, color, status, owner_user_id) VALUES (?, ?, ?, ?, 'active', ?)",
      [cleanName, String(code || "").trim().slice(0, 32), String(description || "").trim().slice(0, 500), safeColor, actor.id]
    );
    const projectId = Number(result.insertId);
    const leadSet = new Set([Number(actor.id), ...(Array.isArray(leadUserIds) ? leadUserIds.map(Number) : [])].filter((id) => Number.isInteger(id) && id > 0));
    const allIds = new Set([...leadSet, ...(Array.isArray(memberIds) ? memberIds.map(Number) : [])].filter((id) => Number.isInteger(id) && id > 0));
    const memberRows = [...allIds].map((uid) => [projectId, uid, leadSet.has(uid) ? "lead" : "member"]);
    if (memberRows.length) {
      await connection.query(
        "INSERT IGNORE INTO project_members (project_id, user_id, member_role) VALUES ?",
        [memberRows]
      );
    }
    await connection.commit();
    return getProjectById(projectId, actor);
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

export async function updateProject(projectId, { name, code, description, color, status } = {}, actor = null) {
  const current = await getProjectById(projectId, actor);
  if (!current) {
    throw Object.assign(new Error("项目组不存在"), { code: "PROJECT_NOT_FOUND" });
  }
  const nextName = name === undefined ? current.name : String(name || "").trim();
  if (!nextName || nextName.length > 120) {
    throw Object.assign(new Error("项目组名称不能为空且不超过 120 字"), { code: "INVALID_PROJECT" });
  }
  const nextCode = code === undefined ? current.code : String(code || "").trim().slice(0, 32);
  const nextDesc = description === undefined ? current.description : String(description || "").trim().slice(0, 500);
  const nextColor = color && PROJECT_COLORS.includes(color) ? color : current.color;
  const nextStatus = status === "archived" ? "archived" : (status === "active" ? "active" : current.status);

  await getDbPool().query(
    "UPDATE projects SET name = ?, code = ?, description = ?, color = ?, status = ? WHERE id = ?",
    [nextName, nextCode, nextDesc, nextColor, nextStatus, current.id]
  );
  return getProjectById(current.id, actor);
}

export async function setProjectMembers(projectId, members = [], actor = null) {
  const current = await getProjectById(projectId, actor);
  if (!current) {
    throw Object.assign(new Error("项目组不存在"), { code: "PROJECT_NOT_FOUND" });
  }
  if (!Array.isArray(members) || !members.length) {
    throw Object.assign(new Error("项目组至少需要保留 1 名成员"), { code: "INVALID_PROJECT" });
  }
  const deduped = new Map();
  for (const entry of members) {
    const uid = Number(entry?.userId ?? entry);
    if (!Number.isInteger(uid) || uid <= 0) continue;
    const role = entry?.memberRole === "lead" ? "lead" : "member";
    deduped.set(uid, role);
  }
  if (!deduped.size) {
    throw Object.assign(new Error("无效的成员列表"), { code: "INVALID_PROJECT" });
  }
  // Ensure at least one lead remains
  if (![...deduped.values()].includes("lead")) {
    const firstId = [...deduped.keys()][0];
    deduped.set(firstId, "lead");
  }

  const connection = await getDbPool().getConnection();
  let inTx = false;
  try {
    const requestedIds = [...deduped.keys()];
    const [activeRows] = await connection.query(
      "SELECT id FROM users WHERE id IN (?) AND is_active = 1",
      [requestedIds]
    );
    const activeSet = new Set(activeRows.map((r) => Number(r.id)));
    const validEntries = [...deduped.entries()].filter(([uid]) => activeSet.has(uid));
    if (!validEntries.length) {
      throw Object.assign(new Error("所选成员不存在或均已停用"), { code: "INVALID_PROJECT" });
    }
    if (!validEntries.some(([, role]) => role === "lead")) {
      validEntries[0][1] = "lead";
    }

    await connection.beginTransaction();
    inTx = true;
    await connection.query("DELETE FROM project_members WHERE project_id = ?", [current.id]);
    const rows = validEntries.map(([uid, role]) => [current.id, uid, role]);
    await connection.query(
      "INSERT INTO project_members (project_id, user_id, member_role) VALUES ?",
      [rows]
    );
    await connection.commit();
    inTx = false;
    return getProjectById(current.id, actor);
  } catch (error) {
    if (inTx) await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

export async function deleteProject(projectId) {
  const id = Number(projectId);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error("无效的项目组 ID"), { code: "INVALID_PROJECT" });
  }
  const pool = getDbPool();
  const [result] = await pool.query("DELETE FROM projects WHERE id = ?", [id]);
  if (!result.affectedRows) {
    throw Object.assign(new Error("项目组不存在"), { code: "PROJECT_NOT_FOUND" });
  }
  await pool.query("UPDATE dingtalk_webhooks SET is_enabled = 0 WHERE scope_type = 'project' AND scope_id = ?", [id]).catch(() => {});
  return { id };
}
