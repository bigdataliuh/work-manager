import crypto from "node:crypto";

import {
  loadAiRuntimeConfig,
  normalizeAiText,
  normalizeMentionTextToChinese,
  recordAiUsage,
  resolveModelForTier,
  validateSafeAiBaseUrl
} from "./ai-service.js";
import {
  canAccessTeamOverview,
  canAccessUserWorkspace,
  isRootAdmin,
  isSuperAdmin,
  listUsers,
  listVisibleUsers,
  presentUserForActor,
  resolveAllowedDepartmentIds
} from "./auth-repository.js";
import {
  addTaskComment,
  getCollabTaskDetail,
  getProjectBoard,
  listMyCollabTasks,
  verifyCollabTaskAccess
} from "./collab-repository.js";
import { listTaskActivities } from "./activity-repository.js";
import { getLeadershipDashboard } from "./leadership-repository.js";
import {
  beijingDateKeyFromValue,
  beijingTodayKey,
  diffIsoDays,
  getBeijingClock,
  getMonthBoundsFromDay,
  getWeekBoundsFromDay,
  isValidIsoDay,
  shiftIsoDay
} from "./date-utils.js";
import { getDbPool } from "./db.js";
import {
  dispatchBlockerDingTalk,
  dispatchMentionDingTalk,
  listManageableWebhooks,
  pushReportToWebhook
} from "./dingtalk-service.js";
import {
  completeNotificationSourceById,
  listNotifications
} from "./notification-repository.js";
import {
  canViewProject,
  getDepartmentSubtreeIds,
  getProjectById,
  listDepartments,
  listVisibleProjects
} from "./org-repository.js";
import {
  buildTeamReport,
  getStateRecord,
  getTeamOverview,
  saveStateRecord
} from "./state-repository.js";
import { searchKnowledgeBaseForActor } from "./kb-repository.js";
import {
  getAnalyticsOverview,
  materializeRecurringPlansForTaskServer,
  normalizePlanItemServer,
  normalizeRecurrenceServer,
  normalizeTaskServer
} from "./task-repository.js";

const MAX_TOOL_ROUNDS = 5;
const AGENT_FIRST_BYTE_TIMEOUT_MS = 35000;
const AGENT_ROUND_TIMEOUT_MS = 85000;
const MAX_HISTORY_MESSAGES = 14;
const MAX_CONCURRENT_AGENT_STREAMS = 2;
const activeAgentStreamsByUser = new Map();
const VALID_PRIORITIES = new Set(["高", "中", "低"]);
const VALID_STATUSES = new Set(["待启动", "进行中", "已搁置", "已完成"]);

const TOOL_LABELS = {
  query_workspace: "查询日程与任务",
  get_task_detail: "查看任务详情与轨迹",
  query_org_and_projects: "查看项目与团队组织",
  query_analytics: "查询经营趋势与复盘统计",
  get_my_notifications: "查询同事 @ 协作提醒",
  draft_work_report: "汇总工作汇报数据",
  search_knowledge_base: "检索知识库文档",
  propose_create_items: "生成创建确认卡片",
  propose_update_workspace: "生成变更确认卡片",
  propose_push_dingtalk: "生成钉钉推送确认卡片"
};

const READ_ONLY_AGENT_TOOLS = new Set([
  "query_workspace",
  "get_task_detail",
  "query_org_and_projects",
  "query_analytics",
  "get_my_notifications",
  "draft_work_report",
  "search_knowledge_base"
]);

export function sanitizeSafeLinkUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    if (!/^https?:\/\//i.test(trimmed)) return "";
  } else if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(\/|$)/.test(trimmed)) {
    return sanitizeSafeLinkUrl(`https://${trimmed}`);
  } else {
    return "";
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return trimmed.slice(0, 1000);
  } catch {
    return "";
  }
}

export function rollupDailyTrendToWeeks(dailyTrend = []) {
  const byWeek = new Map();
  for (const slot of Array.isArray(dailyTrend) ? dailyTrend : []) {
    if (!slot?.day || !isValidIsoDay(slot.day)) continue;
    const { weekStart, weekEnd } = getWeekBoundsFromDay(slot.day);
    let bucket = byWeek.get(weekStart);
    if (!bucket) {
      bucket = { weekStart, weekEnd, total: 0, done: 0 };
      byWeek.set(weekStart, bucket);
    }
    bucket.total += Number(slot.total || 0);
    bucket.done += Number(slot.done || 0);
  }
  return [...byWeek.values()]
    .sort((a, b) => a.weekStart.localeCompare(b.weekStart))
    .map((w) => ({
      ...w,
      completionRate: w.total > 0 ? Math.round((w.done / w.total) * 100) : null
    }));
}

