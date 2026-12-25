export const DEFAULT_WORKSPACE_ID = "primary";

const DEFAULT_TIMEOUT_MS = 25000;
const HEAVY_QUERY_TIMEOUT_MS = 45000;
const AI_TIMEOUT_MS = 115000;
let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === "function" ? fn : null;
}

function normalizeApiBase(base) {
  if (!base) return "/api";
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

function getApiBase() {
  return normalizeApiBase(globalThis.window?.WORK_MANAGER_API_BASE || "/api");
}

function statePath(workspaceId, suffix = "") {
  const base = `/state${suffix}`;
  if (!workspaceId || workspaceId === DEFAULT_WORKSPACE_ID) return base;
  return `${base}?userId=${encodeURIComponent(workspaceId)}`;
}

// Authentication is carried by the httpOnly session cookie only.
export async function request(path, options = {}) {
  const { timeoutMs, signal: externalSignal, ...fetchOptions } = options;
  const effectiveTimeout = timeoutMs ?? (path.startsWith("/ai/") || path.includes("/ai-config/test") ? AI_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timerId = effectiveTimeout > 0
    ? globalThis.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, effectiveTimeout)
    : null;

  let response;
  let payload = null;
  let jsonParseFailed = false;
  try {
    response = await fetch(`${getApiBase()}${path}`, {
      ...fetchOptions,
      signal: controller.signal,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
        ...(fetchOptions.headers || {})
      }
    });
    if (response.status !== 204) {
      try {
        payload = await response.json();
      } catch {
        payload = null;
        jsonParseFailed = true;
      }
    }
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error("请求超时，请检查网络连接后重试");
      timeoutErr.code = "REQUEST_TIMEOUT";
      throw timeoutErr;
    }
    if (err?.name === "AbortError" || externalSignal?.aborted) {
      const abortErr = new Error("请求已取消");
      abortErr.name = "AbortError";
      abortErr.code = "ABORTED";
      throw abortErr;
    }
    throw err;
  } finally {
    if (timerId !== null) globalThis.clearTimeout(timerId);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }

  if (!response.ok) {
    const error = new Error(payload?.message || `Request failed: ${response.status}`);
    error.status = response.status;
    error.payload = payload;
    if (response.status === 401 && !path.startsWith("/auth/login") && !path.startsWith("/auth/me")) {
      unauthorizedHandler?.(error);
    }
    throw error;
  }

  if (response.status !== 204 && (jsonParseFailed || payload === null)) {
    const parseErr = new Error("服务器返回格式异常，请稍后重试");
    parseErr.code = "INVALID_RESPONSE";
    throw parseErr;
  }

  return payload;
}

export async function login(username, password) {
  const json = await request("/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password })
  });
  return json.user;
}

export async function logout() {
  await request("/auth/logout", { method: "POST" });
}

export async function getCurrentUser() {
  const json = await request("/auth/me");
  return json.user;
}

export async function changePassword(currentPassword, newPassword) {
  const json = await request("/auth/password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword })
  });
  return json?.user || null;
}

export async function listAdminUsers() {
  const json = await request("/admin/users");
  return json.users || [];
}

export async function getTeamOverview({ today, weekStart, weekEnd, departmentId } = {}) {
  const params = new URLSearchParams();
  if (today) params.set("today", today);
  if (weekStart) params.set("weekStart", weekStart);
  if (weekEnd) params.set("weekEnd", weekEnd);
  if (departmentId) params.set("departmentId", String(departmentId));
  const query = params.toString();
  const json = await request(`/team/overview${query ? `?${query}` : ""}`);
  return json.members || [];
}

