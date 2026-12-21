import {
  dateKey,
  diffDays,
  formatPlanLine,
  getCellItems,
  getIsoWeekInfo,
  getMonday,
  getMonthBounds,
  isValidDayKey,
  shiftDayKey
} from "./data.js";

const MENTION_STOP_RE = /[\s@,，。；;:：、()（）[\]【】「」『』{}<>《》"'“”‘’!?！？/—–·~]/;
const EMAIL_LOCAL_RE = /[A-Za-z0-9._+-]/;
const CN_WEEK_LABELS = ["第一周", "第二周", "第三周", "第四周", "第五周", "第六周"];
const CN_SECTION_NUMS = ["一", "二", "三", "四", "五", "六"];

/**
 * Strip raw @mentions from report body text while preserving email addresses and meaningful content.
 */
export function cleanReportMentions(rawText) {
  const input = String(rawText || "");
  if (!input) return "";

  let out = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] === "@" && (i === 0 || !EMAIL_LOCAL_RE.test(input[i - 1]))) {
      let end = i + 1;
      while (end < input.length && !MENTION_STOP_RE.test(input[end])) end += 1;
      if (end > i + 1) {
        i = end;
        continue;
      }
    }
    out += input[i];
    i += 1;
  }

  return out
    // Clean dangling role prefixes left empty after removing @mentions (e.g. "办理人 抄送")
    .replace(/(?:[，,、\s]*(?:办理人|抄送|协同人|协作者|配合人)\s*[:：]?)+(?=\s*(?:[，,、)）]|$))/g, "")
    .replace(/[（(]\s*[，,、；;：:\s]*[)）]/g, "")
    .replace(/[，,、]\s*(?=[)）])/g, "")
    .replace(/(?<=[（(])\s*[，,、]/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([，。；：、）)])/g, "$1")
    .trim();
}

export function formatShortMonthDay(dayStr) {
  if (!isValidDayKey(dayStr)) return "";
  const [, mm, dd] = dayStr.split("-");
  return `${Number(mm)}/${Number(dd)}`;
}

export function formatChineseMonthDay(dayStr) {
  if (!isValidDayKey(dayStr)) return "";
  const [, mm, dd] = dayStr.split("-");
  return `${Number(mm)}月${Number(dd)}日`;
}

export function formatDotMonthDay(dayStr) {
  if (!isValidDayKey(dayStr)) return "";
  const [, mm, dd] = dayStr.split("-");
  return `${Number(mm)}.${Number(dd)}`;
}

/**
 * Split a calendar month [monthStart .. monthEnd] into natural week buckets
 * (Mon-Sun aligned within the month bounds) for the company monthly assessment Excel layout.
 */
export function buildMonthWeekBuckets(monthStart, monthEnd) {
  if (!isValidDayKey(monthStart) || !isValidDayKey(monthEnd) || monthStart > monthEnd) {
    return [];
  }
  const buckets = [];
  let cursor = monthStart;
  let guard = 0;
  while (cursor <= monthEnd && guard < 8) {
    guard += 1;
    const dt = new Date(`${cursor}T00:00:00`);
    const dow = dt.getDay(); // 0=Sun, 1=Mon..6=Sat
    const daysToSunday = dow === 0 ? 0 : 7 - dow;
    let bucketEnd = shiftDayKey(cursor, daysToSunday);
    if (!bucketEnd || bucketEnd > monthEnd) bucketEnd = monthEnd;
    const idx = buckets.length;
    buckets.push({
      index: idx,
      label: CN_WEEK_LABELS[idx] || `第${idx + 1}周`,
      shortRange: `${formatDotMonthDay(cursor)}-${formatDotMonthDay(bucketEnd)}`,
      start: cursor,
      end: bucketEnd
    });
    cursor = shiftDayKey(bucketEnd, 1);
  }
  return buckets;
}

/**
 * Deduplicate identical daily plans across multiple days inside a task.
 * e.g. 5 days of "完成20个文物点位的图像采集工作" -> "[12/21~12/25] 完成20个文物点位的图像采集工作（5天，已完成1天）"
 */
