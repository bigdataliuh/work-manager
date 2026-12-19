import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { extractJsonFromText, localParseNaturalInput, normalizeAiText, normalizeMentionTextToChinese } from "../server/ai-service.js";
import {
  canAccessTeamOverview,
  canAccessUserWorkspace,
  canManageUserAccount,
  getHierarchyRank,
  isDepartmentManager,
  isRootAdmin,
  isSuperAdmin,
  maskUsernameForActor,
  presentUserForActor,
  validateStrongPassword
} from "../server/auth-repository.js";
import { buildUserMentionMap, resolveMentionedUsers } from "../server/notification-repository.js";
import { COMPANY_DEPARTMENTS, COMPANY_USERS, RETIRED_USERNAMES } from "../server/seed-company-org.js";
import { decryptSecret, encryptSecret, maskSecret } from "../server/crypto-utils.js";
import { signDingTalkUrl, validateDingTalkWebhookUrl } from "../server/dingtalk-service.js";
import { buildWorkReport, getIsoWeekInfo, getMonthBounds, normalizeData, normalizeTask, sameContent } from "../src/data.js";
import {
  dailyActionsFingerprint,
  hydrateActionRow,
  hydrateTaskRow,
  mergeWorkspaceStatesThreeWay,
  normalizeTaskServer,
  taskFieldsFingerprint
} from "../server/task-repository.js";
import {
  appendUserMention,
  findMentionedUsers,
  findMentionTriggerAtCaret,
  formatMentionToken,
  groupUsersByDepartment,
  rankMentionCandidates,
  removeUserMention
} from "../src/mentions.js";

describe("V2.1 department isolation permission matrix", () => {
  const superAdmin = { id: 1, username: "admin", role: "admin", adminLevel: 1, departmentId: null, deptRole: "member" };
  const rdManager = { id: 2, username: "rd_mgr", role: "user", departmentId: 10, deptRole: "manager" };
  const rdChildDev = { id: 3, username: "fe_dev", role: "user", departmentId: 11, deptRole: "member" };
  const rdSameDev = { id: 4, username: "be_dev", role: "user", departmentId: 10, deptRole: "member" };
  const salesManager = { id: 5, username: "sales_mgr", role: "admin", adminLevel: 3, departmentId: 20, deptRole: "manager" };
  const salesMember = { id: 6, username: "sales_a", role: "user", departmentId: 20, deptRole: "member" };

  test("department managers (even role=user) see own dept + sub-depts, NEVER other depts", () => {
    const rdSubtree = new Set([10, 11]);
    assert.equal(isDepartmentManager(rdManager), true);
    assert.equal(canAccessTeamOverview(rdManager), true);
    assert.equal(canAccessTeamOverview(rdSameDev), false);

    assert.equal(canAccessUserWorkspace(rdManager, rdSameDev, { allowedDeptIds: rdSubtree }), true);
    assert.equal(canAccessUserWorkspace(rdManager, rdChildDev, { allowedDeptIds: rdSubtree }), true);
    // Strict cross-department isolation
    assert.equal(canAccessUserWorkspace(rdManager, salesMember, { allowedDeptIds: rdSubtree }), false);
    assert.equal(canAccessUserWorkspace(rdManager, salesManager, { allowedDeptIds: rdSubtree }), false);
    // Non-admin dept manager cannot delete/manage accounts
    assert.equal(canManageUserAccount(rdManager, rdSameDev, { allowedDeptIds: rdSubtree }), false);
  });

  test("department-scoped sub-admin is strictly isolated to own department", () => {
    const salesSubtree = new Set([20]);
    assert.equal(canAccessUserWorkspace(salesManager, salesMember, { allowedDeptIds: salesSubtree }), true);
    assert.equal(canManageUserAccount(salesManager, salesMember, { allowedDeptIds: salesSubtree }), true);
    assert.equal(canAccessUserWorkspace(salesManager, rdSameDev, { allowedDeptIds: salesSubtree }), false);
    assert.equal(canManageUserAccount(salesManager, rdSameDev, { allowedDeptIds: salesSubtree }), false);
    assert.equal(canAccessUserWorkspace(salesManager, superAdmin, { allowedDeptIds: salesSubtree }), false);
  });

  test("regular members cannot view teammates' workspaces even inside the same department", () => {
    assert.equal(canAccessUserWorkspace(rdSameDev, rdChildDev), false);
    assert.equal(canAccessUserWorkspace(rdSameDev, rdManager), false);
    assert.equal(canAccessUserWorkspace(rdSameDev, rdSameDev), true);
  });

  test("super admin has company-wide visibility across all departments", () => {
    for (const target of [rdManager, rdChildDev, salesManager, salesMember]) {
      assert.equal(canAccessUserWorkspace(superAdmin, target), true);
      assert.equal(canManageUserAccount(superAdmin, target), true);
    }
  });
});

