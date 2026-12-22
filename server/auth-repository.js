import crypto from "node:crypto";
import { promisify } from "node:util";

import { safeClipUnicode } from "./date-utils.js";
import { getDbPool } from "./db.js";

export const SESSION_COOKIE = "work_manager_session";

const scryptAsync = promisify(crypto.scrypt);
const SESSION_TTL_DAYS = (() => {
  const days = Number(process.env.SESSION_TTL_DAYS || 14);
  return Number.isFinite(days) && days > 0 && days <= 365 ? Math.floor(days) : 14;
})();
const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const SUPER_ADMIN_USERNAME = normalizeUsername(process.env.ADMIN_USERNAME || "admin");
// OWASP scrypt profile: N=2^15, r=8, p=3 (~32 MiB per hash).
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const PASSWORD_MAX_LENGTH = 128;

function normalizeAdminLevel(value) {
  const level = Number(value);
  return [1, 2, 3].includes(level) ? level : 3;
}

function normalizeDeptRole(value) {
  return value === "manager" ? "manager" : "member";
}

function normalizeUser(row) {
  if (!row) return null;
  const rawDeptId = row.department_id !== undefined ? row.department_id : row.departmentId;
  const rawSuper = row.is_super_admin !== undefined ? row.is_super_admin : row.isSuperAdmin;
  const rawMustChange = row.must_change_password !== undefined ? row.must_change_password : row.mustChangePassword;
  const isRoot = row.role === "admin" && normalizeUsername(row.username) === SUPER_ADMIN_USERNAME;
  const user = {
    id: Number(row.id),
    username: row.username,
    displayName: row.display_name ?? row.displayName,
    role: row.role,
    isSuperAdmin: Boolean(isRoot || (row.role === "admin" && Boolean(rawSuper))),
    mustChangePassword: Boolean(rawMustChange),
    departmentId: rawDeptId ? Number(rawDeptId) : null,
    departmentName: row.department_name ?? row.departmentName ?? "",
    deptRole: normalizeDeptRole(row.dept_role ?? row.deptRole),
    jobTitle: String(row.job_title ?? row.jobTitle ?? "").trim(),
    isActive: row.is_active === undefined ? Boolean(row.isActive) : Boolean(row.is_active),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : row.createdAt || null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : row.updatedAt || null,
    lastLoginAt: row.last_login_at ? new Date(row.last_login_at).toISOString() : row.lastLoginAt || null
  };

  if (user.role === "admin") {
    user.adminLevel = user.isSuperAdmin ? 1 : normalizeAdminLevel(row.admin_level ?? row.adminLevel);
  }

  return user;
}

function publicUser(row) {
  return normalizeUser(row);
}

function normalizeUsername(username) {
  return String(username || "").trim().toLowerCase();
}

function normalizeDisplayName(displayName, username) {
  return safeClipUnicode(displayName, 100) || username;
}

function validateUsername(username) {
  if (!/^[a-z0-9._-]{2,40}$/.test(username)) {
    throw Object.assign(new Error("Invalid username"), {
      code: "INVALID_USERNAME"
    });
  }
}

function validatePassword(password, { minLength = 8 } = {}) {
  if (typeof password !== "string" || password.length < minLength) {
    throw Object.assign(new Error(`Password must be at least ${minLength} characters.`), {
      code: "INVALID_PASSWORD"
    });
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw Object.assign(new Error(`Password must be at most ${PASSWORD_MAX_LENGTH} characters.`), {
      code: "INVALID_PASSWORD"
    });
  }
}

export function validateStrongPassword(password) {
  validatePassword(password, { minLength: 8 });
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
    throw Object.assign(new Error("密码需至少 8 位，且同时包含大写字母、小写字母和数字。"), {
      code: "WEAK_PASSWORD"
    });
  }
}

function canViewAdminTargetByLevel(actor, target) {
  if (target.role !== "admin") return true;
  const actorLevel = normalizeAdminLevel(actor.adminLevel);
  const targetLevel = normalizeAdminLevel(target.adminLevel);

  // Strictly superior admin level only — peer admins cannot see each other.
  if (actorLevel === 1) return targetLevel > 1;
  if (actorLevel === 2) return targetLevel > 2;
  return false;
}

