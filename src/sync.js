export const DEFAULT_WORKSPACE_ID = "primary";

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
  const response = await fetch(`${getApiBase()}${path}`, {
    ...options,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const error = new Error(payload?.message || `Request failed: ${response.status}`);
    error.status = response.status;
    error.payload = payload;
    throw error;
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
  await request("/auth/password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword })
  });
}

export async function listAdminUsers() {
  const json = await request("/admin/users");
  return json.users || [];
}

export async function getTeamOverview({ today, weekStart, weekEnd } = {}) {
  const params = new URLSearchParams();
  if (today) params.set("today", today);
  if (weekStart) params.set("weekStart", weekStart);
  if (weekEnd) params.set("weekEnd", weekEnd);
  const query = params.toString();
  const json = await request(`/team/overview${query ? `?${query}` : ""}`);
  return json.members || [];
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

export async function listNotifications(limit = 50) {
  const json = await request(`/notifications?limit=${encodeURIComponent(limit)}`);
  return {
    notifications: json.notifications || [],
    unreadCount: Number(json.unreadCount || 0)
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
      lastModified: typeof json?.lastModified === "number" ? json.lastModified : Date.now()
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

// Best-effort save while the page is being closed. Browsers cap keepalive bodies at ~64KB.
export function saveWorkspaceStateOnExit(workspaceId, state, baseRevision) {
  try {
    const body = JSON.stringify({ state, baseRevision });
    if (body.length > 60000) return false;
    fetch(`${getApiBase()}${statePath(workspaceId)}`, {
      method: "PUT",
      body,
      keepalive: true,
      credentials: "include",
      headers: { "Content-Type": "application/json" }
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}
