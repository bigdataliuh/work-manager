import "dotenv/config";
import fsPromises from "node:fs/promises";
import path from "node:path";
import cors from "cors";
import express from "express";

import {
  SESSION_COOKIE,
  authenticateUser,
  bootstrapAdminUser,
  canAccessTeamOverview,
  canAccessUserWorkspace,
  canManageUserAccount,
  changeOwnPassword,
  createSession,
  createUser,
  deleteSession,
  deleteUser,
  ensureAuthSchema,
  getClearSessionCookieOptions,
  getHierarchyRank,
  getSessionCookieOptions,
  getUserById,
  getUserBySessionToken,
  isRootAdmin,
  isSuperAdmin,
  listActiveUsers,
  listUsers,
  listVisibleUsers,
  presentUserForActor,
  readSessionCookie,
  resetUserPassword,
  resolveAllowedDepartmentIds,
  updateUser
} from "./auth-repository.js";
import { diffIsoDays, isValidIsoDay } from "./date-utils.js";
import {
  aiBreakdownTask,
  aiPolishReport,
  aiPolishReportStream,
  aiPolishReportTable,
  ensureAiSchema,
  getAdminAiConfigView,
  getUserAiStatus,
  listProviderModels,
  recordAiUsage,
  saveAiConfig,
  testAiConnection
} from "./ai-service.js";
import {
  deleteAgentConversation,
  executeAgentProposal,
  getAgentConversation,
  listAgentConversations,
  rejectAgentProposal,
  renameAgentConversation,
  runAgentChatStream
} from "./ai-agent.js";
import { ensureActivitySchema, listTaskActivities } from "./activity-repository.js";
import {
  addTaskComment,
  ensureCollabSchema,
  getCollabTaskDetail,
  getProjectBoard,
  joinCollabTaskParticipant,
  listMyCollabTasks,
  listTaskComments,
  verifyCollabTaskAccess
} from "./collab-repository.js";
import { getDbPool } from "./db.js";
import {
  createWebhook,
  deleteWebhook,
  dispatchBlockerDingTalk,
  dispatchMentionDingTalk,
  ensureDingTalkSchema,
  listDingTalkScopeOptions,
  listManageableWebhooks,
  pushReportToWebhook,
  startDingTalkScheduler,
  stopDingTalkScheduler,
  testWebhook,
  updateWebhook
} from "./dingtalk-service.js";
import {
  completeNotificationSourceById,
  completeNotificationSourceByPlan,
  completeNotificationSourceByTask,
  ensureNotificationSchema,
  listNotifications,
  markNotificationsRead
} from "./notification-repository.js";
import {
  canManageProject,
  canViewProject,
  createDepartment,
  createProject,
  deleteDepartment,
  deleteProject,
  ensureOrgSchema,
  getDepartmentSubtreeIds,
  getProjectById,
  listDepartments,
  listVisibleProjects,
  setProjectMembers,
  updateDepartment,
  updateProject
} from "./org-repository.js";
import {
  buildTeamReport,
  ensureSchema,
  getStateHistorySnapshot,
  getStateMeta,
  getStateRecord,
  getTeamOverview,
  listStateHistory,
  migrateLegacyStateToAdmin,
  restoreSingleTaskFromHistory,
  restoreStateFromHistory,
  saveStateRecord,
  validateStatePayload
} from "./state-repository.js";
import { ensureLeadershipSchema, generateLeadershipBrief, getLeadershipDashboard } from "./leadership-repository.js";
import {
  getAdminKbConfigView,
  saveKbConfig,
  testKbConnection
} from "./bailian-kb-client.js";
import { parseMultipartKbUpload } from "./kb-multipart.js";
import { extractKbPlainTextForAi, getKbPreviewKind, isStructuredPreviewKind } from "./kb-office-preview.js";
import {
  KB_MAX_FILE_BYTES,
  archiveKbDocument,
  checkDuplicateKbDocumentForActor,
  createKbDocument,
  createKbFolder,
  deleteKbDocument,
  deleteKbFolder,
  ensureKbSchema,
  getKbAnalyticsForActor,
  getKbDocumentStructuredPreviewForActor,
  listKbFoldersForActor,
  listKbOverviewAndDocs,
  markKbDocumentReviewed,
  readKbDocumentFileForActor,
  recordKbDocumentAccess,
  renameKbFolder,
  replaceKbDocumentVersion,
  resolveKbTempDir,
  restoreKbDocument,
  retryKbDocumentIndex,
  searchKnowledgeBaseForActor,
  startKbIndexPoller,
  stopKbIndexPoller,
  transferUserKbAssets,
  updateKbDocument
} from "./kb-repository.js";
import {
  createAssignedTaskRelational,
  createProjectTaskRelational,
  ensureTaskSchema,
  getAnalyticsOverview,
  migrateJsonWorkspacesToRelational,
  patchTaskRelational,
  saveTaskDayPlansRelational
} from "./task-repository.js";

const app = express();
const port = Number(process.env.PORT || 8787);

app.disable("x-powered-by");
app.set("trust proxy", "loopback");

// Production is same-origin (/api behind Nginx), so CORS is only enabled when explicitly configured.
const configuredCorsOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(",").map((item) => item.trim()).filter(Boolean)
  : [];
if (configuredCorsOrigins.length) {
  app.use(cors({ origin: configuredCorsOrigins, credentials: true }));
}
app.use(express.json({ limit: "2mb" }));

// CSRF protection for cookie-authenticated state-changing requests (blocks cross-origin & sibling-subdomain form POSTs)
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const FORM_CONTENT_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"];
const configuredPublicOrigin = (() => {
  try {
    return process.env.PUBLIC_APP_URL ? new URL(process.env.PUBLIC_APP_URL).origin : "";
  } catch {
    return "";
  }
})();

app.use("/api", (request, response, next) => {
  if (SAFE_HTTP_METHODS.has(request.method)) {
    next();
    return;
  }

  const secFetchSite = String(request.headers["sec-fetch-site"] || "").toLowerCase();
  if (secFetchSite === "cross-site") {
    response.status(403).json({ message: "Cross-site request blocked.", code: "CSRF_REJECTED" });
    return;
  }

  const expectedHost = String(request.headers["x-forwarded-host"] || request.headers.host || "").split(",")[0].trim().toLowerCase();
  const allowedOrigins = new Set(configuredCorsOrigins);
  if (configuredPublicOrigin) allowedOrigins.add(configuredPublicOrigin);

  const isTrustedOrigin = (rawOrigin) => {
    if (!rawOrigin) return false;
    if (allowedOrigins.has(rawOrigin)) return true;
    try {
      const parsed = new URL(rawOrigin);
      return Boolean(expectedHost && parsed.host.toLowerCase() === expectedHost);
    } catch {
      return false;
    }
  };

  const originHeader = String(request.headers.origin || "").trim();
  if (originHeader) {
    if (!isTrustedOrigin(originHeader)) {
      response.status(403).json({ message: "Untrusted request origin.", code: "CSRF_REJECTED" });
      return;
    }
  } else {
    const refererHeader = String(request.headers.referer || "").trim();
    if (refererHeader) {
      try {
        if (!isTrustedOrigin(new URL(refererHeader).origin)) {
          response.status(403).json({ message: "Untrusted request referer.", code: "CSRF_REJECTED" });
          return;
        }
      } catch {
        response.status(403).json({ message: "Invalid referer header.", code: "CSRF_REJECTED" });
        return;
      }
    }
  }

  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  const hasCustomHeader = Boolean(request.headers["x-requested-with"]);
  if (!hasCustomHeader && FORM_CONTENT_TYPES.some((t) => contentType.startsWith(t))) {
    response.status(403).json({ message: "Form-encoded API mutations require X-Requested-With header.", code: "CSRF_REJECTED" });
    return;
  }

  next();
});

function sendLogin(response, user) {
  response.json({ user: presentUserForActor(user, user) });
}

// In-memory brute-force protection for login & password change (single process). Nginx adds a per-IP rate limit on top.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = { pair: 8, user: 25, ip: 45, pw: 8 };
const MAX_FAILURE_MAP_SIZE = 10000;
const loginFailures = new Map();

function loginKeys(request, username) {
  const ip = request.ip || "unknown";
  const safeUser = String(username || "").trim().toLowerCase().slice(0, 64);
  return [`pair:${ip}:${safeUser}`, `ip:${ip}`, `user:${safeUser}`];
}

function getFailureLimitForKey(key) {
  if (key.startsWith("pair:")) return LOGIN_MAX_FAILURES.pair;
  if (key.startsWith("ip:")) return LOGIN_MAX_FAILURES.ip;
  if (key.startsWith("pw:")) return LOGIN_MAX_FAILURES.pw;
  return LOGIN_MAX_FAILURES.user;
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
    return entry.count >= getFailureLimitForKey(key);
  });
}

function recordLoginFailure(keys) {
  const now = Date.now();
  for (const key of keys) {
    const entry = loginFailures.get(key);
    if (!entry || now - entry.first > LOGIN_WINDOW_MS) loginFailures.set(key, { count: 1, first: now });
    else entry.count += 1;
  }
  if (loginFailures.size > MAX_FAILURE_MAP_SIZE) {
    for (const [key, entry] of loginFailures) {
      if (now - entry.first > LOGIN_WINDOW_MS) loginFailures.delete(key);
    }
    // Hard cap FIFO eviction prevents unbounded memory growth under random-username floods
    while (loginFailures.size > MAX_FAILURE_MAP_SIZE) {
      const oldestKey = loginFailures.keys().next().value;
      if (oldestKey === undefined) break;
      loginFailures.delete(oldestKey);
    }
  }
}