function genAgentId(prefix = "ag") {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function genId() {
  return Date.now().toString(36) + crypto.randomBytes(4).toString("hex").slice(0, 6);
}

function normalizePlanItems(rawItems) {
  const arr = Array.isArray(rawItems) ? rawItems : (rawItems ? [rawItems] : []);
  return arr.map(normalizePlanItemServer).filter(Boolean);
}

function getCellItems(task, day, { includeCanceled = false } = {}) {
  if (!task || !day || !task.dailyActions) return null;
  const raw = task.dailyActions[day];
  if (!raw) return null;
  const items = normalizePlanItems(raw);
  const filtered = includeCanceled ? items : items.filter((item) => item.status !== "canceled");
  return filtered.length ? filtered : null;
}

function normalizeTask(raw, categories = []) {
  const fallbackCat = Array.isArray(categories) && categories.length ? categories[0] : "项目推进";
  return normalizeTaskServer({ category: fallbackCat, ...raw });
}

function collectUnfinishedPastPlans(tasks, todayKey, lookbackDays = 14) {
  if (!Array.isArray(tasks) || !isValidIsoDay(todayKey)) return [];
  const startDay = shiftIsoDay(todayKey, -lookbackDays);
  const entries = [];
  for (const task of tasks) {
    if (!task || task.status === "已完成") continue;
    for (const day of Object.keys(task.dailyActions || {}).sort()) {
      if (day < startDay || day >= todayKey) continue;
      const items = getCellItems(task, day);
      if (!items?.length) continue;
      for (const item of items) {
        if (item.status === "pending" || item.status === "waiting") {
          entries.push({ task, day, item });
        }
      }
    }
  }
  return entries;
}

function buildWorkReport(state, {
  mode = "daily",
  dayKey = "",
  weekStart = "",
  weekEnd = "",
  monthStart = "",
  monthEnd = "",
  includeUpcoming = true,
  includeRisks = true,
  authorName = ""
} = {}) {
  const safeDay = isValidIsoDay(dayKey) ? dayKey : beijingTodayKey();
  const defWeek = getWeekBoundsFromDay(safeDay);
  const safeWeekStart = isValidIsoDay(weekStart) ? weekStart : defWeek.weekStart;
  const safeWeekEnd = isValidIsoDay(weekEnd) ? weekEnd : defWeek.weekEnd;
  const defMonth = getMonthBoundsFromDay(safeDay);
  const safeMonthStart = isValidIsoDay(monthStart) ? monthStart : defMonth.monthStart;
  const safeMonthEnd = isValidIsoDay(monthEnd) ? monthEnd : defMonth.monthEnd;

  const isMonthly = mode === "monthly";
  const isWeekly = mode === "weekly";
  const rangeStart = isMonthly ? safeMonthStart : (isWeekly ? safeWeekStart : safeDay);
  const rangeEnd = isMonthly ? safeMonthEnd : (isWeekly ? safeWeekEnd : safeDay);
  const nextStart = isWeekly ? shiftIsoDay(safeWeekEnd, 1) : shiftIsoDay(safeDay, 1);
  const nextEnd = isWeekly ? shiftIsoDay(safeWeekEnd, 7) : shiftIsoDay(safeDay, 1);

  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  const archivedTasks = Array.isArray(state?.archivedTasks) ? state.archivedTasks : [];
  const inbox = Array.isArray(state?.inbox) ? state.inbox : [];

  const doneItems = [];
  const inProgressItems = [];
  const nextPlanItems = [];
  const risks = [];

  for (const task of tasks) {
    if (!task) continue;
    for (const day of Object.keys(task.dailyActions || {}).sort()) {
      const items = getCellItems(task, day);
      if (!items?.length) continue;
      for (const item of items) {
        const text = item.title && item.content ? `${item.title}（${item.content}）` : (item.title || item.content);
        if (!text) continue;
        if (day >= rangeStart && day <= rangeEnd) {
          if (item.done || item.status === "done") {
            doneItems.push({ task: task.name, day, text });
          } else {
            inProgressItems.push({ task: task.name, day, text });
          }
        } else if (includeUpcoming && day >= nextStart && day <= nextEnd && !item.done && item.status !== "done") {
          nextPlanItems.push({ task: task.name, day, text });
        }
      }
    }
    if (includeRisks && task.status !== "已完成") {
      if (task.blocked) {
        risks.push(`${task.name}（阻塞中${task.blockerReason ? `：${task.blockerReason}` : ""}）`);
      }
      if (task.deadlineMode === "date" && isValidIsoDay(task.deadlineDate)) {
        const delta = diffIsoDays(safeDay, task.deadlineDate);
        if (delta < 0) risks.push(`${task.name}（已逾期 ${Math.abs(delta)} 天，截止 ${task.deadlineDate}）`);
        else if (delta <= 3) risks.push(`${task.name}（${delta === 0 ? "今日截止" : `${delta} 天后截止`}，截止 ${task.deadlineDate}）`);
      }
    }
  }

  for (const task of archivedTasks) {
    const archDay = task?.archivedAt ? beijingDateKeyFromValue(task.archivedAt) : "";
    if (archDay && archDay >= rangeStart && archDay <= rangeEnd) {
      doneItems.push({ task: task.name, day: archDay, text: "已完结归档" });
    }
  }

  for (const item of inbox) {
    const text = String(item?.text || "").trim();
    if (!text) continue;
    const itemDay = isValidIsoDay(item.day) ? item.day : "";
    const doneDay = isValidIsoDay(item.doneDay) ? item.doneDay : itemDay;
    if (item.done) {
      if (doneDay && doneDay >= rangeStart && doneDay <= rangeEnd) {
        doneItems.push({ task: "今日小事", day: doneDay, text });
      }
    } else if (itemDay && itemDay >= rangeStart && itemDay <= rangeEnd) {
      inProgressItems.push({ task: "今日小事", day: itemDay, text });
    } else if (includeUpcoming && itemDay && itemDay >= nextStart && itemDay <= nextEnd) {
      nextPlanItems.push({ task: "今日小事", day: itemDay, text });
    }
  }

  const label = isMonthly ? `月报（${rangeStart} ~ ${rangeEnd}）` : (isWeekly ? `周报（${rangeStart} ~ ${rangeEnd}）` : `日报（${safeDay}）`);
  const lines = [`${authorName ? `${authorName} · ` : ""}${label}`];
  lines.push(`\n【已完成（${doneItems.length}）】`);
  lines.push(...(doneItems.length ? doneItems.map((i, idx) => `${idx + 1}. ${i.task}：${i.text}`) : ["暂无已完成记录"]));
  lines.push(`\n【推进中 / 待完成（${inProgressItems.length}）】`);
  lines.push(...(inProgressItems.length ? inProgressItems.map((i, idx) => `${idx + 1}. ${i.task}：${i.text}`) : ["暂无推进中事项"]));
  if (includeUpcoming) {
    lines.push(`\n【后续计划（${nextPlanItems.length}）】`);
    lines.push(...(nextPlanItems.length ? nextPlanItems.map((i, idx) => `${idx + 1}. ${i.day} ${i.task}：${i.text}`) : ["暂无后续排期"]));
  }
  if (includeRisks) {
    lines.push(`\n【风险与临期提醒（${risks.length}）】`);
    lines.push(...(risks.length ? risks.map((r, idx) => `${idx + 1}. ${r}`) : ["暂无逾期或阻塞风险"]));
  }

  return {
    text: lines.join("\n"),
    stats: {
      doneCount: doneItems.length,
      inProgressCount: inProgressItems.length,
      upcomingCount: nextPlanItems.length,
      riskCount: risks.length
    }
  };
}

function safeParseJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function resolveDayOrDefault(raw, fallback) {
  const clean = typeof raw === "string" ? raw.trim() : "";
  return isValidIsoDay(clean) ? clean : fallback;
}

function pushOrReuseProposal(proposals, proposal, onProposal) {
  const fp = JSON.stringify({ type: proposal.type, payload: proposal.payload });
  const existing = proposals.find((p) => JSON.stringify({ type: p.type, payload: p.payload }) === fp);
  if (existing) {
    return { proposal: existing, reused: true };
  }
  proposals.push(proposal);
  onProposal?.(proposal);
  return { proposal, reused: false };
}

async function resolveVisibleMemberByName(actor, rawName) {
  const clean = String(rawName || "").trim();
  if (!clean) return { user: null, error: "缺少成员姓名" };
  const visible = (await listVisibleUsers(actor))
    .filter((u) => u.isActive && !isRootAdmin(u))
    .map((u) => presentUserForActor(actor, u));
  const q = clean.toLowerCase();
  let matches = visible.filter((u) =>
    String(u.displayName || "").trim().toLowerCase() === q ||
    String(u.username || "").trim().toLowerCase() === q
  );
  if (!matches.length) {
    matches = visible.filter((u) =>
      String(u.displayName || "").toLowerCase().includes(q) ||
      String(u.username || "").toLowerCase().includes(q)
    );
  }
  if (!matches.length) {
    return { user: null, error: `在你的可见团队范围内未找到名为「${clean}」的成员` };
  }
  if (matches.length > 1) {
    return {
      user: null,
      ambiguous: matches.slice(0, 8).map((u) => ({
        name: u.displayName || u.username,
        department: u.departmentName || "",
        jobTitle: u.jobTitle || ""
      })),
      error: `命中多位相近成员（${matches.map((u) => u.displayName || u.username).join("、")}），请指明具体姓名`
    };
  }
  return { user: matches[0], error: null };
}

function compactTaskSummary(task, { todayKey, projectMap, owner = null, archived = false }) {
  const due = task.deadlineMode === "date" ? task.deadlineDate : (task.deadlineMode === "text" ? task.deadlineText : "");
  const delta = task.deadlineMode === "date" && isValidIsoDay(task.deadlineDate) ? diffIsoDays(todayKey, task.deadlineDate) : null;
  const todayItems = getCellItems(task, todayKey) || [];
  const checklist = Array.isArray(task.checklist) ? task.checklist : [];
  const checklistDone = checklist.filter((c) => c.done).length;
  return {
    id: task.id,
    ...(owner ? { workspaceUserId: owner.id, ownerName: owner.displayName || owner.username } : {}),
    name: task.name,
    status: task.status,
    priority: task.priority,
    category: task.category,
    projectId: task.projectId || null,
    projectName: task.projectId ? (projectMap.get(Number(task.projectId)) || "") : "",
    deadline: due,
    daysToDeadline: delta,
    blocked: Boolean(task.blocked),
    blockerReason: task.blockerReason || "",
    participants: task.participants || "",
    todayPlanCount: todayItems.length,
    ...(checklist.length ? { checklistProgress: `${checklistDone}/${checklist.length}` } : {}),
    ...(archived ? { archived: true, archivedAt: task.archivedAt || "" } : {})
  };
}

function filterTasksByArgs(pool, safeArgs, todayKey) {
  const q = String(safeArgs.query || "").trim().toLowerCase();
  return pool.filter((task) => {
    if (!task) return false;
    if (safeArgs.status && task.status !== safeArgs.status) return false;
    if (safeArgs.priority && task.priority !== safeArgs.priority) return false;
    if (safeArgs.category && task.category !== safeArgs.category) return false;
    if (safeArgs.projectId && Number(task.projectId) !== Number(safeArgs.projectId)) return false;
    if (safeArgs.onlyBlocked && !task.blocked) return false;
    if (safeArgs.onlyOverdue) {
      const overdue = task.status !== "已完成" && task.deadlineMode === "date" && Boolean(task.deadlineDate) && task.deadlineDate < todayKey;
      if (!overdue) return false;
    }
    if (q) {
      const hay = [
        task.name,
        task.description,
        task.category,
        task.responsible,
        task.participants,
        task.blockerReason
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// ---- 8 Orthogonal Composable Agent Tools ----

export function buildAgentToolDefinitions({ canAccessTeam = false } = {}) {
  return [
    // 1. Unified Schedule + Task + Collab + Inbox + Deferred query across self / named subordinate(s) / whole visible team
    {
      type: "function",
      function: {
        name: "query_workspace",
        description: canAccessTeam
          ? "统一查询本人、指定一位或多位团队成员（或全团队）在任意日期区间（最长31天）内的排期计划、任务清单、同事拉其参与的协作任务、今日小事与近14天未完成顺延项。一次调用可完成日程查询、协作任务盘点、多成员对比、或跨团队检索任务。"
          : "统一查询本人在任意日期区间（最长31天）内的排期计划、同事拉我参与的协作任务、今日小事、近14天未完成顺延项，以及按关键词/状态/优先级/项目/逾期/阻塞/归档筛选本人正式任务。不传筛选参数可一次获取今日排期、全部活跃任务与协作任务。",
        parameters: {
          type: "object",
          properties: {
            ...(canAccessTeam
              ? {
                  members: {
                    type: "array",
                    items: { type: "string" },
                    description: "可选，查询对象姓名列表：省略=仅查本人；传[\"邹可萱\"]查下属；传[\"邹可萱\",\"张三\"]一次对比多人；传[\"*\"]跨全部可见团队成员检索"
                  }
                }
              : {}),
            startDay: { type: "string", description: "排期起始日期 YYYY-MM-DD（查今天/本周/下周/整月时传入准确日期，默认今天）" },
            endDay: { type: "string", description: "排期结束日期 YYYY-MM-DD（最多跨 31 天，默认与 startDay 相同）" },
            query: { type: "string", description: "按任务名称、说明、负责人、协作者或卡点关键词筛选" },
            status: { type: "string", enum: ["待启动", "进行中", "已搁置", "已完成"] },
            priority: { type: "string", enum: ["高", "中", "低"] },
            category: { type: "string", description: "任务分类名称" },
            projectId: { type: "number", description: "所属项目数字 ID" },
            onlyOverdue: { type: "boolean", description: "仅筛选已逾期任务" },
            onlyBlocked: { type: "boolean", description: "仅筛选阻塞中任务" },
            includeArchived: { type: "boolean", description: "是否包含已完结归档任务，默认 false" },
            includeSchedule: { type: "boolean", description: "是否返回日期区间内的每日排期，默认 true" },
            includeTasks: { type: "boolean", description: "是否返回任务列表，默认 true" },
            includeCollab: { type: "boolean", description: "是否包含他人工作台里 @ 配合的协作任务，默认 true" },
            includeInbox: { type: "boolean", description: "是否返回今日小事，默认 true" },
            includePastUnfinished: { type: "boolean", description: "是否返回近 14 天未完成顺延项，默认 true" }
          }
        }
      }
    },

    // 2. Deep Single-Task Detail (description, checklist items, links, full schedule, colleague comments, activity timeline)
    {
      type: "function",
      function: {
        name: "get_task_detail",
        description: "查看单条任务的完整详情：包括详细说明、子任务检查清单（checklist 每条勾选状态）、参考链接、全部日期的排期记录、同事评论讨论串（comments）以及近期操作演变轨迹（activities，可判断改期顺延次数与状态变化历史）。支持本人、可见项目内、参与协作或管辖下属的任务。",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string", description: "真实任务 ID（先从 query_workspace / query_org_and_projects / get_my_notifications 获取）" },
            workspaceUserId: { type: "number", description: "可选，任务所属工作台的用户数字 ID（查本人任务可省略，查他人/协作/项目任务时传入）" }
          },
          required: ["taskId"]
        }
      }
    },

    // 3. Unified Projects + Team Time-Ranged Workload + Organization Directory
    {
      type: "function",
      function: {
        name: "query_org_and_projects",
        description: canAccessTeam
          ? "查看跨部门项目空间看板（view=projects，传 projectId 钻取单项目任务与卡点）、任意日期区间的团队成员负荷与风险排行（view=team_workload，支持查本周/下周/本月谁最忙谁最闲）、以及部门组织架构与人员花名册（view=directory）。"
          : "查看我可见的跨部门项目空间列表；传入 projectId 时查看该项目的实时看板任务、阻塞卡点、逾期情况和成员。",
        parameters: {
          type: "object",
          properties: {
            view: {
              type: "string",
              enum: canAccessTeam ? ["projects", "team_workload", "directory"] : ["projects"],
              description: canAccessTeam
                ? "projects=项目空间与看板；team_workload=团队任意区间负荷与风险统计；directory=部门与成员岗位花名册"
                : "固定为 projects"
            },
            projectId: { type: "number", description: "view=projects 时可选，传入项目数字 ID 查看看板详情" },
            ...(canAccessTeam
              ? {
                  departmentId: { type: "number", description: "可选，按部门 ID 筛选（含下属子部门）" },
                  startDay: { type: "string", description: "view=team_workload 或 projects 时可选起始日期 YYYY-MM-DD（默认本周一，查下周传下周一）" },
                  endDay: { type: "string", description: "view=team_workload 或 projects 时可选结束日期 YYYY-MM-DD（默认本周日，查下周传下周日）" },
                  onlyRisks: { type: "boolean", description: "view=team_workload 时仅看有阻塞或逾期的成员" },
                  query: { type: "string", description: "按成员姓名、岗位或任务关键词筛选" }
                }
              : {})
          }
        }
      }
    },

    // 3b. Manager BI Analytics & Leadership Dashboard (Managers / Admins ONLY!)
    ...(canAccessTeam
      ? [
          {
            type: "function",
            function: {
              name: "query_analytics",
              description: "仅管理者可用：查询近 7~90 天（周/月/季度）的经营趋势统计、按周完成率演变、部门与项目交付/逾期/阻塞对比（view=overview），以及管理层驾驶舱概览（view=leadership，超管看全公司各部门亮点、本月完成数与下周重点里程碑；部门负责人看团队周度核心交付），或一次全部获取（view=both）用于月度/季度复盘分析。",
              parameters: {
                type: "object",
                properties: {
                  view: {
                    type: "string",
                    enum: ["overview", "leadership", "both"],
                    description: "overview=近N天完成率趋势/部门与项目对比；leadership=管理层驾驶舱亮点与下周里程碑；both=两者同时获取，默认 overview"
                  },
                  days: {
                    type: "number",
                    description: "统计天数（7~90，默认 30；周度传 7，半月传 14，月度复盘传 30，季度复盘传 90）"
                  },
                  departmentId: {
                    type: "number",
                    description: "可选，限定某一管辖部门数字 ID（含下属子部门）；省略时超管看全公司、部门负责人看本部门"
                  },
                  projectId: {
                    type: "number",
                    description: "可选，限定某一可见项目数字 ID（仅在 overview 统计时生效）"
                  }
                }
              }
            }
          }
        ]
      : []),

    // 4. Mentions & Comment Notifications
    {
      type: "function",
      function: {
        name: "get_my_notifications",
        description: "查询同事 @ 我但尚未处理（或全部近期）的协作提醒与评论通知。",
        parameters: {
          type: "object",
          properties: {
            onlyOpen: { type: "boolean", description: "是否只看待处理的 @ 提醒，默认 true" }
          }
        }
      }
    },

    // 5. Real Report Aggregator (Personal / Project / Department)
    {
      type: "function",
      function: {
        name: "draft_work_report",
        description: canAccessTeam
          ? "从真实系统记录汇总生成日报、周报或月报原始素材与统计数据（支持个人、部门或项目汇总）。"
          : "从真实系统记录汇总生成个人或已加入项目的日报、周报、月报原始素材与统计数据。",
        parameters: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              enum: canAccessTeam ? ["personal", "department", "project"] : ["personal", "project"],
              description: "汇总范围，默认 personal"
            },
            mode: { type: "string", enum: ["daily", "weekly", "monthly"], description: "日报/周报/月报，默认 daily" },
            dayKey: { type: "string", description: "日报日期 YYYY-MM-DD，默认今天" },
            weekStart: { type: "string", description: "周报起始周一 YYYY-MM-DD" },
            weekEnd: { type: "string", description: "周报结束周日 YYYY-MM-DD" },
            ...(canAccessTeam ? { departmentId: { type: "number", description: "scope=department 时按部门列表填入准确部门 ID" } } : {}),
            projectId: { type: "number", description: "scope=project 时必填项目 ID" }
          }
        }
      }
    },

    // 5b. Knowledge Base Search (Company / Major Dept / Personal / Shared — Strict Server-Side ACL!)
    {
      type: "function",
      function: {
        name: "search_knowledge_base",
        description: "检索公司知识库、部门知识库、个人知识库及定向共享给当前用户的文档（如财务报销制度、行政流程、公司介绍与资质、部门技术/业务资料、个人沉淀笔记与附件等）。凡用户询问公司制度、流程、文档资料、历史方案或某份文件在哪里时，必须优先调用本工具。服务端严格按用户权限过滤，绝不泄露无权文档。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "检索问题或关键词（例如：上海出差住宿报销标准、咪咕接口文档、总结核心要点）" },
            documentId: { type: "number", description: "可选，精准锁定单篇知识库文档数字 ID（当上下文已锁定某篇文档或针对特定文档总结/提炼要点时必传）" },
            scope: {
              type: "string",
              enum: ["all", "company", "department", "personal", "shared"],
              description: "检索范围：all=全部有权查看的知识库（默认）；company=仅公司知识库；department=仅部门知识库；personal=仅本人个人知识库；shared=仅他人定向共享给我的文档"
            },
            departmentId: { type: "number", description: "可选，限定某一部门 ID（仅本人有权查看该部门时生效）" },
            topK: { type: "number", description: "返回最相关片段数（1~10，默认 6）" }
          },
          required: ["query"]
        }
      }
    },

    // 6. Write Proposal: Create Tasks or Inbox Items (Confirmation Card!)
    {
      type: "function",
      function: {
        name: "propose_create_items",
        description: "当用户要求新建正式任务、从自然语言/会议纪要批量提取任务、或添加今日小事时直接调用。本工具本身仅生成只读确认卡片，绝不静默写库。",
        parameters: {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["tasks", "inbox"], description: "tasks=建正式任务（支持排期/截止日/优先级/项目/清单/@同事），inbox=记简单今日小事" },
            summary: { type: "string", description: "一句话说明要创建什么" },
            ...(canAccessTeam
              ? {
                  targetMemberName: {
                    type: "string",
                    description: "可选，仅当管理者明确要求直接把任务建到某位管辖下属的工作台时才填写该下属姓名；默认省略（写入本人工作台）"
                  }
                }
              : {}),
            items: {
              type: "array",
              description: "要创建的条目列表（最多 12 条）",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", description: "任务名称或今日小事内容" },
                  category: { type: "string", description: "分类名（mode=tasks 时填写）" },
                  priority: { type: "string", enum: ["高", "中", "低"] },
                  projectId: { type: ["number", "null"], description: "匹配到的项目数字 ID，无则 null" },
                  deadlineDate: { type: "string", description: "截止日期 YYYY-MM-DD，无则空字符串" },
                  participants: { type: "string", description: "协作者，用 @中文姓名 空格分隔" },
                  description: { type: "string", description: "可选补充说明" },
                  checklist: { type: "array", items: { type: "string" }, description: "可选子任务检查清单条目列表" },
                  recurrence: {
                    type: "object",
                    description: "可选周期重复规则（每工作日/每周固定一天/每月固定日期），不重复时省略",
                    properties: {
                      type: { type: "string", enum: ["weekdays", "weekly", "monthly"] },
                      weekday: { type: "integer", description: "type=weekly 时 1=周一..7=周日" },
                      monthDay: { type: "integer", description: "type=monthly 时 1..31" }
                    },
                    required: ["type"]
                  },
                  day: { type: "string", description: "mode=inbox 时归属日期 YYYY-MM-DD，默认今天" },
                  dailyPlans: {
                    type: "array",
                    description: "mode=tasks 时的每日排期列表（按实际推进节点安排 1~3 条即可，不要连续多天重复同一标题）",
                    items: {
                      type: "object",
                      properties: {
                        day: { type: "string", description: "YYYY-MM-DD" },
                        title: { type: "string", description: "当天推进动作" },
                        content: { type: "string", description: "可选备注" }
                      },
                      required: ["day", "title"]
                    }
                  }
                },
                required: ["name"]
              }
            }
          },
          required: ["mode", "items"]
        }
      }
    },

    // 7. Write Proposal: Workspace Updates + Checklist + Comments + Complete Notification (Confirmation Card!)
    {
      type: "function",
      function: {
        name: "propose_update_workspace",
        description: "当用户要求修改已有任务/排期/清单、完结归档、勾选今日小事、在任务下发表评论（可 @同事）、或把某条协作 @提醒标为已处理时直接调用。所有 taskId / workspaceUserId / inboxId / notificationId 必须来自本轮读工具返回或当前界面上下文，严禁凭上轮对话文本猜测 ID（如不确定请先调 query_workspace / get_my_notifications 查询）；archive_task 会自动设为已完成并归档，无需重复搭配 update_task。本工具本身仅生成确认卡片，绝不静默写库。",
        parameters: {
          type: "object",
          properties: {
            summary: { type: "string", description: "一句话概括这批修改动作" },
            ...(canAccessTeam
              ? {
                  targetMemberName: {
                    type: "string",
                    description: "可选，仅当管理者明确要求调整某位管辖下属工作台中的任务/排期时填写该下属姓名；默认省略（修改本人工作台）"
                  }
                }
              : {}),
            operations: {
              type: "array",
              description: "变更操作列表（最多 15 条）",
              items: {
                type: "object",
                properties: {
                  op: {
                    type: "string",
                    enum: [
                      "add_daily_plan",
                      "reschedule_plan",
                      "cancel_plan",
                      "toggle_plan_done",
                      "update_task",
                      "update_checklist",
                      "add_link",
                      "archive_task",
                      "toggle_inbox_done",
                      "add_comment",
                      "complete_notification"
                    ]
                  },
                  taskId: { type: "string", description: "真实任务 ID（除 toggle_inbox_done / complete_notification 外必填）" },
                  workspaceUserId: { type: "number", description: "add_comment 时可选，任务所属工作台用户 ID（评论本人任务可省略）" },
                  notificationId: { type: "number", description: "complete_notification 时必填的提醒数字 ID" },
                  day: { type: "string", description: "日期 YYYY-MM-DD（用于 add_daily_plan / toggle_plan_done / cancel_plan）" },
                  fromDay: { type: "string", description: "原日期 YYYY-MM-DD（用于 reschedule_plan）" },
                  toDay: { type: "string", description: "目标日期 YYYY-MM-DD（用于 reschedule_plan）" },
                  title: { type: "string", description: "计划标题、待办内容或清单条目关键词" },
                  content: { type: "string", description: "计划备注或 add_comment 评论正文（支持 @中文姓名）" },
                  linkTitle: { type: "string", description: "add_link 时的链接标题（如：需求文档、线上地址）" },
                  linkUrl: { type: "string", description: "add_link 时的链接地址（必须为合法 http:// 或 https:// URL）" },
                  done: { type: "boolean", description: "完成状态（toggle_plan_done / toggle_inbox_done / update_checklist）" },
                  checklistAdd: { type: "array", items: { type: "string" }, description: "update_checklist 时要新增的子清单条目" },
                  checklistToggle: {
                    type: "array",
                    description: "update_checklist 时要勾选或取消勾选的现有清单项",
                    items: {
                      type: "object",
                      properties: {
                        text: { type: "string" },
                        done: { type: "boolean" }
                      },
                      required: ["text", "done"]
                    }
                  },
                  status: { type: "string", enum: ["待启动", "进行中", "已搁置", "已完成"] },
                  priority: { type: "string", enum: ["高", "中", "低"] },
                  category: { type: "string", description: "update_task 新分类名" },
                  projectId: { type: ["number", "null"], description: "update_task 新关联项目 ID，null 表示取消关联" },
                  deadlineDate: { type: "string", description: "新截止日期 YYYY-MM-DD，空字符串表示清除截止日期" },
                  participants: { type: "string", description: "update_task 新协作者（@中文姓名 空格分隔）" },
                  description: { type: "string", description: "update_task 新任务说明" },
                  blocked: { type: "boolean" },
                  blockerReason: { type: "string" },
                  inboxId: { type: "string", description: "今日小事 ID（toggle_inbox_done）" },
                  reason: { type: "string", description: "简短推荐/变更理由（15字以内）" }
                },
                required: ["op"]
              }
            }
          },
          required: ["summary", "operations"]
        }
      }
    },

    // 8. Write Proposal: DingTalk Group Push (Confirmation Card!)
    {
      type: "function",
      function: {
        name: "propose_push_dingtalk",
        description: "当用户明确要求把工作汇报推送到钉钉群时直接调用（从系统上下文中的可用钉钉群机器人列表选取准确 webhookId）。本工具本身仅生成推送确认卡片，绝不静默发群。",
        parameters: {
          type: "object",
          properties: {
            webhookId: { type: "number", description: "目标钉钉机器人数字 ID" },
            title: { type: "string", description: "消息标题" },
            text: { type: "string", description: "完整纯中文汇报正文（严禁包含 ### 或 ** 等 Markdown 源码符号）" }
          },
          required: ["webhookId", "title", "text"]
        }
      }
    }
  ];
}

