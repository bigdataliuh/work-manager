import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PRIORITY_OPTIONS,
  STATUS_OPTIONS,
  catColor,
  collectUnfinishedPastPlans,
  dateKey,
  dayLabel,
  deadlineSortValue,
  diffDays,
  formatDateInput,
  formatRecurrenceLabel,
  getCellItems,
  getIsoWeekInfo,
  getMonday,
  isValidDayKey,
  shiftDayKey
} from "../data.js";
import { CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { MentionInput } from "../components/MentionInput.jsx";
import { Avatar, DeadlineChip, EmptyState, PriorityBadge, ProgressRing, StatusBadge } from "../components/UI.jsx";

const SECONDARY_VIEWS = new Set(["projects", "kb", "team", "archive", "settings"]);
const PRIO_WEIGHT = { 高: 0, 中: 1, 低: 2 };
const PRIO_PILL_CLASS = { 高: "tone-high", 中: "tone-mid", 低: "tone-low" };
const STATUS_PILL_CLASS = { 进行中: "tone-active", 待启动: "tone-pending", 已搁置: "tone-hold", 已完成: "tone-done" };

const SUBPAGE_META = {
  projects: { title: "项目空间", icon: "Briefcase" },
  kb: { title: "知识库", icon: "BookOpen" },
  team: { title: "团队总览", icon: "Users" },
  archive: { title: "已完结归档", icon: "Archive" },
  settings: { title: "设置中心", icon: "Settings" }
};

function formatInboxDayBadge(dayKey, todayKey) {
  if (!dayKey || !todayKey || dayKey === todayKey) return null;
  const delta = diffDays(todayKey, dayKey);
  if (!Number.isFinite(delta)) return null;
  const shortDate = dayKey.slice(5);
  if (delta === 1) return { label: `明天 ${shortDate}`, overdue: false };
  if (delta === 2) return { label: `后天 ${shortDate}`, overdue: false };
  if (delta === -1) return { label: `昨天 ${shortDate}`, overdue: true };
  const [y, m, d] = dayKey.split("-").map(Number);
  const dow = ["日", "一", "二", "三", "四", "五", "六"][new Date(Date.UTC(y, m - 1, d)).getUTCDay()] || "";
  return {
    label: dow ? `周${dow} ${shortDate}` : shortDate,
    overdue: delta < 0
  };
}

export function MobileShell({
  currentUser,
  workspaceUser,
  isAdmin,
  isSuperAdmin = false,
  isDeptManager = false,
  isImpersonating = false,
  canAccessTeam,
  readOnly = false,
  adminUsers = [],
  projects = [],
  collabTasks = [],
  mentionUsers = [],
  notifications = [],
  preferences,
  view,
  setView,
  data,
  filteredTasks,
  todayKey,
  weekStart,
  weekEnd,
  mobileDay,
  setMobileDay,
  filterCat,
  setFilterCat,
  searchQuery,
  setSearchQuery,
  sync,
  unreadNotifications = 0,
  onOpenNotifications,
  onOpenAiAssistant,
  onOpenCreateTask,
  onOpenTask,
  onOpenCollabTask,
  onOpenPlanDrawer,
  onToggleItemDone,
  onQuickAddPlan,
  onQuickUpdateTask,
  onArchiveTask,
  onAddInboxItem,
  onEditInboxItem,
  onToggleInboxItem,
  onClearCompletedInbox,
  onDeleteInboxItem,
  onConvertInboxToTask,
  onDeferItemToDay,
  onUpdateDeferralStatus,
  onCarryOverAll,
  onJumpToNotification,
  onCompleteNotification,
  onGoToReport,
  onSwitchWorkspace,
  onReturnOwnWorkspace,
  onLoadSample,
  onLogout,
  onToast,
  renderProjects,
  renderReport,
  renderKnowledge,
  renderTeam,
  renderArchive,
  renderSettings,
  banners
}) {
  const [hubOpen, setHubOpen] = useState(false);
  const [showSearch, setShowSearch] = useState(false);

  // Today state
  const [quickTaskId, setQuickTaskId] = useState("__inbox__");
  const [quickText, setQuickText] = useState("");
  const [editingInboxId, setEditingInboxId] = useState(null);
  const [editingInboxText, setEditingInboxText] = useState("");
  const [showCarryOverDetail, setShowCarryOverDetail] = useState(false);
  const [showAllCarryOver, setShowAllCarryOver] = useState(false);
  const [showOldCompletedInbox, setShowOldCompletedInbox] = useState(false);
  const [listening, setListening] = useState(false);

  // Tasks filter/sort state
  const [statusFilter, setStatusFilter] = useState("全部");
  const [priorityFilter, setPriorityFilter] = useState("全部");
  const [projectFilter, setProjectFilter] = useState("全部");
  const [onlyBlocked, setOnlyBlocked] = useState(false);
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  const [sortBy, setSortBy] = useState("default");
  const [showMoreFilters, setShowMoreFilters] = useState(false);

  // Refs for swipe gestures, speech recognition & quick scroll jumps
  const prevViewRef = useRef(view);
  const recognitionRef = useRef(null);
  const intentionalStopRef = useRef(false);
  const swipeStartRef = useRef(null);
  const collabCardRef = useRef(null);
  const mentionsCardRef = useRef(null);
  const alertsCardRef = useRef(null);
  const contentScrollRef = useRef(null);

  const hasTeamAccess = Boolean(canAccessTeam ?? isAdmin);
  const supportsSpeech = typeof window !== "undefined" && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

  // Automatically close Hub whenever an external navigation changes `view`
  useEffect(() => {
    if (prevViewRef.current !== view) {
      prevViewRef.current = view;
      setHubOpen(false);
    }
  }, [view]);

  // Reset scroll position cleanly when switching top-level screens
  useEffect(() => {
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [view, hubOpen]);

  // Keep project filter valid when project list changes
  useEffect(() => {
    if (projectFilter !== "全部" && !projects.some((p) => String(p.id) === projectFilter)) {
      setProjectFilter("全部");
    }
  }, [projectFilter, projects]);

  const stopSpeech = useCallback(() => {
    if (!recognitionRef.current) return;
    intentionalStopRef.current = true;
    try { recognitionRef.current.stop(); } catch { /* ignore */ }
    recognitionRef.current = null;
    setListening(false);
  }, []);

  useEffect(() => {
    stopSpeech();
  }, [workspaceUser?.id, mobileDay, stopSpeech]);

  useEffect(() => () => stopSpeech(), [stopSpeech]);

  function toggleVoiceCapture() {
    if (!supportsSpeech) {
      onToast?.("当前浏览器不支持原生语音识别（推荐使用 Safari / Chrome / Edge）", "warning");
      return;
    }
    if (listening) {
      stopSpeech();
      return;
    }
    try {
      const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
      const rec = new SpeechRec();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = false;
      intentionalStopRef.current = false;
      rec.onresult = (event) => {
        const pieces = [];
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          if (event.results[i].isFinal) pieces.push(event.results[i][0].transcript);
        }
        if (pieces.length) {
          const joined = pieces.join(" ");
          setQuickText((prev) => (prev ? `${prev} ${joined}` : joined));
        }
      };
      rec.onerror = (event) => {
        setListening(false);
        recognitionRef.current = null;
        if (intentionalStopRef.current || event?.error === "aborted") return;
        onToast?.("语音识别中断，请检查麦克风权限", "warning");
      };
      rec.onend = () => {
        setListening(false);
        recognitionRef.current = null;
      };
      recognitionRef.current = rec;
      rec.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      setListening(false);
      onToast?.("无法启动语音识别，请检查麦克风权限", "warning");
    }
  }

  function commitMobileInboxEdit(item = null) {
    if (!editingInboxId) return;
    const trimmed = editingInboxText.trim();
    if (trimmed && (!item || trimmed !== item.text)) {
      onEditInboxItem?.(editingInboxId, trimmed);
    }
    setEditingInboxId(null);
    setEditingInboxText("");
  }

  const safeTodayKey = isValidDayKey(todayKey) ? todayKey : dateKey(new Date());
  const safeMobileDay = isValidDayKey(mobileDay) ? mobileDay : safeTodayKey;
  const mobileDayObj = new Date(`${safeMobileDay}T00:00:00`);
  const monday = getMonday(mobileDayObj);
  const mondayStr = dateKey(monday);
  const weekIso = useMemo(() => getIsoWeekInfo(safeMobileDay), [safeMobileDay]);
  const isSelectedToday = safeMobileDay === safeTodayKey;

  const days = useMemo(() => {
    const base = new Date(`${mondayStr}T00:00:00`);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(base);
      d.setDate(d.getDate() + i);
      return d;
    });
  }, [mondayStr]);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [Number(p.id), p])),
    [projects]
  );

  const activeTasks = useMemo(
    () => (data.tasks || []).filter((t) => t.status !== "已完成"),
    [data.tasks]
  );

  const effectiveTaskId = quickTaskId === "__inbox__"
    ? "__inbox__"
    : (quickTaskId && activeTasks.some((t) => t.id === quickTaskId) ? quickTaskId : "__inbox__");

  // Sorted identically to desktop TodayView (blocked -> overdue -> priority -> name)
  const dayGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const planned = [];
    for (const task of data.tasks || []) {
      const items = getCellItems(task, safeMobileDay);
      if (!items?.length) continue;
      if (q) {
        const hit =
          String(task.name || "").toLowerCase().includes(q) ||
          items.some((i) => (i.title || "").toLowerCase().includes(q) || (i.content || "").toLowerCase().includes(q));
        if (!hit) continue;
      }
      planned.push({ task, items });
    }
    return planned.sort((a, b) => {
      if (Boolean(a.task.blocked) !== Boolean(b.task.blocked)) return a.task.blocked ? -1 : 1;
      const aOverdue = a.task.deadlineMode === "date" && a.task.deadlineDate && a.task.deadlineDate < safeTodayKey;
      const bOverdue = b.task.deadlineMode === "date" && b.task.deadlineDate && b.task.deadlineDate < safeTodayKey;
      if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;
      const pa = PRIO_WEIGHT[a.task.priority] ?? 1;
      const pb = PRIO_WEIGHT[b.task.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      return String(a.task.name || "").localeCompare(String(b.task.name || ""), "zh-Hans-CN");
    });
  }, [data.tasks, safeMobileDay, safeTodayKey, searchQuery]);

  const activeInbox = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return (data.inbox || []).filter((item) => {
      if (isSelectedToday) {
        if (item.done && item.doneDay !== safeTodayKey && (item.doneDay || item.day !== safeTodayKey)) return false;
      } else {
        const matchesDay = item.done
          ? (item.doneDay === safeMobileDay || (!item.doneDay && item.day === safeMobileDay))
          : item.day === safeMobileDay;
        if (!matchesDay) return false;
      }
      if (q && !String(item.text || "").toLowerCase().includes(q)) return false;
      return true;
    });
  }, [data.inbox, isSelectedToday, safeTodayKey, safeMobileDay, searchQuery]);

  const olderCompletedInbox = useMemo(
    () => (isSelectedToday
      ? (data.inbox || []).filter((item) => item.done && item.doneDay !== safeTodayKey && (item.doneDay || item.day !== safeTodayKey))
      : []),
    [data.inbox, isSelectedToday, safeTodayKey]
  );

  const totalCompletedInboxCount = useMemo(
    () => (data.inbox || []).filter((item) => item.done).length,
    [data.inbox]
  );

  const dayStat = useMemo(() => {
    let total = 0;
    let done = 0;
    for (const g of dayGroups) {
      total += g.items.length;
      done += g.items.filter((i) => i.done).length;
    }
    for (const item of activeInbox) {
      total += 1;
      if (item.done) done += 1;
    }
    return { total, done, pending: total - done };
  }, [dayGroups, activeInbox]);

  // Badge on Today tab always reflects today's pending count
  const todayPendingBadge = useMemo(() => {
    let count = 0;
    for (const task of data.tasks || []) {
      const items = getCellItems(task, safeTodayKey);
      if (items?.length) count += items.filter((i) => !i.done).length;
    }
    for (const item of data.inbox || []) {
      if (!item.done) count += 1;
    }
    return count;
  }, [data.tasks, data.inbox, safeTodayKey]);

  // Day status dots across the 7-day strip: "done" | "pending" | null
  const dayDotStatus = useMemo(() => {
    const map = new Map();
    for (const d of days) {
      const key = dateKey(d);
      let total = 0;
      let done = 0;
      for (const task of data.tasks || []) {
        const items = getCellItems(task, key);
        if (items?.length) {
          total += items.length;
          done += items.filter((i) => i.done).length;
        }
      }
      if (total > 0) {
        map.set(key, done === total ? "done" : "pending");
      }
    }
    return map;
  }, [days, data.tasks]);

  const pastUnfinished = useMemo(
    () => (isSelectedToday ? collectUnfinishedPastPlans(data.tasks || [], safeTodayKey, 14) : []),
    [isSelectedToday, data.tasks, safeTodayKey]
  );

  const blockedTasks = useMemo(
    () => activeTasks.filter((t) => t.blocked),
    [activeTasks]
  );

  const deadlineAlerts = useMemo(() => {
    const list = [];
    for (const task of activeTasks) {
      if (task.deadlineMode !== "date" || !task.deadlineDate) continue;
      const delta = diffDays(safeTodayKey, task.deadlineDate);
      if (delta <= 7) list.push({ task, delta });
    }
    return list.sort((a, b) => a.delta - b.delta);
  }, [activeTasks, safeTodayKey]);

  const riskTaskCount = useMemo(() => {
    const ids = new Set();
    deadlineAlerts.forEach((a) => ids.add(a.task.id));
    blockedTasks.forEach((t) => ids.add(t.id));
    return ids.size;
  }, [deadlineAlerts, blockedTasks]);

  const openMentions = useMemo(
    () => (notifications || []).filter((item) => !item.completedAt && item.sourceType !== "mention_done").slice(0, 6),
    [notifications]
  );

  const getWeekProgress = useCallback((task) => {
    let total = 0;
    let done = 0;
    for (const day of Object.keys(task.dailyActions || {})) {
      if (weekStart && day < weekStart) continue;
      if (weekEnd && day > weekEnd) continue;
      const items = getCellItems(task, day);
      if (items?.length) {
        total += items.length;
        done += items.filter((i) => i.done).length;
      }
    }
    return { total, done };
  }, [weekStart, weekEnd]);

  // Mobile Tasks filtered + sorted list (matches desktop TasksView)
  const visibleTasks = useMemo(() => {
    const list = (filteredTasks || []).filter((task) => {
      if (statusFilter !== "全部" && task.status !== statusFilter) return false;
      if (priorityFilter !== "全部" && task.priority !== priorityFilter) return false;
      if (projectFilter !== "全部" && String(task.projectId || "") !== projectFilter) return false;
      if (onlyBlocked && !task.blocked) return false;
      if (onlyOverdue) {
        const isOverdue = task.status !== "已完成" && task.deadlineMode === "date" && Boolean(task.deadlineDate) && task.deadlineDate < safeTodayKey;
        if (!isOverdue) return false;
      }
      return true;
    });
    if (sortBy === "default") return list;
    return [...list].sort((a, b) => {
      if (sortBy === "deadline") {
        const da = deadlineSortValue(a);
        const db = deadlineSortValue(b);
        if (da !== db) return da - db;
        return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hans-CN");
      }
      if (sortBy === "priority") {
        const pa = PRIO_WEIGHT[a.priority] ?? 1;
        const pb = PRIO_WEIGHT[b.priority] ?? 1;
        if (pa !== pb) return pa - pb;
        return deadlineSortValue(a) - deadlineSortValue(b);
      }
      if (sortBy === "progress") {
        const ra = getWeekProgress(a);
        const rb = getWeekProgress(b);
        const pctA = ra.total ? ra.done / ra.total : -1;
        const pctB = rb.total ? rb.done / rb.total : -1;
        return pctB - pctA;
      }
      return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hans-CN");
    });
  }, [filteredTasks, statusFilter, priorityFilter, projectFilter, onlyBlocked, onlyOverdue, safeTodayKey, sortBy, getWeekProgress]);

  const advancedFilterCount = (statusFilter !== "全部" ? 1 : 0) + (priorityFilter !== "全部" ? 1 : 0) + (projectFilter !== "全部" ? 1 : 0);
  const hasActiveTaskFilter = filterCat !== "全部" || advancedFilterCount > 0 || onlyBlocked || onlyOverdue || sortBy !== "default";

  function resetTaskFilters() {
    setFilterCat("全部");
    setStatusFilter("全部");
    setPriorityFilter("全部");
    setProjectFilter("全部");
    setOnlyBlocked(false);
    setOnlyOverdue(false);
    setSortBy("default");
  }

  function handleQuickSubmit(event) {
    event.preventDefault();
    if (readOnly || !quickText.trim()) return;
    if (effectiveTaskId === "__inbox__") {
      onAddInboxItem?.(quickText.trim(), safeMobileDay);
    } else {
      onQuickAddPlan?.(effectiveTaskId, safeMobileDay, quickText.trim());
    }
    setQuickText("");
  }

  function shiftWeek(deltaDays) {
    setMobileDay(shiftDayKey(safeMobileDay, deltaDays));
  }

  function handleStripTouchStart(event) {
    const touch = event.touches?.[0];
    if (!touch) return;
    swipeStartRef.current = { x: touch.clientX, y: touch.clientY };
  }

  function handleStripTouchEnd(event) {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    const touch = event.changedTouches?.[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      shiftWeek(dx < 0 ? 7 : -7);
    }
  }

  function openPrimaryTab(nextView) {
    setHubOpen(false);
    setView(nextView);
  }

  function openFromHub(nextView) {
    setHubOpen(false);
    setView(nextView);
  }

  const isDayView = !hubOpen && (view === "today" || view === "week");
  const isTasksView = !hubOpen && view === "tasks";
  const isReportView = !hubOpen && view === "report";
  const isSecondaryView = !hubOpen && SECONDARY_VIEWS.has(view);
  const showSearchButton = isDayView || isTasksView;

  const syncDotCls = sync.status === "ok" ? "ok" : sync.status === "error" || sync.status === "conflict" ? "error" : "syncing";
  const syncLabel = {
    idle: "准备中",
    loading: "加载中…",
    syncing: "同步中…",
    pending: "待同步",
    ok: "云端已同步",
    error: "同步失败 · 点此重试",
    conflict: "存在版本冲突"
  }[sync.status] || "同步中";

  const userDisplayName = currentUser?.displayName || currentUser?.username || "";
  const userRoleLabel = currentUser?.jobTitle
    ? (currentUser.departmentName && !currentUser.jobTitle.includes(currentUser.departmentName)
        ? `${currentUser.departmentName} · ${currentUser.jobTitle}`
        : currentUser.jobTitle)
    : currentUser?.departmentName
      ? `${currentUser.departmentName}${isDeptManager ? " · 主管" : ""}`
      : (isSuperAdmin ? "公司最高权限" : isAdmin ? "管理员" : "团队成员");

  const primaryHeaderTitle = hubOpen
    ? "工作台"
    : isTasksView
      ? `全部任务`
      : isReportView
        ? "工作汇报"
        : (isImpersonating
            ? `${workspaceUser?.displayName || workspaceUser?.username}`
            : (workspaceUser?.displayName || userDisplayName));

  const primaryHeaderSub = hubOpen
    ? userRoleLabel
    : isTasksView
      ? `共 ${data.tasks.length} 项活跃`
      : isReportView
        ? "日报 · 周报 · 月报"
        : `${mobileDayObj.getFullYear()}年${mobileDayObj.getMonth() + 1}月`;

  const subpageTitle = SUBPAGE_META[view]?.title || "工作台";
  const visibleCarryOver = showAllCarryOver ? pastUnfinished : pastUnfinished.slice(0, 6);

  return (
    <div className="mobile-shell">
      {banners}

      {/* Contextual App Header: Subpage with Back vs Clean Primary Header */}
      {isSecondaryView ? (
        <header className="mobile-header is-subpage">
          <button
            type="button"
            className="mob-back-btn"
            aria-label="返回工作台"
            onClick={() => setHubOpen(true)}
          >
            <Icon.ChevronLeft size={19} />
            <span>工作台</span>
          </button>
          <div className="mob-header-center-title">{subpageTitle}</div>
          <div className="mob-header-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              aria-label="AI 助手"
              onClick={onOpenAiAssistant}
            >
              <Icon.Sparkles size={17} style={{ color: "var(--accent)" }} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm notif-btn"
              aria-label="通知中心"
              onClick={onOpenNotifications}
            >
              <Icon.Bell size={17} />
              {unreadNotifications > 0 ? (
                <span className="mob-notif-count tabular">{unreadNotifications > 9 ? "9+" : unreadNotifications}</span>
              ) : null}
            </button>
          </div>
        </header>
      ) : (
        <header className="mobile-header">
          <div className="mob-header-left">
            <div className="brand-mark mob-brand-mark">
              <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" />
            </div>
            <div className="mob-header-title-wrap">
              <div className="mob-header-title-row">
                <span className="mob-header-title">{primaryHeaderTitle}</span>
                <button
                  type="button"
                  className={`mobile-sync-btn ${sync.status === "error" || sync.status === "conflict" ? "is-error" : ""}`}
                  aria-label={sync.status === "error" ? "同步失败，点击重试" : `同步状态：${syncLabel}`}
                  onClick={sync.status === "error" ? sync.retry : undefined}
                >
                  <span className={`sync-dot ${syncDotCls}`} />
                  {sync.status === "error" ? <span>重试</span> : null}
                </button>
              </div>
              <div className="mob-header-sub tabular">{primaryHeaderSub}</div>
            </div>
          </div>

          <div className="mob-header-actions">
            {showSearchButton ? (
              <button
                type="button"
                className={`btn btn-ghost btn-icon btn-sm ${showSearch || searchQuery ? "is-active-icon" : ""}`}
                aria-label="搜索任务或计划"
                onClick={() => setShowSearch((prev) => !prev)}
              >
                <Icon.Search size={17} />
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              aria-label="AI 助手"
              onClick={onOpenAiAssistant}
            >
              <Icon.Sparkles size={17} style={{ color: "var(--accent)" }} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm notif-btn"
              aria-label="通知中心"
              onClick={onOpenNotifications}
            >
              <Icon.Bell size={17} />
              {unreadNotifications > 0 ? (
                <span className="mob-notif-count tabular">{unreadNotifications > 9 ? "9+" : unreadNotifications}</span>
              ) : null}
            </button>
          </div>
        </header>
      )}

      {/* Expandable Search Bar (Today & Tasks) */}
      {(showSearch || searchQuery) && showSearchButton ? (
        <div className="mob-search-bar">
          <div className="mob-search-field">
            <Icon.Search size={15} className="mob-search-icon" />
            <input
              className="mob-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={isTasksView ? "搜索任务名称、负责人或标签…" : "搜索当日任务、计划或小事…"}
              autoFocus={showSearch}
            />
            {searchQuery ? (
              <button
                type="button"
                className="mob-search-clear"
                aria-label="清空搜索"
                onClick={() => setSearchQuery("")}
              >
                <Icon.X size={14} />
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setSearchQuery("");
              setShowSearch(false);
            }}
          >
            取消
          </button>
        </div>
      ) : null}

      {/* ===================== TAB 1: TODAY / DAY PLAN ===================== */}
      {isDayView ? (
        <>
          <div
            className="mob-week-bar"
            onTouchStart={handleStripTouchStart}
            onTouchEnd={handleStripTouchEnd}
          >
            <div className="mob-week-meta-row">
              <span className="mob-week-label tabular">
                {mobileDayObj.getFullYear()}年{mobileDayObj.getMonth() + 1}月 · 第{weekIso.week}周
              </span>
              <div className="mob-week-nav-group">
                {!isSelectedToday ? (
                  <button
                    type="button"
                    className="mob-today-pill"
                    onClick={() => setMobileDay(safeTodayKey)}
                  >
                    回今日
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-sm"
                  aria-label="上一周"
                  onClick={() => shiftWeek(-7)}
                >
                  <Icon.ChevronLeft size={16} />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-sm"
                  aria-label="下一周"
                  onClick={() => shiftWeek(7)}
                >
                  <Icon.ChevronRight size={16} />
                </button>
              </div>
            </div>

            <div className="mobile-day-strip">
              {days.map((date) => {
                const key = dateKey(date);
                const dotState = dayDotStatus.get(key);
                return (
                  <button
                    key={key}
                    type="button"
                    className={`mobile-day-chip ${key === safeMobileDay ? "active" : ""} ${key === safeTodayKey ? "today" : ""}`}
                    onClick={() => setMobileDay(key)}
                  >
                    <span className="dow">{dayLabel(date).replace(/^周/, "")}</span>
                    <span className="num tabular">{date.getDate()}</span>
                    <span
                      className={`dot-indicator ${dotState === "done" ? "is-done" : ""}`}
                      style={{ opacity: dotState ? 1 : 0 }}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mobile-content" ref={contentScrollRef}>
            {/* Hero Progress & Quick Signal Pills */}
            <div className="card mob-today-hero">
              <div className="mob-today-hero-main">
                <ProgressRing value={dayStat.done} total={dayStat.total} size={48} stroke={4.5} />
                <div className="mob-today-hero-copy">
                  <div className="mob-today-hero-date">
                    {mobileDayObj.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "short" })}
                    {isSelectedToday ? <span className="badge badge-active" style={{ marginLeft: 6 }}>今天</span> : null}
                  </div>
                  <div className="mob-today-hero-sub tabular">
                    {dayStat.total
                      ? (dayStat.pending > 0
                          ? `已完成 ${dayStat.done}/${dayStat.total} 项 · 还剩 ${dayStat.pending} 项待办`
                          : `全部 ${dayStat.total} 项计划已收口`)
                      : `${isSelectedToday ? "今天" : "当日"}暂无排期，先写下最重要的事吧`}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm mob-hero-report-btn"
                  onClick={() => {
                    if (onGoToReport) onGoToReport();
                    else openPrimaryTab("report");
                  }}
                >
                  <Icon.FileText size={13} /> 日报
                </button>
              </div>

              {(riskTaskCount > 0 || (!isImpersonating && openMentions.length > 0) || collabTasks.length > 0) ? (
                <div className="mob-signal-pills">
                  {riskTaskCount > 0 ? (
                    <button
                      type="button"
                      className="mob-signal-chip is-danger"
                      onClick={() => alertsCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                    >
                      <Icon.Clock size={12} /> 临期/阻塞 {riskTaskCount}
                    </button>
                  ) : null}
                  {!isImpersonating && openMentions.length > 0 ? (
                    <button
                      type="button"
                      className="mob-signal-chip is-accent"
                      onClick={() => mentionsCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                    >
                      <Icon.At size={12} /> 同事@我 {openMentions.length}
                    </button>
                  ) : null}
                  {collabTasks.length > 0 ? (
                    <button
                      type="button"
                      className="mob-signal-chip is-neutral"
                      onClick={() => collabCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                    >
                      <Icon.Users size={12} /> 协同任务 {collabTasks.length}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* Expandable Past 14 Days Unfinished Carry-Over */}
            {pastUnfinished.length > 0 ? (
              <div className="card carryover-card mob-carryover-card">
                <div className="mob-carryover-head">
                  <button
                    type="button"
                    className="mob-carryover-toggle"
                    onClick={() => setShowCarryOverDetail((v) => !v)}
                  >
                    <Icon.RotateCcw size={14} style={{ color: "var(--warning)", flexShrink: 0 }} />
                    <span>近 14 天有 <strong>{pastUnfinished.length}</strong> 项未完成</span>
                    <Icon.ChevronDown
                      size={14}
                      style={{
                        color: "var(--ink-muted)",
                        transform: showCarryOverDetail ? "rotate(180deg)" : "none",
                        transition: "transform 0.16s ease"
                      }}
                    />
                  </button>
                  {!readOnly ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onCarryOverAll?.(pastUnfinished, safeTodayKey, 14)}
                    >
                      全部顺延
                    </button>
                  ) : null}
                </div>
                {showCarryOverDetail ? (
                  <div className="mob-carryover-list">
                    {visibleCarryOver.map(({ task, day, rawIndex, item }) => (
                      <div key={`${task.id}-${day}-${rawIndex}`} className="mob-carryover-item">
                        <div className="mob-carryover-info">
                          <div className="mob-carryover-title">{item.title || item.content}</div>
                          <div className="mob-carryover-meta">
                            {task.name} · 原定 {formatDateInput(day)}{item.status === "waiting" ? " · 待跟进" : ""}
                          </div>
                        </div>
                        {!readOnly ? (
                          <div className="mob-carryover-btns">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => onUpdateDeferralStatus?.(task.id, day, rawIndex, "done")}
                            >
                              <Icon.Check size={12} /> 完成
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onDeferItemToDay?.(task.id, day, rawIndex, safeTodayKey, "carry_over")}
                            >
                              移到今日
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              aria-label="取消该计划"
                              onClick={() => onUpdateDeferralStatus?.(task.id, day, rawIndex, "canceled")}
                            >
                              <Icon.X size={13} />
                            </button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                    {pastUnfinished.length > 6 ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm btn-block"
                        onClick={() => setShowAllCarryOver((v) => !v)}
                      >
                        {showAllCarryOver ? "收起部分" : `展开全部 ${pastUnfinished.length} 项`}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Enhanced Quick Capture with @Mentions & Voice Input */}
            {!readOnly ? (
              <form className="card mob-quick-card" onSubmit={handleQuickSubmit}>
                <div className="mob-quick-row">
                  <div className="mob-quick-input-shell">
                    <MentionInput
                      className={`field-input mob-quick-input ${supportsSpeech ? "has-mic" : ""}`}
                      users={mentionUsers}
                      currentUser={currentUser}
                      value={quickText}
                      onChange={setQuickText}
                      placeholder={
                        effectiveTaskId === "__inbox__"
                          ? "记一条今日小事（自动进汇报）…"
                          : `记录${isSelectedToday ? "今日" : "当日"}推进，@ 可提及同事…`
                      }
                    />
                    {supportsSpeech ? (
                      <button
                        type="button"
                        className={`mob-mic-btn ${listening ? "mic-recording" : ""}`}
                        aria-label={listening ? "停止语音输入" : "语音输入"}
                        onClick={toggleVoiceCapture}
                      >
                        <Icon.Mic size={15} />
                      </button>
                    ) : null}
                  </div>
                  <button type="submit" className="btn btn-primary mob-quick-submit" disabled={!quickText.trim()}>
                    添加
                  </button>
                </div>
                {activeTasks.length > 0 ? (
                  <CustomSelect
                    variant="sm"
                    value={effectiveTaskId}
                    onChange={setQuickTaskId}
                    options={[
                      { value: "__inbox__", label: "⚡ 今日小事（默认）" },
                      ...activeTasks.map((t) => ({
                        value: t.id,
                        label: `关联到：${t.name}`,
                        color: catColor(t.category, data.categoryColors)
                      }))
                    ]}
                    ariaLabel="选择快速添加归属位置"
                  />
                ) : null}
              </form>
            ) : null}

            {/* Small Things / Inbox Card */}
            {(activeInbox.length > 0 || olderCompletedInbox.length > 0) ? (
              <div className="card mob-section-card">
                <div className="mob-section-head">
                  <div className="mob-section-title">
                    <Icon.Zap size={14} style={{ color: "var(--warning)" }} />
                    <span>今日小事</span>
                    <span className="badge badge-neutral tabular">{activeInbox.filter((i) => !i.done).length} 待办</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    {olderCompletedInbox.length > 0 ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ height: 26, fontSize: 11.5, padding: "0 7px" }}
                        onClick={() => setShowOldCompletedInbox((v) => !v)}
                      >
                        {showOldCompletedInbox ? "收起历史" : `历史(${olderCompletedInbox.length})`}
                      </button>
                    ) : null}
                    {!readOnly && totalCompletedInboxCount > 0 ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ height: 26, fontSize: 11.5, padding: "0 7px" }}
                        onClick={() => onClearCompletedInbox?.()}
                      >
                        清理已完成
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="mob-plan-list">
                  {[...activeInbox, ...(showOldCompletedInbox ? olderCompletedInbox : [])].map((item) => {
                    const isEditing = editingInboxId === item.id;
                    const dayBadge = formatInboxDayBadge(item.day, safeTodayKey);
                    return (
                      <div key={item.id} className="plan-check-row mob-plan-row">
                        <button
                          type="button"
                          disabled={readOnly}
                          className={`check-circle ${item.done ? "done" : ""}`}
                          aria-label={item.done ? "取消完成" : "标记完成"}
                          onClick={() => onToggleInboxItem?.(item.id)}
                        >
                          {item.done ? <Icon.Check size={12} strokeWidth={2.6} /> : null}
                        </button>
                        <div className="plan-row-copy">
                          {isEditing ? (
                            <input
                              className="field-input"
                              style={{ height: 34, padding: "0 10px", fontSize: 16 }}
                              value={editingInboxText}
                              autoFocus
                              onChange={(e) => setEditingInboxText(e.target.value)}
                              onBlur={() => commitMobileInboxEdit(item)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent?.isComposing) return;
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitMobileInboxEdit(item);
                                } else if (e.key === "Escape") {
                                  setEditingInboxId(null);
                                  setEditingInboxText("");
                                }
                              }}
                            />
                          ) : (
                            <div className="inbox-row-title-line">
                              <div
                                className={`plan-row-title ${item.done ? "done" : ""} ${!readOnly ? "clickable-text" : ""}`}
                                role={!readOnly ? "button" : undefined}
                                tabIndex={!readOnly ? 0 : undefined}
                                onClick={() => {
                                  if (readOnly) return;
                                  setEditingInboxId(item.id);
                                  setEditingInboxText(item.text || "");
                                }}
                                onKeyDown={(e) => {
                                  if (readOnly) return;
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    setEditingInboxId(item.id);
                                    setEditingInboxText(item.text || "");
                                  }
                                }}
                              >
                                {item.text}
                              </div>
                              {dayBadge ? (
                                <span className={`inbox-day-tag tabular ${dayBadge.overdue && !item.done ? "overdue" : ""}`}>
                                  {dayBadge.label}
                                </span>
                              ) : null}
                            </div>
                          )}
                        </div>
                        {!readOnly && !isEditing ? (
                          <div className="mob-row-mini-actions">
                            {!item.done ? (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                style={{ padding: "0 7px", height: 28, fontSize: 11.5 }}
                                onClick={() => onConvertInboxToTask?.(item)}
                              >
                                转任务
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              aria-label="删除今日小事"
                              onClick={() => onDeleteInboxItem?.(item.id)}
                            >
                              <Icon.X size={14} />
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* Planned Tasks Stream */}
            {!dayGroups.length && !activeInbox.length ? (
              <div className="card mob-section-card">
                <EmptyState
                  icon={<Icon.Target size={22} />}
                  title={data.tasks.length ? `${isSelectedToday ? "今天" : "当日"}暂无计划` : "欢迎来到你的工作台"}
                  description={
                    readOnly
                      ? "该成员当日暂无排期。"
                      : (data.tasks.length
                          ? "在上方快速记一条小事，或切到「任务」页挑选事项排期。"
                          : "先创建一个任务，或通过 AI 助手帮你梳理今日工作吧。")
                  }
                  actions={!readOnly ? (
                    <>
                      <button type="button" className="btn btn-primary" onClick={onOpenCreateTask}>
                        <Icon.Plus size={14} /> 新建任务
                      </button>
                      <button type="button" className="btn btn-secondary" onClick={onOpenAiAssistant}>
                        <Icon.Sparkles size={14} /> AI 助手
                      </button>
                      {!data.tasks.length ? (
                        <button type="button" className="btn btn-ghost" onClick={onLoadSample}>载入示例</button>
                      ) : null}
                    </>
                  ) : null}
                />
              </div>
            ) : dayGroups.map(({ task, items }) => {
              const accent = catColor(task.category, data.categoryColors);
              const project = task.projectId ? projectById.get(Number(task.projectId)) : null;
              const allDoneToday = items.length > 0 && items.every((i) => i.done);
              const singleSameTitle =
                items.length === 1 &&
                (items[0].title || "").trim() === (task.name || "").trim() &&
                !(items[0].content || "").trim();

              if (singleSameTitle) {
                const only = items[0];
                return (
                  <div key={task.id} className="card mob-task-plan-card" style={{ borderLeftColor: accent }}>
                    <div className="plan-check-row mob-plan-row" style={{ padding: 0 }}>
                      <button
                        type="button"
                        disabled={readOnly}
                        className={`check-circle ${only.done ? "done" : ""}`}
                        aria-label={only.done ? "取消完成" : "标记完成"}
                        aria-pressed={only.done}
                        onClick={() => onToggleItemDone(task.id, safeMobileDay, 0)}
                      >
                        {only.done ? <Icon.Check size={12} strokeWidth={2.6} /> : null}
                      </button>
                      <div className="plan-row-copy">
                        <button
                          type="button"
                          className="today-task-title-btn mob-task-title-btn"
                          onClick={() => onOpenTask(task)}
                        >
                          <span className={`today-task-name ${only.done ? "done" : ""}`}>{task.name}</span>
                        </button>
                        <div className="mob-card-badges">
                          <PriorityBadge priority={task.priority} />
                          {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={10} /> 阻塞</span> : null}
                          {only.status === "waiting" ? <span className="badge badge-hold">待跟进</span> : null}
                          {task.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(task.recurrence)}</span> : null}
                          {project ? (
                            <span className="badge-project">
                              <span className="pill-dot" style={{ background: project.color }} />
                              {project.name}
                            </span>
                          ) : null}
                          <DeadlineChip task={task} todayKey={safeTodayKey} />
                        </div>
                      </div>
                      {!readOnly ? (
                        <div className="mob-row-mini-actions">
                          {allDoneToday && task.status !== "已完成" ? (
                            <button
                              type="button"
                              className="btn btn-success btn-sm"
                              style={{ height: 28, padding: "0 8px", fontSize: 11.5 }}
                              onClick={() => onArchiveTask?.(task.id)}
                            >
                              归档
                            </button>
                          ) : !only.done ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              style={{ height: 28, padding: "0 7px", fontSize: 11.5 }}
                              onClick={() => onDeferItemToDay?.(task.id, safeMobileDay, 0, shiftDayKey(safeMobileDay, 1), "deferred_tomorrow", { visibleIndex: true })}
                            >
                              明天
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon btn-sm"
                            aria-label="编辑当日计划"
                            onClick={() => onOpenPlanDrawer(task.id, safeMobileDay)}
                          >
                            <Icon.Edit size={14} />
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              }

              return (
                <div key={task.id} className="card mob-task-plan-card" style={{ borderLeftColor: accent }}>
                  <div className="mob-task-plan-head">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <button
                        type="button"
                        className="today-task-title-btn mob-task-title-btn"
                        onClick={() => onOpenTask(task)}
                      >
                        <span className="today-task-name">{task.name}</span>
                      </button>
                      <div className="mob-card-badges">
                        <PriorityBadge priority={task.priority} />
                        {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={10} /> 阻塞</span> : null}
                        {task.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(task.recurrence)}</span> : null}
                        {project ? (
                          <span className="badge-project">
                            <span className="pill-dot" style={{ background: project.color }} />
                            {project.name}
                          </span>
                        ) : null}
                        <DeadlineChip task={task} todayKey={safeTodayKey} />
                      </div>
                    </div>
                    {!readOnly ? (
                      <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                        {allDoneToday && task.status !== "已完成" ? (
                          <button
                            type="button"
                            className="btn btn-success btn-sm"
                            style={{ height: 28, padding: "0 8px", fontSize: 11.5 }}
                            onClick={() => onArchiveTask?.(task.id)}
                          >
                            归档
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 28, padding: "0 8px" }}
                          onClick={() => onOpenPlanDrawer(task.id, safeMobileDay)}
                        >
                          编辑
                        </button>
                      </div>
                    ) : null}
                  </div>

                  <div className="mob-plan-list">
                    {items.map((item, idx) => (
                      <div key={`${task.id}-${safeMobileDay}-${idx}`} className="plan-check-row mob-plan-row">
                        <button
                          type="button"
                          disabled={readOnly}
                          className={`check-circle ${item.done ? "done" : ""}`}
                          aria-label={item.done ? "取消完成" : "标记完成"}
                          aria-pressed={item.done}
                          onClick={() => onToggleItemDone(task.id, safeMobileDay, idx)}
                        >
                          {item.done ? <Icon.Check size={12} strokeWidth={2.6} /> : null}
                        </button>
                        <div
                          className={`plan-row-copy ${!readOnly ? "clickable-text" : ""}`}
                          role={!readOnly ? "button" : undefined}
                          tabIndex={!readOnly ? 0 : undefined}
                          onClick={() => { if (!readOnly) onOpenPlanDrawer(task.id, safeMobileDay); }}
                          onKeyDown={(e) => {
                            if (!readOnly && (e.key === "Enter" || e.key === " ")) {
                              e.preventDefault();
                              onOpenPlanDrawer(task.id, safeMobileDay);
                            }
                          }}
                        >
                          <div className={`plan-row-title ${item.done ? "done" : ""}`}>
                            {item.title || item.content}
                            {item.status === "waiting" ? <span className="badge badge-hold" style={{ marginLeft: 6 }}>待跟进</span> : null}
                          </div>
                          {item.title && item.content ? <div className="plan-row-detail">{item.content}</div> : null}
                        </div>
                        {!readOnly && !item.done ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ height: 28, padding: "0 7px", fontSize: 11.5, flexShrink: 0 }}
                            onClick={() => onDeferItemToDay?.(task.id, safeMobileDay, idx, shiftDayKey(safeMobileDay, 1), "deferred_tomorrow", { visibleIndex: true })}
                          >
                            明天
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}

            {/* Colleague Collaboration Tasks Card */}
            {Array.isArray(collabTasks) && collabTasks.length > 0 ? (
              <div className="card mob-section-card" ref={collabCardRef}>
                <div className="mob-section-head">
                  <div className="mob-section-title">
                    <Icon.Users size={14} style={{ color: "var(--accent)" }} />
                    <span>{isImpersonating ? "同事协同（参与中）" : "我参与的同事协同"}</span>
                  </div>
                  <span className="badge badge-active tabular">{collabTasks.length}</span>
                </div>
                <div className="mob-side-list">
                  {collabTasks.map((ct) => {
                    const ownerLabel = ct.workspaceUser?.displayName || ct.workspaceUser?.username || "同事";
                    const todayList = Array.isArray(ct.todayItems) ? ct.todayItems : [];
                    return (
                      <div
                        key={`${ct.workspaceUser?.id}:${ct.id}`}
                        className="mob-side-row"
                        role="button"
                        tabIndex={0}
                        onClick={() => onOpenCollabTask?.({
                          workspaceUserId: ct.workspaceUser?.id,
                          taskId: ct.id,
                          day: todayList.length ? safeTodayKey : null
                        })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onOpenCollabTask?.({ workspaceUserId: ct.workspaceUser?.id, taskId: ct.id, day: todayList.length ? safeTodayKey : null });
                          }
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="mob-side-title">{ct.name}</div>
                          <div className="mob-card-badges" style={{ marginTop: 4 }}>
                            <PriorityBadge priority={ct.priority} />
                            {ct.blocked ? <span className="badge badge-blocked">阻塞</span> : null}
                            <DeadlineChip task={ct} todayKey={safeTodayKey} />
                          </div>
                          <div className="mob-side-sub">
                            发起：{ownerLabel}
                            {ct.status ? ` · ${ct.status}` : ""}
                            {todayList.length > 0 ? ` · 今日 ${todayList.filter((i) => i.done).length}/${todayList.length}` : ""}
                            {ct.checklistTotal > 0 ? ` · 清单 ${ct.checklistDone}/${ct.checklistTotal}` : ""}
                          </div>
                        </div>
                        <span className="mob-side-action-link">共编 ›</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* Open @ Mentions Card (own workspace only) */}
            {!isImpersonating && openMentions.length > 0 ? (
              <div className="card mob-section-card" ref={mentionsCardRef}>
                <div className="mob-section-head">
                  <div className="mob-section-title">
                    <Icon.At size={14} style={{ color: "var(--accent)" }} />
                    <span>协作待办（同事 @ 我）</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ height: 26, fontSize: 12 }}
                    onClick={onOpenNotifications}
                  >
                    全部通知
                  </button>
                </div>
                <div className="mob-side-list">
                  {openMentions.map((item) => (
                    <div
                      key={item.id}
                      className="mob-side-row"
                      role="button"
                      tabIndex={0}
                      onClick={() => onJumpToNotification?.(item)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onJumpToNotification?.(item);
                        }
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="mob-side-title">{item.sourceTitle}</div>
                        <div className="mob-side-sub">
                          {item.actorUser?.displayName || item.actorUser?.username}
                          {item.sourceType === "comment" ? " · 评论" : ""}
                          {item.sourceMeta ? ` · ${item.sourceMeta}` : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCompleteNotification?.(item);
                        }}
                      >
                        完成
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Deadline & Overdue Alerts Card */}
            {deadlineAlerts.length > 0 ? (
              <div className="card mob-section-card" ref={alertsCardRef}>
                <div className="mob-section-head">
                  <div className="mob-section-title">
                    <Icon.Clock size={14} style={{ color: "var(--warning)" }} />
                    <span>临期与逾期提醒</span>
                  </div>
                  <span className="badge badge-neutral tabular">{deadlineAlerts.length}</span>
                </div>
                <div className="mob-side-list">
                  {deadlineAlerts.map(({ task, delta }) => (
                    <div
                      key={task.id}
                      className="mob-side-row"
                      role="button"
                      tabIndex={0}
                      onClick={() => onOpenTask(task)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onOpenTask(task);
                        }
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="mob-side-title">{task.name}</div>
                        <div className="mob-side-sub">{task.category}{task.responsible ? ` · ${task.responsible}` : ""}</div>
                      </div>
                      <span className={`badge tabular ${delta < 0 ? "badge-high" : "badge-mid"}`}>
                        {delta < 0 ? `逾期 ${Math.abs(delta)} 天` : delta === 0 ? "今日截止" : `剩 ${delta} 天`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {/* ===================== TAB 2: ALL TASKS ===================== */}
      {isTasksView ? (
        <>
          <div className="mob-tasks-filters">
            <div className="pill-strip">
              {["全部", ...data.categories].map((cat) => {
                const active = filterCat === cat;
                const color = cat === "全部" ? null : catColor(cat, data.categoryColors);
                return (
                  <button
                    key={cat}
                    type="button"
                    className={`filter-pill ${active ? "active" : ""}`}
                    style={active && color ? { background: color, color: "#fff" } : undefined}
                    onClick={() => setFilterCat(cat)}
                  >
                    {!active && color ? <span className="pill-dot" style={{ background: color }} /> : null}
                    {cat}
                  </button>
                );
              })}
            </div>

            <div className="mob-tasks-filter-row2">
              <button
                type="button"
                className={`filter-pill ${onlyBlocked ? "active" : ""}`}
                style={onlyBlocked ? { background: "var(--danger-solid)", color: "#fff" } : undefined}
                onClick={() => setOnlyBlocked((v) => !v)}
              >
                <Icon.AlertOctagon size={12} /> 阻塞
              </button>
              <button
                type="button"
                className={`filter-pill ${onlyOverdue ? "active" : ""}`}
                style={onlyOverdue ? { background: "var(--warning)", color: "#fff" } : undefined}
                onClick={() => setOnlyOverdue((v) => !v)}
              >
                <Icon.Clock size={12} /> 逾期
              </button>
              <button
                type="button"
                className={`filter-pill ${showMoreFilters || advancedFilterCount > 0 ? "active" : ""}`}
                aria-expanded={showMoreFilters}
                onClick={() => setShowMoreFilters((v) => !v)}
              >
                <Icon.Sliders size={12} /> 筛选{advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ""}
              </button>
              <CustomSelect
                variant="sm"
                value={sortBy}
                onChange={setSortBy}
                options={[
                  { value: "default", label: "默认排序" },
                  { value: "deadline", label: "按截止日期" },
                  { value: "priority", label: "按优先级" },
                  { value: "progress", label: "按本周进度" },
                  { value: "name", label: "按任务名称" }
                ]}
                ariaLabel="排序方式"
              />
              {hasActiveTaskFilter ? (
                <button type="button" className="btn btn-ghost btn-sm" style={{ padding: "0 8px" }} onClick={resetTaskFilters}>
                  重置
                </button>
              ) : null}
            </div>

            {showMoreFilters ? (
              <div className="mob-tasks-extra-filters">
                <CustomSelect
                  variant="compact"
                  value={statusFilter}
                  onChange={setStatusFilter}
                  options={[{ value: "全部", label: "全部状态" }, ...STATUS_OPTIONS.map((s) => ({ value: s, label: s }))]}
                  ariaLabel="按状态筛选"
                />
                <CustomSelect
                  variant="compact"
                  value={priorityFilter}
                  onChange={setPriorityFilter}
                  options={[{ value: "全部", label: "全部优先级" }, ...PRIORITY_OPTIONS.map((p) => ({ value: p, label: `优先级：${p}` }))]}
                  ariaLabel="按优先级筛选"
                />
                {projects.length > 0 ? (
                  <CustomSelect
                    variant="compact"
                    value={projectFilter}
                    onChange={setProjectFilter}
                    options={[
                      { value: "全部", label: "全部项目组" },
                      ...projects.map((p) => ({ value: String(p.id), label: p.name, color: p.color }))
                    ]}
                    ariaLabel="按项目筛选"
                  />
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="mobile-content" ref={contentScrollRef}>
            {!visibleTasks.length ? (
              <div className="card mob-section-card">
                <EmptyState
                  icon={<Icon.ListTodo size={22} />}
                  title="没有符合条件的任务"
                  description={hasActiveTaskFilter ? "试试调整或重置上方筛选条件。" : "点击底部「+」按钮快速创建一个新任务。"}
                  actions={(
                    <div style={{ display: "flex", gap: 8 }}>
                      {hasActiveTaskFilter ? (
                        <button type="button" className="btn btn-secondary" onClick={resetTaskFilters}>重置筛选</button>
                      ) : null}
                      {!readOnly ? (
                        <button type="button" className="btn btn-primary" onClick={onOpenCreateTask}>
                          <Icon.Plus size={14} /> 新建任务
                        </button>
                      ) : null}
                    </div>
                  )}
                />
              </div>
            ) : visibleTasks.map((task) => {
              const accent = catColor(task.category, data.categoryColors);
              const project = task.projectId ? projectById.get(Number(task.projectId)) : null;
              const progress = getWeekProgress(task);
              const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
              return (
                <div key={task.id} className="card mob-task-card" style={{ borderLeftColor: accent }}>
                  <div
                    className="mob-task-card-main"
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenTask(task)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onOpenTask(task);
                      }
                    }}
                  >
                    <div className="mob-task-card-title-row">
                      <span className="mob-task-card-title">{task.name}</span>
                      <Icon.ChevronRight size={15} style={{ color: "var(--ink-faint)", flexShrink: 0, marginTop: 2 }} />
                    </div>

                    <div className="mob-card-badges">
                      <span className="badge badge-neutral">
                        <span className="badge-dot" style={{ background: accent }} />
                        {task.category}
                      </span>
                      {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={10} /> 阻塞</span> : null}
                      {task.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(task.recurrence)}</span> : null}
                      {project ? (
                        <span className="badge-project">
                          <span className="pill-dot" style={{ background: project.color }} />
                          {project.name}
                        </span>
                      ) : null}
                      <DeadlineChip task={task} todayKey={safeTodayKey} />
                    </div>

                    {task.blocked && task.blockerReason ? (
                      <div className="mob-task-blocker">阻塞：{task.blockerReason}</div>
                    ) : null}

                    {(task.responsible || task.participants || progress.total > 0) ? (
                      <div className="mob-task-meta-strip">
                        {task.responsible || task.participants ? (
                          <span className="mob-task-people">
                            {task.responsible}{task.participants ? ` · ${task.participants}` : ""}
                          </span>
                        ) : <span />}
                        {progress.total > 0 ? (
                          <div className="mob-task-week-prog tabular">
                            <span>本周 {progress.done}/{progress.total}</span>
                            <div className="progress-bar" style={{ width: 56, height: 5 }}>
                              <div className={`progress-bar-fill ${pct === 100 ? "done" : ""}`} style={{ width: `${pct}%` }} />
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  <div className="mob-task-card-foot" onClick={(e) => e.stopPropagation()}>
                    <div className="mob-task-inline-selects">
                      {readOnly ? (
                        <>
                          <PriorityBadge priority={task.priority} />
                          <StatusBadge status={task.status} />
                        </>
                      ) : (
                        <>
                          <CustomSelect
                            variant="sm"
                            className={`cselect-pill ${PRIO_PILL_CLASS[task.priority] || "tone-mid"}`}
                            value={task.priority}
                            options={PRIORITY_OPTIONS.map((p) => ({ value: p, label: `${p}优先级` }))}
                            onChange={(val) => onQuickUpdateTask?.({ ...task, priority: val }, `优先级已设为「${val}」`)}
                            ariaLabel="修改优先级"
                          />
                          <CustomSelect
                            variant="sm"
                            className={`cselect-pill ${STATUS_PILL_CLASS[task.status] || "tone-pending"}`}
                            value={task.status}
                            options={STATUS_OPTIONS.map((s) => ({ value: s, label: s }))}
                            onChange={(val) => onQuickUpdateTask?.({ ...task, status: val }, `状态已更新为「${val}」`)}
                            ariaLabel="修改状态"
                          />
                        </>
                      )}
                    </div>

                    {!readOnly ? (
                      <div className="mob-task-foot-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onOpenPlanDrawer(task.id, safeMobileDay)}
                        >
                          <Icon.Calendar size={12} /> 记计划
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon btn-sm"
                          aria-label="完结归档"
                          onClick={() => onArchiveTask?.(task.id)}
                        >
                          <Icon.Archive size={14} />
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}

            {/* Colleague Collaboration Tasks in Tasks Tab */}
            {Array.isArray(collabTasks) && collabTasks.length > 0 ? (
              <div className="card mob-section-card" style={{ marginTop: 14 }}>
                <div className="mob-section-head">
                  <div className="mob-section-title">
                    <Icon.Users size={14} style={{ color: "var(--accent)" }} />
                    <span>我参与的同事协同</span>
                  </div>
                  <span className="badge badge-active tabular">{collabTasks.length}</span>
                </div>
                <div className="mob-side-list">
                  {collabTasks.map((ct) => {
                    const ownerLabel = ct.workspaceUser?.displayName || ct.workspaceUser?.username || "同事";
                    return (
                      <div
                        key={`tasks-collab-${ct.workspaceUser?.id}:${ct.id}`}
                        className="mob-side-row"
                        role="button"
                        tabIndex={0}
                        onClick={() => onOpenCollabTask?.({ workspaceUserId: ct.workspaceUser?.id, taskId: ct.id, day: null })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onOpenCollabTask?.({ workspaceUserId: ct.workspaceUser?.id, taskId: ct.id, day: null });
                          }
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="mob-side-title">{ct.name}</div>
                          <div className="mob-side-sub">
                            发起：{ownerLabel} · {ct.status || "进行中"}
                          </div>
                        </div>
                        <span className="mob-side-action-link">共编 ›</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {/* ===================== TAB 4: REPORT ===================== */}
      {isReportView ? (
        <div className="mobile-content" style={{ padding: 0 }} ref={contentScrollRef}>
          {renderReport()}
        </div>
      ) : null}

      {/* ===================== TAB 5: WORKSPACE HUB ("工作台") ===================== */}
      {hubOpen ? (
        <div className="mobile-content" ref={contentScrollRef}>
          {/* User Identity & Quick Theme Card */}
          <div className="card mob-profile-card">
            <div className="mob-profile-top">
              <Avatar name={userDisplayName} seed={currentUser?.username} size={46} />
              <div className="mob-profile-info">
                <div className="mob-profile-name">{userDisplayName}</div>
                <div className="mob-profile-role">{userRoleLabel}</div>
                <div className="mob-profile-sync">
                  <span className={`sync-dot ${syncDotCls}`} />
                  <span>{syncLabel}</span>
                </div>
              </div>
            </div>

            {preferences ? (
              <div className="mob-profile-theme-row">
                <span className="mob-profile-theme-label">外观主题</span>
                <div className="segmented">
                  {[
                    { key: "light", label: "浅色", icon: <Icon.Sun size={13} /> },
                    { key: "dark", label: "深色", icon: <Icon.Moon size={13} /> },
                    { key: "system", label: "自动", icon: <Icon.Monitor size={13} /> }
                  ].map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      className={`segmented-item ${preferences.themeMode === t.key ? "active" : ""}`}
                      onClick={() => preferences.setThemeMode(t.key)}
                    >
                      {t.icon} {t.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>

          {/* Workspace Switcher for Admins & Managers */}
          {hasTeamAccess && adminUsers.length > 0 ? (
            <div className="card mob-hub-switcher">
              <div className="mob-hub-switcher-head">
                <span className="mob-hub-switcher-title">
                  <Icon.Users size={14} style={{ color: "var(--accent)" }} />
                  切换成员工作台
                </span>
                {isImpersonating ? (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={onReturnOwnWorkspace}>
                    返回本人
                  </button>
                ) : null}
              </div>
              <CustomSelect
                variant="field"
                value={workspaceUser?.id ? String(workspaceUser.id) : ""}
                onChange={(val) => {
                  const target = adminUsers.find((u) => u.id === Number(val));
                  if (target) {
                    setHubOpen(false);
                    onSwitchWorkspace?.(target);
                  }
                }}
                options={adminUsers.map((u) => ({
                  value: String(u.id),
                  label: u.displayName || u.username,
                  sub: u.departmentName || u.jobTitle || undefined
                }))}
                ariaLabel="切换成员工作台"
              />
            </div>
          ) : null}

          {/* Core Modules 2-Column App Grid */}
          <div className="mob-hub-section-label">工作模块</div>
          <div className="mob-hub-grid">
            <button type="button" className="card mob-hub-tile" onClick={() => openFromHub("projects")}>
              <span className="mob-hub-tile-icon tone-blue">
                <Icon.Briefcase size={20} />
              </span>
              <div className="mob-hub-tile-copy">
                <div className="mob-hub-tile-title">项目空间</div>
                <div className="mob-hub-tile-sub tabular">{projects.length} 个跨部门项目</div>
              </div>
            </button>

            <button type="button" className="card mob-hub-tile" onClick={() => openFromHub("kb")}>
              <span className="mob-hub-tile-icon tone-teal">
                <Icon.BookOpen size={20} />
              </span>
              <div className="mob-hub-tile-copy">
                <div className="mob-hub-tile-title">知识库</div>
                <div className="mob-hub-tile-sub">沉淀资料 · AI 检索</div>
              </div>
            </button>

            {hasTeamAccess ? (
              <button type="button" className="card mob-hub-tile" onClick={() => openFromHub("team")}>
                <span className="mob-hub-tile-icon tone-indigo">
                  <Icon.BarChart size={20} />
                </span>
                <div className="mob-hub-tile-copy">
                  <div className="mob-hub-tile-title">团队总览</div>
                  <div className="mob-hub-tile-sub">成员负荷 · 驾驶舱</div>
                </div>
              </button>
            ) : null}

            <button type="button" className="card mob-hub-tile" onClick={() => openFromHub("archive")}>
              <span className="mob-hub-tile-icon tone-amber">
                <Icon.Archive size={20} />
              </span>
              <div className="mob-hub-tile-copy">
                <div className="mob-hub-tile-title">已完结归档</div>
                <div className="mob-hub-tile-sub tabular">{data.archivedTasks.length} 项历史记录</div>
              </div>
            </button>
          </div>

          {/* Tools & System List */}
          <div className="mob-hub-section-label">常用工具与系统</div>
          <div className="card mob-hub-list">
            <button type="button" className="mob-hub-list-row" onClick={onOpenAiAssistant}>
              <span className="mob-hub-row-icon tone-purple"><Icon.Sparkles size={16} /></span>
              <div className="mob-hub-row-copy">
                <div className="mob-hub-row-title">AI 工作助手</div>
                <div className="mob-hub-row-sub">查任务、拆排期、问知识库</div>
              </div>
              <Icon.ChevronRight size={16} className="mob-hub-row-arrow" />
            </button>

            <button type="button" className="mob-hub-list-row" onClick={onOpenNotifications}>
              <span className="mob-hub-row-icon tone-blue"><Icon.Bell size={16} /></span>
              <div className="mob-hub-row-copy">
                <div className="mob-hub-row-title">通知与协作提醒</div>
                <div className="mob-hub-row-sub">查看 @我 提及与评论动态</div>
              </div>
              {unreadNotifications > 0 ? (
                <span className="badge badge-high tabular">{unreadNotifications}</span>
              ) : null}
              <Icon.ChevronRight size={16} className="mob-hub-row-arrow" />
            </button>

            <button type="button" className="mob-hub-list-row" onClick={() => openFromHub("settings")}>
              <span className="mob-hub-row-icon tone-neutral"><Icon.Settings size={16} /></span>
              <div className="mob-hub-row-copy">
                <div className="mob-hub-row-title">设置中心</div>
                <div className="mob-hub-row-sub">
                  {isSuperAdmin ? "账号安全、钉钉推送、AI 与数据恢复" : "账号安全、分类配色与钉钉推送"}
                </div>
              </div>
              <Icon.ChevronRight size={16} className="mob-hub-row-arrow" />
            </button>
          </div>

          {onLogout ? (
            <button type="button" className="card mob-logout-btn" onClick={onLogout}>
              <Icon.LogOut size={16} />
              <span>退出登录</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* ===================== SECONDARY SUBPAGES ===================== */}
      {!hubOpen && view === "projects" ? <div className="mobile-content" style={{ padding: 0 }} ref={contentScrollRef}>{renderProjects?.()}</div> : null}
      {!hubOpen && view === "kb" ? <div className="mobile-content" style={{ padding: 0 }} ref={contentScrollRef}>{renderKnowledge?.()}</div> : null}
      {!hubOpen && view === "team" && hasTeamAccess ? <div className="mobile-content" style={{ padding: 0 }} ref={contentScrollRef}>{renderTeam()}</div> : null}
      {!hubOpen && view === "archive" ? <div className="mobile-content" style={{ padding: 0 }} ref={contentScrollRef}>{renderArchive()}</div> : null}
      {!hubOpen && view === "settings" ? <div className="mobile-content" style={{ padding: 0 }} ref={contentScrollRef}>{renderSettings()}</div> : null}

      {/* ===================== 5-SLOT BOTTOM TABBAR ===================== */}
      <nav className="mobile-tabbar" aria-label="主导航">
        <button
          type="button"
          className={`mobile-tab ${isDayView ? "active" : ""}`}
          onClick={() => openPrimaryTab("today")}
        >
          <span className="mob-tab-icon-wrap">
            <Icon.Target size={20} />
            {todayPendingBadge > 0 ? (
              <span className="mob-tab-badge tabular">{todayPendingBadge > 99 ? "99" : todayPendingBadge}</span>
            ) : null}
          </span>
          <span>今日</span>
        </button>

        <button
          type="button"
          className={`mobile-tab ${isTasksView ? "active" : ""}`}
          onClick={() => openPrimaryTab("tasks")}
        >
          <span className="mob-tab-icon-wrap">
            <Icon.ListTodo size={20} />
          </span>
          <span>任务</span>
        </button>

        {!readOnly ? (
          <button
            type="button"
            className="mobile-tab fab"
            aria-label="新建任务"
            onClick={onOpenCreateTask}
          >
            <Icon.Plus size={22} strokeWidth={2.3} />
          </button>
        ) : (
          <button
            type="button"
            className={`mobile-tab ${!hubOpen && view === "projects" ? "active" : ""}`}
            onClick={() => openPrimaryTab("projects")}
          >
            <span className="mob-tab-icon-wrap">
              <Icon.Briefcase size={20} />
            </span>
            <span>项目</span>
          </button>
        )}

        <button
          type="button"
          className={`mobile-tab ${isReportView ? "active" : ""}`}
          onClick={() => openPrimaryTab("report")}
        >
          <span className="mob-tab-icon-wrap">
            <Icon.FileText size={20} />
          </span>
          <span>汇报</span>
        </button>

        <button
          type="button"
          className={`mobile-tab ${hubOpen || isSecondaryView ? "active" : ""}`}
          onClick={() => setHubOpen(true)}
        >
          <span className="mob-tab-icon-wrap">
            <Icon.LayoutGrid size={20} />
          </span>
          <span>工作台</span>
        </button>
      </nav>
    </div>
  );
}