export function isRootAdmin(user) {
  return Boolean(user?.role === "admin" && normalizeUsername(user.username) === SUPER_ADMIN_USERNAME);
}

export function isSuperAdmin(user) {
  return Boolean(user?.role === "admin" && (normalizeUsername(user.username) === SUPER_ADMIN_USERNAME || Boolean(user.isSuperAdmin)));
}

export function maskUsernameForActor(actor, username) {
  if (!username) return "";
  if (normalizeUsername(username) === SUPER_ADMIN_USERNAME && !isRootAdmin(actor)) {
    return "system";
  }
  return username;
}

export function isDepartmentManager(user) {
  return Boolean(user && normalizeDeptRole(user.deptRole) === "manager" && user.departmentId);
}

// 5-Level Company Hierarchy (smaller rank number = strictly higher authority):
//   Level 1 (10 / 15): 董事长 陈虹 (10) > 总经理 吕菽菲 (15)
//   Level 2 (20):      副总经理 / 财务总监 (平级: 刘海庆、张昌健、缪岑岑、张颖波)
//   Level 3 (30):      部门长 (平级: 邵颖、郭雅婧、张莉、张箫月、柴彧、汤林超、吕慧、姜懿珍、李勇)
//   Level 4 (40):      子部门负责人 (平级: 刘昊、徐秦 等)
//   Level 5 (50):      普通员工
export function getHierarchyRank(user) {
  if (!user) return 99;
  const title = String(user.jobTitle ?? user.job_title ?? "").trim();
  const isTopExec = Boolean(user.role === "admin" && isSuperAdmin(user) && !user.departmentId);
  const isAssistantLike = /助理|秘书|实习/.test(title);
  if (!isAssistantLike && title.includes("董事长")) return 10;
  if (!isAssistantLike && (title === "总经理" || (title.includes("总经理") && !title.includes("副")))) return 15;
  if (isTopExec) return 18;
  if (!isAssistantLike && (title.includes("副总经理") || title.includes("财务总监"))) return 20;
  if (
    isDepartmentManager(user) &&
    !isAssistantLike &&
    (
      title.includes("市场总监") ||
      title.includes("部长") ||
      title.includes("院长") ||
      title.includes("主任") ||
      title.includes("项目经理")
    )
  ) {
    return 30;
  }
  if (isDepartmentManager(user)) return 40;
  return 50;
}

export function canAccessTeamOverview(user) {
  return Boolean(user && (user.role === "admin" || isDepartmentManager(user)));
}

function isInAllowedDepartment(actor, target, allowedDeptIds) {
  if (!actor?.departmentId) return true;
  if (!target?.departmentId) return false;
  if (allowedDeptIds instanceof Set) return allowedDeptIds.has(Number(target.departmentId));
  return Number(target.departmentId) === Number(actor.departmentId);
}

export function canAccessUserWorkspace(actor, target, { allowedDeptIds } = {}) {
  if (!actor || !target) return false;
  if (actor.id === target.id) return true;
  if (isRootAdmin(actor)) return true;
  // Hidden ops root admin is strictly invisible to everyone else (including company top executives).
  if (isRootAdmin(target)) return false;

  if (isSuperAdmin(actor)) {
    // Company top admins see all department staff,
    // but between top admins only strictly higher rank (e.g. 董事长 -> 总经理) can view the other.
    if (isSuperAdmin(target)) {
      return getHierarchyRank(actor) < getHierarchyRank(target);
    }
    return true;
  }

  if (isSuperAdmin(target)) {
    return false;
  }

  // Department managers (whether role='user' or role='admin') are strictly scoped to their department subtree.
  // Sibling departments are isolated, and within the same department peers & superiors are NEVER visible.
  if (isDepartmentManager(actor)) {
    if (!isInAllowedDepartment(actor, target, allowedDeptIds)) return false;
    if (target.role === "admin") {
      return actor.role === "admin" && canViewAdminTargetByLevel(actor, target);
    }
    const sameDept = Number(actor.departmentId) === Number(target.departmentId);
    if (sameDept && isDepartmentManager(target)) {
      return getHierarchyRank(actor) < getHierarchyRank(target);
    }
    if (!sameDept && isDepartmentManager(target)) {
      return getHierarchyRank(actor) <= getHierarchyRank(target);
    }
    return true;
  }

  if (actor.role !== "admin") return false;
  // Non-super admin assigned to a department is strictly isolated to that department subtree.
  if (actor.departmentId && !isInAllowedDepartment(actor, target, allowedDeptIds)) return false;
  return canViewAdminTargetByLevel(actor, target);
}

