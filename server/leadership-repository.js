import crypto from "node:crypto";

import { callBackgroundLightLlm, extractJsonFromText, loadAiRuntimeConfig, normalizeAiText } from "./ai-service.js";
import { presentUserForActor } from "./auth-repository.js";
import {
  beijingDateKeyFromValue,
  beijingTodayKey,
  getMonthBoundsFromDay,
  getWeekBoundsFromDay,
  isValidIsoDay,
  safeClipUnicode,
  shiftIsoDay
} from "./date-utils.js";
import { getDbPool } from "./db.js";
import { buildUserMentionMap, resolveMentionedUsers } from "./notification-repository.js";
import { doesRecurrenceMatchDayServer, normalizeRecurrenceServer } from "./task-repository.js";

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const inFlightBriefJobs = new Map();

let briefSchemaReadyPromise = null;

export async function ensureLeadershipSchema() {
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leadership_brief_cache (
      cache_key VARCHAR(160) NOT NULL PRIMARY KEY,
      fingerprint CHAR(64) NOT NULL,
      summaries_json MEDIUMTEXT NOT NULL,
      model VARCHAR(80) NOT NULL DEFAULT '',
      generated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_leadership_brief_updated (updated_at)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

async function ensureBriefTableReady() {
  if (!briefSchemaReadyPromise) {
    briefSchemaReadyPromise = ensureLeadershipSchema().catch((err) => {
      briefSchemaReadyPromise = null;
      throw err;
    });
  }
  return briefSchemaReadyPromise;
}

function weekdayShortLabel(dayKey) {
  if (!isValidIsoDay(dayKey)) return "";
  const [y, m, d] = dayKey.split("-").map(Number);
  return WEEKDAY_CN[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] || "";
}

function isSupportTitle(title) {
  return /助理|秘书|实习/.test(String(title || ""));
}

function managerSortRank(user) {
  const title = String(user?.jobTitle || "");
  const support = isSupportTitle(title);
  if (!support && (title.includes("副总经理") || title.includes("财务总监"))) return 10;
  if (!support && (title.includes("市场总监") || title.includes("部长") || title.includes("院长") || title.includes("主任"))) return 20;
  if (!support && (title.includes("总监") || title.includes("项目经理"))) return 30;
  if (user?.deptRole === "manager") return 40;
  return 90;
}

function countCollaborators(participants, ownerName = "") {
  const raw = String(participants || "").trim();
  if (!raw) return 0;
  const matches = raw.match(/@([^\s@，,、；;：:（）()【】[\]]+)/g) || [];
  const names = new Set();
  const cleanOwner = String(ownerName || "").trim();
  for (const token of matches) {
    const name = token.slice(1).trim();
    if (name && name !== cleanOwner) names.add(name);
  }
  return names.size;
}

function parseInboxArray(rawJson) {
  if (!rawJson) return [];
  try {
    const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
    return Array.isArray(parsed?.inbox) ? parsed.inbox : [];
  } catch {
    return [];
  }
}

function resolveRootDepartmentId(deptId, deptMap) {
  let curr = Number(deptId || 0);
  if (!curr || !deptMap.has(curr)) return null;
  const visited = new Set();
  while (curr && deptMap.has(curr) && !visited.has(curr)) {
    visited.add(curr);
    const node = deptMap.get(curr);
    const parentId = Number(node.parentId || 0);
    if (!parentId || !deptMap.has(parentId)) return curr;
    curr = parentId;
  }
  return curr;
}

function formatActionText(action, fallbackName = "", maxLen = 220) {
  const title = String(action?.title || "").trim();
  const content = String(action?.content || "").trim();
  if (title && content && title !== content) {
    return safeClipUnicode(`${title}：${content}`, maxLen);
  }
  const primary = title || content || String(fallbackName || "").trim();
  return safeClipUnicode(primary, maxLen);
}

function computeDeadlineState(task, safeToday, dueSoonLimit) {
  if (!task || task.isArchived || task.status === "已完成") {
    return { deadlineDate: "", isOverdue: false, isDueSoon: false };
  }
  const dd = task.deadlineMode === "date" && isValidIsoDay(task.deadlineDate) ? task.deadlineDate : "";
  if (!dd) return { deadlineDate: "", isOverdue: false, isDueSoon: false };
  return {
    deadlineDate: dd,
    isOverdue: dd < safeToday,
    isDueSoon: dd >= safeToday && dd <= dueSoonLimit
  };
}

function pickStatusMeta({ blockedCount = 0, overdueCount = 0, dueSoonCount = 0, done = 0, total = 0, isNextWeek = false }) {
  if (blockedCount > 0) return { status: "risk", statusLabel: `${blockedCount} 项阻塞` };
  if (overdueCount > 0) return { status: "risk", statusLabel: `${overdueCount} 项逾期` };
  if (dueSoonCount > 0) return { status: "warn", statusLabel: `${dueSoonCount} 项临期` };
  if (isNextWeek) return { status: "ok", statusLabel: total > 0 ? `已排 ${total} 项` : "待排期" };
  if (total > 0 && done >= total) return { status: "ok", statusLabel: "本周达标" };
  return { status: "ok", statusLabel: "稳步推进" };
}

function buildDailyRhythm(startDay, safeToday, itemList) {
  const byDay = new Map();
  for (let i = 0; i < 7; i += 1) {
    const dk = shiftIsoDay(startDay, i);
    byDay.set(dk, { day: dk, weekday: weekdayShortLabel(dk), done: 0, total: 0, isToday: dk === safeToday });
  }
  for (const item of itemList || []) {
    const bucket = byDay.get(item.day);
    if (!bucket) continue;
    bucket.total += 1;
    if (item.done) bucket.done += 1;
  }
  const allDays = [...byDay.values()];
  const hasWeekendItems = allDays.slice(5).some((d) => d.total > 0);
  return hasWeekendItems ? allDays : allDays.slice(0, 5);
}

function resolveMemberLoad({ blockedCount, overdueCount, thisWeekTotal, activeTaskCount }) {
  if (blockedCount > 0) return { loadLevel: "risk", loadLabel: `阻塞 ${blockedCount}` };
  if (overdueCount > 0) return { loadLevel: "risk", loadLabel: `逾期 ${overdueCount}` };
  if (thisWeekTotal === 0 && activeTaskCount === 0) return { loadLevel: "empty", loadLabel: "未排期" };
  if (thisWeekTotal >= 15 || activeTaskCount >= 7) return { loadLevel: "high", loadLabel: "高负荷" };
  if (thisWeekTotal >= 4 || activeTaskCount >= 2) return { loadLevel: "normal", loadLabel: "正常" };
  return { loadLevel: "light", loadLabel: "较松" };
}

/**
 * Pure aggregation engine for the Holistic Leadership Cockpit.
 * Supports two clean modes while remaining 100% backward-compatible with existing fields:
 * - "company": Dual-track executive view (Track 1: active Projects from 项目空间 + Escalations + Next-Week Milestones; Track 2: 7 Root Department Operations cards)
 * - "department": Holistic department view (KPIs + Workstreams aggregated by project/task + Weekly Rhythm + Risks + Compact Member Load + Opt-in Per-Member Schedules)
 */
export function buildLeadershipDashboardPayload({
  mode = "department",
  todayKey = "",
  users = [],
  departments = [],
  projects = [],
  tasks = [],
  dailyActions = [],
  inboxByUser = new Map(),
  visibleProjectIds = null,
  scopeLabel = "",
  departmentId = null,
  canGoBackToCompany = false
}) {
  const safeToday = isValidIsoDay(todayKey) ? todayKey : beijingTodayKey();
  const { weekStart: thisWeekStart, weekEnd: thisWeekEnd } = getWeekBoundsFromDay(safeToday);
  const nextWeekStart = shiftIsoDay(thisWeekEnd, 1);
  const nextWeekEnd = shiftIsoDay(thisWeekEnd, 7);
  const { monthStart, monthEnd } = getMonthBoundsFromDay(safeToday);
  const dueSoonLimit = shiftIsoDay(safeToday, 3);

  const visibleProjSet = visibleProjectIds
    ? new Set([...visibleProjectIds].map(Number).filter((id) => Number.isInteger(id) && id > 0))
    : null;

  const userMap = new Map();
  for (const u of users || []) {
    userMap.set(Number(u.id), u);
  }

  const deptMap = new Map();
  for (const d of departments || []) {
    deptMap.set(Number(d.id), {
      id: Number(d.id),
      name: d.name,
      parentId: d.parentId ? Number(d.parentId) : null,
      description: d.description || "",
      sortOrder: Number(d.sortOrder || 0)
    });
  }

  // Index tasks by user and composite key (workspaceUserId:taskId)
  const taskByKey = new Map();
  const tasksByUser = new Map();
  for (const t of tasks || []) {
    const uid = Number(t.workspaceUserId);
    if (!userMap.has(uid)) continue;
    const key = `${uid}:${t.id}`;
    taskByKey.set(key, t);
    let list = tasksByUser.get(uid);
    if (!list) {
      list = [];
      tasksByUser.set(uid, list);
    }
    list.push(t);
  }

  // Index daily actions by composite task key and by user
  const actionsByTaskKey = new Map();
  const actionsByUser = new Map();
  for (const a of dailyActions || []) {
    if (!a || a.status === "canceled" || !isValidIsoDay(a.dayKey)) continue;
    const uid = Number(a.workspaceUserId);
    if (!userMap.has(uid)) continue;
    const key = `${uid}:${a.taskId}`;
    let tList = actionsByTaskKey.get(key);
    if (!tList) {
      tList = [];
      actionsByTaskKey.set(key, tList);
    }
    tList.push(a);

    let uList = actionsByUser.get(uid);
    if (!uList) {
      uList = [];
      actionsByUser.set(uid, uList);
    }
    uList.push(a);
  }

  const getInboxForUser = (uid) => {
    const raw = inboxByUser instanceof Map ? inboxByUser.get(uid) : inboxByUser?.[uid];
    return Array.isArray(raw) ? raw : [];
  };

  const pRank = { 高: 0, 中: 1, 低: 2 };

  // ==================== MODE 1: COMPANY EXECUTIVE DUAL-TRACK VIEW ====================
  if (mode === "company") {
    const rootDepts = [...deptMap.values()]
      .filter((d) => !d.parentId || !deptMap.has(d.parentId))
      .sort((a, b) => (a.sortOrder - b.sortOrder) || (a.id - b.id));

    const deptUsersMap = new Map(rootDepts.map((d) => [d.id, []]));
    const childNamesByRoot = new Map(rootDepts.map((d) => [d.id, []]));

    for (const d of deptMap.values()) {
      if (d.parentId && deptMap.has(d.parentId)) {
        const rootId = resolveRootDepartmentId(d.id, deptMap);
        if (rootId && rootId !== d.id && childNamesByRoot.has(rootId)) {
          childNamesByRoot.get(rootId).push(d.name);
        }
      }
    }

    for (const u of users || []) {
      const rootId = resolveRootDepartmentId(u.departmentId, deptMap);
      if (rootId && deptUsersMap.has(rootId)) {
        deptUsersMap.get(rootId).push(u);
      }
    }

    // ---- Track 1: Company Strategic Projects (strictly from active projects table) ----
    const activeProjects = (projects || []).filter((p) => {
      if (!p || p.status === "archived") return false;
      const pid = Number(p.id);
      if (!Number.isInteger(pid) || pid <= 0) return false;
      if (visibleProjSet && !visibleProjSet.has(pid)) return false;
      return true;
    });

    const projectBuckets = new Map();
    for (const p of activeProjects) {
      const pid = Number(p.id);
      const owner = userMap.get(Number(p.ownerUserId));
      const deptNames = new Set();
      const memberIds = new Set();
      if (owner) {
        memberIds.add(Number(owner.id));
        const rId = resolveRootDepartmentId(owner.departmentId, deptMap);
        const rDept = rId ? deptMap.get(rId) : null;
        if (rDept?.name) deptNames.add(rDept.name);
      }
      for (const m of p.members || []) {
        const mid = Number(m.userId || m.id || 0);
        if (!mid) continue;
        memberIds.add(mid);
        const mu = userMap.get(mid);
        if (mu) {
          const rId = resolveRootDepartmentId(mu.departmentId, deptMap);
          const rDept = rId ? deptMap.get(rId) : null;
          if (rDept?.name) deptNames.add(rDept.name);
        }
      }
      projectBuckets.set(pid, {
        projectId: pid,
        briefId: `proj:${pid}`,
        name: safeClipUnicode(p.name || "未命名项目", 80),
        code: String(p.code || ""),
        color: String(p.color || "#2563EB"),
        description: safeClipUnicode(p.description || "", 160),
        ownerName: owner?.displayName || owner?.username || String(p.ownerName || ""),
        deptNames,
        memberIds,
        activeTaskCount: 0,
        doneTaskCount: 0,
        thisWeekDone: 0,
        thisWeekTotal: 0,
        nextWeekTotal: 0,
        blockedCount: 0,
        overdueCount: 0,
        dueSoonCount: 0,
        nearestDeadline: "",
        latestCandidates: [],
        nextWeekCandidates: [],
        items: []
      });
    }

    const escalationCandidates = [];
    let companyThisWeekDone = 0;
    let companyThisWeekTotal = 0;
    let companyNextWeekTotal = 0;
    let companyBlockedCount = 0;
    let companyOverdueCount = 0;
    let companyDueSoonCount = 0;

    // Collect company-wide tasks into strategic projects & escalations
    for (const t of tasks || []) {
      const uid = Number(t.workspaceUserId);
      const u = userMap.get(uid);
      if (!u) continue;
      const rootId = resolveRootDepartmentId(u.departmentId, deptMap);
      const rootDept = rootId ? deptMap.get(rootId) : null;
      const rootDeptName = rootDept?.name || u.departmentName || "管理层";
      const ownerName = u.displayName || u.username || "";
      const isDoneTask = Boolean(t.isArchived) || t.status === "已完成";
      const tKey = `${uid}:${t.id}`;
      const tActions = actionsByTaskKey.get(tKey) || [];
      const thisWeekActs = tActions.filter((a) => a.dayKey >= thisWeekStart && a.dayKey <= thisWeekEnd);
      const nextWeekActs = tActions.filter((a) => a.dayKey >= nextWeekStart && a.dayKey <= nextWeekEnd);

      const dl = computeDeadlineState(t, safeToday, dueSoonLimit);
      const isBlocked = !isDoneTask && Boolean(t.blocked);

      if (!isDoneTask) {
        if (isBlocked) companyBlockedCount += 1;
        if (dl.isOverdue) companyOverdueCount += 1;
        if (dl.isDueSoon) companyDueSoonCount += 1;

        if (isBlocked || dl.isOverdue || dl.isDueSoon) {
          const kind = isBlocked ? "blocked" : dl.isOverdue ? "overdue" : "due_soon";
          const badge = isBlocked ? "阻塞" : dl.isOverdue ? "逾期" : "临期";
          const latestAct = thisWeekActs[thisWeekActs.length - 1] || tActions[tActions.length - 1] || null;
          escalationCandidates.push({
            rank: isBlocked ? 0 : dl.isOverdue ? 1 : 2,
            priorityRank: pRank[t.priority] ?? 9,
            deadlineDate: dl.deadlineDate,
            kind,
            badge,
            workspaceUserId: uid,
            taskId: t.id,
            projectId: t.projectId ? Number(t.projectId) : null,
            projectName: t.projectName || "",
            departmentId: rootDept?.id || u.departmentId || null,
            departmentName: rootDeptName,
            ownerName,
            title: safeClipUnicode(t.name, 70),
            detail: isBlocked
              ? safeClipUnicode(t.blockerReason || (latestAct ? formatActionText(latestAct, t.name, 120) : "存在阻塞待协调"), 120)
              : dl.isOverdue
                ? `原定截止 ${dl.deadlineDate}，尚未完结`
                : `截止 ${dl.deadlineDate}，临近交付节点`
          });
        }
      }

      const pid = t.projectId ? Number(t.projectId) : null;
      if (pid && projectBuckets.has(pid)) {
        const bucket = projectBuckets.get(pid);
        bucket.memberIds.add(uid);
        if (rootDept?.name) bucket.deptNames.add(rootDept.name);
        if (isDoneTask) {
          bucket.doneTaskCount += 1;
        } else {
          bucket.activeTaskCount += 1;
          if (isBlocked) bucket.blockedCount += 1;
          if (dl.isOverdue) bucket.overdueCount += 1;
          if (dl.isDueSoon) bucket.dueSoonCount += 1;
          if (dl.deadlineDate && (!bucket.nearestDeadline || dl.deadlineDate < bucket.nearestDeadline)) {
            bucket.nearestDeadline = dl.deadlineDate;
          }
        }
        for (const a of thisWeekActs) {
          bucket.thisWeekTotal += 1;
          const actDone = Boolean(a.done || a.status === "done");
          if (actDone) bucket.thisWeekDone += 1;
          const text = formatActionText(a, t.name, 180);
          bucket.latestCandidates.push({ day: a.dayKey, done: actDone, ownerName, text });
          bucket.items.push({
            workspaceUserId: uid,
            taskId: t.id,
            taskName: safeClipUnicode(t.name, 65),
            ownerName,
            departmentName: rootDeptName,
            day: a.dayKey,
            weekday: weekdayShortLabel(a.dayKey),
            done: actDone,
            blocked: isBlocked,
            blockerReason: isBlocked ? safeClipUnicode(t.blockerReason || "", 120) : "",
            deadlineDate: dl.deadlineDate,
            text,
            window: "thisWeek"
          });
        }
        for (const a of nextWeekActs) {
          bucket.nextWeekTotal += 1;
          const text = formatActionText(a, t.name, 180);
          bucket.nextWeekCandidates.push({ day: a.dayKey, ownerName, text });
          bucket.items.push({
            workspaceUserId: uid,
            taskId: t.id,
            taskName: safeClipUnicode(t.name, 65),
            ownerName,
            departmentName: rootDeptName,
            day: a.dayKey,
            weekday: weekdayShortLabel(a.dayKey),
            done: false,
            blocked: false,
            blockerReason: "",
            deadlineDate: dl.deadlineDate,
            text,
            window: "nextWeek"
          });
        }
        if (!thisWeekActs.length && !isDoneTask) {
          bucket.items.push({
            workspaceUserId: uid,
            taskId: t.id,
            taskName: safeClipUnicode(t.name, 65),
            ownerName,
            departmentName: rootDeptName,
            day: "",
            weekday: "",
            done: false,
            blocked: isBlocked,
            blockerReason: isBlocked ? safeClipUnicode(t.blockerReason || "", 120) : "",
            deadlineDate: dl.deadlineDate,
            text: safeClipUnicode(t.blockerReason || t.description || t.name, 160),
            window: "ongoing"
          });
        }
      }
    }

    const projectCards = [...projectBuckets.values()]
      .map((b) => {
        b.latestCandidates.sort((x, y) => String(y.day).localeCompare(String(x.day)));
        const latest = b.latestCandidates[0] || null;
        const nextLatest = b.nextWeekCandidates[0] || null;
        const taskTotal = b.activeTaskCount + b.doneTaskCount;
        const progressPct = b.thisWeekTotal > 0
          ? Math.round((b.thisWeekDone / b.thisWeekTotal) * 100)
          : (taskTotal > 0 ? Math.round((b.doneTaskCount / taskTotal) * 100) : 0);
        const st = pickStatusMeta({
          blockedCount: b.blockedCount,
          overdueCount: b.overdueCount,
          dueSoonCount: b.dueSoonCount,
          done: b.thisWeekDone,
          total: b.thisWeekTotal
        });
        const fallbackSummary = latest
          ? `${latest.day.slice(5)} ${latest.ownerName}：${latest.text}`
          : (b.description || (b.activeTaskCount > 0 ? `当前 ${b.activeTaskCount} 项活跃任务推进中` : "项目已建立，本周暂无拆日推进记录"));
        const nextWeekSummary = nextLatest
          ? `${nextLatest.day.slice(5)} ${nextLatest.ownerName}：${nextLatest.text}`
          : (b.nextWeekTotal > 0 ? `下周已排定 ${b.nextWeekTotal} 项计划` : "下周暂未录入排期");

        b.items.sort((x, y) =>
          (Number(Boolean(y.blocked)) - Number(Boolean(x.blocked))) ||
          String(y.day || "").localeCompare(String(x.day || ""))
        );

        return {
          projectId: b.projectId,
          briefId: b.briefId,
          name: b.name,
          code: b.code,
          color: b.color,
          ownerName: b.ownerName,
          departments: [...b.deptNames].slice(0, 4),
          memberCount: b.memberIds.size,
          activeTaskCount: b.activeTaskCount,
          doneTaskCount: b.doneTaskCount,
          thisWeekDone: b.thisWeekDone,
          thisWeekTotal: b.thisWeekTotal,
          nextWeekTotal: b.nextWeekTotal,
          progressPct,
          blockedCount: b.blockedCount,
          overdueCount: b.overdueCount,
          dueSoonCount: b.dueSoonCount,
          status: st.status,
          statusLabel: st.statusLabel,
          nearestDeadline: b.nearestDeadline,
          fallbackSummary: safeClipUnicode(fallbackSummary, 110),
          nextWeekSummary: safeClipUnicode(nextWeekSummary, 110),
          aiSummary: "",
          items: b.items.slice(0, 14)
        };
      })
      .sort((a, b) =>
        ((b.blockedCount + b.overdueCount) - (a.blockedCount + a.overdueCount)) ||
        (b.thisWeekTotal - a.thisWeekTotal) ||
        (b.activeTaskCount - a.activeTaskCount)
      );

    // ---- Track 2: Root Department Operations Cards ----
    const departmentCards = [];
    let totalActiveTasks = 0;
    let totalMonthCompleted = 0;
    let totalActiveMembers = 0;
    let totalDeptMembers = 0;

    for (const root of rootDepts) {
      const members = deptUsersMap.get(root.id) || [];
      totalDeptMembers += members.length;

      const leaders = members
        .filter((m) => m.deptRole === "manager" || managerSortRank(m) < 40)
        .sort((a, b) => managerSortRank(a) - managerSortRank(b))
        .map((m) => m.displayName || m.username)
        .filter(Boolean);
      const uniqueLeaders = [...new Set(leaders)].slice(0, 3);

      let membersActive = 0;
      let activeTasks = 0;
      let monthCompletedTasks = 0;
      let deptThisWeekDone = 0;
      let deptThisWeekTotal = 0;
      let deptNextWeekTotal = 0;
      let deptBlocked = 0;
      let deptOverdue = 0;
      let deptDueSoon = 0;
      const nextWeekTaskKeys = new Set();
      const candidateHighlights = [];

      for (const m of members) {
        const uid = Number(m.id);
        const uTasks = tasksByUser.get(uid) || [];
        const uActions = actionsByUser.get(uid) || [];
        const uInbox = getInboxForUser(uid);

        const uThisWeekActs = uActions.filter((a) => a.dayKey >= thisWeekStart && a.dayKey <= thisWeekEnd);
        const uNextWeekActs = uActions.filter((a) => a.dayKey >= nextWeekStart && a.dayKey <= nextWeekEnd);
        const uThisWeekInbox = uInbox.filter((i) => isValidIsoDay(i?.day) && i.day >= thisWeekStart && i.day <= thisWeekEnd);
        const uNextWeekInbox = uInbox.filter((i) => isValidIsoDay(i?.day) && i.day >= nextWeekStart && i.day <= nextWeekEnd);

        for (const a of uThisWeekActs) {
          deptThisWeekTotal += 1;
          companyThisWeekTotal += 1;
          if (a.done || a.status === "done") {
            deptThisWeekDone += 1;
            companyThisWeekDone += 1;
          }
        }
        for (const ib of uThisWeekInbox) {
          if (!String(ib.text || "").trim()) continue;
          deptThisWeekTotal += 1;
          companyThisWeekTotal += 1;
          if (ib.done) {
            deptThisWeekDone += 1;
            companyThisWeekDone += 1;
          }
        }
        deptNextWeekTotal += uNextWeekActs.length + uNextWeekInbox.filter((ib) => String(ib.text || "").trim()).length;
        companyNextWeekTotal += uNextWeekActs.length + uNextWeekInbox.filter((ib) => String(ib.text || "").trim()).length;

        let hasThisWeekTaskTouch = false;

        for (const t of uTasks) {
          const isArchived = Boolean(t.isArchived);
          const isDone = isArchived || t.status === "已完成";
          const archivedDay = beijingDateKeyFromValue(t.archivedAt);
          const updatedDay = beijingDateKeyFromValue(t.updatedAt);

          if (isDone) {
            const doneDay = archivedDay || updatedDay;
            if (doneDay && doneDay >= monthStart && doneDay <= monthEnd) {
              monthCompletedTasks += 1;
            }
            continue;
          }

          activeTasks += 1;
          if (updatedDay && updatedDay >= thisWeekStart && updatedDay <= thisWeekEnd) {
            hasThisWeekTaskTouch = true;
          }

          const dl = computeDeadlineState(t, safeToday, dueSoonLimit);
          const isBlocked = Boolean(t.blocked);
          if (isBlocked) deptBlocked += 1;
          if (dl.isOverdue) deptOverdue += 1;
          if (dl.isDueSoon) deptDueSoon += 1;

          const tKey = `${uid}:${t.id}`;
          const tActions = actionsByTaskKey.get(tKey) || [];
          const thisWeekActs = tActions.filter((a) => a.dayKey >= thisWeekStart && a.dayKey <= thisWeekEnd);
          const nextWeekActs = tActions.filter((a) => a.dayKey >= nextWeekStart && a.dayKey <= nextWeekEnd);
          const hasNextWeekDue = dl.deadlineDate && dl.deadlineDate >= nextWeekStart && dl.deadlineDate <= nextWeekEnd;

          if (nextWeekActs.length > 0 || hasNextWeekDue) {
            nextWeekTaskKeys.add(tKey);
          }

          const pastOrCurrent = tActions.filter((a) => a.dayKey <= thisWeekEnd);
          let latestAct = null;
          if (pastOrCurrent.length) {
            const doneOnes = pastOrCurrent.filter((a) => a.done || a.status === "done");
            latestAct = doneOnes.length ? doneOnes[doneOnes.length - 1] : pastOrCurrent[pastOrCurrent.length - 1];
          } else if (nextWeekActs.length) {
            latestAct = nextWeekActs[0];
          }

          const ownerName = m.displayName || m.username || "";
          const projectName = t.projectId && (!visibleProjSet || visibleProjSet.has(Number(t.projectId)))
            ? String(t.projectName || "")
            : "";

          const score =
            (isBlocked ? 55 : 0) +
            (dl.isOverdue ? 45 : dl.isDueSoon ? 30 : 0) +
            (thisWeekActs.length ? 40 : 0) +
            (nextWeekActs.length || hasNextWeekDue ? 25 : 0) +
            (t.priority === "高" ? 20 : t.priority === "中" ? 8 : 0) +
            (projectName ? 12 : 0) +
            (latestAct ? 10 : 0) +
            (hasThisWeekTaskTouch ? 5 : 0);

          const latestActionText = isBlocked && t.blockerReason
            ? safeClipUnicode(`阻塞：${t.blockerReason}`, 100)
            : latestAct
              ? formatActionText(latestAct, t.name, 100)
              : safeClipUnicode(t.description || (t.status === "待启动" ? "待启动" : "推进中"), 90);

          candidateHighlights.push({
            score,
            priorityRank: pRank[t.priority] ?? 9,
            updatedDay: updatedDay || "",
            taskId: t.id,
            workspaceUserId: uid,
            briefId: `dh:${root.id}:${uid}:${t.id}`,
            name: safeClipUnicode(t.name, 80),
            projectName,
            ownerName,
            collaboratorCount: countCollaborators(t.participants, ownerName),
            deadlineDate: dl.deadlineDate,
            blocked: isBlocked,
            overdue: dl.isOverdue,
            dueSoon: dl.isDueSoon,
            latestDay: latestAct?.dayKey || "",
            latestAction: latestActionText,
            aiSummary: "",
            recentActions: thisWeekActs.slice(-4).map((a) => formatActionText(a, t.name, 110))
          });
        }

        if (uThisWeekActs.length > 0 || uThisWeekInbox.length > 0 || hasThisWeekTaskTouch) {
          membersActive += 1;
        }
      }

      candidateHighlights.sort((a, b) =>
        (b.score - a.score) ||
        (a.priorityRank - b.priorityRank) ||
        String(b.updatedDay).localeCompare(String(a.updatedDay))
      );

      totalActiveTasks += activeTasks;
      totalMonthCompleted += monthCompletedTasks;
      totalActiveMembers += membersActive;

      const subNames = childNamesByRoot.get(root.id) || [];
      const deptRate = deptThisWeekTotal > 0 ? Math.round((deptThisWeekDone / deptThisWeekTotal) * 100) : null;
      const isSilent = activeTasks === 0 && membersActive === 0 && deptThisWeekTotal === 0;
      const hasAlert = (deptBlocked + deptOverdue + deptDueSoon) > 0;
      const deptSt = isSilent
        ? { status: "silent", statusLabel: "未填报" }
        : pickStatusMeta({
            blockedCount: deptBlocked,
            overdueCount: deptOverdue,
            dueSoonCount: deptDueSoon,
            done: deptThisWeekDone,
            total: deptThisWeekTotal
          });

      departmentCards.push({
        departmentId: root.id,
        briefId: `dept:${root.id}`,
        name: root.name,
        subLabel: subNames.length ? `含 ${subNames.slice(0, 3).join(" · ")}` : (root.description || ""),
        leaderLabel: uniqueLeaders.join(" / "),
        membersTotal: members.length,
        membersActive,
        activeTasks,
        monthCompletedTasks,
        thisWeekDone: deptThisWeekDone,
        thisWeekTotal: deptThisWeekTotal,
        thisWeekRate: deptRate,
        nextWeekTotal: deptNextWeekTotal,
        nextWeekCount: nextWeekTaskKeys.size,
        blockedCount: deptBlocked,
        overdueCount: deptOverdue,
        dueSoonCount: deptDueSoon,
        hasAlert,
        isSilent,
        status: deptSt.status,
        statusLabel: deptSt.statusLabel,
        highlights: candidateHighlights.slice(0, 3).map(({ score: _s, priorityRank: _p, updatedDay: _u, ...rest }) => rest),
        _sortOrder: root.sortOrder
      });
    }

    departmentCards.sort((a, b) => {
      const aHas = (a.activeTasks > 0 || a.membersActive > 0) ? 1 : 0;
      const bHas = (b.activeTasks > 0 || b.membersActive > 0) ? 1 : 0;
      if (bHas !== aHas) return bHas - aHas;
      if (b.activeTasks !== a.activeTasks) return b.activeTasks - a.activeTasks;
      if (b.membersActive !== a.membersActive) return b.membersActive - a.membersActive;
      return a._sortOrder - b._sortOrder;
    });

    escalationCandidates.sort((a, b) =>
      (a.rank - b.rank) ||
      (a.priorityRank - b.priorityRank) ||
      String(a.deadlineDate || "9999").localeCompare(String(b.deadlineDate || "9999"))
    );
    const escalations = escalationCandidates.slice(0, 6).map(({ rank: _r, priorityRank: _p, ...rest }) => rest);

    // Next-week company milestones (deadlines first, then scheduled plans)
    const milestoneCandidates = [];
    const seenMilestoneKey = new Set();

    for (const t of tasks || []) {
      if (t.isArchived || t.status === "已完成") continue;
      if (t.deadlineMode !== "date" || !isValidIsoDay(t.deadlineDate)) continue;
      if (t.deadlineDate < nextWeekStart || t.deadlineDate > nextWeekEnd) continue;
      const uid = Number(t.workspaceUserId);
      const u = userMap.get(uid);
      if (!u) continue;
      const rootId = resolveRootDepartmentId(u.departmentId, deptMap);
      const rootDept = rootId ? deptMap.get(rootId) : null;
      const key = `${uid}:${t.id}:${t.deadlineDate}`;
      seenMilestoneKey.add(key);
      milestoneCandidates.push({
        day: t.deadlineDate,
        weekday: weekdayShortLabel(t.deadlineDate),
        title: safeClipUnicode(t.name, 70),
        taskName: safeClipUnicode(t.name, 70),
        taskId: t.id,
        workspaceUserId: uid,
        projectId: t.projectId ? Number(t.projectId) : null,
        departmentId: rootDept?.id || u.departmentId || null,
        departmentName: rootDept?.name || u.departmentName || "管理层",
        ownerName: u.displayName || u.username || "",
        kind: "deadline",
        priorityRank: pRank[t.priority] ?? 9
      });
    }

    for (const a of dailyActions || []) {
      if (!a || a.status === "canceled" || !isValidIsoDay(a.dayKey)) continue;
      if (a.dayKey < nextWeekStart || a.dayKey > nextWeekEnd) continue;
      const uid = Number(a.workspaceUserId);
      const u = userMap.get(uid);
      const t = taskByKey.get(`${uid}:${a.taskId}`);
      if (!u || !t || t.isArchived || t.status === "已完成") continue;
      const key = `${uid}:${a.taskId}:${a.dayKey}`;
      if (seenMilestoneKey.has(key)) continue;
      seenMilestoneKey.add(key);
      const rootId = resolveRootDepartmentId(u.departmentId, deptMap);
      const rootDept = rootId ? deptMap.get(rootId) : null;
      milestoneCandidates.push({
        day: a.dayKey,
        weekday: weekdayShortLabel(a.dayKey),
        title: formatActionText(a, t.name, 70),
        taskName: safeClipUnicode(t.name, 70),
        taskId: t.id,
        workspaceUserId: uid,
        projectId: t.projectId ? Number(t.projectId) : null,
        departmentId: rootDept?.id || u.departmentId || null,
        departmentName: rootDept?.name || u.departmentName || "管理层",
        ownerName: u.displayName || u.username || "",
        kind: "plan",
        priorityRank: pRank[t.priority] ?? 9
      });
    }

    milestoneCandidates.sort((a, b) =>
      String(a.day).localeCompare(String(b.day)) ||
      ((a.kind === "deadline" ? 0 : 1) - (b.kind === "deadline" ? 0 : 1)) ||
      (a.priorityRank - b.priorityRank)
    );
    const nextWeekMilestones = milestoneCandidates
      .slice(0, 10)
      .map(({ priorityRank: _p, ...rest }) => rest);

    const activeDepts = departmentCards.filter((d) => !d.isSilent).length;
    const projectAvgPct = projectCards.length > 0
      ? Math.round(projectCards.reduce((sum, p) => sum + p.progressPct, 0) / projectCards.length)
      : null;

    return {
      mode: "company",
      todayKey: safeToday,
      scopeLabel: scopeLabel || "全公司",
      thisWeek: { startDay: thisWeekStart, endDay: thisWeekEnd },
      nextWeek: { startDay: nextWeekStart, endDay: nextWeekEnd },
      summary: {
        activeTasks: totalActiveTasks,
        monthCompletedTasks: totalMonthCompleted,
        nextWeekMilestonesCount: nextWeekMilestones.length,
        activeDepts,
        totalDepts: departmentCards.length,
        activeMembers: totalActiveMembers,
        totalMembers: totalDeptMembers || users.length,
        projectCount: projectCards.length,
        projectAvgPct,
        thisWeekDone: companyThisWeekDone,
        thisWeekTotal: companyThisWeekTotal,
        thisWeekRate: companyThisWeekTotal > 0 ? Math.round((companyThisWeekDone / companyThisWeekTotal) * 100) : null,
        nextWeekTotal: companyNextWeekTotal,
        blockedCount: companyBlockedCount,
        overdueCount: companyOverdueCount,
        dueSoonCount: companyDueSoonCount,
        riskCount: companyBlockedCount + companyOverdueCount + companyDueSoonCount
      },
      projects: projectCards,
      escalations,
      departments: departmentCards.map(({ _sortOrder: _o, ...rest }) => rest),
      nextWeekMilestones
    };
  }

  // ==================== MODE 2: HOLISTIC DEPARTMENT LEADER VIEW ====================
  const subTeamSet = new Set();
  for (const u of users || []) {
    if (u.departmentName) subTeamSet.add(u.departmentName);
  }
  const subTeams = subTeamSet.size >= 2 ? [...subTeamSet] : [];

  const mentionMap = buildUserMentionMap(users || []);
  const collabByUser = new Map();
  for (const t of tasks || []) {
    if (t.isArchived || t.status === "已完成" || !t.participants || !t.participants.includes("@")) continue;
    const ownerUid = Number(t.workspaceUserId);
    const owner = userMap.get(ownerUid);
    if (!owner) continue;
    const matched = resolveMentionedUsers(t.participants, mentionMap);
    for (const [collabUid] of matched.entries()) {
      if (collabUid === ownerUid) continue;
      let list = collabByUser.get(collabUid);
      if (!list) {
        list = [];
        collabByUser.set(collabUid, list);
      }
      if (list.length < 6) {
        list.push({
          workspaceUserId: ownerUid,
          ownerName: owner.displayName || owner.username || "",
          taskId: t.id,
          name: safeClipUnicode(t.name, 70),
          deadlineDate: t.deadlineMode === "date" && isValidIsoDay(t.deadlineDate) ? t.deadlineDate : ""
        });
      }
    }
  }

  let thisWeekActiveMembers = 0;
  let nextWeekActiveMembers = 0;
  let thisWeekTotal = 0;
  let thisWeekDone = 0;
  let nextWeekTotal = 0;
  let deptActiveTasks = 0;
  let deptHighPriorityTasks = 0;
  let deptMonthCompleted = 0;
  let deptBlockedCount = 0;
  let deptOverdueCount = 0;
  let deptDueSoonCount = 0;
  const allThisWeekItemsForRhythm = [];
  const allNextWeekItemsForRhythm = [];
  const deptRisks = [];

  // Aggregate department workstreams (by visible projectId first, otherwise by trimmed task name)
  const buildWorkstreamBuckets = () => new Map();
  const thisWeekWsMap = buildWorkstreamBuckets();
  const nextWeekWsMap = buildWorkstreamBuckets();

  const ensureWsBucket = (wsMap, { key, kind, projectId, name, priority }) => {
    let b = wsMap.get(key);
    if (!b) {
      b = {
        key,
        briefId: `ws:${key}`,
        kind,
        projectId: projectId || null,
        name: safeClipUnicode(name, 70),
        priority: priority || "中",
        priorityRank: pRank[priority] ?? 1,
        done: 0,
        total: 0,
        activeTaskCount: 0,
        blockedCount: 0,
        overdueCount: 0,
        dueSoonCount: 0,
        nearestDeadline: "",
        peopleMap: new Map(),
        details: [],
        seenTasks: new Set()
      };
      wsMap.set(key, b);
    } else if ((pRank[priority] ?? 9) < b.priorityRank) {
      b.priority = priority;
      b.priorityRank = pRank[priority] ?? 9;
    }
    return b;
  };

  for (const t of tasks || []) {
    const uid = Number(t.workspaceUserId);
    const u = userMap.get(uid);
    if (!u) continue;
    const isArchived = Boolean(t.isArchived);
    const isDone = isArchived || t.status === "已完成";
    const archivedDay = beijingDateKeyFromValue(t.archivedAt);
    const updatedDay = beijingDateKeyFromValue(t.updatedAt);

    if (isDone) {
      const doneDay = archivedDay || updatedDay;
      if (doneDay && doneDay >= monthStart && doneDay <= monthEnd) deptMonthCompleted += 1;
      continue;
    }

    deptActiveTasks += 1;
    if (t.priority === "高") deptHighPriorityTasks += 1;
    const dl = computeDeadlineState(t, safeToday, dueSoonLimit);
    const isBlocked = Boolean(t.blocked);
    if (isBlocked) deptBlockedCount += 1;
    if (dl.isOverdue) deptOverdueCount += 1;
    if (dl.isDueSoon) deptDueSoonCount += 1;

    const ownerName = u.displayName || u.username || "";
    const hasVisibleProj = t.projectId && (!visibleProjSet || visibleProjSet.has(Number(t.projectId))) && t.projectName;
    const wsKey = hasVisibleProj
      ? `proj:${Number(t.projectId)}`
      : `task:${String(t.name || t.id).trim().toLowerCase()}`;
    const wsName = hasVisibleProj ? String(t.projectName) : String(t.name || "未命名任务");
    const wsKind = hasVisibleProj ? "project" : "task";

    const tKey = `${uid}:${t.id}`;
    const tActions = actionsByTaskKey.get(tKey) || [];
    const tThisWeek = tActions.filter((a) => a.dayKey >= thisWeekStart && a.dayKey <= thisWeekEnd);
    const tNextWeek = tActions.filter((a) => a.dayKey >= nextWeekStart && a.dayKey <= nextWeekEnd);

    if (isBlocked || dl.isOverdue || dl.isDueSoon) {
      const kind = isBlocked ? "blocked" : dl.isOverdue ? "overdue" : "due_soon";
      deptRisks.push({
        rank: isBlocked ? 0 : dl.isOverdue ? 1 : 2,
        priorityRank: pRank[t.priority] ?? 9,
        kind,
        badge: isBlocked ? "阻塞" : dl.isOverdue ? "逾期" : "临期",
        title: safeClipUnicode(t.name, 70),
        ownerName,
        workstreamKey: wsKey,
        workstreamName: safeClipUnicode(wsName, 60),
        workspaceUserId: uid,
        taskId: t.id,
        deadlineDate: dl.deadlineDate,
        detail: isBlocked
          ? safeClipUnicode(t.blockerReason || "当前存在阻塞待协调", 120)
          : dl.isOverdue
            ? `原定截止 ${dl.deadlineDate}，已逾期`
            : `截止 ${dl.deadlineDate}，临近交付`
      });
    }

    // Add to this-week workstreams if it has this-week actions OR is blocked/overdue/dueSoon/high-priority active
    const includeThisWeek = tThisWeek.length > 0 || isBlocked || dl.isOverdue || dl.isDueSoon || t.priority === "高" || t.status === "进行中";
    if (includeThisWeek) {
      const b = ensureWsBucket(thisWeekWsMap, {
        key: wsKey,
        kind: wsKind,
        projectId: hasVisibleProj ? Number(t.projectId) : null,
        name: wsName,
        priority: t.priority
      });
      if (!b.seenTasks.has(tKey)) {
        b.seenTasks.add(tKey);
        b.activeTaskCount += 1;
        if (isBlocked) b.blockedCount += 1;
        if (dl.isOverdue) b.overdueCount += 1;
        if (dl.isDueSoon) b.dueSoonCount += 1;
        if (dl.deadlineDate && (!b.nearestDeadline || dl.deadlineDate < b.nearestDeadline)) {
          b.nearestDeadline = dl.deadlineDate;
        }
      }
      b.peopleMap.set(uid, { id: uid, name: ownerName, username: u.username });
      for (const a of tThisWeek) {
        const done = Boolean(a.done || a.status === "done");
        b.total += 1;
        if (done) b.done += 1;
        b.details.push({
          day: a.dayKey,
          weekday: weekdayShortLabel(a.dayKey),
          ownerName,
          workspaceUserId: uid,
          taskId: t.id,
          taskName: safeClipUnicode(t.name, 65),
          done,
          blocked: isBlocked,
          blockerReason: isBlocked ? safeClipUnicode(t.blockerReason || "", 120) : "",
          deadlineDate: dl.deadlineDate,
          text: formatActionText(a, t.name, 200)
        });
      }
      if (!tThisWeek.length) {
        b.details.push({
          day: "",
          weekday: "",
          ownerName,
          workspaceUserId: uid,
          taskId: t.id,
          taskName: safeClipUnicode(t.name, 65),
          done: false,
          blocked: isBlocked,
          blockerReason: isBlocked ? safeClipUnicode(t.blockerReason || "", 120) : "",
          deadlineDate: dl.deadlineDate,
          text: safeClipUnicode(t.blockerReason || t.description || `${t.status || "推进中"}`, 160)
        });
      }
    }

    const hasNextWeekDue = dl.deadlineDate && dl.deadlineDate >= nextWeekStart && dl.deadlineDate <= nextWeekEnd;
    if (tNextWeek.length > 0 || hasNextWeekDue) {
      const nb = ensureWsBucket(nextWeekWsMap, {
        key: wsKey,
        kind: wsKind,
        projectId: hasVisibleProj ? Number(t.projectId) : null,
        name: wsName,
        priority: t.priority
      });
      if (!nb.seenTasks.has(tKey)) {
        nb.seenTasks.add(tKey);
        nb.activeTaskCount += 1;
        if (dl.deadlineDate && (!nb.nearestDeadline || dl.deadlineDate < nb.nearestDeadline)) {
          nb.nearestDeadline = dl.deadlineDate;
        }
      }
      nb.peopleMap.set(uid, { id: uid, name: ownerName, username: u.username });
      for (const a of tNextWeek) {
        nb.total += 1;
        nb.details.push({
          day: a.dayKey,
          weekday: weekdayShortLabel(a.dayKey),
          ownerName,
          workspaceUserId: uid,
          taskId: t.id,
          taskName: safeClipUnicode(t.name, 65),
          done: false,
          blocked: false,
          blockerReason: "",
          deadlineDate: dl.deadlineDate,
          text: formatActionText(a, t.name, 200)
        });
      }
    }
  }

  const finalizeWorkstreams = (wsMap, isNextWeek = false) => [...wsMap.values()]
    .map((b) => {
      b.details.sort((x, y) =>
        (Number(Boolean(y.blocked)) - Number(Boolean(x.blocked))) ||
        String(y.day || "").localeCompare(String(x.day || ""))
      );
      const latest = b.details[0] || null;
      const st = pickStatusMeta({
        blockedCount: b.blockedCount,
        overdueCount: b.overdueCount,
        dueSoonCount: b.dueSoonCount,
        done: b.done,
        total: b.total,
        isNextWeek
      });
      const progressPct = b.total > 0 ? Math.round((b.done / b.total) * 100) : 0;
      const fallbackSummary = latest
        ? `${latest.day ? `${latest.day.slice(5)} ` : ""}${latest.ownerName}：${latest.text}`
        : `当前 ${b.activeTaskCount} 项任务推进中`;
      return {
        key: b.key,
        briefId: b.briefId,
        kind: b.kind,
        projectId: b.projectId,
        name: b.name,
        priority: b.priority,
        done: b.done,
        total: b.total,
        progressPct,
        activeTaskCount: b.activeTaskCount,
        blockedCount: b.blockedCount,
        overdueCount: b.overdueCount,
        dueSoonCount: b.dueSoonCount,
        status: st.status,
        statusLabel: st.statusLabel,
        nearestDeadline: b.nearestDeadline,
        people: [...b.peopleMap.values()].slice(0, 6),
        fallbackSummary: safeClipUnicode(fallbackSummary, 110),
        aiSummary: "",
        details: b.details.slice(0, 20),
        _priorityRank: b.priorityRank
      };
    })
    .sort((a, b) =>
      ((b.blockedCount + b.overdueCount) - (a.blockedCount + a.overdueCount)) ||
      (b.dueSoonCount - a.dueSoonCount) ||
      (b.total - a.total) ||
      (a._priorityRank - b._priorityRank) ||
      (b.activeTaskCount - a.activeTaskCount)
    )
    .map(({ _priorityRank: _pr, ...rest }) => rest);

  const allThisWeekWorkstreams = finalizeWorkstreams(thisWeekWsMap, false);
  const allNextWeekWorkstreams = finalizeWorkstreams(nextWeekWsMap, true);

  let highLoadMembers = 0;
  let normalLoadMembers = 0;
  let lightLoadMembers = 0;

  const memberRows = (users || []).map((u) => {
    const uid = Number(u.id);
    const uTasks = tasksByUser.get(uid) || [];
    const uActions = actionsByUser.get(uid) || [];
    const uInbox = getInboxForUser(uid);
    const uCollabTasks = collabByUser.get(uid) || [];

    const collectWindowItems = (startDay, endDay) => {
      const items = [];
      const coveredTaskDays = new Set();
      for (const a of uActions) {
        if (a.dayKey < startDay || a.dayKey > endDay) continue;
        const t = taskByKey.get(`${uid}:${a.taskId}`);
        const taskName = safeClipUnicode(t?.name || "任务事项", 60);
        const text = formatActionText(a, taskName, 220);
        coveredTaskDays.add(`${a.taskId}:${a.dayKey}`);
        items.push({
          day: a.dayKey,
          weekday: weekdayShortLabel(a.dayKey),
          taskId: a.taskId,
          taskName,
          text,
          done: Boolean(a.done || a.status === "done"),
          isInbox: false
        });
      }
      const projStart = startDay > safeToday ? startDay : safeToday;
      if (projStart <= endDay) {
        for (const t of uTasks) {
          if (t.isArchived || t.status === "已完成" || t.status === "已搁置" || !t.recurrence) continue;
          const maxDay = t.deadlineMode === "date" && isValidIsoDay(t.deadlineDate) && t.deadlineDate < endDay
            ? t.deadlineDate
            : endDay;
          let cur = projStart;
          for (let step = 0; step < 14 && cur && cur <= maxDay; step += 1) {
            if (!coveredTaskDays.has(`${t.id}:${cur}`) && doesRecurrenceMatchDayServer(t.recurrence, cur)) {
              const taskName = safeClipUnicode(t.name || "周期任务", 60);
              items.push({
                day: cur,
                weekday: weekdayShortLabel(cur),
                taskId: t.id,
                taskName,
                text: taskName,
                done: false,
                isInbox: false,
                isRecurring: true
              });
            }
            cur = shiftIsoDay(cur, 1);
          }
        }
      }
      for (const ib of uInbox) {
        if (!ib || !isValidIsoDay(ib.day) || ib.day < startDay || ib.day > endDay) continue;
        const cleanText = safeClipUnicode(ib.text || "", 200);
        if (!cleanText) continue;
        items.push({
          day: ib.day,
          weekday: weekdayShortLabel(ib.day),
          taskId: "",
          taskName: "今日小事",
          text: cleanText,
          done: Boolean(ib.done),
          isInbox: true
        });
      }
      items.sort((a, b) => String(a.day).localeCompare(String(b.day)));
      return items.slice(0, 30);
    };

    const thisWeekItems = collectWindowItems(thisWeekStart, thisWeekEnd);
    const nextWeekItems = collectWindowItems(nextWeekStart, nextWeekEnd);

    for (const it of thisWeekItems) allThisWeekItemsForRhythm.push(it);
    for (const it of nextWeekItems) allNextWeekItemsForRhythm.push(it);

    const thisWeekTaskIds = new Set(thisWeekItems.filter((i) => !i.isInbox && i.taskId).map((i) => String(i.taskId)));
    const activeUserTasks = uTasks.filter((t) => !t.isArchived && t.status !== "已完成");
    const ongoingTasks = activeUserTasks
      .filter((t) => !thisWeekTaskIds.has(String(t.id)))
      .slice(0, 5)
      .map((t) => ({
        taskId: t.id,
        name: safeClipUnicode(t.name, 70),
        priority: t.priority || "中",
        deadlineDate: t.deadlineMode === "date" && isValidIsoDay(t.deadlineDate) ? t.deadlineDate : ""
      }));

    let uBlocked = 0;
    let uOverdue = 0;
    for (const t of activeUserTasks) {
      if (t.blocked) uBlocked += 1;
      const dl = computeDeadlineState(t, safeToday, dueSoonLimit);
      if (dl.isOverdue) uOverdue += 1;
    }

    const uThisDone = thisWeekItems.filter((i) => i.done).length;
    const uThisTotal = thisWeekItems.length;

    // Distinct core focus names (top 3 tasks/projects this person is working on)
    const focusCounts = new Map();
    for (const it of thisWeekItems) {
      if (it.isInbox) continue;
      focusCounts.set(it.taskName, (focusCounts.get(it.taskName) || 0) + 1);
    }
    const focusTags = [...focusCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name)
      .slice(0, 3);
    if (!focusTags.length && ongoingTasks.length) {
      focusTags.push(...ongoingTasks.slice(0, 2).map((t) => t.name));
    }
    if (!focusTags.length && uCollabTasks.length) {
      focusTags.push(...uCollabTasks.slice(0, 2).map((t) => t.name));
    }

    const loadMeta = resolveMemberLoad({
      blockedCount: uBlocked,
      overdueCount: uOverdue,
      thisWeekTotal: uThisTotal,
      activeTaskCount: activeUserTasks.length
    });
    if (loadMeta.loadLevel === "high" || (loadMeta.loadLevel === "risk" && uThisTotal >= 15)) highLoadMembers += 1;
    else if (loadMeta.loadLevel === "normal" || loadMeta.loadLevel === "risk") normalLoadMembers += 1;
    else lightLoadMembers += 1;

    if (thisWeekItems.length > 0 || ongoingTasks.length > 0 || uCollabTasks.length > 0) thisWeekActiveMembers += 1;
    if (nextWeekItems.length > 0) nextWeekActiveMembers += 1;
    thisWeekTotal += uThisTotal;
    thisWeekDone += uThisDone;
    nextWeekTotal += nextWeekItems.length;

    return {
      user: {
        id: u.id,
        username: u.username,
        displayName: u.displayName || u.username,
        jobTitle: u.jobTitle || "",
        departmentId: u.departmentId || null,
        departmentName: u.departmentName || "",
        deptRole: u.deptRole || "member"
      },
      thisWeekItems,
      nextWeekItems,
      ongoingTasks,
      collabTasks: uCollabTasks,
      thisWeekDone: uThisDone,
      thisWeekTotal: uThisTotal,
      nextWeekTotal: nextWeekItems.length,
      activeTaskCount: activeUserTasks.length,
      blockedCount: uBlocked,
      overdueCount: uOverdue,
      focusTags,
      loadLevel: loadMeta.loadLevel,
      loadLabel: loadMeta.loadLabel
    };
  });

  memberRows.sort((a, b) => {
    const aHas = (a.thisWeekItems.length > 0 || a.nextWeekItems.length > 0 || a.ongoingTasks.length > 0 || a.collabTasks.length > 0) ? 1 : 0;
    const bHas = (b.thisWeekItems.length > 0 || b.nextWeekItems.length > 0 || b.ongoingTasks.length > 0 || b.collabTasks.length > 0) ? 1 : 0;
    if (bHas !== aHas) return bHas - aHas;
    const rankDiff = managerSortRank(a.user) - managerSortRank(b.user);
    if (rankDiff !== 0) return rankDiff;
    if (b.thisWeekItems.length !== a.thisWeekItems.length) return b.thisWeekItems.length - a.thisWeekItems.length;
    return String(a.user.displayName).localeCompare(String(b.user.displayName), "zh-CN");
  });

  deptRisks.sort((a, b) =>
    (a.rank - b.rank) ||
    (a.priorityRank - b.priorityRank) ||
    String(a.deadlineDate || "9999").localeCompare(String(b.deadlineDate || "9999"))
  );

  return {
    mode: "department",
    canGoBackToCompany: Boolean(canGoBackToCompany),
    departmentId: departmentId || null,
    todayKey: safeToday,
    scopeLabel: scopeLabel || "本部门",
    thisWeek: { startDay: thisWeekStart, endDay: thisWeekEnd },
    nextWeek: { startDay: nextWeekStart, endDay: nextWeekEnd },
    subTeams,
    summary: {
      memberCount: memberRows.length,
      thisWeekActiveMembers,
      nextWeekActiveMembers,
      thisWeekTotal,
      thisWeekDone,
      thisWeekRate: thisWeekTotal > 0 ? Math.round((thisWeekDone / thisWeekTotal) * 100) : null,
      nextWeekTotal,
      activeTasks: deptActiveTasks,
      highPriorityTasks: deptHighPriorityTasks,
      monthCompletedTasks: deptMonthCompleted,
      workstreamCount: allThisWeekWorkstreams.length,
      nextWeekWorkstreamCount: allNextWeekWorkstreams.length,
      blockedCount: deptBlockedCount,
      overdueCount: deptOverdueCount,
      dueSoonCount: deptDueSoonCount,
      riskCount: deptBlockedCount + deptOverdueCount + deptDueSoonCount,
      highLoadMembers,
      normalLoadMembers,
      lightLoadMembers
    },
    workstreams: allThisWeekWorkstreams.slice(0, 30),
    nextWeekWorkstreams: allNextWeekWorkstreams.slice(0, 30),
    thisWeekRhythm: buildDailyRhythm(thisWeekStart, safeToday, allThisWeekItemsForRhythm),
    nextWeekRhythm: buildDailyRhythm(nextWeekStart, safeToday, allNextWeekItemsForRhythm),
    risks: deptRisks.slice(0, 6).map(({ rank: _r, priorityRank: _p, ...rest }) => rest),
    members: memberRows
  };
}

/**
 * Pure helper: extract compact brief items & deterministic SHA-256 fingerprint for AI caching.
 */
export function buildLeadershipBriefInput(payload) {
  if (!payload) return { cacheKey: "", fingerprint: "", items: [] };
  const weekStart = payload.thisWeek?.startDay || payload.todayKey || "unknown";
  const cacheKey = payload.mode === "company"
    ? `company:${weekStart}`
    : `dept:${payload.departmentId || "all"}:${weekStart}`;

  const items = [];
  if (payload.mode === "company") {
    for (const p of (payload.projects || []).slice(0, 8)) {
      const evidence = (p.items || [])
        .filter((it) => it.window !== "nextWeek")
        .slice(0, 5)
        .map((it) => `${it.day ? `${it.day.slice(5)} ` : ""}${it.ownerName}(${it.departmentName}): ${it.text}${it.blocked ? ` [阻塞:${it.blockerReason || "待协调"}]` : ""}`);
      if (!evidence.length && !p.fallbackSummary) continue;
      items.push({
        id: p.briefId,
        name: p.name,
        progress: p.thisWeekTotal > 0 ? `本周完成${p.thisWeekDone}/${p.thisWeekTotal}` : `在推${p.activeTaskCount}项`,
        deadline: p.nearestDeadline || "",
        evidence: evidence.length ? evidence : [p.fallbackSummary]
      });
    }
    for (const d of (payload.departments || []).slice(0, 10)) {
      for (const h of (d.highlights || []).slice(0, 3)) {
        const evidence = (h.recentActions || []).length ? h.recentActions : [h.latestAction];
        if (!evidence.filter(Boolean).length) continue;
        items.push({
          id: h.briefId,
          name: `${d.name} - ${h.name}`,
          progress: h.blocked ? "阻塞中" : h.overdue ? "已逾期" : "推进中",
          deadline: h.deadlineDate || "",
          evidence: evidence.filter(Boolean).slice(0, 4)
        });
      }
    }
  } else {
    for (const ws of (payload.workstreams || []).slice(0, 8)) {
      const evidence = (ws.details || [])
        .slice(0, 5)
        .map((it) => `${it.day ? `${it.day.slice(5)} ` : ""}${it.ownerName}: ${it.text}${it.blocked ? ` [阻塞:${it.blockerReason || "待协调"}]` : ""}`);
      if (!evidence.length) continue;
      items.push({
        id: ws.briefId,
        name: ws.name,
        progress: ws.total > 0 ? `本周完成${ws.done}/${ws.total}` : `在推${ws.activeTaskCount}项`,
        deadline: ws.nearestDeadline || "",
        evidence
      });
    }
  }

  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify(items))
    .digest("hex");

  return { cacheKey, fingerprint, items };
}

/**
 * Pure helper: parse LLM JSON output using short slot keys (k0, k1, ...) or direct briefId keys,
 * returning a sanitized map keyed by real briefId.
 */
export function parseLeadershipBriefLlmOutput(rawText, items = []) {
  const parsed = extractJsonFromText(rawText || "");
  if (!parsed || typeof parsed !== "object") return {};

  const slotToBriefId = new Map();
  const allowedBriefIds = new Set();
  (items || []).forEach((item, idx) => {
    if (!item?.id) return;
    slotToBriefId.set(`k${idx}`, item.id);
    allowedBriefIds.add(item.id);
  });

  const cleanLine = (val) => safeClipUnicode(
    normalizeAiText(String(val || ""), { stripMarkdown: true }).replace(/\s+/g, " ").trim(),
    120
  );

  const out = {};
  const assignEntry = (rawKey, rawVal) => {
    const key = String(rawKey || "").trim();
    const briefId = slotToBriefId.get(key) || (allowedBriefIds.has(key) ? key : "");
    if (!briefId) return;
    const text = typeof rawVal === "string"
      ? rawVal
      : (rawVal && typeof rawVal === "object" ? (rawVal.summary || rawVal.text || "") : "");
    const line = cleanLine(text);
    if (line) out[briefId] = line;
  };

  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (entry && typeof entry === "object") {
        assignEntry(entry.k ?? entry.id, entry.summary ?? entry.text ?? entry.value);
      }
    }
    return out;
  }

  const mapObj = parsed.summaries && typeof parsed.summaries === "object" && !Array.isArray(parsed.summaries)
    ? parsed.summaries
    : (Array.isArray(parsed.summaries) ? null : parsed);

  if (mapObj) {
    for (const [k, v] of Object.entries(mapObj)) {
      assignEntry(k, v);
    }
  } else if (Array.isArray(parsed.summaries)) {
    for (const entry of parsed.summaries) {
      if (entry && typeof entry === "object") {
        assignEntry(entry.k ?? entry.id, entry.summary ?? entry.text ?? entry.value);
      }
    }
  }
  return out;
}