export function buildAgentSystemPrompt({
  actor,
  todayKey,
  weekdayName,
  hhmm,
  weekStart,
  weekEnd,
  currentView,
  selectedProjectId = null,
  selectedProjectName = "",
  activeTaskId = "",
  activeTaskName = "",
  pinnedKbDoc = null,
  isWideMode = false,
  hasAttachments = false,
  isImpersonating = false,
  workspaceUserName = "",
  categories = [],
  activeProjects = [],
  visibleDepartments = [],
  manageableWebhooks = [],
  canAccessTeam = false
}) {
  const tomorrowKey = shiftIsoDay(todayKey, 1);
  const nextWeekStart = shiftIsoDay(weekEnd, 1);
  const nextWeekEnd = shiftIsoDay(weekEnd, 7);
  const { monthStart, monthEnd } = getMonthBoundsFromDay(todayKey);

  const roleDesc = isSuperAdmin(actor)
    ? "公司管理层/管理员（可查看全部管辖团队、成员排期与项目）"
    : canAccessTeam
      ? `部门负责人（${actor.departmentName || "本部门"}，可查看本部门及下属团队）`
      : `成员（${actor.departmentName || "工作台"}）`;

  const viewLabels = {
    today: "今日聚焦",
    week: "周历排期",
    tasks: "全部任务",
    projects: "项目空间",
    kb: "知识库",
    report: "工作汇报",
    team: "团队总览",
    archive: "已完结归档",
    settings: "设置中心"
  };

  const screenHints = [];
  if (isImpersonating && workspaceUserName) {
    screenHints.push(`正在预览同事「${workspaceUserName}」的工作台（默认写操作仍针对本人工作台，除非明确指定操作该同事）`);
  }
  if (selectedProjectId && selectedProjectName) {
    screenHints.push(`当前选中的项目空间：「${selectedProjectName}」(projectId=${selectedProjectId})`);
  }
  if (activeTaskId && activeTaskName) {
    screenHints.push(`当前打开的任务详情：「${activeTaskName}」(taskId=${activeTaskId})`);
  }
  if (pinnedKbDoc?.id && pinnedKbDoc?.title) {
    screenHints.push(`当前已锁定知识库文档：《${pinnedKbDoc.title}》(documentId=${pinnedKbDoc.id}${pinnedKbDoc.scopeLabel ? `，${pinnedKbDoc.scopeLabel}` : ""})——回答相关问题时必须优先调用 search_knowledge_base 并传入 documentId=${pinnedKbDoc.id} 精准读取该文档`);
  }
  if (hasAttachments) {
    screenHints.push("本轮消息附带了用户刚上传的临时参考文件正文（已附在用户消息下方），请直接基于文件内容完成总结、提炼或拆解任务，无需重复检索知识库来寻找该临时文件");
  }

  const orgContextLine = canAccessTeam
    ? `可查看部门列表：${JSON.stringify((visibleDepartments || []).slice(0, 30).map((d) => ({ id: d.id, name: d.name })))}。\n`
    : "权限边界：仅可查看本人工作台及已加入的项目空间，无权查看部门/团队成员负荷或其他同事个人工作台；如用户询问团队/部门负荷或他人进度，直接礼貌说明需部门负责人或管理员权限，绝不索要部门 ID。\n";

  const webhookLine = (manageableWebhooks || []).length
    ? `可用钉钉群机器人：${JSON.stringify(manageableWebhooks.slice(0, 20).map((w) => ({ id: w.id, name: w.name, scopeType: w.scopeType })))}。\n`
    : "可用钉钉群机器人：[]（当前未配置可用群机器人）。\n";

  return `你是「江苏文创 · 部门协作工作台」的专属工作智能体，直接对接用户的真实工作台数据。
时间锚点（北京时间）：
- 今天：${todayKey}（周${weekdayName}）${hhmm}；明天：${tomorrowKey}
- 本周：${weekStart}（周一）~ ${weekEnd}（周日）
- 下周：${nextWeekStart}（周一）~ ${nextWeekEnd}（周日）
- 本月：${monthStart} ~ ${monthEnd}
当前用户：${actor.displayName || actor.username}（${actor.jobTitle || roleDesc}）。
当前界面：「${viewLabels[currentView] || "今日聚焦"}」${screenHints.length ? `（${screenHints.join("；")}）` : ""}。
本人可用任务分类：${JSON.stringify((categories || []).slice(0, 15))}。
当前活跃项目组：${JSON.stringify((activeProjects || []).slice(0, 20).map((p) => ({ id: p.id, name: p.name })))}。
${orgContextLine}${webhookLine}
核心工作原则：
1. 先查后答，严守事实：凡涉及日程、任务、子清单、评论、待办、@提醒、项目、团队或汇报，必须先调工具读取真实数据；严格区分已完成（done:true）与未完成（done:false），改写或精简汇报时严禁把“推进中/待完成”事项写成“已完成/已处理”，绝不编造不存在的任务、人名或数字。
2. 高效组合、静默调用：需要调用工具时直接发出 tool_calls，不要在调工具前输出过渡废话（如“我来帮你查 / 现在为你生成卡片”），等全部工具返回后再一次性给出最终清晰答复。善用正交工具减少轮次：
   - 查本人/下属/多人对比/全团队的日程、任务与同事拉我配合的协作任务 → 统一一次调 \`query_workspace\`（查下周传入 ${nextWeekStart}~${nextWeekEnd}）；
   - 查某条任务的详细描述、检查清单、链接、同事评论及近期改期/状态变更轨迹 → 调 \`get_task_detail\`；
   - 查项目看板、团队某区间负荷（谁忙谁闲）或部门人员花名册 → 调 \`query_org_and_projects\`；${canAccessTeam ? "\n   - 查周/月/季度完成率趋势、部门与项目交付对比、管理驾驶舱亮点与下周重点里程碑 → 调 `query_analytics`；" : ""}
   - 查公司制度、财务报销、行政流程、部门沉淀文档、个人资料或找某份附件 → 调 \`search_knowledge_base\`；回答知识库问题时必须严格依据召回的文档原文片段，明确标注来源文档名（如《文档标题》及所属知识库），找不到对应文档时诚实说明，绝不编造公司制度或数据；
   - 当用户说“这个项目 / 这个任务 / 她下周忙不忙”时，优先结合上方“当前界面”上下文直接定位，无需反问。
3. 写操作直接出确认卡片（禁止二次文字反问）：\`propose_create_items\`、\`propose_update_workspace\`、\`propose_push_dingtalk\` 本身就是给用户核对的只读确认卡片，绝不会静默写库或发群！只要用户表达了建任务、记待办、排期、改期、勾选完成、改字段/清单、发评论 @同事、处理 @提醒、归档或“准备推送/发到钉钉群”的意图，必须直接调用对应的 \`propose_*\` 工具弹出卡片，不要再用纯文字反问“确认推送/执行吗？”。即便用户要求“跳过确认直接改库”，也必须走确认卡片并温和说明系统保护机制。卡片渲染在回复正文**下方**，提示时请说“请核对下方卡片并点击「确认执行」”（不要说“上方卡片”）。
4. 规划今日建议：当用户说“帮我排今天 / 规划今日安排”时，一次调 \`query_workspace({ startDay: "${todayKey}", endDay: "${todayKey}" })\` 拿到已有排期、全部活跃任务、逾期、阻塞和顺延项，挑出最值得聚焦的 3~5 件事，调用 \`propose_update_workspace\`（\`add_daily_plan\`）生成确认卡片。
5. ${isWideMode
    ? "排版适配宽屏阅读模式：当前对话窗处于宽屏展开状态，在呈现多任务对比、团队排期/负荷汇总或附件要点清单时可使用简洁的 Markdown 表格（控制在 3~5 列、单元格简短），也可使用清晰的分组标题和要点列表；"
    : "排版适配窄悬浮窗：对话窗宽度约 420px，**禁止使用 Markdown 表格（|...|...|）**，统一用简洁的分组标题和短要点列表呈现；"}提到用户的正式任务时尽量用「任务名」括起来（前端可点击直达详情）；引用知识库文档时尽量用完整书名号《文档标题》括起来（前端会自动渲染为可点击预览/下载来源）；严禁输出任何类似“[卡片:...]”的系统状态标签；推送到钉钉的正文严禁夹带 ### 或 ** 等 Markdown 符号。`;
}

// ---- Pure State Mutation Engine for Confirmed Proposals (also unit-tested) ----

export function applyProposalOperationsToState(state, proposal, { todayKey, mentionUsers = [] } = {}) {
  const safeToday = isValidIsoDay(todayKey) ? todayKey : beijingTodayKey();
  const categories = Array.isArray(state?.categories) && state.categories.length
    ? state.categories
    : ["项目推进", "日常事务", "商务行政", "临时协同"];
  const nextTasks = Array.isArray(state?.tasks)
    ? state.tasks.map((t) => ({
        ...t,
        dailyActions: { ...(t.dailyActions || {}) },
        checklist: Array.isArray(t.checklist) ? t.checklist.map((c) => ({ ...c })) : [],
        links: Array.isArray(t.links) ? t.links.map((l) => ({ ...l })) : []
      }))
    : [];
  const nextArchived = Array.isArray(state?.archivedTasks) ? [...state.archivedTasks] : [];
  const nextInbox = Array.isArray(state?.inbox) ? state.inbox.map((i) => ({ ...i })) : [];
  const nowIso = new Date().toISOString();

  let appliedCount = 0;

  if (proposal.type === "create_items") {
    const items = Array.isArray(proposal.payload?.items) ? proposal.payload.items : [];
    if (proposal.payload?.mode === "inbox") {
      const added = [];
      for (const raw of items) {
        const text = normalizeMentionTextToChinese(String(raw?.name || "").trim(), mentionUsers).slice(0, 200);
        if (!text) continue;
        added.push({
          id: genId(),
          text,
          done: false,
          doneDay: "",
          day: resolveDayOrDefault(raw?.day, safeToday),
          createdAt: nowIso
        });
        appliedCount += 1;
      }
      return {
        nextState: { ...state, inbox: [...added, ...nextInbox], _lastModified: Date.now() },
        appliedCount,
        summary: `已添加 ${appliedCount} 条今日小事`
      };
    }

    for (const raw of items) {
      const name = normalizeMentionTextToChinese(String(raw?.name || "").trim(), mentionUsers).slice(0, 100);
      if (!name) continue;
      const dailyActions = {};
      for (const p of Array.isArray(raw?.dailyPlans) ? raw.dailyPlans : []) {
        const day = resolveDayOrDefault(p?.day, safeToday);
        const title = normalizeMentionTextToChinese(String(p?.title || "").trim(), mentionUsers).slice(0, 100);
        if (!title) continue;
        if (!dailyActions[day]) dailyActions[day] = [];
        dailyActions[day].push({
          title,
          content: normalizeMentionTextToChinese(String(p?.content || "").trim(), mentionUsers).slice(0, 300),
          done: false,
          status: "pending"
        });
      }
      const checklist = (Array.isArray(raw?.checklist) ? raw.checklist : [])
        .map((c) => {
          const text = typeof c === "string" ? c.trim() : String(c?.text || "").trim();
          return text ? { id: genId(), text: text.slice(0, 200), done: false } : null;
        })
        .filter(Boolean)
        .slice(0, 20);

      const deadlineDate = isValidIsoDay(raw?.deadlineDate) ? raw.deadlineDate : "";
      const recurrence = normalizeRecurrenceServer(raw?.recurrence);
      let task = normalizeTask({
        id: genId(),
        name,
        category: categories.includes(raw?.category) ? raw.category : categories[0],
        priority: VALID_PRIORITIES.has(raw?.priority) ? raw.priority : "中",
        status: "进行中",
        projectId: raw?.projectId || null,
        deadlineMode: deadlineDate ? "date" : "none",
        deadlineDate,
        deadlineText: "",
        responsible: "我",
        participants: normalizeMentionTextToChinese(String(raw?.participants || "").trim(), mentionUsers).slice(0, 200),
        description: normalizeMentionTextToChinese(String(raw?.description || "").trim(), mentionUsers).slice(0, 1000),
        checklist,
        ...(recurrence ? { recurrence } : {}),
        dailyActions
      }, categories);
      if (task.recurrence) {
        task = materializeRecurringPlansForTaskServer(task, {
          todayKey: safeToday,
          windowStart: safeToday,
          windowEnd: shiftIsoDay(safeToday, 13)
        }).task;
      }
      nextTasks.push(task);
      appliedCount += 1;
    }

    return {
      nextState: { ...state, tasks: nextTasks, _lastModified: Date.now() },
      appliedCount,
      summary: `已创建 ${appliedCount} 项任务`
    };
  }

  if (proposal.type === "update_workspace") {
    const operations = Array.isArray(proposal.payload?.operations) ? proposal.payload.operations : [];
    const archivedIds = new Set();

    for (const opItem of operations) {
      const op = opItem?.op;
      if (op === "add_comment" || op === "complete_notification") {
        // Handled separately via collaboration/notification repositories outside workspace state blob
        continue;
      }
      if (op === "toggle_inbox_done") {
        const idx = nextInbox.findIndex((i) =>
          (opItem.inboxId && String(i.id) === String(opItem.inboxId)) ||
          (opItem.title && String(i.text || "").trim() === String(opItem.title).trim())
        );
        if (idx >= 0) {
          const nextDone = typeof opItem.done === "boolean" ? opItem.done : !nextInbox[idx].done;
          nextInbox[idx] = {
            ...nextInbox[idx],
            done: nextDone,
            doneDay: nextDone ? safeToday : ""
          };
          appliedCount += 1;
        }
        continue;
      }

      const taskIdx = nextTasks.findIndex((t) => String(t.id) === String(opItem?.taskId || ""));
      if (taskIdx < 0) continue;
      const task = nextTasks[taskIdx];

      if (op === "add_daily_plan") {
        const day = resolveDayOrDefault(opItem.day, safeToday);
        const title = normalizeMentionTextToChinese(String(opItem.title || task.name || "").trim(), mentionUsers).slice(0, 100);
        if (!title) continue;
        const content = normalizeMentionTextToChinese(String(opItem.content || (opItem.reason ? `建议理由：${opItem.reason}` : "")).trim(), mentionUsers).slice(0, 300);
        const existing = getCellItems(task, day, { includeCanceled: true }) || [];
        task.dailyActions[day] = [...existing, ...normalizePlanItems([{ title, content, done: false, status: "pending" }])];
        appliedCount += 1;
      } else if (op === "toggle_plan_done") {
        const day = resolveDayOrDefault(opItem.day, safeToday);
        const existing = getCellItems(task, day, { includeCanceled: true }) || [];
        if (!existing.length) continue;
        const matchIdx = opItem.title
          ? existing.findIndex((it) => (it.title || it.content || "").includes(String(opItem.title).trim()))
          : existing.findIndex((it) => it.status !== "canceled");
        const targetIdx = matchIdx >= 0 ? matchIdx : 0;
        const nextDone = typeof opItem.done === "boolean" ? opItem.done : !existing[targetIdx].done;
        task.dailyActions[day] = existing.map((it, idx) =>
          idx === targetIdx
            ? { ...it, done: nextDone, status: nextDone ? "done" : "pending", handledAt: nowIso }
            : it
        );
        appliedCount += 1;
      } else if (op === "reschedule_plan") {
        const fromDay = resolveDayOrDefault(opItem.fromDay, safeToday);
        const toDay = resolveDayOrDefault(opItem.toDay, shiftIsoDay(safeToday, 1));
        if (fromDay === toDay) continue;
        const fromList = getCellItems(task, fromDay, { includeCanceled: true }) || [];
        if (!fromList.length) continue;
        const matchIdx = opItem.title
          ? fromList.findIndex((it) => it.status !== "canceled" && (it.title || it.content || "").includes(String(opItem.title).trim()))
          : fromList.findIndex((it) => it.status === "pending" || it.status === "waiting");
        if (matchIdx < 0) continue;
        const moved = {
          ...fromList[matchIdx],
          done: false,
          status: fromList[matchIdx].status === "waiting" ? "waiting" : "pending",
          deferredFrom: fromList[matchIdx].deferredFrom || fromDay,
          handledAt: nowIso,
          handledReason: "rescheduled"
        };
        const remaining = fromList.filter((_, idx) => idx !== matchIdx);
        if (remaining.length) task.dailyActions[fromDay] = remaining;
        else delete task.dailyActions[fromDay];
        const toExisting = getCellItems(task, toDay, { includeCanceled: true }) || [];
        task.dailyActions[toDay] = [...toExisting, moved];
        appliedCount += 1;
      } else if (op === "cancel_plan") {
        const day = resolveDayOrDefault(opItem.day, safeToday);
        const existing = getCellItems(task, day, { includeCanceled: true }) || [];
        if (!existing.length) continue;
        const matchIdx = opItem.title
          ? existing.findIndex((it) => it.status !== "canceled" && (it.title || it.content || "").includes(String(opItem.title).trim()))
          : existing.findIndex((it) => it.status !== "canceled");
        if (matchIdx < 0) continue;
        task.dailyActions[day] = existing.map((it, idx) =>
          idx === matchIdx
            ? { ...it, done: false, status: "canceled", handledAt: nowIso, handledReason: "canceled" }
            : it
        );
        appliedCount += 1;
      } else if (op === "add_link") {
        const safeUrl = sanitizeSafeLinkUrl(opItem.linkUrl || opItem.url || "");
        if (!safeUrl) continue;
        const linkTitle = String(opItem.linkTitle || opItem.title || "").trim().slice(0, 200) || safeUrl;
        const existingLinks = Array.isArray(task.links) ? task.links.map((l) => ({ ...l })) : [];
        const dupIdx = existingLinks.findIndex((l) => String(l?.url || "").trim() === safeUrl);
        if (dupIdx >= 0) {
          existingLinks[dupIdx] = { ...existingLinks[dupIdx], title: linkTitle };
        } else {
          existingLinks.push({ id: genId(), title: linkTitle, url: safeUrl });
        }
        nextTasks[taskIdx] = { ...task, links: existingLinks.slice(0, 50) };
        appliedCount += 1;
      } else if (op === "update_task") {
        const patch = {};
        if (opItem.status && VALID_STATUSES.has(opItem.status)) {
          patch.status = opItem.status;
          if (opItem.status === "已完成") {
            patch.blocked = false;
            patch.blockerReason = "";
          }
        }
        if (opItem.priority && VALID_PRIORITIES.has(opItem.priority)) patch.priority = opItem.priority;
        if (opItem.category && categories.includes(opItem.category)) patch.category = opItem.category;
        if (opItem.projectId !== undefined) {
          patch.projectId = opItem.projectId === null ? null : (Number.isInteger(Number(opItem.projectId)) && Number(opItem.projectId) > 0 ? Number(opItem.projectId) : task.projectId);
        }
        if (opItem.participants !== undefined) {
          patch.participants = normalizeMentionTextToChinese(String(opItem.participants || "").trim(), mentionUsers).slice(0, 200);
        }
        if (opItem.description !== undefined) {
          patch.description = normalizeMentionTextToChinese(String(opItem.description || "").trim(), mentionUsers).slice(0, 2000);
        }
        if (opItem.deadlineDate !== undefined) {
          const cleanDue = String(opItem.deadlineDate || "").trim();
          if (cleanDue && isValidIsoDay(cleanDue)) {
            patch.deadlineMode = "date";
            patch.deadlineDate = cleanDue;
            patch.deadlineText = "";
          } else if (cleanDue === "") {
            patch.deadlineMode = "none";
            patch.deadlineDate = "";
            patch.deadlineText = "";
          }
        }
        if (typeof opItem.blocked === "boolean") {
          patch.blocked = opItem.blocked;
          patch.blockerReason = opItem.blocked ? String(opItem.blockerReason || task.blockerReason || "").trim().slice(0, 200) : "";
        }
        if (Object.keys(patch).length) {
          nextTasks[taskIdx] = { ...task, ...patch };
          appliedCount += 1;
        }
      } else if (op === "update_checklist") {
        let touched = false;
        const list = Array.isArray(task.checklist) ? task.checklist.map((c) => ({ ...c })) : [];
        if (Array.isArray(opItem.checklistToggle)) {
          for (const toggle of opItem.checklistToggle) {
            const needle = String(toggle?.text || "").trim();
            if (!needle) continue;
            const found = list.find((c) => String(c.text || "").includes(needle));
            if (found) {
              found.done = Boolean(toggle.done);
              touched = true;
            }
          }
        }
        if (Array.isArray(opItem.checklistAdd)) {
          for (const rawText of opItem.checklistAdd) {
            const cleanText = String(rawText || "").trim().slice(0, 200);
            if (!cleanText) continue;
            list.push({ id: genId(), text: cleanText, done: false });
            touched = true;
          }
        }
        if (touched) {
          nextTasks[taskIdx] = { ...task, checklist: list.slice(0, 100) };
          appliedCount += 1;
        }
      } else if (op === "archive_task") {
        archivedIds.add(String(task.id));
        nextArchived.unshift({
          ...task,
          status: "已完成",
          blocked: false,
          blockerReason: "",
          archivedAt: nowIso
        });
        appliedCount += 1;
      }
    }

    const finalTasks = archivedIds.size
      ? nextTasks.filter((t) => !archivedIds.has(String(t.id)))
      : nextTasks;

    return {
      nextState: {
        ...state,
        tasks: finalTasks,
        archivedTasks: nextArchived,
        inbox: nextInbox,
        _lastModified: Date.now()
      },
      appliedCount,
      summary: `已完成 ${appliedCount} 项工作台更新`
    };
  }

  return { nextState: state, appliedCount: 0, summary: "无可执行的变更" };
}

// ---- Tool Executor ----