export async function getTeamReport({
  scope = "department",
  departmentId,
  projectId,
  mode = "weekly",
  dayKey,
  weekStart,
  weekEnd,
  monthStart,
  monthEnd,
  groupBy = "member",
  format = "chat",
  includeUpcoming = true,
  includeRisks = true,
  signal
} = {}, extraOptions = {}) {
  const params = new URLSearchParams({
    scope,
    mode,
    groupBy,
    format,
    includeUpcoming: String(includeUpcoming),
    includeRisks: String(includeRisks)
  });
  if (departmentId) params.set("departmentId", String(departmentId));
  if (projectId) params.set("projectId", String(projectId));
  if (dayKey) params.set("dayKey", dayKey);
  if (weekStart) params.set("weekStart", weekStart);
  if (weekEnd) params.set("weekEnd", weekEnd);
  if (monthStart) params.set("monthStart", monthStart);
  if (monthEnd) params.set("monthEnd", monthEnd);
  return request(`/team/report?${params.toString()}`, {
    signal: extraOptions?.signal ?? signal,
    timeoutMs: extraOptions?.timeoutMs ?? HEAVY_QUERY_TIMEOUT_MS
  });
}

// ---- Departments & Cross-department Projects ----

export async function listDepartments() {
  const json = await request("/departments");
  return json.departments || [];
}

export async function createDepartment(data) {
  const json = await request("/departments", { method: "POST", body: JSON.stringify(data) });
  return json.department;
}