/**
 * Pure helper: overlay cached/generated AI one-line summaries onto a dashboard payload.
 */
export function applyLeadershipBriefSummaries(payload, summariesMap = {}) {
  if (!payload || !summariesMap || typeof summariesMap !== "object") return payload;
  const cleanLine = (val) => safeClipUnicode(normalizeAiText(val || "", { stripMarkdown: true }).replace(/\s+/g, " ").trim(), 120);

  if (payload.mode === "company") {
    for (const p of payload.projects || []) {
      const s = cleanLine(summariesMap[p.briefId]);
      if (s) p.aiSummary = s;
    }
    for (const d of payload.departments || []) {
      for (const h of d.highlights || []) {
        const s = cleanLine(summariesMap[h.briefId]);
        if (s) h.aiSummary = s;
      }
    }
  } else {
    for (const ws of payload.workstreams || []) {
      const s = cleanLine(summariesMap[ws.briefId]);
      if (s) ws.aiSummary = s;
    }
  }
  return payload;
}

async function readBriefCacheRow(cacheKey) {
  if (!cacheKey) return null;
  try {
    await ensureBriefTableReady();
    const pool = getDbPool();
    const [rows] = await pool.query(
      "SELECT cache_key, fingerprint, summaries_json, model, generated_at, updated_at FROM leadership_brief_cache WHERE cache_key = ? LIMIT 1",
      [cacheKey]
    );
    if (!rows.length) return null;
    const row = rows[0];
    let summaries = {};
    try {
      const parsed = typeof row.summaries_json === "string"
        ? JSON.parse(row.summaries_json || "{}")
        : row.summaries_json;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) summaries = parsed;
    } catch {
      summaries = {};
    }
    return {
      cacheKey: row.cache_key,
      fingerprint: String(row.fingerprint || ""),
      summaries,
      model: String(row.model || ""),
      generatedAt: row.generated_at ? new Date(row.generated_at).toISOString() : null
    };
  } catch (err) {
    console.warn("[leadership-brief] read cache failed:", err?.message || err);
    return null;
  }
}