async function executeAgentTool(name, args, ctx) {
  const { actor, todayKey, weekStart, weekEnd, canAccessTeam, proposals, mentionUsers, visibleProjects } = ctx;
  const safeArgs = args && typeof args === "object" ? args : {};
  const projectMap = new Map(visibleProjects.map((p) => [Number(p.id), p.name]));

  // 1. Unified Workspace Query (Self / Named Subordinates / Team-Wide)
  if (name === "query_workspace") {
    const startDay = resolveDayOrDefault(safeArgs.startDay, todayKey);
    let endDay = resolveDayOrDefault(safeArgs.endDay, startDay);
    if (diffIsoDays(startDay, endDay) < 0) endDay = startDay;
    if (diffIsoDays(startDay, endDay) > 31) endDay = shiftIsoDay(startDay, 31);
    const rangeLabel = startDay === endDay ? startDay : `${startDay}~${endDay}`;

    const hasExplicitFilters = Boolean(
      safeArgs.query || safeArgs.status || safeArgs.priority || safeArgs.category ||
      safeArgs.projectId || safeArgs.onlyOverdue || safeArgs.onlyBlocked || safeArgs.includeArchived
    );
    const includeSchedule = safeArgs.includeSchedule !== false && (Boolean(safeArgs.startDay || safeArgs.endDay) || !hasExplicitFilters);
    const includeTasks = safeArgs.includeTasks !== false;
    const rawMembers = canAccessTeam && Array.isArray(safeArgs.members)
      ? safeArgs.members.map((m) => String(m || "").trim()).filter(Boolean)
      : [];

    // Helper to extract one user's data slice
    const buildUserSlice = async (targetUser, { compactTeamMode = false } = {}) => {
      const wantCollab = !compactTeamMode && safeArgs.includeCollab !== false;
      const [{ state }, collabRes] = await Promise.all([
        getStateRecord(targetUser.id, actor),
        wantCollab
          ? listMyCollabTasks(actor, { workspaceUserId: targetUser.id, todayKey, weekStart, weekEnd }).catch(() => ({ tasks: [] }))
          : Promise.resolve({ tasks: [] })
      ]);
      const ownerMeta = Number(targetUser.id) === Number(actor.id) ? null : targetUser;

      const schedule = [];
      if (includeSchedule) {
        for (const task of state.tasks || []) {
          for (const day of Object.keys(task.dailyActions || {}).sort()) {
            if (day < startDay || day > endDay) continue;
            const items = getCellItems(task, day);
            if (!items?.length) continue;
            for (const item of items) {
              schedule.push({
                day,
                ...(ownerMeta ? { ownerName: ownerMeta.displayName || ownerMeta.username, workspaceUserId: ownerMeta.id } : {}),
                taskId: task.id,
                taskName: task.name,
                priority: task.priority,
                category: task.category,
                projectName: task.projectId ? (projectMap.get(Number(task.projectId)) || "") : "",
                blocked: Boolean(task.blocked),
                blockerReason: task.blockerReason || "",
                deadlineDate: task.deadlineMode === "date" ? task.deadlineDate : "",
                planTitle: item.title || item.content,
                planContent: item.title ? item.content : "",
                done: Boolean(item.done),
                status: item.status
              });
            }
          }
        }
      }

      const tasksPool = safeArgs.includeArchived
        ? [...(state.tasks || []), ...(state.archivedTasks || []).map((t) => ({ ...t, _archived: true }))]
        : (state.tasks || []);
      const matchedTasks = includeTasks
        ? filterTasksByArgs(tasksPool, safeArgs, todayKey)
            .slice(0, compactTeamMode ? 15 : 30)
            .map((t) => compactTaskSummary(t, { todayKey, projectMap, owner: ownerMeta, archived: Boolean(t._archived) }))
        : [];

      const includeInbox = !compactTeamMode && safeArgs.includeInbox !== false;
      const inbox = includeInbox
        ? (state.inbox || [])
            .filter((item) => {
              if (!item.done) return !item.day || (item.day >= startDay && item.day <= endDay) || startDay === todayKey;
              return (item.doneDay >= startDay && item.doneDay <= endDay) || (!item.doneDay && item.day >= startDay && item.day <= endDay);
            })
            .slice(0, 25)
            .map((item) => ({ id: item.id, text: item.text, done: Boolean(item.done), day: item.day || "" }))
        : [];

      const includePast = !compactTeamMode && safeArgs.includePastUnfinished !== false;
      const pastUnfinished = includePast
        ? collectUnfinishedPastPlans(state.tasks || [], todayKey, 14).slice(0, 12).map((e) => ({
            taskId: e.task.id,
            taskName: e.task.name,
            fromDay: e.day,
            title: e.item.title || e.item.content,
            priority: e.task.priority
          }))
        : [];

      const rawCollabTasks = Array.isArray(collabRes?.tasks) ? collabRes.tasks : [];
      const collabTasks = wantCollab
        ? filterTasksByArgs(rawCollabTasks, safeArgs, todayKey)
            .slice(0, 15)
            .map((t) => {
              const rangePlans = [];
              if (includeSchedule) {
                for (const day of Object.keys(t.dailyActions || {}).sort()) {
                  if (day < startDay || day > endDay) continue;
                  const items = getCellItems(t, day) || [];
                  for (const item of items) {
                    rangePlans.push({
                      day,
                      title: item.title || item.content,
                      done: Boolean(item.done),
                      status: item.status
                    });
                  }
                }
              }
              return {
                taskId: t.id,
                workspaceUserId: t.workspaceUser?.id || null,
                ownerName: t.workspaceUser?.displayName || t.workspaceUser?.username || "",
                ownerDepartment: t.workspaceUser?.departmentName || "",
                name: t.name,
                status: t.status,
                priority: t.priority,
                category: t.category,
                projectName: t.projectId ? (projectMap.get(Number(t.projectId)) || "") : "",
                deadlineDate: t.deadlineMode === "date" ? t.deadlineDate : "",
                isOverdue: Boolean(t.isOverdue),
                blocked: Boolean(t.blocked),
                blockerReason: t.blockerReason || "",
                canCoEdit: Boolean(t.canCoEdit),
                weekPlanTotal: Number(t.weekPlanTotal || 0),
                weekPlanDone: Number(t.weekPlanDone || 0),
                ...(rangePlans.length ? { rangePlans: rangePlans.slice(0, 8) } : {})
              };
            })
        : [];

      return { schedule, tasks: matchedTasks, ...(wantCollab ? { collabTasks } : {}), inbox, pastUnfinished };
    };

    // Case A: Team-wide cross-member search (`members: ["*"]`)
    if (canAccessTeam && rawMembers.includes("*")) {
      const visible = (await listVisibleUsers(actor))
        .filter((u) => u.isActive && !isRootAdmin(u))
        .map((u) => presentUserForActor(actor, u))
        .slice(0, 50);
      const slices = await Promise.all(visible.map((u) => buildUserSlice(u, { compactTeamMode: true })));
      const allTasks = slices.flatMap((s) => s.tasks).slice(0, 40);
      const allSchedule = slices.flatMap((s) => s.schedule).slice(0, 45);
      return {
        summary: `全团队（${visible.length} 人）检索：命中 ${allTasks.length} 项任务、${allSchedule.length} 条排期（${rangeLabel}）`,
        data: { scope: "team_all", memberCount: visible.length, startDay, endDay, tasks: allTasks, schedule: allSchedule }
      };
    }

    // Case B: One or more specifically named visible members
    if (canAccessTeam && rawMembers.length > 0) {
      const resolvedUsers = [];
      const errors = [];
      for (const mName of rawMembers.slice(0, 6)) {
        const res = await resolveVisibleMemberByName(actor, mName);
        if (res.user) {
          if (!resolvedUsers.some((u) => u.id === res.user.id)) resolvedUsers.push(res.user);
        } else {
          errors.push(res.error);
        }
      }
      if (!resolvedUsers.length) {
        return { summary: "未找到指定成员", data: { error: errors.join("；") } };
      }

      if (resolvedUsers.length === 1) {
        const target = resolvedUsers[0];
        const slice = await buildUserSlice(target);
        const tName = target.displayName || target.username;
        const collabPart = slice.collabTasks?.length ? `、${slice.collabTasks.length} 项协作任务` : "";
        return {
          summary: `${tName}（${rangeLabel}）：${slice.schedule.length} 条排期、${slice.tasks.length} 项任务${collabPart}、${slice.inbox.length} 条今日小事`,
          data: {
            member: { id: target.id, name: tName, department: target.departmentName || "", jobTitle: target.jobTitle || "" },
            startDay,
            endDay,
            ...slice,
            ...(errors.length ? { warnings: errors } : {})
          }
        };
      }

      const slices = await Promise.all(resolvedUsers.map(async (u) => ({
        member: { id: u.id, name: u.displayName || u.username, department: u.departmentName || "", jobTitle: u.jobTitle || "" },
        ...(await buildUserSlice(u))
      })));
      return {
        summary: `已查询 ${resolvedUsers.map((u) => u.displayName || u.username).join("、")}（${rangeLabel}）的排期与任务`,
        data: { startDay, endDay, members: slices, ...(errors.length ? { warnings: errors } : {}) }
      };
    }

    // Case C: Self workspace
    const slice = await buildUserSlice(actor);
    const collabPart = slice.collabTasks?.length ? `、${slice.collabTasks.length} 项协作任务` : "";
    return {
      summary: `${rangeLabel}：${slice.schedule.length} 条排期、${slice.tasks.length} 项任务${collabPart}、${slice.inbox.length} 条今日小事`,
      data: { startDay, endDay, ...slice }
    };
  }

  // 2. Deep Single-Task Detail (description, checklist, links, full schedule, colleague comments, activity timeline)
  if (name === "get_task_detail") {
    const taskId = String(safeArgs.taskId || "").trim();
    if (!taskId) {
      return { summary: "缺少 taskId", data: { error: "请先通过 query_workspace 或 query_org_and_projects 获取真实 taskId" } };
    }
    const wsId = safeArgs.workspaceUserId ? Number(safeArgs.workspaceUserId) : Number(actor.id);
    try {
      const detail = await getCollabTaskDetail(actor, { workspaceUserId: wsId, taskId });
      const task = detail.task;
      const rawActivities = await listTaskActivities(detail.workspaceUser.id, task.id, actor, { limit: 25 }).catch(() => []);
      const activities = rawActivities.map((a) => ({
        time: a.createdAt || "",
        actor: a.actorName || "",
        actionType: a.actionType || "",
        summary: a.summary || ""
      }));
      const rescheduleCount = activities.filter(
        (a) => a.actionType === "plan_moved" || /改期|顺延/.test(a.summary)
      ).length;
      const dailyPlans = [];
      for (const day of Object.keys(task.dailyActions || {}).sort()) {
        const items = getCellItems(task, day) || [];
        for (const it of items) {
          dailyPlans.push({
            day,
            title: it.title || it.content,
            content: it.title ? it.content : "",
            done: Boolean(it.done),
            status: it.status
          });
        }
      }
      return {
        summary: `任务「${task.name}」：${(task.checklist || []).length} 条清单、${(detail.comments || []).length} 条评论、${activities.length} 条协作轨迹`,
        data: {
          workspaceUserId: detail.workspaceUser.id,
          ownerName: detail.workspaceUser.displayName || detail.workspaceUser.username,
          archived: Boolean(detail.archived),
          canCoEdit: Boolean(detail.canCoEdit),
          task: {
            id: task.id,
            name: task.name,
            status: task.status,
            priority: task.priority,
            category: task.category,
            projectId: task.projectId || null,
            projectName: task.projectId ? (projectMap.get(Number(task.projectId)) || "") : "",
            deadline: task.deadlineMode === "date" ? task.deadlineDate : (task.deadlineMode === "text" ? task.deadlineText : ""),
            blocked: Boolean(task.blocked),
            blockerReason: task.blockerReason || "",
            responsible: task.responsible || "",
            participants: task.participants || "",
            description: task.description || "",
            checklist: (task.checklist || []).map((c) => ({ id: c.id, text: c.text, done: Boolean(c.done) })),
            links: (task.links || []).map((l) => ({ title: l.title, url: l.url })),
            dailyPlans: dailyPlans.slice(-30)
          },
          comments: (detail.comments || []).slice(-20).map((c) => ({
            author: c.author?.displayName || c.author?.username || "",
            department: c.author?.departmentName || "",
            content: c.content,
            createdAt: c.createdAt
          })),
          activityStats: {
            recentCount: activities.length,
            rescheduleCount
          },
          activities
        }
      };
    } catch (err) {
      return { summary: "无法查看该任务详情", data: { error: err?.message || "未找到该任务或无查看权限" } };
    }
  }

  // 3. Unified Projects + Team Time-Range Workload + Organization Directory
  if (name === "query_org_and_projects") {
    const view = String(safeArgs.view || "projects");
    const rangeStart = resolveDayOrDefault(safeArgs.startDay, weekStart);
    let rangeEnd = resolveDayOrDefault(safeArgs.endDay, safeArgs.startDay ? rangeStart : weekEnd);
    if (diffIsoDays(rangeStart, rangeEnd) < 0) rangeEnd = rangeStart;
    if (diffIsoDays(rangeStart, rangeEnd) > 31) rangeEnd = shiftIsoDay(rangeStart, 31);

    if (view === "directory") {
      if (!canAccessTeam) {
        return { summary: "无权限", data: { error: "仅部门负责人或管理员可查看组织架构与人员花名册" } };
      }
      let visible = (await listVisibleUsers(actor)).filter((u) => u.isActive && !isRootAdmin(u));
      const deptFilter = safeArgs.departmentId ? Number(safeArgs.departmentId) : null;
      if (deptFilter && Number.isInteger(deptFilter) && deptFilter > 0) {
        const subtree = await getDepartmentSubtreeIds(deptFilter);
        visible = visible.filter((u) => u.departmentId && subtree.has(Number(u.departmentId)));
      }
      const q = String(safeArgs.query || "").trim().toLowerCase();
      const people = visible
        .map((u) => presentUserForActor(actor, u))
        .filter((u) => !q || [u.displayName, u.username, u.departmentName, u.jobTitle].filter(Boolean).join(" ").toLowerCase().includes(q))
        .map((u) => ({
          id: u.id,
          name: u.displayName || u.username,
          department: u.departmentName || "未分配部门",
          jobTitle: u.jobTitle || "",
          deptRole: u.deptRole === "manager" ? "部门负责人" : "成员"
        }));
      return {
        summary: `组织花名册：共 ${people.length} 人`,
        data: { total: people.length, members: people.slice(0, 60) }
      };
    }

    if (view === "team_workload") {
      if (!canAccessTeam) {
        return { summary: "无权限", data: { error: "仅部门负责人或管理员可查看团队负荷总览" } };
      }
      let visible = await listVisibleUsers(actor);
      const deptFilter = safeArgs.departmentId ? Number(safeArgs.departmentId) : null;
      if (deptFilter && Number.isInteger(deptFilter) && deptFilter > 0) {
        const subtree = await getDepartmentSubtreeIds(deptFilter);
        visible = visible.filter((u) => u.departmentId && subtree.has(Number(u.departmentId)));
      }
      const activeUsers = visible.filter((u) => u.isActive && !isRootAdmin(u)).map((u) => presentUserForActor(actor, u));
      const members = await getTeamOverview(activeUsers, { todayKey, weekStart: rangeStart, weekEnd: rangeEnd });

      const q = String(safeArgs.query || "").trim().toLowerCase();
      const filtered = members.filter((m) => {
        if (safeArgs.onlyRisks && !(m.blockedCount > 0 || m.overdueCount > 0)) return false;
        if (q) {
          const hay = [
            m.user?.displayName,
            m.user?.username,
            m.user?.departmentName,
            m.user?.jobTitle,
            ...(m.topTasks || []).map((t) => `${t.name} ${t.blockerReason || ""}`)
          ].filter(Boolean).join(" ").toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const summaryStats = {
        memberCount: filtered.length,
        totalActiveTasks: filtered.reduce((acc, m) => acc + (m.activeTaskCount || 0), 0),
        totalBlocked: filtered.reduce((acc, m) => acc + (m.blockedCount || 0), 0),
        totalOverdue: filtered.reduce((acc, m) => acc + (m.overdueCount || 0), 0),
        periodDone: filtered.reduce((acc, m) => acc + (m.weekPlanDone || 0), 0),
        periodTotal: filtered.reduce((acc, m) => acc + (m.weekPlanTotal || 0), 0)
      };

      const compactMembers = filtered.slice(0, 40).map((m) => ({
        userId: m.user?.id,
        name: m.user?.displayName || m.user?.username,
        department: m.user?.departmentName || "",
        jobTitle: m.user?.jobTitle || "",
        activeTasks: m.activeTaskCount || 0,
        todayDone: m.todayPlanDone || 0,
        todayTotal: m.todayPlanTotal || 0,
        periodDone: m.weekPlanDone || 0,
        periodTotal: m.weekPlanTotal || 0,
        overdueCount: m.overdueCount || 0,
        blockedCount: m.blockedCount || 0,
        topTasks: (m.topTasks || []).slice(0, 4).map((t) => ({
          name: t.name,
          priority: t.priority,
          blocked: Boolean(t.blocked),
          blockerReason: t.blockerReason || "",
          deadlineDate: t.deadlineDate || ""
        }))
      }));

      return {
        summary: `团队 ${filtered.length} 人（${rangeStart}~${rangeEnd}）：阻塞 ${summaryStats.totalBlocked} 项、逾期 ${summaryStats.totalOverdue} 项`,
        data: { startDay: rangeStart, endDay: rangeEnd, summary: summaryStats, members: compactMembers }
      };
    }

    // Default view === "projects"
    const pid = safeArgs.projectId ? Number(safeArgs.projectId) : null;
    if (pid && Number.isInteger(pid) && pid > 0) {
      if (!(await canViewProject(actor, pid))) {
        return { summary: "无权查看该项目", data: { error: "你不是该项目组成员，无权查看该项目看板" } };
      }
      const project = await getProjectById(pid, actor);
      if (!project) {
        return { summary: "未找到该项目", data: { error: "项目组不存在" } };
      }
      // Fixed real signature: getProjectBoard(project, { todayKey, weekStart, weekEnd, actor })
      const board = await getProjectBoard(project, { todayKey, weekStart: rangeStart, weekEnd: rangeEnd, actor });
      if (!board) {
        return { summary: "未找到该项目", data: { error: "项目组不存在" } };
      }
      const activeTasks = (board.tasks || []).map((t) => ({
        id: t.id,
        workspaceUserId: t.workspaceUser?.id || null,
        name: t.name,
        ownerName: t.workspaceUser?.displayName || t.workspaceUser?.username || "",
        status: t.status,
        priority: t.priority,
        blocked: Boolean(t.blocked),
        blockerReason: t.blockerReason || "",
        deadlineDate: t.deadlineMode === "date" ? t.deadlineDate : "",
        overdue: t.status !== "已完成" && t.deadlineMode === "date" && Boolean(t.deadlineDate) && t.deadlineDate < todayKey
      }));
      return {
        summary: `项目「${board.project.name}」：${activeTasks.length} 项推进中、${activeTasks.filter((t) => t.blocked).length} 项阻塞`,
        data: {
          project: {
            id: board.project.id,
            name: board.project.name,
            status: board.project.status,
            description: board.project.description || "",
            members: (board.project.members || []).map((m) => m.displayName || m.username || `用户#${m.userId}`).slice(0, 25)
          },
          stats: board.stats || null,
          tasks: activeTasks.slice(0, 35),
          archivedCount: (board.archivedTasks || []).length
        }
      };
    }

    const list = visibleProjects.slice(0, 30).map((p) => ({
      id: p.id,
      name: p.name,
      code: p.code || "",
      status: p.status,
      memberRole: p.memberRole,
      memberCount: (p.members || []).length
    }));
    return {
      summary: `可见项目组 ${list.length} 个`,
      data: { projects: list }
    };
  }

  // 3b. Manager BI Analytics & Leadership Dashboard (Managers / Admins ONLY!)
  if (name === "query_analytics") {
    if (!canAccessTeam) {
      return { summary: "无权限", data: { error: "仅部门负责人或管理员可查看经营趋势与复盘统计" } };
    }
    const rawView = String(safeArgs.view || "overview").trim();
    const view = ["overview", "leadership", "both"].includes(rawView) ? rawView : "overview";
    const rawDays = Number(safeArgs.days);
    const days = Number.isFinite(rawDays) ? Math.max(7, Math.min(90, Math.round(rawDays))) : 30;
    const rawDeptId = safeArgs.departmentId ? Number(safeArgs.departmentId) : null;
    const deptIdParam = Number.isInteger(rawDeptId) && rawDeptId > 0 ? rawDeptId : null;
    const rawProjectId = safeArgs.projectId ? Number(safeArgs.projectId) : null;
    const projectIdParam = Number.isInteger(rawProjectId) && rawProjectId > 0 ? rawProjectId : null;

    const superAdmin = isSuperAdmin(actor);
    const [visibleAll, allDepartments] = await Promise.all([
      listVisibleUsers(actor),
      listDepartments()
    ]);
    const visible = visibleAll.filter((u) => u.isActive && !isRootAdmin(u));
    const visibleProjectIds = visibleProjects.map((p) => Number(p.id));

    let scopedUsers = visible;
    let scopeLabel = superAdmin ? "全公司" : (actor.departmentName || "本部门");
    let leadershipMode = superAdmin ? "company" : "department";
    let resolvedDeptId = deptIdParam || (!superAdmin && actor.departmentId ? Number(actor.departmentId) : null);

    if (projectIdParam) {
      if (!(await canViewProject(actor, projectIdParam))) {
        return { summary: "无权限", data: { error: "你不是该项目组成员，无权查看该项目统计" } };
      }
      const proj = await getProjectById(projectIdParam, actor);
      if (!proj) {
        return { summary: "项目不存在", data: { error: "未找到指定的项目组" } };
      }
      scopeLabel = `项目组「${proj.name}」`;
      const memberIds = new Set((proj.members || []).map((m) => Number(m.userId)));
      const allActive = (await listUsers()).filter((u) => u.isActive && !isRootAdmin(u));
      scopedUsers = allActive.filter((u) => memberIds.has(Number(u.id)));
      leadershipMode = "department";
    } else if (deptIdParam) {
      if (!superAdmin) {
        const allowedSubtree = actor.departmentId ? await getDepartmentSubtreeIds(actor.departmentId) : new Set();
        if (!allowedSubtree.has(deptIdParam)) {
          return { summary: "无权限", data: { error: "你没有权限查看该部门的经营统计数据" } };
        }
      }
      const subtree = await getDepartmentSubtreeIds(deptIdParam);
      scopedUsers = visible.filter((u) => u.departmentId && subtree.has(Number(u.departmentId)));
      const found = allDepartments.find((d) => Number(d.id) === deptIdParam);
      if (found) scopeLabel = found.name;
      leadershipMode = "department";
    }

    const wantOverview = view === "overview" || view === "both";
    const wantLeadership = (view === "leadership" || view === "both") && !projectIdParam;

    const [overviewRaw, leadershipRaw] = await Promise.all([
      wantOverview
        ? getAnalyticsOverview({
            users: scopedUsers,
            projectId: projectIdParam,
            visibleProjectIds,
            todayKey,
            days
          })
        : Promise.resolve(null),
      wantLeadership
        ? getLeadershipDashboard({
            actor,
            mode: leadershipMode,
            todayKey,
            users: scopedUsers,
            departments: allDepartments,
            visibleProjectIds,
            scopeLabel,
            departmentId: resolvedDeptId,
            canGoBackToCompany: false
          })
        : Promise.resolve(null)
    ]);

    const resultData = { scopeLabel, view };
    const summaryParts = [];

    if (overviewRaw) {
      const weeklyTrend = rollupDailyTrendToWeeks(overviewRaw.dailyTrend || []);
      resultData.overview = {
        range: overviewRaw.range,
        summary: overviewRaw.summary,
        statusBreakdown: overviewRaw.statusBreakdown,
        priorityBreakdown: overviewRaw.priorityBreakdown,
        weeklyTrend,
        recentTrend: days <= 14 ? overviewRaw.dailyTrend : (overviewRaw.dailyTrend || []).slice(-7),
        departmentBreakdown: (overviewRaw.departmentBreakdown || []).slice(0, 15),
        projectBreakdown: (overviewRaw.projectBreakdown || []).slice(0, 12)
      };
      const rateStr = overviewRaw.summary?.periodCompletionRate !== null && overviewRaw.summary?.periodCompletionRate !== undefined
        ? `${overviewRaw.summary.periodCompletionRate}%`
        : "暂无排期";
      summaryParts.push(`近${overviewRaw.range.days}天完成率 ${rateStr}、进行中 ${overviewRaw.summary.activeTasks}、逾期 ${overviewRaw.summary.overdueTasks}、阻塞 ${overviewRaw.summary.blockedTasks}`);
    }

    if (leadershipRaw) {
      if (leadershipRaw.mode === "company") {
        resultData.leadership = {
          mode: "company",
          thisWeek: leadershipRaw.thisWeek,
          nextWeek: leadershipRaw.nextWeek,
          summary: leadershipRaw.summary,
          departments: (leadershipRaw.departments || []).slice(0, 15).map((d) => ({
            departmentId: d.departmentId,
            departmentName: d.name || "",
            leaderLabel: d.leaderLabel || "",
            membersTotal: Number(d.membersTotal || 0),
            membersActive: Number(d.membersActive || 0),
            activeTasks: Number(d.activeTasks || 0),
            monthCompletedTasks: Number(d.monthCompletedTasks || 0),
            nextWeekCount: Number(d.nextWeekCount || 0),
            highlights: (d.highlights || []).slice(0, 4)
          })),
          nextWeekMilestones: (leadershipRaw.nextWeekMilestones || []).slice(0, 10)
        };
        summaryParts.push(`驾驶舱 ${leadershipRaw.summary?.activeDepts || 0}/${leadershipRaw.summary?.totalDepts || 0} 活跃部门、下周重点节点 ${leadershipRaw.nextWeekMilestones?.length || 0} 项`);
      } else {
        resultData.leadership = {
          mode: "department",
          thisWeek: leadershipRaw.thisWeek,
          nextWeek: leadershipRaw.nextWeek,
          summary: leadershipRaw.summary,
          members: (leadershipRaw.members || []).slice(0, 25).map((m) => ({
            name: m.user?.displayName || m.user?.username || "",
            jobTitle: m.user?.jobTitle || "",
            departmentName: m.user?.departmentName || "",
            thisWeekTotal: (m.thisWeekItems || []).length,
            thisWeekDone: (m.thisWeekItems || []).filter((i) => i.done).length,
            nextWeekTotal: (m.nextWeekItems || []).length,
            highlights: (m.thisWeekItems || []).slice(0, 4).map((i) => `${i.done ? "✓" : "○"} ${i.text}`),
            nextWeekFocus: (m.nextWeekItems || []).slice(0, 3).map((i) => `${i.day} ${i.text}`),
            collabCount: (m.collabTasks || []).length
          }))
        };
        summaryParts.push(`本周团队排期完成 ${leadershipRaw.summary?.thisWeekDone || 0}/${leadershipRaw.summary?.thisWeekTotal || 0}`);
      }
    }

    return {
      summary: `${scopeLabel}经营分析：${summaryParts.join("；") || "已完成"}`,
      data: resultData
    };
  }

  // 4. Mentions & Comment Notifications
  if (name === "get_my_notifications") {
    const res = await listNotifications(actor.id, { limit: 30, offset: 0, actor });
    const onlyOpen = safeArgs.onlyOpen !== false;
    const list = (res.notifications || [])
      .filter((n) => (!onlyOpen ? true : (!n.completedAt && n.sourceType !== "mention_done")))
      .slice(0, 20)
      .map((n) => ({
        notificationId: n.id,
        sourceType: n.sourceType,
        sourceTitle: n.sourceTitle,
        sourceMeta: n.sourceMeta || "",
        actorName: n.actorUser?.displayName || n.actorUser?.username || "",
        workspaceUserId: n.workspaceUser?.id || n.workspaceUserId || null,
        workspaceOwner: n.workspaceUser?.displayName || n.workspaceUser?.username || "",
        taskId: n.sourceTaskId || "",
        day: n.sourceDay || "",
        completed: Boolean(n.completedAt),
        isRead: Boolean(n.isRead)
      }));
    return {
      summary: `${onlyOpen ? "待处理" : "近期"}协作 @ 提醒 ${list.length} 条`,
      data: { unreadCount: res.unreadCount || 0, notifications: list }
    };
  }

  // 5. Real Report Aggregator
  if (name === "draft_work_report") {
    const scope = ["personal", "department", "project"].includes(safeArgs.scope) ? safeArgs.scope : "personal";
    const mode = ["daily", "weekly", "monthly"].includes(safeArgs.mode) ? safeArgs.mode : "daily";
    const targetDay = resolveDayOrDefault(safeArgs.dayKey, todayKey);
    const targetWeekStart = resolveDayOrDefault(safeArgs.weekStart, weekStart);
    const targetWeekEnd = resolveDayOrDefault(safeArgs.weekEnd, weekEnd);
    const monthBounds = getMonthBoundsFromDay(targetDay);

    if (scope === "personal") {
      const { state } = await getStateRecord(actor.id, actor);
      const report = buildWorkReport(state, {
        mode,
        dayKey: targetDay,
        weekStart: targetWeekStart,
        weekEnd: targetWeekEnd,
        monthStart: monthBounds.monthStart,
        monthEnd: monthBounds.monthEnd,
        includeUpcoming: true,
        includeRisks: true,
        authorName: actor.displayName || actor.username
      });
      return {
        summary: `已汇总个人${mode === "daily" ? "日报" : mode === "weekly" ? "周报" : "月报"}（完成 ${report.stats.doneCount} 项）`,
        data: { scope: "personal", mode, stats: report.stats, rawReport: report.text.slice(0, 8000) }
      };
    }

    if (scope === "project") {
      const pid = Number(safeArgs.projectId || 0);
      if (!(await canViewProject(actor, pid))) {
        return { summary: "无权汇总该项目", data: { error: "你不是该项目组成员，无权汇总该项目汇报" } };
      }
      const project = await getProjectById(pid, actor);
      if (!project) return { summary: "项目不存在", data: { error: "项目组不存在" } };
      const memberSet = new Set((project.members || []).map((m) => Number(m.userId)));
      const allUsers = (await listUsers()).filter((u) => u.isActive && !isRootAdmin(u) && memberSet.has(u.id)).map((u) => presentUserForActor(actor, u));
      const report = await buildTeamReport({
        users: allUsers,
        scopeLabel: `项目组「${project.name}」`,
        projectId: project.id,
        mode,
        dayKey: targetDay,
        weekStart: targetWeekStart,
        weekEnd: targetWeekEnd,
        monthStart: monthBounds.monthStart,
        monthEnd: monthBounds.monthEnd,
        format: "chat"
      });
      return {
        summary: `已汇总项目「${project.name}」汇报（完成 ${report.stats.doneCount} 项）`,
        data: { scope: "project", mode, stats: report.stats, rawReport: report.text.slice(0, 9000) }
      };
    }

    if (!canAccessTeam) {
      return { summary: "无权限汇总部门汇报", data: { error: "仅部门负责人或管理员可汇总部门汇报" } };
    }
    let visible = await listVisibleUsers(actor);
    let scopeLabel = isSuperAdmin(actor) ? "全公司" : (actor.departmentName || "本部门");
    const deptFilter = safeArgs.departmentId ? Number(safeArgs.departmentId) : null;
    if (deptFilter && Number.isInteger(deptFilter) && deptFilter > 0) {
      const subtree = await getDepartmentSubtreeIds(deptFilter);
      visible = visible.filter((u) => u.departmentId && subtree.has(Number(u.departmentId)));
      const depts = await listDepartments();
      const found = depts.find((d) => Number(d.id) === deptFilter);
      if (found) scopeLabel = found.name;
    }
    const activeUsers = visible.filter((u) => u.isActive && !isRootAdmin(u)).map((u) => presentUserForActor(actor, u));
    const report = await buildTeamReport({
      users: activeUsers,
      scopeLabel,
      mode,
      dayKey: targetDay,
      weekStart: targetWeekStart,
      weekEnd: targetWeekEnd,
      monthStart: monthBounds.monthStart,
      monthEnd: monthBounds.monthEnd,
      format: "chat"
    });
    return {
      summary: `已汇总「${scopeLabel}」汇报（完成 ${report.stats.doneCount} 项）`,
      data: { scope: "department", scopeLabel, mode, stats: report.stats, rawReport: report.text.slice(0, 9000) }
    };
  }

  // 5b. Knowledge Base Semantic + Metadata Search (Strict ACL + Pinned Single-Doc Support)
  if (name === "search_knowledge_base") {
    const explicitDocId = safeArgs.documentId ? Number(safeArgs.documentId) : null;
    const pinnedDocId = !explicitDocId && !safeArgs.scope && !safeArgs.departmentId && ctx.pinnedKbDoc?.id
      ? Number(ctx.pinnedKbDoc.id)
      : null;
    const effectiveDocId = Number.isInteger(explicitDocId) && explicitDocId > 0
      ? explicitDocId
      : (Number.isInteger(pinnedDocId) && pinnedDocId > 0 ? pinnedDocId : null);
    const query = String(safeArgs.query || "").trim() || (effectiveDocId ? "总结核心要点" : "");
    if (!query && !effectiveDocId) {
      return { summary: "缺少知识库检索词", data: { error: "请提供具体的查询关键词或问题" } };
    }
    const allowedScopes = new Set(["all", "company", "department", "personal", "shared"]);
    const scope = allowedScopes.has(safeArgs.scope) ? safeArgs.scope : "all";
    const result = await searchKnowledgeBaseForActor(actor, {
      query,
      scope,
      departmentId: safeArgs.departmentId ? Number(safeArgs.departmentId) : null,
      documentId: effectiveDocId,
      topK: safeArgs.topK ? Number(safeArgs.topK) : 6
    });
    const hitCount = (result.hits || []).length;
    const fileCount = (result.matchedFiles || []).length;
    const sourceMap = new Map();
    for (const item of [...(result.hits || []), ...(result.matchedFiles || [])]) {
      const id = Number(item?.documentId || 0);
      if (!id || sourceMap.has(id)) continue;
      sourceMap.set(id, {
        documentId: id,
        title: item.title || "",
        fileName: item.fileName || "",
        fileExt: item.fileExt || "",
        versionNo: Math.max(1, Number(item.versionNo || 1)),
        scopeLabel: item.scopeLabel || "",
        canPreview: Boolean(item.canPreview),
        previewKind: item.previewKind || null,
        previewUrl: item.previewUrl || null,
        downloadUrl: item.downloadUrl || `/api/kb/documents/${id}/download`
      });
      if (sourceMap.size >= 8) break;
    }
    const kbSources = [...sourceMap.values()];
    return {
      summary: effectiveDocId && result.pinnedDocument?.title
        ? `已精准读取《${result.pinnedDocument.title}》${hitCount > 0 ? `（${hitCount} 段原文）` : ""}`
        : hitCount > 0
          ? `命中 ${hitCount} 条知识库原文片段`
          : (fileCount > 0 ? `匹配到 ${fileCount} 份知识库文件` : `在 ${result.totalAccessibleDocs} 份可见文档中未命中相关内容`),
      data: result,
      kbSources
    };
  }

  // ---- Write Proposal Tools (NEVER write DB directly; validate & emit Pending Proposal Card!) ----

  // 6. Propose Create Tasks / Inbox
  if (name === "propose_create_items") {
    const mode = safeArgs.mode === "inbox" ? "inbox" : "tasks";
    const rawItems = Array.isArray(safeArgs.items) ? safeArgs.items.slice(0, 12) : [];

    let targetUserId = Number(actor.id);
    let targetUserName = "";
    if (canAccessTeam && safeArgs.targetMemberName) {
      const resolved = await resolveVisibleMemberByName(actor, safeArgs.targetMemberName);
      if (!resolved.user) {
        return { summary: "目标成员校验失败", data: { error: resolved.error } };
      }
      const allowedDeptIds = await resolveAllowedDepartmentIds(actor);
      if (!canAccessUserWorkspace(actor, resolved.user, { allowedDeptIds })) {
        return { summary: "无代管权限", data: { error: `你没有权限向「${resolved.user.displayName || resolved.user.username}」的工作台写入任务` } };
      }
      if (Number(resolved.user.id) !== Number(actor.id)) {
        targetUserId = Number(resolved.user.id);
        targetUserName = resolved.user.displayName || resolved.user.username;
      }
    }

    const { state } = await getStateRecord(targetUserId, actor);
    const categories = Array.isArray(state.categories) && state.categories.length ? state.categories : ["项目推进", "日常事务", "商务行政", "临时协同"];
    const validProjectIds = new Set(visibleProjects.filter((p) => p.status === "active").map((p) => Number(p.id)));

    const normalizedItems = rawItems
      .map((item) => {
        const cleanName = normalizeMentionTextToChinese(String(item?.name || "").trim(), mentionUsers).slice(0, 100);
        if (!cleanName) return null;
        if (mode === "inbox") {
          return {
            name: cleanName,
            day: resolveDayOrDefault(item?.day, todayKey)
          };
        }
        const pid = item?.projectId && validProjectIds.has(Number(item.projectId)) ? Number(item.projectId) : null;
        const due = isValidIsoDay(item?.deadlineDate) ? String(item.deadlineDate).trim() : "";
        const dailyPlans = (Array.isArray(item?.dailyPlans) ? item.dailyPlans : [])
          .slice(0, 8)
          .map((p) => ({
            day: resolveDayOrDefault(p?.day, todayKey),
            title: normalizeMentionTextToChinese(String(p?.title || "").trim(), mentionUsers).slice(0, 100),
            content: normalizeMentionTextToChinese(String(p?.content || "").trim(), mentionUsers).slice(0, 300)
          }))
          .filter((p) => p.title);
        const checklist = (Array.isArray(item?.checklist) ? item.checklist : [])
          .map((c) => String(typeof c === "string" ? c : c?.text || "").trim().slice(0, 200))
          .filter(Boolean)
          .slice(0, 15);
        const recurrence = normalizeRecurrenceServer(item?.recurrence);
        return {
          name: cleanName,
          category: categories.includes(item?.category) ? item.category : categories[0],
          priority: VALID_PRIORITIES.has(item?.priority) ? item.priority : "中",
          projectId: pid,
          projectName: pid ? (projectMap.get(pid) || "") : "",
          deadlineDate: due,
          participants: normalizeMentionTextToChinese(String(item?.participants || "").trim(), mentionUsers).slice(0, 200),
          description: normalizeMentionTextToChinese(String(item?.description || "").trim(), mentionUsers).slice(0, 500),
          ...(checklist.length ? { checklist } : {}),
          ...(recurrence ? { recurrence } : {}),
          dailyPlans: dailyPlans.length ? dailyPlans : (recurrence ? [] : [{ day: due || todayKey, title: cleanName, content: "" }])
        };
      })
      .filter(Boolean);

    if (!normalizedItems.length) {
      return { summary: "缺少有效条目", data: { error: "items 不能为空，请提供具体任务或待办标题" } };
    }

    const targetSuffix = targetUserName ? `（写入 ${targetUserName} 的工作台）` : "";
    const proposal = {
      id: genAgentId("prop"),
      type: "create_items",
      title: (mode === "inbox" ? `添加 ${normalizedItems.length} 条今日小事` : `创建 ${normalizedItems.length} 项正式任务`) + targetSuffix,
      summary: String(safeArgs.summary || "").trim() || (targetUserName ? `确认后将写入「${targetUserName}」的工作台` : (mode === "inbox" ? "将写入今日今日小事（勾选自动进汇报）" : "将写入本人工作台与周历排期")),
      status: "pending",
      payload: {
        mode,
        ...(targetUserName ? { targetUserId, targetUserName } : {}),
        items: normalizedItems
      }
    };
    const { proposal: savedProp, reused } = pushOrReuseProposal(proposals, proposal, ctx.onProposal);
    return {
      summary: reused ? `已复用确认卡片（${savedProp.title}）` : `已生成确认卡片（${savedProp.title}）`,
      data: { status: "awaiting_user_confirmation", proposalId: savedProp.id, itemCount: normalizedItems.length, ...(reused ? { alreadyProposed: true } : {}) }
    };
  }

  // 7. Propose Workspace Updates + Checklist + Comment + Complete Notification
  if (name === "propose_update_workspace") {
    const rawOps = Array.isArray(safeArgs.operations) ? safeArgs.operations.slice(0, 15) : [];
    if (!rawOps.length) {
      return { summary: "缺少变更操作", data: { error: "operations 不能为空" } };
    }

    let targetUserId = Number(actor.id);
    let targetUserName = "";
    if (canAccessTeam && safeArgs.targetMemberName) {
      const resolved = await resolveVisibleMemberByName(actor, safeArgs.targetMemberName);
      if (!resolved.user) {
        return { summary: "目标成员校验失败", data: { error: resolved.error } };
      }
      const allowedDeptIds = await resolveAllowedDepartmentIds(actor);
      if (!canAccessUserWorkspace(actor, resolved.user, { allowedDeptIds })) {
        return { summary: "无代管权限", data: { error: `你没有权限修改「${resolved.user.displayName || resolved.user.username}」的工作台` } };
      }
      if (Number(resolved.user.id) !== Number(actor.id)) {
        targetUserId = Number(resolved.user.id);
        targetUserName = resolved.user.displayName || resolved.user.username;
      }
    }

    const { state } = await getStateRecord(targetUserId, actor);
    const categories = Array.isArray(state.categories) && state.categories.length ? state.categories : ["项目推进", "日常事务", "商务行政", "临时协同"];
    const validProjectIds = new Set(visibleProjects.filter((p) => p.status === "active").map((p) => Number(p.id)));
    const taskById = new Map((state.tasks || []).map((t) => [String(t.id), t]));
    const inboxById = new Map((state.inbox || []).map((i) => [String(i.id), i]));

    const validatedOps = [];
    const invalidErrors = [];

    for (const opItem of rawOps) {
      const op = String(opItem?.op || "");

      if (op === "complete_notification") {
        const nid = Number(opItem.notificationId || 0);
        if (!Number.isInteger(nid) || nid <= 0) {
          invalidErrors.push("complete_notification 缺少有效 notificationId");
          continue;
        }
        validatedOps.push({
          op,
          notificationId: nid,
          title: String(opItem.title || "").trim().slice(0, 100),
          label: `标记协作 @ 提醒已处理${opItem.title ? `：${String(opItem.title).trim().slice(0, 60)}` : ` (#${nid})`}`
        });
        continue;
      }

      if (op === "add_comment") {
        const cTaskId = String(opItem.taskId || "").trim();
        const cWsId = opItem.workspaceUserId ? Number(opItem.workspaceUserId) : targetUserId;
        const cText = normalizeMentionTextToChinese(String(opItem.content || "").trim(), mentionUsers).slice(0, 2000);
        if (!cTaskId || !cText) {
          invalidErrors.push("add_comment 缺少 taskId 或评论正文 content");
          continue;
        }
        try {
          const access = await verifyCollabTaskAccess(actor, cWsId, cTaskId);
          validatedOps.push({
            op,
            taskId: access.task.id,
            workspaceUserId: access.workspaceUser.id,
            taskName: access.task.name,
            content: cText,
            label: `评论「${access.task.name}」：${cText.slice(0, 60)}${cText.length > 60 ? "…" : ""}`
          });
        } catch (err) {
          invalidErrors.push(err?.message || `无权评论任务 ${cTaskId}`);
        }
        continue;
      }

      if (op === "toggle_inbox_done") {
        const foundInbox = opItem.inboxId
          ? inboxById.get(String(opItem.inboxId))
          : (state.inbox || []).find((i) => opItem.title && String(i.text || "").includes(String(opItem.title).trim()));
        if (!foundInbox) {
          invalidErrors.push(`未找到今日小事（${opItem.inboxId || opItem.title || "未指定"}）`);
          continue;
        }
        const nextDone = typeof opItem.done === "boolean" ? opItem.done : !foundInbox.done;
        validatedOps.push({
          op,
          inboxId: foundInbox.id,
          title: foundInbox.text,
          done: nextDone,
          label: `${nextDone ? "勾选完成" : "取消完成"}今日小事：${foundInbox.text}`
        });
        continue;
      }

      const task = taskById.get(String(opItem?.taskId || ""));
      if (!task) {
        invalidErrors.push(`未找到 taskId=${opItem?.taskId || ""}，请先调用 query_workspace 获取真实 taskId`);
        continue;
      }

      if (op === "add_daily_plan") {
        const day = resolveDayOrDefault(opItem.day, todayKey);
        const title = normalizeMentionTextToChinese(String(opItem.title || task.name).trim(), mentionUsers).slice(0, 100);
        const reason = String(opItem.reason || "").trim().slice(0, 60);
        validatedOps.push({
          op,
          taskId: task.id,
          taskName: task.name,
          day,
          title,
          content: String(opItem.content || "").trim().slice(0, 200),
          reason,
          label: `排入 ${day}：${title}（${task.name}）`
        });
      } else if (op === "reschedule_plan") {
        const fromDay = resolveDayOrDefault(opItem.fromDay, todayKey);
        const toDay = resolveDayOrDefault(opItem.toDay, shiftIsoDay(todayKey, 1));
        const title = String(opItem.title || "").trim().slice(0, 100);
        validatedOps.push({
          op,
          taskId: task.id,
          taskName: task.name,
          fromDay,
          toDay,
          title,
          label: `顺延/改期：${task.name}${title ? `「${title}」` : ""}（${fromDay} → ${toDay}）`
        });
      } else if (op === "cancel_plan") {
        const day = resolveDayOrDefault(opItem.day, todayKey);
        const dayItems = getCellItems(task, day) || [];
        const needle = String(opItem.title || "").trim();
        const matched = needle
          ? dayItems.find((it) => (it.title || it.content || "").includes(needle))
          : dayItems[0];
        if (!matched) {
          invalidErrors.push(`任务「${task.name}」在 ${day} 未找到可取消的排期${needle ? `「${needle}」` : ""}`);
          continue;
        }
        const matchedTitle = (matched.title || matched.content || task.name).slice(0, 100);
        const reason = String(opItem.reason || "").trim().slice(0, 60);
        validatedOps.push({
          op,
          taskId: task.id,
          taskName: task.name,
          day,
          title: matchedTitle,
          ...(reason ? { reason } : {}),
          label: `取消排期：${task.name} · ${matchedTitle}（${day}）`
        });
      } else if (op === "add_link") {
        const safeUrl = sanitizeSafeLinkUrl(opItem.linkUrl || opItem.url || "");
        if (!safeUrl) {
          invalidErrors.push(`任务「${task.name}」添加的链接地址无效，必须为合法的 http:// 或 https:// 网址`);
          continue;
        }
        const linkTitle = String(opItem.linkTitle || opItem.title || "").trim().slice(0, 200) || safeUrl;
        validatedOps.push({
          op,
          taskId: task.id,
          taskName: task.name,
          linkTitle,
          linkUrl: safeUrl,
          label: `挂载链接至「${task.name}」：${linkTitle}`
        });
      } else if (op === "toggle_plan_done") {
        const day = resolveDayOrDefault(opItem.day, todayKey);
        const title = String(opItem.title || "").trim().slice(0, 100);
        const done = typeof opItem.done === "boolean" ? opItem.done : true;
        validatedOps.push({
          op,
          taskId: task.id,
          taskName: task.name,
          day,
          title,
          done,
          label: `${done ? "标记完成" : "恢复待办"}：${task.name}${title ? ` · ${title}` : ""}（${day}）`
        });
      } else if (op === "update_task") {
        const changes = [];
        const cleanOp = { op, taskId: task.id, taskName: task.name };
        if (opItem.status && VALID_STATUSES.has(opItem.status)) {
          cleanOp.status = opItem.status;
          changes.push(`状态→${opItem.status}`);
        }
        if (opItem.priority && VALID_PRIORITIES.has(opItem.priority)) {
          cleanOp.priority = opItem.priority;
          changes.push(`优先级→${opItem.priority}`);
        }
        if (opItem.category && categories.includes(opItem.category)) {
          cleanOp.category = opItem.category;
          changes.push(`分类→${opItem.category}`);
        }
        if (opItem.projectId !== undefined) {
          if (opItem.projectId === null) {
            cleanOp.projectId = null;
            changes.push("取消项目关联");
          } else if (validProjectIds.has(Number(opItem.projectId))) {
            cleanOp.projectId = Number(opItem.projectId);
            changes.push(`关联项目→${projectMap.get(Number(opItem.projectId)) || opItem.projectId}`);
          }
        }
        if (opItem.participants !== undefined) {
          cleanOp.participants = normalizeMentionTextToChinese(String(opItem.participants || "").trim(), mentionUsers).slice(0, 200);
          changes.push(cleanOp.participants ? `协作者→${cleanOp.participants}` : "清空协作者");
        }
        if (opItem.description !== undefined) {
          cleanOp.description = normalizeMentionTextToChinese(String(opItem.description || "").trim(), mentionUsers).slice(0, 2000);
          changes.push("更新任务说明");
        }
        if (opItem.deadlineDate !== undefined) {
          const due = String(opItem.deadlineDate || "").trim();
          if (due === "" || isValidIsoDay(due)) {
            cleanOp.deadlineDate = due;
            changes.push(due ? `截止日→${due}` : "清除截止日");
          }
        }
        if (typeof opItem.blocked === "boolean") {
          cleanOp.blocked = opItem.blocked;
          cleanOp.blockerReason = String(opItem.blockerReason || "").trim().slice(0, 200);
          changes.push(opItem.blocked ? `标记阻塞${cleanOp.blockerReason ? `（${cleanOp.blockerReason}）` : ""}` : "解除阻塞");
        }
        if (!changes.length) {
          invalidErrors.push(`任务「${task.name}」未提供有效修改字段`);
          continue;
        }
        cleanOp.label = `更新任务「${task.name}」：${changes.join("，")}`;
        validatedOps.push(cleanOp);
      } else if (op === "update_checklist") {
        const checklistAdd = (Array.isArray(opItem.checklistAdd) ? opItem.checklistAdd : [])
          .map((s) => String(s || "").trim().slice(0, 200))
          .filter(Boolean)
          .slice(0, 15);
        const checklistToggle = (Array.isArray(opItem.checklistToggle) ? opItem.checklistToggle : [])
          .filter((x) => x && String(x.text || "").trim())
          .map((x) => ({ text: String(x.text).trim().slice(0, 200), done: Boolean(x.done) }))
          .slice(0, 15);
        if (!checklistAdd.length && !checklistToggle.length) {
          invalidErrors.push(`任务「${task.name}」未提供要更新的清单条目`);
          continue;
        }
        const parts = [];
        if (checklistToggle.length) parts.push(`勾选状态调整 ${checklistToggle.length} 条`);
        if (checklistAdd.length) parts.push(`新增 ${checklistAdd.length} 条`);
        validatedOps.push({
          op,
          taskId: task.id,
          taskName: task.name,
          ...(checklistAdd.length ? { checklistAdd } : {}),
          ...(checklistToggle.length ? { checklistToggle } : {}),
          label: `更新「${task.name}」检查清单：${parts.join("，")}`
        });
      } else if (op === "archive_task") {
        validatedOps.push({
          op,
          taskId: task.id,
          taskName: task.name,
          label: `完结并归档任务：${task.name}`
        });
      }
    }

    if (!validatedOps.length) {
      return {
        summary: "变更校验未通过",
        data: { error: invalidErrors.join("；") || "未找到可执行的工作台变更项" }
      };
    }

    const targetSuffix = targetUserName ? `（目标：${targetUserName}的工作台）` : "";
    const proposal = {
      id: genAgentId("prop"),
      type: "update_workspace",
      title: (String(safeArgs.summary || "").trim() || `工作台变更（${validatedOps.length} 项）`) + targetSuffix,
      summary: targetUserName
        ? `确认后将更新「${targetUserName}」的工作台，并自动保留历史快照`
        : "确认后立即执行，工作台变更自动保留历史快照支持撤销",
      status: "pending",
      payload: {
        ...(targetUserName ? { targetUserId, targetUserName } : {}),
        operations: validatedOps
      }
    };
    const { proposal: savedProp, reused } = pushOrReuseProposal(proposals, proposal, ctx.onProposal);
    return {
      summary: reused ? `已复用变更确认卡片（${validatedOps.length} 项）` : `已生成变更确认卡片（${validatedOps.length} 项）`,
      data: {
        status: "awaiting_user_confirmation",
        proposalId: savedProp.id,
        operationCount: validatedOps.length,
        ...(reused ? { alreadyProposed: true } : {}),
        ...(invalidErrors.length ? { skippedWarnings: invalidErrors } : {})
      }
    };
  }

  // 8. Propose Push DingTalk Report
  if (name === "propose_push_dingtalk") {
    const webhookId = Number(safeArgs.webhookId || 0);
    const webhooks = (await listManageableWebhooks(actor)).filter((w) => w.isEnabled);
    const target = webhooks.find((w) => Number(w.id) === webhookId);
    if (!target) {
      return {
        summary: "未找到可用钉钉机器人",
        data: { error: `目标 webhookId=${webhookId} 不存在或无权限，当前可用机器人：${JSON.stringify(webhooks.map((w) => ({ id: w.id, name: w.name })))}` }
      };
    }
    const title = normalizeAiText(String(safeArgs.title || "工作汇报"), { stripMarkdown: true }).slice(0, 120) || "工作汇报";
    const text = normalizeAiText(String(safeArgs.text || ""), { stripMarkdown: true }).slice(0, 8000);
    if (!text) {
      return { summary: "汇报正文为空", data: { error: "推送正文 text 不能为空" } };
    }

    const proposal = {
      id: genAgentId("prop"),
      type: "push_dingtalk",
      title: `推送钉钉群：${target.name}`,
      summary: `确认后将立即发送至「${target.name}」`,
      status: "pending",
      payload: {
        webhookId: target.id,
        webhookName: target.name,
        scopeType: target.scopeType,
        title,
        text
      }
    };
    const { proposal: savedProp, reused } = pushOrReuseProposal(proposals, proposal, ctx.onProposal);
    return {
      summary: reused ? `已复用钉钉推送确认卡片（${target.name}）` : `已生成钉钉推送确认卡片（${target.name}）`,
      data: { status: "awaiting_user_confirmation", proposalId: savedProp.id, webhookName: target.name, ...(reused ? { alreadyProposed: true } : {}) }
    };
  }

  return { summary: "未知工具", data: { error: `未知工具：${name}` } };
}

// ---- OpenAI-Compatible Streaming Chunk Merger (exported for unit tests) ----

export function createStreamRoundAccumulator() {
  const toolCallsByIdx = new Map();
  let content = "";
  let finishReason = "";
  let usage = { promptTokens: 0, completionTokens: 0 };

  return {
    feedEventData(dataStr, onTextDelta) {
      const trimmed = String(dataStr || "").trim();
      if (!trimmed || trimmed === "[DONE]") return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (parsed?.usage) {
        usage = {
          promptTokens: Number(parsed.usage.prompt_tokens || usage.promptTokens || 0),
          completionTokens: Number(parsed.usage.completion_tokens || usage.completionTokens || 0)
        };
      }
      const choice = parsed?.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};
      if (typeof delta.content === "string" && delta.content) {
        content += delta.content;
        onTextDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = Number.isInteger(tc?.index) ? tc.index : 0;
          if (!toolCallsByIdx.has(idx)) {
            toolCallsByIdx.set(idx, {
              id: tc?.id || `call_${idx}_${crypto.randomBytes(3).toString("hex")}`,
              type: "function",
              function: { name: "", arguments: "" }
            });
          }
          const entry = toolCallsByIdx.get(idx);
          if (tc?.id) entry.id = tc.id;
          if (tc?.function?.name) entry.function.name += tc.function.name;
          if (tc?.function?.arguments) entry.function.arguments += tc.function.arguments;
        }
      }
    },
    result() {
      const toolCalls = [...toolCallsByIdx.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, tc]) => tc)
        .filter((tc) => tc.function.name);
      return { content, toolCalls, finishReason, usage };
    }
  };
}