async function requireSession(request, response, next) {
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

async function requireAuth(request, response, next) {
  await requireSession(request, response, (err) => {
    if (err) { next(err); return; }
    if (request.user?.mustChangePassword) {
      response.status(403).json({
        message: "首次登录请先修改初始密码后再使用系统。",
        code: "PASSWORD_CHANGE_REQUIRED"
      });
      return;
    }
    next();
  });
}

function requireAdmin(request, response, next) {
  if (request.user?.role !== "admin") {
    response.status(403).json({ message: "Admin permission required." });
    return;
  }
  next();
}

function requireSuperAdmin(request, response, next) {
  if (!isSuperAdmin(request.user)) {
    response.status(403).json({ message: "Super admin permission required." });
    return;
  }
  next();
}

function requireTeamManager(request, response, next) {
  if (!canAccessTeamOverview(request.user)) {
    response.status(403).json({ message: "Manager permission required." });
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

  const allowedDeptIds = await resolveAllowedDepartmentIds(request.user);
  if (!canAccessUserWorkspace(request.user, target, { allowedDeptIds })) {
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

  const allowedDeptIds = await resolveAllowedDepartmentIds(request.user);
  if (!canManageUserAccount(request.user, target, { allowedDeptIds })) {
    response.status(403).json({ message: "Cannot manage this user." });
    return null;
  }

  return target;
}

async function normalizeCreateUserBody(actor, body = {}) {
  const normalizedRole = body.role === "admin" ? "admin" : "user";
  if (normalizedRole === "admin" && !isSuperAdmin(actor)) {
    throw Object.assign(new Error("Only admin can create administrator accounts."), { code: "ADMIN_LEVEL_REQUIRED" });
  }

  let departmentId = body.departmentId;
  if (!isSuperAdmin(actor) && actor.departmentId) {
    const allowed = await resolveAllowedDepartmentIds(actor);
    const requested = departmentId ? Number(departmentId) : Number(actor.departmentId);
    if (!allowed || !allowed.has(requested)) {
      throw Object.assign(new Error("只能在所负责部门范围内创建账号"), { code: "ADMIN_LEVEL_REQUIRED" });
    }
    departmentId = requested;
  }

  const nextIsSuper = isSuperAdmin(actor)
    ? Boolean(body.isSuperAdmin || (normalizedRole === "admin" && Number(body.adminLevel) === 1))
    : false;
  const nextJobTitle = body.jobTitle !== undefined ? String(body.jobTitle || "").trim() : "";

  // Prevent lower-ranked super admins from minting accounts with equal or higher hierarchy rank (e.g. 总经理 creating 董事长)
  if (!isRootAdmin(actor)) {
    const candidateRank = getHierarchyRank({
      role: normalizedRole,
      isSuperAdmin: nextIsSuper,
      departmentId: departmentId || null,
      deptRole: isSuperAdmin(actor) ? body.deptRole : "member",
      jobTitle: nextJobTitle
    });
    if (nextIsSuper || candidateRank <= getHierarchyRank(actor)) {
      if (nextIsSuper || (isSuperAdmin(actor) && candidateRank <= getHierarchyRank(actor))) {
        throw Object.assign(new Error("不能创建职级高于或等于自身的超级管理员账号"), { code: "ADMIN_LEVEL_REQUIRED" });
      }
    }
  }

  return {
    ...body,
    role: normalizedRole,
    adminLevel: isSuperAdmin(actor) ? body.adminLevel : undefined,
    isSuperAdmin: nextIsSuper,
    allowShortInitialPassword: true,
    mustChangePassword: isRootAdmin(actor) && body.mustChangePassword === false ? false : true,
    departmentId,
    deptRole: isSuperAdmin(actor) ? body.deptRole : "member",
    jobTitle: nextJobTitle
  };
}

async function normalizeUpdateUserBody(actor, body = {}, target = null) {
  if (!isSuperAdmin(actor) && (body.role === "admin" || body.adminLevel !== undefined || body.deptRole === "manager")) {
    throw Object.assign(new Error("Only super admin can change administrator or manager permissions."), { code: "ADMIN_LEVEL_REQUIRED" });
  }

  let departmentId = body.departmentId;
  if (!isSuperAdmin(actor) && actor.departmentId && departmentId !== undefined) {
    const allowed = await resolveAllowedDepartmentIds(actor);
    const requested = departmentId ? Number(departmentId) : null;
    if (!requested || !allowed || !allowed.has(requested)) {
      throw Object.assign(new Error("不能将成员调出你负责的部门范围"), { code: "ADMIN_LEVEL_REQUIRED" });
    }
    departmentId = requested;
  }

  const nextJobTitle = body.jobTitle !== undefined ? String(body.jobTitle || "").trim() : undefined;
  const nextSuper = isSuperAdmin(actor) && body.isSuperAdmin !== undefined ? Boolean(body.isSuperAdmin) : undefined;
  if (!isRootAdmin(actor) && (nextSuper === true || nextJobTitle !== undefined)) {
    const projected = {
      role: body.role ?? target?.role ?? "user",
      isSuperAdmin: nextSuper ?? target?.isSuperAdmin ?? false,
      departmentId: departmentId !== undefined ? departmentId : target?.departmentId,
      deptRole: body.deptRole ?? target?.deptRole ?? "member",
      jobTitle: nextJobTitle !== undefined ? nextJobTitle : (target?.jobTitle || "")
    };
    if (nextSuper === true || getHierarchyRank(projected) <= getHierarchyRank(actor)) {
      throw Object.assign(new Error("不能将账号职级提升至高于或等于自身"), { code: "ADMIN_LEVEL_REQUIRED" });
    }
  }

  return {
    ...body,
    adminLevel: isSuperAdmin(actor) ? body.adminLevel : undefined,
    isSuperAdmin: isRootAdmin(actor) ? body.isSuperAdmin : undefined,
    departmentId,
    deptRole: isSuperAdmin(actor) ? body.deptRole : undefined,
    jobTitle: nextJobTitle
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
  let timeoutId;
  try {
    await Promise.race([
      getDbPool().query("SELECT 1"),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("db timeout")), 3000);
      })
    ]);
    response.json({ ok: true, db: "ok", time: new Date().toISOString() });
  } catch (error) {
    console.error("[health] database check failed", error?.message || error);
    response.status(503).json({ ok: false, db: "unavailable" });
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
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

    keys.filter((key) => key.startsWith("user:") || key.startsWith("pair:")).forEach((key) => loginFailures.delete(key));
    const session = await createSession(user.id);
    response.cookie(SESSION_COOKIE, session.token, getSessionCookieOptions());
    sendLogin(response, user);
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/logout", requireSession, async (request, response, next) => {
  try {
    await deleteSession(request.sessionToken);
    response.clearCookie(SESSION_COOKIE, getClearSessionCookieOptions());
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/auth/me", requireSession, async (request, response) => {
  sendLogin(response, request.user);
});

app.post("/api/auth/password", requireSession, async (request, response, next) => {
  const pwKeys = [`pw:${request.user.id}`];
  try {
    if (isLoginBlocked(pwKeys)) {
      response.status(429).json({ message: "密码验证错误次数过多，请 15 分钟后再试。" });
      return;
    }
    const { currentPassword, newPassword } = request.body || {};
    const changed = await changeOwnPassword(request.user.id, currentPassword, newPassword, request.sessionToken);
    loginFailures.delete(pwKeys[0]);
    if (changed?.newSessionToken) {
      response.cookie(SESSION_COOKIE, changed.newSessionToken, getSessionCookieOptions());
    }
    const refreshed = await getUserById(request.user.id);
    console.warn(`[audit] password changed user=${request.user.id}`);
    response.json({ ok: true, user: presentUserForActor(refreshed, refreshed) });
  } catch (error) {
    if (error?.code === "INVALID_CURRENT_PASSWORD") {
      recordLoginFailure(pwKeys);
    }
    if (["INVALID_PASSWORD", "WEAK_PASSWORD", "SAME_PASSWORD", "INVALID_CURRENT_PASSWORD"].includes(error?.code)) {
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
    const record = await getStateRecord(userId, request.user);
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
    const saved = await saveStateRecord(userId, state, baseRevision, { actorUserId: request.user.id, actor: request.user });

    // Fire-and-forget real-time DingTalk notifications (never blocks save response)
    const { events, ...publicSaved } = saved;
    if (events?.createdMentions?.length) {
      dispatchMentionDingTalk({ actorUser: request.user, mentions: events.createdMentions }).catch(() => {});
    }
    if (events?.newlyBlocked?.length) {
      const workspaceOwner = userId === request.user.id ? request.user : await getUserById(userId).catch(() => null);
      dispatchBlockerDingTalk({ actorUser: request.user, workspaceUser: workspaceOwner, tasks: events.newlyBlocked }).catch(() => {});
    }

    response.json(publicSaved);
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

// ---- Cloud Version History (Super-Admin Disaster Recovery + Immediate 1-Step Undo) ----

app.get("/api/state/history", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const userId = await resolveStateUserId(request, response);
    if (!userId) return;
    const history = await listStateHistory(userId, request.query.limit, request.user);
    response.json({ history });
  } catch (error) {
    next(error);
  }
});

app.get("/api/state/history/:revision", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const userId = await resolveStateUserId(request, response);
    if (!userId) return;
    const snapshot = await getStateHistorySnapshot(userId, request.params.revision, request.user);
    response.json(snapshot);
  } catch (error) {
    if (["INVALID_REVISION", "HISTORY_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "HISTORY_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.post("/api/state/history/:revision/restore", requireAuth, async (request, response, next) => {
  try {
    const userId = await resolveStateUserId(request, response);
    if (!userId) return;
    if (!isSuperAdmin(request.user)) {
      const targetRev = Number(request.params.revision);
      const currentMeta = await getStateMeta(userId);
      const updatedMs = currentMeta?.updatedAt ? new Date(currentMeta.updatedAt).getTime() : 0;
      const withinUndoWindow = updatedMs > 0 && (Date.now() - updatedMs) <= 10 * 60 * 1000;
      const isOwnImmediateUndo =
        Number(userId) === Number(request.user.id) &&
        Number.isInteger(targetRev) &&
        targetRev > 0 &&
        Number(currentMeta?.revision) === targetRev + 1 &&
        withinUndoWindow;
      if (!isOwnImmediateUndo) {
        response.status(403).json({ message: "历史快照回滚仅限超级管理员用于数据容灾" });
        return;
      }
    }
    const restored = await restoreStateFromHistory(userId, request.params.revision, {
      actorUserId: request.user.id,
      actor: request.user
    });
    const { events: _events, ...publicRestored } = restored;
    console.warn(`[audit] user=${request.user.id} restored workspace=${userId} from revision=${request.params.revision}`);
    response.json(publicRestored);
  } catch (error) {
    if (error?.code === "REVISION_CONFLICT") {
      response.status(409).json({ message: "并发写入冲突，请稍后重试", ...error.latest });
      return;
    }
    if (["INVALID_REVISION", "HISTORY_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "HISTORY_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.post("/api/state/history/:revision/restore-task", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const userId = await resolveStateUserId(request, response);
    if (!userId) return;
    const taskId = String(request.body?.taskId || "").trim();
    const bucket = request.body?.bucket === "archivedTasks" ? "archivedTasks" : (request.body?.bucket === "tasks" ? "tasks" : "");
    const restored = await restoreSingleTaskFromHistory(userId, request.params.revision, taskId, {
      bucket,
      actorUserId: request.user.id,
      actor: request.user
    });
    const { events: _events, ...publicRestored } = restored;
    console.warn(`[audit] user=${request.user.id} restored single task=${taskId} workspace=${userId} from revision=${request.params.revision}`);
    response.json(publicRestored);
  } catch (error) {
    if (error?.code === "REVISION_CONFLICT" || error?.code === "TASK_ALREADY_EXISTS") {
      response.status(409).json({ message: error.message, code: error.code });
      return;
    }
    if (["INVALID_REVISION", "INVALID_TASK"].includes(error?.code)) {
      response.status(400).json({ message: error.message, code: error.code });
      return;
    }
    if (["HISTORY_NOT_FOUND", "TASK_NOT_FOUND_IN_HISTORY"].includes(error?.code)) {
      response.status(404).json({ message: error.message, code: error.code });
      return;
    }
    next(error);
  }
});

app.get("/api/users", requireAuth, async (request, response, next) => {
  try {
    response.json({ users: await listActiveUsers(request.user) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/notifications", requireAuth, async (request, response, next) => {
  try {
    response.json(await listNotifications(request.user.id, {
      limit: request.query.limit,
      offset: request.query.offset,
      actor: request.user
    }));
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

app.get("/api/admin/users", requireAuth, requireTeamManager, async (request, response, next) => {
  try {
    const [users, allowedDeptIds] = await Promise.all([
      listVisibleUsers(request.user),
      resolveAllowedDepartmentIds(request.user)
    ]);
    response.json({
      users: users.map((user) => ({
        ...presentUserForActor(request.user, user),
        canManage: canManageUserAccount(request.user, user, { allowedDeptIds })
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/team/overview", requireAuth, requireTeamManager, async (request, response, next) => {
  try {
    let visible = await listVisibleUsers(request.user);
    const deptFilter = Number(request.query.departmentId || 0);
    if (Number.isInteger(deptFilter) && deptFilter > 0) {
      const subtree = await getDepartmentSubtreeIds(deptFilter);
      visible = visible.filter((user) => user.departmentId && subtree.has(Number(user.departmentId)));
    }
    const activeUsers = visible
      .filter((user) => user.isActive && !isRootAdmin(user))
      .map((user) => presentUserForActor(request.user, user));
    const todayKey = isValidIsoDay(request.query.today) ? String(request.query.today) : "";
    const rawWeekStart = isValidIsoDay(request.query.weekStart) ? String(request.query.weekStart) : "";
    const rawWeekEnd = isValidIsoDay(request.query.weekEnd) ? String(request.query.weekEnd) : "";
    if ((rawWeekStart && !rawWeekEnd) || (!rawWeekStart && rawWeekEnd)) {
      response.status(400).json({ message: "团队总览的周期起止日期需成对提供" });
      return;
    }
    const weekStart = rawWeekStart;
    const weekEnd = rawWeekEnd;
    if (weekStart && weekEnd) {
      const span = diffIsoDays(weekStart, weekEnd);
      if (span < 0 || span > 14) {
        response.status(400).json({ message: "团队总览周期跨度不能超过 14 天且开始日期不能晚于结束日期" });
        return;
      }
    }
    const members = await getTeamOverview(activeUsers, { todayKey, weekStart, weekEnd });
    response.json({ members });
  } catch (error) {
    next(error);
  }
});

// ---- Department / Company / Cross-department Project Summary Reports ----

app.get("/api/team/report", requireAuth, async (request, response, next) => {
  try {
    const scope = String(request.query.scope || "department");
    const mode = ["daily", "weekly", "monthly"].includes(request.query.mode) ? request.query.mode : "weekly";
    const groupBy = request.query.groupBy === "category" ? "category" : "member";
    const format = ["chat", "formal", "compact", "markdown"].includes(request.query.format) ? request.query.format : "chat";
    const includeUpcoming = request.query.includeUpcoming !== "false";
    const includeRisks = request.query.includeRisks !== "false";
    const dayKey = isValidIsoDay(request.query.dayKey) ? String(request.query.dayKey) : "";
    const weekStart = isValidIsoDay(request.query.weekStart) ? String(request.query.weekStart) : "";
    const weekEnd = isValidIsoDay(request.query.weekEnd) ? String(request.query.weekEnd) : "";
    const monthStart = isValidIsoDay(request.query.monthStart) ? String(request.query.monthStart) : "";
    const monthEnd = isValidIsoDay(request.query.monthEnd) ? String(request.query.monthEnd) : "";

    // Enforce bounded date spans (including rejecting one-sided or inverted ranges) to prevent unbounded scans
    if (mode === "weekly") {
      if ((weekStart && !weekEnd) || (!weekStart && weekEnd)) {
        response.status(400).json({ message: "周报统计区间起止日期需成对提供" });
        return;
      }
      if (weekStart && weekEnd) {
        const span = diffIsoDays(weekStart, weekEnd);
        if (span < 0 || span > 14) {
          response.status(400).json({ message: "周报统计区间不能超过 14 天且开始日期不能晚于结束日期" });
          return;
        }
      }
    }
    if (mode === "monthly") {
      if ((monthStart && !monthEnd) || (!monthStart && monthEnd)) {
        response.status(400).json({ message: "月报统计区间起止日期需成对提供" });
        return;
      }
      if (monthStart && monthEnd) {
        const span = diffIsoDays(monthStart, monthEnd);
        if (span < 0 || span > 45) {
          response.status(400).json({ message: "月报统计区间不能超过 45 天且开始日期不能晚于结束日期" });
          return;
        }
      }
    }

    if (scope === "project") {
      const projectId = Number(request.query.projectId || 0);
      if (!(await canViewProject(request.user, projectId))) {
        response.status(403).json({ message: "你不是该项目组成员，无权生成项目汇总" });
        return;
      }
      const project = await getProjectById(projectId, request.user);
      if (!project) {
        response.status(404).json({ message: "项目组不存在" });
        return;
      }
      const memberSet = new Set((project.members || []).map((m) => Number(m.userId)));
      const allUsers = (await listUsers())
        .filter((u) => u.isActive && !isRootAdmin(u) && memberSet.has(u.id))
        .map((u) => presentUserForActor(request.user, u));
      const report = await buildTeamReport({
        users: allUsers,
        scopeLabel: `项目组「${project.name}」`,
        projectId: project.id,
        mode,
        dayKey,
        weekStart,
        weekEnd,
        monthStart,
        monthEnd,
        groupBy,
        format,
        includeUpcoming,
        includeRisks
      });
      response.json(report);
      return;
    }

    if (!canAccessTeamOverview(request.user)) {
      response.status(403).json({ message: "仅部门负责人或管理员可生成部门/团队汇总" });
      return;
    }

    let visible = (await listVisibleUsers(request.user))
      .filter((u) => u.isActive && !isRootAdmin(u))
      .map((u) => presentUserForActor(request.user, u));
    let scopeLabel = isSuperAdmin(request.user) ? "全公司" : (request.user.departmentName || "本部门");
    const deptId = Number(request.query.departmentId || 0);
    if (Number.isInteger(deptId) && deptId > 0) {
      const allowedDeptIds = await resolveAllowedDepartmentIds(request.user);
      if (allowedDeptIds && !allowedDeptIds.has(deptId)) {
        response.status(403).json({ message: "无权查看该部门的工作汇总" });
        return;
      }
      const subtree = await getDepartmentSubtreeIds(deptId);
      visible = visible.filter((u) => u.departmentId && subtree.has(Number(u.departmentId)));
      const depts = await listDepartments();
      const matched = depts.find((d) => d.id === deptId);
      if (matched) scopeLabel = matched.name;
    }

    const report = await buildTeamReport({
      users: visible,
      scopeLabel,
      projectId: null,
      mode,
      dayKey,
      weekStart,
      weekEnd,
      monthStart,
      monthEnd,
      groupBy,
      format,
      includeUpcoming,
      includeRisks
    });
    response.json(report);
  } catch (error) {
    next(error);
  }
});

// ---- Departments ----

app.get("/api/departments", requireAuth, async (_request, response, next) => {
  try {
    response.json({ departments: await listDepartments() });
  } catch (error) {
    next(error);
  }
});

app.post("/api/departments", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const department = await createDepartment(request.body || {});
    console.warn(`[audit] admin=${request.user.id} created department=${department.id} name=${JSON.stringify(department.name)}`);
    response.status(201).json({ department });
  } catch (error) {
    if (["INVALID_DEPARTMENT", "DEPARTMENT_EXISTS"].includes(error?.code)) {
      response.status(400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.patch("/api/departments/:id", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const department = await updateDepartment(request.params.id, request.body || {});
    response.json({ department });
  } catch (error) {
    if (["INVALID_DEPARTMENT", "DEPARTMENT_EXISTS", "DEPARTMENT_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "DEPARTMENT_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.delete("/api/departments/:id", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const removed = await deleteDepartment(request.params.id);
    console.warn(`[audit] admin=${request.user.id} deleted department=${removed.id}`);
    response.json(removed);
  } catch (error) {
    if (["INVALID_DEPARTMENT", "DEPARTMENT_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "DEPARTMENT_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

// ---- Cross-department Projects ----

app.get("/api/projects", requireAuth, async (request, response, next) => {
  try {
    const targetUserId = await resolveStateUserId(request, response);
    if (!targetUserId) return;
    if (targetUserId === request.user.id) {
      response.json({ projects: await listVisibleProjects(request.user) });
      return;
    }
    const targetUser = await getUserById(targetUserId);
    response.json({ projects: await listVisibleProjects(request.user, { targetUser }) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/projects", requireAuth, requireTeamManager, async (request, response, next) => {
  try {
    const project = await createProject(request.user, request.body || {});
    console.warn(`[audit] user=${request.user.id} created project=${project.id} name=${JSON.stringify(project.name)}`);
    response.status(201).json({ project });
  } catch (error) {
    if (error?.code === "INVALID_PROJECT") {
      response.status(400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.patch("/api/projects/:id", requireAuth, async (request, response, next) => {
  try {
    if (!(await canManageProject(request.user, request.params.id))) {
      response.status(403).json({ message: "仅项目负责人或超管可编辑项目信息" });
      return;
    }
    const project = await updateProject(request.params.id, request.body || {}, request.user);
    response.json({ project });
  } catch (error) {
    if (["INVALID_PROJECT", "PROJECT_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "PROJECT_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.put("/api/projects/:id/members", requireAuth, async (request, response, next) => {
  try {
    if (!(await canManageProject(request.user, request.params.id))) {
      response.status(403).json({ message: "仅项目负责人或超管可管理项目成员" });
      return;
    }
    const project = await setProjectMembers(request.params.id, request.body?.members, request.user);
    response.json({ project });
  } catch (error) {
    if (["INVALID_PROJECT", "PROJECT_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "PROJECT_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.delete("/api/projects/:id", requireAuth, async (request, response, next) => {
  try {
    if (!(await canManageProject(request.user, request.params.id))) {
      response.status(403).json({ message: "仅项目负责人或超管可删除项目组" });
      return;
    }
    const removed = await deleteProject(request.params.id);
    console.warn(`[audit] user=${request.user.id} deleted project=${removed.id}`);
    response.json(removed);
  } catch (error) {
    if (["INVALID_PROJECT", "PROJECT_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "PROJECT_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

app.get("/api/projects/:id/board", requireAuth, async (request, response, next) => {
  try {
    const projectId = Number(request.params.id);
    if (!(await canViewProject(request.user, projectId))) {
      response.status(403).json({ message: "你不是该项目组成员，无权查看项目看板" });
      return;
    }
    const project = await getProjectById(projectId, request.user);
    if (!project) {
      response.status(404).json({ message: "项目组不存在" });
      return;
    }
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    const todayKey = datePattern.test(String(request.query.today || "")) ? String(request.query.today) : "";
    const weekStart = datePattern.test(String(request.query.weekStart || "")) ? String(request.query.weekStart) : "";
    const weekEnd = datePattern.test(String(request.query.weekEnd || "")) ? String(request.query.weekEnd) : "";
    const board = await getProjectBoard(project, { todayKey, weekStart, weekEnd, actor: request.user });
    response.json(board);
  } catch (error) {
    next(error);
  }
});

app.post("/api/projects/:id/tasks", requireAuth, async (request, response, next) => {
  try {
    const projectId = Number(request.params.id);
    if (!(await canViewProject(request.user, projectId))) {
      response.status(403).json({ message: "你不是该项目组成员，无权在此项目下新建任务" });
      return;
    }
    const result = await createProjectTaskRelational({
      actor: request.user,
      projectId,
      payload: request.body || {}
    });
    if (result.events?.createdMentions?.length) {
      dispatchMentionDingTalk({ actorUser: request.user, mentions: result.events.createdMentions, projectId }).catch(() => {});
    }
    if (result.events?.newlyBlocked?.length) {
      const wsOwner = result.workspaceUserId === request.user.id
        ? request.user
        : await getUserById(result.workspaceUserId).catch(() => request.user);
      dispatchBlockerDingTalk({ actorUser: request.user, workspaceUser: wsOwner, tasks: result.events.newlyBlocked }).catch(() => {});
    }
    response.status(201).json({ task: result.task, workspaceUserId: result.workspaceUserId, revision: result.revision });
  } catch (error) {
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (["INVALID_TASK", "PROJECT_NOT_FOUND"].includes(error?.code)) {
      response.status(error.code === "PROJECT_NOT_FOUND" ? 404 : 400).json({ message: error.message });
      return;
    }
    next(error);
  }
});

// ---- Task-Level Relational Co-Editing (Per-Task Optimistic Concurrency) ----

app.patch("/api/tasks/:workspaceUserId/:taskId", requireAuth, async (request, response, next) => {
  try {
    const access = await verifyCollabTaskAccess(request.user, request.params.workspaceUserId, request.params.taskId);
    if (!access.canCoEdit) {
      response.status(403).json({ message: "仅工作台成员或同项目组成员可直接协作编辑该任务" });
      return;
    }
    const { baseVersion, ...patch } = request.body || {};
    const result = await patchTaskRelational({
      workspaceUserId: access.workspaceUser.id,
      taskId: request.params.taskId,
      patch,
      baseVersion: baseVersion === undefined ? null : baseVersion,
      actorUserId: request.user.id,
      allowProjectChange: access.canEditWorkspace,
      actor: request.user
    });
    if (result.events?.createdMentions?.length) {
      dispatchMentionDingTalk({
        actorUser: request.user,
        mentions: result.events.createdMentions,
        projectId: result.task?.projectId || null
      }).catch(() => {});
    }
    if (result.events?.newlyBlocked?.length) {
      const wsOwner = access.workspaceUser.id === request.user.id
        ? request.user
        : await getUserById(access.workspaceUser.id).catch(() => access.workspaceUser);
      dispatchBlockerDingTalk({
        actorUser: request.user,
        workspaceUser: wsOwner,
        tasks: result.events.newlyBlocked
      }).catch(() => {});
    }
    const activities = await listTaskActivities(access.workspaceUser.id, access.task.id, request.user);
    response.json({ task: result.task, archived: result.archived, revision: result.revision, activities });
  } catch (error) {
    if (error?.code === "TASK_CONFLICT") {
      response.status(409).json({ message: error.message, code: error.code, latestTask: error.latestTask });
      return;
    }
    if (["INVALID_TARGET", "INVALID_TASK"].includes(error?.code)) { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

app.put("/api/tasks/:workspaceUserId/:taskId/plans/:day", requireAuth, async (request, response, next) => {
  try {
    const access = await verifyCollabTaskAccess(request.user, request.params.workspaceUserId, request.params.taskId);
    if (!access.canCoEdit) {
      response.status(403).json({ message: "仅工作台成员或同项目组成员可直接协作编辑排期" });
      return;
    }
    const { items = [], baseVersion = null } = request.body || {};
    const result = await saveTaskDayPlansRelational({
      workspaceUserId: access.workspaceUser.id,
      taskId: request.params.taskId,
      day: request.params.day,
      items,
      baseVersion,
      actorUserId: request.user.id,
      actor: request.user
    });
    if (result.events?.createdMentions?.length) {
      dispatchMentionDingTalk({
        actorUser: request.user,
        mentions: result.events.createdMentions,
        projectId: result.task?.projectId || null
      }).catch(() => {});
    }
    const activities = await listTaskActivities(access.workspaceUser.id, access.task.id, request.user);
    response.json({ task: result.task, day: result.day, items: result.items, revision: result.revision, activities });
  } catch (error) {
    if (error?.code === "TASK_CONFLICT") {
      response.status(409).json({ message: error.message, code: error.code, latestTask: error.latestTask });
      return;
    }
    if (["INVALID_TARGET", "INVALID_DAY", "INVALID_TASK"].includes(error?.code)) { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

// ---- Pure SQL BI Analytics Overview (Org / Department / Project Scoped) ----

app.get("/api/analytics/overview", requireAuth, async (request, response, next) => {
  try {
    const rawProjectId = request.query.projectId ? Number(request.query.projectId) : null;
    const projectIdParam = Number.isInteger(rawProjectId) && rawProjectId > 0 && rawProjectId <= 4294967295 ? rawProjectId : null;
    const rawDept = String(request.query.departmentId || "").trim();
    const rawDeptNum = rawDept && rawDept !== "unassigned" ? Number(rawDept) : null;
    const deptIdParam = Number.isInteger(rawDeptNum) && rawDeptNum > 0 && rawDeptNum <= 4294967295 ? rawDeptNum : null;
    const days = Number(request.query.days || 14);
    const todayKey = isValidIsoDay(request.query.today) ? String(request.query.today) : "";

    let scopedUsers = [];
    let scopeLabel = isSuperAdmin(request.user) ? "全公司" : (request.user.departmentName || "本部门");
    if (projectIdParam) {
      if (!(await canViewProject(request.user, projectIdParam))) {
        response.status(403).json({ message: "你不是该项目组成员，无权查看项目数据统计" });
        return;
      }
      const project = await getProjectById(projectIdParam, request.user);
      if (!project) {
        response.status(404).json({ message: "项目组不存在" });
        return;
      }
      scopeLabel = `项目组「${project.name}」`;
      const allActive = (await listUsers()).filter((u) => u.isActive && !isRootAdmin(u));
      // Use project_members consistently across Board, Report, and Analytics
      const memberSet = new Set((project.members || []).map((m) => Number(m.userId)));
      scopedUsers = allActive.filter((u) => memberSet.has(u.id));
    } else {
      if (!canAccessTeamOverview(request.user)) {
        response.status(403).json({ message: "仅部门负责人或管理员可查看团队数据看板" });
        return;
      }
      const visible = (await listVisibleUsers(request.user)).filter((u) => u.isActive && !isRootAdmin(u));
      if (rawDept === "unassigned") {
        scopedUsers = visible.filter((u) => !u.departmentId);
        scopeLabel = "管理层 / 未分配部门";
      } else if (deptIdParam && Number.isInteger(deptIdParam) && deptIdParam > 0) {
        const subtree = await getDepartmentSubtreeIds(deptIdParam);
        scopedUsers = visible.filter((u) => u.departmentId && subtree.has(Number(u.departmentId)));
        const depts = await listDepartments();
        const found = depts.find((d) => d.id === deptIdParam);
        if (found) scopeLabel = found.name;
      } else {
        scopedUsers = visible;
      }
    }

    // Scope projectBreakdown to projects visible to actor (prevents leaking confidential project metadata)
    const visibleProjects = await listVisibleProjects(request.user);
    const visibleProjectIds = visibleProjects.map((p) => Number(p.id));

    const analytics = await getAnalyticsOverview({
      users: scopedUsers,
      projectId: projectIdParam,
      visibleProjectIds,
      todayKey,
      days
    });
    response.json({ ...analytics, scopeLabel });
  } catch (error) {
    next(error);
  }
});

// ---- Leadership Dashboard (Company: Dual-Track Projects + 7 Depts; Department: Holistic + Opt-in Details) ----

async function resolveLeadershipRequestScope(request, rawDeptInput, rawTodayInput) {
  const rawDept = String(rawDeptInput || "").trim();
  const rawDeptNum = rawDept && rawDept !== "unassigned" ? Number(rawDept) : null;
  const deptIdParam = Number.isInteger(rawDeptNum) && rawDeptNum > 0 && rawDeptNum <= 4294967295 ? rawDeptNum : null;
  const todayKey = isValidIsoDay(rawTodayInput) ? String(rawTodayInput) : "";

  const [visibleAll, allDepartments, visibleProjects] = await Promise.all([
    listVisibleUsers(request.user),
    listDepartments(),
    listVisibleProjects(request.user)
  ]);
  const visible = visibleAll.filter((u) => u.isActive && !isRootAdmin(u));
  const visibleProjectIds = visibleProjects.map((p) => Number(p.id));
  const superAdmin = isSuperAdmin(request.user);

  let mode = "department";
  let scopedUsers = visible;
  let scopeLabel = superAdmin ? "全公司" : (request.user.departmentName || "本部门");
  let resolvedDeptId = deptIdParam;

  if (rawDept === "unassigned") {
    mode = "department";
    scopedUsers = visible.filter((u) => !u.departmentId);
    scopeLabel = "管理层 / 未分配部门";
    resolvedDeptId = null;
  } else if (deptIdParam) {
    mode = "department";
    const subtree = await getDepartmentSubtreeIds(deptIdParam);
    scopedUsers = visible.filter((u) => u.departmentId && subtree.has(Number(u.departmentId)));
    const found = allDepartments.find((d) => Number(d.id) === deptIdParam);
    if (found) scopeLabel = found.name;
  } else if (superAdmin) {
    mode = "company";
    scopedUsers = visible;
    scopeLabel = "全公司";
  } else {
    mode = "department";
    scopedUsers = visible;
    resolvedDeptId = request.user.departmentId ? Number(request.user.departmentId) : null;
  }

  return {
    mode,
    todayKey,
    scopedUsers,
    allDepartments,
    visibleProjectIds,
    scopeLabel,
    resolvedDeptId,
    canGoBackToCompany: superAdmin && mode === "department"
  };
}

app.get("/api/analytics/leadership", requireAuth, async (request, response, next) => {
  try {
    if (!canAccessTeamOverview(request.user)) {
      response.status(403).json({ message: "仅部门负责人或管理员可查看领导看板" });
      return;
    }
    const scope = await resolveLeadershipRequestScope(request, request.query.departmentId, request.query.today);
    const payload = await getLeadershipDashboard({
      actor: request.user,
      mode: scope.mode,
      todayKey: scope.todayKey,
      users: scope.scopedUsers,
      departments: scope.allDepartments,
      visibleProjectIds: scope.visibleProjectIds,
      scopeLabel: scope.scopeLabel,
      departmentId: scope.resolvedDeptId,
      canGoBackToCompany: scope.canGoBackToCompany
    });
    response.json(payload);
  } catch (error) {
    next(error);
  }
});

app.post("/api/analytics/leadership/brief", requireAuth, async (request, response, next) => {
  try {
    if (!canAccessTeamOverview(request.user)) {
      response.status(403).json({ message: "仅部门负责人或管理员可刷新驾驶舱简报" });
      return;
    }
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const scope = await resolveLeadershipRequestScope(request, body.departmentId, body.today);
    const result = await generateLeadershipBrief({
      actor: request.user,
      mode: scope.mode,
      todayKey: scope.todayKey,
      users: scope.scopedUsers,
      departments: scope.allDepartments,
      visibleProjectIds: scope.visibleProjectIds,
      scopeLabel: scope.scopeLabel,
      departmentId: scope.resolvedDeptId,
      force: Boolean(body.force)
    });
    response.json(result);
  } catch (error) {
    handleAiError(error, response, next);
  }
});

// ---- Cross-workspace Collaboration Detail & Comments ----

app.get("/api/collab/item", requireAuth, async (request, response, next) => {
  try {
    const detail = await getCollabTaskDetail(request.user, {
      workspaceUserId: request.query.workspaceUserId,
      taskId: request.query.taskId,
      day: request.query.day || null
    });
    response.json(detail);
  } catch (error) {
    if (error?.code === "INVALID_TARGET") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

app.get("/api/collab/my-tasks", requireAuth, async (request, response, next) => {
  try {
    const result = await listMyCollabTasks(request.user, {
      workspaceUserId: request.query.workspaceUserId || null,
      todayKey: isValidIsoDay(request.query.today) ? String(request.query.today) : "",
      weekStart: isValidIsoDay(request.query.weekStart) ? String(request.query.weekStart) : "",
      weekEnd: isValidIsoDay(request.query.weekEnd) ? String(request.query.weekEnd) : ""
    });
    response.json(result);
  } catch (error) {
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    next(error);
  }
});

app.post("/api/collab/item/:workspaceUserId/:taskId/join", requireAuth, async (request, response, next) => {
  try {
    const result = await joinCollabTaskParticipant(request.user, {
      workspaceUserId: request.params.workspaceUserId,
      taskId: request.params.taskId,
      todayKey: isValidIsoDay(request.body?.todayKey) ? String(request.body.todayKey) : "",
      addTodayPlan: Boolean(request.body?.addTodayPlan)
    });
    response.json(result);
  } catch (error) {
    if (error?.code === "INVALID_TARGET" || error?.code === "INVALID_TASK") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

app.post("/api/tasks/assign", requireAuth, async (request, response, next) => {
  try {
    const targetUserId = Number(request.body?.targetUserId || request.body?.assigneeUserId || 0);
    const result = await createAssignedTaskRelational({
      actor: request.user,
      targetUserId,
      payload: request.body?.task || request.body || {},
      todayKey: isValidIsoDay(request.body?.todayKey) ? String(request.body.todayKey) : ""
    });
    if (result.events?.createdMentions?.length) {
      dispatchMentionDingTalk({
        actorUser: request.user,
        mentions: result.events.createdMentions,
        projectId: result.task?.projectId || null
      }).catch(() => {});
    }
    if (result.events?.newlyBlocked?.length) {
      const wsOwner = Number(result.workspaceUserId) === Number(request.user.id)
        ? request.user
        : await getUserById(result.workspaceUserId).catch(() => request.user);
      dispatchBlockerDingTalk({
        actorUser: request.user,
        workspaceUser: wsOwner,
        tasks: result.events.newlyBlocked
      }).catch(() => {});
    }
    response.status(201).json({
      task: result.task,
      workspaceUserId: result.workspaceUserId,
      assigneeName: result.assigneeName,
      revision: result.revision
    });
  } catch (error) {
    if (error?.code === "INVALID_TASK") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    next(error);
  }
});

app.get("/api/tasks/:workspaceUserId/:taskId/comments", requireAuth, async (request, response, next) => {
  try {
    const access = await verifyCollabTaskAccess(request.user, request.params.workspaceUserId, request.params.taskId);
    const [comments, activities] = await Promise.all([
      listTaskComments(access.workspaceUser.id, access.task.id, request.user),
      listTaskActivities(access.workspaceUser.id, access.task.id, request.user)
    ]);
    response.json({ comments, activities });
  } catch (error) {
    if (error?.code === "INVALID_TARGET") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

app.get("/api/tasks/:workspaceUserId/:taskId/activities", requireAuth, async (request, response, next) => {
  try {
    const access = await verifyCollabTaskAccess(request.user, request.params.workspaceUserId, request.params.taskId);
    const activities = await listTaskActivities(access.workspaceUser.id, access.task.id, request.user);
    response.json({ activities });
  } catch (error) {
    if (error?.code === "INVALID_TARGET") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

app.post("/api/tasks/:workspaceUserId/:taskId/comments", requireAuth, async (request, response, next) => {
  try {
    const result = await addTaskComment(request.user, {
      workspaceUserId: request.params.workspaceUserId,
      taskId: request.params.taskId,
      content: request.body?.content
    });
    if (result.createdMentions?.length) {
      dispatchMentionDingTalk({
        actorUser: request.user,
        mentions: result.createdMentions,
        projectId: result.task?.projectId || null
      }).catch(() => {});
    }
    response.status(201).json({ comment: result.comment });
  } catch (error) {
    if (["INVALID_TARGET", "INVALID_COMMENT"].includes(error?.code)) { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

// ---- DingTalk Webhooks ----

app.get("/api/dingtalk/webhooks", requireAuth, async (request, response, next) => {
  try {
    const [webhooks, scopes] = await Promise.all([
      listManageableWebhooks(request.user),
      listDingTalkScopeOptions(request.user)
    ]);
    response.json({ webhooks, scopes });
  } catch (error) {
    next(error);
  }
});

app.post("/api/dingtalk/webhooks", requireAuth, async (request, response, next) => {
  try {
    const webhook = await createWebhook(request.user, request.body || {});
    response.status(201).json({ webhook });
  } catch (error) {
    if (error?.code === "INVALID_WEBHOOK") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    next(error);
  }
});

app.patch("/api/dingtalk/webhooks/:id", requireAuth, async (request, response, next) => {
  try {
    const webhook = await updateWebhook(request.user, request.params.id, request.body || {});
    response.json({ webhook });
  } catch (error) {
    if (error?.code === "INVALID_WEBHOOK") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "WEBHOOK_NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

app.delete("/api/dingtalk/webhooks/:id", requireAuth, async (request, response, next) => {
  try {
    const removed = await deleteWebhook(request.user, request.params.id);
    response.json(removed);
  } catch (error) {
    if (error?.code === "INVALID_WEBHOOK") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "WEBHOOK_NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    next(error);
  }
});

app.post("/api/dingtalk/webhooks/:id/test", requireAuth, async (request, response, next) => {
  try {
    const result = await testWebhook(request.user, request.params.id);
    response.json(result);
  } catch (error) {
    if (error?.code === "INVALID_WEBHOOK") { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "WEBHOOK_NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    if (error?.code === "DINGTALK_SEND_FAILED") { response.status(502).json({ message: error.message }); return; }
    next(error);
  }
});

app.post("/api/dingtalk/push-report", requireAuth, async (request, response, next) => {
  try {
    const result = await pushReportToWebhook(request.user, request.body?.webhookId, {
      title: request.body?.title,
      text: request.body?.text
    });
    response.json(result);
  } catch (error) {
    if (["INVALID_REPORT", "INVALID_WEBHOOK"].includes(error?.code)) { response.status(400).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    if (error?.code === "WEBHOOK_NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    if (error?.code === "DINGTALK_SEND_FAILED") { response.status(502).json({ message: error.message }); return; }
    next(error);
  }
});

// ---- Platform AI Copilot (Alibaba Cloud Bailian / OpenAI-compatible) ----

function handleAiError(error, response, next) {
  if (error?.code === "INVALID_INPUT" || error?.code === "INVALID_AI_CONFIG") {
    response.status(400).json({ message: error.message, code: error.code });
    return;
  }
  if (error?.code === "AI_NOT_CONFIGURED") {
    response.status(503).json({ message: error.message, code: error.code });
    return;
  }
  if (error?.code === "AI_RATE_LIMITED") {
    response.status(429).json({ message: error.message, code: error.code });
    return;
  }
  if (error?.code === "AI_UPSTREAM_ERROR" || error?.code === "AI_PARSE_ERROR") {
    response.status(502).json({ message: error.message, code: error.code });
    return;
  }
  next(error);
}

app.get("/api/ai/status", requireAuth, async (request, response, next) => {
  try {
    response.json(await getUserAiStatus(request.user.id));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/ai-config", requireAuth, requireSuperAdmin, async (_request, response, next) => {
  try {
    response.json(await getAdminAiConfigView());
  } catch (error) {
    next(error);
  }
});

app.put("/api/admin/ai-config", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const config = await saveAiConfig(request.user.id, request.body || {});
    console.warn(`[audit] admin=${request.user.id} updated AI config provider=${config.provider} model=${config.model} enabled=${config.enabled}`);
    response.json(config);
  } catch (error) {
    handleAiError(error, response, next);
  }
});

app.post("/api/admin/ai-config/test", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const result = await testAiConnection(request.user.id);
    response.json(result);
  } catch (error) {
    handleAiError(error, response, next);
  }
});

app.get("/api/admin/ai-config/models", requireAuth, requireSuperAdmin, async (_request, response, next) => {
  try {
    const result = await listProviderModels();
    response.json(result);
  } catch (error) {
    handleAiError(error, response, next);
  }
});

// ---- Workbench AI Agent (Multi-turn Tool-Calling + SSE Streaming + Confirmation Cards) ----

app.get("/api/ai/agent/conversations", requireAuth, async (request, response, next) => {
  try {
    const conversations = await listAgentConversations(request.user, request.query.limit);
    response.json({ conversations });
  } catch (error) {
    next(error);
  }
});

app.get("/api/ai/agent/conversations/:id", requireAuth, async (request, response, next) => {
  try {
    const conversation = await getAgentConversation(request.user, request.params.id);
    if (!conversation) {
      response.status(404).json({ message: "会话不存在" });
      return;
    }
    response.json({ conversation });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/ai/agent/conversations/:id", requireAuth, async (request, response, next) => {
  try {
    await deleteAgentConversation(request.user, request.params.id);
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/ai/agent/conversations/:id", requireAuth, async (request, response, next) => {
  try {
    const updated = await renameAgentConversation(request.user, request.params.id, request.body?.title);
    response.json(updated);
  } catch (error) {
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    handleAiError(error, response, next);
  }
});

app.post("/api/ai/agent/parse-attachment", requireAuth, async (request, response, next) => {
  const startedAt = Date.now();
  let uploadedFile = null;
  try {
    const parsed = await parseMultipartKbUpload(request, request.headers["content-type"], {
      maxFileBytes: 20 * 1024 * 1024,
      tempDir: resolveKbTempDir()
    });
    uploadedFile = parsed.file;
    if (!uploadedFile?.tempFilePath) {
      response.status(400).json({ message: "请选择要解析的文件" });
      return;
    }

    const fileName = String(uploadedFile.fileName || "未命名文件").replace(/[\r\n]+/g, " ").trim().slice(0, 160);
    const fileExt = path.extname(fileName).toLowerCase();
    const kind = getKbPreviewKind(uploadedFile.mimeType || "", fileExt);

    if (!kind || !isStructuredPreviewKind(kind)) {
      let msg = "暂不支持直接解析该文件格式，目前支持 .docx / .xlsx / .pptx / .csv / .txt / .md / .json";
      if (kind === "pdf" || kind === "image") {
        msg = "临时对话附件暂不支持直接提取 PDF 或图片文字；建议先上传至「知识库」，即可全文智能解析与问答";
      } else if ([".doc", ".xls", ".ppt"].includes(fileExt)) {
        msg = "旧版 Office 格式（.doc/.xls/.ppt）暂不支持直接解析，建议另存为 .docx/.xlsx/.pptx 后拖入，或上传至「知识库」";
      }
      response.status(400).json({ message: msg, code: "UNSUPPORTED_ATTACHMENT" });
      return;
    }

    const text = await extractKbPlainTextForAi(uploadedFile.tempFilePath, {
      fileExt,
      mimeType: uploadedFile.mimeType || "",
      maxChars: 14000
    });
    if (!text) {
      response.status(400).json({
        message: "未能从该文件中提取到可读文本内容（可能为空文档或纯图片内容），建议上传至「知识库」解析",
        code: "EMPTY_ATTACHMENT_TEXT"
      });
      return;
    }

    await recordAiUsage({
      userId: request.user.id,
      feature: "agent_file_parse",
      model: kind,
      durationMs: Date.now() - startedAt,
      status: "ok"
    });

    response.json({
      fileName,
      fileExt,
      kind,
      fileSize: uploadedFile.size || 0,
      charCount: text.length,
      truncated: text.endsWith("…（后续内容已截断）"),
      text
    });
  } catch (error) {
    if (error?.code === "FILE_TOO_LARGE") {
      response.status(413).json({ message: "临时附件单个文件不能超过 20 MB", code: "FILE_TOO_LARGE" });
      return;
    }
    if (error?.code === "INVALID_INPUT" || error?.code === "INVALID_MULTIPART" || error?.code === "INVALID_META") {
      response.status(400).json({ message: error.message, code: error.code });
      return;
    }
    next(error);
  } finally {
    if (uploadedFile?.tempFilePath) {
      await fsPromises.unlink(uploadedFile.tempFilePath).catch(() => {});
    }
  }
});

app.post("/api/ai/agent/chat", requireAuth, async (request, response, next) => {
  const controller = new AbortController();
  let responseFinished = false;
  response.on("finish", () => { responseFinished = true; });
  response.on("close", () => {
    if (!responseFinished) controller.abort();
  });

  let heartbeatTimer = null;
  const emit = (eventName, payload) => {
    if (response.writableEnded || responseFinished) return;
    if (!response.headersSent) {
      response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      response.setHeader("Cache-Control", "no-cache, no-transform");
      response.setHeader("Connection", "keep-alive");
      response.setHeader("X-Accel-Buffering", "no");
      response.flushHeaders?.();
      heartbeatTimer = setInterval(() => {
        if (!response.writableEnded && !responseFinished) {
          response.write(": ping\n\n");
        }
      }, 12000);
    }
    response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    await runAgentChatStream({
      actor: request.user,
      conversationId: request.body?.conversationId,
      message: request.body?.message,
      context: request.body?.context || {},
      regenerate: Boolean(request.body?.regenerate),
      signal: controller.signal,
      emit
    });
    if (!response.writableEnded) response.end();
  } catch (error) {
    if (controller.signal.aborted) {
      if (!response.writableEnded) response.end();
      return;
    }
    if (response.headersSent) {
      emit("error", { message: error?.message || "智能体处理失败，请重试", code: error?.code || "AI_ERROR" });
      if (!response.writableEnded) response.end();
      return;
    }
    handleAiError(error, response, next);
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }
});

app.post("/api/ai/agent/proposals/:messageId/:proposalId/execute", requireAuth, async (request, response, next) => {
  try {
    const result = await executeAgentProposal(request.user, {
      messageId: request.params.messageId,
      proposalId: request.params.proposalId,
      selectedIndices: Array.isArray(request.body?.selectedIndices) ? request.body.selectedIndices : null,
      overrides: request.body?.overrides && typeof request.body.overrides === "object" ? request.body.overrides : null,
      todayKey: request.body?.todayKey
    });
    response.json(result);
  } catch (error) {
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    if (error?.code === "FORBIDDEN") { response.status(403).json({ message: error.message }); return; }
    handleAiError(error, response, next);
  }
});

app.post("/api/ai/agent/proposals/:messageId/:proposalId/reject", requireAuth, async (request, response, next) => {
  try {
    const result = await rejectAgentProposal(request.user, {
      messageId: request.params.messageId,
      proposalId: request.params.proposalId
    });
    response.json(result);
  } catch (error) {
    if (error?.code === "NOT_FOUND") { response.status(404).json({ message: error.message }); return; }
    handleAiError(error, response, next);
  }
});

function attachClientDisconnectSignal(response) {
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) controller.abort();
  };
  response.on("close", onClose);
  return {
    signal: controller.signal,
    cleanup: () => response.off("close", onClose)
  };
}

app.post("/api/ai/breakdown", requireAuth, async (request, response, next) => {
  const { signal, cleanup } = attachClientDisconnectSignal(response);
  try {
    const result = await aiBreakdownTask(request.user, request.body || {}, { signal });
    if (!response.writableEnded) response.json(result);
  } catch (error) {
    if (error?.code === "CLIENT_ABORTED" || response.writableEnded) return;
    handleAiError(error, response, next);
  } finally {
    cleanup();
  }
});

app.post("/api/ai/polish-report", requireAuth, async (request, response, next) => {
  const { signal, cleanup } = attachClientDisconnectSignal(response);
  try {
    const result = await aiPolishReport(request.user, request.body || {}, { signal });
    if (!response.writableEnded) response.json(result);
  } catch (error) {
    if (error?.code === "CLIENT_ABORTED" || response.writableEnded) return;
    handleAiError(error, response, next);
  } finally {
    cleanup();
  }
});

app.post("/api/ai/polish-report/stream", requireAuth, async (request, response, next) => {
  const controller = new AbortController();
  let responseFinished = false;
  response.on("finish", () => { responseFinished = true; });
  response.on("close", () => {
    if (!responseFinished) controller.abort();
  });

  let heartbeatTimer = null;
  const emit = (eventName, payload) => {
    if (response.writableEnded || responseFinished) return;
    if (!response.headersSent) {
      response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      response.setHeader("Cache-Control", "no-cache, no-transform");
      response.setHeader("Connection", "keep-alive");
      response.setHeader("X-Accel-Buffering", "no");
      response.flushHeaders?.();
      heartbeatTimer = setInterval(() => {
        if (!response.writableEnded && !responseFinished) {
          response.write(": ping\n\n");
        }
      }, 12000);
    }
    response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    await aiPolishReportStream(request.user, request.body || {}, {
      signal: controller.signal,
      emit
    });
    if (!response.writableEnded) response.end();
  } catch (error) {
    if (error?.code === "CLIENT_ABORTED" || controller.signal.aborted) {
      if (!response.writableEnded) response.end();
      return;
    }
    if (response.headersSent) {
      emit("error", { message: error?.message || "AI 润色失败，请重试", code: error?.code || "AI_ERROR" });
      if (!response.writableEnded) response.end();
      return;
    }
    handleAiError(error, response, next);
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }
});

app.post("/api/ai/polish-report-table", requireAuth, async (request, response, next) => {
  const { signal, cleanup } = attachClientDisconnectSignal(response);
  try {
    const result = await aiPolishReportTable(request.user, request.body || {}, { signal });
    if (!response.writableEnded) response.json(result);
  } catch (error) {
    if (error?.code === "CLIENT_ABORTED" || response.writableEnded) return;
    handleAiError(error, response, next);
  } finally {
    cleanup();
  }
});

// ---- Knowledge Base (3-Tier Company / Major Dept / Personal + Custom ACL + Bailian RAG) ----

function handleKbError(error, response, next) {
  const code = error?.code || "";
  if (code === "FORBIDDEN") {
    response.status(403).json({ message: error.message, code });
    return;
  }
  if (code === "NOT_FOUND" || code === "FILE_MISSING") {
    response.status(404).json({ message: error.message, code });
    return;
  }
  if (code === "FILE_TOO_LARGE" || error?.type === "entity.too.large") {
    response.status(413).json({ message: error?.message || "单个文件不能超过 50 MB", code: "FILE_TOO_LARGE" });
    return;
  }
  if (code === "STORAGE_QUOTA_EXCEEDED") {
    response.status(413).json({ message: error.message, code });
    return;
  }
  if ([
    "INVALID_KB_CONFIG", "KB_NOT_CONFIGURED", "EMPTY_FILE", "INVALID_FILE_NAME",
    "INVALID_TITLE", "INVALID_SCOPE", "NO_DEPARTMENT", "EMPTY_CUSTOM_ACL",
    "INVALID_DOCUMENT_ID", "INVALID_STORAGE_KEY", "INVALID_META", "INVALID_MULTIPART",
    "INVALID_FOLDER", "FOLDER_EXISTS", "DOC_ARCHIVED", "INVALID_TRANSFER",
    "UNSUPPORTED_PREVIEW", "LEGACY_OFFICE_FORMAT", "INVALID_ZIP", "ZIP_TOO_COMPLEX", "INVALID_DOCX"
  ].includes(code)) {
    response.status(400).json({ message: error.message, code });
    return;
  }
  if (code === "BAILIAN_TIMEOUT" || code === "BAILIAN_API_ERROR" || code === "BAILIAN_LEASE_ERROR" || code === "BAILIAN_UPLOAD_ERROR" || code === "BAILIAN_ADD_FILE_ERROR" || code === "BAILIAN_INDEX_JOB_ERROR") {
    response.status(502).json({ message: error.message || "知识库智能检索服务调用失败", code });
    return;
  }
  next(error);
}

app.get("/api/admin/kb-config", requireAuth, requireSuperAdmin, async (_request, response, next) => {
  try {
    const config = await getAdminKbConfigView();
    response.json(config);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.put("/api/admin/kb-config", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const config = await saveKbConfig(request.body || {}, request.user.id);
    console.warn(`[audit] super_admin=${request.user.id} updated bailian kb config workspace=${config.workspaceId} index=${config.indexId} enabled=${config.enabled}`);
    response.json(config);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/admin/kb-config/test", requireAuth, requireSuperAdmin, async (_request, response, next) => {
  try {
    const result = await testKbConnection();
    response.json(result);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.get("/api/kb/documents", requireAuth, async (request, response, next) => {
  try {
    const rawDept = String(request.query.majorDepartmentId || "").trim();
    const majorDepartmentId = rawDept === "unassigned" ? "unassigned" : (rawDept ? Number(rawDept) : null);
    const rawFolder = String(request.query.folderId || "").trim();
    const folderId = rawFolder === "unfiled" ? "unfiled" : (rawFolder ? Number(rawFolder) : null);
    const data = await listKbOverviewAndDocs(request.user, {
      scope: String(request.query.scope || "all"),
      majorDepartmentId,
      folderId,
      query: String(request.query.query || ""),
      fileGroup: String(request.query.fileGroup || "all"),
      onlyMine: request.query.onlyMine === "1" || request.query.onlyMine === "true",
      onlyNeedsReview: request.query.onlyNeedsReview === "1" || request.query.onlyNeedsReview === "true",
      archived: request.query.archived === "1" || request.query.archived === "true",
      sortBy: String(request.query.sortBy || "updated_desc"),
      page: request.query.page ? Number(request.query.page) : 1,
      pageSize: request.query.pageSize ? Number(request.query.pageSize) : 20
    });
    response.json(data);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.get("/api/kb/folders", requireAuth, async (request, response, next) => {
  try {
    const folders = await listKbFoldersForActor(request.user, {
      scopeType: String(request.query.scope || "department"),
      majorDepartmentId: request.query.majorDepartmentId ? Number(request.query.majorDepartmentId) : null
    });
    response.json({ folders });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/folders", requireAuth, async (request, response, next) => {
  try {
    const folder = await createKbFolder(request.user, request.body || {});
    response.status(201).json({ folder });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.patch("/api/kb/folders/:id", requireAuth, async (request, response, next) => {
  try {
    const folder = await renameKbFolder(request.user, request.params.id, request.body?.name);
    response.json({ folder });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.delete("/api/kb/folders/:id", requireAuth, async (request, response, next) => {
  try {
    const result = await deleteKbFolder(request.user, request.params.id);
    response.json(result);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

const kbUploadRawMiddleware = express.raw({
  type: () => true,
  limit: KB_MAX_FILE_BYTES + 1024 * 1024
});

function runMiddleware(middleware, request, response) {
  return new Promise((resolve, reject) => {
    middleware(request, response, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function readKbUploadPayload(request, response) {
  const contentType = String(request.headers["content-type"] || "");
  if (/^multipart\/form-data\b/i.test(contentType)) {
    const parsed = await parseMultipartKbUpload(request, contentType, {
      maxFileBytes: KB_MAX_FILE_BYTES,
      tempDir: resolveKbTempDir()
    });
    let meta = {};
    if (parsed.fields.meta) {
      try {
        meta = JSON.parse(parsed.fields.meta);
      } catch {
        if (parsed.file?.tempFilePath) await fsPromises.unlink(parsed.file.tempFilePath).catch(() => {});
        throw Object.assign(new Error("文件元数据格式错误"), { code: "INVALID_META" });
      }
    }
    if (!parsed.file || !parsed.file.tempFilePath) {
      throw Object.assign(new Error("请选择要上传的文件"), { code: "EMPTY_FILE" });
    }
    return {
      meta,
      buffer: null,
      tempFilePath: parsed.file.tempFilePath,
      fileSize: parsed.file.size,
      sha256: parsed.file.sha256,
      fileName: meta?.fileName || parsed.file.fileName || "",
      mimeType: meta?.mimeType || parsed.file.mimeType || "application/octet-stream"
    };
  }

  // Legacy octet-stream + X-KB-Meta header fallback
  await runMiddleware(kbUploadRawMiddleware, request, response);
  const rawMetaB64 = String(request.headers["x-kb-meta"] || "").trim();
  if (!rawMetaB64) {
    throw Object.assign(new Error("缺少文件元数据"), { code: "INVALID_META" });
  }
  let meta;
  try {
    meta = JSON.parse(Buffer.from(rawMetaB64, "base64").toString("utf8"));
  } catch {
    throw Object.assign(new Error("文件元数据格式错误"), { code: "INVALID_META" });
  }
  const buffer = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
  return {
    meta,
    buffer,
    tempFilePath: null,
    fileSize: buffer.length,
    sha256: "",
    fileName: meta?.fileName || "",
    mimeType: meta?.mimeType || "application/octet-stream"
  };
}

app.get("/api/kb/analytics", requireAuth, async (request, response, next) => {
  try {
    const analytics = await getKbAnalyticsForActor(request.user);
    response.json(analytics);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/documents/check-duplicate", requireAuth, async (request, response, next) => {
  try {
    const result = await checkDuplicateKbDocumentForActor(request.user, {
      sha256: String(request.body?.sha256 || ""),
      fileName: String(request.body?.fileName || "")
    });
    response.json(result);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/documents/upload", requireAuth, async (request, response, next) => {
  let tempPathToClean = "";
  try {
    const payload = await readKbUploadPayload(request, response);
    tempPathToClean = payload.tempFilePath || "";
    const meta = payload.meta || {};
    const created = await createKbDocument(request.user, {
      fileName: payload.fileName,
      mimeType: payload.mimeType,
      buffer: payload.buffer,
      tempFilePath: payload.tempFilePath,
      fileSize: payload.fileSize,
      sha256: payload.sha256,
      title: meta?.title || "",
      description: meta?.description || "",
      tags: meta?.tags || "",
      scopeType: meta?.scopeType || "personal",
      majorDepartmentId: meta?.majorDepartmentId,
      folderId: meta?.folderId ?? null,
      sharedDepartmentIds: Array.isArray(meta?.sharedDepartmentIds) ? meta.sharedDepartmentIds : [],
      sharedUserIds: Array.isArray(meta?.sharedUserIds) ? meta.sharedUserIds : []
    });
    tempPathToClean = "";
    response.status(201).json({ document: created });
  } catch (error) {
    if (tempPathToClean) await fsPromises.unlink(tempPathToClean).catch(() => {});
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/documents/:id/version", requireAuth, async (request, response, next) => {
  let tempPathToClean = "";
  try {
    const payload = await readKbUploadPayload(request, response);
    tempPathToClean = payload.tempFilePath || "";
    const meta = payload.meta || {};
    const updated = await replaceKbDocumentVersion(request.user, request.params.id, {
      fileName: payload.fileName,
      mimeType: payload.mimeType,
      buffer: payload.buffer,
      tempFilePath: payload.tempFilePath,
      fileSize: payload.fileSize,
      sha256: payload.sha256,
      title: meta?.title,
      description: meta?.description,
      tags: meta?.tags
    });
    tempPathToClean = "";
    response.json({ document: updated });
  } catch (error) {
    if (tempPathToClean) await fsPromises.unlink(tempPathToClean).catch(() => {});
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/documents/:id/review", requireAuth, async (request, response, next) => {
  try {
    const updated = await markKbDocumentReviewed(request.user, request.params.id);
    response.json({ document: updated });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.patch("/api/kb/documents/:id", requireAuth, async (request, response, next) => {
  try {
    const updated = await updateKbDocument(request.user, request.params.id, request.body || {});
    response.json({ document: updated });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/documents/:id/archive", requireAuth, async (request, response, next) => {
  try {
    const updated = await archiveKbDocument(request.user, request.params.id);
    response.json({ document: updated });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/documents/:id/restore", requireAuth, async (request, response, next) => {
  try {
    const updated = await restoreKbDocument(request.user, request.params.id);
    response.json({ document: updated });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/documents/:id/retry-index", requireAuth, async (request, response, next) => {
  try {
    const updated = await retryKbDocumentIndex(request.user, request.params.id);
    response.json({ document: updated });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.delete("/api/kb/documents/:id", requireAuth, async (request, response, next) => {
  try {
    const result = await deleteKbDocument(request.user, request.params.id);
    response.json(result);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.get("/api/kb/documents/:id/download", requireAuth, async (request, response, next) => {
  try {
    const { doc, fullPath } = await readKbDocumentFileForActor(request.user, request.params.id);
    recordKbDocumentAccess(doc.id, "download");
    const encoded = encodeURIComponent(doc.fileName);
    response.setHeader("Content-Type", "application/octet-stream");
    response.setHeader("Content-Disposition", `attachment; filename="download"; filename*=UTF-8''${encoded}`);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "private, no-store");
    response.sendFile(fullPath, (err) => {
      if (err && !response.headersSent) next(err);
    });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.get("/api/kb/documents/:id/preview-data", requireAuth, async (request, response, next) => {
  try {
    const result = await getKbDocumentStructuredPreviewForActor(request.user, request.params.id);
    response.setHeader("Cache-Control", "private, no-store");
    response.json(result);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.get("/api/kb/documents/:id/preview", requireAuth, async (request, response, next) => {
  try {
    const { doc, fullPath } = await readKbDocumentFileForActor(request.user, request.params.id);
    if (!doc.canPreview) {
      response.status(400).json({ message: "该文件格式暂不支持浏览器在线预览，请下载查看" });
      return;
    }
    recordKbDocumentAccess(doc.id, "view");
    const encoded = encodeURIComponent(doc.fileName);
    const baseMime = String(doc.mimeType || "").split(";")[0].trim().toLowerCase();
    const previewCsp = baseMime === "application/pdf"
      ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'"
      : baseMime.startsWith("image/")
        ? "default-src 'none'; img-src 'self'; frame-ancestors 'self'"
        : "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'";
    response.setHeader("Content-Type", doc.mimeType);
    response.setHeader("Content-Disposition", `inline; filename="preview"; filename*=UTF-8''${encoded}`);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", previewCsp);
    response.setHeader("Cache-Control", "private, no-store");
    response.sendFile(fullPath, (err) => {
      if (err && !response.headersSent) next(err);
    });
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/kb/search", requireAuth, async (request, response, next) => {
  try {
    const result = await searchKnowledgeBaseForActor(request.user, {
      query: String(request.body?.query || ""),
      scope: String(request.body?.scope || "all"),
      departmentId: request.body?.departmentId ? Number(request.body.departmentId) : null,
      documentId: request.body?.documentId ? Number(request.body.documentId) : null,
      topK: request.body?.topK ? Number(request.body.topK) : 6
    });
    response.json(result);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/admin/users/:id/transfer-kb", requireAuth, requireSuperAdmin, async (request, response, next) => {
  try {
    const result = await transferUserKbAssets(request.user, request.params.id, request.body?.toUserId, {
      includePersonal: Boolean(request.body?.includePersonal)
    });
    console.warn(`[audit] super_admin=${request.user.id} transferred kb assets from user=${result.fromUserId} to user=${result.toUserId} docs=${result.transferredDocs} folders=${result.transferredFolders}`);
    response.json(result);
  } catch (error) {
    handleKbError(error, response, next);
  }
});

app.post("/api/admin/users", requireAuth, requireAdmin, async (request, response, next) => {
  try {
    const user = await createUser(await normalizeCreateUserBody(request.user, request.body || {}));
    console.warn(`[audit] admin=${request.user.id} created user=${user.id} username=${user.username} role=${user.role} dept=${user.departmentId}`);
    response.status(201).json({ user: presentUserForActor(request.user, user) });
  } catch (error) {
    if (["INVALID_USERNAME", "INVALID_PASSWORD", "USERNAME_EXISTS", "INVALID_DEPARTMENT", "ADMIN_LEVEL_REQUIRED"].includes(error?.code)) {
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

    const user = await updateUser(target.id, await normalizeUpdateUserBody(request.user, request.body || {}, target));
    console.warn(`[audit] admin=${request.user.id} updated user=${user.id} active=${user.isActive} role=${user.role} dept=${user.departmentId}`);
    response.json({ user: presentUserForActor(request.user, user) });
  } catch (error) {
    if (["USER_NOT_FOUND", "ADMIN_LEVEL_REQUIRED", "INVALID_DEPARTMENT"].includes(error?.code)) {
      const status = error.code === "USER_NOT_FOUND" ? 404 : error.code === "INVALID_DEPARTMENT" ? 400 : 403;
      response.status(status).json({ message: error.message });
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
    if (error?.code === "USER_HAS_DEPENDENCIES") {
      response.status(409).json({ message: error.message });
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

app.use((error, request, response, _next) => {
  console.error(`[api-error] ${request.method} ${request.originalUrl}`, error?.code || "", error?.sqlMessage || error?.message || error);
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
      await ensureOrgSchema();
      await bootstrapAdminUser();
      await ensureNotificationSchema();
      await ensureSchema();
      await ensureTaskSchema();
      await ensureCollabSchema();
      await ensureActivitySchema();
      await ensureDingTalkSchema();
      await ensureAiSchema();
      await ensureLeadershipSchema();
      await ensureKbSchema();
      await migrateLegacyStateToAdmin();
      await migrateJsonWorkspacesToRelational();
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
  startDingTalkScheduler();
  startKbIndexPoller();
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[process] ${signal} received, shutting down`);
  stopDingTalkScheduler();
  stopKbIndexPoller();
  const forceExit = setTimeout(() => {
    server.closeAllConnections?.();
    process.exit(1);
  }, 8000);
  forceExit.unref();
  // Immediately close idle Nginx keep-alive sockets so server.close() finishes cleanly before PM2 kill_timeout
  server.closeIdleConnections?.();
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
