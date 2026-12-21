export const STORAGE_KEY = "work-mgr-v3";
export const BACKUP_KEY = "work-mgr-local-backup";
const CACHE_PREFIX = "work-mgr-cache:v1";
const BACKUP_PREFIX = "work-mgr-backup:v1";
const LEGACY_KEY_PREFIXES = ["work-mgr-server-revision", "work-mgr-server-workspace"];

export const CATEGORIES = ["项目推进", "日常事务", "商务行政", "临时协同"];
export const STATUS_OPTIONS = ["待启动", "进行中", "已搁置", "已完成"];
export const PRIORITY_OPTIONS = ["高", "中", "低"];
export const DEADLINE_MODES = ["none", "date", "text"];
export const PLAN_ITEM_STATUSES = ["pending", "done", "waiting", "canceled"];
export const RECURRENCE_TYPES = ["none", "weekdays", "weekly", "monthly"];
export const WEEKDAY_OPTIONS = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 7, label: "周日" }
];

export const CAT_COLORS = {
  项目推进: "#2563EB",
  日常事务: "#0F766E",
  商务行政: "#7C3AED",
  临时协同: "#D97706",
  日常任务: "#0F766E",
  紧急任务: "#C05046",
  临时事项: "#BF8F00",
  行政商务流程: "#2E75B6",
  项目: "#C05046",
  商务: "#2E75B6",
  开发: "#548235",
  临时任务: "#BF8F00",
  机器人: "#7030A0"
};

const PRIORITY_RANK = { 高: 0, 中: 1, 低: 2 };
const STATUS_RANK = { 进行中: 0, 待启动: 1, 已搁置: 2, 已完成: 3 };

export const CATEGORY_PALETTE = [
  "#0F766E", "#C05046", "#BF8F00", "#2E75B6",
  "#7C3AED", "#059669", "#2563EB", "#DB2777",
  "#D97706", "#0284C7", "#4F46E5", "#64748B"
];

export function catColor(category, customColors) {
  if (customColors && typeof customColors[category] === "string" && customColors[category]) {
    return customColors[category];
  }
  return CAT_COLORS[category] || "#64748b";
}

function normalizeCategoryName(category) {
  if (typeof category !== "string") return "";
  return category.trim();
}

export function normalizeCategories(rawCategories, taskLists = []) {
  const categories = [];
  const seen = new Set();

  function pushCategory(category) {
    const normalized = normalizeCategoryName(category);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    categories.push(normalized);
  }

  if (Array.isArray(rawCategories) && rawCategories.length) {
    rawCategories.forEach(pushCategory);
  } else {
    CATEGORIES.forEach(pushCategory);
  }

  taskLists.flat().forEach((task) => pushCategory(task?.category));

  return categories.length ? categories : [...CATEGORIES];
}

export function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

export function getMonday(date) {
  const dt = new Date(date);
  const day = dt.getDay();
  dt.setDate(dt.getDate() - day + (day === 0 ? -6 : 1));
  dt.setHours(0, 0, 0, 0);
  return dt;
}

export function fmtDate(date) {
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function dayLabel(date) {
  return `周${"日一二三四五六"[date.getDay()]}`;
}

export function isToday(date) {
  const today = new Date();
  return (
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  );
}

export function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function formatDateInput(dateString) {
  if (!dateString) return "";
  const date = new Date(`${dateString}T00:00:00`);
  if (Number.isNaN(date.getTime())) return dateString;
  return fmtDate(date);
}

export function formatDeadline(task) {
  if (!task || typeof task !== "object") return "";
  if (task.deadlineMode === "date" && task.deadlineDate) return formatDateInput(task.deadlineDate);
  if (task.deadlineMode === "text") return String(task.deadlineText || "");
  return "";
}

export function deadlineSortValue(task) {
  if (task.deadlineMode !== "date" || !task.deadlineDate) return Number.POSITIVE_INFINITY;
  const ts = new Date(`${task.deadlineDate}T00:00:00`).getTime();
  return Number.isNaN(ts) ? Number.POSITIVE_INFINITY : ts;
}

export function sortTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  return [...tasks].sort((left, right) => {
    const priorityDiff = (PRIORITY_RANK[left?.priority] ?? 99) - (PRIORITY_RANK[right?.priority] ?? 99);
    if (priorityDiff !== 0) return priorityDiff;

    const statusDiff = (STATUS_RANK[left?.status] ?? 99) - (STATUS_RANK[right?.status] ?? 99);
    if (statusDiff !== 0) return statusDiff;

    const deadlineDiff = deadlineSortValue(left || {}) - deadlineSortValue(right || {});
    if (deadlineDiff !== 0) return deadlineDiff;

    return String(left?.name || "").localeCompare(String(right?.name || ""), "zh-CN");
  });
}