async function writeBriefCacheRow({ cacheKey, fingerprint, summaries, model }) {
  await ensureBriefTableReady();
  const pool = getDbPool();
  await pool.query(
    `INSERT INTO leadership_brief_cache (cache_key, fingerprint, summaries_json, model, generated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE
       fingerprint = VALUES(fingerprint),
       summaries_json = VALUES(summaries_json),
       model = VALUES(model),
       generated_at = CURRENT_TIMESTAMP`,
    [cacheKey, fingerprint, JSON.stringify(summaries || {}), String(model || "").slice(0, 80)]
  );
}

async function loadDashboardSourceData({ actor, users = [], visibleProjectIds = null, todayKey = "" }) {
  const safeToday = isValidIsoDay(todayKey) ? todayKey : beijingTodayKey();
  const { weekStart: thisWeekStart, weekEnd: thisWeekEnd } = getWeekBoundsFromDay(safeToday);
  const nextWeekEnd = shiftIsoDay(thisWeekEnd, 7);
  const lookbackStart = shiftIsoDay(thisWeekStart, -14);

  const presentedUsers = (users || []).map((u) => presentUserForActor(actor, u));
  const userIds = presentedUsers.map((u) => Number(u.id)).filter((id) => Number.isInteger(id) && id > 0);
  if (!userIds.length) {
    return { safeToday, presentedUsers: [], tasks: [], dailyActions: [], inboxByUser: new Map(), projects: [] };
  }

  const pool = getDbPool();
  const [[taskRows], [actionRows], [stateRows], [projectRows], [projMemberRows]] = await Promise.all([
    pool.query(
      `SELECT t.workspace_user_id, t.id, t.name, t.description, t.priority, t.status,
              t.responsible, t.participants, t.project_id, t.recurrence_json, t.blocked, t.blocker_reason,
              t.deadline_mode, t.deadline_date, t.is_archived, t.archived_at, t.updated_at,
              p.name AS project_name
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.workspace_user_id IN (?)
        ORDER BY t.is_archived ASC, t.sort_order ASC, t.updated_at DESC`,
      [userIds]
    ),
    pool.query(
      `SELECT tda.workspace_user_id, tda.task_id, tda.day_key, tda.sort_order,
              tda.title, tda.content, tda.status, tda.done
         FROM task_daily_actions tda
        WHERE tda.workspace_user_id IN (?)
          AND tda.status <> 'canceled'
          AND tda.day_key BETWEEN ? AND ?
        ORDER BY tda.day_key ASC, tda.sort_order ASC, tda.id ASC`,
      [userIds, lookbackStart, nextWeekEnd]
    ),
    pool.query(
      "SELECT user_id, data_json FROM user_states WHERE user_id IN (?)",
      [userIds]
    ),
    pool.query(
      `SELECT p.id, p.name, p.code, p.description, p.color, p.status, p.owner_user_id,
              u.display_name AS owner_name
         FROM projects p
         LEFT JOIN users u ON u.id = p.owner_user_id
        WHERE p.status = 'active'
        ORDER BY p.updated_at DESC, p.id DESC`
    ),
    pool.query("SELECT project_id, user_id, member_role FROM project_members")
  ]);

  const membersByProj = new Map();
  for (const pm of projMemberRows || []) {
    const pid = Number(pm.project_id);
    let list = membersByProj.get(pid);
    if (!list) {
      list = [];
      membersByProj.set(pid, list);
    }
    list.push({ userId: Number(pm.user_id), memberRole: pm.member_role || "member" });
  }

  const visibleProjSet = visibleProjectIds
    ? new Set([...visibleProjectIds].map(Number).filter((id) => Number.isInteger(id) && id > 0))
    : null;

  const projects = (projectRows || [])
    .filter((p) => !visibleProjSet || visibleProjSet.has(Number(p.id)))
    .map((p) => ({
      id: Number(p.id),
      name: p.name || "",
      code: p.code || "",
      description: p.description || "",
      color: p.color || "#2563EB",
      status: p.status || "active",
      ownerUserId: Number(p.owner_user_id),
      ownerName: p.owner_name || "",
      members: membersByProj.get(Number(p.id)) || []
    }));

  const tasks = taskRows.map((r) => ({
    workspaceUserId: Number(r.workspace_user_id),
    id: r.id,
    name: r.name || "",
    description: r.description || "",
    priority: r.priority || "中",
    status: r.status || "进行中",
    responsible: r.responsible || "",
    participants: r.participants || "",
    projectId: r.project_id ? Number(r.project_id) : null,
    projectName: r.project_name || "",
    recurrence: (() => {
      if (!r.recurrence_json) return null;
      try { return normalizeRecurrenceServer(JSON.parse(r.recurrence_json)); } catch { return null; }
    })(),
    blocked: Boolean(r.blocked),
    blockerReason: r.blocker_reason || "",
    deadlineMode: r.deadline_mode || "none",
    deadlineDate: r.deadline_date || "",
    isArchived: Boolean(r.is_archived),
    archivedAt: r.archived_at || null,
    updatedAt: r.updated_at || null
  }));

  const dailyActions = actionRows.map((r) => ({
    workspaceUserId: Number(r.workspace_user_id),
    taskId: r.task_id,
    dayKey: r.day_key,
    sortOrder: Number(r.sort_order || 0),
    title: r.title || "",
    content: r.content || "",
    status: r.status || (r.done ? "done" : "pending"),
    done: Boolean(r.done) || r.status === "done"
  }));

  const inboxByUser = new Map();
  for (const row of stateRows) {
    inboxByUser.set(Number(row.user_id), parseInboxArray(row.data_json));
  }

  return { safeToday, presentedUsers, tasks, dailyActions, inboxByUser, projects };
}

