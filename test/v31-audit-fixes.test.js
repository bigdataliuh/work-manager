import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, test } from "node:test";

import {
  buildDailyPlanActivityEntries,
  buildDayPlanActivityEntries,
  buildTaskActivityEntries
} from "../server/activity-repository.js";
import {
  AI_PROVIDER_PRESETS,
  buildReportPolishSystemPrompt,
  compactTableRowsForAi,
  extractJsonFromText,
  extractPolishedReportPayload,
  resolveModelForTier,
  splitStreamedPolishedReport,
  validateSafeAiBaseUrl
} from "../server/ai-service.js";
import {
  applyProposalOperationsToState,
  applyProposalOverrides,
  buildAgentSystemPrompt,
  buildAgentToolDefinitions,
  compactToolPayloadForLlm,
  createStreamRoundAccumulator,
  extractEntityRefsFromToolOutput,
  formatEntityRefsNote,
  mergeSessionAttachments,
  normalizeAutoTitle,
  rollupDailyTrendToWeeks,
  sanitizeSafeLinkUrl,
  selectMessagesToCompact
} from "../server/ai-agent.js";
import { getHierarchyRank, readSessionCookie } from "../server/auth-repository.js";
import {
  classifyBailianFileSupport,
  rerankAuthorizedCandidatesLocal,
  signAliyunRoaV3Request,
  validateBailianEndpoint
} from "../server/bailian-kb-client.js";
import { parseMultipartKbUpload } from "../server/kb-multipart.js";
import {
  extractKbPlainTextForAi,
  getKbPreviewKind,
  parseCsvBuffer,
  parseDocxBuffer,
  parsePptxBuffer,
  parseXlsxBuffer
} from "../server/kb-office-preview.js";
import {
  buildKbVisibilitySql,
  buildMajorDepartmentList,
  canActorCreateKbFolder,
  canActorManageKbDoc,
  canActorManageKbFolder,
  canActorViewKbDoc,
  inferSafeMimeType,
  isPreviewableMime,
  resolveMajorDepartmentId
} from "../server/kb-repository.js";
import {
  beijingDateKeyFromValue,
  clampInt,
  diffIsoDays,
  isValidIsoDay,
  safeClipUnicode,
  shiftIsoDay
} from "../server/date-utils.js";
import { escapeDingTalkMarkdown, isWithinScheduleWindow } from "../server/dingtalk-service.js";
import {
  applyLeadershipBriefSummaries,
  buildLeadershipBriefInput,
  buildLeadershipDashboardPayload,
  parseLeadershipBriefLlmOutput
} from "../server/leadership-repository.js";
import { buildUserMentionMap, resolveMentionedUsers } from "../server/notification-repository.js";
import { mergeSingleTaskFromSnapshot } from "../server/state-repository.js";
import {
  doesRecurrenceMatchDayServer,
  materializeRecurringPlansForTaskServer,
  mergeWorkspaceStatesThreeWay,
  normalizeRecurrenceServer,
  taskFieldsFingerprint
} from "../server/task-repository.js";
import { buildDailyCardInfo, getSolarTermName } from "../src/chineseCalendar.js";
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
import {
  buildMonthWeekBuckets,
  buildPersonalReportSource,
  buildReportTitle,
  buildStructuredReportRows,
  cleanReportMentions,
  dedupePlanEntries,
  renderStructuredTextReport
} from "../src/reportBuilder.js";
import {
  buildReportClipboardPayload,
  buildReportWorkbookData,
  generateXlsxBytes
} from "../src/reportXlsx.js";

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
    assert.match(daily.text, /今日小事/);
    assert.match(daily.text, /寄出南京文旅项目合同原件/);
    assert.match(daily.text, /确认下周一评审会投影设备/);

    const weekly = buildWorkReport(data, { mode: "weekly", weekStart: "2026-12-14", weekEnd: "2026-12-20", includeRisks: false });
    assert.equal(weekly.stats.doneCount, 1);
    assert.match(weekly.text, /寄出南京文旅项目合同原件/);
  });

  test("buildReportPolishSystemPrompt adapts to personal vs aggregate department/project scope", () => {
    const deptPrompt = buildReportPolishSystemPrompt({ scope: "department", scopeLabel: "部门/团队", mode: "weekly" });
    assert.match(deptPrompt, /跨人合并去重/);
    assert.match(deptPrompt, /阻塞卡点/);

    const personalPrompt = buildReportPolishSystemPrompt({ scope: "personal", scopeLabel: "个人", mode: "daily" });
    assert.match(personalPrompt, /零散待办成果化/);
    assert.equal(personalPrompt.includes("跨人合并去重"), false);
  });

  test("defensive guards prevent crashes on malformed dates, null payloads, prototype keys, and incomplete plan items", () => {
    // 1. Strict ISO day validation blocks untrimmed strings & 1-element arrays
    assert.equal(isValidIsoDay(" 2026-04-01 "), false);
    assert.equal(isValidIsoDay(["2026-04-01"]), false);
    assert.equal(shiftIsoDay(["2026-04-01"], 1), "");
    assert.equal(diffIsoDays(["2026-04-01"], "2026-04-02"), 0);

    // 2. Report polish prompt ignores Object.prototype keys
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

    // 2. Orthogonal RBAC isolation (member: 9 tools without query_analytics; manager: 10 tools including query_analytics)
    const memberToolDefs = buildAgentToolDefinitions({ canAccessTeam: false });
    const managerToolDefs = buildAgentToolDefinitions({ canAccessTeam: true });
    assert.equal(memberToolDefs.length, 9);
    assert.equal(managerToolDefs.length, 10);
    const memberTools = memberToolDefs.map((t) => t.function.name);
    const managerTools = managerToolDefs.map((t) => t.function.name);
    assert.equal(memberTools.includes("query_analytics"), false);
    assert.equal(managerTools.includes("query_analytics"), true);
    assert.equal(memberTools.includes("search_knowledge_base"), true);
    assert.equal(managerTools.includes("search_knowledge_base"), true);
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

  test("extractJsonFromText handles think tags, prose braces, and JSON arrays cleanly", () => {
    const withThink = '<think>用户提到{文旅}，需要输出JSON</think>\n{"summary":"ok","tasks":[{"name":"跟文旅事业部开会"}]}';
    assert.deepEqual(extractJsonFromText(withThink), { summary: "ok", tasks: [{ name: "跟文旅事业部开会" }] });

    const proseArray = '解析结果如下：\n[{"name":"任务A"},{"title":"任务B"}]\n以上。';
    const parsedArr = extractJsonFromText(proseArray);
    assert.equal(Array.isArray(parsedArr), true);
    assert.equal(parsedArr.length, 2);

    const proseBrace = '提示：字段名遵循 {items} 约定\n{"items":[{"name":"核对合同"}]}';
    assert.deepEqual(extractJsonFromText(proseBrace), { items: [{ name: "核对合同" }] });
  });

  test("streamlined architecture guards: legacy single-point AI routes removed and state history restricted to super-admin", () => {
    const serverIndex = fs.readFileSync(path.resolve("server/index.js"), "utf8");
    assert.equal(serverIndex.includes('"/api/ai/parse-input"'), false);
    assert.equal(serverIndex.includes('"/api/ai/extract-meeting"'), false);
    assert.equal(serverIndex.includes('"/api/ai/plan-today"'), false);
    assert.equal(serverIndex.includes('"/api/ai/breakdown"'), true);
    assert.equal(serverIndex.includes('"/api/ai/polish-report"'), true);
    assert.equal(serverIndex.includes('"/api/ai/agent/chat"'), true);
    assert.match(serverIndex, /app\.get\("\/api\/state\/history",\s*requireAuth,\s*requireSuperAdmin/);
    assert.match(serverIndex, /app\.get\("\/api\/state\/history\/:revision",\s*requireAuth,\s*requireSuperAdmin/);

    const teamView = fs.readFileSync(path.resolve("src/views/TeamView.jsx"), "utf8");
    assert.equal(teamView.includes('viewMode === "list"'), false);
    assert.equal(teamView.includes('viewMode === "cards"'), false);
    assert.equal(teamView.includes('viewMode === "analytics"'), true);
    assert.equal(teamView.includes('viewMode === "tree"'), true);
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

  test("holistic leadership cockpit builds company dual-track projects/escalations, department workstreams/rhythm, and AI brief cache overlays", () => {
    const departments = [
      { id: 1, name: "数智产品部", parentId: null, sortOrder: 10, description: "数智化" },
      { id: 2, name: "数智拓展", parentId: 1, sortOrder: 11, description: "" },
      { id: 3, name: "会展事业部", parentId: null, sortOrder: 20, description: "会展" }
    ];
    const users = [
      { id: 11, username: "liu", displayName: "刘昊", jobTitle: "数智拓展总监", departmentId: 2, departmentName: "数智拓展", deptRole: "manager" },
      { id: 12, username: "xu", displayName: "徐军", jobTitle: "JAVA工程师", departmentId: 2, departmentName: "数智拓展", deptRole: "member" },
      { id: 21, username: "jiang", displayName: "姜懿珍", jobTitle: "会展部部长", departmentId: 3, departmentName: "会展事业部", deptRole: "manager" }
    ];
    const projects = [
      {
        id: 100,
        name: "AI 视听平台专项",
        code: "AV01",
        color: "#2563EB",
        status: "active",
        ownerUserId: 11,
        ownerName: "刘昊",
        members: [{ userId: 11 }, { userId: 12 }, { userId: 21 }]
      },
      {
        id: 999,
        name: "保密项目",
        code: "SEC",
        color: "#000",
        status: "active",
        ownerUserId: 21,
        ownerName: "姜懿珍",
        members: [{ userId: 21 }]
      }
    ];
    const tasks = [
      {
        workspaceUserId: 11, id: "t1", name: "配音灰度修复", status: "进行中", priority: "高",
        projectId: 100, projectName: "AI 视听平台专项", blocked: false, blockerReason: "",
        deadlineMode: "date", deadlineDate: "2026-12-25", isArchived: false, updatedAt: "2026-12-23T10:00:00Z"
      },
      {
        workspaceUserId: 12, id: "t2", name: "微信扫码登录", status: "进行中", priority: "高",
        projectId: 100, projectName: "AI 视听平台专项", blocked: true, blockerReason: "主体资质待用印",
        deadlineMode: "date", deadlineDate: "2026-12-22", isArchived: false, updatedAt: "2026-12-23T11:00:00Z"
      },
      {
        workspaceUserId: 21, id: "t3", name: "新春特展筹备", status: "进行中", priority: "高",
        projectId: 999, projectName: "保密项目", blocked: false, blockerReason: "",
        deadlineMode: "date", deadlineDate: "2026-12-25", isArchived: false, updatedAt: "2026-12-23T09:00:00Z"
      }
    ];
    const dailyActions = [
      { workspaceUserId: 11, taskId: "t1", dayKey: "2026-12-21", title: "完成预发灰度验证", content: "", done: true, status: "done" },
      { workspaceUserId: 12, taskId: "t2", dayKey: "2026-12-23", title: "提交主体盖章申请", content: "", done: false, status: "pending" },
      { workspaceUserId: 21, taskId: "t3", dayKey: "2026-12-23", title: "完成二稿评审", content: "", done: true, status: "done" }
    ];

    const company = buildLeadershipDashboardPayload({
      mode: "company",
      todayKey: "2026-12-24",
      users,
      departments,
      projects,
      tasks,
      dailyActions,
      visibleProjectIds: [100]
    });
    assert.equal(company.projects.length, 1); // project 999 filtered out by visibleProjectIds
    assert.equal(company.projects[0].projectId, 100);
    assert.equal(company.projects[0].blockedCount, 1);
    assert.equal(company.projects[0].status, "risk");
    assert.equal(company.projects[0].thisWeekDone, 1);
    assert.equal(company.projects[0].thisWeekTotal, 2);
    assert.equal(company.summary.blockedCount, 1);
    assert.equal(company.summary.overdueCount, 1);
    assert.equal(company.escalations[0].kind, "blocked");
    assert.equal(company.escalations[0].title, "微信扫码登录");

    const briefIn = buildLeadershipBriefInput(company);
    const briefIn2 = buildLeadershipBriefInput(company);
    assert.equal(briefIn.cacheKey, "company:2026-12-21");
    assert.equal(briefIn.fingerprint, briefIn2.fingerprint);
    assert.ok(briefIn.items.some((i) => i.id === "proj:100"));

    applyLeadershipBriefSummaries(company, {
      "proj:100": "**配音灰度已验证**，微信扫码等待主体用印。"
    });
    assert.equal(company.projects[0].aiSummary, "配音灰度已验证，微信扫码等待主体用印。");

    const dept = buildLeadershipDashboardPayload({
      mode: "department",
      todayKey: "2026-12-24",
      users: users.slice(0, 2),
      departments,
      projects,
      tasks: tasks.slice(0, 2),
      dailyActions: dailyActions.slice(0, 2),
      visibleProjectIds: [100],
      scopeLabel: "数智拓展",
      departmentId: 2
    });
    assert.equal(dept.workstreams.length, 1); // t1 + t2 merged into project 100 workstream!
    assert.equal(dept.workstreams[0].kind, "project");
    assert.equal(dept.workstreams[0].done, 1);
    assert.equal(dept.workstreams[0].total, 2);
    assert.equal(dept.thisWeekRhythm.length, 5);
    assert.equal(dept.thisWeekRhythm[0].done, 1); // Monday 12-21
    assert.equal(dept.thisWeekRhythm[3].isToday, true); // Thursday 12-24
    assert.equal(dept.risks.length, 2); // t2 blocked + t1 due soon
    const xuRow = dept.members.find((m) => m.user.id === 12);
    assert.equal(xuRow.loadLevel, "risk");
    assert.equal(xuRow.loadLabel, "阻塞 1");

    // parseLeadershipBriefLlmOutput maps short slot keys (k0/k1) back to arbitrary Chinese briefIds and strips Markdown
    const slotItems = [
      { id: "proj:100", name: "AI 视听平台专项" },
      { id: "ws:task:江苏文创员工工作管理平台开发及优化", name: "江苏文创员工工作管理平台开发及优化" }
    ];
    const parsedSlots = parseLeadershipBriefLlmOutput(
      "```json\n{\"summaries\":{\"k0\":\"**配音灰度已完成**，微信扫码等待主体盖章。\",\"k1\":\"登录页与驾驶舱已发布上线。\",\"k99\":\"忽略未知键\"}}\n```",
      slotItems
    );
    assert.deepEqual(parsedSlots, {
      "proj:100": "配音灰度已完成，微信扫码等待主体盖章。",
      "ws:task:江苏文创员工工作管理平台开发及优化": "登录页与驾驶舱已发布上线。"
    });
    // Also supports array output and direct briefId fallback
    const parsedArray = parseLeadershipBriefLlmOutput(
      JSON.stringify([{ id: "proj:100", summary: "项目推进正常" }]),
      slotItems
    );
    assert.deepEqual(parsedArray, { "proj:100": "项目推进正常" });

    // Department payload exposes >8 workstreams (up to 30) so UI can expand to match summary.workstreamCount
    const manyTasks = Array.from({ length: 12 }, (_, idx) => ({
      workspaceUserId: 11,
      id: `mt_${idx}`,
      name: `独立专项任务${idx}`,
      status: "进行中",
      priority: "中",
      projectId: null,
      blocked: false,
      deadlineMode: "none",
      isArchived: false,
      updatedAt: "2026-12-23T10:00:00Z"
    }));
    const manyDept = buildLeadershipDashboardPayload({
      mode: "department",
      todayKey: "2026-12-24",
      users: users.slice(0, 1),
      departments,
      projects: [],
      tasks: manyTasks,
      dailyActions: [],
      scopeLabel: "数智拓展",
      departmentId: 2
    });
    assert.equal(manyDept.summary.workstreamCount, 12);
    assert.equal(manyDept.workstreams.length, 12);

    // Regression guard: src/sync.js must never pass a raw unstringified object literal as request body
    const syncSrc = fs.readFileSync(path.resolve("src/sync.js"), "utf8");
    assert.equal(/\bbody:\s*\{/.test(syncSrc), false, "src/sync.js must JSON.stringify object request bodies");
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

  test("task activity engine records high-signal collaborative transitions, pairs cross-day moves, and suppresses noise", () => {
    const baseTask = {
      id: "t-act-1",
      name: "联调接口",
      status: "待启动",
      priority: "中",
      responsible: "邹可萱",
      participants: "@李丹青",
      blocked: false,
      blockerReason: "",
      deadlineMode: "date",
      deadlineDate: "2026-12-24",
      deadlineText: "",
      description: "初版说明",
      dailyActions: {
        "2026-12-21": [{ title: "输出接口文档", content: "", done: false, status: "pending" }]
      }
    };

    // 1. Direct assignment creation
    const assigned = buildTaskActivityEntries(null, false, baseTask, false, {
      context: { assignedToName: "邹可萱" }
    });
    assert.equal(assigned.length, 1);
    assert.equal(assigned[0].actionType, "assigned");
    assert.match(assigned[0].summary, /指派给「邹可萱」/);

    // 2. Minor description-only tweak produces ZERO noisy entries
    const noiseOnly = buildTaskActivityEntries(baseTask, false, { ...baseTask, description: "补充两句话" }, false);
    assert.equal(noiseOnly.length, 0);

    // 3. Status, priority, deadline, blocker, collaborator diff
    const mutated = {
      ...baseTask,
      status: "进行中",
      priority: "高",
      deadlineDate: "2026-12-26",
      blocked: true,
      blockerReason: "等待第三方回调白名单",
      participants: "@李丹青 @汤林超"
    };
    const diffs = buildTaskActivityEntries(baseTask, false, mutated, false);
    const types = diffs.map((d) => d.actionType);
    assert.deepEqual(types, ["status_changed", "priority_changed", "deadline_changed", "blocker_changed", "collaborators_changed"]);
    assert.match(diffs[0].summary, /「待启动」改为「进行中」/);
    assert.match(diffs[2].summary, /2026-12-24 改为 2026-12-26/);
    assert.match(diffs[3].summary, /标记为阻塞：等待第三方回调白名单/);
    assert.match(diffs[4].summary, /添加了协作者 @汤林超/);

    // 4. Completing a blocked task logs status change without redundant blocker-cleared noise
    const completed = { ...mutated, status: "已完成", blocked: false, blockerReason: "" };
    const completeDiff = buildTaskActivityEntries(mutated, false, completed, false);
    assert.deepEqual(completeDiff.map((d) => d.actionType), ["status_changed"]);

    // 5. Joining collaboration produces clean single entry
    const joined = buildTaskActivityEntries(
      baseTask,
      false,
      { ...baseTask, participants: "@李丹青 @刘昊" },
      false,
      { context: { joinedCollab: true, skipDailyPlans: true } }
    );
    assert.equal(joined.length, 1);
    assert.equal(joined[0].summary, "加入了该任务协作");

    // 6. Cross-day reschedule pairs into one move entry; bulk recurring fill collapses into one summary
    const moved = buildDailyPlanActivityEntries(
      { "2026-12-21": [{ title: "输出接口文档", done: false, status: "pending" }] },
      { "2026-12-23": [{ title: "输出接口文档", done: false, status: "pending", deferredFrom: "2026-12-21" }] }
    );
    assert.equal(moved.length, 1);
    assert.match(moved[0].summary, /12\/21 调整至 12\/23/);

    const bulk = buildDailyPlanActivityEntries(
      {},
      {
        "2026-12-21": [{ title: "晨会同步", done: false, status: "pending" }],
        "2026-12-22": [{ title: "晨会同步", done: false, status: "pending" }],
        "2026-12-23": [{ title: "晨会同步", done: false, status: "pending" }],
        "2026-12-24": [{ title: "晨会同步", done: false, status: "pending" }],
        "2026-12-25": [{ title: "晨会同步", done: false, status: "pending" }]
      }
    );
    assert.equal(bulk.length, 1);
    assert.match(bulk[0].summary, /新增了 5 条排期（12\/21 ~ 12\/25）/);

    // 7. Single-day toggle completion
    const toggled = buildDayPlanActivityEntries(
      [{ title: "核对报价", done: false, status: "pending" }],
      [{ title: "核对报价", done: true, status: "done" }],
      "2026-12-22"
    );
    assert.equal(toggled.length, 1);
    assert.match(toggled[0].summary, /完成了 12\/22 排期「核对报价」/);
  });

  test("reportBuilder deduplicates multi-day plans, cleans @mentions, includes collabTasks, and rolls up same-project tasks", () => {
    // 1. Mention cleanup strips @names & empty role noise while keeping email intact
    assert.equal(
      cleanReportMentions("完成20个文物点位的图像采集工作@卜彦文 @邹可萱"),
      "完成20个文物点位的图像采集工作"
    );
    assert.equal(
      cleanReportMentions("发送合同到 finance@jswc.cn（办理人@卜彦文 抄送@吕菽菲）"),
      "发送合同到 finance@jswc.cn"
    );

    // 2. Multi-day identical plans collapse into a single range entry
    const deduped = dedupePlanEntries([
      { day: "2026-12-21", text: "完成20个文物点位的图像采集工作@卜彦文 @邹可萱", done: true },
      { day: "2026-12-22", text: "完成20个文物点位的图像采集工作@邹可萱 @卜彦文", done: false },
      { day: "2026-12-23", text: "完成20个文物点位的图像采集工作@卜彦文 @邹可萱", done: false },
      { day: "2026-12-24", text: "完成20个文物点位的图像采集工作@邹可萱 @卜彦文", done: false },
      { day: "2026-12-25", text: "完成20个文物点位的图像采集工作@卜彦文 @邹可萱", done: false }
    ]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].dayLabel, "12/21~12/25");
    assert.match(deduped[0].text, /共5天，已完成1天/);

    // 3. Month week buckets cover full calendar month without dropping trailing days
    const buckets = buildMonthWeekBuckets("2026-12-01", "2026-12-31");
    assert.equal(buckets.length, 5);
    assert.equal(buckets[0].start, "2026-12-01");
    assert.equal(buckets[buckets.length - 1].end, "2026-12-31");

    // 4. Personal report source includes collabTasks and rolls up 3 same-project tasks into 1 row
    const projects = [{ id: 10, name: "大报恩寺智能馆长", color: "#059669" }];
    const data = normalizeData({
      tasks: [
        {
          id: "t1",
          name: "文物、空间图像采集",
          category: "紧急任务",
          projectId: 10,
          responsible: "我",
          participants: "@卜彦文 @邹可萱",
          deadlineMode: "date",
          deadlineDate: "2026-12-25",
          dailyActions: {
            "2026-12-21": [{ title: "完成20个文物点位采集@卜彦文", done: true, status: "done" }],
            "2026-12-22": [{ title: "完成20个文物点位采集@邹可萱", done: false, status: "pending" }]
          }
        },
        {
          id: "t2",
          name: "文字语料结构化",
          category: "日常任务",
          projectId: 10,
          responsible: "我",
          participants: "@邹可萱",
          dailyActions: {
            "2026-12-29": [{ title: "语料送报恩寺审核", done: false, status: "pending" }]
          }
        },
        {
          id: "t3",
          name: "文旅集团AI数智引擎",
          category: "内部项目",
          responsible: "我",
          dailyActions: {
            "2026-12-21": [{ title: "编制资本金验收材料", done: false, status: "pending" }]
          }
        }
      ],
      inbox: [
        { id: "in1", day: "2026-12-21", text: "确认展厅补拍档期", done: true, doneDay: "2026-12-21" }
      ]
    });
    const collabTasks = [
      {
        id: "ct1",
        name: "AI+AR智能馆长联调",
        category: "内部项目",
        projectId: 10,
        responsible: "汤林超",
        participants: "@刘昊 @卜彦文",
        workspaceUser: { id: 9, displayName: "汤林超", username: "tanglc" },
        dailyActions: {
          "2026-12-21": [{ title: "陪同客户体验智能馆长", done: true, status: "done" }]
        }
      }
    ];

    const source = buildPersonalReportSource({
      data,
      collabTasks,
      projects,
      authorName: "刘昊",
      mode: "weekly",
      weekStart: "2026-12-21",
      weekEnd: "2026-12-27",
      todayKey: "2026-12-21"
    });
    assert.equal(source.items.length, 5); // 3 own + 1 collab + 1 inbox

    const rolled = buildStructuredReportRows({
      items: source.items,
      mode: "weekly",
      groupByProject: true,
      weekBuckets: []
    });
    // 3 project-10 tasks roll up into 1 row + t3 + inbox = 3 rows total
    assert.equal(rolled.length, 3);
    assert.equal(rolled[0].isProjectGroup, true);
    assert.equal(rolled[0].name, "大报恩寺智能馆长");
    assert.equal(rolled[0].subTaskCount, 3);
    assert.match(rolled[0].deliverables, /1、文物、空间图像采集/);
    assert.match(rolled[0].deliverables, /2、文字语料结构化/);
    assert.match(rolled[0].deliverables, /3、AI\+AR智能馆长联调/);
    assert.equal(rolled[0].owner, "刘昊、汤林超");
    assert.equal(rolled[0].members, "卜彦文、邹可萱");
    assert.equal(rolled[0].progressText.includes("@卜彦文"), false);

    // 5. Flat mode keeps each item as its own row
    const flat = buildStructuredReportRows({
      items: source.items,
      mode: "weekly",
      groupByProject: false,
      weekBuckets: []
    });
    assert.equal(flat.length, 5);

    // 6. Text formatter omits empty sections (e.g. when only in-progress items exist)
    const onlyActiveText = renderStructuredTextReport({
      title: buildReportTitle({ scope: "personal", authorName: "刘昊", mode: "weekly", rangeStart: "2026-12-21", rangeEnd: "2026-12-27" }),
      rows: rolled.filter((r) => r.name === "文旅集团AI数智引擎"),
      mode: "weekly",
      scope: "personal",
      tone: "chat"
    });
    assert.equal(onlyActiveText.includes("暂无已完成"), false);
    assert.match(onlyActiveText, /【本周推进中】/);
  });

  test("reportXlsx generates standards-compliant OOXML .xlsx binary archive and merged WPS HTML clipboard", () => {
    const weekBuckets = buildMonthWeekBuckets("2026-12-01", "2026-12-31");
    const rows = [
      {
        id: "proj:10",
        isProjectGroup: true,
        subTaskCount: 2,
        name: "大报恩寺 & 智能馆长 <V2>",
        deliverables: "1、文物图像采集\n2、文字语料结构化",
        startLabel: "12月1日",
        endLabel: "12月31日",
        owner: "刘昊、汤林超",
        members: "卜彦文、邹可萱",
        status: "推进中",
        progressText: "已完成首批 20 点位",
        nextText: "下周送馆方审核",
        risk: "",
        score: "",
        weeks: weekBuckets.map((_, i) => ({
          plan: i === 3 ? "推进采集与送审" : "",
          done: i === 3 ? "已完成 20 点位" : ""
        }))
      }
    ];
    const wb = buildReportWorkbookData({
      title: "数智产品部工作月报（2026年12月）",
      mode: "monthly",
      excelLayout: "assessment",
      weekBuckets,
      rows,
      editedCells: { "proj:10::score": "15" }
    });

    const bytes = generateXlsxBytes(wb);
    assert.ok(bytes instanceof Uint8Array);
    assert.ok(bytes.length > 1000);
    // Verify ZIP magic PK\x03\x04 at start & EOCD PK\x05\x06 near end
    assert.equal(bytes[0], 0x50);
    assert.equal(bytes[1], 0x4b);
    assert.equal(bytes[2], 0x03);
    assert.equal(bytes[3], 0x04);

    // Parse all local file entries out of the STORE ZIP archive and verify XML contents
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoder = new TextDecoder();
    const files = new Map();
    let offset = 0;
    while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
      const compMethod = view.getUint16(offset + 8, true);
      const compSize = view.getUint32(offset + 18, true);
      const nameLen = view.getUint16(offset + 26, true);
      const extraLen = view.getUint16(offset + 28, true);
      assert.equal(compMethod, 0);
      const name = decoder.decode(bytes.subarray(offset + 30, offset + 30 + nameLen));
      const dataStart = offset + 30 + nameLen + extraLen;
      const content = decoder.decode(bytes.subarray(dataStart, dataStart + compSize));
      files.set(name, content);
      offset = dataStart + compSize;
    }

    assert.deepEqual(
      [...files.keys()].sort(),
      [
        "[Content_Types].xml",
        "_rels/.rels",
        "xl/_rels/workbook.xml.rels",
        "xl/styles.xml",
        "xl/workbook.xml",
        "xl/worksheets/sheet1.xml"
      ]
    );
    const sheetXml = files.get("xl/worksheets/sheet1.xml");
    assert.match(sheetXml, /大报恩寺 &amp; 智能馆长 &lt;V2&gt;/);
    assert.match(sheetXml, /<mergeCells count=/);
    assert.match(sheetXml, /state="frozen"/);
    assert.match(sheetXml, /<v>15<\/v>/);

    // Clipboard payload emits merged rowspan/colspan HTML headers + TSV
    const clip = buildReportClipboardPayload(wb);
    assert.match(clip.html, /rowspan="2"/);
    assert.match(clip.html, /colspan="2"/);
    assert.match(clip.tsv, /第一周\(12\.1-12\.6\)-工作计划/);
  });

  test("compactTableRowsForAi strips empty weeks and separates passthrough rows cleanly", () => {
    const res = compactTableRowsForAi([
      {
        id: "r1",
        name: "大报恩寺智能馆长",
        weeks: [
          { plan: "", done: "" },
          { plan: "踩点", done: "完成" },
          { plan: "", done: "" },
          { plan: "批量采集", done: "推进中" }
        ]
      },
      {
        id: "r_empty",
        name: "空白行",
        weeks: [{ plan: "", done: "" }, { plan: "", done: "" }]
      },
      {
        id: "r_compact",
        name: "已压缩格式",
        weeks: [{ i: 3, p: "周四计划", d: "已完成" }]
      }
    ], { isAssessment: true, weekCount: 5 });

    assert.equal(res.weekCount, 5);
    assert.equal(res.activeRows.length, 2);
    assert.deepEqual(res.activeRows[0].w, [
      { i: 1, p: "踩点", d: "完成" },
      { i: 3, p: "批量采集", d: "推进中" }
    ]);
    assert.deepEqual(res.activeRows[1].w, [{ i: 3, p: "周四计划", d: "已完成" }]);
    assert.equal(res.passthroughRows.length, 1);
    assert.equal(res.passthroughRows[0].id, "r_empty");
    assert.equal(res.passthroughRows[0].weeks.length, 5);

    const std = compactTableRowsForAi([
      { id: "s1", name: "正常任务", status: "推进中", progress: "完成接口开发", next: "联调" },
      { id: "s2", name: "空任务", status: "待启动", progress: "—", next: "—" }
    ], { isAssessment: false });
    assert.equal(std.activeRows.length, 1);
    assert.equal(std.passthroughRows.length, 1);
    assert.equal(std.passthroughRows[0].id, "s2");
  });

  test("knowledge base enforces 3-tier major-department roll-up, strict personal privacy, custom ACL, and safe Bailian signing", () => {
    // 1. Top-level major department roll-up (3-level hierarchy rolls up to root department)
    const depts = [
      { id: 1, name: "数智产品部", parentId: null, sortOrder: 10, memberCount: 2 },
      { id: 2, name: "数智拓展", parentId: 1, sortOrder: 11, memberCount: 5 },
      { id: 3, name: "AI 研发小组", parentId: 2, sortOrder: 12, memberCount: 3 },
      { id: 4, name: "财务部", parentId: null, sortOrder: 20, memberCount: 4 }
    ];
    assert.equal(resolveMajorDepartmentId(1, depts), 1);
    assert.equal(resolveMajorDepartmentId(2, depts), 1);
    assert.equal(resolveMajorDepartmentId(3, depts), 1);
    assert.equal(resolveMajorDepartmentId(4, depts), 4);
    assert.equal(resolveMajorDepartmentId(999, depts), null);

    const majors = buildMajorDepartmentList(depts);
    assert.equal(majors.length, 2);
    assert.equal(majors[0].name, "数智产品部");
    assert.equal(majors[0].memberCount, 10);
    assert.deepEqual(majors[0].subDeptNames, ["数智拓展", "AI 研发小组"]);
    assert.equal(majors[1].name, "财务部");

    // 2. Strict 3-tier + custom ACL matrix
    const superAdmin = { id: 1, username: "admin", role: "admin", isSuperAdmin: true, deptRole: "member" };
    const deptMgr = { id: 10, username: "mgr", role: "user", departmentId: 1, deptRole: "manager" };
    const deptMember = { id: 11, username: "dev", role: "user", departmentId: 3, deptRole: "member" };
    const financeMember = { id: 20, username: "fin", role: "user", departmentId: 4, deptRole: "member" };

    const financeMgr = { id: 21, username: "fin_mgr", role: "user", departmentId: 4, deptRole: "manager" };

    const companyDoc = { id: 101, scopeType: "company", majorDepartmentId: 4, ownerUserId: 20 };
    assert.equal(canActorViewKbDoc(deptMember, companyDoc, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorManageKbDoc(deptMember, companyDoc, { actorMajorDeptId: 1 }), false);
    assert.equal(canActorManageKbDoc(deptMgr, companyDoc, { actorMajorDeptId: 1 }), false); // manager of another dept cannot manage Finance's company doc
    assert.equal(canActorManageKbDoc(financeMgr, companyDoc, { actorMajorDeptId: 4 }), true); // Finance manager CAN co-manage Finance's company doc!
    assert.equal(canActorManageKbDoc(superAdmin, companyDoc, { actorMajorDeptId: null }), true);
    assert.equal(canActorManageKbDoc(financeMember, companyDoc, { actorMajorDeptId: 4 }), true);

    const deptDoc = { id: 102, scopeType: "department", majorDepartmentId: 1, ownerUserId: 11 };
    assert.equal(canActorViewKbDoc(deptMember, deptDoc, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorViewKbDoc(deptMgr, deptDoc, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorViewKbDoc(financeMember, deptDoc, { actorMajorDeptId: 4 }), false);
    assert.equal(canActorViewKbDoc(superAdmin, deptDoc, { actorMajorDeptId: null }), true);
    assert.equal(canActorManageKbDoc(deptMgr, deptDoc, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorManageKbDoc(financeMember, deptDoc, { actorMajorDeptId: 4 }), false);

    // Personal doc is STRICTLY private — even super-admin cannot read or manage it!
    const personalDoc = { id: 103, scopeType: "personal", majorDepartmentId: 1, ownerUserId: 11 };
    assert.equal(canActorViewKbDoc(deptMember, personalDoc, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorViewKbDoc(deptMgr, personalDoc, { actorMajorDeptId: 1 }), false);
    assert.equal(canActorViewKbDoc(superAdmin, personalDoc, { actorMajorDeptId: null }), false);
    assert.equal(canActorManageKbDoc(superAdmin, personalDoc, { actorMajorDeptId: null }), false);

    // Custom ACL doc shared to Finance major dept + specific user #10
    const customDoc = { id: 104, scopeType: "custom", majorDepartmentId: 1, ownerUserId: 11 };
    const aclOpts = { aclDeptIds: new Set([4]), aclUserIds: new Set([10]) };
    assert.equal(canActorViewKbDoc(deptMember, customDoc, { ...aclOpts, actorMajorDeptId: 1 }), true); // owner
    assert.equal(canActorViewKbDoc(deptMgr, customDoc, { ...aclOpts, actorMajorDeptId: 1 }), true); // explicit user
    assert.equal(canActorViewKbDoc(financeMember, customDoc, { ...aclOpts, actorMajorDeptId: 4 }), true); // explicit dept
    assert.equal(canActorViewKbDoc({ id: 99, role: "user" }, customDoc, { ...aclOpts, actorMajorDeptId: 1 }), false);

    // 3. File classification, safe MIME inference (blocks inline HTML/SVG XSS), endpoint SSRF guard & ROA v3 signing
    assert.equal(classifyBailianFileSupport("报销制度.pdf", 2 * 1024 * 1024).nativeSupported, true);
    assert.equal(classifyBailianFileSupport("预算明细.xlsx", 5 * 1024 * 1024).nativeSupported, true);
    assert.equal(classifyBailianFileSupport("超大表格.xlsx", 12 * 1024 * 1024).nativeSupported, false);
    assert.equal(classifyBailianFileSupport("展厅模型.zip", 1024).nativeSupported, false);
    assert.equal(inferSafeMimeType("evil.svg", "image/svg+xml"), "application/octet-stream");
    assert.equal(isPreviewableMime("text/html", ".html"), false);
    assert.equal(isPreviewableMime("application/pdf", ".pdf"), true);

    assert.equal(validateBailianEndpoint("https://bailian.cn-beijing.aliyuncs.com/"), "bailian.cn-beijing.aliyuncs.com");
    assert.throws(() => validateBailianEndpoint("169.254.169.254"), /aliyuncs\.com/);
    assert.throws(() => validateBailianEndpoint("evil.example.com"), /aliyuncs\.com/);

    const signed = signAliyunRoaV3Request({
      method: "GET",
      endpoint: "bailian.cn-beijing.aliyuncs.com",
      pathname: "/llm-demo/index/list_index_documents",
      action: "ListIndexDocuments",
      query: { IndexId: "idx1", PageNumber: 1, PageSize: 5 },
      accessKeyId: "LTAI_TEST_ID",
      accessKeySecret: "TEST_SECRET_VALUE",
      isoDate: "2026-12-21T08:00:00Z",
      nonce: "fixednonce123456"
    });
    assert.match(signed.headers.Authorization, /^ACS3-HMAC-SHA256 Credential=LTAI_TEST_ID,SignedHeaders=.+,Signature=[0-9a-f]{64}$/);
    assert.equal(
      signed.url,
      "https://bailian.cn-beijing.aliyuncs.com/llm-demo/index/list_index_documents?IndexId=idx1&PageNumber=1&PageSize=5"
    );

    // 4. Folder permission matrix (company dept subfolders, dept custom folders, strict personal folder privacy)
    assert.equal(canActorCreateKbFolder(deptMember, { scopeType: "company", majorDepartmentId: 1 }, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorCreateKbFolder(deptMember, { scopeType: "company", majorDepartmentId: 4 }, { actorMajorDeptId: 1 }), false);
    assert.equal(canActorCreateKbFolder(superAdmin, { scopeType: "company", majorDepartmentId: 4 }, { actorMajorDeptId: null }), true);
    assert.equal(canActorCreateKbFolder(deptMember, { scopeType: "department", majorDepartmentId: 1 }, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorCreateKbFolder(deptMember, { scopeType: "department", majorDepartmentId: 4 }, { actorMajorDeptId: 1 }), false);
    assert.equal(canActorCreateKbFolder(deptMember, { scopeType: "personal" }, { actorMajorDeptId: 1 }), true);

    const personalFolder = { id: 1, scopeType: "personal", ownerUserId: 11, createdBy: 11 };
    assert.equal(canActorManageKbFolder(deptMember, personalFolder, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorManageKbFolder(superAdmin, personalFolder, { actorMajorDeptId: null }), false);

    const deptFolder = { id: 2, scopeType: "department", majorDepartmentId: 1, createdBy: 11 };
    assert.equal(canActorManageKbFolder(deptMember, deptFolder, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorManageKbFolder(deptMgr, deptFolder, { actorMajorDeptId: 1 }), true);
    assert.equal(canActorManageKbFolder(financeMember, deptFolder, { actorMajorDeptId: 4 }), false);
    assert.equal(canActorManageKbFolder(superAdmin, deptFolder, { actorMajorDeptId: null }), true);

    // 5. SQL visibility pushdown predicate matches strict RBAC rules
    const memberVis = buildKbVisibilitySql(deptMember, 1, "d");
    assert.match(memberVis.sql, /d\.owner_user_id = \?/);
    assert.match(memberVis.sql, /d\.scope_type = 'company'/);
    assert.match(memberVis.sql, /d\.scope_type = 'department' AND d\.major_department_id = \?/);
    assert.match(memberVis.sql, /target_type = 'department' AND a\.target_id = \?/);
    assert.deepEqual(memberVis.params, [11, 1, 11, 1]);

    const superVis = buildKbVisibilitySql(superAdmin, null, "d");
    assert.equal(superVis.sql.includes("d.scope_type = 'personal'"), false); // never bypasses personal!
    assert.match(superVis.sql, /d\.scope_type = 'department'/);
    assert.deepEqual(superVis.params, [1, 1]);

    // 6. Local authorized-chunk reranker fallback prioritizes title + exact query matches cleanly
    const reranked = rerankAuthorizedCandidatesLocal("差旅报销标准", [
      { docId: "f1", title: "办公室通知", tags: "通知", text: "本周五下午进行全员消防演练。", score: 0.72 },
      { docId: "f2", title: "2026差旅报销制度", tags: "报销,财务", text: "一线城市住宿费差旅报销标准为每人每天600元。", score: 0.65 }
    ], 2);
    assert.equal(reranked.length, 2);
    assert.equal(reranked[0].docId, "f2");

    // 7. Pinned single-document AI Q&A tool schema & system prompt wiring
    const tools = buildAgentToolDefinitions({ canAccessTeam: false });
    const kbTool = tools.find((t) => t.function?.name === "search_knowledge_base");
    assert.ok(kbTool);
    assert.equal(kbTool.function.parameters.properties.documentId?.type, "number");
    const sysPrompt = buildAgentSystemPrompt({
      actor: deptMember,
      todayKey: "2026-12-22",
      weekdayName: "二",
      hhmm: "10:00",
      weekStart: "2026-12-21",
      weekEnd: "2026-12-27",
      currentView: "kb",
      pinnedKbDoc: { id: 88, title: "2026差旅报销制度", scopeLabel: "公司知识库 · 财务部" }
    });
    assert.match(sysPrompt, /documentId=88/);
    assert.match(sysPrompt, /《2026差旅报销制度》/);
  });

  test("streaming multipart KB upload handles large UTF-8 meta, chunk-split boundaries, exact SHA-256, and cleans up on oversize abort", async () => {
    const boundary = "----WorkManagerKbBoundary987654321";
    const bigMeta = JSON.stringify({
      fileName: "差旅制度修订版.docx",
      title: "2026 差旅报销制度",
      description: "中文说明".repeat(800), // ~9.6 KB UTF-8 (> Nginx 8KB header limit!)
      sharedUserIds: Array.from({ length: 60 }, (_, i) => i + 10)
    });
    const fileBytes = Buffer.concat([
      Buffer.from("PK\x03\x04fake-office-binary-content-", "utf8"),
      crypto.randomBytes(12000)
    ]);
    const expectedSha = crypto.createHash("sha256").update(fileBytes).digest("hex");

    const rawBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n`, "utf8"),
      Buffer.from(bigMeta, "utf8"),
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.docx"\r\nContent-Type: application/octet-stream\r\n\r\n`, "utf8"),
      fileBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`, "utf8")
    ]);

    // Slice into tiny odd-sized chunks (37 bytes) to stress boundary splits across chunk boundaries
    const chunks = [];
    for (let i = 0; i < rawBody.length; i += 37) {
      chunks.push(rawBody.subarray(i, i + 37));
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-kb-mp-"));
    try {
      const parsed = await parseMultipartKbUpload(
        Readable.from(chunks),
        `multipart/form-data; boundary=${boundary}`,
        { maxFileBytes: 1024 * 1024, tempDir: tmpDir }
      );
      assert.equal(parsed.fields.meta, bigMeta);
      assert.equal(parsed.file.size, fileBytes.length);
      assert.equal(parsed.file.sha256, expectedSha);
      assert.deepEqual(fs.readFileSync(parsed.file.tempFilePath), fileBytes);
      fs.unlinkSync(parsed.file.tempFilePath);

      // Oversize file must reject with FILE_TOO_LARGE and leave zero temp files behind
      await assert.rejects(
        () => parseMultipartKbUpload(
          Readable.from(chunks),
          `multipart/form-data; boundary=${boundary}`,
          { maxFileBytes: 4096, tempDir: tmpDir }
        ),
        (err) => err?.code === "FILE_TOO_LARGE"
      );
      assert.deepEqual(fs.readdirSync(tmpDir), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("zero-dependency Office preview parses DOCX, XLSX, PPTX, CSV cleanly and rejects legacy binary formats safely", () => {
    // Minimal stored-ZIP builder helper (matches OOXML Central Directory structure)
    const buildZip = (fileMap) => {
      const localParts = [];
      const centralParts = [];
      let offset = 0;
      for (const [name, content] of Object.entries(fileMap)) {
        const nameBuf = Buffer.from(name, "utf8");
        const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
        const localHdr = Buffer.alloc(30);
        localHdr.writeUInt32LE(0x04034b50, 0);
        localHdr.writeUInt16LE(20, 4);
        localHdr.writeUInt16LE(0, 8); // stored
        localHdr.writeUInt32LE(dataBuf.length, 18);
        localHdr.writeUInt32LE(dataBuf.length, 22);
        localHdr.writeUInt16LE(nameBuf.length, 26);
        localParts.push(localHdr, nameBuf, dataBuf);

        const cdHdr = Buffer.alloc(46);
        cdHdr.writeUInt32LE(0x02014b50, 0);
        cdHdr.writeUInt16LE(20, 4);
        cdHdr.writeUInt16LE(20, 6);
        cdHdr.writeUInt16LE(0, 10);
        cdHdr.writeUInt32LE(dataBuf.length, 20);
        cdHdr.writeUInt32LE(dataBuf.length, 24);
        cdHdr.writeUInt16LE(nameBuf.length, 28);
        cdHdr.writeUInt32LE(offset, 42);
        centralParts.push(cdHdr, nameBuf);
        offset += 30 + nameBuf.length + dataBuf.length;
      }
      const cdBuf = Buffer.concat(centralParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
      eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, cdBuf, eocd]);
    };

    // 1. Preview kind classification
    assert.equal(getKbPreviewKind("", ".docx"), "docx");
    assert.equal(getKbPreviewKind("", ".xlsx"), "xlsx");
    assert.equal(getKbPreviewKind("", ".pptx"), "pptx");
    assert.equal(getKbPreviewKind("", ".csv"), "csv");
    assert.equal(isPreviewableMime("application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"), true);
    assert.equal(isPreviewableMime("application/msword", ".doc"), false);

    // 2. DOCX (heading + styled run + table with gridSpan)
    const docxZip = buildZip({
      "word/styles.xml": `<w:styles><w:style w:styleId="2"><w:name w:val="heading 1"/></w:style></w:styles>`,
      "word/document.xml": `
        <w:document><w:body>
          <w:p><w:pPr><w:pStyle w:val="2"/></w:pPr><w:r><w:t>差旅费报销制度</w:t></w:r></w:p>
          <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>一线城市</w:t></w:r><w:r><w:t>：住宿上限 600 元/天</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>报销标准表</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>城市等级</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>限额</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:body></w:document>
      `
    });
    const docx = parseDocxBuffer(docxZip);
    assert.equal(docx.kind, "docx");
    assert.equal(docx.blocks[0].type, "heading");
    assert.equal(docx.blocks[0].level, 1);
    assert.equal(docx.blocks[0].runs[0].text, "差旅费报销制度");
    assert.equal(docx.blocks[1].runs[0].bold, true);
    assert.equal(docx.blocks[2].type, "table");
    assert.equal(docx.blocks[2].rows[0][0].colspan, 2);

    // 3. XLSX (shared strings + date serial + mergeCells)
    const xlsxZip = buildZip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="预算明细" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<sst><si><t>项目名称</t></si><si><t>大报恩寺</t></si></sst>`,
      "xl/styles.xml": `<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`,
      "xl/worksheets/sheet1.xml": `
        <worksheet><sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>日期</t></is></c></row>
          <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" s="1"><v>46012</v></c></row>
        </sheetData><mergeCells><mergeCell ref="A1:A1"/></mergeCells></worksheet>
      `
    });
    const xlsx = parseXlsxBuffer(xlsxZip);
    assert.equal(xlsx.kind, "xlsx");
    assert.equal(xlsx.sheets.length, 1);
    assert.equal(xlsx.sheets[0].name, "预算明细");
    assert.equal(xlsx.sheets[0].rows[0][0], "项目名称");
    assert.equal(xlsx.sheets[0].rows[1][0], "大报恩寺");
    assert.match(xlsx.sheets[0].rows[1][1], /^2025-12-21$/);

    // 4. PPTX (ordered slides + title + bullet + speaker notes)
    const pptxZip = buildZip({
      "ppt/presentation.xml": `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `
        <p:sld><p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>江苏文创汇报</a:t></a:r></a:p></p:txBody></p:sp>
          <p:sp><p:txBody><a:p><a:pPr lvl="1"/><a:r><a:t>数智产品落地成果</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld></p:sld>
      `,
      "ppt/slides/_rels/slide1.xml.rels": `<Relationships><Relationship Id="rId9" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      "ppt/notesSlides/notesSlide1.xml": `<p:notes><p:txBody><a:p><a:r><a:t>强调核心 ROI 数据</a:t></a:r></a:p></p:txBody></p:notes>`
    });
    const pptx = parsePptxBuffer(pptxZip);
    assert.equal(pptx.kind, "pptx");
    assert.equal(pptx.slides.length, 1);
    assert.equal(pptx.slides[0].title, "江苏文创汇报");
    assert.equal(pptx.slides[0].items[0].text, "数智产品落地成果");
    assert.equal(pptx.slides[0].notes, "强调核心 ROI 数据");

    // 5. CSV & legacy OLE2 binary rejection
    const csv = parseCsvBuffer(Buffer.from('部门,预算\n"数智,产品部",120万\n', "utf8"));
    assert.equal(csv.sheets[0].rows[1][0], "数智,产品部");
    assert.throws(
      () => parseDocxBuffer(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array(30).fill(0)])),
      (err) => err?.code === "LEGACY_OFFICE_FORMAT"
    );
  });

  test("platform UI consistency guard: custom PlatformTooltip mounted, zero raw native checkboxes/selects/date inputs, and clean department copy", () => {
    const appSrc = fs.readFileSync(path.resolve("src/app.jsx"), "utf8");
    assert.equal(appSrc.includes("<PlatformTooltip />"), true);

    const walkFiles = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else if (/\.(js|jsx)$/.test(entry.name)) out.push(full);
      }
      return out;
    };

    for (const file of walkFiles(path.resolve("src"))) {
      const code = fs.readFileSync(file, "utf8");
      const codeNoComments = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      const rel = path.relative(process.cwd(), file);
      assert.equal(/<select\b/.test(codeNoComments), false, `${rel} should use CustomSelect instead of native <select>`);
      assert.equal(/type="checkbox"|type="radio"|type="date"|type="time"/.test(codeNoComments), false, `${rel} should use FormControls instead of native OS inputs`);
      assert.equal(code.includes("大部门"), false, `${rel} should not contain awkward 大部门 copy`);
      if (file.endsWith(".jsx")) {
        const lines = codeNoComments.split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          const idx = lines[i].search(/\btitle=/);
          if (idx < 0) continue;
          const before = `${lines.slice(Math.max(0, i - 14), i).join("\n")}\n${lines[i].slice(0, idx)}`;
          const ltMatches = [...before.matchAll(/<([A-Za-z][A-Za-z0-9.]*)\b/g)];
          const tag = ltMatches.length ? ltMatches[ltMatches.length - 1][1] : "";
          const isNativeHtmlTooltip = Boolean(tag && tag[0] === tag[0].toLowerCase() && tag !== "iframe");
          assert.equal(isNativeHtmlTooltip, false, `${rel}:${i + 1} <${tag}> should use data-tooltip instead of native HTML title=`);
        }
      }
    }
    for (const file of walkFiles(path.resolve("server"))) {
      const code = fs.readFileSync(file, "utf8");
      const rel = path.relative(process.cwd(), file);
      assert.equal(code.includes("大部门"), false, `${rel} should not contain awkward 大部门 copy`);
    }

    // Outward-facing KB & AI UI must never expose underlying vendor names
    for (const uiFile of [
      "src/views/KnowledgeView.jsx",
      "src/components/KbPreviewModal.jsx",
      "src/components/AiAgentPanel.jsx"
    ]) {
      const uiSrc = fs.readFileSync(path.resolve(uiFile), "utf8");
      assert.equal(/百炼|阿里云|DashScope|通义/.test(uiSrc), false, `${uiFile} should not expose vendor names`);
    }
  });

  test("dual-model tiered routing, wide-mode prompt, proposal inline overrides, and temporary attachment text extraction work cleanly", async () => {
    // 1. Dual-model tiered routing & symmetrical fallback
    assert.deepEqual(
      resolveModelForTier({ model: "qwen4-max", fastModel: "qwen3.8-flash" }, "primary"),
      { model: "qwen4-max", fallbackModel: "qwen3.8-flash", tier: "primary" }
    );
    assert.deepEqual(
      resolveModelForTier({ model: "qwen4-max", fastModel: "qwen3.8-flash" }, "fast"),
      { model: "qwen3.8-flash", fallbackModel: "qwen4-max", tier: "fast" }
    );
    assert.deepEqual(
      resolveModelForTier({ model: "qwen4-max", fastModel: "" }, "fast"),
      { model: "qwen4-max", fallbackModel: "", tier: "primary" }
    );
    assert.deepEqual(
      resolveModelForTier({ model: "qwen4-max", fastModel: "qwen4-max" }, "fast"),
      { model: "qwen4-max", fallbackModel: "", tier: "primary" }
    );

    // 2. Wide mode & attachment guidance in agent system prompt
    const basePromptOpts = {
      actor: { id: 10, displayName: "刘昊", username: "liuhao", departmentName: "数智拓展部", role: "member" },
      todayKey: "2026-12-22",
      weekdayName: "二",
      hhmm: "11:00",
      weekStart: "2026-12-21",
      weekEnd: "2026-12-27",
      currentView: "today"
    };
    const narrowPrompt = buildAgentSystemPrompt({ ...basePromptOpts, isWideMode: false, hasAttachments: false });
    const widePrompt = buildAgentSystemPrompt({ ...basePromptOpts, isWideMode: true, hasAttachments: true });
    assert.match(narrowPrompt, /禁止使用 Markdown 表格/);
    assert.match(widePrompt, /宽屏阅读模式/);
    assert.match(widePrompt, /可使用简洁的 Markdown 表格/);
    assert.match(widePrompt, /临时参考文件正文/);

    // 3. Proposal inline overrides sanitize Markdown, normalize @mentions, and validate dates/priorities
    const mentionUsers = [{ username: "zhangsan", displayName: "张三" }];
    const dtProposal = {
      id: "p1",
      type: "push_dingtalk",
      payload: { webhookId: 1, title: "日报", text: "原文" }
    };
    const dtEdited = applyProposalOverrides(dtProposal, {
      title: "## 今日进展",
      text: "**完成项**\n- 接口联调"
    });
    assert.equal(dtEdited.payload.title, "今日进展");
    assert.equal(dtEdited.payload.text, "完成项\n· 接口联调");
    assert.equal(dtProposal.payload.title, "日报"); // immutable

    const createProposal = {
      id: "p2",
      type: "create_items",
      payload: {
        mode: "task",
        items: [{ name: "初版任务", priority: "中", deadlineDate: "2026-12-25" }]
      }
    };
    const createEdited = applyProposalOverrides(createProposal, {
      items: {
        0: { name: "请 @zhangsan 复核方案", priority: "高", deadlineDate: "2026-12-30" }
      }
    }, mentionUsers);
    assert.equal(createEdited.payload.items[0].name, "请 @张三 复核方案");
    assert.equal(createEdited.payload.items[0].priority, "高");
    assert.equal(createEdited.payload.items[0].deadlineDate, "2026-12-30");

    // Invalid priority/date should be ignored rather than corrupting state
    const createBad = applyProposalOverrides(createProposal, {
      items: { 0: { priority: "超高", deadlineDate: "not-a-date" } }
    });
    assert.equal(createBad.payload.items[0].priority, "中");
    assert.equal(createBad.payload.items[0].deadlineDate, "2026-12-25");

    // Workspace update overrides (reschedule_plan + add_daily_plan + add_comment)
    const wsProposal = {
      id: "p3",
      type: "update_workspace",
      payload: {
        operations: [
          { op: "reschedule_plan", taskId: "t1", fromDay: "2026-12-22", toDay: "2026-12-23" },
          { op: "add_comment", taskId: "t1", content: "原评论" }
        ]
      }
    };
    const wsEdited = applyProposalOverrides(wsProposal, {
      operations: {
        0: { toDay: "2026-12-26" },
        1: { content: "请 @zhangsan 确认排期" }
      }
    }, mentionUsers);
    assert.equal(wsEdited.payload.operations[0].toDay, "2026-12-26");
    assert.equal(wsEdited.payload.operations[1].content, "请 @张三 确认排期");

    // 4. Temporary attachment plain-text extraction works cleanly on UTF-8 markdown & cleans up
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-att-"));
    try {
      const mdPath = path.join(tmpDir, "meeting.md");
      fs.writeFileSync(mdPath, "# 周例会纪要\n\n1. 本周五完成接口压测\n2. 下周一正式上线\n", "utf8");
      const extracted = await extractKbPlainTextForAi(mdPath, { fileExt: ".md", mimeType: "text/markdown", maxChars: 2000 });
      assert.match(extracted, /周例会纪要/);
      assert.match(extracted, /接口压测/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("agent tool upgrades: RBAC-gated query_analytics, cancel_plan, add_link URL safety, and weekly trend rollup", () => {
    // 1. RBAC tool definitions: regular member cannot see query_analytics; manager can
    const memberTools = buildAgentToolDefinitions({ canAccessTeam: false });
    const managerTools = buildAgentToolDefinitions({ canAccessTeam: true });
    assert.equal(memberTools.some((t) => t.function?.name === "query_analytics"), false);
    const analyticsTool = managerTools.find((t) => t.function?.name === "query_analytics");
    assert.ok(analyticsTool);
    assert.deepEqual(analyticsTool.function.parameters.properties.view.enum, ["overview", "leadership", "both"]);

    const queryWs = memberTools.find((t) => t.function?.name === "query_workspace");
    assert.equal(queryWs.function.parameters.properties.includeCollab?.type, "boolean");

    const updateWs = memberTools.find((t) => t.function?.name === "propose_update_workspace");
    const opEnum = updateWs.function.parameters.properties.operations.items.properties.op.enum;
    assert.equal(opEnum.includes("cancel_plan"), true);
    assert.equal(opEnum.includes("add_link"), true);

    // 2. Link URL sanitizer blocks dangerous schemes
    assert.equal(sanitizeSafeLinkUrl("https://docs.example.com/spec"), "https://docs.example.com/spec");
    assert.equal(sanitizeSafeLinkUrl("example.com/a"), "https://example.com/a");
    assert.equal(sanitizeSafeLinkUrl("javascript:alert(1)"), "");
    assert.equal(sanitizeSafeLinkUrl("data:text/html,<script>1</script>"), "");
    assert.equal(sanitizeSafeLinkUrl("file:///etc/passwd"), "");

    // 3. applyProposalOperationsToState handles cancel_plan & add_link cleanly
    const baseState = {
      categories: ["项目推进"],
      tasks: [
        {
          id: "t1",
          name: "接口联调",
          category: "项目推进",
          status: "进行中",
          priority: "高",
          links: [{ id: "l0", title: "旧标题", url: "https://old.example.com" }],
          dailyActions: {
            "2026-12-23": [
              { title: "上午压测", content: "", done: false, status: "pending" },
              { title: "下午复盘", content: "", done: false, status: "pending" }
            ]
          }
        }
      ],
      archivedTasks: [],
      inbox: []
    };
    const { nextState, appliedCount } = applyProposalOperationsToState(
      baseState,
      {
        type: "update_workspace",
        payload: {
          operations: [
            { op: "cancel_plan", taskId: "t1", day: "2026-12-23", title: "上午压测" },
            { op: "add_link", taskId: "t1", linkTitle: "Swagger 文档", linkUrl: "https://api.example.com/docs" },
            { op: "add_link", taskId: "t1", linkTitle: "更新后的旧链接", linkUrl: "https://old.example.com" },
            { op: "add_link", taskId: "t1", linkTitle: "恶意链接", linkUrl: "javascript:void(0)" }
          ]
        }
      },
      { todayKey: "2026-12-22" }
    );
    assert.equal(appliedCount, 3);
    assert.equal(nextState.tasks[0].dailyActions["2026-12-23"][0].status, "canceled");
    assert.equal(nextState.tasks[0].dailyActions["2026-12-23"][1].status, "pending");
    assert.equal(nextState.tasks[0].links.length, 2);
    assert.equal(nextState.tasks[0].links[0].title, "更新后的旧链接");
    assert.equal(nextState.tasks[0].links[1].url, "https://api.example.com/docs");

    // 4. Proposal override on add_link keeps original URL when edited URL is unsafe
    const linkEdited = applyProposalOverrides(
      {
        id: "p_link",
        type: "update_workspace",
        payload: { operations: [{ op: "add_link", taskId: "t1", linkTitle: "原名", linkUrl: "https://safe.example.com" }] }
      },
      { operations: { 0: { linkTitle: "新名", linkUrl: "javascript:alert(1)" } } }
    );
    assert.equal(linkEdited.payload.operations[0].linkTitle, "新名");
    assert.equal(linkEdited.payload.operations[0].linkUrl, "https://safe.example.com");

    // 5. Weekly trend rollup groups daily slots cleanly into ISO Mon~Sun weeks
    const rolled = rollupDailyTrendToWeeks([
      { day: "2026-12-14", total: 4, done: 3 },
      { day: "2026-12-15", total: 6, done: 5 },
      { day: "2026-12-21", total: 5, done: 2 }
    ]);
    assert.equal(rolled.length, 2);
    assert.deepEqual(rolled[0], { weekStart: "2026-12-14", weekEnd: "2026-12-20", total: 10, done: 8, completionRate: 80 });
    assert.deepEqual(rolled[1], { weekStart: "2026-12-21", weekEnd: "2026-12-27", total: 5, done: 2, completionRate: 40 });
  });

  test("silent agent engine upgrades: compaction selector, cross-turn attachments, entity ID anchors, prefix-cache prompt layout, payload guard, and title cleaner", () => {
    // 1. Context compaction selector respects watermark, message count, and char thresholds
    const msgs16 = Array.from({ length: 16 }, (_, i) => ({ id: i + 1, role: i % 2 === 0 ? "user" : "assistant", content: `消息${i + 1}` }));
    const shortPlan = selectMessagesToCompact(msgs16.slice(0, 10), { summarizedUntilMsgId: 0 });
    assert.equal(shortPlan.shouldCompact, false);
    assert.equal(shortPlan.recentMessages.length, 10);

    const longPlan = selectMessagesToCompact(msgs16, { summarizedUntilMsgId: 0 });
    assert.equal(longPlan.shouldCompact, true);
    assert.equal(longPlan.toCompact.length, 6);
    assert.equal(longPlan.recentMessages.length, 10);
    assert.equal(longPlan.newHighWaterId, 6);

    const afterWatermark = selectMessagesToCompact(msgs16, { summarizedUntilMsgId: 6 });
    assert.equal(afterWatermark.shouldCompact, false);
    assert.equal(afterWatermark.recentMessages.length, 10);
    assert.equal(afterWatermark.recentMessages[0].id, 7);

    // Char-based compaction trigger (11 messages with large content > 12000 chars)
    const heavyMsgs = Array.from({ length: 11 }, (_, i) => ({ id: 100 + i, role: "user", content: "字".repeat(1300) }));
    const heavyPlan = selectMessagesToCompact(heavyMsgs, { summarizedUntilMsgId: 0 });
    assert.equal(heavyPlan.shouldCompact, true);
    assert.equal(heavyPlan.toCompact.length, 1);
    assert.equal(heavyPlan.recentMessages.length, 10);

    // 2. Cross-turn session attachments merge, deduplicate by filename, cap at 3 files & budget
    const merged = mergeSessionAttachments(
      [{ fileName: "报价单.xlsx", text: "旧版本" }, { fileName: "方案A.docx", text: "方案A正文" }],
      [{ fileName: "报价单.xlsx", text: "新版本数据" }, { fileName: "纪要.md", text: "纪要正文" }, { fileName: "补充.txt", text: "补充正文" }],
      { maxFiles: 3, maxTotalChars: 200 }
    );
    assert.equal(merged.length, 3);
    assert.deepEqual(merged.map((a) => a.fileName), ["报价单.xlsx", "纪要.md", "补充.txt"]);
    assert.equal(merged[0].text, "新版本数据");

    // 3. Cross-turn entity ID anchors extraction & formatting
    let refs = extractEntityRefsFromToolOutput("query_workspace", {
      tasks: [{ id: "t_1", name: "接口联调" }],
      collabTasks: [{ taskId: "t_2", workspaceUserId: 12, name: "预算审批" }],
      inbox: [{ id: "ib_1", text: "联系物业" }]
    });
    refs = extractEntityRefsFromToolOutput("get_my_notifications", {
      notifications: [{ notificationId: 88, sourceTitle: "请确认排期", taskId: "t_2", workspaceUserId: 12 }]
    }, refs);
    refs = extractEntityRefsFromToolOutput("search_knowledge_base", {
      sources: [{ documentId: 15, title: "差旅报销制度" }]
    }, refs);
    const note = formatEntityRefsNote(refs);
    assert.match(note, /任务「接口联调」=t_1/);
    assert.match(note, /协作任务「预算审批」=t_2\(ws=12\)/);
    assert.match(note, /提醒#88=请确认排期/);
    assert.match(note, /文档《差旅报销制度》=15/);

    // 4. Prefix-cache-friendly system prompt keeps long static prefix identical across hhmm ticks
    const baseOpts = {
      actor: { id: 10, displayName: "刘昊", username: "liuhao", departmentName: "数智拓展部", role: "member" },
      todayKey: "2026-12-22",
      weekdayName: "二",
      weekStart: "2026-12-21",
      weekEnd: "2026-12-27",
      currentView: "today",
      sessionAttachments: [{ fileName: "合同.docx", text: "违约金按合同总额 5% 计算" }],
      conversationSummary: "【对话目标】核查合同风险"
    };
    const p1 = buildAgentSystemPrompt({ ...baseOpts, hhmm: "16:17" });
    const p2 = buildAgentSystemPrompt({ ...baseOpts, hhmm: "16:18" });
    let commonPrefixLen = 0;
    while (commonPrefixLen < p1.length && p1[commonPrefixLen] === p2[commonPrefixLen]) commonPrefixLen += 1;
    assert.ok(commonPrefixLen > 1200, `expected >1200-char stable prefix for prompt caching, got ${commonPrefixLen}`);
    assert.match(p1, /本会话先前上传的临时参考文件/);
    assert.match(p1, /早期对话压缩记忆/);

    // 5. Tool payload guard keeps valid JSON under size ceiling
    const bigPayload = { tasks: Array.from({ length: 120 }, (_, i) => ({ id: `t${i}`, desc: "长内容".repeat(200) })) };
    const compactedJson = compactToolPayloadForLlm(bigPayload, 4000);
    assert.ok(compactedJson.length <= 4000);
    assert.doesNotThrow(() => JSON.parse(compactedJson));

    // 6. Auto title cleaner strips think tags, prefixes, quotes, and punctuation
    assert.equal(normalizeAutoTitle("<think>思考一下</think>\n标题：《大报恩寺12月排期复盘》。"), "大报恩寺12月排期复盘");
    assert.equal(normalizeAutoTitle("啊"), "");
  });

  test("chineseCalendar resolves Party/national memorials, solemn mode, lunar festivals, 24 solar terms, and excludes Western holidays", () => {
    const mkDate = (iso) => new Date(`${iso}T10:30:00+08:00`);

    // 1. Solemn memorial days trigger solemn charcoal theme & beat overlapping solar terms
    const dec13 = buildDailyCardInfo(mkDate("2026-12-13"));
    assert.equal(dec13.specialLabel, "国家公祭日");
    assert.equal(dec13.isSolemn, true);
    assert.match(dec13.lines.join(""), /铭记历史/);

    const jul07 = buildDailyCardInfo(mkDate("2026-07-07")); // overlaps 小暑 in 2026
    assert.equal(jul07.specialLabel, "全民族抗战爆发纪念日");
    assert.equal(jul07.isSolemn, true);
    assert.match(jul07.cardMetaSub, /小暑/);

    assert.equal(buildDailyCardInfo(mkDate("2026-09-18")).isSolemn, true);
    assert.equal(buildDailyCardInfo(mkDate("2026-09-30")).isSolemn, true);

    // 2. Party & national commemorative/festive dates + month grid + upcoming countdown + year progress
    const dec24 = buildDailyCardInfo(mkDate("2026-12-24"), { isoWeek: { year: 2026, week: 52 } });
    assert.equal(dec24.specialLabel, "长津湖战役胜利纪念日");
    assert.equal(dec24.isSolemn, false);
    assert.equal(dec24.lunarLabel, "农历冬月十六");
    assert.equal(dec24.topMeta, "丙午年 · 第 52 周");
    assert.equal(dec24.yearProgressPct, 98);
    assert.equal(dec24.calendar.days.length, 31);
    assert.equal(dec24.calendar.days.find((d) => d.day === 24)?.isToday, true);
    assert.deepEqual(
      dec24.calendar.days.filter((d) => d.mark).map((d) => d.day),
      [7, 13, 22, 24, 26, 31]
    );
    assert.deepEqual(
      dec24.upcoming.map((u) => `${u.daysLabel}:${u.label}`),
      ["2 天后:毛泽东同志诞辰", "7 天后:岁末收官", "8 天后:元旦"]
    );

    assert.equal(buildDailyCardInfo(mkDate("2026-12-26")).specialLabel, "毛泽东同志诞辰纪念日");
    assert.equal(buildDailyCardInfo(mkDate("2026-07-01")).specialLabel, "建党节");
    assert.equal(buildDailyCardInfo(mkDate("2026-07-01")).tone, "festive");
    assert.equal(buildDailyCardInfo(mkDate("2026-10-01")).specialLabel, "国庆节");
    assert.equal(buildDailyCardInfo(mkDate("2026-04-23")).specialLabel, "南京解放纪念日");

    // 3. Lunar traditional festivals including 29-day vs 30-day 腊月 除夕 detection
    assert.equal(buildDailyCardInfo(mkDate("2026-02-16")).specialLabel, "除夕");
    assert.equal(buildDailyCardInfo(mkDate("2026-02-17")).specialLabel, "春节");
    assert.equal(buildDailyCardInfo(mkDate("2027-02-05")).specialLabel, ""); // 2027 腊月廿九 is NOT 除夕
    assert.equal(buildDailyCardInfo(mkDate("2027-02-06")).specialLabel, "除夕");
    assert.equal(buildDailyCardInfo(mkDate("2026-06-19")).specialLabel, "端午节");
    assert.equal(buildDailyCardInfo(mkDate("2026-09-25")).specialLabel, "中秋节");

    // 4. Exact 24 Solar Terms across years
    assert.equal(getSolarTermName(2025, 4, 4), "清明");
    assert.equal(getSolarTermName(2026, 4, 5), "清明");
    assert.equal(buildDailyCardInfo(mkDate("2026-12-22")).specialLabel, "节气 · 冬至");

    // 5. Strictly zero Western holidays (Christmas, Valentine's, Halloween, April Fools fall back to weekday lines)
    for (const western of ["2026-12-25", "2026-02-14", "2026-10-31", "2026-04-01"]) {
      const info = buildDailyCardInfo(mkDate(western));
      assert.equal(info.specialLabel, "", `Western holiday ${western} must not trigger special label`);
    }
    assert.equal(buildDailyCardInfo(mkDate("2026-12-25")).lines[0], "今天周五，");
  });

  test("mergeSingleTaskFromSnapshot surgically restores a deleted task without overwriting newer edits", () => {
    const liveState = {
      categories: ["日常任务"],
      tasks: [
        { id: "new_same_name", name: "南京市公共文化云", category: "日常任务", dailyActions: { "2026-12-24": [{ title: "新补的1条" }] } },
        { id: "other_task", name: "其他后续编辑任务", category: "日常任务", dailyActions: {} }
      ],
      archivedTasks: []
    };
    const snapshotState = {
      categories: ["日常任务", "专项"],
      tasks: [
        {
          id: "deleted_orig",
          name: "南京市公共文化云",
          category: "专项",
          dailyActions: {
            "2026-12-22": [{ title: "原排期1", done: true }],
            "2026-12-23": [{ title: "原排期2", done: false }]
          }
        },
        { id: "other_task", name: "旧版内容", category: "日常任务", dailyActions: {} }
      ],
      archivedTasks: [
        { id: "deleted_arch", name: "已归档旧任务", category: "日常任务", dailyActions: {} }
      ]
    };

    const merged = mergeSingleTaskFromSnapshot(liveState, snapshotState, "deleted_orig", { preferredBucket: "tasks" });
    assert.equal(merged.bucket, "tasks");
    assert.equal(merged.nextState.tasks.length, 3);
    assert.equal(merged.nextState.tasks[0].id, "deleted_orig");
    assert.equal(Object.keys(merged.nextState.tasks[0].dailyActions).length, 2);
    // Newer tasks & edits remain completely untouched
    assert.equal(merged.nextState.tasks.find((t) => t.id === "new_same_name")?.name, "南京市公共文化云");
    assert.equal(merged.nextState.tasks.find((t) => t.id === "other_task")?.name, "其他后续编辑任务");
    assert.equal(merged.nextState.categories.includes("专项"), true);

    // Restoring an archived task places it back into archivedTasks
    const mergedArch = mergeSingleTaskFromSnapshot(liveState, snapshotState, "deleted_arch", { preferredBucket: "archivedTasks" });
    assert.equal(mergedArch.bucket, "archivedTasks");
    assert.equal(mergedArch.nextState.archivedTasks.length, 1);

    // Guard against duplicate recovery or missing IDs
    assert.throws(() => mergeSingleTaskFromSnapshot(liveState, snapshotState, "other_task"), /已在工作台中/);
    assert.throws(() => mergeSingleTaskFromSnapshot(liveState, snapshotState, "nonexistent_id"), /未找到指定任务/);
  });

  test("extractPolishedReportPayload recovers unescaped quotes, raw newlines, and plain-text fallbacks while rejecting truncated JSON", () => {
    // 1. Unescaped ASCII quotes inside polishedText (e.g. "大报恩寺"智能馆长) + raw newlines
    const brokenQuotes = `{
  "polishedText": "数智拓展工作周报
1. "大报恩寺"智能馆长：完成20点位采集
2. AI视听平台：完成合同归档",
  "highlights": ["完成20点位采集"],
  "risks": [],
  "nextSuggestions": ["推进下周验收"]
}`;
    const recovered = extractPolishedReportPayload(brokenQuotes);
    assert.ok(recovered);
    assert.match(recovered.polishedText, /"大报恩寺"智能馆长/);
    assert.deepEqual(recovered.highlights, ["完成20点位采集"]);
    assert.deepEqual(recovered.nextSuggestions, ["推进下周验收"]);

    // 2. Truncated JSON mid-string must return null (so retry triggers instead of returning half-cut text)
    const truncated = `{"polishedText": "数智拓展工作周报\\n1. 正在输出到一半就被截断`;
    assert.equal(extractPolishedReportPayload(truncated, { allowPlainText: true }), null);

    // 3. Clean plain-text report without JSON wrapper is accepted when allowPlainText=true
    const plainReport = "数智拓展工作周报（第52周）\n【本周已完成】\n1. AI视听平台完成合同归档与验收。";
    assert.equal(extractPolishedReportPayload(plainReport, { allowPlainText: false }), null);
    const plainRecovered = extractPolishedReportPayload(plainReport, { allowPlainText: true });
    assert.ok(plainRecovered);
    assert.match(plainRecovered.polishedText, /AI视听平台完成合同归档与验收/);
  });

  test("splitStreamedPolishedReport separates body and insights cleanly and strips markdown/think tags", () => {
    const streamed = `<think>先整理一下要点</think>
数智拓展工作周报（第52周）

【本周已完成】
1. **AI视听平台**：完成多份合同归档与验收。
2. "大报恩寺"智能馆长：完成20个点位采集。
<<<复盘要点>>>
【核心亮点】
- 完成 AI视听平台 重点合同归档与开票
- 推进大报恩寺智能馆长首批采集
【需关注风险】
- 无
【下阶段建议】
1. 跟进 71w 验收单回寄进度`;

    const parsed = splitStreamedPolishedReport(streamed);
    assert.equal(parsed.polishedText.includes("<think>"), false);
    assert.equal(parsed.polishedText.includes("**"), false);
    assert.equal(parsed.polishedText.includes("<<<复盘要点>>>"), false);
    assert.match(parsed.polishedText, /AI视听平台：完成多份合同归档与验收/);
    assert.match(parsed.polishedText, /"大报恩寺"智能馆长/);
    assert.deepEqual(parsed.highlights, [
      "完成 AI视听平台 重点合同归档与开票",
      "推进大报恩寺智能馆长首批采集"
    ]);
    assert.deepEqual(parsed.risks, []);
    assert.deepEqual(parsed.nextSuggestions, ["跟进 71w 验收单回寄进度"]);

    // Gracefully handles output where model omitted the insights marker
    const bodyOnly = splitStreamedPolishedReport("个人工作日报\n【今日完成】\n1. 完成评审");
    assert.match(bodyOnly.polishedText, /完成评审/);
    assert.deepEqual(bodyOnly.highlights, []);
  });
});