function normalizeDeadlineFields(raw = {}) {
  if (DEADLINE_MODES.includes(raw.deadlineMode)) {
    const mode = raw.deadlineMode;
    const rawDate = typeof raw.deadlineDate === "string" ? raw.deadlineDate.trim() : "";
    const rawText = typeof raw.deadlineText === "string" ? raw.deadlineText.trim() : "";
    if (mode === "date") {
      if (rawDate && isValidDayKey(rawDate)) {
        return { deadlineMode: "date", deadlineDate: rawDate, deadlineText: "" };
      }
      return { deadlineMode: "none", deadlineDate: "", deadlineText: "" };
    }
    if (mode === "text") {
      const textVal = rawText || (typeof raw.deadline === "string" ? raw.deadline.trim() : "");
      if (textVal) {
        return { deadlineMode: "text", deadlineDate: "", deadlineText: textVal };
      }
      return { deadlineMode: "none", deadlineDate: "", deadlineText: "" };
    }
    return { deadlineMode: "none", deadlineDate: "", deadlineText: "" };
  }

  if (typeof raw.deadline === "string" && raw.deadline.trim()) {
    return {
      deadlineMode: "text",
      deadlineDate: "",
      deadlineText: raw.deadline.trim()
    };
  }

  return {
    deadlineMode: "none",
    deadlineDate: "",
    deadlineText: ""
  };
}

export function createEmptyPlanItem() {
  return { title: "", content: "", done: false, status: "pending" };
}

export function normalizePlanItem(item) {
  if (!item) return null;
  if (typeof item === "string") {
    const content = item.trim();
    return content ? { title: "", content, done: false, status: "pending" } : null;
  }

  const title = typeof item.title === "string" ? item.title.trim() : "";
  const content = typeof item.content === "string" ? item.content.trim() : "";
  if (!title && !content) return null;
  const status = PLAN_ITEM_STATUSES.includes(item.status) ? item.status : (item.done ? "done" : "pending");

  const normalized = {
    title,
    content,
    done: status === "done",
    status
  };

  if (typeof item.handledAt === "string" && item.handledAt) normalized.handledAt = item.handledAt;
  if (typeof item.handledReason === "string" && item.handledReason) normalized.handledReason = item.handledReason;
  if (typeof item.deferredFrom === "string" && item.deferredFrom) normalized.deferredFrom = item.deferredFrom;

  return normalized;
}

export function normalizePlanItems(items = []) {
  const list = Array.isArray(items) ? items : [items];
  return list.map(normalizePlanItem).filter(Boolean);
}

function normalizeDailyActions(dailyActions = {}) {
  const next = {};
  Object.entries(dailyActions || {}).forEach(([key, value]) => {
    const normalizedItems = Array.isArray(value)
      ? value.map(normalizePlanItem).filter(Boolean)
      : [normalizePlanItem(value)].filter(Boolean);

    if (normalizedItems.length) next[key] = normalizedItems;
  });
  return next;
}

export function normalizeChecklist(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (typeof item === "string") {
        const text = item.trim();
        return text ? { id: genId(), text, done: false } : null;
      }
      if (!item || typeof item !== "object") return null;
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (!text) return null;
      return { id: item.id || genId(), text, done: Boolean(item.done) };
    })
    .filter(Boolean);
}

export function normalizeLinks(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const url = typeof item.url === "string" ? item.url.trim() : "";
      if (!url) return null;
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : url;
      return { id: item.id || genId(), title, url };
    })
    .filter(Boolean);
}

export function normalizeRecurrence(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const type = String(raw.type || "").trim().toLowerCase();
  if (type !== "weekdays" && type !== "weekly" && type !== "monthly") return null;
  const out = { type };
  if (type === "weekly") {
    const wd = Number(raw.weekday);
    out.weekday = Number.isInteger(wd) && wd >= 1 && wd <= 7 ? wd : 1;
  } else if (type === "monthly") {
    const md = Number(raw.monthDay);
    out.monthDay = Number.isInteger(md) && md >= 1 && md <= 31 ? md : 1;
  }
  if (Array.isArray(raw.skippedDays) && raw.skippedDays.length) {
    const clean = [...new Set(raw.skippedDays.map((d) => String(d || "").trim()).filter((d) => isValidDayKey(d)))].sort().slice(-30);
    if (clean.length) out.skippedDays = clean;
  }
  return out;
}