describe("V2.2 strong password, stealth root admin & company org roster", () => {
  test("validateStrongPassword requires >=8 chars with uppercase, lowercase, and digit", () => {
    for (const strong of ["Jswc2026", "Abcdef12", "MyPass#99"]) {
      assert.doesNotThrow(() => validateStrongPassword(strong));
    }
    assert.throws(() => validateStrongPassword("Ab1"), (err) => err?.code === "INVALID_PASSWORD");
    for (const weak of ["chenhong", "abcdefgh", "ABCDEF12", "abcdef12", "12345678", "Abcdefgh"]) {
      assert.throws(() => validateStrongPassword(weak), (err) => err?.code === "WEAK_PASSWORD");
    }
  });

  test("hidden ops root admin is strictly invisible to all non-root users while work account liuhao acts as regular dept manager", () => {
    const rootAdmin = {
      id: 1, username: "admin", displayName: "管理员", role: "admin", adminLevel: 1,
      isSuperAdmin: true, departmentId: null, departmentName: "", deptRole: "member", isActive: true
    };
    const liuhao = {
      id: 50, username: "liuhao", displayName: "刘昊", jobTitle: "数智拓展总监", role: "user",
      isSuperAdmin: false, departmentId: 51, departmentName: "数智拓展", deptRole: "manager", isActive: true
    };
    const chenhong = {
      id: 2, username: "chenhong", displayName: "陈虹", role: "admin", adminLevel: 1,
      isSuperAdmin: true, departmentId: null, departmentName: "", deptRole: "member", isActive: true
    };
    const lvshufei = {
      id: 3, username: "lvshufei", displayName: "吕菽菲", role: "admin", adminLevel: 1,
      isSuperAdmin: true, departmentId: null, departmentName: "", deptRole: "member", isActive: true
    };
    const zhangli = {
      id: 4, username: "zhangli", displayName: "张莉", role: "user",
      isSuperAdmin: false, departmentId: null, departmentName: "", deptRole: "member", isActive: true
    };
    const liuhaiqing = {
      id: 5, username: "liuhaiqing", displayName: "刘海庆", role: "user",
      isSuperAdmin: false, departmentId: 50, departmentName: "数智产品部", deptRole: "manager", isActive: true
    };
    const miaocencen = {
      id: 6, username: "miaocencen", displayName: "缪岑岑", role: "user",
      isSuperAdmin: false, departmentId: 30, departmentName: "会展事业部", deptRole: "manager", isActive: true
    };

    assert.equal(isSuperAdmin(chenhong), true);
    assert.equal(isSuperAdmin(lvshufei), true);
    assert.equal(isSuperAdmin(rootAdmin), true);
    assert.equal(isRootAdmin(rootAdmin), true);
    assert.equal(isRootAdmin(chenhong), false);
    assert.equal(isRootAdmin(lvshufei), false);
    assert.equal(isRootAdmin(liuhao), false);
    assert.equal(isSuperAdmin(liuhao), false);

    // Hidden ops root admin is completely invisible and unmanageable to EVERYONE else (including 陈虹 & 吕菽菲)
    for (const viewer of [chenhong, lvshufei, liuhaiqing, liuhao, zhangli]) {
      assert.equal(canAccessUserWorkspace(viewer, rootAdmin), false);
      assert.equal(canManageUserAccount(viewer, rootAdmin), false);
      assert.equal(maskUsernameForActor(viewer, "admin"), "system");
      const masked = presentUserForActor(viewer, rootAdmin);
      assert.equal(masked.username, "system");
      assert.equal(masked.role, "user");
      assert.equal(masked.isSuperAdmin, false);
      assert.equal(masked.adminLevel, undefined);
    }

    // Root itself retains full ops visibility and identity
    const selfView = presentUserForActor(rootAdmin, rootAdmin);
    assert.equal(selfView.username, "admin");
    assert.equal(selfView.displayName, "管理员");
    assert.equal(selfView.role, "admin");
    assert.equal(selfView.isSuperAdmin, true);
    assert.equal(maskUsernameForActor(rootAdmin, "admin"), "admin");
    assert.equal(canAccessUserWorkspace(rootAdmin, rootAdmin), true);
    assert.equal(canAccessUserWorkspace(rootAdmin, chenhong), true);
    assert.equal(canManageUserAccount(rootAdmin, chenhong), true);

    // Work account liuhao has strictly normal department-manager permissions (no global admin powers)
    assert.equal(canAccessTeamOverview(liuhao), true);
    assert.equal(canAccessUserWorkspace(liuhao, chenhong), false);
    assert.equal(canAccessUserWorkspace(liuhao, miaocencen, { allowedDeptIds: new Set([51]) }), false);
    assert.equal(canAccessUserWorkspace(chenhong, liuhao), true);
    assert.equal(canAccessUserWorkspace(lvshufei, liuhao), true);
    assert.equal(canAccessUserWorkspace(liuhaiqing, liuhao, { allowedDeptIds: new Set([50, 51, 52, 53, 54]) }), true);
    assert.equal(canAccessUserWorkspace(miaocencen, liuhao, { allowedDeptIds: new Set([30]) }), false);
    assert.equal(canAccessTeamOverview(zhangli), false);
    assert.equal(canAccessUserWorkspace(zhangli, liuhao), false);
    assert.equal(canAccessUserWorkspace(zhangli, chenhong), false);
    assert.equal(canManageUserAccount(chenhong, zhangli), true);
  });

  test("strict peer isolation: peers and superiors are NEVER visible across or within departments", () => {
    const chenhong = { id: 2, username: "chenhong", jobTitle: "董事长", role: "admin", adminLevel: 1, isSuperAdmin: true, departmentId: null, deptRole: "member" };
    const lvshufei = { id: 3, username: "lvshufei", jobTitle: "总经理", role: "admin", adminLevel: 1, isSuperAdmin: true, departmentId: null, deptRole: "member" };
    const liuhaiqing = { id: 10, username: "liuhaiqing", jobTitle: "副总经理", role: "user", departmentId: 50, deptRole: "manager" };
    const tanglinchao = { id: 11, username: "tanglinchao", jobTitle: "数智产品部部长", role: "user", departmentId: 50, deptRole: "manager" };
    const liuhao = { id: 50, username: "liuhao", jobTitle: "数智拓展总监", role: "user", departmentId: 51, deptRole: "manager" };
    const xuqin = { id: 12, username: "xuqin", jobTitle: "总监", role: "user", departmentId: 52, deptRole: "manager" };
    const zhangchangjian = { id: 20, username: "zhangchangjian", jobTitle: "副总经理", role: "user", departmentId: 40, deptRole: "manager" };
    const zhangxiaoyue = { id: 21, username: "zhangxiaoyue", jobTitle: "文旅事业部副部长", role: "user", departmentId: 41, deptRole: "manager" };
    const chaiyu = { id: 22, username: "chaiyu", jobTitle: "展览设计研究院院长", role: "user", departmentId: 42, deptRole: "manager" };
    const miaocencen = { id: 30, username: "miaocencen", jobTitle: "副总经理", role: "user", departmentId: 30, deptRole: "manager" };
    const jiangyizhen = { id: 31, username: "jiangyizhen", jobTitle: "会展事业部部长", role: "user", departmentId: 30, deptRole: "manager" };
    const liyong = { id: 32, username: "liyong", jobTitle: "会展事业部副部长", role: "user", departmentId: 30, deptRole: "manager" };
    const chenchen = { id: 33, username: "chenchen", jobTitle: "", role: "user", departmentId: 30, deptRole: "member" };
    const zhaoyue = { id: 34, username: "zhaoyue", jobTitle: "", role: "user", departmentId: 30, deptRole: "member" };
    const zhangyingbo = { id: 40, username: "zhangyingbo", jobTitle: "财务总监", role: "user", departmentId: 20, deptRole: "manager" };
    const lvhui = { id: 41, username: "lvhui", jobTitle: "财务部部长", role: "user", departmentId: 20, deptRole: "manager" };
    const luliqing = { id: 42, username: "luliqing", jobTitle: "财务主管", role: "user", departmentId: 20, deptRole: "member" };
    const zhangli = { id: 50, username: "zhangli", jobTitle: "市场总监", role: "user", departmentId: 70, deptRole: "manager" };
    const shaoying = { id: 51, username: "shaoying", jobTitle: "办公室主任", role: "user", departmentId: 10, deptRole: "manager" };
    const guoyajing = { id: 52, username: "guoyajing", jobTitle: "项目经理", role: "user", departmentId: 60, deptRole: "manager" };
    const peerMgrA = { id: 60, username: "peera", jobTitle: "副部长", role: "user", departmentId: 90, deptRole: "manager" };
    const peerMgrB = { id: 61, username: "peerb", jobTitle: "副部长", role: "user", departmentId: 90, deptRole: "manager" };

    // 0. Exact 5-level company hierarchy parity verification
    // Level 1: 董事长(10) > 总经理(15)
    assert.equal(getHierarchyRank(chenhong), 10);
    assert.equal(getHierarchyRank(lvshufei), 15);
    // Level 2 peers (20): 刘海庆、张昌健、缪岑岑、张颖波
    for (const vp of [liuhaiqing, zhangchangjian, miaocencen, zhangyingbo]) {
      assert.equal(getHierarchyRank(vp), 20, `${vp.username} should be Level 2 (20)`);
    }
    // Level 3 peers (30): 邵颖、郭雅婧、张莉、张箫月、柴彧、汤林超、吕慧、姜懿珍、李勇
    for (const head of [shaoying, guoyajing, zhangli, zhangxiaoyue, chaiyu, tanglinchao, lvhui, jiangyizhen, liyong]) {
      assert.equal(getHierarchyRank(head), 30, `${head.username} should be Level 3 (30)`);
    }
    // Level 4 peers (40): 刘昊、徐秦
    for (const subHead of [liuhao, xuqin]) {
      assert.equal(getHierarchyRank(subHead), 40, `${subHead.username} should be Level 4 (40)`);
    }
    // Level 5 (50): 普通员工
    for (const staff of [chenchen, zhaoyue, luliqing]) {
      assert.equal(getHierarchyRank(staff), 50, `${staff.username} should be Level 5 (50)`);
    }

    // 1. Chairman > GM (GM cannot view or manage Chairman)
    assert.equal(canAccessUserWorkspace(chenhong, lvshufei), true);
    assert.equal(canAccessUserWorkspace(lvshufei, chenhong), false);
    assert.equal(canManageUserAccount(lvshufei, chenhong), false);

    // 2. Sibling VPs / Level-1 heads NEVER see each other
    const szSubtree = new Set([50, 51, 52, 53, 54]);
    const wlSubtree = new Set([40, 41, 42]);
    const hzSubtree = new Set([30]);
    const cwSubtree = new Set([20]);
    const scSubtree = new Set([70]);
    assert.equal(canAccessUserWorkspace(liuhaiqing, zhangchangjian, { allowedDeptIds: szSubtree }), false);
    assert.equal(canAccessUserWorkspace(liuhaiqing, miaocencen, { allowedDeptIds: szSubtree }), false);
    assert.equal(canAccessUserWorkspace(zhangchangjian, liuhaiqing, { allowedDeptIds: wlSubtree }), false);
    assert.equal(canAccessUserWorkspace(miaocencen, zhangyingbo, { allowedDeptIds: hzSubtree }), false);
    assert.equal(canAccessUserWorkspace(zhangyingbo, miaocencen, { allowedDeptIds: cwSubtree }), false);
    assert.equal(canAccessUserWorkspace(zhangli, miaocencen, { allowedDeptIds: scSubtree }), false);
    assert.equal(canAccessUserWorkspace(zhangli, zhangli, { allowedDeptIds: scSubtree }), true);

    // 3. Sibling Level-2 heads NEVER see each other
    assert.equal(canAccessUserWorkspace(zhangxiaoyue, chaiyu, { allowedDeptIds: new Set([41]) }), false);
    assert.equal(canAccessUserWorkspace(chaiyu, zhangxiaoyue, { allowedDeptIds: new Set([42]) }), false);
    assert.equal(canAccessUserWorkspace(xuqin, liuhao, { allowedDeptIds: new Set([52, 53, 54]) }), false);

    // 4. Same-department vertical hierarchy: strictly top-down ONLY; peers inside same dept NEVER see each other
    // 数智产品部: 副总 刘海庆 > 部长 汤林超 > 下属二级总监 刘昊/徐秦
    assert.equal(canAccessUserWorkspace(liuhaiqing, tanglinchao, { allowedDeptIds: szSubtree }), true);
    assert.equal(canAccessUserWorkspace(tanglinchao, liuhaiqing, { allowedDeptIds: szSubtree }), false);
    assert.equal(canAccessUserWorkspace(tanglinchao, liuhao, { allowedDeptIds: szSubtree }), true);
    assert.equal(canAccessUserWorkspace(tanglinchao, xuqin, { allowedDeptIds: szSubtree }), true);

    // 会展事业部: 副总 缪岑岑 > (部长 姜懿珍 ⟷ 副部长 李勇 平级互不可见) > 成员
    assert.equal(canAccessUserWorkspace(miaocencen, jiangyizhen, { allowedDeptIds: hzSubtree }), true);
    assert.equal(canAccessUserWorkspace(miaocencen, liyong, { allowedDeptIds: hzSubtree }), true);
    assert.equal(canAccessUserWorkspace(jiangyizhen, miaocencen, { allowedDeptIds: hzSubtree }), false);
    assert.equal(canAccessUserWorkspace(jiangyizhen, liyong, { allowedDeptIds: hzSubtree }), false);
    assert.equal(canAccessUserWorkspace(jiangyizhen, chenchen, { allowedDeptIds: hzSubtree }), true);
    assert.equal(canAccessUserWorkspace(liyong, miaocencen, { allowedDeptIds: hzSubtree }), false);
    assert.equal(canAccessUserWorkspace(liyong, jiangyizhen, { allowedDeptIds: hzSubtree }), false);
    assert.equal(canAccessUserWorkspace(liyong, chenchen, { allowedDeptIds: hzSubtree }), true);

    // 财务部: 财务总监 张颖波 > 财务部部长 吕慧 > 成员
    assert.equal(canAccessUserWorkspace(zhangyingbo, lvhui, { allowedDeptIds: cwSubtree }), true);
    assert.equal(canAccessUserWorkspace(lvhui, zhangyingbo, { allowedDeptIds: cwSubtree }), false);
    assert.equal(canAccessUserWorkspace(lvhui, luliqing, { allowedDeptIds: cwSubtree }), true);

    // 5. Same-department equal-rank co-managers & regular peers NEVER see each other
    assert.equal(canAccessUserWorkspace(peerMgrA, peerMgrB, { allowedDeptIds: new Set([90]) }), false);
    assert.equal(canAccessUserWorkspace(peerMgrB, peerMgrA, { allowedDeptIds: new Set([90]) }), false);
    assert.equal(canAccessUserWorkspace(chenchen, zhaoyue), false);
    assert.equal(canAccessUserWorkspace(zhaoyue, chenchen), false);
  });

  test("company org roster has 13 valid departments, 49 unique users with job titles, and retired cleanup", () => {
    assert.equal(COMPANY_DEPARTMENTS.length, 13);
    const seenDepts = new Set();
    let level1 = 0;
    let level2 = 0;
    let level3 = 0;
    const depthByName = new Map();
    for (const dept of COMPANY_DEPARTMENTS) {
      assert.equal(seenDepts.has(dept.name), false, `duplicate dept: ${dept.name}`);
      if (dept.parent) {
        assert.equal(seenDepts.has(dept.parent), true, `parent must appear before child: ${dept.parent}`);
        const d = depthByName.get(dept.parent) + 1;
        depthByName.set(dept.name, d);
        if (d === 2) level2 += 1;
        if (d === 3) level3 += 1;
      } else {
        depthByName.set(dept.name, 1);
        level1 += 1;
      }
      seenDepts.add(dept.name);
    }
    assert.deepEqual({ level1, level2, level3 }, { level1: 7, level2: 4, level3: 2 });

    assert.equal(COMPANY_USERS.length, 49);
    const seenUsers = new Set();
    for (const user of COMPANY_USERS) {
      assert.match(user.username, /^[a-z0-9._-]{2,40}$/);
      assert.equal(seenUsers.has(user.username), false, `duplicate username: ${user.username}`);
      assert.notEqual(user.username, "admin", "hidden ops account admin must not appear in company org roster");
      assert.ok(user.displayName && user.displayName !== user.username, `missing Chinese displayName for ${user.username}`);
      assert.equal(typeof user.jobTitle, "string");
      if (user.department) {
        assert.equal(seenDepts.has(user.department), true, `unknown dept ${user.department} for ${user.username}`);
      }
      seenUsers.add(user.username);
    }

    const byUsername = new Map(COMPANY_USERS.map((u) => [u.username, u]));
    assert.equal(byUsername.get("liuhao")?.displayName, "刘昊");
    assert.equal(byUsername.get("liuhao")?.jobTitle, "数智拓展总监");
    assert.equal(byUsername.get("liuhao")?.department, "数智拓展");
    assert.equal(byUsername.get("liuhao")?.deptRole, "manager");
    assert.equal(byUsername.get("liuhao")?.role, "user");
    assert.equal(byUsername.get("admin"), undefined);
    assert.equal(byUsername.get("chenhong")?.isSuperAdmin, true);
    assert.equal(byUsername.get("chenhong")?.jobTitle, "董事长");
    assert.equal(byUsername.get("lvshufei")?.isSuperAdmin, true);
    assert.equal(byUsername.get("lvshufei")?.jobTitle, "总经理");
    assert.equal(byUsername.get("zhangli")?.role, "user");
    assert.equal(byUsername.get("zhangli")?.department, "市场部");
    assert.equal(byUsername.get("zhangli")?.deptRole, "manager");
    assert.equal(byUsername.get("zhangli")?.jobTitle, "市场总监");
    assert.equal(byUsername.get("liuhaiqing")?.jobTitle, "副总经理");
    assert.equal(byUsername.get("zhangchangjian")?.jobTitle, "副总经理");
    assert.equal(byUsername.get("miaocencen")?.jobTitle, "副总经理");
    assert.equal(byUsername.get("zhangyingbo")?.jobTitle, "财务总监");
    assert.equal(byUsername.get("liyong")?.department, "会展事业部");
    assert.equal(byUsername.get("liyong")?.deptRole, "manager");
    assert.equal(byUsername.get("liyong")?.jobTitle, "会展事业部副部长");
    assert.ok(RETIRED_USERNAMES.includes("yaoxinyi"));
  });
});