export function canManageUserAccount(actor, target, { allowedDeptIds } = {}) {
  if (!actor || !target) return false;
  if (actor.id === target.id) return false;
  if (actor.role !== "admin") return false;
  // Protect the hidden root admin account from being modified/deleted by non-root admins.
  if (isRootAdmin(target) && !isRootAdmin(actor)) return false;
  if (isRootAdmin(actor)) return true;
  if (isSuperAdmin(actor)) {
    if (isSuperAdmin(target)) {
      return getHierarchyRank(actor) < getHierarchyRank(target);
    }
    return true;
  }
  if (target.role === "admin") return false;
  return canAccessUserWorkspace(actor, target, { allowedDeptIds });
}

export function presentUserForActor(actor, user) {
  const normalizedUser = normalizeUser(user);
  if (!normalizedUser) return null;

  // Defense-in-depth: hidden ops root admin is never exposed to non-root actors.
  if (isRootAdmin(normalizedUser) && !isRootAdmin(actor)) {
    const { adminLevel: _adminLevel, ...rest } = normalizedUser;
    return {
      ...rest,
      username: "system",
      displayName: "系统管理员",
      role: "user",
      isSuperAdmin: false
    };
  }

  if (isSuperAdmin(actor) && normalizedUser.role === "admin") return normalizedUser;
  const { adminLevel: _adminLevel, ...visibleUser } = normalizedUser;
  return visibleUser;
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const { N, r, p } = SCRYPT_PARAMS;
  const derived = await scryptAsync(password, salt, 64, SCRYPT_PARAMS);
  return `scrypt2$${N}$${r}$${p}$${salt}$${derived.toString("hex")}`;
}

function parsePasswordHash(passwordHash) {
  const parts = String(passwordHash || "").split("$");
  if (parts[0] === "scrypt" && parts.length === 3) {
    // legacy format: Node defaults (N=16384, r=8, p=1)
    return { params: { N: 16384, r: 8, p: 1 }, salt: parts[1], expectedHex: parts[2], legacy: true };
  }
  if (parts[0] === "scrypt2" && parts.length === 6) {
    const [N, r, p] = parts.slice(1, 4).map(Number);
    if (![N, r, p].every(Number.isInteger)) return null;
    return { params: { N, r, p }, salt: parts[4], expectedHex: parts[5], legacy: false };
  }
  return null;
}

function needsRehash(parsed) {
  return parsed.legacy || parsed.params.N !== SCRYPT_PARAMS.N || parsed.params.r !== SCRYPT_PARAMS.r || parsed.params.p !== SCRYPT_PARAMS.p;
}