export function formatRecurrenceLabel(recurrence) {
  const rec = normalizeRecurrence(recurrence);
  if (!rec) return "";
  if (rec.type === "weekdays") return "每工作日";
  if (rec.type === "weekly") {
    const found = WEEKDAY_OPTIONS.find((w) => w.value === rec.weekday);
    return found ? `每${found.label}` : "每周";
  }
  if (rec.type === "monthly") return `每月 ${rec.monthDay} 号`;
  return "";
}

export function doesRecurrenceMatchDay(recurrence, dayKey) {
  const rec = normalizeRecurrence(recurrence);
  if (!rec || !isValidDayKey(dayKey)) return false;
  if (Array.isArray(rec.skippedDays) && rec.skippedDays.includes(dayKey)) return false;
  const [y, m, d] = dayKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const jsDow = dt.getUTCDay();
  const isoDow = jsDow === 0 ? 7 : jsDow;
  if (rec.type === "weekdays") return isoDow >= 1 && isoDow <= 5;
  if (rec.type === "weekly") return isoDow === rec.weekday;
  if (rec.type === "monthly") {
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return d === Math.min(rec.monthDay, lastDay);
  }
  return false;
}

export function materializeRecurringTaskForWindow(task, { todayKey, windowStart, windowEnd }) {
  if (!task || !task.recurrence || task.status === "已完成" || task.status === "已搁置") {
    return { task, changed: false };
  }
  const rec = normalizeRecurrence(task.recurrence);
  if (!rec || !isValidDayKey(todayKey) || !isValidDayKey(windowEnd)) {
    return { task, changed: false };
  }
  const effStart = isValidDayKey(windowStart) && windowStart > todayKey ? windowStart : todayKey;
  const maxDay = task.deadlineMode === "date" && isValidDayKey(task.deadlineDate) && task.deadlineDate < windowEnd
    ? task.deadlineDate
    : windowEnd;
  if (effStart > maxDay) return { task, changed: false };

  let nextDaily = null;
  let cursor = effStart;
  for (let i = 0; i < 62 && cursor && cursor <= maxDay; i += 1) {
    if (doesRecurrenceMatchDay(rec, cursor)) {
      const existing = task.dailyActions?.[cursor];
      if (!Array.isArray(existing) || existing.length === 0) {
        if (!nextDaily) nextDaily = { ...(task.dailyActions || {}) };
        nextDaily[cursor] = [{
          title: String(task.name || "周期事项").trim(),
          content: "",
          done: false,
          status: "pending",
          handledReason: "auto_recur"
        }];
      }
    }
    cursor = shiftDayKey(cursor, 1);
  }
  if (!nextDaily) return { task, changed: false };
  return { task: { ...task, dailyActions: nextDaily }, changed: true };
}

export function materializeRecurringTasksForWindow(tasks = [], { todayKey, windowStart, windowEnd }) {
  if (!Array.isArray(tasks) || !tasks.length) return { tasks, changed: false };
  let anyChanged = false;
  const nextTasks = tasks.map((t) => {
    const res = materializeRecurringTaskForWindow(t, { todayKey, windowStart, windowEnd });
    if (res.changed) anyChanged = true;
    return res.task;
  });
  return { tasks: anyChanged ? nextTasks : tasks, changed: anyChanged };
}

export function normalizeInboxItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (!text) return null;
      return {
        id: item.id || genId(),
        text,
        done: Boolean(item.done),
        day: typeof item.day === "string" ? item.day : "",
        doneDay: item.done && typeof item.doneDay === "string" ? item.doneDay : "",
        createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString()
      };
    })
    .filter(Boolean);
}