export async function updateDepartment(id, data) {
  const json = await request(`/departments/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) });
  return json.department;
}

export async function deleteDepartment(id) {
  return request(`/departments/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function listProjects(workspaceUserId = null) {
  const query = workspaceUserId ? `?userId=${encodeURIComponent(workspaceUserId)}` : "";
  const json = await request(`/projects${query}`);
  return json.projects || [];
}

export async function createProject(data) {
  const json = await request("/projects", { method: "POST", body: JSON.stringify(data) });
  return json.project;
}

export async function updateProject(id, data) {
  const json = await request(`/projects/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) });
  return json.project;
}

export async function setProjectMembers(id, members) {
  const json = await request(`/projects/${encodeURIComponent(id)}/members`, {
    method: "PUT",
    body: JSON.stringify({ members })
  });
  return json.project;
}

export async function deleteProject(id) {
  return request(`/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function getProjectBoard(projectId, { today, weekStart, weekEnd } = {}) {
  const params = new URLSearchParams();
  if (today) params.set("today", today);
  if (weekStart) params.set("weekStart", weekStart);
  if (weekEnd) params.set("weekEnd", weekEnd);
  const query = params.toString();
  return request(`/projects/${encodeURIComponent(projectId)}/board${query ? `?${query}` : ""}`);
}

export async function createProjectTask(projectId, payload) {
  return request(`/projects/${encodeURIComponent(projectId)}/tasks`, {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

// ---- Task-Level Multi-User Co-Editing & SQL BI Analytics ----

export async function patchCollabTask(workspaceUserId, taskId, patch, baseVersion = null) {
  return request(`/tasks/${encodeURIComponent(workspaceUserId)}/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    body: JSON.stringify({
      ...patch,
      ...(baseVersion !== null && baseVersion !== undefined ? { baseVersion } : {})
    })
  });
}

export async function saveCollabTaskPlans(workspaceUserId, taskId, day, items, baseVersion = null) {
  return request(`/tasks/${encodeURIComponent(workspaceUserId)}/${encodeURIComponent(taskId)}/plans/${encodeURIComponent(day)}`, {
    method: "PUT",
    body: JSON.stringify({
      items,
      ...(baseVersion !== null && baseVersion !== undefined ? { baseVersion } : {})
    })
  });
}

export async function getAnalyticsOverview({ today, days = 14, departmentId, projectId, signal } = {}, extraOptions = {}) {
  const params = new URLSearchParams();
  if (today) params.set("today", today);
  if (days) params.set("days", String(days));
  if (departmentId) params.set("departmentId", String(departmentId));
  if (projectId) params.set("projectId", String(projectId));
  const query = params.toString();
  return request(`/analytics/overview${query ? `?${query}` : ""}`, { signal: extraOptions?.signal ?? signal });
}

export async function getLeadershipDashboard({ today, departmentId, signal } = {}, extraOptions = {}) {
  const params = new URLSearchParams();
  if (today) params.set("today", today);
  if (departmentId) params.set("departmentId", String(departmentId));
  const query = params.toString();
  return request(`/analytics/leadership${query ? `?${query}` : ""}`, {
    signal: extraOptions?.signal ?? signal,
    timeoutMs: extraOptions?.timeoutMs ?? HEAVY_QUERY_TIMEOUT_MS
  });
}

export async function refreshLeadershipBrief({ today, departmentId, force = false, signal } = {}) {
  return request("/analytics/leadership/brief", {
    method: "POST",
    body: JSON.stringify({
      today: today || undefined,
      departmentId: departmentId || undefined,
      force: Boolean(force)
    }),
    signal,
    timeoutMs: 45000
  });
}

// ---- Cross-workspace Collaboration & Task Comments ----

export async function getCollabItem({ workspaceUserId, taskId, day } = {}) {
  const params = new URLSearchParams({
    workspaceUserId: String(workspaceUserId),
    taskId: String(taskId)
  });
  if (day) params.set("day", day);
  return request(`/collab/item?${params.toString()}`);
}

export async function getMyCollabTasks({ workspaceUserId, today, weekStart, weekEnd, signal } = {}, extraOptions = {}) {
  const params = new URLSearchParams();
  if (workspaceUserId) params.set("workspaceUserId", String(workspaceUserId));
  if (today) params.set("today", today);
  if (weekStart) params.set("weekStart", weekStart);
  if (weekEnd) params.set("weekEnd", weekEnd);
  const query = params.toString();
  const json = await request(`/collab/my-tasks${query ? `?${query}` : ""}`, { signal: extraOptions?.signal ?? signal });
  return json.tasks || [];
}

export async function joinCollabTask({ workspaceUserId, taskId, todayKey, addTodayPlan = false }) {
  return request(`/collab/item/${encodeURIComponent(workspaceUserId)}/${encodeURIComponent(taskId)}/join`, {
    method: "POST",
    body: JSON.stringify({ todayKey, addTodayPlan })
  });
}

export async function assignTaskToUser({ targetUserId, task, todayKey }) {
  return request("/tasks/assign", {
    method: "POST",
    body: JSON.stringify({ targetUserId, task, todayKey })
  });
}

export async function listTaskComments(workspaceUserId, taskId) {
  const json = await request(`/tasks/${encodeURIComponent(workspaceUserId)}/${encodeURIComponent(taskId)}/comments`);
  return json.comments || [];
}

export async function getTaskTimeline(workspaceUserId, taskId) {
  const json = await request(`/tasks/${encodeURIComponent(workspaceUserId)}/${encodeURIComponent(taskId)}/comments`);
  return {
    comments: Array.isArray(json.comments) ? json.comments : [],
    activities: Array.isArray(json.activities) ? json.activities : []
  };
}

export async function listTaskActivities(workspaceUserId, taskId) {
  const json = await request(`/tasks/${encodeURIComponent(workspaceUserId)}/${encodeURIComponent(taskId)}/activities`);
  return Array.isArray(json.activities) ? json.activities : [];
}

export async function addTaskComment(workspaceUserId, taskId, content) {
  const json = await request(`/tasks/${encodeURIComponent(workspaceUserId)}/${encodeURIComponent(taskId)}/comments`, {
    method: "POST",
    body: JSON.stringify({ content })
  });
  return json.comment;
}

// ---- Cloud Version History ("时光机") ----

export async function listStateHistory(workspaceId) {
  const json = await request(statePath(workspaceId, "/history"));
  return json.history || [];
}

export async function getStateHistorySnapshot(workspaceId, revision) {
  return request(statePath(workspaceId, `/history/${encodeURIComponent(revision)}`));
}

export async function restoreStateHistory(workspaceId, revision) {
  return request(statePath(workspaceId, `/history/${encodeURIComponent(revision)}/restore`), {
    method: "POST"
  });
}

export async function restoreSingleTaskFromHistory(workspaceId, revision, { taskId, bucket = "" } = {}) {
  return request(statePath(workspaceId, `/history/${encodeURIComponent(revision)}/restore-task`), {
    method: "POST",
    body: JSON.stringify({ taskId, bucket })
  });
}

// ---- DingTalk Webhooks ----

export async function listDingTalkWebhooks() {
  return request("/dingtalk/webhooks");
}

export async function createDingTalkWebhook(data) {
  const json = await request("/dingtalk/webhooks", { method: "POST", body: JSON.stringify(data) });
  return json.webhook;
}

export async function updateDingTalkWebhook(id, data) {
  const json = await request(`/dingtalk/webhooks/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) });
  return json.webhook;
}

export async function deleteDingTalkWebhook(id) {
  return request(`/dingtalk/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function testDingTalkWebhook(id) {
  return request(`/dingtalk/webhooks/${encodeURIComponent(id)}/test`, { method: "POST" });
}

export async function pushReportToDingTalk(webhookId, { title, text }) {
  return request("/dingtalk/push-report", {
    method: "POST",
    body: JSON.stringify({ webhookId, title, text })
  });
}

// ---- Platform AI Copilot (Alibaba Cloud Bailian) ----

export async function getAiStatus() {
  return request("/ai/status");
}

export async function getAdminAiConfig() {
  return request("/admin/ai-config");
}

export async function saveAdminAiConfig(data) {
  return request("/admin/ai-config", { method: "PUT", body: JSON.stringify(data) });
}

export async function testAdminAiConfig() {
  return request("/admin/ai-config/test", { method: "POST" });
}

export async function listAdminAiModels() {
  return request("/admin/ai-config/models");
}

// ---- Knowledge Base (3-Tier + Custom ACL + Smart RAG + Streaming Multipart Upload) ----

export function getKbDocumentUrl(documentId, kind = "download") {
  const safeKind = kind === "preview" ? "preview" : "download";
  return `${getApiBase()}/kb/documents/${encodeURIComponent(documentId)}/${safeKind}`;
}

export async function computeFileSha256(file) {
  try {
    if (!file || !globalThis.crypto?.subtle || file.size > 50 * 1024 * 1024) return "";
    const buf = await file.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return "";
  }
}

export async function getAdminKbConfig() {
  return request("/admin/kb-config");
}

export async function saveAdminKbConfig(data) {
  return request("/admin/kb-config", { method: "PUT", body: JSON.stringify(data) });
}

export async function testAdminKbConfig() {
  return request("/admin/kb-config/test", { method: "POST", timeoutMs: AI_TIMEOUT_MS });
}

export async function listKbDocuments({
  scope = "all",
  majorDepartmentId = null,
  folderId = null,
  query = "",
  fileGroup = "all",
  onlyMine = false,
  onlyNeedsReview = false,
  archived = false,
  sortBy = "updated_desc",
  page = 1,
  pageSize = 20
} = {}) {
  const params = new URLSearchParams();
  if (scope) params.set("scope", scope);
  if (majorDepartmentId !== null && majorDepartmentId !== undefined && majorDepartmentId !== "") {
    params.set("majorDepartmentId", String(majorDepartmentId));
  }
  if (folderId !== null && folderId !== undefined && folderId !== "") {
    params.set("folderId", String(folderId));
  }
  if (query) params.set("query", query);
  if (fileGroup && fileGroup !== "all") params.set("fileGroup", fileGroup);
  if (onlyMine) params.set("onlyMine", "1");
  if (onlyNeedsReview) params.set("onlyNeedsReview", "1");
  if (archived) params.set("archived", "1");
  if (sortBy && sortBy !== "updated_desc") params.set("sortBy", sortBy);
  if (page && Number(page) > 1) params.set("page", String(page));
  if (pageSize) params.set("pageSize", String(pageSize));
  const qs = params.toString();
  return request(`/kb/documents${qs ? `?${qs}` : ""}`);
}

export async function listKbFolders({ scope = "department", majorDepartmentId = null } = {}) {
  const params = new URLSearchParams();
  if (scope) params.set("scope", scope);
  if (majorDepartmentId) params.set("majorDepartmentId", String(majorDepartmentId));
  const json = await request(`/kb/folders?${params.toString()}`);
  return json.folders || [];
}

export async function createKbFolder({ scopeType, majorDepartmentId = null, parentId = null, name }) {
  const json = await request("/kb/folders", {
    method: "POST",
    body: JSON.stringify({ scopeType, majorDepartmentId, parentId, name })
  });
  return json.folder;
}

export async function renameKbFolder(folderId, name) {
  const json = await request(`/kb/folders/${encodeURIComponent(folderId)}`, {
    method: "PATCH",
    body: JSON.stringify({ name })
  });
  return json.folder;
}

export async function deleteKbFolder(folderId) {
  return request(`/kb/folders/${encodeURIComponent(folderId)}`, { method: "DELETE" });
}

function sendKbBinaryUpload(path, file, metaPayload, { signal, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error("上传已取消");
      abortErr.name = "AbortError";
      abortErr.code = "ABORTED";
      reject(abortErr);
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${getApiBase()}${path}`, true);
    xhr.withCredentials = true;
    xhr.timeout = 180000;
    xhr.setRequestHeader("X-Requested-With", "fetch");

    const onExternalAbort = () => xhr.abort();
    if (signal) signal.addEventListener("abort", onExternalAbort, { once: true });
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onExternalAbort);
    };

    if (xhr.upload && typeof onProgress === "function") {
      xhr.upload.onprogress = (evt) => {
        const total = evt.lengthComputable && evt.total > 0 ? evt.total : (file?.size || 0);
        const loaded = Math.min(total || evt.loaded, evt.loaded);
        const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
        onProgress({ loaded, total, percent });
      };
    }

    xhr.onload = () => {
      cleanup();
      let payload = null;
      try {
        payload = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        payload = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (typeof onProgress === "function") {
          const total = file?.size || 0;
          onProgress({ loaded: total, total, percent: 100 });
        }
        resolve(payload?.document || payload);
        return;
      }
      const error = new Error(payload?.message || `上传失败 (${xhr.status})`);
      error.status = xhr.status;
      error.payload = payload;
      if (xhr.status === 401) unauthorizedHandler?.(error);
      reject(error);
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error("网络连接异常，文件上传失败，请重试"));
    };

    xhr.ontimeout = () => {
      cleanup();
      const timeoutErr = new Error("文件上传超时，请检查网络或文件大小后重试");
      timeoutErr.code = "REQUEST_TIMEOUT";
      reject(timeoutErr);
    };

    xhr.onabort = () => {
      cleanup();
      const abortErr = new Error("上传已取消");
      abortErr.name = "AbortError";
      abortErr.code = "ABORTED";
      reject(abortErr);
    };

    const formData = new FormData();
    formData.append("meta", JSON.stringify(metaPayload));
    formData.append("file", file, metaPayload?.fileName || file?.name || "document");
    xhr.send(formData);
  });
}

