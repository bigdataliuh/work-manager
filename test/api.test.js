// Integration tests for the API. Requires a MySQL database.
//
//   TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3307 TEST_DB_USER=root TEST_DB_PASSWORD=test TEST_DB_NAME=wm_test node --test test/
//
// Skipped automatically when TEST_DB_HOST is not set.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const enabled = Boolean(process.env.TEST_DB_HOST);
const PORT = 18787 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}/api`;
const ADMIN_PASSWORD = "admin-test-password";

let serverProcess;

function cookieJar() {
  let cookie = "";
  return {
    async call(path, { method = "GET", body } = {}) {
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
          ...(cookie ? { Cookie: cookie } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const setCookie = response.headers.get("set-cookie");
      if (setCookie) cookie = setCookie.split(";")[0];
      let json = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }
      return { status: response.status, json, headers: response.headers };
    }
  };
}

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("server did not start");
}

describe("api", { skip: !enabled && "TEST_DB_HOST not set" }, () => {
  before(async () => {
    const mysql = (await import("mysql2/promise")).default;
    const admin = await mysql.createConnection({
      host: process.env.TEST_DB_HOST,
      port: Number(process.env.TEST_DB_PORT || 3306),
      user: process.env.TEST_DB_USER || "root",
      password: process.env.TEST_DB_PASSWORD || ""
    });
    const dbName = process.env.TEST_DB_NAME || "wm_test";
    assert.match(dbName, /test/i, `Refusing to DROP non-test database: ${dbName}`);
    await admin.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await admin.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4`);
    await admin.end();

    serverProcess = spawn(process.execPath, [fileURLToPath(new URL("../server/index.js", import.meta.url))], {
      env: {
        ...process.env,
        PORT: String(PORT),
        HOST: "127.0.0.1",
        DB_HOST: process.env.TEST_DB_HOST,
        DB_PORT: process.env.TEST_DB_PORT || "3306",
        DB_USER: process.env.TEST_DB_USER || "root",
        DB_PASSWORD: process.env.TEST_DB_PASSWORD || "",
        DB_NAME: dbName,
        ADMIN_USERNAME: "admin",
        ADMIN_PASSWORD,
        CORS_ORIGIN: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    serverProcess.stderr.on("data", (chunk) => {
      if (process.env.TEST_VERBOSE) process.stderr.write(chunk);
    });
    await waitForServer();
  });

  after(async () => {
    if (serverProcess && serverProcess.exitCode === null) {
      serverProcess.kill("SIGTERM");
      await once(serverProcess, "exit");
    }
  });

  test("health endpoints", async () => {
    const jar = cookieJar();
    assert.equal((await jar.call("/health")).status, 200);
    const ready = await jar.call("/health/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.json.db, "ok");
  });

  test("no CORS headers and no X-Powered-By by default", async () => {
    const response = await fetch(`${BASE}/health`, { headers: { Origin: "https://evil.example" } });
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.equal(response.headers.get("x-powered-by"), null);
  });

  test("login uses httpOnly cookie only and never returns the token", async () => {
    const jar = cookieJar();
    const bad = await jar.call("/auth/login", { method: "POST", body: { username: "admin", password: "wrong-password" } });
    assert.equal(bad.status, 401);

    const response = await fetch(`${BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: ADMIN_PASSWORD })
    });
    assert.equal(response.status, 200);
    const json = await response.json();
    assert.equal(json.sessionToken, undefined);
    assert.equal(json.user.username, "admin");
    assert.match(response.headers.get("set-cookie") || "", /HttpOnly/i);

    const unauth = await cookieJar().call("/auth/me");
    assert.equal(unauth.status, 401);
  });

  test("bearer tokens are not accepted", async () => {
    const response = await fetch(`${BASE}/auth/me`, { headers: { Authorization: "Bearer anything" } });
    assert.equal(response.status, 401);
  });

  test("state: optimistic concurrency, server timestamps, history, meta", async () => {
    const jar = cookieJar();
    await jar.call("/auth/login", { method: "POST", body: { username: "admin", password: ADMIN_PASSWORD } });

    const initial = await jar.call("/state");
    assert.equal(initial.status, 200);
    assert.equal(initial.json.revision, 0);

    const task = { id: "t1", name: "Task one", category: "日常任务", dailyActions: {} };
    const first = await jar.call("/state", { method: "PUT", body: { state: { tasks: [task], _lastModified: 1 }, baseRevision: 0 } });
    assert.equal(first.status, 200);
    assert.equal(first.json.revision, 1);
    assert.ok(first.json.lastModified > 1000, "server sets _lastModified");

    const second = await jar.call("/state", { method: "PUT", body: { state: { tasks: [{ ...task, name: "Task one v2" }] }, baseRevision: 1 } });
    assert.equal(second.json.revision, 2);

    // stale base -> 409 with latest state, nothing overwritten
    const stale = await jar.call("/state", { method: "PUT", body: { state: { tasks: [] }, baseRevision: 1 } });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.revision, 2);
    assert.equal(stale.json.state.tasks[0].name, "Task one v2");

    const meta = await jar.call("/state/meta");
    assert.equal(meta.json.revision, 2);

    const latest = await jar.call("/state");
    assert.equal(latest.json.state.tasks[0].name, "Task one v2");
  });

  test("state: invalid payloads are rejected", async () => {
    const jar = cookieJar();
    await jar.call("/auth/login", { method: "POST", body: { username: "admin", password: ADMIN_PASSWORD } });
    const meta = await jar.call("/state/meta");
    for (const state of [[], { tasks: "x" }, { tasks: [{ name: "no id" }] }, { tasks: [{ id: "x".repeat(65), name: "long id" }] }]) {
      const response = await jar.call("/state", { method: "PUT", body: { state, baseRevision: meta.json.revision } });
      assert.equal(response.status, 400, JSON.stringify(state).slice(0, 60));
    }
  });

  test("users: create, @mention projection, role preserved on partial update", async () => {
    const jar = cookieJar();
    await jar.call("/auth/login", { method: "POST", body: { username: "admin", password: ADMIN_PASSWORD } });

    const created = await jar.call("/admin/users", {
      method: "POST",
      body: { username: "manager", displayName: "Manager", password: "manager-password", role: "admin", adminLevel: 2 }
    });
    assert.equal(created.status, 201);
    const managerId = created.json.user.id;

    const user = await jar.call("/admin/users", { method: "POST", body: { username: "alice", displayName: "Alice", password: "alice-password" } });
    assert.equal(user.status, 201);

    // PATCH without role must not demote an admin
    const patched = await jar.call(`/admin/users/${managerId}`, { method: "PATCH", body: { displayName: "Manager 2" } });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.user.role, "admin");

    const alice = cookieJar();
    const aliceLogin = await alice.call("/auth/login", { method: "POST", body: { username: "alice", password: "alice-password" } });
    assert.equal(aliceLogin.status, 200);
    assert.equal(aliceLogin.json.user.mustChangePassword, true);

    // Forced first-login password change blocks business endpoints until completed
    const blocked = await alice.call("/users");
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.code, "PASSWORD_CHANGE_REQUIRED");

    const weakChange = await alice.call("/auth/password", { method: "POST", body: { currentPassword: "alice-password", newPassword: "lowercaseonly" } });
    assert.equal(weakChange.status, 400);
    assert.equal(weakChange.json.code, "WEAK_PASSWORD");

    const strongChange = await alice.call("/auth/password", { method: "POST", body: { currentPassword: "alice-password", newPassword: "AlicePass123" } });
    assert.equal(strongChange.status, 200);
    assert.equal(strongChange.json.user.mustChangePassword, false);

    const mentionUsers = await alice.call("/users");
    assert.equal(mentionUsers.status, 200);
    for (const item of mentionUsers.json.users) {
      assert.ok(item.id && item.username && item.displayName);
      assert.notEqual(item.username, "admin");
    }

    // regular users cannot read other workspaces or admin endpoints
    assert.equal((await alice.call(`/state?userId=${managerId}`)).status, 403);
    assert.equal((await alice.call("/admin/users")).status, 403);
  });

  test("mentions create notifications in one batch", async () => {
    const admin = cookieJar();
    await admin.call("/auth/login", { method: "POST", body: { username: "admin", password: ADMIN_PASSWORD } });
    const meta = await admin.call("/state/meta");
    const state = {
      tasks: [
        {
          id: "m1",
          name: "Mention @alice and @manager",
          dailyActions: { "2026-12-18": [{ title: "plan @alice", content: "" }] }
        }
      ]
    };
    const saved = await admin.call("/state", { method: "PUT", body: { state, baseRevision: meta.json.revision } });
    assert.equal(saved.status, 200);

    const alice = cookieJar();
    await alice.call("/auth/login", { method: "POST", body: { username: "alice", password: "AlicePass123" } });
    const inbox = await alice.call("/notifications");
    assert.equal(inbox.json.notifications.length, 2);

    // invalid ids must not mark everything as read
    await alice.call("/notifications/read", { method: "POST", body: { ids: ["abc"] } });
    assert.equal((await alice.call("/notifications")).json.unreadCount, 2);

    // LIKE wildcards in taskId must not match other tasks
    const wildcard = await admin.call("/mentions/task-complete", { method: "POST", body: { taskId: "%" } });
    assert.equal(wildcard.json.completedCount, 0);
    const exact = await admin.call("/mentions/task-complete", { method: "POST", body: { taskId: "m1" } });
    assert.ok(exact.json.completedCount >= 1);
  });

  test("change own password revokes other sessions", async () => {
    const deviceA = cookieJar();
    const deviceB = cookieJar();
    await deviceA.call("/auth/login", { method: "POST", body: { username: "alice", password: "AlicePass123" } });
    await deviceB.call("/auth/login", { method: "POST", body: { username: "alice", password: "AlicePass123" } });

    const wrong = await deviceA.call("/auth/password", { method: "POST", body: { currentPassword: "nope-nope", newPassword: "AliceNewPass456" } });
    assert.equal(wrong.status, 400);

    const ok = await deviceA.call("/auth/password", { method: "POST", body: { currentPassword: "AlicePass123", newPassword: "AliceNewPass456" } });
    assert.equal(ok.status, 200);
    assert.equal((await deviceA.call("/auth/me")).status, 200);
    assert.equal((await deviceB.call("/auth/me")).status, 401);

    const relogin = await cookieJar().call("/auth/login", { method: "POST", body: { username: "alice", password: "AliceNewPass456" } });
    assert.equal(relogin.status, 200);
  });

  test("concurrent first saves do not produce 500s", async () => {
    const admin = cookieJar();
    await admin.call("/auth/login", { method: "POST", body: { username: "admin", password: ADMIN_PASSWORD } });
    const created = await admin.call("/admin/users", { method: "POST", body: { username: "bob", displayName: "Bob", password: "bob-password" } });
    const bobId = created.json.user.id;

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        admin.call(`/state?userId=${bobId}`, { method: "PUT", body: { state: { tasks: [{ id: `b${index}`, name: `B${index}` }] }, baseRevision: 0 } })
      )
    );
    const statuses = results.map((result) => result.status).sort();
    assert.equal(statuses.filter((status) => status === 200).length, 1, statuses.join(","));
    assert.equal(statuses.filter((status) => status === 409).length, 5, statuses.join(","));
  });

  test("login brute force is throttled", async () => {
    const jar = cookieJar();
    let lastStatus = 0;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      lastStatus = (await jar.call("/auth/login", { method: "POST", body: { username: "bob", password: "wrong-password" } })).status;
    }
    assert.equal(lastStatus, 429);
  });
});