export function normalizeTask(raw = {}, categories = CATEGORIES) {
  const deadlineFields = normalizeDeadlineFields(raw);
  const normalizedCategory = normalizeCategoryName(raw.category);
  const rawProjectId = raw.projectId !== undefined && raw.projectId !== null && raw.projectId !== "" ? Number(raw.projectId) : null;
  const projectId = Number.isInteger(rawProjectId) && rawProjectId > 0 ? rawProjectId : null;
  const description = typeof raw.description === "string" ? raw.description : "";
  const checklist = normalizeChecklist(raw.checklist);
  const links = normalizeLinks(raw.links);
  const recurrence = normalizeRecurrence(raw.recurrence);
  const blocked = Boolean(raw.blocked);
  const blockerReason = typeof raw.blockerReason === "string" ? raw.blockerReason.trim() : "";

  return {
    id: raw.id || genId(),
    name: typeof raw.name === "string" ? raw.name.trim() : "",
    category: categories.includes(normalizedCategory) ? normalizedCategory : categories[0] || CATEGORIES[0],
    status: STATUS_OPTIONS.includes(raw.status) ? raw.status : STATUS_OPTIONS[0],
    priority: PRIORITY_OPTIONS.includes(raw.priority) ? raw.priority : PRIORITY_OPTIONS[0],
    responsible: typeof raw.responsible === "string" ? raw.responsible.trim() : "",
    participants: typeof raw.participants === "string" ? raw.participants.trim() : "",
    dailyActions: normalizeDailyActions(raw.dailyActions),
    archivedAt: typeof raw.archivedAt === "string" ? raw.archivedAt : undefined,
    ...(projectId ? { projectId } : {}),
    ...(description ? { description } : {}),
    ...(checklist.length ? { checklist } : {}),
    ...(links.length ? { links } : {}),
    ...(recurrence ? { recurrence } : {}),
    ...(blocked ? { blocked: true, ...(blockerReason ? { blockerReason } : {}) } : {}),
    ...(Number.isInteger(Number(raw.version)) && Number(raw.version) >= 1 ? { version: Number(raw.version) } : {}),
    ...(raw.updatedByUserId ? { updatedByUserId: Number(raw.updatedByUserId) } : {}),
    ...(raw.updatedByName ? { updatedByName: String(raw.updatedByName) } : {}),
    ...(raw.updatedAt ? { updatedAt: String(raw.updatedAt) } : {}),
    ...deadlineFields
  };
}

export function createEmptyTask(categories = CATEGORIES) {
  return {
    name: "",
    category: categories[0] || CATEGORIES[0],
    priority: "中",
    responsible: "我",
    participants: "",
    projectId: null,
    description: "",
    checklist: [],
    links: [],
    recurrence: null,
    blocked: false,
    blockerReason: "",
    deadlineMode: "none",
    deadlineDate: "",
    deadlineText: "",
    status: "进行中"
  };
}

export function defaultData() {
  return {
    schemaVersion: 4,
    _lastModified: 0,
    categories: [...CATEGORIES],
    categoryColors: {},
    tasks: [],
    archivedTasks: [],
    inbox: []
  };
}

export function normalizeData(input) {
  if (!input || typeof input !== "object") return defaultData();

  const rawTasks = Array.isArray(input.tasks) ? input.tasks : [];
  const rawArchivedTasks = Array.isArray(input.archivedTasks) ? input.archivedTasks : [];
  const categories = normalizeCategories(input.categories, [rawTasks, rawArchivedTasks]);
  const tasks = rawTasks.map((task) => normalizeTask(task, categories)).filter((task) => task.name);
  const archivedTasks = rawArchivedTasks
    .map((task) => normalizeTask({ ...task, status: "已完成" }, categories))
    .filter((task) => task.name);
  const categoryColors = input.categoryColors && typeof input.categoryColors === "object" && !Array.isArray(input.categoryColors)
    ? { ...input.categoryColors }
    : {};
  const inbox = normalizeInboxItems(input.inbox);

  return {
    schemaVersion: 4,
    _lastModified: typeof input._lastModified === "number" ? input._lastModified : Date.now(),
    categories,
    categoryColors,
    tasks,
    archivedTasks,
    inbox
  };
}

export function loadData() {
  return defaultData();
}

// ---- per-user, per-workspace local cache ----

function cacheKey(userId, workspaceId) {
  return `${CACHE_PREFIX}:${userId}:${workspaceId}`;
}

export function loadWorkspaceCache(userId, workspaceId) {
  if (!userId || !workspaceId) return null;
  try {
    const raw = localStorage.getItem(cacheKey(userId, workspaceId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.data) return null;
    return {
      data: normalizeData(parsed.data),
      baseRevision: Number(parsed.baseRevision || 0),
      dirty: Boolean(parsed.dirty)
    };
  } catch (error) {
    console.error(error);
    return null;
  }
}

export function saveWorkspaceCache(userId, workspaceId, record) {
  if (!userId || !workspaceId) return;
  try {
    localStorage.setItem(
      cacheKey(userId, workspaceId),
      JSON.stringify({ data: record.data, baseRevision: record.baseRevision, dirty: record.dirty, savedAt: Date.now() })
    );
  } catch (error) {
    console.error(error);
  }
}

// Remove cached workspaces (and optionally local backups) of a user on logout.
// Unsynced (dirty) caches are kept by default so edits can still be pushed on next login.
export function clearUserCaches(userId, { keepDirty = true, clearBackups = true } = {}) {
  try {
    const cachePrefix = `${CACHE_PREFIX}:${userId}:`;
    const backupExact = `${BACKUP_PREFIX}:${userId}`;
    const backupPrefix = `${BACKUP_PREFIX}:${userId}:`;
    const keys = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key) continue;
      if (key.startsWith(cachePrefix)) keys.push({ key, isBackup: false });
      else if (clearBackups && (key === backupExact || key.startsWith(backupPrefix))) keys.push({ key, isBackup: true });
    }
    keys.forEach(({ key, isBackup }) => {
      if (!isBackup && keepDirty) {
        try {
          if (JSON.parse(localStorage.getItem(key) || "{}").dirty) return;
        } catch {
          // fall through and remove unreadable entries
        }
      }
      localStorage.removeItem(key);
    });
  } catch (error) {
    console.error(error);
  }
}