export async function uploadKbDocument(file, meta = {}, { signal, onProgress } = {}) {
  const metaPayload = {
    fileName: meta.fileName || file?.name || "document",
    mimeType: meta.mimeType || file?.type || "application/octet-stream",
    title: meta.title || "",
    description: meta.description || "",
    tags: meta.tags || "",
    scopeType: meta.scopeType || "personal",
    ...(meta.majorDepartmentId !== undefined ? { majorDepartmentId: meta.majorDepartmentId } : {}),
    folderId: meta.folderId ?? null,
    sharedDepartmentIds: Array.isArray(meta.sharedDepartmentIds) ? meta.sharedDepartmentIds : [],
    sharedUserIds: Array.isArray(meta.sharedUserIds) ? meta.sharedUserIds : []
  };
  return sendKbBinaryUpload("/kb/documents/upload", file, metaPayload, { signal, onProgress });
}

export async function replaceKbDocumentVersion(documentId, file, meta = {}, { signal, onProgress } = {}) {
  const metaPayload = {
    fileName: meta.fileName || file?.name || "document",
    mimeType: meta.mimeType || file?.type || "application/octet-stream",
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    ...(meta.tags !== undefined ? { tags: meta.tags } : {})
  };
  return sendKbBinaryUpload(`/kb/documents/${encodeURIComponent(documentId)}/version`, file, metaPayload, { signal, onProgress });
}

