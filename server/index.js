import "dotenv/config";
import cors from "cors";
import express from "express";

import {
  SESSION_COOKIE,
  authenticateUser,
  bootstrapAdminUser,
  canAccessUserWorkspace,
  canManageUserAccount,
  changeOwnPassword,
  createSession,
  createUser,
  deleteSession,
  deleteUser,
  ensureAuthSchema,
  getClearSessionCookieOptions,
  getSessionCookieOptions,
  getUserById,
  getUserBySessionToken,
  isSuperAdmin,
  listActiveUsers,
  listVisibleUsers,
  presentUserForActor,
  readSessionCookie,
  resetUserPassword,
  updateUser
} from "./auth-repository.js";
import { getDbPool } from "./db.js";
import {
  completeNotificationSourceById,
  completeNotificationSourceByPlan,
  completeNotificationSourceByTask,
  ensureNotificationSchema,
  listNotifications,
  markNotificationsRead
} from "./notification-repository.js";
import { ensureSchema, getStateMeta, getStateRecord, getTeamOverview, migrateLegacyStateToAdmin, saveStateRecord, validateStatePayload } from "./state-repository.js";

const app = express();
const port = Number(process.env.PORT || 8787);

app.disable("x-powered-by");
app.set("trust proxy", "loopback");

// Production is same-origin (/api behind Nginx), so CORS is only enabled when explicitly configured.
if (process.env.CORS_ORIGIN) {
  const origins = process.env.CORS_ORIGIN.split(",").map((item) => item.trim()).filter(Boolean);
  app.use(cors({ origin: origins, credentials: true }));
}
app.use(express.json({ limit: "2mb" }));

function sendLogin(response, user) {
  response.json({ user: presentUserForActor(user, user) });
}

// In-memory brute-force protection for login (single process). Nginx adds a per-IP rate limit on top.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
// Per-account limit is strict; per-IP limit is looser because an office shares one NAT address.
const LOGIN_MAX_FAILURES = { user: 8, ip: 30 };
const loginFailures = new Map();

function loginKeys(request, username) {
  const ip = request.ip || "unknown";
  return [`ip:${ip}`, `user:${String(username || "").trim().toLowerCase()}`];
}

function isLoginBlocked(keys) {
  const now = Date.now();
  return keys.some((key) => {
    const entry = loginFailures.get(key);
    if (!entry) return false;
    if (now - entry.first > LOGIN_WINDOW_MS) {
      loginFailures.delete(key);
      return false;
    }
    return entry.count >= LOGIN_MAX_FAILURES[key.startsWith("ip:") ? "ip" : "user"];
  });
}

function recordLoginFailure(keys) {
  const now = Date.now();
  for (const key of keys) {
    const entry = loginFailures.get(key);
    if (!entry || now - entry.first > LOGIN_WINDOW_MS) loginFailures.set(key, { count: 1, first: now });
    else entry.count += 1;
  }
  if (loginFailures.size > 10000) {
    for (const [key, entry] of loginFailures) if (now - entry.first > LOGIN_WINDOW_MS) loginFailures.delete(key);
  }
}