// Old builds stored data under global keys shared by every account on the browser.
export function purgeLegacyStorage() {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(BACKUP_KEY);
    const keys = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && LEGACY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) keys.push(key);
    }
    keys.forEach((key) => localStorage.removeItem(key));
    sessionStorage.removeItem("work-mgr-server-sync-session");
  } catch (error) {
    console.error(error);
  }
}

function canonicalizeObjectKeys(value) {
  if (Array.isArray(value)) return value.map(canonicalizeObjectKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = canonicalizeObjectKeys(value[k]);
    }
    return out;
  }
  return value;
}

// Compare user-visible content, ignoring timestamps, server version metadata, and object key insertion order.
export function sameContent(left, right) {
  const stripMeta = (list) => (list || []).map((t) => {
    const { version: _v, updatedAt: _u, updatedByUserId: _uid, updatedByName: _un, ...rest } = t || {};
    return canonicalizeObjectKeys(rest);
  });
  const pick = (value) => {
    const normalized = normalizeData(value);
    return JSON.stringify([
      normalized.categories,
      canonicalizeObjectKeys(normalized.categoryColors),
      stripMeta(normalized.tasks),
      stripMeta(normalized.archivedTasks),
      canonicalizeObjectKeys(normalized.inbox)
    ]);
  };
  try {
    return pick(left) === pick(right);
  } catch {
    return false;
  }
}

export function saveBackup(userId, data, reason = "手动备份") {
  if (!userId) return;
  try {
    localStorage.setItem(
      `${BACKUP_PREFIX}:${userId}`,
      JSON.stringify({
        savedAt: Date.now(),
        reason,
        data: normalizeData(data)
      })
    );
  } catch (error) {
    console.error(error);
  }
}

export function loadBackup(userId) {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(`${BACKUP_PREFIX}:${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.data) return null;
    return {
      savedAt: parsed.savedAt,
      reason: parsed.reason || "最近备份",
      data: normalizeData(parsed.data)
    };
  } catch (error) {
    console.error(error);
    return null;
  }
}

// State is normalized on load and per-mutation; updating the timestamp should not re-scan every task.
export function updateTimestamp(data) {
  return {
    ...data,
    _lastModified: Date.now()
  };
}

function isNormalizedPlanArray(value) {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof item.title === "string" &&
        typeof item.content === "string" &&
        typeof item.status === "string" &&
        typeof item.done === "boolean"
    )
  );
}

export function getCellItems(task, day, { includeCanceled = false } = {}) {
  if (!task || !day) return null;
  const raw = task.dailyActions?.[day];
  if (!raw) return null;
  const normalized = isNormalizedPlanArray(raw) ? raw : normalizePlanItems(raw);
  if (!normalized.length) return null;
  if (includeCanceled) return normalized;
  const visible = normalized.some((item) => item.status === "canceled")
    ? normalized.filter((item) => item.status !== "canceled")
    : normalized;
  return visible.length ? visible : null;
}

export function shiftDayKey(day, deltaDays) {
  const date = new Date(`${day}T00:00:00`);
  if (Number.isNaN(date.getTime())) return "";
  date.setDate(date.getDate() + deltaDays);
  return dateKey(date);
}

export function diffDays(fromDay, toDay) {
  const a = new Date(`${fromDay}T00:00:00`).getTime();
  const b = new Date(`${toDay}T00:00:00`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86400000);
}

export function isValidDayKey(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00`);
  return !Number.isNaN(parsed.getTime()) && dateKey(parsed) === day;
}