export async function checkDuplicateKbDocument({ sha256 = "", fileName = "" } = {}) {
  return request("/kb/documents/check-duplicate", {
    method: "POST",
    body: JSON.stringify({ sha256, fileName })
  });
}

export async function getKbDocumentStructuredPreview(documentId, { signal } = {}) {
  return request(`/kb/documents/${encodeURIComponent(documentId)}/preview-data`, {
    signal,
    timeoutMs: 30000
  });
}

export async function markKbDocumentReviewed(documentId) {
  const json = await request(`/kb/documents/${encodeURIComponent(documentId)}/review`, {
    method: "POST"
  });
  return json.document;
}

export async function getKbAnalytics() {
  return request("/kb/analytics");
}

export async function transferUserKbAssets(fromUserId, { toUserId, includePersonal = false }) {
  return request(`/admin/users/${encodeURIComponent(fromUserId)}/transfer-kb`, {
    method: "POST",
    body: JSON.stringify({ toUserId: Number(toUserId), includePersonal: Boolean(includePersonal) })
  });
}

export async function updateKbDocument(documentId, patch) {
  const json = await request(`/kb/documents/${encodeURIComponent(documentId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch || {})
  });
  return json.document;
}

export async function archiveKbDocument(documentId) {
  const json = await request(`/kb/documents/${encodeURIComponent(documentId)}/archive`, {
    method: "POST"
  });
  return json.document;
}

export async function restoreKbDocument(documentId) {
  const json = await request(`/kb/documents/${encodeURIComponent(documentId)}/restore`, {
    method: "POST"
  });
  return json.document;
}

export async function retryKbDocumentIndex(documentId) {
  const json = await request(`/kb/documents/${encodeURIComponent(documentId)}/retry-index`, {
    method: "POST"
  });
  return json.document;
}

export async function deleteKbDocument(documentId) {
  return request(`/kb/documents/${encodeURIComponent(documentId)}`, {
    method: "DELETE"
  });
}

export async function searchKbDocuments({ query = "", scope = "all", departmentId = null, documentId = null, topK = 6 } = {}) {
  return request("/kb/search", {
    method: "POST",
    body: JSON.stringify({ query, scope, departmentId, documentId, topK }),
    timeoutMs: AI_TIMEOUT_MS
  });
}

// ---- Workbench AI Agent ----

export async function listAgentConversations(limit = 25) {
  const json = await request(`/ai/agent/conversations?limit=${encodeURIComponent(limit)}`);
  return json.conversations || [];
}

export async function getAgentConversation(conversationId) {
  const json = await request(`/ai/agent/conversations/${encodeURIComponent(conversationId)}`);
  return json.conversation || null;
}

export async function deleteAgentConversation(conversationId) {
  return request(`/ai/agent/conversations/${encodeURIComponent(conversationId)}`, { method: "DELETE" });
}

export async function renameAgentConversation(conversationId, title) {
  return request(`/ai/agent/conversations/${encodeURIComponent(conversationId)}`, {
    method: "PATCH",
    body: JSON.stringify({ title })
  });
}

export async function parseAgentAttachment(file, { signal } = {}) {
  const formData = new FormData();
  formData.append("file", file);
  let response;
  try {
    response = await fetch(`${getApiBase()}/ai/agent/parse-attachment`, {
      method: "POST",
      credentials: "include",
      signal,
      headers: {
        "X-Requested-With": "fetch"
      },
      body: formData
    });
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      const abortErr = new Error("解析已取消");
      abortErr.name = "AbortError";
      abortErr.code = "ABORTED";
      throw abortErr;
    }
    throw err;
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(payload?.message || `附件解析失败 (${response.status})`);
    error.status = response.status;
    error.payload = payload;
    if (response.status === 401) unauthorizedHandler?.(error);
    throw error;
  }
  return payload;
}

export async function executeAgentProposal(messageId, proposalId, { selectedIndices = null, overrides = null, todayKey = "" } = {}) {
  return request(
    `/ai/agent/proposals/${encodeURIComponent(messageId)}/${encodeURIComponent(proposalId)}/execute`,
    {
      method: "POST",
      body: JSON.stringify({
        ...(Array.isArray(selectedIndices) ? { selectedIndices } : {}),
        ...(overrides && typeof overrides === "object" ? { overrides } : {}),
        ...(todayKey ? { todayKey } : {})
      })
    }
  );
}

export async function rejectAgentProposal(messageId, proposalId) {
  return request(
    `/ai/agent/proposals/${encodeURIComponent(messageId)}/${encodeURIComponent(proposalId)}/reject`,
    { method: "POST" }
  );
}

export async function streamAgentChat({ conversationId = "", message, context = {}, regenerate = false }, { signal, onEvent } = {}) {
  let response;
  try {
    response = await fetch(`${getApiBase()}/ai/agent/chat`, {
      method: "POST",
      credentials: "include",
      signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "X-Requested-With": "fetch"
      },
      body: JSON.stringify({
        ...(conversationId ? { conversationId } : {}),
        message,
        context,
        ...(regenerate ? { regenerate: true } : {})
      })
    });
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      const abortErr = new Error("请求已取消");
      abortErr.name = "AbortError";
      abortErr.code = "ABORTED";
      throw abortErr;
    }
    throw err;
  }

  if (!response.ok) {
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    const error = new Error(payload?.message || `请求失败 (${response.status})`);
    error.status = response.status;
    error.payload = payload;
    if (response.status === 401) unauthorizedHandler?.(error);
    throw error;
  }

  if (!response.body) {
    throw new Error("浏览器不支持流式响应");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  function dispatchBlock(block) {
    if (!block.trim()) return;
    let eventName = "message";
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith("event:")) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trim());
      }
    }
    if (!dataLines.length) return;
    let parsed = null;
    try {
      parsed = JSON.parse(dataLines.join("\n"));
    } catch {
      parsed = { raw: dataLines.join("\n") };
    }
    onEvent?.(eventName, parsed);
  }

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        dispatchBlock(block);
      }
    }
    if (buffer.trim()) dispatchBlock(buffer);
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      const abortErr = new Error("请求已取消");
      abortErr.name = "AbortError";
      abortErr.code = "ABORTED";
      throw abortErr;
    }
    throw err;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

export async function aiBreakdownTask(payload, { signal } = {}) {
  return request("/ai/breakdown", { method: "POST", body: JSON.stringify(payload), signal });
}

export async function aiPolishReport(payload, { signal } = {}) {
  return request("/ai/polish-report", { method: "POST", body: JSON.stringify(payload), signal });
}

export async function aiPolishReportStream(payload, { signal, onEvent } = {}) {
  let response;
  try {
    response = await fetch(`${getApiBase()}/ai/polish-report/stream`, {
      method: "POST",
      credentials: "include",
      signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "X-Requested-With": "fetch"
      },
      body: JSON.stringify(payload || {})
    });
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      const abortErr = new Error("请求已取消");
      abortErr.name = "AbortError";
      abortErr.code = "ABORTED";
      throw abortErr;
    }
    throw err;
  }

  if (!response.ok) {
    let errPayload = null;
    try { errPayload = await response.json(); } catch { errPayload = null; }
    const error = new Error(errPayload?.message || `请求失败 (${response.status})`);
    error.status = response.status;
    error.payload = errPayload;
    if (response.status === 401) unauthorizedHandler?.(error);
    throw error;
  }

  if (!response.body) {
    throw new Error("浏览器不支持流式响应");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let donePayload = null;
  let streamError = null;

  function dispatchBlock(block) {
    if (!block.trim()) return;
    let eventName = "message";
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith("event:")) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trim());
      }
    }
    if (!dataLines.length) return;
    let parsed = null;
    try {
      parsed = JSON.parse(dataLines.join("\n"));
    } catch {
      parsed = { raw: dataLines.join("\n") };
    }
    if (eventName === "done") donePayload = parsed;
    if (eventName === "error") streamError = parsed;
    onEvent?.(eventName, parsed);
  }

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        dispatchBlock(block);
      }
    }
    if (buffer.trim()) dispatchBlock(buffer);
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      const abortErr = new Error("请求已取消");
      abortErr.name = "AbortError";
      abortErr.code = "ABORTED";
      throw abortErr;
    }
    throw err;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  if (streamError) {
    throw Object.assign(new Error(streamError.message || "AI 润色失败，请重试"), { code: streamError.code || "AI_ERROR" });
  }
  return donePayload;
}

export async function aiPolishReportTable(payload, { signal } = {}) {
  return request("/ai/polish-report-table", { method: "POST", body: JSON.stringify(payload), signal });
}

export async function listMentionUsers() {
  const json = await request("/users");
  return json.users || [];
}

export async function createAdminUser(data) {
  const json = await request("/admin/users", {
    method: "POST",
    body: JSON.stringify(data)
  });
  return json.user;
}

export async function updateAdminUser(userId, data) {
  const json = await request(`/admin/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body: JSON.stringify(data)
  });
  return json.user;
}