async function requireAuth(request, response, next) {
  try {
    const token = readSessionCookie(request);
    const user = token ? await getUserBySessionToken(token) : null;

    if (!user) {
      response.status(401).json({ message: "Authentication required." });
      return;
    }

    request.sessionToken = token;
    request.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

function requireAdmin(request, response, next) {
  if (request.user?.role !== "admin") {
    response.status(403).json({ message: "Admin permission required." });
    return;
  }
  next();
}

async function resolveStateUserId(request, response) {
  const requestedUserId = Number(request.query.userId || request.body?.userId || request.user.id);
  if (!Number.isInteger(requestedUserId) || requestedUserId <= 0) {
    response.status(400).json({ message: "Invalid userId." });
    return null;
  }

  // Own workspace: requireAuth already verified the user is active.
  if (requestedUserId === request.user.id) return request.user.id;

  const target = await getUserById(requestedUserId);
  if (!target) {
    response.status(404).json({ message: "User not found." });
    return null;
  }

  if (!canAccessUserWorkspace(request.user, target)) {
    response.status(403).json({ message: "Cannot access this workspace." });
    return null;
  }

  return target.id;
}

async function resolveManageableUser(request, response) {
  const userId = Number(request.params.id);
  if (!Number.isInteger(userId) || userId <= 0) {
    response.status(400).json({ message: "Invalid user id." });
    return null;
  }

  const target = await getUserById(userId);
  if (!target) {
    response.status(404).json({ message: "User not found." });
    return null;
  }

  if (!canManageUserAccount(request.user, target)) {
    response.status(403).json({ message: "Cannot manage this user." });
    return null;
  }

  return target;
}

function normalizeCreateUserBody(actor, body = {}) {
  const normalizedRole = body.role === "admin" ? "admin" : "user";
  if (normalizedRole === "admin" && !isSuperAdmin(actor)) {
    throw Object.assign(new Error("Only admin can create administrator accounts."), { code: "ADMIN_LEVEL_REQUIRED" });
  }

  return {
    ...body,
    role: normalizedRole,
    adminLevel: isSuperAdmin(actor) ? body.adminLevel : undefined
  };
}

function normalizeUpdateUserBody(actor, body = {}) {
  if (!isSuperAdmin(actor) && (body.role === "admin" || body.adminLevel !== undefined)) {
    throw Object.assign(new Error("Only admin can change administrator permissions."), { code: "ADMIN_LEVEL_REQUIRED" });
  }

  return {
    ...body,
    adminLevel: isSuperAdmin(actor) ? body.adminLevel : undefined
  };
}

app.get("/api/health", async (_request, response) => {
  response.json({
    ok: true,
    service: "work-manager-api",
    time: new Date().toISOString()
  });
});

// Readiness: also verifies the database is reachable.
app.get("/api/health/ready", async (_request, response) => {
  try {
    await Promise.race([
      getDbPool().query("SELECT 1"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("db timeout")), 3000))
    ]);
    response.json({ ok: true, db: "ok", time: new Date().toISOString() });
  } catch (error) {
    console.error("[health] database check failed", error?.message || error);
    response.status(503).json({ ok: false, db: "unavailable" });
  }
});