export function getGreeting(hour = new Date().getHours()) {
  if (hour < 6) return "夜深了";
  if (hour < 11) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

const AVATAR_COLORS = ["#2563EB", "#0F766E", "#7C3AED", "#D97706", "#DB2777", "#0284C7", "#059669", "#4F46E5"];

export function getAvatarColor(seed = "") {
  let hash = 0;
  const text = String(seed || "");
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

export function getUserInitials(name = "") {
  const trimmed = String(name || "").trim();
  if (!trimmed) return "U";
  if (/[\u4e00-\u9fa5]/.test(trimmed)) return trimmed.slice(-2);
  return trimmed.slice(0, 2).toUpperCase();
}

export function formatPlanLine(item) {
  if (!item) return "";
  if (item.title && item.content) return `${item.title}（${item.content.replace(/\s+/g, " ")}）`;
  return item.title || item.content || "";
}

/**
 * Collect unfinished (pending/waiting) plan items from recent past days so the user can carry them over.
 */
export function collectUnfinishedPastPlans(tasks, todayKey, lookbackDays = 7) {
  const startDay = shiftDayKey(todayKey, -lookbackDays);
  const items = [];
  for (const task of tasks || []) {
    if (task.status === "已完成") continue;
    for (const day of Object.keys(task.dailyActions || {})) {
      if (day < startDay || day >= todayKey) continue;
      const list = getCellItems(task, day, { includeCanceled: true }) || [];
      list.forEach((item, rawIndex) => {
        if (item.status === "pending" || item.status === "waiting") {
          items.push({ task, day, rawIndex, item });
        }
      });
    }
  }
  return items.sort((left, right) => right.day.localeCompare(left.day));
}

/**
 * Generate a clean, ready-to-share daily or weekly report from workspace data.
 */
export function getIsoWeekInfo(dayKeyOrDate) {
  const d = typeof dayKeyOrDate === "string"
    ? new Date(`${dayKeyOrDate}T00:00:00`)
    : new Date(dayKeyOrDate);
  if (Number.isNaN(d.getTime())) return { year: new Date().getFullYear(), week: 1 };
  const target = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((target - yearStart) / 86400000) + 1) / 7);
  return { year: target.getUTCFullYear(), week };
}

export function getMonthBounds(year, month) {
  const y = Number(year);
  const m = Number(month); // 1..12
  const first = new Date(y, m - 1, 1);
  const last = new Date(y, m, 0);
  const nextFirst = new Date(y, m, 1);
  const nextLast = new Date(y, m + 1, 0);
  return {
    year: first.getFullYear(),
    month: first.getMonth() + 1,
    monthKey: `${first.getFullYear()}-${String(first.getMonth() + 1).padStart(2, "0")}`,
    start: dateKey(first),
    end: dateKey(last),
    nextStart: dateKey(nextFirst),
    nextEnd: dateKey(nextLast)
  };
}

