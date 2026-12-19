import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  AI_PROVIDER_PRESETS,
  buildReportPolishSystemPrompt,
  extractJsonFromText,
  extractParsedTaskArray,
  filterGroundedParticipants,
  inferCaptureKind,
  localParseNaturalInput,
  localPlanToday,
  pickDefaultCategory,
  validateSafeAiBaseUrl
} from "../server/ai-service.js";
import {
  applyProposalOperationsToState,
  buildAgentToolDefinitions,
  createStreamRoundAccumulator
} from "../server/ai-agent.js";
import { detectSmartCaptureIntent, splitCaptureLines } from "../src/smartCapture.js";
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
import { buildLeadershipDashboardPayload } from "../server/leadership-repository.js";
import { buildUserMentionMap, resolveMentionedUsers } from "../server/notification-repository.js";
import {
  doesRecurrenceMatchDayServer,
  materializeRecurringPlansForTaskServer,
  mergeWorkspaceStatesThreeWay,
  normalizeRecurrenceServer,
  taskFieldsFingerprint
} from "../server/task-repository.js";
import {
  buildWorkReport,
  doesRecurrenceMatchDay,
  formatDeadline,
  formatRecurrenceLabel,
  getCellItems,
  materializeRecurringTaskForWindow,
  normalizeData,
  sameContent,
  sortTasks
} from "../src/data.js";
import {
  appendUserMention,
  findMentionedUsers,
  formatMentionToken,
  groupUsersByDepartment,
  isDuplicateDisplayName,
  rankMentionCandidates,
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

  test("localParseNaturalInput splits multi-line pasted lists cleanly while preserving single-line behavior", () => {
    const multi = localParseNaturalInput({
      text: "1. 明天上午核对预算表，高优\n2. 12月25日前找@张三确认合同\n- 报销单找财务盖章",
      todayKey: "2026-12-19",
      categories: ["项目推进", "商务行政", "日常事务"],
      mentionUsers: [{ id: 1, username: "zhangsan", displayName: "张三" }]
    });
    assert.equal(multi.engine, "rules");
    assert.equal(multi.tasks.length, 3);
    assert.equal(multi.tasks[0].priority, "高");
    assert.equal(multi.tasks[0].deadlineDate, "2026-12-20");
    assert.equal(multi.tasks[1].deadlineDate, "2026-12-25");
    assert.equal(multi.tasks[1].participants, "@张三");
    assert.equal(multi.tasks[2].category, "商务行政");
  });

  test("localPlanToday prioritizes overdue, blocked, due-soon, and unscheduled tasks accurately", () => {
    const res = localPlanToday({
      todayKey: "2026-12-19",
      tasks: [
        { id: "t-done", name: "已完结任务", status: "已完成", priority: "高", dailyActions: {} },
        { id: "t-scheduled", name: "今日已排期高优", status: "进行中", priority: "高", deadlineMode: "date", deadlineDate: "2026-12-20", dailyActions: { "2026-12-19": [{ title: "已排", status: "pending" }] } },
        { id: "t-overdue", name: "逾期方案交付", status: "进行中", priority: "中", deadlineMode: "date", deadlineDate: "2026-12-17", dailyActions: {} },
        { id: "t-blocked", name: "合同法务审批", status: "进行中", priority: "中", blocked: true, blockerReason: "等法务确认条款", dailyActions: {} },
        { id: "t-past", name: "展陈素材整理", status: "进行中", priority: "低", dailyActions: {} }
      ],
      pastUnfinished: [
        { taskId: "t-past", taskName: "展陈素材整理", day: "2026-12-17", title: "补齐三楼高清扫描图" }
      ]
    });

    assert.equal(res.engine, "rules");
    assert.equal(res.recommendations.some((r) => r.taskId === "t-done"), false);
    assert.equal(res.recommendations[0].taskId, "t-overdue");
    assert.equal(res.recommendations[0].priorityTag, "逾期必做");
    assert.equal(res.recommendations[1].taskId, "t-blocked");
    assert.equal(res.recommendations[1].priorityTag, "解除阻塞");
    const pastRec = res.recommendations.find((r) => r.taskId === "t-past");
    assert.equal(pastRec?.planTitle, "补齐三楼高清扫描图");
    assert.equal(pastRec?.priorityTag, "顺延收尾");
    assert.equal(res.recommendations.some((r) => r.taskId === "t-scheduled"), false);
    assert.match(res.greetingAdvice, /1 项已逾期/);
    assert.match(res.greetingAdvice, /1 项阻塞中/);
  });

  test("buildReportPolishSystemPrompt adapts to personal vs aggregate department/project scope", () => {
    const deptPrompt = buildReportPolishSystemPrompt({ scope: "department", scopeLabel: "部门/团队", mode: "weekly" });
    assert.match(deptPrompt, /跨人合并去重/);
    assert.match(deptPrompt, /阻塞卡点/);

    const personalPrompt = buildReportPolishSystemPrompt({ scope: "personal", scopeLabel: "个人", mode: "daily" });
    assert.match(personalPrompt, /零散待办成果化/);
    assert.equal(personalPrompt.includes("跨人合并去重"), false);
  });

  test("detectSmartCaptureIntent stays silent on simple todos and triggers on structured cues or multiline pastes", () => {
    assert.equal(detectSmartCaptureIntent("寄合同给财务").shouldSuggest, false);
    assert.equal(detectSmartCaptureIntent("回复王总邮件").shouldSuggest, false);
    assert.equal(detectSmartCaptureIntent("发资料到 finance@jswc.cn").shouldSuggest, false);

    const rich = detectSmartCaptureIntent("下周三前找@张三核对预算表，高优");
    assert.equal(rich.shouldSuggest, true);
    assert.deepEqual(rich.signals, ["时间/截止日", "@同事", "优先级"]);

    const multi = detectSmartCaptureIntent("1. 整理合同\n2. 约客户评审");
    assert.equal(multi.shouldSuggest, true);
    assert.equal(multi.multilineCount, 2);
    assert.deepEqual(splitCaptureLines("1. 整理合同\n- 约客户评审"), ["整理合同", "约客户评审"]);
  });

  test("defensive guards prevent crashes on malformed dates, null payloads, prototype keys, and incomplete plan items", () => {
    // 1. Strict ISO day validation blocks untrimmed strings & 1-element arrays
    assert.equal(isValidIsoDay(" 2026-04-01 "), false);
    assert.equal(isValidIsoDay(["2026-04-01"]), false);
    assert.equal(shiftIsoDay(["2026-04-01"], 1), "");
    assert.equal(diffIsoDays(["2026-04-01"], "2026-04-02"), 0);

    // 2. localPlanToday handles non-arrays and null elements safely
    const planNulls = localPlanToday({
      todayKey: "2026-12-19",
      tasks: [null, undefined, { id: "t1", name: "有效任务", status: "进行中", priority: "高" }],
      pastUnfinished: null
    });
    assert.equal(planNulls.recommendations.length, 1);
    assert.equal(localPlanToday({ todayKey: "2026-12-19", tasks: "bad", pastUnfinished: 123 }).recommendations.length, 0);

    // 3. Report polish prompt ignores Object.prototype keys
    const protoPrompt = buildReportPolishSystemPrompt({ style: "constructor", scope: "personal" });
    assert.equal(protoPrompt.includes("[native code]"), false);

    // 4. getCellItems, formatDeadline, sortTasks, buildWorkReport tolerate null/incomplete inputs
    assert.equal(getCellItems(null, "2026-12-19"), null);
    const partialTask = { dailyActions: { "2026-12-19": [{ status: "pending", done: false, title: "有效" }, { status: "pending", done: false }] } };
    const cell = getCellItems(partialTask, "2026-12-19");
    assert.equal(cell.length, 1);
    assert.equal(typeof cell[0].content, "string");
    assert.equal(formatDeadline(null), "");
    assert.deepEqual(sortTasks(null), []);
    const fallbackReport = buildWorkReport(normalizeData({ tasks: [] }), { mode: "monthly", monthStart: "bad-date" });
    assert.equal(fallbackReport.text.includes("NaN"), false);
    assert.doesNotThrow(() => buildWorkReport(normalizeData({ tasks: [] })));

    // 5. Mention helpers tolerate null arrays
    assert.equal(formatMentionToken({ id: 1, displayName: "张三", username: "zs" }, null), "@张三");
    assert.deepEqual(rankMentionCandidates(null, { recentIds: null }), []);
    assert.deepEqual(groupUsersByDepartment(null), []);
  });

  test("AI Agent tool definitions enforce RBAC, stream accumulator merges chunked tool calls, and proposal engine mutates state cleanly", () => {
    // 1. Model presets updated to empirically verified Qwen lineup
    assert.equal(AI_PROVIDER_PRESETS.dashscope.defaultModel, "qwen4-max");
    assert.equal(AI_PROVIDER_PRESETS.dashscope.models.includes("qwen3.8-max"), true);
    assert.equal(AI_PROVIDER_PRESETS.dashscope.models.includes("qwen3.7-plus"), true);

    // 2. Orthogonal 8-tool RBAC isolation (no bloated duplicate tools; member schema strips team params)
    const memberToolDefs = buildAgentToolDefinitions({ canAccessTeam: false });
    const managerToolDefs = buildAgentToolDefinitions({ canAccessTeam: true });
    assert.equal(memberToolDefs.length, 8);
    assert.equal(managerToolDefs.length, 8);
    const memberTools = memberToolDefs.map((t) => t.function.name);
    const memberQueryProps = memberToolDefs.find((t) => t.function.name === "query_workspace")?.function?.parameters?.properties;
    const managerQueryProps = managerToolDefs.find((t) => t.function.name === "query_workspace")?.function?.parameters?.properties;
    assert.equal(memberQueryProps?.members, undefined);
    assert.equal(Boolean(managerQueryProps?.members), true);
    const memberOrgSchema = memberToolDefs.find((t) => t.function.name === "query_org_and_projects")?.function?.parameters?.properties;
    const managerOrgSchema = managerToolDefs.find((t) => t.function.name === "query_org_and_projects")?.function?.parameters?.properties;
    assert.deepEqual(memberOrgSchema?.view?.enum, ["projects"]);
    assert.deepEqual(managerOrgSchema?.view?.enum, ["projects", "team_workload", "directory"]);
    const memberReportSchema = memberToolDefs.find((t) => t.function.name === "draft_work_report")?.function?.parameters?.properties;
    const managerReportSchema = managerToolDefs.find((t) => t.function.name === "draft_work_report")?.function?.parameters?.properties;
    assert.deepEqual(memberReportSchema?.scope?.enum, ["personal", "project"]);
    assert.equal(memberReportSchema?.departmentId, undefined);
    assert.deepEqual(managerReportSchema?.scope?.enum, ["personal", "department", "project"]);
    assert.equal(Boolean(managerReportSchema?.departmentId), true);
    assert.equal(memberTools.includes("get_task_detail"), true);
    assert.equal(memberTools.includes("propose_create_items"), true);
    assert.equal(memberTools.includes("propose_update_workspace"), true);
    assert.equal(memberTools.includes("propose_push_dingtalk"), true);

    // 3. Stream accumulator merges multi-chunk content + tool calls + usage safely
    const acc = createStreamRoundAccumulator();
    const deltas = [];
    acc.feedEventData(JSON.stringify({ choices: [{ delta: { content: "正在" } }] }), (c) => deltas.push(c));
    acc.feedEventData(JSON.stringify({ choices: [{ delta: { content: "查询" } }] }), (c) => deltas.push(c));
    acc.feedEventData(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "search_", arguments: "{\"query\":" } }] } }] }));
    acc.feedEventData(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "tasks", arguments: "\"预算\"}" } }] }, finish_reason: "tool_calls" }] }));
    acc.feedEventData(JSON.stringify({ usage: { prompt_tokens: 120, completion_tokens: 45 }, choices: [] }));
    acc.feedEventData("{bad json}");
    acc.feedEventData("[DONE]");
    const res = acc.result();
    assert.deepEqual(deltas, ["正在", "查询"]);
    assert.equal(res.content, "正在查询");
    assert.equal(res.finishReason, "tool_calls");
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].id, "call_1");
    assert.equal(res.toolCalls[0].function.name, "search_tasks");
    assert.deepEqual(JSON.parse(res.toolCalls[0].function.arguments), { query: "预算" });
    assert.deepEqual(res.usage, { promptTokens: 120, completionTokens: 45 });

    // 4. Proposal mutation engine: create_items (tasks & inbox)
    const baseState = normalizeData({
      categories: ["项目推进", "日常事务"],
      tasks: [{
        id: "t1",
        name: "大报恩寺方案",
        category: "项目推进",
        priority: "中",
        status: "进行中",
        blocked: true,
        blockerReason: "等报价",
        deadlineMode: "date",
        deadlineDate: "2026-12-20",
        dailyActions: {
          "2026-12-19": [{ title: "核对报价单", content: "", done: false, status: "pending" }]
        }
      }],
      archivedTasks: [],
      inbox: [{ id: "in1", text: "寄出盖章合同", done: false, doneDay: "", day: "2026-12-19" }]
    });

    const createdTasks = applyProposalOperationsToState(baseState, {
      type: "create_items",
      payload: {
        mode: "tasks",
        items: [{
          name: "客户合同评审",
          category: "项目推进",
          priority: "高",
          deadlineDate: "2026-12-24",
          participants: "@zhangsan",
          dailyPlans: [{ day: "2026-12-20", title: "初审条款", content: "" }]
        }]
      }
    }, { todayKey: "2026-12-19", mentionUsers: [{ id: 1, username: "zhangsan", displayName: "张三" }] });
    assert.equal(createdTasks.appliedCount, 1);
    assert.equal(createdTasks.nextState.tasks.length, 2);
    assert.equal(createdTasks.nextState.tasks[1].participants, "@张三");
    assert.equal(createdTasks.nextState.tasks[1].deadlineDate, "2026-12-24");

    const createdInbox = applyProposalOperationsToState(baseState, {
      type: "create_items",
      payload: { mode: "inbox", items: [{ name: "电话联系设计院", day: "2026-12-19" }] }
    }, { todayKey: "2026-12-19" });
    assert.equal(createdInbox.appliedCount, 1);
    assert.equal(createdInbox.nextState.inbox.length, 2);

    // 5. Proposal mutation engine: update_workspace ops
    const updated = applyProposalOperationsToState(baseState, {
      type: "update_workspace",
      payload: {
        operations: [
          { op: "reschedule_plan", taskId: "t1", fromDay: "2026-12-19", toDay: "2026-12-21", title: "核对报价单" },
          { op: "add_daily_plan", taskId: "t1", day: "2026-12-19", title: "准备评审PPT", reason: "提前备稿" },
          { op: "toggle_plan_done", taskId: "t1", day: "2026-12-19", title: "准备评审PPT", done: true },
          { op: "update_task", taskId: "t1", priority: "高", deadlineDate: "", blocked: false, participants: "@zhangsan" },
          { op: "update_checklist", taskId: "t1", checklistAdd: ["确认预算签字", "同步设计图"] },
          { op: "toggle_inbox_done", inboxId: "in1", done: true }
        ]
      }
    }, { todayKey: "2026-12-19", mentionUsers: [{ id: 1, username: "zhangsan", displayName: "张三" }] });
    assert.equal(updated.appliedCount, 6);
    const t1 = updated.nextState.tasks[0];
    assert.equal(t1.priority, "高");
    assert.equal(t1.deadlineMode, "none");
    assert.equal(t1.blocked, false);
    assert.equal(t1.participants, "@张三");
    assert.equal(t1.checklist.length, 2);
    assert.equal(t1.dailyActions["2026-12-21"]?.length, 1);
    assert.equal(t1.dailyActions["2026-12-19"]?.[0]?.done, true);
    assert.equal(updated.nextState.inbox[0].done, true);
    assert.equal(updated.nextState.inbox[0].doneDay, "2026-12-19");

    const toggledChecklist = applyProposalOperationsToState(updated.nextState, {
      type: "update_workspace",
      payload: {
        operations: [
          { op: "update_checklist", taskId: "t1", checklistToggle: [{ text: "预算签字", done: true }] }
        ]
      }
    }, { todayKey: "2026-12-19" });
    assert.equal(toggledChecklist.appliedCount, 1);
    assert.equal(toggledChecklist.nextState.tasks[0].checklist[0].done, true);
    assert.equal(toggledChecklist.nextState.tasks[0].checklist[1].done, false);

    const archived = applyProposalOperationsToState(updated.nextState, {
      type: "update_workspace",
      payload: { operations: [{ op: "archive_task", taskId: "t1" }] }
    }, { todayKey: "2026-12-19" });
    assert.equal(archived.appliedCount, 1);
    assert.equal(archived.nextState.tasks.length, 0);
    assert.equal(archived.nextState.archivedTasks.length, 1);
    assert.equal(archived.nextState.archivedTasks[0].status, "已完成");
  });

  test("server/ files are strictly self-contained and never import from ../src/ (production release package omits src/)", () => {
    const serverDir = path.resolve("server");
    const files = fs.readdirSync(serverDir).filter((f) => f.endsWith(".js"));
    assert.equal(files.length > 0, true);
    for (const file of files) {
      const code = fs.readFileSync(path.join(serverDir, file), "utf8");
      assert.equal(
        /from\s+["']\.\.\/src\//.test(code),
        false,
        `server/${file} must not import from ../src/ because release packages only ship server/ and public/`
      );
    }
  });

  test("extractJsonFromText and extractParsedTaskArray handle think tags, prose braces, arrays, and alternate task shapes", () => {
    const withThink = '<think>用户提到{文旅}，需要输出JSON</think>\n{"summary":"ok","tasks":[{"name":"跟文旅事业部开会"}]}';
    assert.deepEqual(extractJsonFromText(withThink), { summary: "ok", tasks: [{ name: "跟文旅事业部开会" }] });

    const proseArray = '解析结果如下：\n[{"name":"任务A"},{"title":"任务B"}]\n以上。';
    const parsedArr = extractJsonFromText(proseArray);
    assert.equal(Array.isArray(parsedArr), true);
    assert.equal(extractParsedTaskArray(parsedArr).length, 2);

    const proseBrace = '提示：字段名遵循 {tasks} 约定\n{"items":[{"name":"核对合同"}]}';
    assert.deepEqual(extractParsedTaskArray(extractJsonFromText(proseBrace)), [{ name: "核对合同" }]);

    assert.deepEqual(extractParsedTaskArray({ task: { name: "单条包装" } }), [{ name: "单条包装" }]);
    assert.deepEqual(extractParsedTaskArray({ title: "单条根对象", priority: "中" }), [{ title: "单条根对象", priority: "中" }]);
    assert.deepEqual(extractParsedTaskArray({ data: { tasks: [{ name: "嵌套data" }] } }), [{ name: "嵌套data" }]);
  });

  test("localParseNaturalInput avoids urgent default category for normal tasks and distinguishes parse_failed fallback copy", () => {
    const urgentFirstCats = ["紧急任务", "日常任务", "临时事项", "行政商务流程"];
    assert.equal(pickDefaultCategory(urgentFirstCats, "中"), "日常任务");
    assert.equal(pickDefaultCategory(urgentFirstCats, "高"), "紧急任务");
    assert.equal(pickDefaultCategory(["紧急任务", "项目推进"], "中"), "项目推进");

    const normal = localParseNaturalInput({
      text: "周二跟文旅事业部开会",
      todayKey: "2026-12-19",
      categories: urgentFirstCats,
      fallbackReason: "parse_failed"
    });
    assert.equal(normal.engine, "rules");
    assert.equal(normal.tasks[0].priority, "中");
    assert.equal(normal.tasks[0].category, "日常任务");
    assert.equal(normal.tasks[0].deadlineDate, "2026-12-22");
    assert.equal(normal.summary.includes("API Key"), false);
    assert.match(normal.summary, /格式异常.*兜底/);

    const urgent = localParseNaturalInput({
      text: "紧急：周二跟文旅事业部开会",
      todayKey: "2026-12-19",
      categories: urgentFirstCats
    });
    assert.equal(urgent.tasks[0].priority, "高");
    assert.equal(urgent.tasks[0].category, "紧急任务");
    assert.match(urgent.summary, /管理员在设置中心配置大模型/);

    const multiFallback = localParseNaturalInput({
      text: "1. 周二跟文旅事业部开会\n2. 周三核对预算",
      todayKey: "2026-12-19",
      categories: urgentFirstCats,
      fallbackReason: "parse_failed"
    });
    assert.equal(multiFallback.tasks.length, 2);
    assert.equal(multiFallback.tasks[0].category, "日常任务");
    assert.equal(multiFallback.summary.includes("配置大模型"), false);
    assert.match(multiFallback.summary, /格式异常.*兜底/);
  });

  test("filterGroundedParticipants strips phantom department-wide @mentions while keeping explicitly referenced colleagues", () => {
    const users = [
      { id: 1, username: "liuxiaojian", displayName: "刘晓剑", departmentName: "文旅事业部" },
      { id: 2, username: "zhangchangjian", displayName: "张昌健", departmentName: "文旅事业部" },
      { id: 3, username: "zhangxiaoyue", displayName: "张萧月", departmentName: "文旅事业部" },
      { id: 4, username: "mipeng", displayName: "米鹏", departmentName: "文旅事业部" },
      { id: 5, username: "admin", displayName: "刘昊", departmentName: "数智拓展" },
      { id: 6, username: "zoukexuan", displayName: "邹可萱", departmentName: "数智拓展" }
    ];

    assert.equal(
      filterGroundedParticipants("@刘晓剑 @张昌健 @张萧月 @米鹏", "周二跟文旅事业部开会", users),
      ""
    );
    assert.equal(
      filterGroundedParticipants("@刘昊 @米鹏", "周二找刘总开会", users),
      "@刘昊"
    );
    assert.equal(
      filterGroundedParticipants("@邹可萱 @米鹏", "周二找可萱核对数据", users),
      "@邹可萱"
    );
    assert.equal(
      filterGroundedParticipants("@邹可萱", "周二 @zoukexuan 一起确认", users),
      "@邹可萱"
    );
  });

  test("inferCaptureKind and localParseNaturalInput classify lightweight one-offs as inbox with scheduled day and complex work as task", () => {
    const meeting = localParseNaturalInput({
      text: "周二跟文旅事业部开会",
      todayKey: "2026-12-19",
      categories: ["紧急任务", "日常任务"]
    });
    assert.equal(meeting.tasks[0].kind, "inbox");
    assert.equal(meeting.tasks[0].day, "2026-12-22");

    const formal = localParseNaturalInput({
      text: "下周三前完成朝天宫项目方案评审",
      todayKey: "2026-12-19",
      categories: ["紧急任务", "日常任务"],
      projects: [{ id: 7, name: "朝天宫项目" }]
    });
    assert.equal(formal.tasks[0].kind, "task");
    assert.equal(formal.tasks[0].day, "2026-12-23");

    assert.equal(inferCaptureKind({ kind: "inbox", projectId: 7 }, "项目会"), "inbox");
    assert.equal(inferCaptureKind({ kind: "task" }, "开个短会"), "task");
    assert.equal(inferCaptureKind({ name: "下午寄快递", priority: "中", dailyPlans: [{ day: "2026-12-19", title: "寄快递" }] }), "inbox");
    assert.equal(inferCaptureKind({ name: "多天推进", priority: "中", dailyPlans: [{ day: "2026-12-19", title: "第一步" }, { day: "2026-12-20", title: "第二步" }] }), "task");
  });

  test("buildLeadershipDashboardPayload aggregates company department highlights + next-week milestones and department per-member weekly schedules", () => {
    const departments = [
      { id: 1, name: "数智产品部", parentId: null, sortOrder: 10, description: "数智化研发与运营" },
      { id: 2, name: "数智拓展", parentId: 1, sortOrder: 11, description: "" },
      { id: 3, name: "办公室", parentId: null, sortOrder: 20, description: "行政与人力" }
    ];
    const users = [
      { id: 10, username: "tang", displayName: "汤林超", jobTitle: "数智产品部部长", departmentId: 1, departmentName: "数智产品部", deptRole: "manager" },
      { id: 11, username: "liu", displayName: "刘昊", jobTitle: "数智拓展总监", departmentId: 2, departmentName: "数智拓展", deptRole: "manager" },
      { id: 12, username: "zhao", displayName: "赵文东", jobTitle: "前端开发", departmentId: 2, departmentName: "数智拓展", deptRole: "member" },
      { id: 20, username: "shao", displayName: "邵颖", jobTitle: "办公室主任", departmentId: 3, departmentName: "办公室", deptRole: "manager" }
    ];
    const tasks = [
      {
        workspaceUserId: 11, id: "t1", name: "智汇无限平台", description: "功能迭代", priority: "高", status: "进行中",
        participants: "@赵文东 @刘昊 @徐军", projectId: 100, projectName: "智汇无限",
        deadlineMode: "date", deadlineDate: "2026-12-25", isArchived: false, updatedAt: "2026-12-18T08:00:00Z"
      },
      {
        workspaceUserId: 11, id: "t_secret", name: "机密评估", description: "", priority: "中", status: "进行中",
        participants: "", projectId: 999, projectName: "保密项目",
        deadlineMode: "none", deadlineDate: "", isArchived: false, updatedAt: "2026-12-17T08:00:00Z"
      },
      {
        workspaceUserId: 12, id: "t2", name: "前端联调专项", description: "", priority: "中", status: "进行中",
        participants: "", projectId: null, projectName: "",
        deadlineMode: "none", deadlineDate: "", isArchived: false, updatedAt: "2026-12-18T08:00:00Z"
      },
      {
        workspaceUserId: 10, id: "t_done", name: "月初评审", description: "", priority: "中", status: "已完成",
        participants: "", projectId: null, projectName: "",
        deadlineMode: "none", deadlineDate: "", isArchived: true, archivedAt: "2026-12-10T09:00:00Z", updatedAt: "2026-12-10T09:00:00Z"
      }
    ];
    const dailyActions = [
      { workspaceUserId: 11, taskId: "t1", dayKey: "2026-12-18", title: "完成赛事中心V2上线", content: "", status: "done", done: true },
      { workspaceUserId: 11, taskId: "t1", dayKey: "2026-12-23", title: "高校试点账号开通", content: "", status: "pending", done: false },
      { workspaceUserId: 12, taskId: "t2", dayKey: "2026-12-22", title: "首页移动端适配", content: "", status: "pending", done: false }
    ];
    const inboxByUser = new Map([
      [12, [{ id: "in1", day: "2026-12-18", text: "修复构建脚本警告", done: true }]]
    ]);

    const company = buildLeadershipDashboardPayload({
      mode: "company",
      todayKey: "2026-12-19",
      users,
      departments,
      tasks,
      dailyActions,
      inboxByUser,
      visibleProjectIds: [100],
      scopeLabel: "全公司"
    });
    assert.equal(company.mode, "company");
    assert.equal(company.departments.length, 2);
    // Active dept rolls up sub-department and comes before silent dept
    assert.equal(company.departments[0].name, "数智产品部");
    assert.equal(company.departments[0].membersTotal, 3);
    assert.equal(company.departments[0].membersActive, 2);
    assert.equal(company.departments[0].monthCompletedTasks, 1);
    const hlMain = company.departments[0].highlights.find((h) => h.taskId === "t1");
    assert.equal(hlMain.collaboratorCount, 2); // excludes owner 刘昊
    assert.equal(hlMain.projectName, "智汇无限");
    assert.equal(hlMain.latestAction, "完成赛事中心V2上线");
    const hlSecret = company.departments[0].highlights.find((h) => h.taskId === "t_secret");
    assert.equal(hlSecret.projectName, ""); // confidential project name masked!
    assert.equal(company.departments[1].name, "办公室");
    assert.equal(company.departments[1].activeTasks, 0);
    // Next week milestones (2026-12-21..2026-12-27) sorted chronologically, deadline marked
    assert.equal(company.nextWeekMilestones.length, 3);
    assert.equal(company.nextWeekMilestones[0].day, "2026-12-22");
    assert.equal(company.nextWeekMilestones[2].day, "2026-12-25");
    assert.equal(company.nextWeekMilestones[2].kind, "deadline");

    const dept = buildLeadershipDashboardPayload({
      mode: "department",
      todayKey: "2026-12-19",
      users: users.slice(0, 3),
      departments,
      tasks,
      dailyActions,
      inboxByUser,
      visibleProjectIds: [100],
      scopeLabel: "数智产品部",
      departmentId: 1,
      canGoBackToCompany: true
    });
    assert.equal(dept.mode, "department");
    assert.equal(dept.canGoBackToCompany, true);
    assert.deepEqual(dept.subTeams, ["数智产品部", "数智拓展"]);
    const zhao = dept.members.find((m) => m.user.id === 12);
    assert.equal(zhao.thisWeekItems.length, 1);
    assert.equal(zhao.thisWeekItems[0].isInbox, true);
    assert.equal(zhao.nextWeekItems.length, 1);
    assert.equal(zhao.ongoingTasks.length, 1); // t2 has no this-week daily item, preserved as ongoing
    assert.equal(zhao.collabTasks.length, 1); // explicitly @mentioned in t1 participants (owned by 刘昊)
    assert.equal(zhao.collabTasks[0].taskId, "t1");
    assert.equal(zhao.collabTasks[0].ownerName, "刘昊");
    const tang = dept.members.find((m) => m.user.id === 10);
    assert.equal(tang.thisWeekItems.length, 0);
    // Empty member sorted after active members
    assert.equal(dept.members[dept.members.length - 1].user.id, 10);
  });

  test("recurring task engine handles weekdays, weekly, monthly (incl. Feb clamp), skippedDays, deadline cap, and agent proposals", () => {
    // Normalization & labels
    assert.equal(normalizeRecurrenceServer({ type: "none" }), null);
    assert.deepEqual(normalizeRecurrenceServer({ type: "weekdays" }), { type: "weekdays" });
    assert.deepEqual(normalizeRecurrenceServer({ type: "weekly", weekday: 1 }), { type: "weekly", weekday: 1 });
    assert.equal(formatRecurrenceLabel({ type: "weekdays" }), "每工作日");
    assert.equal(formatRecurrenceLabel({ type: "weekly", weekday: 5 }), "每周五");
    assert.equal(formatRecurrenceLabel({ type: "monthly", monthDay: 25 }), "每月 25 号");

    // Matching rules (2026-12-19 is Saturday, 2026-12-21 is Monday)
    assert.equal(doesRecurrenceMatchDay({ type: "weekdays" }, "2026-12-19"), false);
    assert.equal(doesRecurrenceMatchDay({ type: "weekdays" }, "2026-12-20"), false);
    assert.equal(doesRecurrenceMatchDay({ type: "weekdays" }, "2026-12-21"), true);
    assert.equal(doesRecurrenceMatchDayServer({ type: "weekly", weekday: 1 }, "2026-12-21"), true);
    assert.equal(doesRecurrenceMatchDayServer({ type: "weekly", weekday: 1 }, "2026-12-22"), false);
    // Monthly 31st clamps to Feb 28 (non-leap 2026) and Feb 29 (leap 2028)
    assert.equal(doesRecurrenceMatchDayServer({ type: "monthly", monthDay: 31 }, "2026-02-28"), true);
    assert.equal(doesRecurrenceMatchDayServer({ type: "monthly", monthDay: 31 }, "2028-02-28"), false);
    assert.equal(doesRecurrenceMatchDayServer({ type: "monthly", monthDay: 31 }, "2028-02-29"), true);

    // Materialization respects todayKey lower bound, skippedDays, deadlineDate cap, and existing user entries
    const baseTask = {
      id: "rec1",
      name: "公共文化云双号推文",
      status: "进行中",
      priority: "中",
      deadlineMode: "date",
      deadlineDate: "2026-12-25",
      recurrence: { type: "weekdays", skippedDays: ["2026-12-23"] },
      dailyActions: {
        "2026-12-21": [{ title: "自定义周一内容", content: "", done: true, status: "done" }]
      }
    };
    const matClient = materializeRecurringTaskForWindow(baseTask, {
      todayKey: "2026-12-19",
      windowStart: "2026-12-14", // past days must NOT be generated
      windowEnd: "2026-12-31" // capped at deadlineDate 2026-12-25
    });
    assert.equal(matClient.changed, true);
    assert.equal(matClient.task.dailyActions["2026-12-14"], undefined); // no past backfill
    assert.equal(matClient.task.dailyActions["2026-12-19"], undefined); // Saturday skipped
    assert.equal(matClient.task.dailyActions["2026-12-21"][0].title, "自定义周一内容"); // existing preserved
    assert.equal(Boolean(matClient.task.dailyActions["2026-12-22"]), true);
    assert.equal(matClient.task.dailyActions["2026-12-23"], undefined); // skippedDays respected
    assert.equal(Boolean(matClient.task.dailyActions["2026-12-24"]), true);
    assert.equal(Boolean(matClient.task.dailyActions["2026-12-25"]), true);
    assert.equal(matClient.task.dailyActions["2026-12-28"], undefined); // deadline cap respected

    // Server materializer matches client & stops when paused/completed
    const pausedRes = materializeRecurringPlansForTaskServer({ ...baseTask, status: "已搁置" }, {
      todayKey: "2026-12-19",
      windowStart: "2026-12-19",
      windowEnd: "2026-12-31"
    });
    assert.equal(pausedRes.changed, false);

    // AI Agent proposal creation with recurrence materializes upcoming occurrence
    const createdByAgent = applyProposalOperationsToState(
      { schemaVersion: 4, categories: ["日常事务"], tasks: [], archivedTasks: [], inbox: [] },
      {
        type: "create_items",
        payload: {
          mode: "tasks",
          items: [{ name: "每周一推文发布", recurrence: { type: "weekly", weekday: 1 }, dailyPlans: [] }]
        }
      },
      { todayKey: "2026-12-19" }
    );
    assert.equal(createdByAgent.appliedCount, 1);
    assert.deepEqual(createdByAgent.nextState.tasks[0].recurrence, { type: "weekly", weekday: 1 });
    assert.equal(Boolean(createdByAgent.nextState.tasks[0].dailyActions["2026-12-21"]), true);
    assert.equal(Boolean(createdByAgent.nextState.tasks[0].dailyActions["2026-12-28"]), true);

    // Leadership dashboard projects upcoming recurring items for department view
    const deptProj = buildLeadershipDashboardPayload({
      mode: "department",
      todayKey: "2026-12-19",
      users: [{ id: 1, username: "u1", displayName: "李丹青", jobTitle: "研发", departmentId: 2, departmentName: "公共文化", deptRole: "member" }],
      departments: [{ id: 2, name: "公共文化", parentId: null, sortOrder: 1 }],
      tasks: [{
        workspaceUserId: 1, id: "rt1", name: "双号推文发布", status: "进行中", priority: "中",
        participants: "", deadlineMode: "none", deadlineDate: "", isArchived: false,
        recurrence: { type: "weekly", weekday: 1 }
      }],
      dailyActions: [],
      inboxByUser: new Map(),
      scopeLabel: "公共文化",
      departmentId: 2
    });
    assert.equal(deptProj.members[0].nextWeekItems.length, 1);
    assert.equal(deptProj.members[0].nextWeekItems[0].day, "2026-12-21");
    assert.equal(deptProj.members[0].nextWeekItems[0].isRecurring, true);
  });
});
