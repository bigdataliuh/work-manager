import React, { Component, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  clearUserCaches,
  createSampleWorkspaceTasks,
  dateKey,
  defaultData,
  diffDays,
  doesRecurrenceMatchDay,
  fmtDate,
  formatDeadline,
  genId,
  getCellItems,
  getMonday,
  isValidDayKey,
  materializeRecurringTaskForWindow,
  materializeRecurringTasksForWindow,
  normalizeData,
  normalizePlanItems,
  normalizeTask,
  purgeLegacyStorage,
  saveBackup,
  shiftDayKey,
  sortTasks,
  updateTimestamp
} from "./data.js";
import { clearRecentMentions, setRecentMentionsScope } from "./mentions.js";
import {
  assignTaskToUser,
  changePassword,
  completeMentionPlan,
  completeMentionTask,
  completeNotification,
  createAdminUser,
  deleteAdminUser,
  getAiStatus,
  getCurrentUser,
  getMyCollabTasks,
  listAdminUsers,
  listDepartments,
  listMentionUsers,
  listNotifications,
  listProjects,
  login,
  logout,
  markNotificationsRead,
  resetAdminUserPassword,
  restoreStateHistory,
  setUnauthorizedHandler,
  updateAdminUser
} from "./sync.js";
import { usePreferences } from "./useTheme.js";
import { useWorkspaceSync } from "./useWorkspaceSync.js";
import { AiAgentPanel } from "./components/AiAgentPanel.jsx";
import { CollabDetailDrawer } from "./components/CollabDetailDrawer.jsx";
import { CustomSelect } from "./components/FormControls.jsx";
import { Icon } from "./components/Icons.jsx";
import { KbPreviewModal } from "./components/KbPreviewModal.jsx";
import { NotificationsDrawer } from "./components/NotificationsDrawer.jsx";
import { PlanDrawer } from "./components/PlanDrawer.jsx";
import { TaskDrawer } from "./components/TaskDrawer.jsx";
import { Avatar, CommandPalette, ConfirmDialog, PlatformTooltip, ToastStack, hasOpenOverlay } from "./components/UI.jsx";
import { ArchiveView } from "./views/ArchiveView.jsx";
import { KnowledgeView } from "./views/KnowledgeView.jsx";
import { ForcePasswordChangeView, LoadingScreen, LoginView, ServiceUnavailableScreen, checkStrongPassword } from "./views/LoginView.jsx";
import { MobileShell } from "./views/MobileShell.jsx";
import { ProjectsView } from "./views/ProjectsView.jsx";
import { ReportView } from "./views/ReportView.jsx";
import { SettingsView } from "./views/SettingsView.jsx";
import { TasksView } from "./views/TasksView.jsx";
import { TeamView } from "./views/TeamView.jsx";
import { TodayView } from "./views/TodayView.jsx";
import { WeekView } from "./views/WeekView.jsx";

const VALID_VIEWS = new Set(["today", "week", "tasks", "projects", "report", "kb", "team", "archive", "settings"]);
// Self-perspective pages: navigating here while previewing/impersonating another colleague automatically exits preview.
const SELF_ONLY_VIEWS = new Set(["kb", "team", "settings"]);