export async function deleteAdminUser(userId) {
  const json = await request(`/admin/users/${encodeURIComponent(userId)}`, {
    method: "DELETE"
  });
  return json.user;
}

export async function resetAdminUserPassword(userId, password) {
  const json = await request(`/admin/users/${encodeURIComponent(userId)}/password`, {
    method: "POST",
    body: JSON.stringify({ password })
  });
  return json.user;
}

export async function listNotifications(limitOrOptions = 50, offsetArg = 0) {
  const opts = limitOrOptions && typeof limitOrOptions === "object"
    ? limitOrOptions
    : { limit: limitOrOptions, offset: offsetArg };
  const limit = Number.isFinite(Number(opts.limit)) ? Number(opts.limit) : 50;
  const offset = Number.isFinite(Number(opts.offset)) ? Number(opts.offset) : 0;
  const params = new URLSearchParams({ limit: String(limit) });
  if (offset > 0) params.set("offset", String(offset));
  const json = await request(`/notifications?${params.toString()}`);
  return {
    notifications: json.notifications || [],
    unreadCount: Number(json.unreadCount || 0),
    hasMore: Boolean(json.hasMore)
  };
}

export async function markNotificationsRead(ids = []) {
  await request("/notifications/read", {
    method: "POST",
    body: JSON.stringify({ ids })
  });
}

