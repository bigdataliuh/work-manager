import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import mysql from "mysql2";

import {
  SESSION_COOKIE,
  canAccessUserWorkspace,
  canManageUserAccount,
  hashPassword,
  isSuperAdmin,
  presentUserForActor,
  readSessionCookie,
  verifyPassword
} from "../server/auth-repository.js";
import { validateStatePayload } from "../server/state-repository.js";

const scryptAsync = promisify(crypto.scrypt);

const superAdmin = { id: 1, username: "admin", displayName: "Super", role: "admin", adminLevel: 1, isActive: true };
const level1Admin = { id: 2, username: "boss", displayName: "Boss", role: "admin", adminLevel: 1, isActive: true };
const level2Admin = { id: 3, username: "lead", displayName: "Lead", role: "admin", adminLevel: 2, isActive: true };
const level3Admin = { id: 4, username: "ops", displayName: "Ops", role: "admin", adminLevel: 3, isActive: true };
const alice = { id: 5, username: "alice", displayName: "Alice", role: "user", isActive: true };
const bob = { id: 6, username: "bob", displayName: "Bob", role: "user", isActive: true };

describe("auth permission matrix", () => {
  test("isSuperAdmin recognizes only the configured super admin", () => {
    assert.equal(isSuperAdmin(superAdmin), true);
    assert.equal(isSuperAdmin(level1Admin), false);
    assert.equal(isSuperAdmin(alice), false);
    assert.equal(isSuperAdmin(null), false);
  });

  test("canAccessUserWorkspace enforces self, role, and admin hierarchy", () => {
    // Everyone can access their own workspace
    for (const user of [superAdmin, level1Admin, level2Admin, level3Admin, alice]) {
      assert.equal(canAccessUserWorkspace(user, user), true);
    }

    // Regular users cannot access any other workspace
    assert.equal(canAccessUserWorkspace(alice, bob), false);
    assert.equal(canAccessUserWorkspace(alice, superAdmin), false);

    // Super admin accesses everyone
    for (const target of [level1Admin, level2Admin, level3Admin, alice]) {
      assert.equal(canAccessUserWorkspace(superAdmin, target), true);
    }

    // Non-super admins can never access superAdmin
    assert.equal(canAccessUserWorkspace(level1Admin, superAdmin), false);
    assert.equal(canAccessUserWorkspace(level2Admin, superAdmin), false);
    assert.equal(canAccessUserWorkspace(level3Admin, superAdmin), false);

    // Level 1 admin can view other non-super admins and users
    assert.equal(canAccessUserWorkspace(level1Admin, level2Admin), true);
    assert.equal(canAccessUserWorkspace(level1Admin, level3Admin), true);
    assert.equal(canAccessUserWorkspace(level1Admin, alice), true);

    // Level 2 admin can view level 3 admins and users, not level 1/2
    assert.equal(canAccessUserWorkspace(level2Admin, level1Admin), false);
    assert.equal(canAccessUserWorkspace(level2Admin, level3Admin), true);
    assert.equal(canAccessUserWorkspace(level2Admin, alice), true);

    // Level 3 admin can view regular users only, not other admins
    assert.equal(canAccessUserWorkspace(level3Admin, level2Admin), false);
    assert.equal(canAccessUserWorkspace(level3Admin, alice), true);
  });

  test("canManageUserAccount restricts self-management and admin management", () => {
    // Nobody can manage themselves
    assert.equal(canManageUserAccount(superAdmin, superAdmin), false);
    assert.equal(canManageUserAccount(level1Admin, level1Admin), false);

    // Super admin manages everyone else
    assert.equal(canManageUserAccount(superAdmin, level1Admin), true);
    assert.equal(canManageUserAccount(superAdmin, alice), true);

    // Non-super admins manage regular users only, never other admins
    assert.equal(canManageUserAccount(level1Admin, level2Admin), false);
    assert.equal(canManageUserAccount(level2Admin, level3Admin), false);
    assert.equal(canManageUserAccount(level3Admin, alice), true);
    assert.equal(canManageUserAccount(alice, bob), false);
  });

  test("presentUserForActor hides adminLevel from non-super-admins", () => {
    assert.equal(presentUserForActor(superAdmin, level2Admin).adminLevel, 2);
    assert.equal("adminLevel" in presentUserForActor(level1Admin, level2Admin), false);
    assert.equal("adminLevel" in presentUserForActor(alice, level2Admin), false);
  });

  test("readSessionCookie extracts URL-encoded session token", () => {
    const req = { headers: { cookie: `other=1; ${SESSION_COOKIE}=abc%2Bdef; trailing=2` } };
    assert.equal(readSessionCookie(req), "abc+def");
    assert.equal(readSessionCookie({ headers: {} }), "");
  });
});

describe("validateStatePayload", () => {
  test("accepts valid workspace state", () => {
    assert.doesNotThrow(() =>
      validateStatePayload({
        schemaVersion: 4,
        categories: ["日常任务"],
        tasks: [{ id: "t1", name: "Task 1", dailyActions: { "2026-12-18": [{ title: "A", content: "" }] } }],
        archivedTasks: []
      })
    );
  });

  test("rejects malformed payloads", () => {
    const badPayloads = [
      null,
      "string",
      [],
      { tasks: "not-array" },
      { archivedTasks: {} },
      { tasks: [null] },
      { tasks: [{ name: "missing id" }] },
      { tasks: [{ id: "a".repeat(65), name: "too long id" }] },
      { tasks: [{ id: "t1", name: 123 }] },
      { tasks: [{ id: "t1", dailyActions: [] }] },
      { categories: "not-array" },
      { categories: [123] }
    ];
    for (const payload of badPayloads) {
      assert.throws(() => validateStatePayload(payload), (error) => error?.code === "INVALID_STATE");
    }
  });
});

describe("password hashing and mysql bulk insert formatting", () => {
  test("hashPassword produces scrypt2 format and verifies correctly", async () => {
    const hash = await hashPassword("correct-horse-battery");
    assert.match(hash, /^scrypt2\$32768\$8\$3\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    assert.equal(await verifyPassword("correct-horse-battery", hash), true);
    assert.equal(await verifyPassword("wrong-password", hash), false);
  });

  test("verifyPassword remains compatible with legacy scrypt hashes", async () => {
    const salt = "0123456789abcdef0123456789abcdef";
    const derived = await scryptAsync("legacy-password", salt, 64);
    const legacyHash = `scrypt$${salt}$${derived.toString("hex")}`;
    assert.equal(await verifyPassword("legacy-password", legacyHash), true);
    assert.equal(await verifyPassword("other-password", legacyHash), false);
  });

  test("mysql2 expands VALUES ? for bulk notification insert", () => {
    const sql = mysql.format(
      "INSERT INTO notifications (a, b) VALUES ? ON DUPLICATE KEY UPDATE id = id",
      [[[1, "x"], [2, "y"]]]
    );
    assert.equal(sql, "INSERT INTO notifications (a, b) VALUES (1, 'x'), (2, 'y') ON DUPLICATE KEY UPDATE id = id");
  });
});