function parseRouteHash(fallbackView = "today") {
  try {
    const raw = String(window.location.hash || "").replace(/^#\/?/, "").trim();
    if (!raw) return { view: fallbackView, param: null };
    const [head, param] = raw.split("/");
    if (VALID_VIEWS.has(head)) {
      return { view: head, param: param ? decodeURIComponent(param) : null };
    }
  } catch {
    // ignore malformed hash
  }
  return { view: fallbackView, param: null };
}

class AppErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, message: error?.message || "页面渲染发生意外异常" };
  }

  componentDidCatch(error, info) {
    console.error("AppErrorBoundary caught:", error, info);
  }

  handleExportLocalEmergencyBackup() {
    try {
      const dump = {};
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && (key.startsWith("work-mgr-cache:") || key.startsWith("work-mgr-backup:"))) {
          dump[key] = window.localStorage.getItem(key);
        }
      }
      const blob = new Blob([JSON.stringify(dump, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `work-manager-emergency-backup-${dateKey(new Date())}.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      // ignore
    }
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="login-shell">
        <div className="login-card" role="alert" style={{ maxWidth: 460 }}>
          <div className="login-brand">
            <div className="login-logo-wrap">
              <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" className="login-logo" />
            </div>
            <div>
              <div className="login-title">工作台遇到意外错误</div>
              <div className="login-subtitle">本机未同步的数据已自动保护</div>
            </div>
          </div>
          <div className="alert-box danger">
            <Icon.Alert size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{this.state.message}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <button type="button" className="btn btn-primary btn-block" onClick={() => this.setState({ hasError: false, message: "" })}>
              <Icon.Refresh size={14} /> 尝试恢复页面
            </button>
            <button type="button" className="btn btn-secondary btn-block" onClick={() => window.location.reload()}>
              重新加载工作台
            </button>
            <button type="button" className="btn btn-ghost btn-block" onClick={() => this.handleExportLocalEmergencyBackup()}>
              <Icon.Download size={14} /> 导出本机缓存备份
            </button>
          </div>
        </div>
      </div>
    );
  }
}

function resolveRawIndex(task, day, index, isVisibleIndex) {
  const allItems = getCellItems(task, day, { includeCanceled: true });
  if (!allItems) return -1;
  if (!isVisibleIndex) return index >= 0 && index < allItems.length ? index : -1;
  const visibleIndexes = allItems
    .map((item, idx) => (item.status === "canceled" ? -1 : idx))
    .filter((idx) => idx >= 0);
  return visibleIndexes[index] ?? -1;
}

function dataReducer(state, action) {
  switch (action.type) {
    case "loadRemote":
      return normalizeData(action.data);

    case "replace":
      return updateTimestamp(normalizeData(action.data));

    case "addTask": {
      const todayRef = action.todayKey || dateKey(new Date());
      let created = normalizeTask({ dailyActions: {}, ...action.task, id: genId() }, state.categories);
      if (created.recurrence) {
        created = materializeRecurringTaskForWindow(created, {
          todayKey: todayRef,
          windowStart: todayRef,
          windowEnd: shiftDayKey(todayRef, 13)
        }).task;
      }
      return updateTimestamp({
        ...state,
        tasks: [...state.tasks, created]
      });
    }

    case "applyDailyPlansBatch": {
      // entries: [{ taskId, day, title, content }]
      const byTask = new Map();
      for (const entry of action.entries || []) {
        if (!entry?.taskId || !entry?.day || !entry?.title) continue;
        if (!byTask.has(entry.taskId)) byTask.set(entry.taskId, []);
        byTask.get(entry.taskId).push(entry);
      }
      if (!byTask.size) return state;
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          const list = byTask.get(task.id);
          if (!list) return task;
          const nextDaily = { ...(task.dailyActions || {}) };
          for (const entry of list) {
            const existing = getCellItems({ dailyActions: nextDaily }, entry.day, { includeCanceled: true }) || [];
            const added = normalizePlanItems([{ title: entry.title, content: entry.content || "", done: false, status: "pending" }]);
            nextDaily[entry.day] = [...existing, ...added];
          }
          return { ...task, dailyActions: nextDaily };
        })
      });
    }

    case "addInboxItem": {
      const text = String(action.text || "").trim();
      if (!text) return state;
      const item = { id: genId(), text, done: false, doneDay: "", day: action.day || "", createdAt: new Date().toISOString() };
      return updateTimestamp({ ...state, inbox: [item, ...(state.inbox || [])] });
    }

    case "editInboxItem": {
      const text = String(action.text || "").trim();
      if (!text) return state;
      return updateTimestamp({
        ...state,
        inbox: (state.inbox || []).map((item) => (item.id === action.id ? { ...item, text } : item))
      });
    }

    case "toggleInboxItem":
      return updateTimestamp({
        ...state,
        inbox: (state.inbox || []).map((item) => {
          if (item.id !== action.id) return item;
          const nextDone = !item.done;
          return {
            ...item,
            done: nextDone,
            doneDay: nextDone ? (action.todayKey || dateKey(new Date())) : ""
          };
        })
      });

    case "clearCompletedInbox":
      return updateTimestamp({
        ...state,
        inbox: (state.inbox || []).filter((item) => !item.done)
      });

    case "deleteInboxItem":
      return updateTimestamp({
        ...state,
        inbox: (state.inbox || []).filter((item) => item.id !== action.id)
      });

    case "moveInboxItemDay": {
      const targetDay = String(action.day || "").trim();
      if (!targetDay || !action.id) return state;
      return updateTimestamp({
        ...state,
        inbox: (state.inbox || []).map((item) => {
          if (item.id !== action.id) return item;
          return {
            ...item,
            day: targetDay,
            ...(item.done && item.doneDay ? { doneDay: targetDay } : {})
          };
        })
      });
    }

    case "convertInboxToTask": {
      const target = (state.inbox || []).find((i) => i.id === action.id);
      if (!target) return state;
      const planDay = target.day || action.day;
      const defaultCategory = state.categories.find((c) => /日常|常规|普通|一般/.test(c))
        || state.categories.find((c) => !/紧急|加急/.test(c))
        || state.categories[0]
        || "日常任务";
      const newTask = normalizeTask({
        id: genId(),
        name: target.text,
        category: defaultCategory,
        priority: "中",
        status: "进行中",
        responsible: "我",
        dailyActions: planDay ? { [planDay]: [{ title: target.text, content: "", done: false, status: "pending" }] } : {}
      }, state.categories);
      return updateTimestamp({
        ...state,
        inbox: (state.inbox || []).filter((i) => i.id !== action.id),
        tasks: [...state.tasks, newTask]
      });
    }

    case "setCategoryColor":
      return updateTimestamp({
        ...state,
        categoryColors: { ...(state.categoryColors || {}), [action.category]: action.color }
      });

    case "updateTask": {
      const todayRef = action.todayKey || dateKey(new Date());
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.task.id) return task;
          const merged = {
            ...task,
            ...action.task,
            dailyActions: action.task.dailyActions !== undefined ? action.task.dailyActions : task.dailyActions
          };
          if (merged.status === "已完成") {
            merged.blocked = false;
            merged.blockerReason = "";
          }
          let normalized = normalizeTask(merged, state.categories);
          if (normalized.recurrence) {
            normalized = materializeRecurringTaskForWindow(normalized, {
              todayKey: todayRef,
              windowStart: todayRef,
              windowEnd: shiftDayKey(todayRef, 13)
            }).task;
          }
          return normalized;
        })
      });
    }

    case "materializeRecurring": {
      const { tasks: nextTasks, changed } = materializeRecurringTasksForWindow(state.tasks, {
        todayKey: action.todayKey,
        windowStart: action.windowStart,
        windowEnd: action.windowEnd
      });
      if (!changed) return state;
      return updateTimestamp({ ...state, tasks: nextTasks });
    }

    case "batchUpdateTasks": {
      const idSet = new Set(action.ids || []);
      if (!idSet.size) return state;
      if (action.op === "delete") {
        return updateTimestamp({
          ...state,
          tasks: state.tasks.filter((t) => !idSet.has(t.id))
        });
      }
      if (action.op === "archive") {
        const nowIso = new Date().toISOString();
        const toArchive = state.tasks
          .filter((t) => idSet.has(t.id))
          .map((t) => ({ ...t, status: "已完成", blocked: false, blockerReason: "", archivedAt: nowIso }));
        return updateTimestamp({
          ...state,
          tasks: state.tasks.filter((t) => !idSet.has(t.id)),
          archivedTasks: [...toArchive, ...state.archivedTasks]
        });
      }
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((t) => {
          if (!idSet.has(t.id)) return t;
          if (action.op === "status") {
            return normalizeTask({
              ...t,
              status: action.value,
              ...(action.value === "已完成" ? { blocked: false, blockerReason: "" } : {})
            }, state.categories);
          }
          if (action.op === "priority") return normalizeTask({ ...t, priority: action.value }, state.categories);
          if (action.op === "category") return normalizeTask({ ...t, category: action.value }, state.categories);
          if (action.op === "projectId") return normalizeTask({ ...t, projectId: action.value ? Number(action.value) : null }, state.categories);
          return t;
        })
      });
    }

    case "archiveTask": {
      const target = state.tasks.find((task) => task.id === action.id);
      if (!target) return state;
      return updateTimestamp({
        ...state,
        tasks: state.tasks.filter((task) => task.id !== action.id),
        archivedTasks: [{ ...target, status: "已完成", blocked: false, blockerReason: "", archivedAt: new Date().toISOString() }, ...state.archivedTasks]
      });
    }

    case "restoreTask": {
      const target = state.archivedTasks.find((task) => task.id === action.id);
      if (!target) return state;
      const restored = { ...target, status: "进行中" };
      delete restored.archivedAt;
      return updateTimestamp({
        ...state,
        tasks: [...state.tasks, restored],
        archivedTasks: state.archivedTasks.filter((task) => task.id !== action.id)
      });
    }

    case "deleteTask":
      return updateTimestamp({
        ...state,
        tasks: state.tasks.filter((task) => task.id !== action.id)
      });

    case "deleteArchivedTask":
      return updateTimestamp({
        ...state,
        archivedTasks: state.archivedTasks.filter((task) => task.id !== action.id)
      });

    case "saveCellItems": {
      const normalized = normalizePlanItems(action.items);
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.taskId) return task;
          const nextDaily = { ...task.dailyActions };
          let nextRecurrence = task.recurrence;
          if (normalized.length) {
            nextDaily[action.day] = normalized;
          } else {
            delete nextDaily[action.day];
            if (task.recurrence && action.day && doesRecurrenceMatchDay(task.recurrence, action.day)) {
              const prevSkipped = Array.isArray(task.recurrence.skippedDays) ? task.recurrence.skippedDays : [];
              if (!prevSkipped.includes(action.day)) {
                nextRecurrence = { ...task.recurrence, skippedDays: [...prevSkipped, action.day].sort().slice(-30) };
              }
            }
          }
          return { ...task, dailyActions: nextDaily, ...(nextRecurrence ? { recurrence: nextRecurrence } : {}) };
        })
      });
    }

    case "quickAddPlan": {
      const added = normalizePlanItems([{ title: action.title, content: "", done: false, status: "pending" }]);
      if (!added.length) return state;
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.taskId) return task;
          const existing = getCellItems(task, action.day, { includeCanceled: true }) || [];
          return { ...task, dailyActions: { ...task.dailyActions, [action.day]: [...existing, ...added] } };
        })
      });
    }

    case "toggleItemDone":
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.taskId) return task;
          const allItems = getCellItems(task, action.day, { includeCanceled: true });
          const targetIndex = resolveRawIndex(task, action.day, action.index, true);
          if (!allItems || targetIndex < 0) return task;
          const nextItems = allItems.map((item, idx) => {
            if (idx !== targetIndex) return item;
            const nextDone = item.status !== "done";
            return {
              ...item,
              done: nextDone,
              status: nextDone ? "done" : "pending",
              handledAt: nextDone ? new Date().toISOString() : item.handledAt,
              handledReason: nextDone ? "marked_done" : ""
            };
          });
          return { ...task, dailyActions: { ...task.dailyActions, [action.day]: nextItems } };
        })
      });

    case "updatePlanItemStatus":
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.taskId) return task;
          const allItems = getCellItems(task, action.day, { includeCanceled: true });
          const targetIndex = resolveRawIndex(task, action.day, action.index, Boolean(action.visibleIndex));
          if (!allItems || targetIndex < 0) return task;
          const nextItems = allItems.map((item, idx) => {
            if (idx !== targetIndex) return item;
            const status = action.status || "done";
            return {
              ...item,
              status,
              done: status === "done",
              handledAt: new Date().toISOString(),
              handledReason: action.reason || status
            };
          });
          return { ...task, dailyActions: { ...task.dailyActions, [action.day]: nextItems } };
        })
      });

    case "moveCellItem": {
      const targetDay = action.targetDay || shiftDayKey(action.day, 1);
      if (!targetDay) return state;
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.taskId) return task;
          const items = action.items || getCellItems(task, action.day, { includeCanceled: true });
          const rawIdx = action.items ? action.index : resolveRawIndex(task, action.day, action.index, Boolean(action.visibleIndex));
          if (!items || rawIdx < 0 || !items[rawIdx]) return task;
          const moved = {
            ...items[rawIdx],
            done: false,
            status: items[rawIdx].status === "waiting" ? "waiting" : "pending",
            handledAt: new Date().toISOString(),
            handledReason: action.reason || "deferred",
            deferredFrom: action.day
          };
          const remaining = items.filter((_, idx) => idx !== rawIdx);
          const targetExisting = getCellItems(task, targetDay, { includeCanceled: true }) || [];
          const nextDaily = { ...task.dailyActions, [targetDay]: [...targetExisting, moved] };
          if (remaining.length) nextDaily[action.day] = remaining;
          else delete nextDaily[action.day];
          return { ...task, dailyActions: nextDaily };
        })
      });
    }

    case "movePlanAcross": {
      const { fromTaskId, fromDay, visibleIndex, toTaskId, toDay } = action;
      const fromTask = state.tasks.find((t) => t.id === fromTaskId);
      const toTask = state.tasks.find((t) => t.id === toTaskId);
      if (!fromTask || !toTask) return state;
      const allFrom = getCellItems(fromTask, fromDay, { includeCanceled: true });
      const rawIdx = resolveRawIndex(fromTask, fromDay, visibleIndex, true);
      if (!allFrom || rawIdx < 0) return state;
      const moved = {
        ...allFrom[rawIdx],
        handledAt: new Date().toISOString(),
        handledReason: "drag_rescheduled",
        ...(fromDay !== toDay ? { deferredFrom: fromDay } : {})
      };
      const remainingFrom = allFrom.filter((_, idx) => idx !== rawIdx);

      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (fromTaskId === toTaskId && task.id === fromTaskId) {
            const targetExisting = getCellItems(task, toDay, { includeCanceled: true }) || [];
            const nextDaily = { ...task.dailyActions, [toDay]: [...targetExisting, moved] };
            if (remainingFrom.length) nextDaily[fromDay] = remainingFrom;
            else delete nextDaily[fromDay];
            return { ...task, dailyActions: nextDaily };
          }
          if (task.id === fromTaskId) {
            const nextDaily = { ...task.dailyActions };
            if (remainingFrom.length) nextDaily[fromDay] = remainingFrom;
            else delete nextDaily[fromDay];
            return { ...task, dailyActions: nextDaily };
          }
          if (task.id === toTaskId) {
            const targetExisting = getCellItems(task, toDay, { includeCanceled: true }) || [];
            return { ...task, dailyActions: { ...task.dailyActions, [toDay]: [...targetExisting, moved] } };
          }
          return task;
        })
      });
    }

    case "carryOverBatch": {
      const { targetDay, lookbackDays = 14 } = action;
      const startDay = shiftDayKey(targetDay, -lookbackDays);
      let changed = false;
      const nextTasks = state.tasks.map((task) => {
        if (task.status === "已完成") return task;
        const nextDaily = { ...task.dailyActions };
        const toMove = [];
        for (const day of Object.keys(nextDaily)) {
          if (day < startDay || day >= targetDay) continue;
          const all = getCellItems(task, day, { includeCanceled: true }) || [];
          const keep = [];
          for (const item of all) {
            if (item.status === "pending" || item.status === "waiting") {
              toMove.push({
                ...item,
                status: item.status === "waiting" ? "waiting" : "pending",
                done: false,
                deferredFrom: day,
                handledReason: "carry_over",
                handledAt: new Date().toISOString()
              });
            } else {
              keep.push(item);
            }
          }
          if (keep.length !== all.length) {
            changed = true;
            if (keep.length) nextDaily[day] = keep;
            else delete nextDaily[day];
          }
        }
        if (!toMove.length) return task;
        const existingTarget = getCellItems(task, targetDay, { includeCanceled: true }) || [];
        nextDaily[targetDay] = [...existingTarget, ...toMove];
        return { ...task, dailyActions: nextDaily };
      });
      return changed ? updateTimestamp({ ...state, tasks: nextTasks }) : state;
    }

    default:
      return state;
  }
}

function App() {
  const preferences = usePreferences();
  const [data, rawDispatch] = useReducer(dataReducer, undefined, defaultData);
  const initialRoute = useMemo(() => parseRouteHash(preferences.homeView || "today"), [preferences.homeView]);
  const [view, setView] = useState(() => initialRoute.view);
  const [selectedProjectId, setSelectedProjectId] = useState(() => (
    initialRoute.view === "projects" && initialRoute.param ? Number(initialRoute.param) || null : null
  ));
  const [settingsTab, setSettingsTab] = useState(() => (
    initialRoute.view === "settings" && initialRoute.param ? initialRoute.param : null
  ));
  const [archiveSearchPrefill, setArchiveSearchPrefill] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.innerWidth <= 1120);
  const [weekOffset, setWeekOffset] = useState(0);
  const [filterCat, setFilterCat] = useState("全部");
  const [desktopVisibility, setDesktopVisibility] = useState("active");
  const [collapsedCategories, setCollapsedCategories] = useState({});
  const [searchQuery, setSearchQuery] = useState("");
  const [todayKey, setTodayKey] = useState(() => dateKey(new Date()));
  const [mobileDay, setMobileDay] = useState(() => dateKey(new Date()));
  const [isMobile, setIsMobile] = useState(() => window.innerWidth <= 768);

  // Auth & workspace
  const [authStatus, setAuthStatus] = useState("loading");
  const [currentUser, setCurrentUser] = useState(null);
  const [workspaceUser, setWorkspaceUser] = useState(null);
  const [impersonateEditMode, setImpersonateEditMode] = useState(false);
  const [enteredFromTeam, setEnteredFromTeam] = useState(false);
  const [settingsDataTargetUserId, setSettingsDataTargetUserId] = useState(null);
  const [sessionNotice, setSessionNotice] = useState("");
  const [loginError, setLoginError] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [forcePwError, setForcePwError] = useState("");
  const [forcePwBusy, setForcePwBusy] = useState(false);
  const [adminUsers, setAdminUsers] = useState([]);
  const [mentionUsers, setMentionUsers] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [projects, setProjects] = useState([]);
  const projectsReqIdRef = useRef(0);
  const [aiStatus, setAiStatus] = useState(null);
  const [notifications, setNotifications] = useState([]);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [notifHasMore, setNotifHasMore] = useState(false);
  const [notifLoadingMore, setNotifLoadingMore] = useState(false);

  // Persisted TeamView UI state across subordinate visits
  const teamUiStateRef = useRef({
    viewMode: null,
    selectedNode: "all",
    filter: "all",
    sortBy: "load",
    search: "",
    scrollTop: 0
  });

  // Drawers, modals, command palette, toasts
  const [taskDrawer, setTaskDrawer] = useState({ open: false, mode: "create", taskId: null, task: null });
  const [planDrawer, setPlanDrawer] = useState({ open: false, taskId: null, day: null });
  const [collabDrawer, setCollabDrawer] = useState({ open: false, target: null });
  const [collabTasks, setCollabTasks] = useState([]);
  const collabReqIdRef = useRef(0);
  const [projectBoardRefreshKey, setProjectBoardRefreshKey] = useState(0);
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentLaunch, setAgentLaunch] = useState(null);
  const [globalKbPreviewDoc, setGlobalKbPreviewDoc] = useState(null);
  const [reportTarget, setReportTarget] = useState({ scope: "personal", mode: "weekly", departmentId: null, projectId: null });
  const [showNotifications, setShowNotifications] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [highlightedTaskId, setHighlightedTaskId] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [toasts, setToasts] = useState([]);

  const todayColRef = useRef(null);
  const undoStackRef = useRef([]);
  const redoStackRef = useRef([]);
  const editSeqRef = useRef(0);
  const dataRef = useRef(data);
  dataRef.current = data;
  const currentUserRef = useRef(currentUser);
  currentUserRef.current = currentUser;
  const prevTodayRef = useRef(todayKey);
  const pendingJumpRef = useRef(null);

  const isAdmin = currentUser?.role === "admin";
  const isSuperAdmin = Boolean(currentUser?.isSuperAdmin || (currentUser?.role === "admin" && currentUser?.username === "admin"));
  const mustChangePassword = Boolean(currentUser?.mustChangePassword);
  const isDeptManager = Boolean(currentUser?.deptRole === "manager" && currentUser?.departmentId);
  const canAccessTeam = isAdmin || isDeptManager;
  const workspaceId = workspaceUser ? String(workspaceUser.id) : null;
  const backupOwner = currentUser && workspaceId ? `${currentUser.id}:${workspaceId}` : null;
  const isImpersonating = Boolean(currentUser && workspaceUser && workspaceUser.id !== currentUser.id);
  const isReadOnlyWorkspace = isImpersonating && !impersonateEditMode;
  const workspaceUserRef = useRef(workspaceUser);
  workspaceUserRef.current = workspaceUser;
  const isReadOnlyWorkspaceRef = useRef(isReadOnlyWorkspace);
  isReadOnlyWorkspaceRef.current = isReadOnlyWorkspace;

  const dismissToast = useCallback((id) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback((message, type = "success", { onUndo } = {}) => {
    const id = genId();
    setToasts((current) => [...current.slice(-3), { id, message, type, onUndo }]);
    window.setTimeout(() => {
      setToasts((current) => current.filter((item) => item.id !== id));
    }, onUndo ? 5200 : 3200);
  }, []);

  const sync = useWorkspaceSync({
    userId: currentUser && !mustChangePassword ? String(currentUser.id) : null,
    workspaceId: !mustChangePassword ? workspaceId : null,
    data,
    loadRemote: (next) => {
      undoStackRef.current = [];
      redoStackRef.current = [];
      rawDispatch({ type: "loadRemote", data: next });
      // Check if we had a pending deep-link jump after switching workspace
      if (pendingJumpRef.current) {
        const target = pendingJumpRef.current;
        const activeWsId = workspaceUserRef.current?.id;
        if (!target.workspaceUserId || Number(target.workspaceUserId) === Number(activeWsId)) {
          const found = (next.tasks || []).find((t) => t.id === target.taskId);
          pendingJumpRef.current = null;
          if (found) {
            const canEditTarget = !isReadOnlyWorkspaceRef.current;
            window.setTimeout(() => {
              if (target.day && isValidDayKey(target.day)) {
                const currentMon = getMonday(new Date(`${todayKey}T00:00:00`));
                const targetMon = getMonday(new Date(`${target.day}T00:00:00`));
                const deltaWeeks = Math.round(diffDays(dateKey(currentMon), dateKey(targetMon)) / 7);
                if (Number.isFinite(deltaWeeks)) setWeekOffset(deltaWeeks);
                setMobileDay(target.day);
              }
              setHighlightedTaskId(target.taskId);
              window.setTimeout(() => setHighlightedTaskId(null), 2200);
              if (!target.forceTaskDrawer && target.day && isValidDayKey(target.day) && canEditTarget) {
                setPlanDrawer({ open: true, taskId: target.taskId, day: target.day });
              } else {
                setTaskDrawer({ open: true, mode: "edit", taskId: found.id, task: found });
              }
            }, 120);
          }
        }
      }
    },
    onBackup: (snapshot, reason) => {
      if (!backupOwner) return;
      saveBackup(backupOwner, snapshot, reason);
    },
    onNotice: (message) => pushToast(message, "success")
  });

  const { markDirty } = sync;

  const dispatch = useCallback((action, { recordUndo = true } = {}) => {
    if (action.type !== "loadRemote") {
      if (recordUndo) {
        undoStackRef.current = [...undoStackRef.current.slice(-19), dataRef.current];
        redoStackRef.current = [];
      }
      editSeqRef.current += 1;
      markDirty();
    }
    rawDispatch(action);
  }, [markDirty]);

  const handleUndo = useCallback((expectedSeq = null) => {
    if (expectedSeq !== null && expectedSeq !== editSeqRef.current) {
      pushToast("之后已有新修改，请按 Ctrl+Z 逐步撤销", "warning");
      return false;
    }
    if (!undoStackRef.current.length) return false;
    const previous = undoStackRef.current[undoStackRef.current.length - 1];
    undoStackRef.current = undoStackRef.current.slice(0, -1);
    redoStackRef.current = [...redoStackRef.current.slice(-19), dataRef.current];
    editSeqRef.current += 1;
    markDirty();
    rawDispatch({ type: "replace", data: previous });
    pushToast("已撤销上一步操作（Ctrl+Shift+Z 可重做）", "success");
    return true;
  }, [markDirty, pushToast]);

  const handleRedo = useCallback(() => {
    if (!redoStackRef.current.length) return false;
    const next = redoStackRef.current[redoStackRef.current.length - 1];
    redoStackRef.current = redoStackRef.current.slice(0, -1);
    undoStackRef.current = [...undoStackRef.current.slice(-19), dataRef.current];
    editSeqRef.current += 1;
    markDirty();
    rawDispatch({ type: "replace", data: next });
    pushToast("已重做上一步操作", "success");
    return true;
  }, [markDirty, pushToast]);

  const makeBoundUndo = useCallback(() => {
    const seq = editSeqRef.current;
    return () => handleUndo(seq);
  }, [handleUndo]);

  function recordBackup(snapshot, reason) {
    if (!backupOwner) return;
    saveBackup(backupOwner, snapshot, reason);
  }

  function askConfirm(config) {
    setConfirmState(config);
  }

  // ---- Auth & Auxiliary Data ----

  const resetAllUiState = useCallback(() => {
    setAdminUsers([]);
    setMentionUsers([]);
    setDepartments([]);
    setProjects([]);
    setAiStatus(null);
    setNotifications([]);
    setUnreadNotifications(0);
    setNotifHasMore(false);
    setNotifLoadingMore(false);
    setShowNotifications(false);
    setShowCommandPalette(false);
    setTaskDrawer({ open: false, mode: "create", taskId: null, task: null });
    setPlanDrawer({ open: false, taskId: null, day: null });
    setCollabDrawer({ open: false, target: null });
    setAgentOpen(false);
    setAgentLaunch(null);
    setConfirmState(null);
    setToasts([]);
    setFilterCat("全部");
    setSearchQuery("");
    setDesktopVisibility("active");
    setCollapsedCategories({});
    setWeekOffset(0);
    setImpersonateEditMode(false);
    setEnteredFromTeam(false);
    setSelectedProjectId(null);
    setSettingsTab(null);
    setArchiveSearchPrefill("");
    setReportTarget({ scope: "personal", mode: "weekly", departmentId: null, projectId: null });
    undoStackRef.current = [];
    redoStackRef.current = [];
    pendingJumpRef.current = null;
    teamUiStateRef.current = { viewMode: null, selectedNode: "all", filter: "all", sortBy: "load", search: "", scrollTop: 0 };
  }, []);

  // Guard against stale or unauthorized #team route for non-managers
  useEffect(() => {
    if (authStatus === "authenticated" && view === "team" && !canAccessTeam) {
      setView("today");
    }
  }, [authStatus, view, canAccessTeam]);

  const activateUserSession = useCallback((user) => {
    setRecentMentionsScope(user?.id || null);
    setSessionNotice("");
    setCurrentUser(user);
    setWorkspaceUser(user);
    setImpersonateEditMode(false);
    setEnteredFromTeam(false);
    setAuthStatus("authenticated");
  }, []);

  // Global 401 session-expired interceptor
  useEffect(() => {
    setUnauthorizedHandler(() => {
      const prevUser = currentUserRef.current;
      if (!prevUser) return;
      clearRecentMentions(prevUser.id);
      clearUserCaches(String(prevUser.id), { keepDirty: true, clearBackups: true });
      setCurrentUser(null);
      setWorkspaceUser(null);
      resetAllUiState();
      setSessionNotice("登录会话已失效或已在其他设备退出，请重新登录（本机未同步修改已保留）。");
      setAuthStatus("anonymous");
      rawDispatch({ type: "loadRemote", data: defaultData() });
    });
    return () => setUnauthorizedHandler(null);
  }, [resetAllUiState]);

  // URL Hash write sync (refresh & back/forward friendly)
  useEffect(() => {
    if (!currentUser || mustChangePassword) return;
    let nextHash = `#${view}`;
    if (view === "projects" && selectedProjectId) nextHash = `#projects/${selectedProjectId}`;
    else if (view === "settings" && settingsTab) nextHash = `#settings/${encodeURIComponent(settingsTab)}`;
    if (window.location.hash !== nextHash) {
      try {
        window.history.replaceState(null, "", nextHash);
      } catch {
        // ignore history error
      }
    }
  }, [currentUser, mustChangePassword, view, selectedProjectId, settingsTab]);

  const refreshNotifications = useCallback(async () => {
    const result = await listNotifications({ limit: 50, offset: 0 });
    setNotifications(result.notifications);
    setUnreadNotifications(result.unreadCount);
    setNotifHasMore(Boolean(result.hasMore));
    return result;
  }, []);

  const handleLoadMoreNotifications = useCallback(async () => {
    if (notifLoadingMore || !notifHasMore) return;
    setNotifLoadingMore(true);
    try {
      const result = await listNotifications({ limit: 50, offset: notifications.length });
      setNotifications((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        const extra = (result.notifications || []).filter((n) => !seen.has(n.id));
        return [...prev, ...extra];
      });
      setUnreadNotifications(result.unreadCount);
      setNotifHasMore(Boolean(result.hasMore));
    } catch {
      pushToast("加载更多通知失败", "error");
    } finally {
      setNotifLoadingMore(false);
    }
  }, [notifLoadingMore, notifHasMore, notifications.length, pushToast]);

  const refreshAdminUsers = useCallback(async () => {
    const users = await listAdminUsers();
    setAdminUsers(users);
    setWorkspaceUser((current) => (current ? (users.find((u) => u.id === current.id) || current) : current));
    return users;
  }, []);

  const refreshDepartments = useCallback(async () => {
    const list = await listDepartments();
    setDepartments(list);
    return list;
  }, []);

  const refreshProjects = useCallback(async (overrideWorkspaceUserId = undefined) => {
    const reqId = ++projectsReqIdRef.current;
    const effectiveTargetId = overrideWorkspaceUserId !== undefined
      ? overrideWorkspaceUserId
      : (workspaceUser && currentUser && workspaceUser.id !== currentUser.id ? workspaceUser.id : null);
    const list = await listProjects(effectiveTargetId);
    if (reqId !== projectsReqIdRef.current) return list;
    setProjects(list);
    setSelectedProjectId((prev) => (prev && list.some((p) => p.id === prev) ? prev : null));
    return list;
  }, [workspaceUser, currentUser]);

  const refreshAiStatus = useCallback(async () => {
    const status = await getAiStatus();
    setAiStatus(status);
    return status;
  }, []);

  const loadAuxiliaryData = useCallback(async (user, isActive = () => true) => {
    const userCanAccessTeam = user.role === "admin" || (user.deptRole === "manager" && Boolean(user.departmentId));
    const results = await Promise.allSettled([
      listMentionUsers(),
      listNotifications({ limit: 50, offset: 0 }),
      listDepartments(),
      getAiStatus(),
      userCanAccessTeam ? listAdminUsers() : Promise.resolve(null)
    ]);
    if (!isActive()) return;
    const [mentions, notifRes, deptRes, aiRes, admins] = results;
    if (mentions.status === "fulfilled") setMentionUsers(mentions.value);
    if (notifRes.status === "fulfilled") {
      setNotifications(notifRes.value.notifications);
      setUnreadNotifications(notifRes.value.unreadCount);
      setNotifHasMore(Boolean(notifRes.value.hasMore));
    }
    if (deptRes.status === "fulfilled") setDepartments(deptRes.value);
    if (aiRes.status === "fulfilled") setAiStatus(aiRes.value);
    if (admins.status === "fulfilled" && admins.value) setAdminUsers(admins.value);
    if (results.some((r) => r.status === "rejected")) {
      pushToast("部分协作数据加载失败，可稍后刷新重试", "warning");
    }
  }, [pushToast]);

  useEffect(() => {
    let active = true;
    purgeLegacyStorage();
    getCurrentUser()
      .then(async (user) => {
        if (!active) return;
        activateUserSession(user);
        if (!user.mustChangePassword) {
          await loadAuxiliaryData(user, () => active);
        }
      })
      .catch((error) => {
        if (active) setAuthStatus(error?.status === 401 ? "anonymous" : "unavailable");
      });
    return () => { active = false; };
  }, [activateUserSession, loadAuxiliaryData]);

  useEffect(() => {
    undoStackRef.current = [];
    redoStackRef.current = [];
  }, [backupOwner]);

  // Keep visible projects synced to the active workspaceUser (own projects normally; target's projects when previewing)
  const activeWorkspaceUserId = workspaceUser?.id || null;
  useEffect(() => {
    if (!currentUser?.id || !activeWorkspaceUserId || mustChangePassword) return undefined;
    const targetId = activeWorkspaceUserId !== currentUser.id ? activeWorkspaceUserId : null;
    refreshProjects(targetId).catch(() => {});
    return undefined;
  }, [currentUser?.id, activeWorkspaceUserId, mustChangePassword, refreshProjects]);

  // Polling notifications while tab is visible
  const currentUserId = currentUser?.id || null;
  useEffect(() => {
    if (!currentUserId || mustChangePassword) return undefined;
    const tick = () => {
      if (!document.hidden) refreshNotifications().catch(() => {});
    };
    const timer = window.setInterval(tick, 60000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [currentUserId, mustChangePassword, refreshNotifications]);

  // Responsive listener
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 768px)");
    const onChange = () => setIsMobile(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Midnight auto-refresh for "today" (pure, side-effect free updater)
  useEffect(() => {
    let timer = null;
    function syncToday() {
      const next = dateKey(new Date());
      if (next !== prevTodayRef.current) {
        const previousToday = prevTodayRef.current;
        prevTodayRef.current = next;
        setTodayKey(next);
        setMobileDay((cur) => (cur === previousToday ? next : cur));
      }
    }
    function schedule() {
      const now = new Date();
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2);
      timer = window.setTimeout(() => { syncToday(); schedule(); }, Math.max(1000, midnight.getTime() - now.getTime()));
    }
    schedule();
    const onVisible = () => { if (!document.hidden) syncToday(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => {
    if (filterCat !== "全部" && !data.categories.includes(filterCat)) setFilterCat("全部");
  }, [data.categories, filterCat]);

  // ---- Computed Dates & Filtered Tasks ----

  // Fixed real current week (always anchored to todayKey; never shifted by WeekView stepper!)
  const { currentWeekStart, currentWeekEnd } = useMemo(() => {
    const mon = getMonday(new Date(`${todayKey}T00:00:00`));
    const start = dateKey(mon);
    return { currentWeekStart: start, currentWeekEnd: shiftDayKey(start, 6) };
  }, [todayKey]);

  // Selected week for WeekView only
  const days = useMemo(() => {
    const mon = getMonday(new Date(`${todayKey}T00:00:00`));
    mon.setDate(mon.getDate() + weekOffset * 7);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(mon);
      d.setDate(d.getDate() + i);
      return d;
    });
  }, [todayKey, weekOffset]);

  const query = searchQuery.trim().toLowerCase();

  const filteredTasks = useMemo(() => sortTasks(
    data.tasks.filter((task) => {
      if (filterCat !== "全部" && task.category !== filterCat) return false;
      if (!query) return true;
      return (
        task.name.toLowerCase().includes(query) ||
        task.responsible.toLowerCase().includes(query) ||
        task.participants.toLowerCase().includes(query) ||
        formatDeadline(task).toLowerCase().includes(query) ||
        Object.keys(task.dailyActions || {}).some((day) =>
          getCellItems(task, day)?.some((item) => item.title.toLowerCase().includes(query) || item.content.toLowerCase().includes(query))
        )
      );
    })
  ), [data.tasks, filterCat, query]);

  const todayPendingCount = useMemo(() => {
    let count = 0;
    for (const task of data.tasks) {
      const items = getCellItems(task, todayKey);
      if (items) count += items.filter((i) => !i.done).length;
    }
    return count;
  }, [data.tasks, todayKey]);

  const assignableUsers = useMemo(() => {
    if (!currentUser || !canAccessTeam) return [];
    const activeSubs = (adminUsers || []).filter((u) => u && u.isActive && Number(u.id) !== Number(currentUser.id));
    if (!activeSubs.length) return [];
    return [currentUser, ...activeSubs];
  }, [currentUser, canAccessTeam, adminUsers]);

  const refreshCollabTasks = useCallback(async () => {
    if (authStatus !== "authenticated" || !workspaceUser?.id || mustChangePassword) {
      setCollabTasks([]);
      return;
    }
    const reqId = ++collabReqIdRef.current;
    try {
      const list = await getMyCollabTasks({
        workspaceUserId: workspaceUser.id,
        today: todayKey,
        weekStart: currentWeekStart,
        weekEnd: currentWeekEnd
      });
      if (reqId === collabReqIdRef.current) setCollabTasks(list);
    } catch {
      if (reqId === collabReqIdRef.current) setCollabTasks([]);
    }
  }, [authStatus, workspaceUser?.id, mustChangePassword, todayKey, currentWeekStart, currentWeekEnd]);

  useEffect(() => {
    refreshCollabTasks();
  }, [refreshCollabTasks]);

  // Auto-materialize recurring tasks for [todayKey .. visibleWeekEnd] once cloud state is synced
  useEffect(() => {
    if (authStatus !== "authenticated" || mustChangePassword || isReadOnlyWorkspace || sync.status !== "synced") return;
    if (!data.tasks.some((t) => Boolean(t.recurrence))) return;
    const visibleEnd = weekOffset > 0 && weekOffset <= 6 && days[6] ? dateKey(days[6]) : "";
    const defaultEnd = shiftDayKey(currentWeekEnd, 7);
    const windowEnd = visibleEnd && visibleEnd > defaultEnd ? visibleEnd : defaultEnd;
    const check = materializeRecurringTasksForWindow(data.tasks, {
      todayKey,
      windowStart: todayKey,
      windowEnd
    });
    if (check.changed) {
      dispatch({ type: "materializeRecurring", todayKey, windowStart: todayKey, windowEnd });
    }
  }, [authStatus, mustChangePassword, isReadOnlyWorkspace, sync.status, data.tasks, todayKey, currentWeekEnd, weekOffset, days, dispatch]);

  // ---- Handlers ----

  async function handleLogin(username, password) {
    setLoginError("");
    setForcePwError("");
    setLoginBusy(true);
    try {
      const user = await login(username, password);
      activateUserSession(user);
      const userCanAccessTeam = user.role === "admin" || Boolean(user.deptRole === "manager" && user.departmentId);
      const parsed = parseRouteHash(preferences.homeView || "today");
      setView(parsed.view === "team" && !userCanAccessTeam ? "today" : parsed.view);
      if (!user.mustChangePassword) {
        await loadAuxiliaryData(user);
      }
    } catch (error) {
      setLoginError(
        error?.status === 401
          ? "账号或密码不正确，请检查后重试"
          : error?.status === 429
            ? "尝试次数过多，请 15 分钟后再试"
            : "登录失败，请检查网络连接"
      );
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleForcePasswordChange(currentPassword, newPassword) {
    setForcePwError("");
    setForcePwBusy(true);
    try {
      const updated = await changePassword(currentPassword, newPassword);
      const nextUser = updated ? { ...updated, mustChangePassword: false } : { ...currentUser, mustChangePassword: false };
      activateUserSession(nextUser);
      await loadAuxiliaryData(nextUser);
      pushToast("密码修改成功，欢迎进入工作台！");
    } catch (error) {
      const code = error?.payload?.code;
      setForcePwError(
        code === "INVALID_CURRENT_PASSWORD"
          ? "当前初始密码不正确，请核对后重试"
          : code === "WEAK_PASSWORD"
            ? "新密码需 8–128 位，且同时包含大写字母、小写字母和数字"
            : code === "SAME_PASSWORD"
              ? "新密码不能与初始密码相同"
              : error?.status === 429
                ? "尝试次数过多，请稍后再试"
                : error.message || "修改密码失败，请稍后重试"
      );
    } finally {
      setForcePwBusy(false);
    }
  }

  async function handleLogout() {
    if (!mustChangePassword) {
      const synced = await sync.flushNow();
      if (!synced) pushToast("仍有未同步修改，已保存在本机，下次登录自动补传", "warning");
    }
    try { await logout(); } catch { /* ignore */ }
    if (currentUser) {
      clearRecentMentions(currentUser.id);
      clearUserCaches(String(currentUser.id), { keepDirty: true, clearBackups: true });
    }
    setCurrentUser(null);
    setWorkspaceUser(null);
    resetAllUiState();
    setSessionNotice("");
    setAuthStatus("anonymous");
    if (window.location.hash) {
      try {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      } catch {
        // ignore history API errors
      }
    }
    rawDispatch({ type: "loadRemote", data: defaultData() });
  }

  const switchWorkspaceUser = useCallback(async (user, { targetView = "week", fromTeam = false, silent = false } = {}) => {
    if (!user) return;
    if (user.id !== workspaceUser?.id) {
      if (!mustChangePassword) {
        await sync.flushNow();
      }
      setWorkspaceUser(user);
      setProjects([]);
      setSelectedProjectId(null);
      setImpersonateEditMode(false);
      setEnteredFromTeam(Boolean(fromTeam && currentUser && user.id !== currentUser.id));
      setFilterCat("全部");
      setSearchQuery("");
      setTaskDrawer({ open: false, mode: "create", taskId: null, task: null });
      setPlanDrawer({ open: false, taskId: null, day: null });
      setCollabDrawer({ open: false, target: null });
      const returningOwn = currentUser && user.id === currentUser.id;
      if (!silent) {
        pushToast(
          returningOwn
            ? "已返回我的工作台"
            : `已切换到 ${user.displayName || user.username} 的工作台（默认只读预览）`,
          returningOwn ? "success" : "warning"
        );
      }
    }
    if (targetView) setView(targetView);
  }, [workspaceUser?.id, mustChangePassword, sync, currentUser, pushToast]);

  // Central view navigator: entering self-only pages (team / settings) automatically exits impersonation preview.
  const navigateToView = useCallback((nextView) => {
    if (SELF_ONLY_VIEWS.has(nextView) && currentUser && workspaceUser && workspaceUser.id !== currentUser.id) {
      switchWorkspaceUser(currentUser, { targetView: nextView, silent: true });
      return;
    }
    setView(nextView);
  }, [currentUser, workspaceUser, switchWorkspaceUser]);

  // URL Hash read sync (browser Back / Forward also respects auto-exiting impersonation on self-only views)
  useEffect(() => {
    if (!currentUser || mustChangePassword) return undefined;
    const onHashChange = () => {
      const parsed = parseRouteHash(preferences.homeView || "today");
      navigateToView(parsed.view);
      if (parsed.view === "projects" && parsed.param) {
        const pid = Number(parsed.param);
        if (pid) setSelectedProjectId(pid);
      } else if (parsed.view === "settings" && parsed.param) {
        setSettingsTab(parsed.param);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [currentUser, mustChangePassword, preferences.homeView, navigateToView]);

  const handleOpenTask = useCallback((task) => {
    setTaskDrawer({ open: true, mode: "edit", taskId: task?.id || null, task });
  }, []);

  const handleOpenPlanDrawer = useCallback((taskId, day) => {
    if (isReadOnlyWorkspace) {
      pushToast("当前处于只读代管预览模式，如需编辑请在顶部横幅点击「开启代管编辑」", "warning");
      return;
    }
    setPlanDrawer({ open: true, taskId, day });
  }, [isReadOnlyWorkspace, pushToast]);

  const handleToggleItemDone = useCallback((taskId, day, index) => {
    if (isReadOnlyWorkspace) {
      pushToast("当前处于只读代管预览模式，如需修改请先开启代管编辑", "warning");
      return;
    }
    dispatch({ type: "toggleItemDone", taskId, day, index });
  }, [isReadOnlyWorkspace, pushToast, dispatch]);

  const handleQuickAddPlan = useCallback((taskId, day, title) => {
    if (isReadOnlyWorkspace) {
      pushToast("当前处于只读代管预览模式，如需修改请先开启代管编辑", "warning");
      return;
    }
    dispatch({ type: "quickAddPlan", taskId, day, title });
    pushToast("计划已添加", "success", { onUndo: makeBoundUndo() });
  }, [isReadOnlyWorkspace, dispatch, pushToast, makeBoundUndo]);

  const handleDropMovePlan = useCallback((payload) => {
    if (isReadOnlyWorkspace) return;
    dispatch({ type: "movePlanAcross", ...payload });
    const crossTask = payload.fromTaskId !== payload.toTaskId;
    const toTaskName = crossTask ? (dataRef.current.tasks.find((t) => t.id === payload.toTaskId)?.name || "") : "";
    pushToast(
      crossTask && toTaskName ? `已将计划移至「${toTaskName}」${payload.toDay}` : `已调整排期至 ${payload.toDay}`,
      "success",
      { onUndo: makeBoundUndo() }
    );
  }, [isReadOnlyWorkspace, dispatch, pushToast, makeBoundUndo]);

  const handleDeferItemToDay = useCallback((taskId, day, index, targetDay, reason, opts = {}) => {
    if (isReadOnlyWorkspace) return;
    dispatch({ type: "moveCellItem", taskId, day, index, targetDay, reason, visibleIndex: Boolean(opts.visibleIndex) });
    pushToast(`已移至 ${targetDay}`, "success", { onUndo: makeBoundUndo() });
  }, [isReadOnlyWorkspace, dispatch, pushToast, makeBoundUndo]);

  const handleUpdateDeferralStatus = useCallback((taskId, day, rawIndex, status) => {
    if (isReadOnlyWorkspace) return;
    dispatch({ type: "updatePlanItemStatus", taskId, day, index: rawIndex, status, visibleIndex: false });
    pushToast(status === "done" ? "已标记为完成" : "已取消该条逾期计划", "success", { onUndo: makeBoundUndo() });
  }, [isReadOnlyWorkspace, dispatch, pushToast, makeBoundUndo]);

  const handleCarryOverAll = useCallback((items, targetDay, lookbackDays = 14) => {
    if (isReadOnlyWorkspace) return;
    dispatch({ type: "carryOverBatch", targetDay, lookbackDays });
    pushToast(`已将 ${items.length} 项未完成计划顺延到今天`, "success", { onUndo: makeBoundUndo() });
  }, [isReadOnlyWorkspace, dispatch, pushToast, makeBoundUndo]);

  const handleArchiveTask = useCallback((taskId) => {
    if (isReadOnlyWorkspace) return;
    dispatch({ type: "archiveTask", id: taskId });
    setTaskDrawer({ open: false, mode: "create", taskId: null, task: null });
    pushToast("任务已完结归档", "success", { onUndo: makeBoundUndo() });
  }, [isReadOnlyWorkspace, dispatch, pushToast, makeBoundUndo]);

  const handleBatchUpdateTasks = useCallback((ids, op, value) => {
    if (isReadOnlyWorkspace || !ids?.length) return;
    if (op === "delete") {
      askConfirm({
        title: `批量删除 ${ids.length} 项任务`,
        message: "选中任务及关联每日计划都会被删除（可通过 Ctrl+Z 撤销）。",
        confirmLabel: "确认删除",
        confirmTone: "danger",
        onConfirm: () => {
          dispatch({ type: "batchUpdateTasks", ids, op: "delete" });
          setConfirmState(null);
          pushToast(`已删除 ${ids.length} 项任务`, "warning", { onUndo: makeBoundUndo() });
        }
      });
      return;
    }
    dispatch({ type: "batchUpdateTasks", ids, op, value });
    const labels = {
      archive: `已批量归档 ${ids.length} 项任务`,
      status: `已将 ${ids.length} 项任务状态设为「${value}」`,
      priority: `已将 ${ids.length} 项任务优先级设为「${value}」`,
      category: `已将 ${ids.length} 项任务移至「${value}」`,
      projectId: `已更新 ${ids.length} 项任务的项目归属`
    };
    pushToast(labels[op] || `已更新 ${ids.length} 项任务`, "success", { onUndo: makeBoundUndo() });
  }, [isReadOnlyWorkspace, dispatch, pushToast, makeBoundUndo]);

  const handleDeleteTask = useCallback((taskId) => {
    if (isReadOnlyWorkspace) return;
    askConfirm({
      title: "删除任务",
      message: "任务本体和关联的全部每日计划都会被删除（可通过撤销恢复）。",
      confirmLabel: "确认删除",
      confirmTone: "danger",
      onConfirm: () => {
        dispatch({ type: "deleteTask", id: taskId });
        setTaskDrawer({ open: false, mode: "create", taskId: null, task: null });
        setConfirmState(null);
        pushToast("任务已删除", "warning", { onUndo: makeBoundUndo() });
      }
    });
  }, [isReadOnlyWorkspace, dispatch, pushToast, makeBoundUndo]);

  const handleLoadSample = useCallback(() => {
    if (isReadOnlyWorkspace) return;
    const sample = createSampleWorkspaceTasks(todayKey);
    dispatch({ type: "replace", data: { ...dataRef.current, tasks: [...dataRef.current.tasks, ...sample] } });
    pushToast("已载入示例任务，试试在周历里拖拽或生成日报吧！");
  }, [isReadOnlyWorkspace, todayKey, dispatch, pushToast]);

  // Deep-link from a notification: works seamlessly for BOTH admins AND regular members via CollabDetailDrawer!
  const handleJumpToNotification = useCallback((notification) => {
    setShowNotifications(false);
    const targetWorkspaceId = notification.workspaceUser?.id;
    const taskId = notification.sourceTaskId;
    const day = notification.sourceDay;

    // Own task while already in own workspace -> open directly in local editor
    const isOwnActiveWorkspace = Boolean(
      targetWorkspaceId &&
      currentUser?.id &&
      Number(targetWorkspaceId) === Number(currentUser.id) &&
      Number(targetWorkspaceId) === Number(workspaceUser?.id)
    );
    if (isOwnActiveWorkspace && taskId) {
      const found = dataRef.current.tasks.find((t) => t.id === taskId);
      if (found) {
        if (day && isValidDayKey(day) && !isReadOnlyWorkspace) {
          const currentMon = getMonday(new Date(`${todayKey}T00:00:00`));
          const targetMon = getMonday(new Date(`${day}T00:00:00`));
          const deltaWeeks = Math.round(diffDays(dateKey(currentMon), dateKey(targetMon)) / 7);
          if (Number.isFinite(deltaWeeks)) setWeekOffset(deltaWeeks);
          setMobileDay(day);
          setView("week");
          setHighlightedTaskId(taskId);
          window.setTimeout(() => setHighlightedTaskId(null), 2200);
          setPlanDrawer({ open: true, taskId, day });
        } else {
          setTaskDrawer({ open: true, mode: "edit", taskId: found.id, task: found });
        }
        return;
      }
    }

    // Any other colleague's workspace (including regular non-admin members!) -> open CollabDetailDrawer safely!
    if (targetWorkspaceId && taskId) {
      setCollabDrawer({
        open: true,
        target: { workspaceUserId: targetWorkspaceId, taskId, day, notification }
      });
      return;
    }

    pushToast("该通知缺少任务定位信息", "warning");
  }, [todayKey, currentUser?.id, workspaceUser?.id, isReadOnlyWorkspace, pushToast]);

  const handleAssignTask = useCallback(async ({ targetUserId, task }) => {
    try {
      const res = await assignTaskToUser({ targetUserId, task, todayKey });
      setTaskDrawer({ open: false, mode: "create", taskId: null, task: null });
      setProjectBoardRefreshKey((k) => k + 1);
      refreshCollabTasks();
      pushToast(`已指派给「${res.assigneeName || "成员"}」，并通知对方工作台`, "success");
      return true;
    } catch (err) {
      pushToast(err?.message || "指派任务失败", "error");
      return false;
    }
  }, [todayKey, refreshCollabTasks, pushToast]);

  async function handleOpenNotifications() {
    setShowNotifications(true);
    try {
      const result = await refreshNotifications();
      const loadedUnreadIds = (result.notifications || []).filter((n) => !n.readAt).map((n) => n.id);
      if (loadedUnreadIds.length > 0) {
        await markNotificationsRead(loadedUnreadIds);
        await refreshNotifications();
      }
    } catch {
      pushToast("通知加载失败", "error");
    }
  }

  async function handleMarkAllNotificationsRead() {
    try {
      await markNotificationsRead();
      await refreshNotifications();
      pushToast("已全部标为已读");
    } catch (error) {
      pushToast(error?.message || "标记已读失败", "error");
    }
  }

  async function handleCompleteNotification(notification) {
    try {
      await completeNotification(notification.id);
      await refreshNotifications();
      pushToast("已标记为完成并通知相关成员");
    } catch (error) {
      pushToast(error.message || "操作失败", "error");
    }
  }

  async function handleCompleteMentionTask(task) {
    try {
      const count = await completeMentionTask(workspaceUser?.id || currentUser?.id, task.id);
      await refreshNotifications();
      pushToast(count ? "已通知相关成员任务完成" : "没有找到可更新的 @ 通知", count ? "success" : "warning");
    } catch (error) {
      pushToast(error.message || "通知失败", "error");
    }
  }

  async function handleCompleteMentionPlan(taskId, day, index) {
    try {
      const count = await completeMentionPlan(workspaceUser?.id || currentUser?.id, taskId, day, index);
      await refreshNotifications();
      pushToast(count ? "已通知相关成员计划完成" : "没有找到可更新的 @ 通知", count ? "success" : "warning");
    } catch (error) {
      pushToast(error.message || "通知失败", "error");
    }
  }

  // ---- Global Keyboard Shortcuts ----
  useEffect(() => {
    if (!currentUser || mustChangePassword) return undefined;
    function onKeyDown(event) {
      if (event.isComposing || event.keyCode === 229) return;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setShowCommandPalette((prev) => !prev);
        return;
      }
      if (mod && event.key.toLowerCase() === "j") {
        event.preventDefault();
        setAgentOpen((prev) => !prev);
        return;
      }
      const tag = document.activeElement?.tagName;
      const editing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable;
      const anyOverlay = hasOpenOverlay() || taskDrawer.open || planDrawer.open || collabDrawer.open || showNotifications || showCommandPalette || Boolean(confirmState);
      if (anyOverlay) return;

      if (mod && event.key.toLowerCase() === "z" && !editing && !isReadOnlyWorkspace) {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && event.key.toLowerCase() === "y" && !editing && !isReadOnlyWorkspace) {
        event.preventDefault();
        handleRedo();
        return;
      }
      if (editing || mod || event.altKey) return;

      const key = event.key.toLowerCase();
      if (key === "n" && !isReadOnlyWorkspace) {
        event.preventDefault();
        setTaskDrawer({ open: true, mode: "create", taskId: null, task: null });
      } else if (key === "/") {
        event.preventDefault();
        setShowCommandPalette(true);
      } else if (key === "1") {
        setView("today");
      } else if (key === "2") {
        setView("week");
      } else if (key === "3") {
        setView("tasks");
      } else if (key === "4") {
        setView("projects");
      } else if (key === "5") {
        setView("report");
      } else if (key === "6") {
        navigateToView("kb");
      } else if (key === "t") {
        setWeekOffset(0);
        setMobileDay(todayKey);
      } else if (event.key === "ArrowLeft" && view === "week") {
        setWeekOffset((v) => v - 1);
      } else if (event.key === "ArrowRight" && view === "week") {
        setWeekOffset((v) => v + 1);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentUser, mustChangePassword, view, todayKey, isReadOnlyWorkspace, taskDrawer.open, planDrawer.open, collabDrawer.open, showNotifications, showCommandPalette, confirmState, handleUndo, handleRedo, navigateToView]);

  const openAgentWithPrompt = useCallback((prompt = "", { autoSend = false, newChat = false, kbDoc = null } = {}) => {
    setAgentOpen(true);
    if (prompt || kbDoc) {
      setAgentLaunch({ id: Date.now(), prompt, autoSend, newChat, kbDoc });
    }
  }, []);

  const handleAgentUndoProposal = useCallback(async (previousRevision, targetWorkspaceId = null) => {
    const wsId = targetWorkspaceId || currentUserRef.current?.id;
    if (!wsId || typeof previousRevision !== "number") return false;
    try {
      const restored = await restoreStateHistory(String(wsId), previousRevision);
      if (restored?.state && Number(workspaceUser?.id) === Number(wsId)) {
        sync.applyServerSnapshot(restored.state, restored.revision);
      }
      setProjectBoardRefreshKey((k) => k + 1);
      pushToast("已撤销智能体刚才的工作台修改", "success");
      return true;
    } catch (err) {
      pushToast(err?.message || "撤销失败，当前已有新的工作台变更", "error");
      return false;
    }
  }, [workspaceUser?.id, sync, pushToast]);

  const handleAgentWorkspaceSnapshot = useCallback((snapshot, previousRevision, resultMessage, targetWorkspaceId = null) => {
    const wsId = targetWorkspaceId || snapshot?.workspaceUserId || currentUserRef.current?.id;
    if (snapshot?.state && wsId && Number(workspaceUser?.id) === Number(wsId)) {
      sync.applyServerSnapshot(snapshot.state, snapshot.revision);
    }
    setProjectBoardRefreshKey((k) => k + 1);
    pushToast(
      resultMessage || "已更新工作台",
      "success",
      typeof previousRevision === "number"
        ? { onUndo: () => { handleAgentUndoProposal(previousRevision, wsId); } }
        : {}
    );
  }, [workspaceUser?.id, sync, pushToast, handleAgentUndoProposal]);

  // ---- Command Palette Items (Full Search: Active Tasks, Daily Plans, Archived Tasks, Projects, AI) ----
  const commandItems = useMemo(() => {
    if (!currentUser) return [];
    const list = [
      { id: "act-ai-agent", group: "AI 智能体", label: "打开工作台智能体（查任务 / 改排期 / 写汇报）", sub: "⌘J", icon: <Icon.Sparkles size={15} />, action: () => setAgentOpen(true) },
      { id: "act-ai-today", group: "AI 智能体", label: "AI 规划今日聚焦安排", icon: <Icon.Target size={15} />, action: () => openAgentWithPrompt("结合我的未完成顺延、高优任务和临期风险，帮我规划今天最值得聚焦的 3~5 件事", { autoSend: true, newChat: true }) },
      { id: "act-ai-meeting", group: "AI 智能体", label: "AI 从会议纪要提取任务并排期", icon: <Icon.ListTodo size={15} />, action: () => openAgentWithPrompt("请帮我把下面这段纪要拆解成正式任务并排期：\n", { autoSend: false, newChat: true }) },
      { id: "act-ai-report", group: "AI 智能体", label: "AI 汇总今日工作并起草日报", icon: <Icon.FileText size={15} />, action: () => openAgentWithPrompt("帮我汇总一下今天的工作进展，起草一份简洁清晰的日报", { autoSend: true, newChat: true }) },
      { id: "act-ai-kb", group: "AI 智能体", label: "AI 检索公司 / 部门 / 个人知识库", icon: <Icon.BookOpen size={15} />, action: () => openAgentWithPrompt("帮我在知识库里查一下：", { autoSend: false, newChat: true }) },
      ...(!isReadOnlyWorkspace ? [
        { id: "act-new", group: "快捷操作", label: "新建任务", sub: "N", icon: <Icon.Plus size={15} />, action: () => setTaskDrawer({ open: true, mode: "create", taskId: null, task: null }) }
      ] : []),
      { id: "act-report", group: "快捷操作", label: "生成个人 / 部门 / 项目汇报", icon: <Icon.FileText size={15} />, action: () => setView("report") },
      { id: "act-today", group: "导航视图", label: "前往：今日聚焦", sub: "1", icon: <Icon.Target size={15} />, action: () => setView("today") },
      { id: "act-week", group: "导航视图", label: "前往：周历排期", sub: "2", icon: <Icon.Calendar size={15} />, action: () => setView("week") },
      { id: "act-tasks", group: "导航视图", label: "前往：全部任务", sub: "3", icon: <Icon.ListTodo size={15} />, action: () => setView("tasks") },
      { id: "act-projects", group: "导航视图", label: "前往：项目空间（跨部门协作）", sub: "4", icon: <Icon.Briefcase size={15} />, action: () => setView("projects") },
      { id: "act-kb", group: "导航视图", label: "前往：知识库（公司 / 部门 / 个人）", sub: "6", icon: <Icon.BookOpen size={15} />, action: () => navigateToView("kb") },
      ...(canAccessTeam ? [{ id: "act-team", group: "导航视图", label: "前往：团队总览", icon: <Icon.Users size={15} />, action: () => navigateToView("team") }] : []),
      { id: "act-archive", group: "导航视图", label: "前往：已完结归档", icon: <Icon.Archive size={15} />, action: () => navigateToView("archive") },
      { id: "act-settings", group: "导航视图", label: isSuperAdmin ? "打开：设置中心（钉钉 / AI / 数据容灾）" : "打开：设置中心（账号安全 / 钉钉推送 / 偏好）", icon: <Icon.Settings size={15} />, action: () => navigateToView("settings") },
      { id: "act-theme-dark", group: "外观偏好", label: "切换深色模式", icon: <Icon.Moon size={15} />, action: () => preferences.setThemeMode("dark") },
      { id: "act-theme-light", group: "外观偏好", label: "切换浅色模式", icon: <Icon.Sun size={15} />, action: () => preferences.setThemeMode("light") }
    ];

    projects.forEach((p) => {
      list.push({
        id: `proj-${p.id}`,
        group: "项目空间",
        label: p.name,
        sub: `${p.memberCount} 人${p.code ? ` · ${p.code}` : ""}`,
        keywords: p.description || "",
        icon: <Icon.Briefcase size={14} />,
        action: () => {
          setSelectedProjectId(p.id);
          setView("projects");
        }
      });
    });

    const taskGroupLabel = isImpersonating
      ? `跳转任务（${workspaceUser?.displayName || workspaceUser?.username || "成员"}${isReadOnlyWorkspace ? " · 只读" : " · 代管"}）`
      : "跳转任务";
    data.tasks.forEach((task) => {
      const planSnippet = Object.values(task.dailyActions || {})
        .flat()
        .map((i) => (typeof i === "string" ? i : `${i?.title || ""} ${i?.content || ""}`))
        .join(" ")
        .slice(0, 400);
      list.push({
        id: `task-${task.id}`,
        group: taskGroupLabel,
        label: task.name,
        sub: `${task.category} · ${task.status}${task.blocked ? " · 阻塞" : ""}`,
        keywords: `${task.responsible} ${task.participants} ${task.description || ""} ${planSnippet}`,
        icon: <Icon.ListTodo size={14} />,
        action: () => setTaskDrawer({ open: true, mode: "edit", taskId: task.id, task })
      });
    });

    data.archivedTasks.forEach((task) => {
      list.push({
        id: `arch-${task.id}`,
        group: "已归档历史",
        label: task.name,
        sub: `已归档 · ${task.category}`,
        keywords: `${task.responsible} ${task.participants}`,
        icon: <Icon.Archive size={14} />,
        action: () => {
          setArchiveSearchPrefill(task.name);
          setView("archive");
        }
      });
    });

    if (canAccessTeam) {
      adminUsers.forEach((u) => {
        list.push({
          id: `user-${u.id}`,
          group: "切换成员工作台",
          label: `${u.displayName || u.username} 的工作台`,
          sub: `${u.departmentName ? `${u.departmentName} · ` : ""}@${u.username}`,
          icon: <Icon.Users size={14} />,
          action: () => switchWorkspaceUser(u)
        });
      });
    }
    return list;
  }, [currentUser, workspaceUser?.displayName, workspaceUser?.username, isImpersonating, isReadOnlyWorkspace, isSuperAdmin, canAccessTeam, projects, data.tasks, data.archivedTasks, adminUsers, preferences, switchWorkspaceUser, navigateToView, openAgentWithPrompt]);

  // ---- Settings Handlers ----

  async function handleChangePassword(form) {
    const strength = checkStrongPassword(form.newPassword, form.currentPassword);
    if (!strength.minLength || !strength.maxLength || !strength.hasUpper || !strength.hasLower || !strength.hasDigit) {
      pushToast("新密码需 8–128 位，且同时包含大写字母、小写字母和数字", "warning");
      return false;
    }
    if (!strength.notSame) {
      pushToast("新密码不能与当前密码相同", "warning");
      return false;
    }
    if (form.newPassword !== form.confirmPassword) {
      pushToast("两次输入的新密码不一致", "warning");
      return false;
    }
    try {
      const updated = await changePassword(form.currentPassword, form.newPassword);
      if (updated) {
        setCurrentUser(updated);
        if (workspaceUser?.id === updated.id) setWorkspaceUser(updated);
      }
      pushToast("密码已修改，其他设备登录已自动退出");
      return true;
    } catch (error) {
      const code = error?.payload?.code;
      pushToast(
        code === "INVALID_CURRENT_PASSWORD"
          ? "当前密码不正确"
          : code === "WEAK_PASSWORD"
            ? "新密码需 8–128 位，且同时包含大写字母、小写字母和数字"
            : code === "SAME_PASSWORD"
              ? "新密码不能与当前密码相同"
              : error?.status === 429
                ? "尝试次数过多，请稍后再试"
                : error.message || "修改失败",
        "error"
      );
      return false;
    }
  }

  async function handleCreateAdminUser(form) {
    try {
      await createAdminUser(isSuperAdmin ? form : { ...form, role: "user", adminLevel: undefined });
      await refreshAdminUsers();
      setMentionUsers(await listMentionUsers());
      pushToast("成员账号已创建");
      return true;
    } catch (error) {
      pushToast(error.message || "账号创建失败", "error");
      return false;
    }
  }

  async function handleUpdateAdminUserOrg(user, patch) {
    try {
      await updateAdminUser(user.id, patch);
      await Promise.all([refreshAdminUsers(), refreshDepartments(), listMentionUsers().then(setMentionUsers)]);
      pushToast(`已更新 ${user.displayName || user.username} 的部门归属`);
      return true;
    } catch (error) {
      pushToast(error.message || "更新部门失败", "error");
      return false;
    }
  }

  async function handleToggleUserActive(user) {
    const executeToggle = async () => {
      try {
        await updateAdminUser(user.id, { isActive: !user.isActive, role: user.role, adminLevel: user.adminLevel, displayName: user.displayName });
        await refreshAdminUsers();
        pushToast(user.isActive ? "账号已停用" : "账号已启用", "warning");
      } catch (error) {
        pushToast(error?.message || "状态更新失败", "error");
      }
    };
    if (user.isActive) {
      askConfirm({
        title: `停用账号「${user.displayName || user.username}」？`,
        message: "停用后该成员会立即下线，个人钉钉定时推送也将暂停，其历史任务数据完整保留。",
        confirmLabel: "确认停用",
        confirmTone: "danger",
        onConfirm: async () => {
          setConfirmState(null);
          await executeToggle();
        }
      });
    } else {
      await executeToggle();
    }
  }

  function handleDeleteAdminUser(user) {
    askConfirm({
      title: "删除成员账号",
      message: `确认删除「${user.displayName || user.username}」？该成员的工作台数据、登录会话和相关通知会一并永久删除。`,
      confirmLabel: "确认删除",
      confirmTone: "danger",
      onConfirm: async () => {
        try {
          await deleteAdminUser(user.id);
          const users = await refreshAdminUsers();
          setMentionUsers(await listMentionUsers());
          if (workspaceUser?.id === user.id) {
            setWorkspaceUser(users.find((u) => u.id === currentUser?.id) || currentUser);
          }
          setConfirmState(null);
          pushToast("账号已删除", "warning");
        } catch (error) {
          setConfirmState(null);
          pushToast(error.message || "删除失败", "error");
        }
      }
    });
  }

  async function handleResetUserPassword(user, password) {
    try {
      await resetAdminUserPassword(user.id, password);
      await refreshAdminUsers();
      pushToast(`已重置 ${user.displayName || user.username} 的密码`);
      return true;
    } catch (error) {
      pushToast(error.message || "重置密码失败", "error");
      return false;
    }
  }

  function handleMoveCategory(category, direction) {
    const idx = data.categories.indexOf(category);
    const nextIdx = idx + direction;
    if (idx < 0 || nextIdx < 0 || nextIdx >= data.categories.length) return;
    recordBackup(data, "调整分类顺序前自动备份");
    const next = [...data.categories];
    const [item] = next.splice(idx, 1);
    next.splice(nextIdx, 0, item);
    dispatch({ type: "replace", data: { ...data, categories: next } });
    pushToast("分类顺序已更新");
  }

  function handleAddCategory(name) {
    if (data.categories.includes(name)) {
      pushToast("分类名称已存在", "warning");
      return false;
    }
    recordBackup(data, "新增分类前自动备份");
    dispatch({ type: "replace", data: { ...data, categories: [...data.categories, name] } });
    pushToast("分类已新增");
    return true;
  }

  function handleRenameCategory(oldName, newName) {
    if (!newName || oldName === newName) return true;
    if (data.categories.includes(newName)) {
      pushToast("分类名称已存在", "warning");
      return false;
    }
    recordBackup(data, "重命名分类前自动备份");
    const nextColors = { ...(data.categoryColors || {}) };
    if (nextColors[oldName]) {
      nextColors[newName] = nextColors[oldName];
      delete nextColors[oldName];
    }
    dispatch({
      type: "replace",
      data: {
        ...data,
        categories: data.categories.map((c) => (c === oldName ? newName : c)),
        categoryColors: nextColors,
        tasks: data.tasks.map((t) => (t.category === oldName ? { ...t, category: newName } : t)),
        archivedTasks: data.archivedTasks.map((t) => (t.category === oldName ? { ...t, category: newName } : t))
      }
    });
    pushToast("分类已重命名");
    return true;
  }

  function handleRemoveCategory(category, targetCategory) {
    recordBackup(data, "删除分类前自动备份");
    const nextColors = { ...(data.categoryColors || {}) };
    delete nextColors[category];
    dispatch({
      type: "replace",
      data: {
        ...data,
        categories: data.categories.filter((c) => c !== category),
        categoryColors: nextColors,
        tasks: data.tasks.map((t) => (t.category === category ? { ...t, category: targetCategory } : t)),
        archivedTasks: data.archivedTasks.map((t) => (t.category === category ? { ...t, category: targetCategory } : t))
      }
    });
    if (filterCat === category) setFilterCat("全部");
    pushToast("分类已删除，原有任务已迁移", "warning", { onUndo: makeBoundUndo() });
  }

  async function handlePullFromCloud() {
    const ok = await sync.pullLatest();
    if (ok) {
      pushToast("已从服务端加载最新数据，本机版本已自动备份");
    } else {
      pushToast("从服务端刷新失败", "error");
    }
  }

  function handleExportData() {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `work-manager-backup-${todayKey}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    pushToast("备份文件已导出");
  }

  // ---- Auth Gates ----
  if (authStatus === "loading") {
    return (
      <LoadingScreen
        themeMode={preferences.themeMode}
        onChangeTheme={preferences.setThemeMode}
      />
    );
  }
  if (authStatus === "unavailable") {
    return (
      <ServiceUnavailableScreen
        onRetry={() => window.location.reload()}
        themeMode={preferences.themeMode}
        onChangeTheme={preferences.setThemeMode}
      />
    );
  }
  if (!currentUser) {
    return (
      <LoginView
        onSubmit={handleLogin}
        error={loginError}
        sessionNotice={sessionNotice}
        onClearError={() => setLoginError("")}
        loading={loginBusy}
        themeMode={preferences.themeMode}
        onChangeTheme={preferences.setThemeMode}
      />
    );
  }
  if (mustChangePassword) {
    return (
      <ForcePasswordChangeView
        user={currentUser}
        loading={forcePwBusy}
        error={forcePwError}
        onClearError={() => setForcePwError("")}
        onSubmit={handleForcePasswordChange}
        onLogout={handleLogout}
        themeMode={preferences.themeMode}
        onChangeTheme={preferences.setThemeMode}
      />
    );
  }

  const isWeChat = /MicroMessenger/i.test(navigator.userAgent);
  const liveTaskDrawerTask = taskDrawer.open && taskDrawer.mode === "edit" && taskDrawer.taskId
    ? (data.tasks.find((t) => t.id === taskDrawer.taskId) || taskDrawer.task)
    : taskDrawer.task;
  const planDrawerTask = planDrawer.open ? data.tasks.find((t) => t.id === planDrawer.taskId) : null;
  const planDrawerItems = planDrawerTask && planDrawer.day
    ? getCellItems(planDrawerTask, planDrawer.day, { includeCanceled: true })
    : null;

  const banners = (
    <>
      {isWeChat ? (
        <div className="context-banner wechat">
          <div className="context-banner-left">请在外部浏览器中打开（点右上角 ··· → 在浏览器打开），确保数据同步稳定</div>
        </div>
      ) : null}

      {isImpersonating ? (
        <div className="context-banner impersonating">
          <div className="context-banner-left">
            <Icon.Eye size={15} />
            <span>
              正在{impersonateEditMode ? "代管编辑" : "只读预览"} <strong>{workspaceUser.displayName || workspaceUser.username}</strong> 的工作台
            </span>
          </div>
          <div className="context-banner-actions">
            {enteredFromTeam && canAccessTeam ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => switchWorkspaceUser(currentUser, { targetView: "team" })}
              >
                ← 返回团队总览
              </button>
            ) : null}
            {isSuperAdmin ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  const targetId = workspaceUser?.id ? String(workspaceUser.id) : null;
                  setSettingsDataTargetUserId(targetId);
                  setSettingsTab("data");
                  switchWorkspaceUser(currentUser, { targetView: "settings", silent: true });
                }}
              >
                <Icon.History size={13} /> 历史快照
              </button>
            ) : null}
            <button
              type="button"
              className={impersonateEditMode ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm"}
              onClick={() => {
                setImpersonateEditMode((v) => !v);
                pushToast(impersonateEditMode ? "已切回只读预览模式" : "已开启代管编辑模式，操作将直接同步到该成员工作台", "warning");
              }}
            >
              {impersonateEditMode ? "切回只读预览" : "开启代管编辑"}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => switchWorkspaceUser(currentUser, { targetView: "today" })}>
              返回我的工作台
            </button>
          </div>
        </div>
      ) : null}

      {sync.conflict ? (
        <div className="context-banner conflict" role="alert">
          <div className="context-banner-left">
            <Icon.Alert size={15} />
            <span>
              云端发现更新版本{sync.conflict.updatedAt ? `（${new Date(sync.conflict.updatedAt).toLocaleTimeString("zh-CN")}）` : ""}，而本机有未同步修改。请选择保留哪一份（另一份会自动留存本机备份）。
            </span>
          </div>
          <div className="context-banner-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => { sync.keepLocal(); pushToast("已保留本机版本并同步", "warning"); }}>
              保留我的修改
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => { sync.useCloud(); pushToast("已采用云端最新版本", "warning"); }}>
              使用云端版本
            </button>
          </div>
        </div>
      ) : null}
    </>
  );

  const renderProjects = () => (
    <ProjectsView
      currentUser={currentUser}
      workspaceUser={workspaceUser}
      isImpersonating={isImpersonating}
      readOnly={isReadOnlyWorkspace}
      isSuperAdmin={isSuperAdmin}
      canCreateProject={canAccessTeam}
      projects={projects}
      selectedProjectId={selectedProjectId}
      onSelectProjectId={setSelectedProjectId}
      mentionUsers={mentionUsers}
      todayKey={todayKey}
      weekStart={currentWeekStart}
      weekEnd={currentWeekEnd}
      boardRefreshKey={projectBoardRefreshKey}
      categories={data.categories}
      onRefreshProjects={refreshProjects}
      onOwnWorkspaceMutated={(mutatedWorkspaceUserId) => {
        if (!mutatedWorkspaceUserId || Number(workspaceUser?.id) === Number(mutatedWorkspaceUserId)) {
          sync.pullLatest({ flushFirst: true }).catch(() => {});
        }
      }}
      onOpenCollabTask={(target) => setCollabDrawer({ open: true, target })}
      onGoToProjectReport={(projectId) => {
        setReportTarget({ scope: "project", mode: "weekly", departmentId: null, projectId });
        setView("report");
      }}
      onAskConfirm={(cfg) => askConfirm({ ...cfg, onConfirm: async () => { await cfg.onConfirm?.(); setConfirmState(null); } })}
      onToast={pushToast}
    />
  );

  const renderReport = () => (
    <ReportView
      data={data}
      collabTasks={collabTasks}
      todayKey={todayKey}
      authorName={workspaceUser?.displayName || workspaceUser?.username}
      isImpersonating={isImpersonating}
      canAccessTeam={canAccessTeam}
      isSuperAdmin={isSuperAdmin}
      departments={departments}
      projects={projects}
      initialScope={reportTarget.scope}
      initialMode={reportTarget.mode || "weekly"}
      initialDepartmentId={reportTarget.departmentId}
      initialProjectId={reportTarget.projectId}
      onAskConfirm={(cfg) => askConfirm({ ...cfg, onConfirm: async () => { setConfirmState(null); await cfg.onConfirm?.(); } })}
      onRefreshAiStatus={() => refreshAiStatus().catch(() => {})}
      onToast={pushToast}
    />
  );

  const renderKnowledge = () => (
    <KnowledgeView
      currentUser={currentUser}
      isSuperAdmin={isSuperAdmin}
      mentionUsers={mentionUsers}
      onAskAi={(prompt, opts) => openAgentWithPrompt(prompt, opts)}
      onOpenKbSettings={() => {
        setSettingsTab("ai");
        navigateToView("settings");
      }}
      onAskConfirm={(cfg) => askConfirm({ ...cfg, onConfirm: async () => { await cfg.onConfirm?.(); setConfirmState(null); } })}
      onToast={pushToast}
    />
  );

  const renderTeam = () => (
    <TeamView
      todayKey={todayKey}
      weekStart={currentWeekStart}
      weekEnd={currentWeekEnd}
      currentUser={currentUser}
      isSuperAdmin={isSuperAdmin}
      departments={departments}
      persistedStateRef={teamUiStateRef}
      onSelectWorkspace={(user) => switchWorkspaceUser(user, { targetView: user?.id === currentUser?.id ? "today" : "week", fromTeam: true })}
      onOpenCollabTask={(target) => setCollabDrawer({ open: true, target })}
      onGoToDepartmentReport={(deptId) => {
        setReportTarget({ scope: "department", mode: "weekly", departmentId: deptId || null, projectId: null });
        setView("report");
      }}
      onToast={pushToast}
    />
  );

  const renderArchive = () => (
    <ArchiveView
      archivedTasks={data.archivedTasks}
      categories={data.categories}
      categoryColors={data.categoryColors}
      projects={projects}
      workspaceUserId={workspaceUser?.id}
      readOnly={isReadOnlyWorkspace}
      initialSearch={archiveSearchPrefill}
      onClearInitialSearch={() => setArchiveSearchPrefill("")}
      onRestore={(id) => {
        if (isReadOnlyWorkspace) return;
        dispatch({ type: "restoreTask", id });
        pushToast("任务已恢复为进行中", "success", { onUndo: makeBoundUndo() });
      }}
      onDuplicate={(task) => {
        if (isReadOnlyWorkspace) return;
        const expiredDate = task.deadlineMode === "date" && task.deadlineDate && task.deadlineDate < todayKey;
        const templateDraft = {
          name: `${task.name}（复用）`,
          category: data.categories.includes(task.category) ? task.category : (data.categories[0] || "日常任务"),
          projectId: task.projectId || null,
          priority: task.priority || "中",
          status: "待启动",
          blocked: false,
          blockerReason: "",
          responsible: task.responsible || "",
          participants: task.participants || "",
          description: task.description || "",
          deadlineMode: expiredDate ? "none" : (task.deadlineMode || "none"),
          deadlineDate: expiredDate ? "" : (task.deadlineDate || ""),
          deadlineText: expiredDate ? "" : (task.deadlineText || ""),
          checklist: Array.isArray(task.checklist)
            ? task.checklist.map((c) => ({ id: genId(), text: c.text, done: false }))
            : [],
          links: Array.isArray(task.links)
            ? task.links.map((l) => ({ id: genId(), title: l.title, url: l.url }))
            : [],
          dailyActions: {}
        };
        setTaskDrawer({ open: true, mode: "create", taskId: null, task: templateDraft });
      }}
      onDelete={(id) => {
        if (isReadOnlyWorkspace) return;
        askConfirm({
          title: "删除归档记录",
          message: "这条归档任务将被移除（本会话内可通过 Ctrl+Z 撤销恢复）。",
          confirmLabel: "确认删除",
          confirmTone: "danger",
          onConfirm: () => {
            dispatch({ type: "deleteArchivedTask", id });
            setConfirmState(null);
            pushToast("归档任务已删除", "warning", { onUndo: makeBoundUndo() });
          }
        });
      }}
    />
  );

  const renderSettings = () => (
    <SettingsView
      currentUser={currentUser}
      workspaceUser={workspaceUser}
      workspaceId={workspaceId}
      isAdmin={isAdmin}
      isSuperAdmin={isSuperAdmin}
      adminUsers={adminUsers}
      departments={departments}
      categories={data.categories}
      categoryColors={data.categoryColors}
      tasks={data.tasks}
      archivedTasks={data.archivedTasks}
      initialTab={settingsTab}
      initialDataTargetUserId={settingsDataTargetUserId}
      onTabChange={setSettingsTab}
      sync={sync}
      preferences={preferences}
      onChangePassword={handleChangePassword}
      onCreateAdminUser={handleCreateAdminUser}
      onUpdateAdminUserOrg={handleUpdateAdminUserOrg}
      onToggleUserActive={handleToggleUserActive}
      onDeleteAdminUser={handleDeleteAdminUser}
      onResetUserPassword={handleResetUserPassword}
      onSwitchWorkspace={(u) => switchWorkspaceUser(u, { targetView: "week" })}
      onMoveCategory={handleMoveCategory}
      onAddCategory={handleAddCategory}
      onRenameCategory={handleRenameCategory}
      onSetCategoryColor={(category, color) => {
        dispatch({ type: "setCategoryColor", category, color });
        pushToast("分类配色已更新");
      }}
      onRemoveCategory={handleRemoveCategory}
      onRefreshDepartments={refreshDepartments}
      onRefreshAdminUsers={refreshAdminUsers}
      onRefreshAiStatus={refreshAiStatus}
      onHistoryRestored={(restored) => {
        if (restored?.state) {
          sync.applyServerSnapshot(restored.state, restored.revision);
        } else {
          sync.pullLatest({ flushFirst: false }).catch(() => {});
        }
      }}
      onPullFromCloud={handlePullFromCloud}
      onExportData={handleExportData}
      onAskConfirm={(cfg) => askConfirm({ ...cfg, onConfirm: async () => { await cfg.onConfirm?.(); setConfirmState(null); } })}
      onToast={pushToast}
      onLogout={handleLogout}
    />
  );

  const viewTitles = {
    today: { title: "今日聚焦", sub: `${todayKey} · 今日小事、今日推进与协同提醒` },
    week: { title: "周历排期", sub: `${fmtDate(days[0])} - ${fmtDate(days[6])}` },
    tasks: { title: "全部任务", sub: `共 ${data.tasks.length} 项活跃任务` },
    projects: {
      title: "项目空间",
      sub: isImpersonating
        ? `${workspaceUser.displayName || workspaceUser.username} 已加入 ${projects.length} 个项目组`
        : `已加入 ${projects.length} 个项目组`
    },
    report: { title: "工作汇报", sub: "日报 / 周报 / 月报 · 按项目归并 · Excel 表格导出与 AI 润色" },
    kb: { title: "知识库", sub: "公司 / 部门 / 个人三级沉淀 · 灵活可见范围 · AI 助手直接调用问答" },
    team: { title: "团队总览", sub: isSuperAdmin ? "全公司成员负荷、阻塞与风险穿透" : `${currentUser.departmentName || "本部门"}成员负荷与进展` },
    archive: { title: "已完结归档", sub: `共 ${data.archivedTasks.length} 项历史归档` },
    settings: { title: "设置中心", sub: isSuperAdmin ? "账号安全、钉钉推送、AI 助手与数据容灾" : "账号安全、钉钉推送与个人偏好" }
  };

  const syncMeta = {
    idle: ["syncing", "准备中"],
    loading: ["syncing", "加载中…"],
    syncing: ["syncing", "同步中…"],
    pending: ["syncing", "待同步"],
    ok: ["ok", "已同步"],
    error: ["error", "同步失败 · 点击重试"],
    conflict: ["error", "存在版本冲突"]
  }[sync.status] || ["syncing", "同步中"];

  return (
    <>
      {isMobile ? (
        <MobileShell
          currentUser={currentUser}
          workspaceUser={workspaceUser}
          isAdmin={canAccessTeam}
          isSuperAdmin={isSuperAdmin}
          isDeptManager={isDeptManager}
          isImpersonating={isImpersonating}
          canAccessTeam={canAccessTeam}
          readOnly={isReadOnlyWorkspace}
          adminUsers={adminUsers}
          projects={projects}
          collabTasks={collabTasks}
          mentionUsers={mentionUsers}
          notifications={notifications}
          preferences={preferences}
          view={view}
          setView={navigateToView}
          data={data}
          filteredTasks={filteredTasks}
          todayKey={todayKey}
          weekStart={currentWeekStart}
          weekEnd={currentWeekEnd}
          mobileDay={mobileDay}
          setMobileDay={setMobileDay}
          filterCat={filterCat}
          setFilterCat={setFilterCat}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          sync={sync}
          unreadNotifications={unreadNotifications}
          onOpenNotifications={handleOpenNotifications}
          onOpenAiAssistant={() => setAgentOpen((prev) => !prev)}
          onOpenCreateTask={() => {
            if (!isReadOnlyWorkspace) setTaskDrawer({ open: true, mode: "create", taskId: null, task: null });
          }}
          onOpenTask={handleOpenTask}
          onOpenCollabTask={(target) => setCollabDrawer({ open: true, target })}
          onOpenPlanDrawer={handleOpenPlanDrawer}
          onToggleItemDone={handleToggleItemDone}
          onQuickAddPlan={handleQuickAddPlan}
          onQuickUpdateTask={(updated, toastMsg) => {
            if (isReadOnlyWorkspace) return;
            dispatch({ type: "updateTask", task: updated });
            if (toastMsg) pushToast(toastMsg, "success", { onUndo: makeBoundUndo() });
          }}
          onArchiveTask={handleArchiveTask}
          onAddInboxItem={(text, day) => {
            if (isReadOnlyWorkspace) return;
            dispatch({ type: "addInboxItem", text, day });
            pushToast("已加入今日小事（勾选后自动计入汇报）", "success", { onUndo: makeBoundUndo() });
          }}
          onToggleInboxItem={(id) => {
            if (isReadOnlyWorkspace) return;
            dispatch({ type: "toggleInboxItem", id, todayKey });
          }}
          onEditInboxItem={(id, text) => {
            if (isReadOnlyWorkspace) return;
            dispatch({ type: "editInboxItem", id, text });
            pushToast("今日小事已更新", "success", { onUndo: makeBoundUndo() });
          }}
          onClearCompletedInbox={() => {
            if (isReadOnlyWorkspace) return;
            dispatch({ type: "clearCompletedInbox" });
            pushToast("已清理已完成今日小事", "success", { onUndo: makeBoundUndo() });
          }}
          onDeleteInboxItem={(id) => {
            if (isReadOnlyWorkspace) return;
            dispatch({ type: "deleteInboxItem", id });
            pushToast("已删除今日小事", "warning", { onUndo: makeBoundUndo() });
          }}
          onConvertInboxToTask={(item) => {
            if (isReadOnlyWorkspace) return;
            dispatch({ type: "convertInboxToTask", id: item.id, day: todayKey });
            pushToast("已升级为正式任务并加入今日计划", "success", { onUndo: makeBoundUndo() });
          }}
          onDeferItemToDay={handleDeferItemToDay}
          onUpdateDeferralStatus={handleUpdateDeferralStatus}
          onCarryOverAll={handleCarryOverAll}
          onJumpToNotification={handleJumpToNotification}
          onCompleteNotification={handleCompleteNotification}
          onGoToReport={() => {
            setReportTarget({ scope: "personal", mode: "daily", departmentId: null, projectId: null });
            setView("report");
          }}
          onSwitchWorkspace={(u) => switchWorkspaceUser(u, { targetView: u?.id === currentUser?.id ? "today" : "week" })}
          onReturnOwnWorkspace={() => switchWorkspaceUser(currentUser, { targetView: "today" })}
          onLoadSample={handleLoadSample}
          onLogout={handleLogout}
          onToast={pushToast}
          renderProjects={renderProjects}
          renderReport={renderReport}
          renderKnowledge={renderKnowledge}
          renderTeam={renderTeam}
          renderArchive={renderArchive}
          renderSettings={renderSettings}
          banners={banners}
        />
      ) : (
        <div className="app-layout">
          {/* Collapsible Left Sidebar */}
          <aside className={`sidebar ${sidebarCollapsed ? "collapsed" : ""}`}>
            <div className="sidebar-brand">
              <div className="brand-mark">
                <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" />
              </div>
              {!sidebarCollapsed ? (
                <div className="brand-text">
                  <div className="brand-name">江苏文创</div>
                  <div className="brand-sub">工作台</div>
                </div>
              ) : null}
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                data-tooltip={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
                aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
                onClick={() => setSidebarCollapsed((v) => !v)}
              >
                <Icon.PanelLeft size={15} />
              </button>
            </div>

            <button
              type="button"
              className="cmd-trigger"
              data-tooltip="搜索或快捷命令"
              data-tooltip-kbd="⌘K"
              data-tooltip-pos={sidebarCollapsed ? "right" : undefined}
              onClick={() => setShowCommandPalette(true)}
            >
              <Icon.Search size={14} />
              {!sidebarCollapsed ? (
                <>
                  <span className="cmd-trigger-label">搜索或跳转…</span>
                  <span className="kbd">⌘K</span>
                </>
              ) : null}
            </button>

            <div className="nav-group">
              <button type="button" className={`nav-item ${view === "today" ? "active" : ""}`} data-tooltip="今日聚焦" data-tooltip-kbd="1" data-tooltip-pos="right" onClick={() => setView("today")}>
                <Icon.Target size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">今日聚焦</span>
                    {todayPendingCount > 0 ? <span className="nav-badge tabular">{todayPendingCount}</span> : null}
                  </>
                ) : null}
              </button>

              <button type="button" className={`nav-item ${view === "week" ? "active" : ""}`} data-tooltip="周历排期" data-tooltip-kbd="2" data-tooltip-pos="right" onClick={() => setView("week")}>
                <Icon.Calendar size={16} />
                {!sidebarCollapsed ? <span className="nav-item-label">周历排期</span> : null}
              </button>

              <button type="button" className={`nav-item ${view === "tasks" ? "active" : ""}`} data-tooltip="全部任务" data-tooltip-kbd="3" data-tooltip-pos="right" onClick={() => setView("tasks")}>
                <Icon.ListTodo size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">全部任务</span>
                    <span className="nav-badge tabular">{data.tasks.length}</span>
                  </>
                ) : null}
              </button>

              <button type="button" className={`nav-item ${view === "projects" ? "active" : ""}`} data-tooltip="项目空间" data-tooltip-kbd="4" data-tooltip-pos="right" onClick={() => setView("projects")}>
                <Icon.Briefcase size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">项目空间</span>
                    {projects.length > 0 ? <span className="nav-badge tabular">{projects.length}</span> : null}
                  </>
                ) : null}
              </button>

              <button type="button" className={`nav-item ${view === "report" ? "active" : ""}`} data-tooltip="工作汇报：日报 / 周报 / 月报" data-tooltip-kbd="5" data-tooltip-pos="right" onClick={() => { setReportTarget({ scope: "personal", mode: "weekly", departmentId: null, projectId: null }); setView("report"); }}>
                <Icon.FileText size={16} />
                {!sidebarCollapsed ? <span className="nav-item-label">工作汇报</span> : null}
              </button>

              <button type="button" className={`nav-item ${view === "kb" ? "active" : ""}`} data-tooltip="知识库：公司 / 部门 / 个人" data-tooltip-kbd="6" data-tooltip-pos="right" onClick={() => navigateToView("kb")}>
                <Icon.BookOpen size={16} />
                {!sidebarCollapsed ? <span className="nav-item-label">知识库</span> : null}
              </button>

              {canAccessTeam ? (
                <button type="button" className={`nav-item ${view === "team" ? "active" : ""}`} data-tooltip={sidebarCollapsed ? "团队总览" : undefined} data-tooltip-pos="right" onClick={() => navigateToView("team")}>
                  <Icon.Users size={16} />
                  {!sidebarCollapsed ? <span className="nav-item-label">团队总览</span> : null}
                </button>
              ) : null}
            </div>

            {!sidebarCollapsed ? <div className="nav-section-label">更多工具</div> : <div style={{ height: 12 }} />}

            <div className="nav-group">
              <button type="button" className={`nav-item ${view === "archive" ? "active" : ""}`} data-tooltip={sidebarCollapsed ? "已完结归档" : undefined} data-tooltip-pos="right" onClick={() => setView("archive")}>
                <Icon.Archive size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">已完结归档</span>
                    {data.archivedTasks.length > 0 ? <span className="nav-badge tabular">{data.archivedTasks.length}</span> : null}
                  </>
                ) : null}
              </button>

              <button type="button" className={`nav-item ${view === "settings" ? "active" : ""}`} data-tooltip={sidebarCollapsed ? "设置中心" : undefined} data-tooltip-pos="right" onClick={() => navigateToView("settings")}>
                <Icon.Settings size={16} />
                {!sidebarCollapsed ? <span className="nav-item-label">设置中心</span> : null}
              </button>
            </div>

            <div className="sidebar-spacer" />

            <div className="sidebar-footer">
              <button
                type="button"
                className={`sync-chip ${sync.status === "error" ? "clickable" : ""}`}
                data-tooltip={sync.errorMessage || syncMeta[1]}
                onClick={sync.status === "error" ? sync.retry : undefined}
              >
                <span className={`sync-dot ${syncMeta[0]}`} />
                {!sidebarCollapsed ? <span>{syncMeta[1]}</span> : null}
              </button>

              {!sidebarCollapsed ? (
                <div className="segmented full">
                  {[
                    { key: "light", label: "浅色", icon: <Icon.Sun size={13} /> },
                    { key: "dark", label: "深色", icon: <Icon.Moon size={13} /> },
                    { key: "system", label: "自动", icon: <Icon.Monitor size={13} /> }
                  ].map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      data-tooltip={t.label}
                      aria-label={`切换到${t.label}主题`}
                      className={`segmented-item ${preferences.themeMode === t.key ? "active" : ""}`}
                      style={{ height: 26, fontSize: 11.5 }}
                      onClick={() => preferences.setThemeMode(t.key)}
                    >
                      {t.icon}
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="sidebar-user">
                <Avatar name={currentUser.displayName || currentUser.username} seed={currentUser.username} size={30} />
                {!sidebarCollapsed ? (
                  <>
                    <div className="sidebar-user-meta">
                      <div className="sidebar-user-name">{currentUser.displayName || currentUser.username}</div>
                      <div className="sidebar-user-role">
                        {currentUser.jobTitle
                          ? (currentUser.departmentName && !currentUser.jobTitle.includes(currentUser.departmentName)
                              ? `${currentUser.departmentName} · ${currentUser.jobTitle}`
                              : currentUser.jobTitle)
                          : currentUser.departmentName
                            ? `${currentUser.departmentName}${isDeptManager ? " · 主管" : ""}`
                            : (isSuperAdmin ? "公司最高权限" : isAdmin ? "管理员" : "团队成员")}
                      </div>
                    </div>
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" data-tooltip="退出登录" aria-label="退出登录" onClick={handleLogout}>
                      <Icon.LogOut size={15} />
                    </button>
                  </>
                ) : null}
              </div>
            </div>
          </aside>

          {/* Right Main Stage */}
          <main className="main-stage">
            {banners}

            <header className="topbar">
              <div className="topbar-left">
                <h1 className="topbar-title">{viewTitles[view]?.title}</h1>
                <span className="topbar-sub">{viewTitles[view]?.sub}</span>
              </div>

              {view === "week" ? (
                <div className="topbar-center">
                  <div className="week-stepper">
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="上一周" onClick={() => setWeekOffset((v) => v - 1)}>
                      <Icon.ChevronLeft size={16} />
                    </button>
                    <span className="week-range-label tabular">{fmtDate(days[0])} - {fmtDate(days[6])}</span>
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="下一周" onClick={() => setWeekOffset((v) => v + 1)}>
                      <Icon.ChevronRight size={16} />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setWeekOffset(0);
                      window.setTimeout(() => todayColRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" }), 60);
                    }}
                  >
                    本周
                  </button>
                </div>
              ) : null}

              <div className="topbar-right">
                {view === "week" || view === "tasks" ? (
                  <div className="search-box">
                    <Icon.Search size={14} className="search-box-icon" />
                    <input
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="筛选任务或计划…"
                      aria-label="筛选任务"
                    />
                    {searchQuery ? (
                      <button type="button" className="search-box-clear" aria-label="清空搜索" onClick={() => setSearchQuery("")}>
                        <Icon.X size={13} />
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {canAccessTeam && adminUsers.length > 0 && view !== "team" && view !== "projects" && view !== "kb" && view !== "settings" ? (
                  <CustomSelect
                    variant="compact"
                    value={workspaceUser?.id ? String(workspaceUser.id) : ""}
                    onChange={(val) => {
                      const target = adminUsers.find((u) => u.id === Number(val));
                      switchWorkspaceUser(target, { targetView: target && target.id !== currentUser?.id ? "week" : null });
                    }}
                    options={adminUsers.map((user) => ({
                      value: String(user.id),
                      label: user.id === currentUser.id ? `我的工作台 (${user.displayName || user.username})` : `${user.displayName || user.username} 的工作台`,
                      sub: user.departmentName || undefined
                    }))}
                    ariaLabel="切换成员工作台"
                  />
                ) : null}

                <button
                  type="button"
                  className={`btn btn-ai-subtle ${agentOpen ? "active" : ""}`}
                  data-tooltip="打开 / 收起工作台智能体 (Ctrl/⌘ + J)"
                  aria-pressed={agentOpen}
                  onClick={() => setAgentOpen((prev) => !prev)}
                >
                  <Icon.Sparkles size={14} /> AI 助手
                </button>

                <button type="button" className="btn btn-ghost btn-icon notif-btn" data-tooltip="通知中心" aria-label="通知中心" onClick={handleOpenNotifications}>
                  <Icon.Bell size={17} />
                  {unreadNotifications > 0 ? <span className="notif-dot" /> : null}
                </button>

                {!isReadOnlyWorkspace ? (
                  <button type="button" className="btn btn-primary" onClick={() => setTaskDrawer({ open: true, mode: "create", taskId: null, task: null })}>
                    <Icon.Plus size={15} /> 新建任务
                  </button>
                ) : null}
              </div>
            </header>

            {view === "today" ? (
              <TodayView
                user={currentUser}
                workspaceUser={workspaceUser}
                isImpersonating={isImpersonating}
                readOnly={isReadOnlyWorkspace}
                tasks={data.tasks}
                collabTasks={collabTasks}
                inbox={data.inbox}
                categoryColors={data.categoryColors}
                projects={projects}
                mentionUsers={mentionUsers}
                todayKey={todayKey}
                notifications={notifications}
                onToggleItemDone={handleToggleItemDone}
                onQuickAddPlan={handleQuickAddPlan}
                onAddInboxItem={(text, day) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "addInboxItem", text, day });
                  pushToast("已加入今日小事（勾选后自动计入汇报）", "success", { onUndo: makeBoundUndo() });
                }}
                onToggleInboxItem={(id) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "toggleInboxItem", id, todayKey });
                }}
                onEditInboxItem={(id, text) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "editInboxItem", id, text });
                  pushToast("今日小事已更新", "success", { onUndo: makeBoundUndo() });
                }}
                onClearCompletedInbox={() => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "clearCompletedInbox" });
                  pushToast("已清理已完成今日小事", "success", { onUndo: makeBoundUndo() });
                }}
                onDeleteInboxItem={(id) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "deleteInboxItem", id });
                  pushToast("已删除今日小事", "warning", { onUndo: makeBoundUndo() });
                }}
                onConvertInboxToTask={(item) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "convertInboxToTask", id: item.id, day: todayKey });
                  pushToast("已升级为正式任务并加入今日计划", "success", { onUndo: makeBoundUndo() });
                }}
                onDeferItemToDay={handleDeferItemToDay}
                onUpdateDeferralStatus={handleUpdateDeferralStatus}
                onCarryOverAll={handleCarryOverAll}
                onArchiveTask={handleArchiveTask}
                onOpenTask={handleOpenTask}
                onOpenCollabTask={(target) => setCollabDrawer({ open: true, target })}
                onOpenPlanDrawer={handleOpenPlanDrawer}
                onCreateTask={() => setTaskDrawer({ open: true, mode: "create", taskId: null, task: null })}
                onLoadSample={handleLoadSample}
                onOpenNotifications={handleOpenNotifications}
                onOpenAiAssistant={() => setAgentOpen(true)}
                onJumpToNotification={handleJumpToNotification}
                onCompleteNotification={handleCompleteNotification}
                onGoToReport={() => { setReportTarget({ scope: "personal", mode: "daily", departmentId: null, projectId: null }); setView("report"); }}
                onToast={pushToast}
              />
            ) : null}

            {view === "week" ? (
              <WeekView
                categories={data.categories}
                categoryColors={data.categoryColors}
                projects={projects}
                inbox={data.inbox}
                collabTasks={collabTasks}
                mentionUsers={mentionUsers}
                currentUser={currentUser}
                readOnly={isReadOnlyWorkspace}
                weekOffset={weekOffset}
                filteredTasks={filteredTasks}
                allTasksCount={data.tasks.length}
                days={days}
                todayKey={todayKey}
                filterCat={filterCat}
                setFilterCat={setFilterCat}
                desktopVisibility={desktopVisibility}
                onChangeVisibility={(mode) => { setDesktopVisibility(mode); setCollapsedCategories({}); }}
                collapsedCategories={collapsedCategories}
                onToggleSilentCategory={(cat, currentlyExpanded) => setCollapsedCategories((c) => ({ ...c, [cat]: currentlyExpanded }))}
                searchQuery={searchQuery}
                highlightedTaskId={highlightedTaskId}
                todayColRef={todayColRef}
                onOpenTask={handleOpenTask}
                onOpenCollabTask={(target) => setCollabDrawer({ open: true, target })}
                onOpenPlanDrawer={handleOpenPlanDrawer}
                onToggleItemDone={handleToggleItemDone}
                onAddInboxItem={(text, day) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "addInboxItem", text, day });
                  pushToast("已加入今日小事（勾选后自动计入汇报）", "success", { onUndo: makeBoundUndo() });
                }}
                onToggleInboxItem={(id) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "toggleInboxItem", id, todayKey });
                }}
                onEditInboxItem={(id, text) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "editInboxItem", id, text });
                  pushToast("今日小事已更新", "success", { onUndo: makeBoundUndo() });
                }}
                onDeleteInboxItem={(id) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "deleteInboxItem", id });
                  pushToast("已删除今日小事", "warning", { onUndo: makeBoundUndo() });
                }}
                onConvertInboxToTask={(item) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "convertInboxToTask", id: item.id, day: item.day || todayKey });
                  pushToast("已升级为正式任务并保留排期", "success", { onUndo: makeBoundUndo() });
                }}
                onMoveInboxItemDay={(id, day) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "moveInboxItemDay", id, day });
                  pushToast(`已将小事移至 ${day}`, "success", { onUndo: makeBoundUndo() });
                }}
                onQuickAddPlan={handleQuickAddPlan}
                onDropMovePlan={handleDropMovePlan}
                onCreateTask={() => setTaskDrawer({ open: true, mode: "create", taskId: null, task: null })}
                onLoadSample={handleLoadSample}
              />
            ) : null}

            {view === "tasks" ? (
              <TasksView
                categories={data.categories}
                categoryColors={data.categoryColors}
                projects={projects}
                readOnly={isReadOnlyWorkspace}
                filteredTasks={filteredTasks}
                collabTasks={collabTasks}
                todayKey={todayKey}
                weekStart={currentWeekStart}
                weekEnd={currentWeekEnd}
                filterCat={filterCat}
                setFilterCat={setFilterCat}
                onOpenTask={handleOpenTask}
                onOpenCollabTask={(target) => setCollabDrawer({ open: true, target })}
                onOpenPlanDrawer={handleOpenPlanDrawer}
                onQuickUpdateTask={(updated, toastMsg) => {
                  if (isReadOnlyWorkspace) return;
                  dispatch({ type: "updateTask", task: updated });
                  if (toastMsg) pushToast(toastMsg, "success", { onUndo: makeBoundUndo() });
                }}
                onBatchUpdateTasks={handleBatchUpdateTasks}
                onArchiveTask={handleArchiveTask}
                onCreateTask={() => setTaskDrawer({ open: true, mode: "create", taskId: null, task: null })}
              />
            ) : null}

            {view === "projects" ? renderProjects() : null}
            {view === "report" ? renderReport() : null}
            {view === "kb" ? renderKnowledge() : null}
            {view === "team" && canAccessTeam ? renderTeam() : null}
            {view === "archive" ? renderArchive() : null}
            {view === "settings" ? renderSettings() : null}
          </main>
        </div>
      )}

      {/* Shared Drawers, Modals, Command Palette & Toasts */}
      <TaskDrawer
        open={taskDrawer.open}
        mode={taskDrawer.mode}
        initialTask={liveTaskDrawerTask}
        workspaceUserId={workspaceUser?.id}
        todayKey={todayKey}
        categories={data.categories}
        categoryColors={data.categoryColors}
        projects={projects}
        mentionUsers={mentionUsers}
        assignableUsers={assignableUsers}
        isImpersonating={isImpersonating}
        currentUser={currentUser}
        readOnly={isReadOnlyWorkspace}
        onClose={() => setTaskDrawer({ open: false, mode: "create", taskId: null, task: null })}
        onRequestCloseWithDirty={(proceed) => askConfirm({
          title: "放弃未保存的任务修改？",
          message: "当前表单中有尚未保存的改动，关闭后会丢失这些内容。",
          confirmLabel: "放弃修改",
          confirmTone: "danger",
          onConfirm: () => {
            setConfirmState(null);
            proceed();
          }
        })}
        onSave={(draft) => {
          if (isReadOnlyWorkspace) return;
          if (taskDrawer.mode === "edit") {
            dispatch({ type: "updateTask", task: draft, todayKey });
            pushToast("任务已更新", "success", { onUndo: makeBoundUndo() });
          } else {
            dispatch({ type: "addTask", task: draft, todayKey });
            pushToast("任务已创建", "success", { onUndo: makeBoundUndo() });
          }
          setTaskDrawer({ open: false, mode: "create", taskId: null, task: null });
        }}
        onAssignTask={handleAssignTask}
        onArchive={handleArchiveTask}
        onDelete={handleDeleteTask}
        onCompleteMentionTask={handleCompleteMentionTask}
        onOpenPlanDay={(taskId, day) => {
          setTaskDrawer({ open: false, mode: "create", taskId: null, task: null });
          handleOpenPlanDrawer(taskId, day);
        }}
        onApplyBreakdownPlans={(taskId, dailyPlans) => {
          if (isReadOnlyWorkspace) return;
          dispatch({
            type: "applyDailyPlansBatch",
            entries: dailyPlans.map((p) => ({ taskId, day: p.day, title: p.title, content: p.content || "" }))
          });
          pushToast(`已将 ${dailyPlans.length} 天拆解计划排入周历`, "success", { onUndo: makeBoundUndo() });
        }}
        onRefreshAiStatus={() => refreshAiStatus().catch(() => {})}
        onToast={pushToast}
      />

      <CollabDetailDrawer
        open={collabDrawer.open}
        target={collabDrawer.target}
        activeWorkspaceUserId={workspaceUser?.id}
        todayKey={todayKey}
        mentionUsers={mentionUsers}
        currentUser={currentUser}
        projects={projects}
        onClose={() => setCollabDrawer({ open: false, target: null })}
        onCollabJoined={() => {
          refreshCollabTasks();
          setProjectBoardRefreshKey((k) => k + 1);
        }}
        onCompleteNotification={handleCompleteNotification}
        onOpenOwnerWorkspace={async (owner, task, day) => {
          setCollabDrawer({ open: false, target: null });
          if (Number(owner.id) === Number(workspaceUser?.id)) {
            if (day && isValidDayKey(day)) {
              const currentMon = getMonday(new Date(`${todayKey}T00:00:00`));
              const targetMon = getMonday(new Date(`${day}T00:00:00`));
              const deltaWeeks = Math.round(diffDays(dateKey(currentMon), dateKey(targetMon)) / 7);
              if (Number.isFinite(deltaWeeks)) setWeekOffset(deltaWeeks);
              setMobileDay(day);
            }
            setView("week");
            setHighlightedTaskId(task.id);
            window.setTimeout(() => setHighlightedTaskId(null), 2200);
            if (day && isValidDayKey(day) && !isReadOnlyWorkspace) {
              setPlanDrawer({ open: true, taskId: task.id, day });
            } else {
              const found = dataRef.current.tasks.find((t) => t.id === task.id);
              if (found) setTaskDrawer({ open: true, mode: "edit", taskId: found.id, task: found });
            }
            return;
          }
          const targetUser = adminUsers.find((u) => u.id === owner.id) || owner;
          pendingJumpRef.current = { workspaceUserId: targetUser.id, taskId: task.id, day };
          await switchWorkspaceUser(targetUser, { targetView: "week" });
        }}
        onOpenFullEdit={async (task) => {
          setCollabDrawer({ open: false, target: null });
          if (!task?.id) return;
          if (currentUser && Number(workspaceUser?.id) !== Number(currentUser.id)) {
            pendingJumpRef.current = {
              workspaceUserId: currentUser.id,
              taskId: task.id,
              day: null,
              forceTaskDrawer: true
            };
            await switchWorkspaceUser(currentUser, { targetView: view === "projects" ? "projects" : "week" });
            return;
          }
          const found = dataRef.current.tasks.find((t) => t.id === task.id) || task;
          setTaskDrawer({ open: true, mode: "edit", taskId: found.id, task: found });
        }}
        onTaskMutated={({ workspaceUserId }) => {
          setProjectBoardRefreshKey((k) => k + 1);
          refreshCollabTasks();
          if (workspaceUserId && workspaceUser?.id === workspaceUserId) {
            sync.pullLatest({ flushFirst: true }).catch(() => {});
          }
        }}
        onToast={pushToast}
      />

      <AiAgentPanel
        open={agentOpen}
        currentUser={currentUser}
        workspaceUser={workspaceUser}
        isImpersonating={isImpersonating}
        canAccessTeam={canAccessTeam}
        isSuperAdmin={isSuperAdmin}
        currentView={view}
        selectedProjectId={view === "projects" ? selectedProjectId : null}
        selectedProjectName={view === "projects" ? (projects.find((p) => Number(p.id) === Number(selectedProjectId))?.name || "") : ""}
        activeTaskId={taskDrawer.open ? (liveTaskDrawerTask?.id || "") : (planDrawer.open ? (planDrawerTask?.id || "") : "")}
        activeTaskName={taskDrawer.open ? (liveTaskDrawerTask?.name || "") : (planDrawer.open ? (planDrawerTask?.name || "") : "")}
        todayKey={todayKey}
        aiStatus={aiStatus}
        tasks={data.tasks}
        launchRequest={agentLaunch}
        onClose={() => setAgentOpen(false)}
        onBeforeSend={async () => {
          if (!mustChangePassword && !isReadOnlyWorkspace) {
            await sync.flushNow();
          }
        }}
        onWorkspaceSnapshot={handleAgentWorkspaceSnapshot}
        onNotificationsMutated={() => refreshNotifications().catch(() => {})}
        onUndoProposal={handleAgentUndoProposal}
        onOpenTask={handleOpenTask}
        onOpenKbDoc={(doc) => setGlobalKbPreviewDoc(doc)}
        onOpenAiSettings={() => {
          setAgentOpen(false);
          setSettingsTab("ai");
          navigateToView("settings");
        }}
        onRefreshAiStatus={() => refreshAiStatus().catch(() => {})}
        onToast={pushToast}
      />

      <KbPreviewModal
        doc={globalKbPreviewDoc}
        onClose={() => setGlobalKbPreviewDoc(null)}
        onAskAi={(prompt, opts) => openAgentWithPrompt(prompt, opts)}
      />

      <PlanDrawer
        open={planDrawer.open}
        task={planDrawerTask}
        day={planDrawer.day}
        initialItems={planDrawerItems}
        mentionUsers={mentionUsers}
        currentUser={currentUser}
        onClose={() => setPlanDrawer({ open: false, taskId: null, day: null })}
        onRequestCloseWithDirty={(proceed) => askConfirm({
          title: "放弃未保存的计划改动？",
          message: "当前编辑器中有尚未保存的修改，关闭后会丢失这些改动。",
          confirmLabel: "放弃修改",
          confirmTone: "danger",
          onConfirm: () => {
            setConfirmState(null);
            proceed();
          }
        })}
        onAskConfirm={(cfg) => askConfirm({
          title: cfg.title,
          message: cfg.description || cfg.message,
          confirmLabel: cfg.confirmText || cfg.confirmLabel || "确认",
          confirmTone: cfg.danger ? "danger" : (cfg.confirmTone || "primary"),
          onConfirm: () => {
            setConfirmState(null);
            cfg.onConfirm?.();
          }
        })}
        onSave={(taskId, day, validItems) => {
          if (isReadOnlyWorkspace) return;
          dispatch({ type: "saveCellItems", taskId, day, items: validItems });
          setPlanDrawer({ open: false, taskId: null, day: null });
          pushToast(validItems.length ? "计划已保存" : "当日计划已清空", "success", { onUndo: makeBoundUndo() });
        }}
        onClear={(taskId, day) => {
          if (isReadOnlyWorkspace) return;
          dispatch({ type: "saveCellItems", taskId, day, items: [] });
          setPlanDrawer({ open: false, taskId: null, day: null });
          pushToast("当日计划已清空", "warning", { onUndo: makeBoundUndo() });
        }}
        onMoveItem={(movePayload) => {
          if (isReadOnlyWorkspace) return;
          dispatch({ type: "moveCellItem", ...movePayload });
          pushToast(`已移至 ${movePayload.targetDay}`, "success", { onUndo: makeBoundUndo() });
        }}
        onCompleteMentionPlan={handleCompleteMentionPlan}
        onToast={pushToast}
      />

      <NotificationsDrawer
        open={showNotifications}
        notifications={notifications}
        unreadCount={unreadNotifications}
        hasMore={notifHasMore}
        loadingMore={notifLoadingMore}
        onClose={() => setShowNotifications(false)}
        onMarkAllRead={handleMarkAllNotificationsRead}
        onCompleteNotification={handleCompleteNotification}
        onJumpToNotification={handleJumpToNotification}
        onLoadMore={handleLoadMoreNotifications}
      />

      <CommandPalette
        open={showCommandPalette}
        onClose={() => setShowCommandPalette(false)}
        items={commandItems}
      />

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title}
        message={confirmState?.message}
        confirmLabel={confirmState?.confirmLabel}
        confirmTone={confirmState?.confirmTone}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
      <PlatformTooltip />
    </>
  );
}

createRoot(document.getElementById("app")).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>
);