export async function verifyPassword(password, passwordHash) {
  const parsed = parsePasswordHash(passwordHash);
  if (!parsed || !parsed.salt || !parsed.expectedHex) return false;

  const actual = await scryptAsync(password, parsed.salt, 64, { ...parsed.params, maxmem: SCRYPT_PARAMS.maxmem });
  const expected = Buffer.from(parsed.expectedHex, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

// Used when the username does not exist, so response time does not reveal valid usernames.
let dummyPasswordHash = null;
async function getDummyPasswordHash() {
  if (!dummyPasswordHash) dummyPasswordHash = await hashPassword(crypto.randomBytes(16).toString("hex"));
  return dummyPasswordHash;
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function sessionExpiresAt() {
  const date = new Date();
  date.setDate(date.getDate() + SESSION_TTL_DAYS);
  return date;
}

export function getSessionCookieOptions() {
  const maxAge = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
  const secure = process.env.COOKIE_SECURE === "true" ||
    (process.env.NODE_ENV === "production" && process.env.COOKIE_SECURE !== "false");
  return {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge
  };
}

export function getClearSessionCookieOptions() {
  const { maxAge: _maxAge, ...options } = getSessionCookieOptions();
  return options;
}

export async function ensureAuthSchema() {
  const pool = getDbPool();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(64) NOT NULL UNIQUE,
      display_name VARCHAR(100) NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'user',
      admin_level TINYINT UNSIGNED NOT NULL DEFAULT 3,
      password_hash VARCHAR(255) NOT NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      last_login_at TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_users_role (role),
      INDEX idx_users_admin_level (admin_level),
      INDEX idx_users_active (is_active)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  const [extraColumns] = await pool.query(
    `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'users'
        AND COLUMN_NAME IN ('admin_level', 'is_super_admin', 'must_change_password', 'job_title')`
  );
  const existingCols = new Set(extraColumns.map((c) => c.COLUMN_NAME));
  if (!existingCols.has("admin_level")) {
    await pool.query("ALTER TABLE users ADD COLUMN admin_level TINYINT UNSIGNED NOT NULL DEFAULT 3 AFTER role");
  }
  if (!existingCols.has("is_super_admin")) {
    await pool.query("ALTER TABLE users ADD COLUMN is_super_admin TINYINT(1) NOT NULL DEFAULT 0 AFTER admin_level");
  }
  if (!existingCols.has("job_title")) {
    await pool.query("ALTER TABLE users ADD COLUMN job_title VARCHAR(80) NOT NULL DEFAULT '' AFTER is_super_admin");
  }
  if (!existingCols.has("must_change_password")) {
    await pool.query("ALTER TABLE users ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0 AFTER password_hash");
  }

  const [adminLevelIndexes] = await pool.query(
    `SELECT INDEX_NAME
       FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'users'
        AND INDEX_NAME = 'idx_users_admin_level'`
  );
  if (!adminLevelIndexes.length) {
    await pool.query("ALTER TABLE users ADD INDEX idx_users_admin_level (admin_level)");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id INT UNSIGNED NOT NULL,
      token_hash CHAR(64) NOT NULL UNIQUE,
      expires_at DATETIME NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_sessions_user_id (user_id),
      INDEX idx_sessions_expires_at (expires_at),
      CONSTRAINT fk_sessions_user_id FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(
    "UPDATE users SET admin_level = 1, is_super_admin = 1 WHERE username = ? AND role = 'admin'",
    [SUPER_ADMIN_USERNAME]
  );
  await pool.query(
    "UPDATE users SET admin_level = 3 WHERE role = 'admin' AND admin_level NOT IN (1, 2, 3)"
  );
}

export async function bootstrapAdminUser() {
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT COUNT(*) AS total FROM users");
  if (Number(rows[0]?.total || 0) > 0) return null;

  const username = normalizeUsername(process.env.ADMIN_USERNAME || "admin");
  const password = process.env.ADMIN_PASSWORD || "";
  const displayName = normalizeDisplayName(process.env.ADMIN_DISPLAY_NAME || "Admin", username);

  validateUsername(username);
  if (!password) {
    throw new Error("ADMIN_PASSWORD is required when bootstrapping the first admin user.");
  }
  validatePassword(password);

  const passwordHash = await hashPassword(password);
  const [result] = await pool.query(
    "INSERT INTO users (username, display_name, role, admin_level, is_super_admin, password_hash, is_active) VALUES (?, ?, 'admin', 1, 1, ?, 1)",
    [username, displayName, passwordHash]
  );

  return {
    id: Number(result.insertId),
    username,
    displayName,
    role: "admin",
    adminLevel: 1,
    isActive: true
  };
}

export async function getFirstAdminUser() {
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1");
  return publicUser(rows[0]);
}

export async function authenticateUser(usernameInput, password) {
  if (typeof password !== "string" || password.length > PASSWORD_MAX_LENGTH) return null;

  const username = normalizeUsername(usernameInput);
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT users.*, d.name AS department_name
       FROM users
       LEFT JOIN departments d ON d.id = users.department_id
      WHERE users.username = ?
      LIMIT 1`,
    [username]
  );
  const row = rows[0];

  if (!row || !row.is_active) {
    await verifyPassword(password, await getDummyPasswordHash());
    return null;
  }
  const passwordOk = await verifyPassword(password, row.password_hash);
  if (!passwordOk) return null;

  const parsed = parsePasswordHash(row.password_hash);
  if (parsed && needsRehash(parsed)) {
    await pool.query("UPDATE users SET password_hash = ? WHERE id = ?", [await hashPassword(password), row.id]);
  }

  await pool.query("UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = ?", [row.id]);
  return publicUser({ ...row, last_login_at: new Date() });
}

export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashSessionToken(token);
  const expiresAt = sessionExpiresAt();
  const pool = getDbPool();

  // Compute expiry in SQL so Node and MySQL time zones cannot disagree.
  await pool.query(
    "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? DAY))",
    [userId, tokenHash, SESSION_TTL_DAYS]
  );
  // Opportunistic cleanup of expired sessions.
  await pool.query("DELETE FROM sessions WHERE expires_at < CURRENT_TIMESTAMP");

  return { token, expiresAt };
}

export async function deleteSession(token) {
  if (!token) return;
  const pool = getDbPool();
  await pool.query("DELETE FROM sessions WHERE token_hash = ?", [hashSessionToken(token)]);
}

export async function getUserBySessionToken(token) {
  if (!token) return null;
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT users.*, d.name AS department_name, sessions.last_seen_at AS session_last_seen_at
       FROM sessions
       JOIN users ON users.id = sessions.user_id
       LEFT JOIN departments d ON d.id = users.department_id
      WHERE sessions.token_hash = ?
        AND sessions.expires_at > CURRENT_TIMESTAMP
        AND users.is_active = 1
      LIMIT 1`,
    [hashSessionToken(token)]
  );

  if (!rows.length) return null;
  const lastSeen = rows[0].session_last_seen_at ? new Date(rows[0].session_last_seen_at).getTime() : 0;
  if (!lastSeen || Date.now() - lastSeen > SESSION_TOUCH_INTERVAL_MS) {
    await pool.query("UPDATE sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE token_hash = ?", [hashSessionToken(token)]);
  }
  return publicUser(rows[0]);
}

export function readSessionCookie(request) {
  const header = request.headers.cookie || "";
  const pairs = header.split(";").map((item) => item.trim()).filter(Boolean);
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    if (index < 0) continue;
    try {
      const key = decodeURIComponent(pair.slice(0, index));
      if (key === SESSION_COOKIE) {
        return decodeURIComponent(pair.slice(index + 1));
      }
    } catch {
      // Ignore malformed percent-encoding in unrelated cookies
    }
  }
  return "";
}

export async function resolveAllowedDepartmentIds(actor) {
  if (!actor || isSuperAdmin(actor) || !actor.departmentId) return null;
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT id, parent_id FROM departments");
  const childrenMap = new Map();
  for (const row of rows) {
    if (!row.parent_id) continue;
    const pid = Number(row.parent_id);
    if (!childrenMap.has(pid)) childrenMap.set(pid, []);
    childrenMap.get(pid).push(Number(row.id));
  }
  const visited = new Set([Number(actor.departmentId)]);
  const queue = [Number(actor.departmentId)];
  while (queue.length) {
    const cur = queue.shift();
    for (const childId of childrenMap.get(cur) || []) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
      }
    }
  }
  return visited;
}