export function dedupePlanEntries(plans = []) {
  const sorted = [...(Array.isArray(plans) ? plans : [])]
    .map((p) => ({
      day: String(p?.day || ""),
      done: Boolean(p?.done || p?.status === "done"),
      waiting: p?.status === "waiting" || Boolean(p?.waiting),
      text: cleanReportMentions(p?.text || formatPlanLine(p))
    }))
    .filter((p) => p.text)
    .sort((a, b) => a.day.localeCompare(b.day));

  const merged = [];
  const byKey = new Map();

  for (const item of sorted) {
    const key = item.text.replace(/[\s，,。；;、]/g, "").toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      if (item.day && !existing.days.includes(item.day)) existing.days.push(item.day);
      existing.totalCount += 1;
      if (item.done) existing.doneCount += 1;
      if (item.waiting && !item.done) existing.hasWaiting = true;
    } else {
      const rec = {
        text: item.text,
        days: item.day ? [item.day] : [],
        totalCount: 1,
        doneCount: item.done ? 1 : 0,
        hasWaiting: item.waiting && !item.done
      };
      byKey.set(key, rec);
      merged.push(rec);
    }
  }

  return merged.map((m) => {
    const firstDay = m.days[0] || "";
    const lastDay = m.days[m.days.length - 1] || firstDay;
    const dayLabel = firstDay
      ? (firstDay === lastDay
          ? formatShortMonthDay(firstDay)
          : `${formatShortMonthDay(firstDay)}~${formatShortMonthDay(lastDay)}`)
      : "";

    let displayText = m.text;
    if (m.totalCount > 1) {
      const spanDays = m.days.length || m.totalCount;
      if (m.doneCount > 0 && m.doneCount < m.totalCount) {
        displayText = `${m.text}（共${spanDays}天，已完成${m.doneCount}天）`;
      } else if (m.doneCount === m.totalCount) {
        displayText = `${m.text}（共${spanDays}天）`;
      } else {
        displayText = `${m.text}（连续${spanDays}天）`;
      }
    }
    if (m.hasWaiting && m.doneCount < m.totalCount) {
      displayText = `${displayText}（待跟进）`;
    }

    return {
      day: firstDay,
      endDay: lastDay,
      dayLabel,
      text: displayText,
      rawText: m.text,
      done: m.doneCount === m.totalCount,
      partialDone: m.doneCount > 0 && m.doneCount < m.totalCount,
      doneCount: m.doneCount,
      totalCount: m.totalCount,
      waiting: m.hasWaiting && m.doneCount < m.totalCount
    };
  });
}