export async function getLeadershipDashboard({
  actor,
  mode = "department",
  todayKey = "",
  users = [],
  departments = [],
  visibleProjectIds = null,
  scopeLabel = "",
  departmentId = null,
  canGoBackToCompany = false,
  includeCachedBrief = true
}) {
  const source = await loadDashboardSourceData({ actor, users, visibleProjectIds, todayKey });

  const payload = buildLeadershipDashboardPayload({
    mode,
    todayKey: source.safeToday,
    users: source.presentedUsers,
    departments,
    projects: source.projects,
    tasks: source.tasks,
    dailyActions: source.dailyActions,
    inboxByUser: source.inboxByUser,
    visibleProjectIds,
    scopeLabel,
    departmentId,
    canGoBackToCompany
  });

  if (!includeCachedBrief) {
    return payload;
  }

  const briefInput = buildLeadershipBriefInput(payload);
  let aiAvailable = false;
  try {
    const cfg = await loadAiRuntimeConfig();
    aiAvailable = Boolean(cfg.configured && cfg.enabled);
  } catch {
    aiAvailable = false;
  }

  const cached = briefInput.items.length > 0 ? await readBriefCacheRow(briefInput.cacheKey) : null;
  const cachedHasContent = Boolean(cached && Object.keys(cached.summaries).length > 0);
  if (cachedHasContent) {
    applyLeadershipBriefSummaries(payload, cached.summaries);
  }

  let status = "unavailable";
  if (!briefInput.items.length) {
    status = "ready";
  } else if (cachedHasContent && cached.fingerprint === briefInput.fingerprint) {
    status = "ready";
  } else if (cachedHasContent) {
    status = aiAvailable ? "stale" : "ready";
  } else {
    status = aiAvailable ? "empty" : "unavailable";
  }

  payload.briefMeta = {
    available: aiAvailable,
    hasItems: briefInput.items.length > 0,
    status,
    updatedAt: cachedHasContent ? (cached?.generatedAt || null) : null,
    model: cachedHasContent ? (cached?.model || "") : ""
  };

  return payload;
}