export async function listUsers() {
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT users.*, d.name AS department_name
       FROM users
       LEFT JOIN departments d ON d.id = users.department_id
      ORDER BY users.role = 'admin' DESC, users.admin_level ASC, users.is_active DESC, users.username ASC`
  );
  return rows.map(publicUser);
}

export async function listVisibleUsers(actor) {
  const [users, allowedDeptIds] = await Promise.all([listUsers(), resolveAllowedDepartmentIds(actor)]);
  const visible = users.filter((user) => canAccessUserWorkspace(actor, user, { allowedDeptIds }));
  if (!isRootAdmin(actor)) {
    visible.sort((a, b) => {
      const aTop = a.isSuperAdmin ? 0 : 1;
      const bTop = b.isSuperAdmin ? 0 : 1;
      if (aTop !== bTop) return aTop - bTop;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return String(a.displayName || a.username).localeCompare(String(b.displayName || b.username), "zh-CN");
    });
  }
  return visible;
}

export async function listActiveUsers(actor = null) {
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT u.id, u.username, u.display_name, u.department_id, u.dept_role, u.job_title, d.name AS department_name
       FROM users u
       LEFT JOIN departments d ON d.id = u.department_id
      WHERE u.is_active = 1
        AND LOWER(u.username) <> ?
      ORDER BY u.display_name ASC, u.username ASC`,
    [SUPER_ADMIN_USERNAME]
  );
  // Minimal projection: used for @mentions and project member pickers by signed-in users.
  return rows.map((row) => ({
    id: Number(row.id),
    username: maskUsernameForActor(actor, row.username),
    displayName: row.display_name,
    departmentId: row.department_id ? Number(row.department_id) : null,
    departmentName: row.department_name || "",
    deptRole: normalizeDeptRole(row.dept_role),
    jobTitle: String(row.job_title || "").trim()
  }));
}