export function parseCleanPeopleNames(raw, excludeSet = new Set()) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const tokens = text
    .split(/[\s,，、;；/|]+/)
    .map((s) => s.replace(/^@+/, "").trim())
    .filter((s) => s && s !== "我" && s !== "-" && s !== "—");
  const seen = new Set();
  const result = [];
  for (const name of tokens) {
    if (excludeSet.has(name) || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

export function resolveReportPeriodBounds({ mode = "weekly", dayKey, weekStart, weekEnd, monthStart, monthEnd, todayKey }) {
  const safeToday = isValidDayKey(todayKey) ? todayKey : (isValidDayKey(dayKey) ? dayKey : dateKey(new Date()));
  const baseDay = isValidDayKey(dayKey) ? dayKey : safeToday;

  if (mode === "monthly") {
    const base = isValidDayKey(monthStart) ? monthStart : baseDay;
    const [yy, mm] = base.split("-").map(Number);
    const bounds = getMonthBounds(yy, mm);
    const rStart = isValidDayKey(monthStart) ? monthStart : bounds.start;
    const rEnd = isValidDayKey(monthEnd) ? monthEnd : bounds.end;
    return {
      rangeStart: rStart,
      rangeEnd: rEnd,
      nextStart: bounds.nextStart,
      nextEnd: bounds.nextEnd,
      weekBuckets: buildMonthWeekBuckets(rStart, rEnd)
    };
  }

  if (mode === "weekly") {
    const rStart = isValidDayKey(weekStart) ? weekStart : dateKey(getMonday(new Date(`${baseDay}T00:00:00`)));
    const rEnd = isValidDayKey(weekEnd) ? weekEnd : shiftDayKey(rStart, 6);
    return {
      rangeStart: rStart,
      rangeEnd: rEnd,
      nextStart: shiftDayKey(rEnd, 1),
      nextEnd: shiftDayKey(rEnd, 7),
      weekBuckets: []
    };
  }

  return {
    rangeStart: baseDay,
    rangeEnd: baseDay,
    nextStart: shiftDayKey(baseDay, 1),
    nextEnd: shiftDayKey(baseDay, 1),
    weekBuckets: []
  };
}

function buildTaskRiskText(task, refDay) {
  if (!task || task.isArchived || task.status === "已完成") return "";
  const parts = [];
  if (task.blocked) {
    parts.push(task.blockerReason ? `阻塞：${cleanReportMentions(task.blockerReason)}` : "阻塞中");
  }
  if (task.deadlineMode === "date" && isValidDayKey(task.deadlineDate) && isValidDayKey(refDay)) {
    const delta = diffDays(refDay, task.deadlineDate);
    if (delta < 0) parts.push(`已逾期 ${Math.abs(delta)} 天（截止 ${formatShortMonthDay(task.deadlineDate)}）`);
    else if (delta === 0) parts.push("今日截止");
    else if (delta <= 3) parts.push(`${delta} 天后截止（${formatShortMonthDay(task.deadlineDate)}）`);
  }
  return parts.join("；");
}

function safeLocalDayFromTimestamp(value) {
  if (!value) return "";
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return "";
  return dateKey(dt);
}

/**
 * Build normalized structured report source items for Personal workspace
 * (includes own tasks, archived tasks, single-source collabTasks, and 今日小事 inbox).
 */
export function buildPersonalReportSource({
  data,
  collabTasks = [],
  projects = [],
  authorName = "",
  mode = "weekly",
  dayKey,
  weekStart,
  weekEnd,
  monthStart,
  monthEnd,
  todayKey
}) {
  const bounds = resolveReportPeriodBounds({ mode, dayKey, weekStart, weekEnd, monthStart, monthEnd, todayKey });
  const { rangeStart, rangeEnd, nextStart, nextEnd, weekBuckets } = bounds;
  const riskRefDay = isValidDayKey(todayKey) ? todayKey : (isValidDayKey(dayKey) ? dayKey : dateKey(new Date()));
  const projectById = new Map((projects || []).map((p) => [Number(p.id), p]));
  const items = [];
  const seenTaskKeys = new Set();

  const pushTaskRecord = (task, { isArchived = false, isCollab = false } = {}) => {
    if (!task) return;
    const wsUserId = isCollab ? Number(task.workspaceUser?.id || 0) : 0;
    const dedupeKey = `${wsUserId}:${task.id}`;
    if (seenTaskKeys.has(dedupeKey)) return;

    const periodPlans = [];
    const nextPlans = [];
    let allActionDays = [];

    for (const day of Object.keys(task.dailyActions || {})) {
      if (!isValidDayKey(day)) continue;
      const list = getCellItems(task, day) || [];
      if (!list.length) continue;
      allActionDays.push(day);

      if (day >= rangeStart && day <= rangeEnd) {
        list.forEach((item) => {
          const text = formatPlanLine(item);
          if (!text) return;
          const isDone = Boolean(item.done || item.status === "done");
          if (isArchived && !isDone) return;
          periodPlans.push({
            day,
            title: item.title || "",
            content: item.content || "",
            text,
            done: isDone,
            status: item.status || (isDone ? "done" : "pending")
          });
        });
      }

      if (!isArchived && day >= nextStart && day <= nextEnd) {
        list.forEach((item) => {
          const isDone = Boolean(item.done || item.status === "done");
          if (isDone) return;
          const text = formatPlanLine(item);
          if (text) {
            nextPlans.push({
              day,
              title: item.title || "",
              content: item.content || "",
              text,
              done: false,
              status: item.status || "pending"
            });
          }
        });
      }
    }

    const archivedDay = isArchived ? safeLocalDayFromTimestamp(task.archivedAt) : "";
    const archivedInPeriod = Boolean(isArchived && archivedDay && archivedDay >= rangeStart && archivedDay <= rangeEnd);
    const risk = buildTaskRiskText({ ...task, isArchived }, riskRefDay);
    const hasActivity = periodPlans.length > 0 || nextPlans.length > 0 || archivedInPeriod;
    const includeRiskOnly = Boolean(!isArchived && task.blocked);

    if (!hasActivity && !includeRiskOnly) return;
    seenTaskKeys.add(dedupeKey);

    if (archivedInPeriod && !periodPlans.some((p) => p.done)) {
      periodPlans.push({
        day: archivedDay,
        title: "任务已完结归档",
        content: "",
        text: "任务已完结归档",
        done: true,
        status: "done"
      });
    }

    const project = task.projectId ? projectById.get(Number(task.projectId)) : null;
    const collabOwner = isCollab
      ? (task.workspaceUser?.displayName || task.workspaceUser?.username || "同事")
      : "";
    const rawResp = String(task.responsible || "").trim();
    const ownerName = isCollab
      ? ((rawResp && rawResp !== "我") ? rawResp : collabOwner)
      : ((rawResp && rawResp !== "我") ? rawResp : (authorName || "我"));

    allActionDays.sort();
    const startCandidates = [
      ...periodPlans.map((p) => p.day),
      ...nextPlans.map((p) => p.day),
      allActionDays[0] || ""
    ].filter(isValidDayKey).sort();

    const endCandidates = [
      isValidDayKey(task.deadlineDate) && task.deadlineMode === "date" ? task.deadlineDate : "",
      ...periodPlans.map((p) => p.day),
      ...nextPlans.map((p) => p.day),
      archivedDay
    ].filter(isValidDayKey).sort();

    items.push({
      id: isCollab ? `collab:${wsUserId}:${task.id}` : `task:${task.id}`,
      kind: "task",
      taskId: task.id,
      name: String(task.name || "未命名任务").trim(),
      description: cleanReportMentions(task.description || ""),
      category: String(task.category || "日常任务").trim(),
      projectId: project ? Number(project.id) : (task.projectId ? Number(task.projectId) : null),
      projectName: project?.name || String(task.projectName || "").trim(),
      projectColor: project?.color || "",
      status: isArchived ? "已完成" : (task.status || "进行中"),
      priority: task.priority || "中",
      blocked: Boolean(!isArchived && task.blocked),
      blockerReason: cleanReportMentions(task.blockerReason || ""),
      deadlineMode: task.deadlineMode || "none",
      deadlineDate: isValidDayKey(task.deadlineDate) ? task.deadlineDate : "",
      deadlineText: String(task.deadlineText || "").trim(),
      ownerName,
      participants: parseCleanPeopleNames(task.participants || "", new Set([ownerName])),
      isCollab,
      collabOwner,
      startDay: startCandidates[0] || rangeStart,
      endDay: endCandidates[endCandidates.length - 1] || startCandidates[0] || rangeEnd,
      periodPlans,
      nextPlans,
      risk,
      archivedInPeriod
    });
  };

  for (const t of data?.tasks || []) pushTaskRecord(t, { isArchived: false, isCollab: false });
  for (const t of data?.archivedTasks || []) pushTaskRecord(t, { isArchived: true, isCollab: false });
  for (const t of collabTasks || []) pushTaskRecord(t, { isArchived: Boolean(t.isArchived), isCollab: true });

  // Quick daily items (今日小事)
  for (const item of Array.isArray(data?.inbox) ? data.inbox : []) {
    const rawText = String(item?.text || "").trim();
    if (!rawText) continue;
    const itemDay = isValidDayKey(item.day) ? item.day : "";
    const doneDay = isValidDayKey(item.doneDay) ? item.doneDay : itemDay;
    const periodPlans = [];
    const nextPlans = [];

    if (item.done) {
      if (doneDay && doneDay >= rangeStart && doneDay <= rangeEnd) {
        periodPlans.push({ day: doneDay, title: rawText, content: "", text: rawText, done: true, status: "done" });
      }
    } else if (itemDay) {
      if (itemDay >= rangeStart && itemDay <= rangeEnd) {
        periodPlans.push({ day: itemDay, title: rawText, content: "", text: rawText, done: false, status: "pending" });
      } else if (itemDay >= nextStart && itemDay <= nextEnd) {
        nextPlans.push({ day: itemDay, title: rawText, content: "", text: rawText, done: false, status: "pending" });
      }
    }

    if (!periodPlans.length && !nextPlans.length) continue;
    const cleanTitle = cleanReportMentions(rawText) || rawText;
    const dayRef = doneDay || itemDay || rangeStart;

    items.push({
      id: `inbox:${item.id || `${dayRef}:${cleanTitle}`}`,
      kind: "inbox",
      taskId: null,
      name: cleanTitle,
      description: "",
      category: "今日小事",
      projectId: null,
      projectName: "",
      projectColor: "",
      status: item.done ? "已完成" : "进行中",
      priority: "低",
      blocked: false,
      blockerReason: "",
      deadlineMode: "none",
      deadlineDate: "",
      deadlineText: "",
      ownerName: authorName || "我",
      participants: [],
      isCollab: false,
      collabOwner: "",
      startDay: dayRef,
      endDay: dayRef,
      periodPlans,
      nextPlans,
      risk: "",
      archivedInPeriod: false
    });
  }

  return {
    rangeStart,
    rangeEnd,
    nextStart,
    nextEnd,
    weekBuckets,
    items
  };
}

/**
 * Normalize backend `structured` payload from GET /api/team/report into the exact same item shape.
 */
export function normalizeRemoteReportSource(remoteReport, { mode, dayKey, weekStart, weekEnd, monthStart, monthEnd, todayKey } = {}) {
  const bounds = resolveReportPeriodBounds({ mode, dayKey, weekStart, weekEnd, monthStart, monthEnd, todayKey });
  const structured = remoteReport?.structured;
  if (!structured || !Array.isArray(structured.items)) {
    return { ...bounds, items: [] };
  }

  const rangeStart = isValidDayKey(structured.rangeStart) ? structured.rangeStart : bounds.rangeStart;
  const rangeEnd = isValidDayKey(structured.rangeEnd) ? structured.rangeEnd : bounds.rangeEnd;
  const nextStart = isValidDayKey(structured.nextStart) ? structured.nextStart : bounds.nextStart;
  const nextEnd = isValidDayKey(structured.nextEnd) ? structured.nextEnd : bounds.nextEnd;
  const weekBuckets = mode === "monthly" ? buildMonthWeekBuckets(rangeStart, rangeEnd) : [];
  const riskRefDay = isValidDayKey(todayKey) ? todayKey : rangeEnd;

  const items = structured.items.map((raw) => {
    const ownerName = String(raw.ownerName || raw.workspaceUserName || "成员").trim();
    const participants = Array.isArray(raw.participants)
      ? parseCleanPeopleNames(raw.participants.join(" "), new Set([ownerName]))
      : parseCleanPeopleNames(raw.participants || "", new Set([ownerName]));
    const risk = raw.risk !== undefined ? String(raw.risk || "") : buildTaskRiskText(raw, riskRefDay);
    return {
      id: String(raw.id || ""),
      kind: raw.kind === "inbox" ? "inbox" : "task",
      taskId: raw.taskId || null,
      name: String(raw.name || "未命名任务").trim(),
      description: cleanReportMentions(raw.description || ""),
      category: String(raw.category || (raw.kind === "inbox" ? "今日小事" : "日常任务")).trim(),
      projectId: raw.projectId ? Number(raw.projectId) : null,
      projectName: String(raw.projectName || "").trim(),
      projectColor: String(raw.projectColor || "").trim(),
      status: raw.status || "进行中",
      priority: raw.priority || "中",
      blocked: Boolean(raw.blocked),
      blockerReason: cleanReportMentions(raw.blockerReason || ""),
      deadlineMode: raw.deadlineMode || "none",
      deadlineDate: isValidDayKey(raw.deadlineDate) ? raw.deadlineDate : "",
      deadlineText: String(raw.deadlineText || "").trim(),
      ownerName,
      participants,
      isCollab: Boolean(raw.isCollab),
      collabOwner: String(raw.collabOwner || "").trim(),
      startDay: isValidDayKey(raw.startDay) ? raw.startDay : rangeStart,
      endDay: isValidDayKey(raw.endDay) ? raw.endDay : rangeEnd,
      periodPlans: Array.isArray(raw.periodPlans) ? raw.periodPlans : [],
      nextPlans: Array.isArray(raw.nextPlans) ? raw.nextPlans : [],
      risk,
      archivedInPeriod: Boolean(raw.archivedInPeriod)
    };
  });

  return { rangeStart, rangeEnd, nextStart, nextEnd, weekBuckets, items };
}

function buildWeekCellsForTasks(tasks, weekBuckets) {
  if (!Array.isArray(weekBuckets) || !weekBuckets.length) return [];
  const multiTask = tasks.length > 1;

  return weekBuckets.map((bucket) => {
    const planLines = [];
    const doneLines = [];

    tasks.forEach((task) => {
      const inWeek = (task.periodPlans || []).filter((p) => p.day >= bucket.start && p.day <= bucket.end);
      if (!inWeek.length) return;
      const deduped = dedupePlanEntries(inWeek);
      const prefix = multiTask ? `${task.name}：` : "";

      deduped.forEach((entry) => {
        planLines.push(`${prefix}${entry.text}`);
        if (entry.done) {
          doneLines.push(`${prefix}${entry.rawText}${entry.totalCount > 1 ? `（${entry.totalCount}天均已完成）` : "（已完成）"}`);
        } else if (entry.partialDone) {
          doneLines.push(`${prefix}${entry.rawText}（已完成${entry.doneCount}/${entry.totalCount}天）`);
        }
      });
    });

    const formatCell = (arr) => {
      if (!arr.length) return "";
      if (arr.length === 1) return arr[0];
      return arr.map((line, i) => `${i + 1}）${line}`).join("\n");
    };

    let doneText = formatCell(doneLines);
    if (!doneText && planLines.length) {
      doneText = "推进中";
    }

    return {
      plan: formatCell(planLines),
      done: doneText
    };
  });
}

function formatRowStatus(tasks) {
  if (!tasks.length) return "待启动";
  if (tasks.every((t) => t.status === "已完成")) return "已完成";
  const anyActive = tasks.some(
    (t) => t.status === "进行中" || t.status === "推进中" || (t.periodPlans && t.periodPlans.length > 0)
  );
  return anyActive ? "推进中" : "待启动";
}

function buildSingleStructuredRow(item, { mode, weekBuckets }) {
  const dedupedPeriod = dedupePlanEntries(item.periodPlans);
  const dedupedNext = dedupePlanEntries(item.nextPlans);

  const progressLines = [];
  dedupedPeriod.forEach((entry) => {
    const marker = entry.done ? "✓" : "·";
    const dt = mode !== "daily" && entry.dayLabel ? `[${entry.dayLabel}] ` : "";
    progressLines.push(`${marker} ${dt}${entry.text}`);
  });

  const nextLines = dedupedNext.map((entry) => {
    const dt = mode !== "daily" && entry.dayLabel ? `[${entry.dayLabel}] ` : "";
    return `· ${dt}${entry.text}`;
  });

  const deliverables = item.description
    ? item.description
    : (dedupedPeriod.length
        ? dedupedPeriod.slice(0, 3).map((e, i) => (dedupedPeriod.length > 1 ? `${i + 1}、${e.rawText}` : e.rawText)).join("\n")
        : (dedupedNext.length ? dedupedNext.slice(0, 2).map((e) => e.rawText).join("；") : item.name));

  return {
    id: item.id,
    isProjectGroup: false,
    subTaskCount: 1,
    kind: item.kind,
    name: item.name,
    category: item.projectName || item.category,
    projectName: item.projectName || "",
    projectColor: item.projectColor || "",
    tag: item.isCollab ? `协同·${item.collabOwner}` : (item.kind === "inbox" ? "今日小事" : ""),
    deliverables,
    startDay: item.startDay,
    endDay: item.endDay,
    startLabel: formatChineseMonthDay(item.startDay) || "—",
    endLabel: formatChineseMonthDay(item.endDay) || "—",
    owner: item.ownerName || "—",
    members: item.participants.join("、") || "—",
    status: formatRowStatus([item]),
    progressText: progressLines.join("\n") || (dedupedNext.length ? "按排期筹备中" : "—"),
    nextText: nextLines.join("\n") || "—",
    risk: item.risk || "",
    weeks: buildWeekCellsForTasks([item], weekBuckets),
    dedupedPeriod: dedupedPeriod.map((p) => ({ ...p, subTask: "" })),
    dedupedNext: dedupedNext.map((n) => ({ ...n, subTask: "" })),
    score: ""
  };
}

function buildMergedProjectRow(projectKey, projectName, projectColor, tasks, { mode, weekBuckets }) {
  const validStarts = tasks.map((t) => t.startDay).filter(isValidDayKey).sort();
  const validEnds = tasks.map((t) => t.endDay).filter(isValidDayKey).sort();

  const owners = [...new Set(tasks.map((t) => t.ownerName).filter(Boolean))];
  const ownerSet = new Set(owners);
  const members = [...new Set(tasks.flatMap((t) => t.participants || []).filter((m) => m && !ownerSet.has(m)))];

  // Numbered child tasks in "工作内容及结果要求" matching company WPS monthly Excel
  const deliverables = tasks.map((t, i) => {
    const desc = t.description ? `：${t.description.replace(/\n+/g, "；")}` : "";
    return `${i + 1}、${t.name}${desc}`;
  }).join("\n");

  const progressLines = [];
  const nextLines = [];
  const allPeriod = [];
  const allNext = [];

  tasks.forEach((task) => {
    const dedupedPeriod = dedupePlanEntries(task.periodPlans);
    const dedupedNext = dedupePlanEntries(task.nextPlans);

    dedupedPeriod.forEach((entry) => {
      allPeriod.push({ ...entry, subTask: task.name });
      const marker = entry.done ? "✓" : "·";
      const dt = mode !== "daily" && entry.dayLabel ? `[${entry.dayLabel}] ` : "";
      const prefix = tasks.length > 1 ? `${task.name}：` : "";
      progressLines.push(`${marker} ${prefix}${dt}${entry.text}`);
    });

    dedupedNext.forEach((entry) => {
      allNext.push({ ...entry, subTask: task.name });
      const dt = mode !== "daily" && entry.dayLabel ? `[${entry.dayLabel}] ` : "";
      const prefix = tasks.length > 1 ? `${task.name}：` : "";
      nextLines.push(`· ${prefix}${dt}${entry.text}`);
    });
  });

  const risks = [...new Set(tasks.map((t) => (t.risk ? `${tasks.length > 1 ? `${t.name}：` : ""}${t.risk}` : "")).filter(Boolean))];

  return {
    id: `proj:${projectKey}`,
    isProjectGroup: true,
    subTaskCount: tasks.length,
    kind: "project",
    name: projectName,
    category: "项目归并",
    projectName,
    projectColor: projectColor || "",
    tag: `含 ${tasks.length} 项任务`,
    deliverables,
    startDay: validStarts[0] || "",
    endDay: validEnds[validEnds.length - 1] || validStarts[0] || "",
    startLabel: formatChineseMonthDay(validStarts[0]) || "—",
    endLabel: formatChineseMonthDay(validEnds[validEnds.length - 1] || validStarts[0]) || "—",
    owner: owners.join("、") || "—",
    members: members.join("、") || "—",
    status: formatRowStatus(tasks),
    progressText: progressLines.join("\n") || (nextLines.length ? "按排期筹备中" : "—"),
    nextText: nextLines.join("\n") || "—",
    risk: risks.join("；"),
    weeks: buildWeekCellsForTasks(tasks, weekBuckets),
    dedupedPeriod: allPeriod,
    dedupedNext: allNext,
    score: ""
  };
}

/**
 * Roll up selected source items into display rows (either merged by project or flat per task).
 */
export function buildStructuredReportRows({
  items = [],
  selectedIds = null,
  mode = "weekly",
  groupByProject = true,
  weekBuckets = []
}) {
  const activeItems = selectedIds
    ? items.filter((item) => selectedIds.has(item.id))
    : items;

  if (!groupByProject) {
    return activeItems.map((item) => buildSingleStructuredRow(item, { mode, weekBuckets }));
  }

  const ordered = [];
  const projectBuckets = new Map();

  for (const item of activeItems) {
    if (item.kind !== "inbox" && item.projectName) {
      const pKey = item.projectId ? String(item.projectId) : item.projectName;
      if (!projectBuckets.has(pKey)) {
        const bucket = { key: pKey, name: item.projectName, color: item.projectColor || "", tasks: [] };
        projectBuckets.set(pKey, bucket);
        ordered.push({ type: "project", bucket });
      }
      projectBuckets.get(pKey).tasks.push(item);
    } else {
      ordered.push({ type: "single", item });
    }
  }

  return ordered.map((entry) => (
    entry.type === "project"
      ? buildMergedProjectRow(entry.bucket.key, entry.bucket.name, entry.bucket.color, entry.bucket.tasks, { mode, weekBuckets })
      : buildSingleStructuredRow(entry.item, { mode, weekBuckets })
  ));
}

export function computeReportSummaryStats(items = [], selectedIds = null) {
  const active = selectedIds ? items.filter((i) => selectedIds.has(i.id)) : items;
  let doneCount = 0;
  let inProgressCount = 0;
  let nextPlanCount = 0;
  let riskCount = 0;

  for (const item of active) {
    const deduped = dedupePlanEntries(item.periodPlans);
    for (const entry of deduped) {
      if (entry.done) doneCount += 1;
      else inProgressCount += 1;
    }
    nextPlanCount += dedupePlanEntries(item.nextPlans).length;
    if (item.risk) riskCount += 1;
  }

  return {
    selectedItemCount: active.length,
    doneCount,
    inProgressCount,
    nextPlanCount,
    riskCount
  };
}

export function buildReportTitle({ scope = "personal", scopeLabel = "", authorName = "", mode = "weekly", rangeStart = "", rangeEnd = "" }) {
  const prefix = scope === "personal"
    ? (authorName || "个人")
    : (scopeLabel || (scope === "project" ? "项目组" : "团队"));

  if (mode === "monthly" && isValidDayKey(rangeStart)) {
    const [yy, mm] = rangeStart.split("-");
    return `${prefix}工作月报（${yy}年${Number(mm)}月 · ${rangeStart} ~ ${rangeEnd}）`;
  }
  if (mode === "weekly" && isValidDayKey(rangeStart)) {
    const wk = getIsoWeekInfo(rangeStart);
    return `${prefix}工作周报（${wk.year}年第${wk.week}周 · ${rangeStart} ~ ${rangeEnd}）`;
  }
  return `${prefix}工作日报（${rangeStart || ""}）`;
}

/**
 * Render clean plain-text report from rolled-up rows using the unified tone selector:
 * - "chat"   (工作群速览)
 * - "formal" (正式汇报)
 * - "exec"   (管理层摘要)
 */
export function renderStructuredTextReport({
  title,
  rows = [],
  mode = "weekly",
  scope = "personal",
  tone = "chat"
}) {
  if (!rows.length) {
    return `${title}\n\n当前时间范围内暂无勾选的汇报事项。`;
  }

  const showOwner = scope !== "personal";
  const isFormal = tone === "formal";
  const isExec = tone === "exec";

  const doneGroups = [];
  const progGroups = [];
  const nextGroups = [];
  const risks = [];

  for (const row of rows) {
    const donePlans = (row.dedupedPeriod || []).filter((p) => p.done);
    const progPlans = (row.dedupedPeriod || []).filter((p) => !p.done);
    if (donePlans.length) doneGroups.push({ row, list: donePlans });
    if (progPlans.length) progGroups.push({ row, list: progPlans });
    if ((row.dedupedNext || []).length) nextGroups.push({ row, list: row.dedupedNext });
    if (row.risk) risks.push(`${row.name}${showOwner && row.owner && row.owner !== "—" ? `（${row.owner}）` : ""}：${row.risk}`);
  }

  const lines = [title, ""];
  let secIdx = 0;

  const pushSection = (heading, groups) => {
    if (!groups.length) return;
    lines.push(isFormal ? `${CN_SECTION_NUMS[secIdx] || secIdx + 1}、${heading}` : `【${heading}】`);
    secIdx += 1;

    groups.forEach(({ row, list }, idx) => {
      const meta = showOwner && row.owner && row.owner !== "—"
        ? `（${row.owner}）`
        : (!showOwner && row.tag && !row.isProjectGroup ? `（${row.tag}）` : "");

      if (isExec || list.length === 1) {
        const body = list.map((x) => {
          const sub = x.subTask && row.isProjectGroup && row.subTaskCount > 1 ? `${x.subTask}：` : "";
          const dt = !isExec && mode !== "daily" && x.dayLabel ? `[${x.dayLabel}] ` : "";
          return `${sub}${dt}${x.text}`;
        }).join("；");
        lines.push(`${isFormal ? "  " : ""}${idx + 1}. ${row.name}${meta}：${body}`);
      } else {
        lines.push(`${isFormal ? "  " : ""}${idx + 1}. ${row.name}${meta}`);
        list.forEach((x, subIdx) => {
          const sub = x.subTask && row.isProjectGroup && row.subTaskCount > 1 ? `${x.subTask} · ` : "";
          const dt = mode !== "daily" && x.dayLabel ? `[${x.dayLabel}] ` : "";
          lines.push(isFormal ? `     (${subIdx + 1}) ${sub}${dt}${x.text}` : `   · ${sub}${dt}${x.text}`);
        });
      }
    });
    lines.push("");
  };

  const pPrefix = mode === "daily" ? "今日" : mode === "monthly" ? "本月" : "本周";
  const nPrefix = mode === "daily" ? "明日" : mode === "monthly" ? "下月" : "下周";

  pushSection(`${pPrefix}已完成`, doneGroups);
  pushSection(`${pPrefix}推进中`, progGroups);
  pushSection(`${nPrefix}计划`, nextGroups);

  if (risks.length) {
    lines.push(isFormal ? `${CN_SECTION_NUMS[secIdx] || secIdx + 1}、风险与需协调事项` : "【需关注 / 协调事项】");
    risks.forEach((r, idx) => lines.push(`${isFormal ? "  " : ""}${idx + 1}. ${r}`));
  }

  return lines.join("\n").trim();
}