export async function generateLeadershipBrief({
  actor,
  mode = "department",
  todayKey = "",
  users = [],
  departments = [],
  visibleProjectIds = null,
  scopeLabel = "",
  departmentId = null,
  force = false,
  signal = null
}) {
  const cfg = await loadAiRuntimeConfig();
  if (!cfg.configured || !cfg.enabled) {
    return {
      summaries: {},
      briefMeta: { available: false, hasItems: false, status: "unavailable", updatedAt: null, model: "" }
    };
  }

  const source = await loadDashboardSourceData({ actor, users, visibleProjectIds, todayKey });
  const payload = buildLeadershipDashboardPayload({
    mode,
    todayKey: source.safeToday,
    users: source.presentedUsers,
    departments,
    projects: source.projects,
    tasks: source.tasks,
    dailyActions: source.dailyActions,
    inboxByUser: source.inboxByUser,
    visibleProjectIds,
    scopeLabel,
    departmentId,
    canGoBackToCompany: false
  });

  const briefInput = buildLeadershipBriefInput(payload);
  if (!briefInput.items.length) {
    return {
      summaries: {},
      briefMeta: { available: true, hasItems: false, status: "ready", updatedAt: new Date().toISOString(), model: "" }
    };
  }

  if (!force) {
    const existing = await readBriefCacheRow(briefInput.cacheKey);
    if (existing && existing.fingerprint === briefInput.fingerprint && Object.keys(existing.summaries).length > 0) {
      return {
        summaries: existing.summaries,
        briefMeta: {
          available: true,
          hasItems: true,
          status: "ready",
          updatedAt: existing.generatedAt,
          model: existing.model
        }
      };
    }
  }

  // Deduplicate concurrent AI brief calls for the same scope+week
  const jobKey = `${briefInput.cacheKey}:${briefInput.fingerprint}`;
  if (!force && inFlightBriefJobs.has(jobKey)) {
    return inFlightBriefJobs.get(jobKey);
  }

  const runJob = (async () => {
    const systemPrompt = [
      "你是公司内部管理驾驶舱的进展提炼助手。",
      "请根据每条工作线/重点事项的原始推进记录，为管理者提炼一句简明、客观的当前进展摘要。",
      "严格要求：",
      "1. 每条控制在 22~52 个汉字，直接说已完成什么、当前卡点或关键节点是什么。",
      "2. 禁止空话套话（如“持续赋能”“全面推进”“稳步迈向新台阶”），禁止编造原始记录里没有的数字、金额或人名。",
      "3. 保持平实、干练的内部工作汇报口吻，去掉 @人名 噪声。",
      "4. 严格保留每条输入的短键 k（如 k0、k1），只输出合法 JSON 对象：{\"summaries\": {\"k0\": \"一句话进展\", \"k1\": \"一句话进展\"}}，不要输出任何额外解释。"
    ].join("\n");

    const promptItems = briefInput.items.map((item, idx) => ({
      k: `k${idx}`,
      name: item.name,
      progress: item.progress,
      ...(item.deadline ? { deadline: item.deadline } : {}),
      evidence: item.evidence
    }));

    const userPrompt = JSON.stringify({
      scope: scopeLabel || (mode === "company" ? "全公司" : "部门"),
      today: source.safeToday,
      items: promptItems
    });

    const maxTokens = Math.min(2800, Math.max(1000, promptItems.length * 110));
    const result = await callBackgroundLightLlm({
      userId: Number(actor?.id || 0),
      feature: "leadership_brief",
      systemPrompt,
      userPrompt,
      temperature: 0.15,
      maxTokens,
      timeoutMs: 36000,
      signal
    });

    const rawText = result?.content ?? result?.text ?? "";
    const cleanSummaries = parseLeadershipBriefLlmOutput(rawText, briefInput.items);
    if (!Object.keys(cleanSummaries).length) {
      console.warn("[leadership-brief] empty parsed summaries; raw preview:", String(rawText).slice(0, 260));
      throw Object.assign(new Error("AI 简报返回格式异常，请稍后重试"), { code: "AI_PARSE_ERROR" });
    }

    const updatedAt = new Date().toISOString();
    const modelUsed = String(result?.model || "");
    await writeBriefCacheRow({
      cacheKey: briefInput.cacheKey,
      fingerprint: briefInput.fingerprint,
      summaries: cleanSummaries,
      model: modelUsed
    });

    return {
      summaries: cleanSummaries,
      briefMeta: {
        available: true,
        hasItems: true,
        status: "ready",
        updatedAt,
        model: modelUsed
      }
    };
  })();

  inFlightBriefJobs.set(jobKey, runJob);
  try {
    return await runJob;
  } finally {
    if (inFlightBriefJobs.get(jobKey) === runJob) {
      inFlightBriefJobs.delete(jobKey);
    }
  }
}
