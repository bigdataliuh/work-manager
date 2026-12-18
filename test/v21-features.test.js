import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { extractJsonFromText, localParseNaturalInput, normalizeAiText } from "../server/ai-service.js";
import { canAccessTeamOverview, canAccessUserWorkspace, canManageUserAccount, isDepartmentManager } from "../server/auth-repository.js";
import { decryptSecret, encryptSecret, maskSecret } from "../server/crypto-utils.js";
import { signDingTalkUrl, validateDingTalkWebhookUrl } from "../server/dingtalk-service.js";
import { buildWorkReport, getIsoWeekInfo, getMonthBounds, normalizeData, normalizeTask } from "../src/data.js";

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
    assert.equal(task.participants, "@zhangsan");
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