export async function completeNotification(notificationId) {
  await request(`/notifications/${encodeURIComponent(notificationId)}/complete`, {
    method: "POST"
  });
}

export async function completeMentionTask(userId, taskId) {
  const json = await request("/mentions/task-complete", {
    method: "POST",
    body: JSON.stringify({ userId, taskId })
  });
  return json.completedCount || 0;
}

export async function completeMentionPlan(userId, taskId, day, index) {
  const json = await request("/mentions/plan-complete", {
    method: "POST",
    body: JSON.stringify({ userId, taskId, day, index })
  });
  return json.completedCount || 0;
}

// ---- workspace state (revision based optimistic concurrency) ----

export async function loadWorkspaceState(workspaceId) {
  const json = await request(statePath(workspaceId));
  return {
    state: json?.state || null,
    revision: Number(json?.revision || 0),
    updatedAt: json?.updatedAt || null
  };
}

export async function loadWorkspaceMeta(workspaceId) {
  const json = await request(statePath(workspaceId, "/meta"));
  return {
    revision: Number(json?.revision || 0),
    updatedAt: json?.updatedAt || null
  };
}

// Throws an error with `error.conflict = { state, revision, updatedAt }` on 409.
export async function saveWorkspaceState(workspaceId, state, baseRevision) {
  try {
    const json = await request(statePath(workspaceId), {
      method: "PUT",
      body: JSON.stringify({ state, baseRevision })
    });
    return {
      revision: Number(json?.revision || 0),
      lastModified: typeof json?.lastModified === "number" ? json.lastModified : Date.now(),
      merged: Boolean(json?.merged),
      state: json?.state || null
    };
  } catch (error) {
    if (error?.status === 409 && typeof error?.payload?.revision === "number") {
      error.conflict = {
        state: error.payload.state || null,
        revision: error.payload.revision,
        updatedAt: error.payload.updatedAt || null
      };
    }
    throw error;
  }
}

export function getUtf8ByteLength(text) {
  try {
    return new TextEncoder().encode(String(text || "")).length;
  } catch {
    return String(text || "").length * 3;
  }
}

// Best-effort save while the page is being closed. Browsers cap keepalive bodies at ~64 KiB UTF-8 bytes.
export function saveWorkspaceStateOnExit(workspaceId, state, baseRevision) {
  try {
    const body = JSON.stringify({ state, baseRevision });
    if (getUtf8ByteLength(body) > 60000) return false;
    fetch(`${getApiBase()}${statePath(workspaceId)}`, {
      method: "PUT",
      body,
      keepalive: true,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch"
      }
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}