describe("V2.1 secret encryption & DingTalk security", () => {
  test("encryptSecret / decryptSecret round-trips cleanly and masks secrets", () => {
    const raw = "sk-bailian-test-secret-1234567890";
    const encrypted = encryptSecret(raw);
    assert.ok(encrypted.startsWith("enc1:"));
    assert.notEqual(encrypted, raw);
    assert.equal(decryptSecret(encrypted), raw);
    assert.equal(maskSecret(raw, { prefix: 5, suffix: 4 }), "sk-ba****7890");
  });

  test("validateDingTalkWebhookUrl blocks SSRF and non-DingTalk URLs", () => {
    const valid = validateDingTalkWebhookUrl("https://oapi.dingtalk.com/robot/send?access_token=abcdef1234567890abcdef");
    assert.equal(valid, "https://oapi.dingtalk.com/robot/send?access_token=abcdef1234567890abcdef");

    const invalidUrls = [
      "http://127.0.0.1:8787/api/health",
      "http://169.254.169.254/latest/meta-data/",
      "https://evil.example.com/robot/send?access_token=abcdef1234567890abcdef",
      "http://oapi.dingtalk.com/robot/send?access_token=abcdef1234567890abcdef",
      "https://oapi.dingtalk.com/robot/send?access_token=short"
    ];
    for (const bad of invalidUrls) {
      assert.throws(() => validateDingTalkWebhookUrl(bad), (err) => err?.code === "INVALID_WEBHOOK");
    }
  });

  test("signDingTalkUrl appends timestamp and URL-encoded HMAC-SHA256 sign", () => {
    const base = "https://oapi.dingtalk.com/robot/send?access_token=abcdef1234567890abcdef";
    const signed = signDingTalkUrl(base, "SECtestsecret123", 1700000000000);
    assert.ok(signed.startsWith(`${base}&timestamp=1700000000000&sign=`));
    assert.equal(signDingTalkUrl(base, ""), base);
  });
});