export function buildWorkReport(data, {
  mode = "daily", // "daily" | "weekly" | "monthly"
  dayKey,
  weekStart,
  weekEnd,
  monthStart,
  monthEnd,
  format = "chat", // "chat" | "markdown" | "compact"
  includeUpcoming = true,
  includeRisks = true,
  authorName = ""
} = {}) {
  const tasks = data?.tasks || [];
  const archivedTasks = data?.archivedTasks || [];
  const allTasks = [...tasks, ...archivedTasks];
  const isMonthly = mode === "monthly";
  const isWeekly = mode === "weekly";
  const fallbackToday = isValidDayKey(dayKey) ? dayKey : dateKey(new Date());

  let rangeStart = fallbackToday;
  let rangeEnd = fallbackToday;
  let nextStart = shiftDayKey(fallbackToday, 1);
  let nextEnd = shiftDayKey(fallbackToday, 1);

  if (isWeekly) {
    rangeStart = isValidDayKey(weekStart) ? weekStart : dateKey(getMonday(new Date(`${fallbackToday}T00:00:00`)));
    rangeEnd = isValidDayKey(weekEnd) ? weekEnd : shiftDayKey(rangeStart, 6);
    nextStart = shiftDayKey(rangeEnd, 1);
    nextEnd = shiftDayKey(rangeEnd, 7);
  } else if (isMonthly) {
    const base = isValidDayKey(monthStart) ? monthStart : fallbackToday;
    const [yy, mm] = base.split("-").map(Number);
    const bounds = getMonthBounds(yy, mm);
    rangeStart = isValidDayKey(monthStart) ? monthStart : bounds.start;
    rangeEnd = isValidDayKey(monthEnd) ? monthEnd : bounds.end;
    nextStart = bounds.nextStart;
    nextEnd = bounds.nextEnd;
  }

  const doneItems = [];
  const inProgressItems = [];
  const nextPlanItems = [];
  const tasksWithDoneActions = new Set();

  for (const task of allTasks) {
    const isArchived = !tasks.includes(task);
    for (const [day] of Object.entries(task.dailyActions || {})) {
      const items = getCellItems(task, day) || [];
      if (day >= rangeStart && day <= rangeEnd) {
        items.forEach((item) => {
          const text = formatPlanLine(item);
          if (!text) return;
          if (item.done || item.status === "done") {
            doneItems.push({ task: task.name, category: task.category, day, text });
            tasksWithDoneActions.add(task.id);
          } else if (!isArchived) {
            inProgressItems.push({ task: task.name, category: task.category, day, text, waiting: item.status === "waiting" });
          }
        });
      }
      if (!isArchived && includeUpcoming && day >= nextStart && day <= nextEnd) {
        items.forEach((item) => {
          if (item.done || item.status === "done") return;
          const text = formatPlanLine(item);
          if (text) nextPlanItems.push({ task: task.name, category: task.category, day, text });
        });
      }
    }

    if (isArchived && task.archivedAt) {
      const archDt = new Date(task.archivedAt);
      if (!Number.isNaN(archDt.getTime())) {
        const archDay = dateKey(archDt);
        if (archDay >= rangeStart && archDay <= rangeEnd && !tasksWithDoneActions.has(task.id)) {
          doneItems.push({ task: task.name, category: task.category, day: archDay, text: "任务已完结归档" });
        }
      }
    }
  }

  // Include quick temporary todos (inbox) so colleagues who track light daily items get accurate daily/weekly/monthly reports
  for (const item of Array.isArray(data?.inbox) ? data.inbox : []) {
    const text = String(item?.text || "").trim();
    if (!text) continue;
    const itemDay = item.day && isValidDayKey(item.day) ? item.day : "";
    const doneDay = item.doneDay && isValidDayKey(item.doneDay) ? item.doneDay : itemDay;
    if (item.done) {
      if (doneDay && doneDay >= rangeStart && doneDay <= rangeEnd) {
        doneItems.push({ task: "今日小事", category: "今日小事", day: doneDay, text });
      }
    } else if (itemDay) {
      if (itemDay >= rangeStart && itemDay <= rangeEnd) {
        inProgressItems.push({ task: "今日小事", category: "今日小事", day: itemDay, text, waiting: false });
      } else if (includeUpcoming && itemDay >= nextStart && itemDay <= nextEnd) {
        nextPlanItems.push({ task: "今日小事", category: "今日小事", day: itemDay, text });
      }
    }
  }

  const risks = [];
  const riskRefDay = dayKey && isValidDayKey(dayKey) ? dayKey : dateKey(new Date());
  if (includeRisks) {
    for (const task of tasks) {
      if (task.status === "已完成") continue;
      if (task.blocked) {
        risks.push(`${task.name}（阻塞中${task.blockerReason ? `：${task.blockerReason}` : ""}）`);
      }
      if (task.deadlineMode === "date" && task.deadlineDate && isValidDayKey(task.deadlineDate)) {
        const delta = diffDays(riskRefDay, task.deadlineDate);
        if (delta < 0) risks.push(`${task.name}（已逾期 ${Math.abs(delta)} 天，截止 ${task.deadlineDate}）`);
        else if (delta <= 3) risks.push(`${task.name}（${delta === 0 ? "今日截止" : `${delta} 天后截止`}，${task.deadlineDate}）`);
      }
    }
  }

  const safeRangeStart = rangeStart || riskRefDay;
  const safeRangeEnd = rangeEnd || safeRangeStart;
  let headerTitle;
  if (isMonthly) {
    const [yy, mm] = safeRangeStart.split("-");
    headerTitle = `工作月报（${yy}年${mm}月 · ${safeRangeStart} ~ ${safeRangeEnd}）${authorName ? ` · ${authorName}` : ""}`;
  } else if (isWeekly) {
    const wk = getIsoWeekInfo(safeRangeStart);
    headerTitle = `工作周报（${wk.year}年第${wk.week}周 · ${safeRangeStart} ~ ${safeRangeEnd}）${authorName ? ` · ${authorName}` : ""}`;
  } else {
    headerTitle = `工作日报（${safeRangeStart}）${authorName ? ` · ${authorName}` : ""}`;
  }

  const groupByTask = (list) => {
    const map = new Map();
    for (const entry of list) {
      if (!map.has(entry.task)) map.set(entry.task, []);
      map.get(entry.task).push(entry);
    }
    return [...map.entries()];
  };

  const CN_NUM = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
  const formal = format === "formal";
  const md = format === "markdown";
  const compact = format === "compact";
  const lines = [];
  let sectionIdx = 0;

  lines.push(md ? `# ${headerTitle}` : headerTitle);
  lines.push("");

  const renderSection = (title, list, emptyText) => {
    const num = CN_NUM[sectionIdx] || String(sectionIdx + 1);
    sectionIdx += 1;
    if (formal) {
      lines.push(`${num}、${title}${list.length ? `（共 ${list.length} 项）` : ""}`);
    } else {
      lines.push(md ? `## ${title}` : `【${title}】`);
    }
    if (!list.length) {
      lines.push(md ? `- ${emptyText}` : `  ${emptyText}`);
      lines.push("");
      return;
    }
    if (compact) {
      list.forEach((entry, index) => {
        const suffix = entry.waiting ? " [待跟进]" : "";
        lines.push(`${index + 1}. [${entry.task}] ${entry.text}${suffix}`);
      });
    } else if (formal) {
      groupByTask(list).forEach(([taskName, entries], taskIndex) => {
        if (entries.length === 1) {
          const entry = entries[0];
          const suffix = entry.waiting ? "（待跟进）" : "";
          lines.push(`  ${taskIndex + 1}. ${taskName}：${entry.text}${suffix}`);
        } else {
          lines.push(`  ${taskIndex + 1}. ${taskName}`);
          entries.forEach((entry, subIdx) => {
            const suffix = entry.waiting ? "（待跟进）" : "";
            const dayTag = (isWeekly || isMonthly) ? `（${formatDateInput(entry.day)}）` : "";
            lines.push(`     (${subIdx + 1}) ${entry.text}${dayTag}${suffix}`);
          });
        }
      });
    } else {
      groupByTask(list).forEach(([taskName, entries], taskIndex) => {
        if (entries.length === 1) {
          const entry = entries[0];
          const suffix = entry.waiting ? "（待跟进）" : "";
          const prefix = md ? `- **${taskName}**：` : `${taskIndex + 1}. ${taskName}：`;
          lines.push(`${prefix}${entry.text}${suffix}`);
        } else {
          lines.push(md ? `- **${taskName}**` : `${taskIndex + 1}. ${taskName}`);
          entries.forEach((entry) => {
            const suffix = entry.waiting ? "（待跟进）" : "";
            const dayTag = (isWeekly || isMonthly) ? `[${formatDateInput(entry.day)}] ` : "";
            lines.push(md ? `  - ${dayTag}${entry.text}${suffix}` : `   · ${dayTag}${entry.text}${suffix}`);
          });
        }
      });
    }
    lines.push("");
  };

  renderSection(isMonthly ? "本月已完成" : isWeekly ? "本周已完成" : "今日已完成", doneItems, "暂无已完成记录");
  renderSection(isMonthly ? "本月推进中与待跟进" : isWeekly ? "推进中与待跟进" : "推进中 / 待跟进", inProgressItems, "无未完成事项");
  if (includeUpcoming) {
    renderSection(isMonthly ? "下月计划" : isWeekly ? "下周计划" : "明日计划", nextPlanItems, "暂未安排");
  }
  if (includeRisks && risks.length) {
    const num = CN_NUM[sectionIdx] || String(sectionIdx + 1);
    lines.push(formal ? `${num}、风险与需协调事项` : md ? "## 风险与临期提醒" : "【风险与临期提醒】");
    risks.forEach((risk, index) => {
      lines.push(formal ? `  ${index + 1}. ${risk}` : md ? `- ${risk}` : `${index + 1}. ${risk}`);
    });
    lines.push("");
  }

  return {
    text: lines.join("\n").trim(),
    stats: {
      doneCount: doneItems.length,
      inProgressCount: inProgressItems.length,
      nextPlanCount: nextPlanItems.length,
      riskCount: risks.length
    }
  };
}

