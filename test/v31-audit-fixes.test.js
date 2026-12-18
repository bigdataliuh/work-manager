import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { localParseNaturalInput, validateSafeAiBaseUrl } from "../server/ai-service.js";
import { getHierarchyRank, readSessionCookie } from "../server/auth-repository.js";
import {
  beijingDateKeyFromValue,
  clampInt,
  diffIsoDays,
  isValidIsoDay,
  safeClipUnicode,
  shiftIsoDay
} from "../server/date-utils.js";
import { escapeDingTalkMarkdown, isWithinScheduleWindow } from "../server/dingtalk-service.js";
import { buildUserMentionMap, resolveMentionedUsers } from "../server/notification-repository.js";
import { mergeWorkspaceStatesThreeWay, taskFieldsFingerprint } from "../server/task-repository.js";
import { buildWorkReport, normalizeData, sameContent } from "../src/data.js";
import {
  appendUserMention,
  findMentionedUsers,
  formatMentionToken,
  isDuplicateDisplayName,
  removeUserMention
} from "../src/mentions.js";

describe("V3.1 audit regression suite — security, sync, dates, mentions, and NLP", () => {
  test("getHierarchyRank does not elevate assistant/secretary/intern titles while preserving peer ranks", () => {
    assert.equal(getHierarchyRank({ role: "user", deptRole: "member", jobTitle: "董事长助理" }), 50);
    assert.equal(getHierarchyRank({ role: "user", deptRole: "member", jobTitle: "总经理秘书" }), 50);
    assert.equal(getHierarchyRank({ role: "user", deptRole: "member", jobTitle: "总监助理（实习）" }), 50);
    assert.equal(getHierarchyRank({ role: "user", departmentId: 10, deptRole: "manager", jobTitle: "会展事业部部长" }), 30);
    assert.equal(getHierarchyRank({ role: "user", departmentId: 10, deptRole: "manager", jobTitle: "会展事业部副部长" }), 30);
    assert.equal(getHierarchyRank({ isSuperAdmin: true, jobTitle: "董事长" }), 10);
    assert.equal(getHierarchyRank({ isSuperAdmin: true, jobTitle: "总经理" }), 15);
  });

  test("readSessionCookie safely ignores malformed percent-encoding instead of throwing", () => {
    const req = { headers: { cookie: "work_manager_session=%E0%A4%A" } };
    assert.equal(readSessionCookie(req), "");
  });

  test("validateSafeAiBaseUrl blocks SSRF, HTTP, private IPs, metadata, credentials, and custom ports", async () => {
    const blocked = [
      "http://dashscope.aliyuncs.com/compatible-mode/v1",
      "https://localhost/v1",
      "https://127.0.0.1/v1",
      "https://100.100.100.200/latest/meta-data",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/v1",
      "https://192.168.1.10/v1",
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com:8443/v1"
    ];
    for (const url of blocked) {
      await assert.rejects(() => validateSafeAiBaseUrl(url, { resolveDns: false }), /INVALID_AI_URL|https|不允许|域名|端口|鉴权/i);
    }
    const ok = await validateSafeAiBaseUrl("https://api.openai.com/v1/", { resolveDns: false });
    assert.equal(ok, "https://api.openai.com/v1");
  });

  test("escapeDingTalkMarkdown neutralizes markdown links and headings; isWithinScheduleWindow respects window", () => {
    const escaped = escapeDingTalkMarkdown("[点击领取](https://evil.test) # 标题 `code`");
    assert.equal(escaped.includes("[点击领取]("), false);
    assert.equal(escaped.includes("［点击领取］"), true);

    assert.equal(isWithinScheduleWindow("09:00", "09:00", 15), true);
    assert.equal(isWithinScheduleWindow("09:14", "09:00", 15), true);
    assert.equal(isWithinScheduleWindow("09:16", "09:00", 15), false);
    assert.equal(isWithinScheduleWindow("08:59", "09:00", 15), false);
    assert.equal(isWithinScheduleWindow("17:30", "09:00", 15), false);
  });

  test("mergeWorkspaceStatesThreeWay handles coupled blocker fields, category deletion, and deterministic fingerprints", () => {
    const baseTask = {
      id: "task-1",
      name: "交付验收",
      category: "项目推进",
      priority: "高",
      status: "进行中",
      blocked: true,
      blockerReason: "等待客户签字",
      dailyActions: { "2026-12-18": [{ text: "确认签字", detail: "", status: "pending", done: false }] }
    };
    const base = { categories: ["项目推进", "待删分类"], categoryColors: {}, tasks: [baseTask], archived: [], inbox: [] };

    // Fingerprint must be identical even when timestamps or key order differ
    assert.equal(taskFieldsFingerprint(baseTask), taskFieldsFingerprint({ ...baseTask, _lastModified: "2026-12-18T10:00:00Z" }));

    // Server updates blockerReason, incoming unblocks the same task -> coupled blocker conflict must reject merge
    const serverConflict = {
      ...base,
      tasks: [{ ...baseTask, blockerReason: "已联系甲方周二签字" }]
    };
    const incomingConflict = {
      ...base,
      tasks: [{ ...baseTask, blocked: false, blockerReason: "" }]
    };
    const conflictRes = mergeWorkspaceStatesThreeWay(base, serverConflict, incomingConflict);
    assert.equal(conflictRes.ok, false);

    // Deleting a category locally must NOT be resurrected by 3-way merge when server did not touch categories
    const incomingDelCat = {
      ...base,
      categories: ["项目推进"],
      tasks: [{ ...baseTask, status: "已完成" }]
    };
    const serverOtherTask = {
      ...base,
      tasks: [baseTask, { id: "task-2", name: "同事新增", category: "项目推进", priority: "中", status: "进行中", dailyActions: {} }]
    };
    const merged = mergeWorkspaceStatesThreeWay(base, serverOtherTask, incomingDelCat);
    assert.equal(merged.ok, true);
    assert.equal(merged.mergedState.categories.includes("待删分类"), false);
    assert.equal(merged.mergedState.tasks.length, 2);
  });

  test("sameContent is invariant to dailyActions object key insertion order", () => {
    const a = normalizeData({
      tasks: [{
        id: "t1",
        name: "测试",
        category: "日常任务",
        dailyActions: {
          "2026-12-18": [{ text: "计划A", status: "pending" }],
          "2026-12-19": [{ text: "计划B", status: "pending" }]
        }
      }]
    });
    const b = normalizeData({
      tasks: [{
        id: "t1",
        name: "测试",
        category: "日常任务",
        dailyActions: {
          "2026-12-19": [{ text: "计划B", status: "pending" }],
          "2026-12-18": [{ text: "计划A", status: "pending" }]
        }
      }]
    });
    assert.equal(sameContent(a, b), true);
  });

  test("mentions handle CJK prefix collisions (@张三 vs @张三丰), duplicate names, and Chinese bracket boundaries", () => {
    const users = [
      { id: 1, username: "zhangsan", displayName: "张三", departmentId: 1 },
      { id: 2, username: "zhangsanfeng", displayName: "张三丰", departmentId: 1 },
      { id: 3, username: "lisi1", displayName: "李四", departmentId: 1 },
      { id: 4, username: "lisi2", displayName: "李四", departmentId: 2 }
    ];

    // Prefix collision: @张三丰 must not match 张三, and removing 张三 must not shred @张三丰
    const foundOnlySanfeng = findMentionedUsers("请联系@张三丰确认方案", users);
    assert.deepEqual(foundOnlySanfeng.map((u) => u.id), [2]);

    const bothText = appendUserMention("请联系@张三丰确认方案", users[0], users);
    assert.equal(bothText, "请联系@张三丰确认方案 @张三");
    assert.deepEqual(findMentionedUsers(bothText, users).map((u) => u.id), [2, 1]);

    const removedSan = removeUserMention("（@张三/@张三丰）请跟进", users[0], users);
    assert.equal(removedSan.includes("@张三丰"), true);
    assert.deepEqual(findMentionedUsers(removedSan, users).map((u) => u.id), [2]);

    // Chinese punctuation / slash boundaries
    const bracketFound = findMentionedUsers("重点事项（@张三）和【@张三丰】/跟进", users);
    assert.deepEqual(bracketFound.map((u) => u.id), [1, 2]);

    // Duplicate displayName disambiguates to @username
    assert.equal(isDuplicateDisplayName(users[2], users), true);
    assert.equal(formatMentionToken(users[2], users), "@lisi1");
    assert.equal(formatMentionToken(users[3], users), "@lisi2");
    assert.deepEqual(findMentionedUsers("请@lisi2核对数据", users).map((u) => u.id), [4]);

    // Backend mention resolver parity
    const serverIndex = buildUserMentionMap(users);
    assert.deepEqual([...resolveMentionedUsers("请@lisi2核对数据，并抄送@张三丰", serverIndex).keys()].sort(), [2, 4]);
    assert.deepEqual([...resolveMentionedUsers("请@李四查看", serverIndex).keys()], []);
  });

  test("localParseNaturalInput rejects invalid calendar dates and rolls over Dec->Jan year cleanly", () => {
    const invalidDateRes = localParseNaturalInput({
      text: "99月99日交付方案",
      todayKey: "2026-12-18"
    });
    assert.equal(invalidDateRes.tasks[0].deadlineDate, "");

    const feb30Res = localParseNaturalInput({
      text: "2月30日前提交合同",
      todayKey: "2026-02-10"
    });
    assert.equal(feb30Res.tasks[0].deadlineDate, "");

    const rolloverRes = localParseNaturalInput({
      text: "1月5日前完成年度预算",
      todayKey: "2026-12-28"
    });
    assert.equal(rolloverRes.tasks[0].deadlineDate, "2027-01-05");
  });

  test("date-utils validates strict calendar days, clamps ints, and clips Unicode/emoji without splitting surrogates", () => {
    assert.equal(isValidIsoDay("2026-02-28"), true);
    assert.equal(isValidIsoDay("2026-02-29"), false);
    assert.equal(isValidIsoDay("2024-02-29"), true);
    assert.equal(shiftIsoDay("2026-12-31", 1), "2027-01-01");
    assert.equal(diffIsoDays("2026-12-18", "2026-12-25"), 7);
    assert.equal(clampInt("12.9", 5, 1, 50), 12);
    assert.equal(clampInt("abc", 5, 1, 50), 5);
    assert.equal(clampInt(999, 5, 1, 50), 50);

    // 2026-12-18T17:00:00Z is 2026-12-19 01:00:00 in Beijing (UTC+8)
    assert.equal(beijingDateKeyFromValue("2026-12-18T17:00:00Z"), "2026-12-19");

    // Surrogate-safe clipping: "A😀B" clipped to 2 code points must not leave an unpaired high surrogate
    const clipped = safeClipUnicode("A😀B", 2);
    assert.equal(clipped, "A😀");
    assert.equal(Array.from(clipped).length, 2);
  });

  test("buildWorkReport handles malformed archivedAt gracefully without producing NaN dates", () => {
    const data = normalizeData({
      tasks: [],
      archived: [
        { id: "a1", name: "异常归档日期任务", category: "日常任务", status: "已完成", archivedAt: "not-a-date", dailyActions: {} }
      ]
    });
    const report = buildWorkReport(data, {
      mode: "weekly",
      startDay: "2026-12-14",
      endDay: "2026-12-20",
      todayKey: "2026-12-18"
    });
    assert.equal(report.text.includes("NaN"), false);
  });

  test("buildWorkReport automatically includes completed and active temporary todos (inbox)", () => {
    const data = normalizeData({
      tasks: [],
      inbox: [
        { id: "i1", text: "寄出南京文旅项目合同原件", day: "2026-12-17", done: true, doneDay: "2026-12-18" },
        { id: "i2", text: "确认下周一评审会投影设备", day: "2026-12-18", done: false }
      ]
    });
    const daily = buildWorkReport(data, { mode: "daily", dayKey: "2026-12-18", includeRisks: false });
    assert.equal(daily.stats.doneCount, 1);
    assert.equal(daily.stats.inProgressCount, 1);
    assert.match(daily.text, /临时待办/);
    assert.match(daily.text, /寄出南京文旅项目合同原件/);
    assert.match(daily.text, /确认下周一评审会投影设备/);

    const weekly = buildWorkReport(data, { mode: "weekly", weekStart: "2026-12-14", weekEnd: "2026-12-20", includeRisks: false });
    assert.equal(weekly.stats.doneCount, 1);
    assert.match(weekly.text, /寄出南京文旅项目合同原件/);
  });
});