describe("V2.1 AI JSON extraction, Chinese NLP fallback & extended task model", () => {
  test("extractJsonFromText parses raw, fenced, and prose-wrapped JSON", () => {
    assert.deepEqual(extractJsonFromText('{"ok":true}'), { ok: true });
    assert.deepEqual(extractJsonFromText('```json\n{"tasks":[{"name":"A"}]}\n```'), { tasks: [{ name: "A" }] });
    assert.deepEqual(extractJsonFromText('好的，以下是结果：\n{"a":1}\n完毕'), { a: 1 });
  });

  test("normalizeAiText unescapes double-escaped newlines and optionally strips Markdown for chat mode", () => {
    const qwenBug = "### 工作周报（2026-07-06） \\\\n\\\\n**【本周核心成果】** \\n1. **机器人任务**：顺利完成。\\n- 补充项";
    const plain = normalizeAiText(qwenBug, { stripMarkdown: true });
    assert.equal(plain.includes("\\n"), false);
    assert.equal(plain.includes("###"), false);
    assert.equal(plain.includes("**"), false);
    assert.equal(
      plain,
      "工作周报（2026-07-06）\n\n【本周核心成果】\n1. 机器人任务：顺利完成。\n· 补充项"
    );

    const md = normalizeAiText(qwenBug, { stripMarkdown: false });
    assert.equal(md.includes("\\n"), false);
    assert.ok(md.startsWith("### 工作周报（2026-07-06）\n\n**【本周核心成果】**\n1. **机器人任务**：顺利完成。"));
  });

  test("localParseNaturalInput resolves Chinese relative dates, priority, project, and @mentions", () => {
    const res = localParseNaturalInput({
      text: "下周三前完成朝天宫项目方案终稿，紧急，@zhangsan 一起确认",
      todayKey: "2026-12-18", // Friday
      categories: ["日常任务", "紧急任务", "行政商务流程"],
      projects: [{ id: 7, name: "朝天宫项目" }],
      mentionUsers: [{ id: 2, username: "zhangsan", displayName: "张三" }]
    });
    assert.equal(res.engine, "rules");
    assert.equal(res.tasks.length, 1);
    const task = res.tasks[0];
    assert.equal(task.priority, "高");
    assert.equal(task.category, "紧急任务");
    assert.equal(task.projectId, 7);
    assert.equal(task.deadlineDate, "2026-12-23"); // Next Wednesday
    assert.equal(task.participants, "@张三");
  });

  test("Chinese @mentions insert displayName, resolve adjacent/no-space/legacy mentions, and ignore emails", () => {
    const users = [
      { id: 1, username: "buyanwen", displayName: "卜彦文", departmentId: 51, departmentName: "数智拓展", deptRole: "member", jobTitle: "" },
      { id: 2, username: "zoukexuan", displayName: "邹可萱", departmentId: 51, departmentName: "数智拓展", deptRole: "member", jobTitle: "" },
      { id: 3, username: "tanglinchao", displayName: "汤林超", departmentId: 50, departmentName: "数智产品部", deptRole: "manager", jobTitle: "数智产品部部长" },
      { id: 4, username: "liuhao", displayName: "刘昊", departmentId: 51, departmentName: "数智拓展", deptRole: "manager", jobTitle: "数智拓展总监" }
    ];

    assert.equal(formatMentionToken(users[0]), "@卜彦文");
    assert.equal(appendUserMention("现场预采集10个点位", users[0]), "现场预采集10个点位 @卜彦文");
    // Does not duplicate if already mentioned via legacy pinyin or Chinese
    assert.equal(appendUserMention("@buyanwen 现场预采集", users[0]), "@buyanwen 现场预采集");
    assert.equal(appendUserMention("请@卜彦文确认", users[0]), "请@卜彦文确认");

    // Recognizes Chinese, no-space Chinese, adjacent @, and legacy pinyin while ignoring email addresses
    const detected = findMentionedUsers("联系@卜彦文确认，@邹可萱@汤林超 协同，抄送@buyanwen，邮箱 hr@company.com", users);
    assert.deepEqual(detected.map((u) => u.displayName), ["卜彦文", "邹可萱", "汤林超"]);

    // Clean removal of both legacy pinyin and Chinese mentions
    assert.equal(removeUserMention("@buyanwen @zoukexuan 现场预采集10个点位", users[0]), "@zoukexuan 现场预采集10个点位");
    assert.equal(removeUserMention("@卜彦文 @邹可萱 现场预采集10个点位", users[1]), "@卜彦文 现场预采集10个点位");
    assert.equal(removeUserMention("联系@卜彦文确认", users[0]), "联系确认");

    // Trigger works directly after Chinese text, but ignores email local parts
    assert.deepEqual(findMentionTriggerAtCaret("联系@卜", 4), { query: "卜", start: 2, end: 4 });
    assert.equal(findMentionTriggerAtCaret("test@comp", 9), null);

    // Smart ranking (pinyin query still finds Chinese user; own dept & recent prioritized)
    const pinyinHits = rankMentionCandidates(users, { query: "buyan" });
    assert.equal(pinyinHits[0]?.displayName, "卜彦文");
    const groups = groupUsersByDepartment(users, 51);
    assert.equal(groups[0].name, "数智拓展");
    assert.equal(groups[0].isOwnDept, true);
    assert.equal(groups[0].users[0].displayName, "刘昊"); // dept manager first

    // Backend notification mention index resolves Chinese, no-space, legacy pinyin, and NEVER resolves hidden ops admin
    const dbRows = [
      ...users.map((u) => ({ id: u.id, username: u.username, display_name: u.displayName })),
      { id: 99, username: "admin", display_name: "管理员" }
    ];
    const index = buildUserMentionMap(dbRows);
    const resolved = resolveMentionedUsers("请@卜彦文确认方案，@邹可萱@liuhao 一起看，@admin @管理员 不应命中，邮箱 test@admin.com", index);
    assert.deepEqual([...resolved.values()].map((u) => u.display_name).sort(), ["刘昊", "卜彦文", "邹可萱"]);

    // AI normalizer converts accidental @username outputs to @中文姓名
    assert.equal(
      normalizeMentionTextToChinese("@buyanwen @zoukexuan 跟进，联系 hr@buyanwen.com", users),
      "@卜彦文 @邹可萱 跟进，联系 hr@buyanwen.com"
    );
  });

  test("normalizeData & buildWorkReport handle inbox, checklist, links, projectId, and blockers", () => {
    const task = normalizeTask({
      id: "t1",
      name: "联名合同审定",
      category: "行政商务流程",
      projectId: 3,
      description: "需要法务终审",
      checklist: ["出初稿", { id: "c2", text: "领导审批", done: true }],
      links: [{ title: "钉钉文档", url: "https://alidocs.dingtalk.com/demo" }],
      blocked: true,
      blockerReason: "等待法务反馈"
    });
    assert.equal(task.projectId, 3);
    assert.equal(task.checklist.length, 2);
    assert.equal(task.checklist[1].done, true);
    assert.equal(task.links.length, 1);
    assert.equal(task.blocked, true);

    const normalized = normalizeData({
      tasks: [task],
      inbox: [{ text: "下午寄快递", day: "2026-12-18" }],
      categoryColors: { 自定义: "#7C3AED" }
    });
    assert.equal(normalized.inbox.length, 1);
    assert.equal(normalized.categoryColors["自定义"], "#7C3AED");

    const report = buildWorkReport(normalized, { mode: "daily", dayKey: "2026-12-18", includeRisks: true });
    assert.match(report.text, /阻塞中：等待法务反馈/);
  });

  test("ISO week numbers, month bounds, and monthly/weekly reports render cleanly", () => {
    const wk = getIsoWeekInfo("2026-07-06");
    assert.deepEqual(wk, { year: 2026, week: 28 });

    const mb = getMonthBounds(2026, 7);
    assert.equal(mb.monthKey, "2026-07");
    assert.equal(mb.start, "2026-07-01");
    assert.equal(mb.end, "2026-07-31");
    assert.equal(mb.nextStart, "2026-08-01");
    assert.equal(mb.nextEnd, "2026-08-31");

    const sample = normalizeData({
      tasks: [{
        id: "m1",
        name: "七月联名专项",
        category: "日常任务",
        dailyActions: {
          "2026-07-08": [{ title: "完成打样评审", done: true, status: "done" }],
          "2026-07-25": [{ title: "跟进量产排期", done: false, status: "pending" }],
          "2026-08-05": [{ title: "启动正式发售", done: false, status: "pending" }]
        }
      }]
    });

    const weekly = buildWorkReport(sample, { mode: "weekly", weekStart: "2026-07-06", weekEnd: "2026-07-12", authorName: "刘总" });
    assert.match(weekly.text, /2026年第28周/);
    assert.equal(weekly.stats.doneCount, 1);

    const monthly = buildWorkReport(sample, { mode: "monthly", monthStart: "2026-07-01", monthEnd: "2026-07-31", authorName: "刘总" });
    assert.match(monthly.text, /工作月报（2026年07月/);
    assert.match(monthly.text, /【本月已完成】/);
    assert.match(monthly.text, /【下月计划】/);
    assert.equal(monthly.stats.doneCount, 1);
    assert.equal(monthly.stats.inProgressCount, 1);
    assert.equal(monthly.stats.nextPlanCount, 1);

    const formal = buildWorkReport(sample, { mode: "monthly", monthStart: "2026-07-01", monthEnd: "2026-07-31", format: "formal", authorName: "刘总" });
    assert.match(formal.text, /一、本月已完成（共 1 项）/);
    assert.match(formal.text, /二、本月推进中与待跟进（共 1 项）/);
    assert.match(formal.text, /三、下月计划/);
    assert.equal(formal.text.includes("###"), false);
    assert.equal(formal.text.includes("**"), false);
  });
});