async function streamOneLlmRoundOnce({ baseUrl, apiKey, model, messages, tools, parentSignal, onTextDelta }) {
  const isDashScope = /dashscope\.aliyuncs\.com/i.test(String(baseUrl || ""));
  const attemptController = new AbortController();
  let timedOutReason = "";
  let receivedFirstChunk = false;
  let emittedAnyDelta = false;

  const onParentAbort = () => attemptController.abort();
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const firstByteTimer = setTimeout(() => {
    if (!receivedFirstChunk) {
      timedOutReason = "first_byte_timeout";
      attemptController.abort();
    }
  }, AGENT_FIRST_BYTE_TIMEOUT_MS);
  const totalTimer = setTimeout(() => {
    timedOutReason = "round_timeout";
    attemptController.abort();
  }, AGENT_ROUND_TIMEOUT_MS);

  async function doFetch({ withStreamOptions, withDisableThinking }) {
    const body = {
      model,
      temperature: 0.25,
      max_tokens: 2200,
      stream: true,
      messages,
      ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
      ...(withStreamOptions ? { stream_options: { include_usage: true } } : {}),
      ...(withDisableThinking ? { enable_thinking: false } : {})
    };
    return fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: attemptController.signal
    });
  }

  try {
    let response = await doFetch({ withStreamOptions: true, withDisableThinking: isDashScope });
    if (response.status === 400) {
      const errText = await response.text().catch(() => "");
      if (/stream_options|enable_thinking|unknown|unsupported|invalid/i.test(errText)) {
        response = await doFetch({ withStreamOptions: false, withDisableThinking: false });
      } else {
        throw Object.assign(new Error("AI 接口请求参数异常（HTTP 400）"), { code: "AI_UPSTREAM_ERROR" });
      }
    }

    if (!response.ok) {
      const clientHint = response.status === 401 || response.status === 403
        ? "模型 API Key 无效或权限不足，请在设置中心核对"
        : response.status === 429
          ? "上游模型调用频率受限，请稍后重试"
          : `AI 模型服务暂时不可用（HTTP ${response.status}）`;
      const isTransientHttp = response.status === 429 || response.status >= 500;
      throw Object.assign(new Error(clientHint), {
        code: "AI_UPSTREAM_ERROR",
        httpStatus: response.status,
        reason: `http_${response.status}`,
        retryable: isTransientHttp && !emittedAnyDelta
      });
    }

    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("text/event-stream") || !response.body) {
      receivedFirstChunk = true;
      clearTimeout(firstByteTimer);
      const json = await response.json().catch(() => ({}));
      const msg = json?.choices?.[0]?.message || {};
      const text = typeof msg.content === "string" ? msg.content : "";
      if (text) {
        emittedAnyDelta = true;
        onTextDelta?.(text);
      }
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      return {
        content: text,
        toolCalls,
        finishReason: json?.choices?.[0]?.finish_reason || "",
        usage: {
          promptTokens: Number(json?.usage?.prompt_tokens || 0),
          completionTokens: Number(json?.usage?.completion_tokens || 0)
        }
      };
    }

    const acc = createStreamRoundAccumulator();
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const handleDelta = (chunk) => {
      emittedAnyDelta = true;
      onTextDelta?.(chunk);
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!receivedFirstChunk) {
          receivedFirstChunk = true;
          clearTimeout(firstByteTimer);
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          acc.feedEventData(trimmed.slice(5), handleDelta);
        }
      }
      if (buffer.trim().startsWith("data:")) {
        acc.feedEventData(buffer.trim().slice(5), handleDelta);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }

    return acc.result();
  } catch (err) {
    if (parentSignal?.aborted) throw err;
    if (timedOutReason) {
      throw Object.assign(
        new Error("AI 模型响应超时，请稍后点击重试"),
        { code: "AI_UPSTREAM_TIMEOUT", retryable: !emittedAnyDelta, reason: timedOutReason }
      );
    }
    if (err?.code === "AI_UPSTREAM_ERROR") throw err;
    console.warn("[agent] upstream stream error:", err?.cause?.code || err?.name || "", err?.message || err);
    throw Object.assign(
      new Error("上游 AI 服务连接波动，请点击重试"),
      { code: "AI_UPSTREAM_ERROR", retryable: !emittedAnyDelta }
    );
  } finally {
    clearTimeout(firstByteTimer);
    clearTimeout(totalTimer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

async function streamOneLlmRound({ baseUrl, apiKey, model, fallbackModel = "", messages, tools, signal, onTextDelta }) {
  const hasFallback = Boolean(fallbackModel && fallbackModel !== model);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const targetModel = attempt === 1 && hasFallback ? fallbackModel : model;
    try {
      const res = await streamOneLlmRoundOnce({
        baseUrl,
        apiKey,
        model: targetModel,
        messages,
        tools,
        parentSignal: signal,
        onTextDelta
      });
      return {
        ...res,
        usedModel: targetModel,
        usedFallback: attempt === 1 && hasFallback
      };
    } catch (err) {
      if (signal?.aborted || attempt >= 1 || !err?.retryable) {
        throw err;
      }
      const nextModel = hasFallback ? fallbackModel : model;
      console.warn(`[agent] retrying stalled/transient LLM round (attempt=${attempt + 1}, from=${targetModel}, to=${nextModel}, reason=${err.reason || err.code})`);
    }
  }
  throw Object.assign(new Error("AI 模型响应超时，请稍后重试"), { code: "AI_UPSTREAM_ERROR" });
}

// ---- Conversation Persistence ----

export async function listAgentConversations(actor, limit = 25) {
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT id, title, created_at, updated_at
       FROM ai_conversations
      WHERE user_id = ?
      ORDER BY updated_at DESC
      LIMIT ?`,
    [actor.id, Math.max(1, Math.min(50, Number(limit) || 25))]
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title || "新会话",
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null
  }));
}

export async function getAgentConversation(actor, conversationId) {
  const cleanId = String(conversationId || "").trim();
  if (!cleanId) return null;
  const pool = getDbPool();
  const [convRows] = await pool.query(
    "SELECT id, title, created_at, updated_at FROM ai_conversations WHERE id = ? AND user_id = ? LIMIT 1",
    [cleanId, actor.id]
  );
  if (!convRows.length) return null;
  const [msgRows] = await pool.query(
    `SELECT id, role, content, tool_steps_json, proposals_json, model, created_at
       FROM ai_messages
      WHERE conversation_id = ? AND user_id = ?
      ORDER BY id ASC
      LIMIT 80`,
    [cleanId, actor.id]
  );
  return {
    id: convRows[0].id,
    title: convRows[0].title || "新会话",
    createdAt: convRows[0].created_at ? new Date(convRows[0].created_at).toISOString() : null,
    updatedAt: convRows[0].updated_at ? new Date(convRows[0].updated_at).toISOString() : null,
    messages: msgRows.map((m) => ({
      id: Number(m.id),
      role: m.role,
      content: m.content || "",
      toolSteps: safeParseJson(m.tool_steps_json, []),
      proposals: safeParseJson(m.proposals_json, []),
      model: m.model || "",
      createdAt: m.created_at ? new Date(m.created_at).toISOString() : null
    }))
  };
}

export async function deleteAgentConversation(actor, conversationId) {
  const cleanId = String(conversationId || "").trim();
  if (!cleanId) return false;
  const pool = getDbPool();
  const [result] = await pool.query(
    "DELETE FROM ai_conversations WHERE id = ? AND user_id = ?",
    [cleanId, actor.id]
  );
  return result.affectedRows > 0;
}

export async function renameAgentConversation(actor, conversationId, title) {
  const cleanId = String(conversationId || "").trim();
  const cleanTitle = String(title || "").replace(/[\r\n]+/g, " ").trim().slice(0, 100);
  if (!cleanId) {
    throw Object.assign(new Error("会话 ID 无效"), { code: "INVALID_INPUT" });
  }
  if (!cleanTitle) {
    throw Object.assign(new Error("请输入有效的会话标题"), { code: "INVALID_INPUT" });
  }
  const pool = getDbPool();
  const [result] = await pool.query(
    "UPDATE ai_conversations SET title = ? WHERE id = ? AND user_id = ?",
    [cleanTitle, cleanId, actor.id]
  );
  if (result.affectedRows === 0) {
    throw Object.assign(new Error("会话不存在"), { code: "NOT_FOUND" });
  }
  return { id: cleanId, title: cleanTitle };
}

function sanitizeAgentAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || !rawAttachments.length) return [];
  const items = rawAttachments
    .filter((item) => item && typeof item === "object" && String(item.text || "").trim())
    .slice(0, 3);
  if (!items.length) return [];
  const totalBudget = 16000;
  const perFileBudget = Math.floor(totalBudget / items.length);
  return items.map((item, idx) => {
    const fileName = String(item.fileName || `附件${idx + 1}`).replace(/[\r\n]+/g, " ").trim().slice(0, 120) || `附件${idx + 1}`;
    const rawText = String(item.text || "").trim();
    const text = rawText.length > perFileBudget
      ? `${rawText.slice(0, perFileBudget)}\n…（后续内容已截断）`
      : rawText;
    return { fileName, text, charCount: text.length };
  });
}

// ---- Main Streaming Agent Entrypoint ----

export async function runAgentChatStream({
  actor,
  conversationId = "",
  message = "",
  context = {},
  regenerate = false,
  signal,
  emit
}) {
  const attachments = sanitizeAgentAttachments(context?.attachments);
  const rawInputMsg = String(message || "").trim();
  let cleanMsg = rawInputMsg;
  if (!cleanMsg && attachments.length) {
    cleanMsg = "请先帮我总结附件的核心要点，并列出需要重点跟进的事项。";
  }
  if (!regenerate && (!cleanMsg || cleanMsg.length > 8000)) {
    throw Object.assign(new Error("请输入问题或需求（不超过 8000 字）"), { code: "INVALID_INPUT" });
  }
  if (cleanMsg.length > 8000) {
    throw Object.assign(new Error("问题内容不能超过 8000 字"), { code: "INVALID_INPUT" });
  }

  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured || !cfg.enabled) {
    throw Object.assign(new Error("AI 服务尚未配置或已关闭，请联系超级管理员在「设置 → AI 助手配置」填入 API Key"), { code: "AI_NOT_CONFIGURED" });
  }
  const safeBaseUrl = await validateSafeAiBaseUrl(cfg.baseUrl, { resolveDns: cfg.provider === "custom" });
  const routed = resolveModelForTier(cfg, "primary");

  const inFlight = activeAgentStreamsByUser.get(actor.id) || 0;
  if (inFlight >= MAX_CONCURRENT_AGENT_STREAMS) {
    throw Object.assign(new Error("你当前有正在进行中的智能体对话，请等待当前回复完成或先停止生成"), { code: "AI_RATE_LIMITED" });
  }
  activeAgentStreamsByUser.set(actor.id, inFlight + 1);

  try {
    const pool = getDbPool();
    let convId = String(conversationId || "").trim();
    let convTitle = "";
    let historyMessages = [];
    let reusedExistingUserRow = false;

    if (convId) {
      const existing = await getAgentConversation(actor, convId);
      if (existing) {
        convTitle = existing.title;
        const allExisting = [...existing.messages];
        if (regenerate && allExisting.length) {
          const lastMsg = allExisting[allExisting.length - 1];
          if (lastMsg.role === "assistant") {
            await pool.query(
              "DELETE FROM ai_messages WHERE id = ? AND conversation_id = ? AND user_id = ?",
              [lastMsg.id, convId, actor.id]
            );
            allExisting.pop();
          }
          const trailingUser = allExisting[allExisting.length - 1];
          if (trailingUser && trailingUser.role === "user") {
            reusedExistingUserRow = true;
            if (!cleanMsg) cleanMsg = String(trailingUser.content || "").trim();
            allExisting.pop();
          }
        }
        historyMessages = allExisting.slice(-MAX_HISTORY_MESSAGES);
      } else {
        convId = "";
      }
    }

    if (!cleanMsg) {
      throw Object.assign(new Error("没有可重新生成的用户消息"), { code: "INVALID_INPUT" });
    }

    const attachmentHeader = attachments.length
      ? `【临时附件：${attachments.map((a) => a.fileName).join("、")}】`
      : "";
    const storedUserContent = attachmentHeader && !cleanMsg.startsWith("【临时附件：")
      ? `${attachmentHeader}\n${cleanMsg}`
      : cleanMsg;

    if (!convId) {
      convId = genAgentId("conv");
      convTitle = cleanMsg.replace(/\s+/g, " ").slice(0, 34) || "新会话";
      await pool.query(
        "INSERT INTO ai_conversations (id, user_id, title) VALUES (?, ?, ?)",
        [convId, actor.id, convTitle]
      );
    }

    if (!reusedExistingUserRow) {
      await pool.query(
        "INSERT INTO ai_messages (conversation_id, user_id, role, content) VALUES (?, ?, 'user', ?)",
        [convId, actor.id, storedUserContent]
      );
    }
    await pool.query("UPDATE ai_conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", [convId]);

    emit("session", { conversationId: convId, title: convTitle, model: routed.model });

    const clock = getBeijingClock();
    const todayKey = isValidIsoDay(context?.todayKey) ? context.todayKey : clock.dateStr;
    const { weekStart, weekEnd } = getWeekBoundsFromDay(todayKey);
    const weekdayName = ["日", "一", "二", "三", "四", "五", "六"][clock.dow % 7] || "";
    const canAccessTeam = canAccessTeamOverview(actor);

    const [stateRec, visibleProjects, allUsers, allDepartments, webhooks] = await Promise.all([
      getStateRecord(actor.id, actor),
      listVisibleProjects(actor),
      listUsers(),
      canAccessTeam ? listDepartments() : Promise.resolve([]),
      listManageableWebhooks(actor).catch(() => [])
    ]);
    const mentionUsers = allUsers.filter((u) => u.isActive && !isRootAdmin(u)).map((u) => presentUserForActor(actor, u));
    const enabledWebhooks = (webhooks || []).filter((w) => w.isEnabled);

    let visibleDepartments = [];
    if (canAccessTeam) {
      if (isSuperAdmin(actor)) {
        visibleDepartments = allDepartments;
      } else if (actor.departmentId) {
        const subtree = await getDepartmentSubtreeIds(actor.departmentId);
        visibleDepartments = allDepartments.filter((d) => subtree.has(Number(d.id)));
      }
    }

    const rawPinnedDoc = context?.pinnedKbDoc && Number(context.pinnedKbDoc.id) > 0
      ? {
          id: Number(context.pinnedKbDoc.id),
          title: String(context.pinnedKbDoc.title || "").trim().slice(0, 200),
          fileName: String(context.pinnedKbDoc.fileName || "").trim().slice(0, 200),
          scopeLabel: String(context.pinnedKbDoc.scopeLabel || "").trim().slice(0, 80)
        }
      : null;

    const systemPrompt = buildAgentSystemPrompt({
      actor,
      todayKey,
      weekdayName,
      hhmm: clock.hhmm,
      weekStart,
      weekEnd,
      currentView: context?.currentView || "today",
      selectedProjectId: context?.selectedProjectId ? Number(context.selectedProjectId) : null,
      selectedProjectName: String(context?.selectedProjectName || "").slice(0, 80),
      activeTaskId: String(context?.activeTaskId || "").slice(0, 64),
      activeTaskName: String(context?.activeTaskName || "").slice(0, 100),
      pinnedKbDoc: rawPinnedDoc,
      isWideMode: Boolean(context?.isWideMode),
      hasAttachments: attachments.length > 0,
      isImpersonating: Boolean(context?.isImpersonating),
      workspaceUserName: String(context?.workspaceUserName || "").slice(0, 40),
      categories: stateRec.state?.categories || [],
      activeProjects: visibleProjects.filter((p) => p.status === "active"),
      visibleDepartments,
      manageableWebhooks: enabledWebhooks,
      canAccessTeam
    });

    const llmUserContent = attachments.length
      ? `${cleanMsg}\n\n---\n以下是用户本轮附加的临时参考文件内容（仅用于本次分析，未存入知识库）：\n${attachments
          .map((a, idx) => `【附件 ${idx + 1}：${a.fileName}】\n${a.text}`)
          .join("\n\n")}`
      : cleanMsg;

    const tools = buildAgentToolDefinitions({ canAccessTeam });
    const llmMessages = [
      { role: "system", content: systemPrompt },
      ...historyMessages.map((m) => {
        if (m.role === "assistant" && Array.isArray(m.proposals) && m.proposals.length) {
          const statusZh = (st) => (st === "applied" ? "已确认执行" : st === "rejected" ? "用户已取消" : "待确认");
          const propNotes = m.proposals.map((p) => `（先前卡片「${p.title}」：${statusZh(p.status)}）`).join(" ");
          return { role: "assistant", content: `${m.content || ""}\n${propNotes}`.trim() };
        }
        return { role: m.role === "assistant" ? "assistant" : "user", content: m.content || "" };
      }),
      { role: "user", content: llmUserContent }
    ];

    const toolSteps = [];
    const proposals = [];
    const startedAt = Date.now();
    let finalAssistantText = "";
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let activeModel = routed.model;
    let anyRoundUsedFallback = false;

    const runOneToolCall = async (tc) => {
      const toolName = tc.function?.name || "";
      const label = TOOL_LABELS[toolName] || toolName;
      const stepId = tc.id || genAgentId("step");
      const stepStarted = Date.now();
      emit("tool_start", { id: stepId, tool: toolName, label });

      let parsedArgs = {};
      try {
        parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedArgs = {};
      }

      let toolOut;
      let ok = true;
      try {
        toolOut = await executeAgentTool(toolName, parsedArgs, {
          actor,
          todayKey,
          weekStart,
          weekEnd,
          canAccessTeam,
          pinnedKbDoc: rawPinnedDoc,
          proposals,
          mentionUsers,
          visibleProjects,
          onProposal: (prop) => emit("proposal", { proposal: prop })
        });
        if (toolOut?.data?.error) ok = false;
      } catch (err) {
        ok = false;
        toolOut = { summary: "工具调用异常", data: { error: err?.message || "工具执行失败" } };
      }

      const stepRecord = {
        id: stepId,
        tool: toolName,
        label,
        summary: toolOut?.summary || (ok ? "完成" : "失败"),
        ok,
        durationMs: Date.now() - stepStarted,
        ...(Array.isArray(toolOut?.kbSources) && toolOut.kbSources.length ? { kbSources: toolOut.kbSources } : {})
      };
      emit("tool_end", stepRecord);
      return { tc, stepRecord, toolOut };
    };

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        if (signal?.aborted) break;

        const roundRes = await streamOneLlmRound({
          baseUrl: safeBaseUrl,
          apiKey: cfg.apiKey,
          model: routed.model,
          fallbackModel: routed.fallbackModel,
          messages: llmMessages,
          tools: round === MAX_TOOL_ROUNDS - 1 ? [] : tools,
          signal,
          onTextDelta: (chunk) => {
            emit("delta", { text: chunk });
          }
        });

        if (roundRes.usedModel) activeModel = roundRes.usedModel;
        if (roundRes.usedFallback) anyRoundUsedFallback = true;
        totalPromptTokens += roundRes.usage?.promptTokens || 0;
        totalCompletionTokens += roundRes.usage?.completionTokens || 0;

        if (roundRes.content) {
          finalAssistantText += roundRes.content;
        }

        if (!roundRes.toolCalls.length) {
          break;
        }

        llmMessages.push({
          role: "assistant",
          content: roundRes.content || null,
          tool_calls: roundRes.toolCalls
        });

        // Execute independent read-only tool calls concurrently, then any write-proposal calls sequentially,
        // while keeping tool_call results strictly ordered to match roundRes.toolCalls.
        const indexedCalls = roundRes.toolCalls.map((tc, index) => ({
          tc,
          index,
          isReadOnly: READ_ONLY_AGENT_TOOLS.has(tc.function?.name || "")
        }));
        const resultsByIndex = new Array(indexedCalls.length);
        const readOnlyCalls = indexedCalls.filter((item) => item.isReadOnly);
        const sequentialCalls = indexedCalls.filter((item) => !item.isReadOnly);

        if (readOnlyCalls.length > 1) {
          const parallelResults = await Promise.all(
            readOnlyCalls.map(async (item) => ({
              index: item.index,
              result: await runOneToolCall(item.tc)
            }))
          );
          for (const entry of parallelResults) {
            resultsByIndex[entry.index] = entry.result;
          }
        } else if (readOnlyCalls.length === 1 && !signal?.aborted) {
          resultsByIndex[readOnlyCalls[0].index] = await runOneToolCall(readOnlyCalls[0].tc);
        }

        for (const item of sequentialCalls) {
          if (signal?.aborted) break;
          resultsByIndex[item.index] = await runOneToolCall(item.tc);
        }

        for (const res of resultsByIndex) {
          if (!res) continue;
          toolSteps.push(res.stepRecord);
          llmMessages.push({
            role: "tool",
            tool_call_id: res.tc.id,
            content: JSON.stringify(res.toolOut?.data ?? {})
          });
        }

        if (finalAssistantText && !finalAssistantText.endsWith("\n")) {
          finalAssistantText += "\n\n";
          emit("delta", { text: "\n\n" });
        }
      }

      if (signal?.aborted) return;

      if (!finalAssistantText.trim() && proposals.length) {
        finalAssistantText = "已为你整理好操作方案，请核对下方卡片并点击「确认执行」。";
        emit("delta", { text: finalAssistantText });
      } else if (!finalAssistantText.trim()) {
        finalAssistantText = "已完成查询，但未能整理出完整答复，请换一种更具体的说法再试一次。";
        emit("delta", { text: finalAssistantText });
      }

      const [insertRes] = await pool.query(
        `INSERT INTO ai_messages (conversation_id, user_id, role, content, tool_steps_json, proposals_json, model)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?)`,
        [
          convId,
          actor.id,
          finalAssistantText.trim(),
          toolSteps.length ? JSON.stringify(toolSteps) : null,
          proposals.length ? JSON.stringify(proposals) : null,
          activeModel
        ]
      );
      await pool.query("UPDATE ai_conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", [convId]);

      await recordAiUsage({
        userId: actor.id,
        feature: "agent_chat",
        model: activeModel,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        durationMs: Date.now() - startedAt,
        status: anyRoundUsedFallback ? "fallback_ok" : "ok"
      });

      emit("done", {
        conversationId: convId,
        title: convTitle,
        messageId: Number(insertRes.insertId),
        model: activeModel,
        usedFallback: anyRoundUsedFallback,
        content: finalAssistantText.trim(),
        toolSteps,
        proposals
      });
    } catch (err) {
      if (!signal?.aborted) {
        await recordAiUsage({
          userId: actor.id,
          feature: "agent_chat",
          model: activeModel,
          durationMs: Date.now() - startedAt,
          status: "error"
        });
      }
      throw err;
    }
  } finally {
    const left = (activeAgentStreamsByUser.get(actor.id) || 1) - 1;
    if (left <= 0) activeAgentStreamsByUser.delete(actor.id);
    else activeAgentStreamsByUser.set(actor.id, left);
  }
}

// ---- Execute or Reject a Confirmed Proposal Card ----

export function applyProposalOverrides(proposal, overrides, mentionUsers = []) {
  const next = structuredClone(proposal);
  if (!overrides || typeof overrides !== "object" || !next?.payload) return next;

  if (next.type === "push_dingtalk") {
    if (typeof overrides.title === "string" && overrides.title.trim()) {
      next.payload.title = normalizeAiText(overrides.title, { stripMarkdown: true }).slice(0, 80);
    }
    if (typeof overrides.text === "string" && overrides.text.trim()) {
      next.payload.text = normalizeAiText(overrides.text, { stripMarkdown: true }).slice(0, 4000);
    }
    return next;
  }

  if (next.type === "create_items" && Array.isArray(next.payload.items) && overrides.items && typeof overrides.items === "object") {
    const isInbox = next.payload.mode === "inbox";
    next.payload.items = next.payload.items.map((item, idx) => {
      const ov = overrides.items[idx] ?? overrides.items[String(idx)];
      if (!ov || typeof ov !== "object") return item;
      const updated = { ...item };
      if (typeof ov.name === "string" && ov.name.trim()) {
        updated.name = normalizeMentionTextToChinese(ov.name.trim(), mentionUsers).slice(0, isInbox ? 200 : 100);
      }
      if (isInbox) {
        if (typeof ov.day === "string" && isValidIsoDay(ov.day.trim())) {
          updated.day = ov.day.trim();
        }
      } else {
        if (typeof ov.priority === "string" && VALID_PRIORITIES.has(ov.priority)) {
          updated.priority = ov.priority;
        }
        if (typeof ov.deadlineDate === "string") {
          const cleanDay = ov.deadlineDate.trim();
          if (!cleanDay) updated.deadlineDate = "";
          else if (isValidIsoDay(cleanDay)) updated.deadlineDate = cleanDay;
        }
        if (typeof ov.description === "string") {
          updated.description = normalizeMentionTextToChinese(ov.description.trim(), mentionUsers).slice(0, 1000);
        }
      }
      return updated;
    });
    return next;
  }

  if (next.type === "update_workspace" && Array.isArray(next.payload.operations) && overrides.operations && typeof overrides.operations === "object") {
    next.payload.operations = next.payload.operations.map((opItem, idx) => {
      const ov = overrides.operations[idx] ?? overrides.operations[String(idx)];
      if (!ov || typeof ov !== "object") return opItem;
      const updated = { ...opItem };
      if (updated.op === "add_daily_plan") {
        if (typeof ov.day === "string" && isValidIsoDay(ov.day.trim())) updated.day = ov.day.trim();
        if (typeof ov.title === "string" && ov.title.trim()) {
          updated.title = normalizeMentionTextToChinese(ov.title.trim(), mentionUsers).slice(0, 100);
        }
        if (typeof ov.content === "string") {
          updated.content = normalizeMentionTextToChinese(ov.content.trim(), mentionUsers).slice(0, 300);
        }
      } else if (updated.op === "add_comment") {
        if (typeof ov.content === "string" && ov.content.trim()) {
          updated.content = normalizeMentionTextToChinese(ov.content.trim(), mentionUsers).slice(0, 1000);
        }
      } else if (updated.op === "reschedule_plan") {
        if (typeof ov.toDay === "string" && isValidIsoDay(ov.toDay.trim())) updated.toDay = ov.toDay.trim();
      } else if (updated.op === "add_link") {
        if (typeof ov.linkTitle === "string" && ov.linkTitle.trim()) {
          updated.linkTitle = ov.linkTitle.trim().slice(0, 200);
        }
        if (typeof ov.linkUrl === "string") {
          const safeUrl = sanitizeSafeLinkUrl(ov.linkUrl);
          if (safeUrl) updated.linkUrl = safeUrl;
        }
      } else if (updated.op === "update_task" && ov.patch && typeof ov.patch === "object") {
        const nextPatch = { ...(updated.patch || {}) };
        if (typeof ov.patch.priority === "string" && VALID_PRIORITIES.has(ov.patch.priority)) {
          nextPatch.priority = ov.patch.priority;
        }
        if (typeof ov.patch.status === "string" && VALID_STATUSES.has(ov.patch.status)) {
          nextPatch.status = ov.patch.status;
        }
        if (typeof ov.patch.deadlineDate === "string") {
          const cleanDay = ov.patch.deadlineDate.trim();
          if (!cleanDay || isValidIsoDay(cleanDay)) nextPatch.deadlineDate = cleanDay;
        }
        updated.patch = nextPatch;
      }
      return updated;
    });
    return next;
  }

  return next;
}

export async function executeAgentProposal(actor, { messageId, proposalId, selectedIndices = null, overrides = null, todayKey = "" }) {
  const msgId = Number(messageId);
  const propId = String(proposalId || "").trim();
  if (!Number.isInteger(msgId) || msgId <= 0 || !propId) {
    throw Object.assign(new Error("无效的操作卡片参数"), { code: "INVALID_INPUT" });
  }

  const pool = getDbPool();
  const [rows] = await pool.query(
    "SELECT id, proposals_json FROM ai_messages WHERE id = ? AND user_id = ? LIMIT 1",
    [msgId, actor.id]
  );
  if (!rows.length) {
    throw Object.assign(new Error("未找到对应的助手消息"), { code: "NOT_FOUND" });
  }

  const proposals = safeParseJson(rows[0].proposals_json, []);
  const targetIdx = proposals.findIndex((p) => p && p.id === propId);
  if (targetIdx < 0) {
    throw Object.assign(new Error("未找到对应的操作卡片"), { code: "NOT_FOUND" });
  }

  const target = proposals[targetIdx];
  if (target.status === "applied") {
    return { ok: true, alreadyApplied: true, proposal: target, workspaceMutated: false };
  }
  if (target.status === "rejected") {
    throw Object.assign(new Error("该操作卡片已取消"), { code: "INVALID_INPUT" });
  }

  const allUsersForMentions = overrides ? await listUsers() : [];
  const mentionUsersForOverrides = allUsersForMentions
    .filter((u) => u.isActive && !isRootAdmin(u))
    .map((u) => presentUserForActor(actor, u));

  const overriddenTarget = applyProposalOverrides(target, overrides, mentionUsersForOverrides);
  const effectiveProposal = structuredClone(overriddenTarget);
  if (Array.isArray(selectedIndices)) {
    const keep = new Set(selectedIndices.map(Number));
    if (effectiveProposal.type === "create_items" && Array.isArray(effectiveProposal.payload?.items)) {
      effectiveProposal.payload.items = effectiveProposal.payload.items.filter((_, idx) => keep.has(idx));
    } else if (effectiveProposal.type === "update_workspace" && Array.isArray(effectiveProposal.payload?.operations)) {
      effectiveProposal.payload.operations = effectiveProposal.payload.operations.filter((_, idx) => keep.has(idx));
    }
  }

  if (effectiveProposal.type === "push_dingtalk") {
    const { webhookId, title, text } = effectiveProposal.payload || {};
    const pushed = await pushReportToWebhook(actor, webhookId, { title, text });
    const updatedTarget = {
      ...overriddenTarget,
      status: "applied",
      resultMessage: `已推送至「${pushed.webhookName || effectiveProposal.payload?.webhookName || "钉钉群"}」`
    };
    proposals[targetIdx] = updatedTarget;
    await pool.query("UPDATE ai_messages SET proposals_json = ? WHERE id = ? AND user_id = ?", [
      JSON.stringify(proposals),
      msgId,
      actor.id
    ]);
    return { ok: true, proposal: updatedTarget, workspaceMutated: false };
  }

  // Re-verify target workspace RBAC at execution time (defense in depth!)
  let targetWorkspaceId = Number(actor.id);
  const requestedTargetId = effectiveProposal.payload?.targetUserId ? Number(effectiveProposal.payload.targetUserId) : Number(actor.id);
  if (requestedTargetId !== Number(actor.id)) {
    const visible = await listVisibleUsers(actor);
    const targetUser = visible.find((u) => Number(u.id) === requestedTargetId && u.isActive);
    const allowedDeptIds = await resolveAllowedDepartmentIds(actor);
    if (!targetUser || !canAccessUserWorkspace(actor, targetUser, { allowedDeptIds })) {
      throw Object.assign(new Error("你没有权限修改该成员的工作台"), { code: "FORBIDDEN" });
    }
    targetWorkspaceId = requestedTargetId;
  }

  const ops = effectiveProposal.type === "update_workspace" ? (effectiveProposal.payload?.operations || []) : [];
  const commentOps = ops.filter((o) => o?.op === "add_comment");
  const notifOps = ops.filter((o) => o?.op === "complete_notification");
  const hasStateOps = effectiveProposal.type === "create_items" || ops.some((o) => o?.op !== "add_comment" && o?.op !== "complete_notification");

  const safeToday = isValidIsoDay(todayKey) ? todayKey : beijingTodayKey();
  const summaryParts = [];
  let workspaceMutated = false;
  let previousRevision = undefined;
  let snapshot = null;

  if (hasStateOps) {
    const [currentRec, allUsers] = await Promise.all([
      getStateRecord(targetWorkspaceId, actor),
      allUsersForMentions.length ? Promise.resolve(allUsersForMentions) : listUsers()
    ]);
    const mentionUsers = allUsers.filter((u) => u.isActive && !isRootAdmin(u)).map((u) => presentUserForActor(actor, u));

    const { nextState, appliedCount, summary } = applyProposalOperationsToState(currentRec.state, effectiveProposal, {
      todayKey: safeToday,
      mentionUsers
    });
    if (appliedCount > 0) {
      const saved = await saveStateRecord(targetWorkspaceId, nextState, currentRec.revision, {
        actorUserId: actor.id,
        actor,
        returnHydratedState: true
      });
      if (saved.events?.createdMentions?.length) {
        dispatchMentionDingTalk({ actorUser: actor, mentions: saved.events.createdMentions }).catch(() => {});
      }
      if (saved.events?.newlyBlocked?.length) {
        const workspaceOwner = allUsers.find((u) => Number(u.id) === targetWorkspaceId) || actor;
        dispatchBlockerDingTalk({ actorUser: actor, workspaceUser: workspaceOwner, tasks: saved.events.newlyBlocked }).catch(() => {});
      }
      workspaceMutated = true;
      previousRevision = currentRec.revision;
      snapshot = {
        workspaceUserId: targetWorkspaceId,
        state: saved.state,
        revision: saved.revision
      };
      summaryParts.push(summary);
    }
  }

  let commentCount = 0;
  for (const cOp of commentOps) {
    const res = await addTaskComment(actor, {
      workspaceUserId: cOp.workspaceUserId || targetWorkspaceId,
      taskId: cOp.taskId,
      content: cOp.content
    });
    if (res?.createdMentions?.length) {
      dispatchMentionDingTalk({
        actorUser: actor,
        mentions: res.createdMentions,
        projectId: res.task?.projectId || null
      }).catch(() => {});
    }
    commentCount += 1;
  }
  if (commentCount > 0) summaryParts.push(`已发表 ${commentCount} 条任务评论`);

  let notifCount = 0;
  for (const nOp of notifOps) {
    try {
      await completeNotificationSourceById(actor.id, nOp.notificationId);
    } catch (err) {
      if (err?.code === "NOTIFICATION_NOT_FOUND") {
        throw Object.assign(new Error("该协作 @ 提醒已不存在或无权操作"), { code: "NOT_FOUND" });
      }
      throw err;
    }
    notifCount += 1;
  }
  if (notifCount > 0) summaryParts.push(`已标记 ${notifCount} 条 @ 提醒为已处理`);

  if (!summaryParts.length) {
    throw Object.assign(new Error("请至少保留 1 项有效条目再确认执行"), { code: "INVALID_INPUT" });
  }

  const updatedTarget = {
    ...overriddenTarget,
    status: "applied",
    resultMessage: summaryParts.join("；"),
    ...(typeof previousRevision === "number" ? { previousRevision, targetWorkspaceId } : {})
  };
  proposals[targetIdx] = updatedTarget;
  await pool.query("UPDATE ai_messages SET proposals_json = ? WHERE id = ? AND user_id = ?", [
    JSON.stringify(proposals),
    msgId,
    actor.id
  ]);

  return {
    ok: true,
    proposal: updatedTarget,
    workspaceMutated,
    notificationsMutated: notifCount > 0,
    ...(typeof previousRevision === "number" ? { previousRevision, targetWorkspaceId } : {}),
    ...(snapshot ? { snapshot } : {})
  };
}

export async function rejectAgentProposal(actor, { messageId, proposalId }) {
  const msgId = Number(messageId);
  const propId = String(proposalId || "").trim();
  if (!Number.isInteger(msgId) || msgId <= 0 || !propId) {
    throw Object.assign(new Error("无效的操作卡片参数"), { code: "INVALID_INPUT" });
  }
  const pool = getDbPool();
  const [rows] = await pool.query(
    "SELECT id, proposals_json FROM ai_messages WHERE id = ? AND user_id = ? LIMIT 1",
    [msgId, actor.id]
  );
  if (!rows.length) {
    throw Object.assign(new Error("未找到对应的助手消息"), { code: "NOT_FOUND" });
  }
  const proposals = safeParseJson(rows[0].proposals_json, []);
  const targetIdx = proposals.findIndex((p) => p && p.id === propId);
  if (targetIdx < 0) {
    throw Object.assign(new Error("未找到对应的操作卡片"), { code: "NOT_FOUND" });
  }
  if (proposals[targetIdx].status === "pending") {
    proposals[targetIdx] = { ...proposals[targetIdx], status: "rejected", resultMessage: "已取消" };
    await pool.query("UPDATE ai_messages SET proposals_json = ? WHERE id = ? AND user_id = ?", [
      JSON.stringify(proposals),
      msgId,
      actor.id
    ]);
  }
  return { ok: true, proposal: proposals[targetIdx] };
}