export async function getUserById(userId) {
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT users.*, d.name AS department_name
       FROM users
       LEFT JOIN departments d ON d.id = users.department_id
      WHERE users.id = ?
      LIMIT 1`,
    [userId]
  );
  return publicUser(rows[0]);
}

function parseDepartmentId(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isInteger(num) && num > 0 && num <= 4294967295 ? num : null;
}

export async function createUser({
  username: usernameInput,
  displayName: displayNameInput,
  password,
  role = "user",
  adminLevel,
  isSuperAdmin: superAdminFlag = false,
  mustChangePassword = true,
  allowShortInitialPassword = false,
  departmentId = null,
  deptRole = "member",
  jobTitle = ""
} = {}) {
  const username = normalizeUsername(usernameInput);
  validateUsername(username);
  validatePassword(password, { minLength: allowShortInitialPassword ? 6 : 8 });

  const normalizedRole = role === "admin" ? "admin" : "user";
  const normalizedSuper = normalizedRole === "admin" && Boolean(superAdminFlag);
  const normalizedAdminLevel = normalizedRole === "admin" ? (normalizedSuper ? 1 : normalizeAdminLevel(adminLevel)) : 3;
  const normalizedDeptId = parseDepartmentId(departmentId);
  const normalizedDeptRole = normalizedDeptId ? normalizeDeptRole(deptRole) : "member";
  const normalizedJobTitle = String(jobTitle || "").trim().slice(0, 80);
  const displayName = normalizeDisplayName(displayNameInput, username);
  const passwordHash = await hashPassword(password);
  const pool = getDbPool();

  try {
    const [result] = await pool.query(
      "INSERT INTO users (username, display_name, role, admin_level, is_super_admin, department_id, dept_role, job_title, password_hash, must_change_password, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
      [username, displayName, normalizedRole, normalizedAdminLevel, normalizedSuper ? 1 : 0, normalizedDeptId, normalizedDeptRole, normalizedJobTitle, passwordHash, mustChangePassword ? 1 : 0]
    );
    return getUserById(result.insertId);
  } catch (error) {
    if (error?.code === "ER_DUP_ENTRY") {
      throw Object.assign(new Error("Username already exists."), { code: "USERNAME_EXISTS" });
    }
    if (error?.code === "ER_NO_REFERENCED_ROW_2") {
      throw Object.assign(new Error("指定的部门不存在"), { code: "INVALID_DEPARTMENT" });
    }
    throw error;
  }
}

export async function updateUser(userId, { displayName, role, adminLevel, isSuperAdmin: superAdminFlag, departmentId, deptRole, jobTitle, isActive }) {
  const target = await getUserById(userId);
  if (!target) {
    throw Object.assign(new Error("User not found."), { code: "USER_NOT_FOUND" });
  }

  const nextDisplayName = displayName === undefined ? target.displayName : normalizeDisplayName(displayName, target.username);
  const nextRole = role === undefined ? target.role : (role === "admin" ? "admin" : "user");
  const nextSuper = nextRole === "admin"
    ? (isRootAdmin(target) ? true : (superAdminFlag === undefined ? Boolean(target.isSuperAdmin) : Boolean(superAdminFlag)))
    : false;
  const nextAdminLevel = nextRole === "admin" ? (nextSuper ? 1 : normalizeAdminLevel(adminLevel === undefined ? target.adminLevel : adminLevel)) : 3;
  const nextDeptId = departmentId === undefined ? target.departmentId : parseDepartmentId(departmentId);
  const nextDeptRole = nextDeptId ? normalizeDeptRole(deptRole === undefined ? target.deptRole : deptRole) : "member";
  const nextJobTitle = jobTitle === undefined ? (target.jobTitle || "") : String(jobTitle || "").trim().slice(0, 80);
  const nextActive = isActive === undefined ? target.isActive : Boolean(isActive);
  const connection = await getDbPool().getConnection();

  try {
    await connection.beginTransaction();
    await connection.query(
      "UPDATE users SET display_name = ?, role = ?, admin_level = ?, is_super_admin = ?, department_id = ?, dept_role = ?, job_title = ?, is_active = ? WHERE id = ?",
      [nextDisplayName, nextRole, nextAdminLevel, nextSuper ? 1 : 0, nextDeptId, nextDeptRole, nextJobTitle, nextActive ? 1 : 0, userId]
    );
    if (!nextActive) {
      await connection.query("DELETE FROM sessions WHERE user_id = ?", [userId]);
      // Disable offboarded user's DingTalk webhooks so terminated accounts never continue receiving pushed summaries
      await connection.query(
        "UPDATE dingtalk_webhooks SET is_enabled = 0 WHERE created_by_user_id = ? OR (scope_type = 'personal' AND scope_id = ?)",
        [userId, userId]
      ).catch(() => {});
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error?.code === "ER_NO_REFERENCED_ROW_2") {
      throw Object.assign(new Error("指定的部门不存在"), { code: "INVALID_DEPARTMENT" });
    }
    throw error;
  } finally {
    connection.release();
  }

  return getUserById(userId);
}

export async function deleteUser(userId) {
  const target = await getUserById(userId);
  if (!target) {
    throw Object.assign(new Error("User not found."), { code: "USER_NOT_FOUND" });
  }

  const pool = getDbPool();
  // Guard against destructive ON DELETE CASCADE on shared projects and org-level DingTalk webhooks
  const [ownedProjects] = await pool.query(
    "SELECT id, name FROM projects WHERE owner_user_id = ? LIMIT 3",
    [userId]
  ).catch(() => [[]]);
  if (ownedProjects.length) {
    const names = ownedProjects.map((p) => p.name).join("、");
    throw Object.assign(
      new Error(`该账号名下仍有跨部门项目组（${names}），为防止级联清空项目数据，请先停用账号或先移交/清理项目后再删除`),
      { code: "USER_HAS_DEPENDENCIES" }
    );
  }
  const [orgWebhooks] = await pool.query(
    "SELECT id, name FROM dingtalk_webhooks WHERE created_by_user_id = ? AND scope_type <> 'personal' LIMIT 3",
    [userId]
  ).catch(() => [[]]);
  if (orgWebhooks.length) {
    const names = orgWebhooks.map((w) => w.name).join("、");
    throw Object.assign(
      new Error(`该账号创建了团队/项目级钉钉机器人（${names}），为避免误删群推送，请先停用账号或由管理员重建机器人后再删除`),
      { code: "USER_HAS_DEPENDENCIES" }
    );
  }
  const [sharedKbDocs] = await pool.query(
    "SELECT id, title FROM kb_documents WHERE owner_user_id = ? AND scope_type <> 'personal' LIMIT 3",
    [userId]
  ).catch(() => [[]]);
  if (sharedKbDocs.length) {
    const [[cntRow]] = await pool.query(
      "SELECT COUNT(*) AS cnt FROM kb_documents WHERE owner_user_id = ? AND scope_type <> 'personal'",
      [userId]
    ).catch(() => [[{ cnt: sharedKbDocs.length }]]);
    const names = sharedKbDocs.map((d) => `《${d.title}》`).join("、");
    throw Object.assign(
      new Error(`该账号名下仍有 ${Number(cntRow?.cnt || sharedKbDocs.length)} 份公司/部门/共享知识库文档（${names}等），为防止级联清空团队资产，请先停用账号或点击「转交知识库」移交后再删除`),
      { code: "USER_HAS_DEPENDENCIES" }
    );
  }
  const [sharedKbFolders] = await pool.query(
    "SELECT id, name FROM kb_folders WHERE created_by = ? AND scope_type <> 'personal' LIMIT 3",
    [userId]
  ).catch(() => [[]]);
  if (sharedKbFolders.length) {
    const names = sharedKbFolders.map((f) => `「${f.name}」`).join("、");
    throw Object.assign(
      new Error(`该账号创建了公司/部门知识库目录（${names}等），请先停用账号或点击「转交知识库」移交后再删除`),
      { code: "USER_HAS_DEPENDENCIES" }
    );
  }

  // Collect personal KB files/vectors before CASCADE deletes rows so we leave zero disk/index orphans
  const [personalKbRows] = await pool.query(
    "SELECT storage_key, bailian_file_id FROM kb_documents WHERE owner_user_id = ? AND scope_type = 'personal'",
    [userId]
  ).catch(() => [[]]);

  await pool.query("DELETE FROM kb_doc_acl WHERE target_type = 'user' AND target_id = ?", [userId]).catch(() => {});
  await pool.query("DELETE FROM users WHERE id = ?", [userId]);

  if (personalKbRows.length) {
    import("./kb-repository.js")
      .then(({ cleanupPersonalKbFilesAndVectors }) => cleanupPersonalKbFilesAndVectors(personalKbRows))
      .catch((err) => console.warn("[kb] personal cleanup after user delete failed:", err?.message || err));
  }
  return target;
}

export async function changeOwnPassword(userId, currentPassword, newPassword, keepSessionToken) {
  validateStrongPassword(newPassword);
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT password_hash FROM users WHERE id = ? AND is_active = 1 LIMIT 1", [userId]);
  if (!rows.length) throw Object.assign(new Error("User not found."), { code: "USER_NOT_FOUND" });
  if (typeof currentPassword !== "string" || !(await verifyPassword(currentPassword, rows[0].password_hash))) {
    throw Object.assign(new Error("Current password is incorrect."), { code: "INVALID_CURRENT_PASSWORD" });
  }
  if (newPassword === currentPassword) {
    throw Object.assign(new Error("新密码不能与当前密码相同。"), { code: "SAME_PASSWORD" });
  }

  const passwordHash = await hashPassword(newPassword);
  const newSessionToken = keepSessionToken ? crypto.randomBytes(32).toString("hex") : null;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?", [passwordHash, userId]);
    // Rotate session token and revoke all other devices
    await connection.query("DELETE FROM sessions WHERE user_id = ?", [userId]);
    if (newSessionToken) {
      await connection.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? DAY))",
        [hashSessionToken(newSessionToken), userId, SESSION_TTL_DAYS]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
  return { newSessionToken };
}

export async function resetUserPassword(userId, password, { mustChangePassword = true } = {}) {
  validatePassword(password, { minLength: 8 });

  const target = await getUserById(userId);
  if (!target) {
    throw Object.assign(new Error("User not found."), { code: "USER_NOT_FOUND" });
  }

  const passwordHash = await hashPassword(password);
  const connection = await getDbPool().getConnection();
  try {
    await connection.beginTransaction();
    await connection.query("UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?", [passwordHash, mustChangePassword ? 1 : 0, userId]);
    await connection.query("DELETE FROM sessions WHERE user_id = ?", [userId]);
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
  return getUserById(userId);
}
