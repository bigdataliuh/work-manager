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

function formatActionText(action, fallbackName = "") {
  const title = String(action?.title || "").trim();
  const content = String(action?.content || "").trim();
  if (title && content && title !== content) {
    return safeClipUnicode(`${title}：${content}`, 110);
  }
  const primary = title || content || String(fallbackName || "").trim();
  return safeClipUnicode(primary, 110);
}

/**
 * Pure aggregation engine for the simplified Leadership Dashboard.
 * Supports two clean modes:
 * - "company": per-department key workstreams + next-week company milestones
 * - "department": per-member this-week / next-week concrete items
 */
export function buildLeadershipDashboardPayload({
  mode = "department",
  todayKey = "",
  users = [],
  departments = [],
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

  const visibleProjSet = visibleProjectIds
    ? new Set([...visibleProjectIds].map(Number).filter((id) => Number.isInteger(id) && id > 0))
    : null;

  const userMap = new Map();
  for (const u of users || []) {
    userMap.set(Number(u.id), u);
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

  // ==================== MODE 1: COMPANY LEADERSHIP VIEW ====================
  if (mode === "company") {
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

    const pRank = { 高: 0, 中: 1, 低: 2 };
    const departmentCards = [];
    let totalActiveTasks = 0;
    let totalMonthCompleted = 0;
    let totalActiveMembers = 0;
    let totalDeptMembers = 0;

    for (const root of rootDepts) {
      const members = deptUsersMap.get(root.id) || [];
      totalDeptMembers += members.length;

      // Determine leader display string
      const leaders = members
        .filter((m) => m.deptRole === "manager" || managerSortRank(m) < 40)
        .sort((a, b) => managerSortRank(a) - managerSortRank(b))
        .map((m) => m.displayName || m.username)
        .filter(Boolean);
      const uniqueLeaders = [...new Set(leaders)].slice(0, 3);

      let membersActive = 0;
      let activeTasks = 0;
      let monthCompletedTasks = 0;
      const nextWeekTaskKeys = new Set();
      const candidateHighlights = [];

      for (const m of members) {
        const uid = Number(m.id);
        const uTasks = tasksByUser.get(uid) || [];
        const uActions = actionsByUser.get(uid) || [];
        const uInbox = getInboxForUser(uid);

        const hasThisWeekAction = uActions.some((a) => a.dayKey >= thisWeekStart && a.dayKey <= thisWeekEnd);
        const hasThisWeekInbox = uInbox.some((i) => isValidIsoDay(i?.day) && i.day >= thisWeekStart && i.day <= thisWeekEnd);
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

          const tKey = `${uid}:${t.id}`;
          const tActions = actionsByTaskKey.get(tKey) || [];
          const thisWeekActs = tActions.filter((a) => a.dayKey >= thisWeekStart && a.dayKey <= thisWeekEnd);
          const nextWeekActs = tActions.filter((a) => a.dayKey >= nextWeekStart && a.dayKey <= nextWeekEnd);
          const hasNextWeekDue = t.deadlineMode === "date" && isValidIsoDay(t.deadlineDate) && t.deadlineDate >= nextWeekStart && t.deadlineDate <= nextWeekEnd;

          if (nextWeekActs.length > 0 || hasNextWeekDue) {
            nextWeekTaskKeys.add(tKey);
          }

          // Pick most recent meaningful progress line (prefer actions on or before thisWeekEnd)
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
            (thisWeekActs.length ? 40 : 0) +
            (nextWeekActs.length || hasNextWeekDue ? 25 : 0) +
            (t.priority === "高" ? 20 : t.priority === "中" ? 8 : 0) +
            (projectName ? 12 : 0) +
            (latestAct ? 10 : 0) +
            (hasThisWeekTaskTouch ? 5 : 0);

          candidateHighlights.push({
            score,
            priorityRank: pRank[t.priority] ?? 9,
            updatedDay: updatedDay || "",
            taskId: t.id,
            workspaceUserId: uid,
            name: safeClipUnicode(t.name, 80),
            projectName,
            ownerName,
            collaboratorCount: countCollaborators(t.participants, ownerName),
            deadlineDate: t.deadlineMode === "date" && isValidIsoDay(t.deadlineDate) ? t.deadlineDate : "",
            latestDay: latestAct?.dayKey || "",
            latestAction: latestAct
              ? formatActionText(latestAct, t.name)
              : safeClipUnicode(t.description || (t.status === "待启动" ? "待启动" : "推进中"), 90)
          });
        }

        if (hasThisWeekAction || hasThisWeekInbox || hasThisWeekTaskTouch) {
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
      departmentCards.push({
        departmentId: root.id,
        name: root.name,
        subLabel: subNames.length ? `含 ${subNames.slice(0, 3).join(" · ")}` : (root.description || ""),
        leaderLabel: uniqueLeaders.join(" / "),
        membersTotal: members.length,
        membersActive,
        activeTasks,
        monthCompletedTasks,
        nextWeekCount: nextWeekTaskKeys.size,
        highlights: candidateHighlights.slice(0, 4).map(({ score: _s, priorityRank: _p, updatedDay: _u, ...rest }) => rest),
        _sortOrder: root.sortOrder
      });
    }

    // Active departments first (by activeTasks DESC, membersActive DESC), then silent departments by org sortOrder
    departmentCards.sort((a, b) => {
      const aHas = (a.activeTasks > 0 || a.membersActive > 0) ? 1 : 0;
      const bHas = (b.activeTasks > 0 || b.membersActive > 0) ? 1 : 0;
      if (bHas !== aHas) return bHas - aHas;
      if (b.activeTasks !== a.activeTasks) return b.activeTasks - a.activeTasks;
      if (b.membersActive !== a.membersActive) return b.membersActive - a.membersActive;
      return a._sortOrder - b._sortOrder;
    });

    // Build Next Week Milestones (deadlines first, then scheduled plans in nextWeekStart..nextWeekEnd)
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
        title: formatActionText(a, t.name),
        taskName: safeClipUnicode(t.name, 70),
        taskId: t.id,
        workspaceUserId: uid,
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

    const activeDepts = departmentCards.filter((d) => d.membersActive > 0 || d.activeTasks > 0).length;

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
        totalMembers: totalDeptMembers || users.length
      },
      departments: departmentCards.map(({ _sortOrder: _o, ...rest }) => rest),
      nextWeekMilestones
    };
  }

  // ==================== MODE 2: DEPARTMENT LEADER VIEW ====================
  const subTeamSet = new Set();
  for (const u of users || []) {
    if (u.departmentName) subTeamSet.add(u.departmentName);
  }
  const subTeams = subTeamSet.size >= 2 ? [...subTeamSet] : [];

  // Map active tasks where a scoped user is explicitly @mentioned as a collaborator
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
        const text = formatActionText(a, taskName);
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
      // Read-only projection for recurring tasks on upcoming days >= todayKey not yet materialized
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
        const cleanText = safeClipUnicode(ib.text || "", 110);
        if (!cleanText) continue;
        items.push({
          day: ib.day,
          weekday: weekdayShortLabel(ib.day),
          taskId: "",
          taskName: "临时待办",
          text: cleanText,
          done: Boolean(ib.done),
          isInbox: true
        });
      }
      items.sort((a, b) => String(a.day).localeCompare(String(b.day)));
      return items.slice(0, 25);
    };

    const thisWeekItems = collectWindowItems(thisWeekStart, thisWeekEnd);
    const nextWeekItems = collectWindowItems(nextWeekStart, nextWeekEnd);

    const thisWeekTaskIds = new Set(thisWeekItems.filter((i) => !i.isInbox && i.taskId).map((i) => String(i.taskId)));
    const ongoingTasks = uTasks
      .filter((t) => !t.isArchived && t.status !== "已完成" && !thisWeekTaskIds.has(String(t.id)))
      .slice(0, 5)
      .map((t) => ({
        taskId: t.id,
        name: safeClipUnicode(t.name, 70),
        priority: t.priority || "中",
        deadlineDate: t.deadlineMode === "date" && isValidIsoDay(t.deadlineDate) ? t.deadlineDate : ""
      }));

    if (thisWeekItems.length > 0 || ongoingTasks.length > 0 || uCollabTasks.length > 0) thisWeekActiveMembers += 1;
    if (nextWeekItems.length > 0) nextWeekActiveMembers += 1;
    thisWeekTotal += thisWeekItems.length;
    thisWeekDone += thisWeekItems.filter((i) => i.done).length;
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
      collabTasks: uCollabTasks
    };
  });

  // Sort: members with scheduled items, ongoing tasks, or collab tasks first
  memberRows.sort((a, b) => {
    const aHas = (a.thisWeekItems.length > 0 || a.nextWeekItems.length > 0 || a.ongoingTasks.length > 0 || a.collabTasks.length > 0) ? 1 : 0;
    const bHas = (b.thisWeekItems.length > 0 || b.nextWeekItems.length > 0 || b.ongoingTasks.length > 0 || b.collabTasks.length > 0) ? 1 : 0;
    if (bHas !== aHas) return bHas - aHas;
    const rankDiff = managerSortRank(a.user) - managerSortRank(b.user);
    if (rankDiff !== 0) return rankDiff;
    if (b.thisWeekItems.length !== a.thisWeekItems.length) return b.thisWeekItems.length - a.thisWeekItems.length;
    return String(a.user.displayName).localeCompare(String(b.user.displayName), "zh-CN");
  });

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
      nextWeekTotal
    },
    members: memberRows
  };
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
  canGoBackToCompany = false
}) {
  const safeToday = isValidIsoDay(todayKey) ? todayKey : beijingTodayKey();
  const { weekStart: thisWeekStart, weekEnd: thisWeekEnd } = getWeekBoundsFromDay(safeToday);
  const nextWeekEnd = shiftIsoDay(thisWeekEnd, 7);
  const lookbackStart = shiftIsoDay(thisWeekStart, -14);

  const presentedUsers = (users || []).map((u) => presentUserForActor(actor, u));
  const userIds = presentedUsers.map((u) => Number(u.id)).filter((id) => Number.isInteger(id) && id > 0);

  if (!userIds.length) {
    return buildLeadershipDashboardPayload({
      mode,
      todayKey: safeToday,
      users: [],
      departments,
      tasks: [],
      dailyActions: [],
      inboxByUser: new Map(),
      visibleProjectIds,
      scopeLabel,
      departmentId,
      canGoBackToCompany
    });
  }

  const pool = getDbPool();
  const [[taskRows], [actionRows], [stateRows]] = await Promise.all([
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
    )
  ]);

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

  return buildLeadershipDashboardPayload({
    mode,
    todayKey: safeToday,
    users: presentedUsers,
    departments,
    tasks,
    dailyActions,
    inboxByUser,
    visibleProjectIds,
    scopeLabel,
    departmentId,
    canGoBackToCompany
  });
}