describe("V3.0 relational task repository, hydration & 3-way merge", () => {
  test("mergeWorkspaceStatesThreeWay merges concurrent edits on different tasks and different fields/days of same task", () => {
    const ancestor = {
      categories: ["日常任务", "紧急任务"],
      categoryColors: {},
      inbox: [{ id: "i1", text: "寄合同", done: false, day: "2026-12-18" }],
      tasks: [
        {
          id: "t1",
          name: "大报恩寺智能馆长",
          category: "紧急任务",
          status: "进行中",
          priority: "高",
          projectId: 10,
          checklist: [{ id: "c1", text: "现场采集", done: false }],
          dailyActions: {
            "2026-12-18": [{ title: "点位勘测", content: "", done: false, status: "pending" }]
          }
        },
        {
          id: "t2",
          name: "个人报销整理",
          category: "日常任务",
          status: "待启动",
          priority: "低",
          dailyActions: {}
        }
      ],
      archivedTasks: []
    };

    // Teammate co-edited t1's checklist & status on server + added an inbox item doesn't conflict
    const serverCurrent = structuredClone(ancestor);
    serverCurrent.tasks[0].status = "已完成";
    serverCurrent.tasks[0].checklist[0].done = true;

    // Owner simultaneously edited t2 AND added a new day plan on t1 (different day/field!) + added inbox item
    const clientIncoming = structuredClone(ancestor);
    clientIncoming.tasks[0].dailyActions["2026-12-19"] = [{ title: "输出复盘报告", content: "", done: false, status: "pending" }];
    clientIncoming.tasks[1].status = "进行中";
    clientIncoming.inbox.push({ id: "i2", text: "订高铁票", done: false, day: "2026-12-18" });

    const res = mergeWorkspaceStatesThreeWay(ancestor, serverCurrent, clientIncoming);
    assert.equal(res.ok, true);
    const mergedT1 = res.mergedState.tasks.find((t) => t.id === "t1");
    const mergedT2 = res.mergedState.tasks.find((t) => t.id === "t2");
    assert.equal(mergedT1.status, "已完成");
    assert.equal(mergedT1.checklist[0].done, true);
    assert.equal(mergedT1.dailyActions["2026-12-19"]?.[0]?.title, "输出复盘报告");
    assert.equal(mergedT2.status, "进行中");
    assert.equal(res.mergedState.inbox.length, 2);

    // True conflict: both server and client change t1.status differently -> rejected cleanly!
    const conflictingClient = structuredClone(ancestor);
    conflictingClient.tasks[0].status = "已搁置";
    const conflictRes = mergeWorkspaceStatesThreeWay(ancestor, serverCurrent, conflictingClient);
    assert.equal(conflictRes.ok, false);
    assert.deepEqual(conflictRes.conflictingTaskIds, ["t1"]);
  });

  test("relational task normalization, FK projectId sanitization, hydration, and sameContent ignore version metadata", () => {
    const validProjects = new Set([10]);
    const sanitized = normalizeTaskServer(
      { id: "x1", name: "测试", projectId: 999, blocked: true, blockerReason: "卡点" },
      { validProjectIds: validProjects }
    );
    assert.equal(sanitized.projectId, undefined);
    assert.equal(sanitized.blocked, true);

    const hydrated = hydrateTaskRow(
      {
        id: "t1",
        name: "协同任务",
        category: "紧急任务",
        status: "进行中",
        priority: "高",
        responsible: "刘昊",
        participants: "@卜彦文",
        project_id: 10,
        description: "说明",
        checklist_json: JSON.stringify([{ id: "c1", text: "步1", done: true }]),
        links_json: JSON.stringify([{ id: "l1", title: "文档", url: "https://example.com" }]),
        blocked: 1,
        blocker_reason: "等审批",
        deadline_mode: "date",
        deadline_date: "2026-12-20",
        deadline_text: "",
        is_archived: 0,
        version: 4,
        updated_by_user_id: 2,
        updated_by_display_name: "卜彦文",
        updated_at: "2026-12-18T08:00:00Z"
      },
      {
        "2026-12-18": [hydrateActionRow({ title: "行动1", content: "", status: "done", done: 1 })]
      }
    );
    assert.equal(hydrated.version, 4);
    assert.equal(hydrated.updatedByName, "卜彦文");
    assert.equal(hydrated.projectId, 10);
    assert.equal(hydrated.dailyActions["2026-12-18"][0].done, true);

    // Fingerprints & sameContent treat identical task content with different server version as equal
    const v1 = normalizeTask({ ...hydrated, version: 1, updatedByName: "刘昊" });
    const v4 = normalizeTask({ ...hydrated, version: 4, updatedByName: "卜彦文" });
    assert.equal(taskFieldsFingerprint(v1), taskFieldsFingerprint(v4));
    assert.equal(dailyActionsFingerprint(v1.dailyActions), dailyActionsFingerprint(v4.dailyActions));
    assert.equal(sameContent({ tasks: [v1] }, { tasks: [v4] }), true);
  });
});