export function createSampleWorkspaceTasks(todayKey) {
  const tomorrow = shiftDayKey(todayKey, 1);
  const nextWeek = shiftDayKey(todayKey, 5);
  return [
    normalizeTask({
      id: genId(),
      name: "重点项目里程碑评审准备",
      category: "项目推进",
      priority: "高",
      status: "进行中",
      responsible: "我",
      participants: "",
      deadlineMode: "date",
      deadlineDate: nextWeek,
      dailyActions: {
        [todayKey]: [
          { title: "汇总本周核心进展与风险清单", content: "对齐设计、开发与测试交付节点", done: false, status: "pending" },
          { title: "确认评审会时间与参会人员", content: "", done: true, status: "done" }
        ],
        [tomorrow]: [
          { title: "输出评审纪要并同步各方", content: "", done: false, status: "pending" }
        ]
      }
    }),
    normalizeTask({
      id: genId(),
      name: "日常协作与跨部门跟进",
      category: "日常事务",
      priority: "中",
      status: "进行中",
      responsible: "我",
      participants: "",
      deadlineMode: "text",
      deadlineText: "每周五",
      dailyActions: {
        [todayKey]: [
          { title: "同步部门周报要点", content: "可直接前往左侧「工作汇报」一键生成", done: false, status: "pending" }
        ]
      }
    })
  ];
}