app.post("/api/auth/login", async (request, response, next) => {
  try {
    const { username, password } = request.body || {};
    const keys = loginKeys(request, username);
    if (isLoginBlocked(keys)) {
      response.status(429).json({ message: "Too many failed attempts. Try again later." });
      return;
    }

    const user = await authenticateUser(username, password);
    if (!user) {
      recordLoginFailure(keys);
      console.warn(`[auth] login failed user=${JSON.stringify(String(username || "").slice(0, 64))} ip=${request.ip}`);
      response.status(401).json({ message: "Username or password is incorrect." });
      return;
    }

    keys.filter((key) => key.startsWith("user:")).forEach((key) => loginFailures.delete(key));
    const session = await createSession(user.id);
    response.cookie(SESSION_COOKIE, session.token, getSessionCookieOptions());
    sendLogin(response, user);
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/logout", requireAuth, async (request, response, next) => {
  try {
    await deleteSession(request.sessionToken);
    response.clearCookie(SESSION_COOKIE, getClearSessionCookieOptions());
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/auth/me", requireAuth, async (request, response) => {
  sendLogin(response, request.user);
});

app.post("/api/auth/password", requireAuth, async (request, response, next) => {
  try {
    const { currentPassword, newPassword } = request.body || {};
    await changeOwnPassword(request.user.id, currentPassword, newPassword, request.sessionToken);
    console.warn(`[audit] password changed user=${request.user.id}`);
    response.json({ ok: true });
  } catch (error) {
    if (["INVALID_PASSWORD", "INVALID_CURRENT_PASSWORD"].includes(error?.code)) {
      response.status(400).json({ message: error.message, code: error.code });
      return;
    }
    next(error);
  }
});

app.get("/api/state/meta", requireAuth, async (request, response, next) => {
  try {
    const userId = await resolveStateUserId(request, response);
    if (!userId) return;
    response.json(await getStateMeta(userId));
  } catch (error) {
    next(error);
  }
});

app.get("/api/state", requireAuth, async (request, response, next) => {
  try {
    const userId = await resolveStateUserId(request, response);
    if (!userId) return;
    const record = await getStateRecord(userId);
    response.json(record);
  } catch (error) {
    next(error);
  }
});

app.put("/api/state", requireAuth, async (request, response, next) => {
  try {
    const { state, baseRevision = 0 } = request.body || {};
    validateStatePayload(state);

    const userId = await resolveStateUserId(request, response);
    if (!userId) return;
    const saved = await saveStateRecord(userId, state, baseRevision, { actorUserId: request.user.id });
    response.json(saved);
  } catch (error) {
    if (error?.code === "INVALID_STATE") {
      response.status(400).json({ message: error.message, code: error.code });
      return;
    }
    if (error?.code === "REVISION_CONFLICT") {
      response.status(409).json({
        message: "State revision conflict.",
        ...error.latest
      });
      return;
    }

    next(error);
  }
});

app.get("/api/users", requireAuth, async (_request, response, next) => {
  try {
    response.json({ users: await listActiveUsers() });
  } catch (error) {
    next(error);
  }
});

app.get("/api/notifications", requireAuth, async (request, response, next) => {
  try {
    response.json(await listNotifications(request.user.id, { limit: request.query.limit }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/notifications/read", requireAuth, async (request, response, next) => {
  try {
    await markNotificationsRead(request.user.id, request.body?.ids);
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/notifications/:id/complete", requireAuth, async (request, response, next) => {
  try {
    await completeNotificationSourceById(request.user.id, request.params.id);
    response.json({ ok: true });
  } catch (error) {
    if (["INVALID_NOTIFICATION_ID", "NOTIFICATION_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "NOTIFICATION_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.post("/api/mentions/task-complete", requireAuth, async (request, response, next) => {
  try {
    const userId = await resolveStateUserId(request, response);
    if (!userId) return;

    const completedCount = await completeNotificationSourceByTask({
      actorUserId: request.user.id,
      workspaceUserId: userId,
      taskId: request.body?.taskId
    });
    response.json({ ok: true, completedCount });
  } catch (error) {
    if (error?.code === "INVALID_MENTION_SOURCE") {
      response.status(400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.post("/api/mentions/plan-complete", requireAuth, async (request, response, next) => {
  try {
    const userId = await resolveStateUserId(request, response);
    if (!userId) return;

    const completedCount = await completeNotificationSourceByPlan({
      actorUserId: request.user.id,
      workspaceUserId: userId,
      taskId: request.body?.taskId,
      day: request.body?.day,
      index: request.body?.index
    });
    response.json({ ok: true, completedCount });
  } catch (error) {
    if (error?.code === "INVALID_MENTION_SOURCE") {
      response.status(400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.get("/api/admin/users", requireAuth, requireAdmin, async (request, response, next) => {
  try {
    const users = await listVisibleUsers(request.user);
    response.json({ users: users.map((user) => presentUserForActor(request.user, user)) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/team/overview", requireAuth, requireAdmin, async (request, response, next) => {
  try {
    const visible = await listVisibleUsers(request.user);
    const activeUsers = visible
      .filter((user) => user.isActive)
      .map((user) => presentUserForActor(request.user, user));
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    const todayKey = datePattern.test(String(request.query.today || "")) ? String(request.query.today) : "";
    const weekStart = datePattern.test(String(request.query.weekStart || "")) ? String(request.query.weekStart) : "";
    const weekEnd = datePattern.test(String(request.query.weekEnd || "")) ? String(request.query.weekEnd) : "";
    const members = await getTeamOverview(activeUsers, { todayKey, weekStart, weekEnd });
    response.json({ members });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/users", requireAuth, requireAdmin, async (request, response, next) => {
  try {
    const user = await createUser(normalizeCreateUserBody(request.user, request.body || {}));
    console.warn(`[audit] admin=${request.user.id} created user=${user.id} username=${user.username} role=${user.role}`);
    response.status(201).json({ user: presentUserForActor(request.user, user) });
  } catch (error) {
    if (["INVALID_USERNAME", "INVALID_PASSWORD", "USERNAME_EXISTS", "ADMIN_LEVEL_REQUIRED"].includes(error?.code)) {
      response.status(error.code === "ADMIN_LEVEL_REQUIRED" ? 403 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.patch("/api/admin/users/:id", requireAuth, requireAdmin, async (request, response, next) => {
  try {
    const target = await resolveManageableUser(request, response);
    if (!target) return;

    const user = await updateUser(target.id, normalizeUpdateUserBody(request.user, request.body || {}));
    console.warn(`[audit] admin=${request.user.id} updated user=${user.id} active=${user.isActive} role=${user.role}`);
    response.json({ user: presentUserForActor(request.user, user) });
  } catch (error) {
    if (["USER_NOT_FOUND", "ADMIN_LEVEL_REQUIRED"].includes(error?.code)) {
      response.status(error.code === "USER_NOT_FOUND" ? 404 : 403).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.delete("/api/admin/users/:id", requireAuth, requireAdmin, async (request, response, next) => {
  try {
    const target = await resolveManageableUser(request, response);
    if (!target) return;

    const user = await deleteUser(target.id);
    console.warn(`[audit] admin=${request.user.id} deleted user=${user.id} username=${user.username}`);
    response.json({ user: presentUserForActor(request.user, user) });
  } catch (error) {
    if (error?.code === "USER_NOT_FOUND") {
      response.status(404).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.post("/api/admin/users/:id/password", requireAuth, requireAdmin, async (request, response, next) => {
  try {
    const target = await resolveManageableUser(request, response);
    if (!target) return;

    const user = await resetUserPassword(target.id, request.body?.password);
    console.warn(`[audit] admin=${request.user.id} reset-password user=${user.id}`);
    response.json({ user: presentUserForActor(request.user, user) });
  } catch (error) {
    if (["INVALID_PASSWORD", "USER_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "USER_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.use((error, _request, response, _next) => {
  console.error(error);
  if (error?.status && error.status < 500) {
    response.status(error.status).json({
      message: error.message || "Bad request."
    });
    return;
  }

  response.status(500).json({
    message: "Internal server error."
  });
});

const host = process.env.HOST || "127.0.0.1";

async function initializeDatabase() {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await ensureAuthSchema();
      await bootstrapAdminUser();
      await ensureNotificationSchema();
      await ensureSchema();
      await migrateLegacyStateToAdmin();
      return;
    } catch (error) {
      if (attempt >= 10) throw error;
      const delay = Math.min(30000, 1000 * 2 ** (attempt - 1));
      console.error(`[startup] database init failed (attempt ${attempt}), retrying in ${delay}ms:`, error?.message || error);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

process.on("unhandledRejection", (reason) => {
  console.error("[process] unhandled rejection", reason);
});

await initializeDatabase();

const server = app.listen(port, host, () => {
  console.log(`work-manager api listening on ${host}:${port}`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[process] ${signal} received, shutting down`);
  const forceExit = setTimeout(() => process.exit(1), 8000);
  forceExit.unref();
  server.close(async () => {
    try {
      await getDbPool().end();
    } catch (error) {
      console.error("[process] error closing db pool", error);
    }
    process.exit(0);
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
