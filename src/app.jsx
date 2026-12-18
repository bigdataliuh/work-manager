import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  clearUserCaches,
  createSampleWorkspaceTasks,
  dateKey,
  defaultData,
  diffDays,
  fmtDate,
  formatDeadline,
  genId,
  getCellItems,
  getMonday,
  loadBackup,
  normalizeData,
  normalizePlanItems,
  normalizeTask,
  purgeLegacyStorage,
  saveBackup,
  shiftDayKey,
  sortTasks,
  updateTimestamp
} from "./data.js";
import {
  changePassword,
  completeMentionPlan,
  completeMentionTask,
  completeNotification,
  createAdminUser,
  deleteAdminUser,
  getAiStatus,
  getCurrentUser,
  listAdminUsers,
  listDepartments,
  listMentionUsers,
  listNotifications,
  listProjects,
  login,
  logout,
  markNotificationsRead,
  resetAdminUserPassword,
  updateAdminUser
} from "./sync.js";
import { usePreferences } from "./useTheme.js";
import { useWorkspaceSync } from "./useWorkspaceSync.js";
import { AiAssistantModal } from "./components/AiAssistantModal.jsx";
import { CollabDetailDrawer } from "./components/CollabDetailDrawer.jsx";
import { CustomSelect } from "./components/FormControls.jsx";
import { Icon } from "./components/Icons.jsx";
import { NotificationsDrawer } from "./components/NotificationsDrawer.jsx";
import { PlanDrawer } from "./components/PlanDrawer.jsx";
import { TaskDrawer } from "./components/TaskDrawer.jsx";
import { Avatar, CommandPalette, ConfirmDialog, ToastStack } from "./components/UI.jsx";
import { ArchiveView } from "./views/ArchiveView.jsx";
import { ForcePasswordChangeView, LoadingScreen, LoginView, ServiceUnavailableScreen, checkStrongPassword } from "./views/LoginView.jsx";
import { MobileShell } from "./views/MobileShell.jsx";
import { ProjectsView } from "./views/ProjectsView.jsx";
import { ReportView } from "./views/ReportView.jsx";
import { SettingsView } from "./views/SettingsView.jsx";
import { TasksView } from "./views/TasksView.jsx";
import { TeamView } from "./views/TeamView.jsx";
import { TodayView } from "./views/TodayView.jsx";
import { WeekView } from "./views/WeekView.jsx";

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

    case "addTask":
      return updateTimestamp({
        ...state,
        tasks: [...state.tasks, normalizeTask({ dailyActions: {}, ...action.task, id: genId() }, state.categories)]
      });

    case "addTasksBatch": {
      const additions = (action.tasks || []).map((raw) => {
        const dailyActions = {};
        for (const p of raw.dailyPlans || []) {
          if (!p?.day || !(p.title || p.content)) continue;
          if (!dailyActions[p.day]) dailyActions[p.day] = [];
          dailyActions[p.day].push({ title: p.title || "", content: p.content || "", done: false, status: "pending" });
        }
        return normalizeTask({ ...raw, id: genId(), dailyActions: Object.keys(dailyActions).length ? dailyActions : (raw.dailyActions || {}) }, state.categories);
      }).filter((t) => t.name);
      if (!additions.length) return state;
      return updateTimestamp({ ...state, tasks: [...state.tasks, ...additions] });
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
            const existing = getCellItems(task, entry.day, { includeCanceled: true }) || [];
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
      const item = { id: genId(), text, done: false, day: action.day || "", createdAt: new Date().toISOString() };
      return updateTimestamp({ ...state, inbox: [item, ...(state.inbox || [])] });
    }

    case "toggleInboxItem":
      return updateTimestamp({
        ...state,
        inbox: (state.inbox || []).map((item) => (item.id === action.id ? { ...item, done: !item.done } : item))
      });

    case "deleteInboxItem":
      return updateTimestamp({
        ...state,
        inbox: (state.inbox || []).filter((item) => item.id !== action.id)
      });

    case "convertInboxToTask": {
      const target = (state.inbox || []).find((i) => i.id === action.id);
      if (!target) return state;
      const newTask = normalizeTask({
        id: genId(),
        name: target.text,
        category: state.categories[0] || "日常任务",
        priority: "中",
        status: "进行中",
        responsible: "我",
        dailyActions: action.day ? { [action.day]: [{ title: target.text, content: "", done: false, status: "pending" }] } : {}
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

    case "updateTask":
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => (task.id === action.task.id ? normalizeTask({ ...task, ...action.task }, state.categories) : task))
      });

    case "archiveTask": {
      const target = state.tasks.find((task) => task.id === action.id);
      if (!target) return state;
      return updateTimestamp({
        ...state,
        tasks: state.tasks.filter((task) => task.id !== action.id),
        archivedTasks: [{ ...target, status: "已完成", archivedAt: new Date().toISOString() }, ...state.archivedTasks]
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
          if (normalized.length) nextDaily[action.day] = normalized;
          else delete nextDaily[action.day];
          return { ...task, dailyActions: nextDaily };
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
            status: "pending",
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
      const { targetDay, lookbackDays = 7 } = action;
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
              toMove.push({ ...item, status: "pending", done: false, deferredFrom: day, handledReason: "carry_over", handledAt: new Date().toISOString() });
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
  const [view, setView] = useState(() => preferences.homeView || "today");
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
  const [loginError, setLoginError] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [forcePwError, setForcePwError] = useState("");
  const [forcePwBusy, setForcePwBusy] = useState(false);
  const [adminUsers, setAdminUsers] = useState([]);
  const [mentionUsers, setMentionUsers] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [projects, setProjects] = useState([]);
  const [aiStatus, setAiStatus] = useState(null);
  const [notifications, setNotifications] = useState([]);
  const [unreadNotifications, setUnreadNotifications] = useState(0);

  // Drawers, modals, command palette, toasts
  const [taskDrawer, setTaskDrawer] = useState({ open: false, mode: "create", task: null });
  const [planDrawer, setPlanDrawer] = useState({ open: false, taskId: null, day: null });
  const [collabDrawer, setCollabDrawer] = useState({ open: false, target: null });
  const [projectBoardRefreshKey, setProjectBoardRefreshKey] = useState(0);
  const [aiModal, setAiModal] = useState({ open: false, tab: "capture" });
  const [reportTarget, setReportTarget] = useState({ scope: "personal", departmentId: null, projectId: null });
  const [showNotifications, setShowNotifications] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [highlightedTaskId, setHighlightedTaskId] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [backupInfo, setBackupInfo] = useState(null);

  const todayColRef = useRef(null);
  const undoStackRef = useRef([]);
  const dataRef = useRef(data);
  dataRef.current = data;
  const pendingJumpRef = useRef(null);

  const isAdmin = currentUser?.role === "admin";
  const isSuperAdmin = Boolean(currentUser?.isSuperAdmin || (currentUser?.role === "admin" && currentUser?.username === "admin"));
  const mustChangePassword = Boolean(currentUser?.mustChangePassword);
  const isDeptManager = Boolean(currentUser?.deptRole === "manager" && currentUser?.departmentId);
  const canAccessTeam = isAdmin || isDeptManager;
  const workspaceId = workspaceUser ? String(workspaceUser.id) : null;
  const backupOwner = currentUser && workspaceId ? `${currentUser.id}:${workspaceId}` : null;
  const isImpersonating = Boolean(currentUser && workspaceUser && workspaceUser.id !== currentUser.id);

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
      rawDispatch({ type: "loadRemote", data: next });
      // Check if we had a pending deep-link jump from a notification after switching workspace
      if (pendingJumpRef.current) {
        const target = pendingJumpRef.current;
        pendingJumpRef.current = null;
        window.setTimeout(() => {
          setHighlightedTaskId(target.taskId);
          window.setTimeout(() => setHighlightedTaskId(null), 2200);
          if (target.day && next.tasks?.some((t) => t.id === target.taskId)) {
            setPlanDrawer({ open: true, taskId: target.taskId, day: target.day });
          } else {
            const found = next.tasks?.find((t) => t.id === target.taskId);
            if (found) setTaskDrawer({ open: true, mode: "edit", task: found });
          }
        }, 120);
      }
    },
    onBackup: (snapshot, reason) => {
      if (!backupOwner) return;
      saveBackup(backupOwner, snapshot, reason);
      setBackupInfo(loadBackup(backupOwner));
    },
    onNotice: (message) => pushToast(message, "success")
  });

  const { markDirty } = sync;

  const dispatch = useCallback((action, { recordUndo = true } = {}) => {
    if (action.type !== "loadRemote") {
      if (recordUndo) {
        undoStackRef.current = [...undoStackRef.current.slice(-19), dataRef.current];
      }
      markDirty();
    }
    rawDispatch(action);
  }, [markDirty]);

  const handleUndo = useCallback(() => {
    if (!undoStackRef.current.length) return false;
    const previous = undoStackRef.current[undoStackRef.current.length - 1];
    undoStackRef.current = undoStackRef.current.slice(0, -1);
    markDirty();
    rawDispatch({ type: "replace", data: previous });
    pushToast("已撤销上一步操作", "success");
    return true;
  }, [markDirty, pushToast]);

  function recordBackup(snapshot, reason) {
    if (!backupOwner) return;
    saveBackup(backupOwner, snapshot, reason);
    setBackupInfo(loadBackup(backupOwner));
  }

  function askConfirm(config) {
    setConfirmState(config);
  }

  // ---- Auth & Auxiliary Data ----

  const activateUserSession = useCallback((user) => {
    setCurrentUser(user);
    setWorkspaceUser(user);
    setAuthStatus("authenticated");
  }, []);

  const refreshNotifications = useCallback(async () => {
    const result = await listNotifications();
    setNotifications(result.notifications);
    setUnreadNotifications(result.unreadCount);
    return result;
  }, []);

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

  const refreshProjects = useCallback(async () => {
    const list = await listProjects();
    setProjects(list);
    return list;
  }, []);

  const refreshAiStatus = useCallback(async () => {
    const status = await getAiStatus();
    setAiStatus(status);
    return status;
  }, []);

  const loadAuxiliaryData = useCallback(async (user, isActive = () => true) => {
    const userCanAccessTeam = user.role === "admin" || (user.deptRole === "manager" && Boolean(user.departmentId));
    const results = await Promise.allSettled([
      listMentionUsers(),
      listNotifications(),
      listDepartments(),
      listProjects(),
      getAiStatus(),
      userCanAccessTeam ? listAdminUsers() : Promise.resolve(null)
    ]);
    if (!isActive()) return;
    const [mentions, notifRes, deptRes, projRes, aiRes, admins] = results;
    if (mentions.status === "fulfilled") setMentionUsers(mentions.value);
    if (notifRes.status === "fulfilled") {
      setNotifications(notifRes.value.notifications);
      setUnreadNotifications(notifRes.value.unreadCount);
    }
    if (deptRes.status === "fulfilled") setDepartments(deptRes.value);
    if (projRes.status === "fulfilled") setProjects(projRes.value);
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
    setBackupInfo(backupOwner ? loadBackup(backupOwner) : null);
    undoStackRef.current = [];
  }, [backupOwner]);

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

  // Midnight auto-refresh for "today"
  useEffect(() => {
    let timer = null;
    function syncToday() {
      const next = dateKey(new Date());
      setTodayKey((prev) => {
        if (prev !== next) {
          setMobileDay((cur) => (cur === prev ? next : cur));
          return next;
        }
        return prev;
      });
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

  const days = useMemo(() => {
    const mon = getMonday(new Date(`${todayKey}T00:00:00`));
    mon.setDate(mon.getDate() + weekOffset * 7);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(mon);
      d.setDate(d.getDate() + i);
      return d;
    });
  }, [todayKey, weekOffset]);

  const weekStart = dateKey(days[0]);
  const weekEnd = dateKey(days[6]);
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

  // ---- Handlers ----

  async function handleLogin(username, password) {
    setLoginError("");
    setForcePwError("");
    setLoginBusy(true);
    try {
      const user = await login(username, password);
      activateUserSession(user);
      setView(preferences.homeView || "today");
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
            ? "新密码需至少 8 位，且同时包含大写字母、小写字母和数字"
            : code === "SAME_PASSWORD"
              ? "新密码不能与初始密码相同"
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
    if (currentUser) clearUserCaches(String(currentUser.id), { keepDirty: true });
    setCurrentUser(null);
    setWorkspaceUser(null);
    setAdminUsers([]);
    setMentionUsers([]);
    setDepartments([]);
    setProjects([]);
    setAiStatus(null);
    setNotifications([]);
    setUnreadNotifications(0);
    setShowNotifications(false);
    setTaskDrawer({ open: false, mode: "create", task: null });
    setPlanDrawer({ open: false, taskId: null, day: null });
    setCollabDrawer({ open: false, target: null });
    setAiModal({ open: false, tab: "capture" });
    setBackupInfo(null);
    setAuthStatus("anonymous");
    rawDispatch({ type: "loadRemote", data: defaultData() });
  }

  const switchWorkspaceUser = useCallback((user, { targetView = "week" } = {}) => {
    if (!user) return;
    if (user.id !== workspaceUser?.id) {
      setWorkspaceUser(user);
      setTaskDrawer({ open: false, mode: "create", task: null });
      setPlanDrawer({ open: false, taskId: null, day: null });
      pushToast(`已切换到 ${user.displayName || user.username} 的工作台`, "warning");
    }
    if (targetView) setView(targetView);
  }, [workspaceUser?.id, pushToast]);

  const handleOpenTask = useCallback((task) => {
    setTaskDrawer({ open: true, mode: "edit", task });
  }, []);

  const handleOpenPlanDrawer = useCallback((taskId, day) => {
    setPlanDrawer({ open: true, taskId, day });
  }, []);

  const handleToggleItemDone = useCallback((taskId, day, index) => {
    dispatch({ type: "toggleItemDone", taskId, day, index });
  }, [dispatch]);

  const handleQuickAddPlan = useCallback((taskId, day, title) => {
    dispatch({ type: "quickAddPlan", taskId, day, title });
    pushToast("计划已添加", "success", { onUndo: handleUndo });
  }, [dispatch, pushToast, handleUndo]);

  const handleDropMovePlan = useCallback((payload) => {
    dispatch({ type: "movePlanAcross", ...payload });
    pushToast(`已调整排期至 ${payload.toDay}`, "success", { onUndo: handleUndo });
  }, [dispatch, pushToast, handleUndo]);

  const handleDeferItemToDay = useCallback((taskId, day, index, targetDay, reason, opts = {}) => {
    dispatch({ type: "moveCellItem", taskId, day, index, targetDay, reason, visibleIndex: Boolean(opts.visibleIndex) });
    pushToast(`已移至 ${targetDay}`, "success", { onUndo: handleUndo });
  }, [dispatch, pushToast, handleUndo]);

  const handleCarryOverAll = useCallback((items, targetDay) => {
    dispatch({ type: "carryOverBatch", targetDay, lookbackDays: 7 });
    pushToast(`已将 ${items.length} 项未完成计划顺延到今天`, "success", { onUndo: handleUndo });
  }, [dispatch, pushToast, handleUndo]);

  const handleArchiveTask = useCallback((taskId) => {
    dispatch({ type: "archiveTask", id: taskId });
    setTaskDrawer({ open: false, mode: "create", task: null });
    pushToast("任务已完结归档", "success", { onUndo: handleUndo });
  }, [dispatch, pushToast, handleUndo]);

  const handleDeleteTask = useCallback((taskId) => {
    askConfirm({
      title: "删除任务",
      message: "任务本体和关联的全部每日计划都会被删除（可通过撤销恢复）。",
      confirmLabel: "确认删除",
      confirmTone: "danger",
      onConfirm: () => {
        dispatch({ type: "deleteTask", id: taskId });
        setTaskDrawer({ open: false, mode: "create", task: null });
        setConfirmState(null);
        pushToast("任务已删除", "warning", { onUndo: handleUndo });
      }
    });
  }, [dispatch, pushToast, handleUndo]);

  const handleLoadSample = useCallback(() => {
    const sample = createSampleWorkspaceTasks(todayKey);
    dispatch({ type: "replace", data: { ...dataRef.current, tasks: [...dataRef.current.tasks, ...sample] } });
    pushToast("已载入示例任务，试试在周历里拖拽或生成日报吧！");
  }, [todayKey, dispatch, pushToast]);

  // Deep-link from a notification: works seamlessly for BOTH admins AND regular members via CollabDetailDrawer!
  const handleJumpToNotification = useCallback((notification) => {
    setShowNotifications(false);
    const targetWorkspaceId = notification.workspaceUser?.id;
    const taskId = notification.sourceTaskId;
    const day = notification.sourceDay;

    // Own currently-open workspace -> open directly in local editor
    if (targetWorkspaceId && targetWorkspaceId === workspaceUser?.id && taskId) {
      const found = dataRef.current.tasks.find((t) => t.id === taskId);
      if (found) {
        if (day) {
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
          setTaskDrawer({ open: true, mode: "edit", task: found });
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
  }, [todayKey, workspaceUser?.id, pushToast]);

  const handleClaimCollabToToday = useCallback(({ task, owner, day }) => {
    const ownerName = owner?.displayName || owner?.username || "同事";
    const taskTitle = `[协作·${ownerName}] ${task.name}`;
    const existing = dataRef.current.tasks.find((t) => t.name === taskTitle);
    const planTitle = day
      ? `跟进 ${ownerName} 在 ${day} 提及的协作事项`
      : `协同处理：${task.name}`;
    if (existing) {
      dispatch({ type: "quickAddPlan", taskId: existing.id, day: todayKey, title: planTitle });
    } else {
      dispatch({
        type: "addTask",
        task: {
          name: taskTitle,
          category: dataRef.current.categories.includes(task.category) ? task.category : (dataRef.current.categories[0] || "日常任务"),
          projectId: task.projectId || null,
          priority: task.priority || "高",
          status: "进行中",
          responsible: "我",
          participants: owner?.username ? `@${owner.username}` : "",
          description: task.description || "",
          deadlineMode: task.deadlineMode || "none",
          deadlineDate: task.deadlineDate || "",
          deadlineText: task.deadlineText || "",
          dailyActions: {
            [todayKey]: [{ title: planTitle, content: "", done: false, status: "pending" }]
          }
        }
      });
    }
    setCollabDrawer({ open: false, target: null });
    setView("today");
    pushToast("已认领并加入你的今日排期", "success", { onUndo: handleUndo });
  }, [dispatch, todayKey, pushToast, handleUndo]);

  async function handleOpenNotifications() {
    setShowNotifications(true);
    try {
      const result = await refreshNotifications();
      if (result.unreadCount > 0) {
        await markNotificationsRead();
        await refreshNotifications();
      }
    } catch {
      pushToast("通知加载失败", "error");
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
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setShowCommandPalette((prev) => !prev);
        return;
      }
      if (mod && event.key.toLowerCase() === "j") {
        event.preventDefault();
        setAiModal((prev) => ({ open: !prev.open, tab: "capture" }));
        return;
      }
      const tag = document.activeElement?.tagName;
      const editing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable;
      if (mod && event.key.toLowerCase() === "z" && !event.shiftKey && !editing) {
        event.preventDefault();
        handleUndo();
        return;
      }
      if (editing || mod || event.altKey) return;
      if (taskDrawer.open || planDrawer.open || collabDrawer.open || aiModal.open || showNotifications || showCommandPalette || confirmState) return;

      const key = event.key.toLowerCase();
      if (key === "n") {
        event.preventDefault();
        setTaskDrawer({ open: true, mode: "create", task: null });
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
  }, [currentUser, mustChangePassword, view, todayKey, taskDrawer.open, planDrawer.open, collabDrawer.open, aiModal.open, showNotifications, showCommandPalette, confirmState, handleUndo]);

  // ---- Command Palette Items (Full Search: Active Tasks, Daily Plans, Archived Tasks, Projects, AI) ----
  const commandItems = useMemo(() => {
    if (!currentUser) return [];
    const list = [
      { id: "act-ai-capture", group: "AI 助手", label: "AI 一句话 / 语音智能建任务", sub: "⌘J", icon: <Icon.Sparkles size={15} />, action: () => setAiModal({ open: true, tab: "capture" }) },
      { id: "act-ai-meeting", group: "AI 助手", label: "AI 会议纪要 / 聊天提取行动项", icon: <Icon.Sparkles size={15} />, action: () => setAiModal({ open: true, tab: "meeting" }) },
      { id: "act-ai-today", group: "AI 助手", label: "AI 帮我排今天（今日聚焦建议）", icon: <Icon.Sparkles size={15} />, action: () => setAiModal({ open: true, tab: "today" }) },
      { id: "act-new", group: "快捷操作", label: "新建任务", sub: "N", icon: <Icon.Plus size={15} />, action: () => setTaskDrawer({ open: true, mode: "create", task: null }) },
      { id: "act-report", group: "快捷操作", label: "生成个人 / 部门 / 项目汇报", icon: <Icon.FileText size={15} />, action: () => setView("report") },
      { id: "act-today", group: "导航视图", label: "前往：今日聚焦", sub: "1", icon: <Icon.Target size={15} />, action: () => setView("today") },
      { id: "act-week", group: "导航视图", label: "前往：周历排期", sub: "2", icon: <Icon.Calendar size={15} />, action: () => setView("week") },
      { id: "act-tasks", group: "导航视图", label: "前往：全部任务", sub: "3", icon: <Icon.ListTodo size={15} />, action: () => setView("tasks") },
      { id: "act-projects", group: "导航视图", label: "前往：项目空间（跨部门协作）", sub: "4", icon: <Icon.Briefcase size={15} />, action: () => setView("projects") },
      ...(canAccessTeam ? [{ id: "act-team", group: "导航视图", label: "前往：团队总览", icon: <Icon.Users size={15} />, action: () => setView("team") }] : []),
      { id: "act-archive", group: "导航视图", label: "前往：已完结归档", icon: <Icon.Archive size={15} />, action: () => setView("archive") },
      { id: "act-settings", group: "导航视图", label: "打开：设置中心（钉钉 / AI / 时光机）", icon: <Icon.Settings size={15} />, action: () => setView("settings") },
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
        action: () => setView("projects")
      });
    });

    data.tasks.forEach((task) => {
      const planSnippet = Object.values(task.dailyActions || {})
        .flat()
        .map((i) => (typeof i === "string" ? i : `${i?.title || ""} ${i?.content || ""}`))
        .join(" ")
        .slice(0, 400);
      list.push({
        id: `task-${task.id}`,
        group: "跳转任务",
        label: task.name,
        sub: `${task.category} · ${task.status}${task.blocked ? " · 阻塞" : ""}`,
        keywords: `${task.responsible} ${task.participants} ${task.description || ""} ${planSnippet}`,
        icon: <Icon.ListTodo size={14} />,
        action: () => setTaskDrawer({ open: true, mode: "edit", task })
      });
    });

    data.archivedTasks.slice(0, 50).forEach((task) => {
      list.push({
        id: `arch-${task.id}`,
        group: "已归档历史",
        label: task.name,
        sub: `已归档 · ${task.category}`,
        keywords: `${task.responsible} ${task.participants}`,
        icon: <Icon.Archive size={14} />,
        action: () => setView("archive")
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
  }, [currentUser, canAccessTeam, projects, data.tasks, data.archivedTasks, adminUsers, preferences, switchWorkspaceUser]);

  // ---- Settings Handlers ----

  async function handleChangePassword(form) {
    const strength = checkStrongPassword(form.newPassword, form.currentPassword);
    if (!strength.minLength || !strength.hasUpper || !strength.hasLower || !strength.hasDigit) {
      pushToast("新密码需至少 8 位，且同时包含大写字母、小写字母和数字", "warning");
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
            ? "新密码需至少 8 位，且同时包含大写字母、小写字母和数字"
            : code === "SAME_PASSWORD"
              ? "新密码不能与当前密码相同"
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
    try {
      await updateAdminUser(user.id, { isActive: !user.isActive, role: user.role, adminLevel: user.adminLevel, displayName: user.displayName });
      await refreshAdminUsers();
      pushToast(user.isActive ? "账号已停用" : "账号已启用", "warning");
    } catch {
      pushToast("状态更新失败", "error");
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
    dispatch({
      type: "replace",
      data: {
        ...data,
        categories: data.categories.map((c) => (c === oldName ? newName : c)),
        tasks: data.tasks.map((t) => (t.category === oldName ? { ...t, category: newName } : t)),
        archivedTasks: data.archivedTasks.map((t) => (t.category === oldName ? { ...t, category: newName } : t))
      }
    });
    pushToast("分类已重命名");
    return true;
  }

  function handleRemoveCategory(category, targetCategory) {
    recordBackup(data, "删除分类前自动备份");
    dispatch({
      type: "replace",
      data: {
        ...data,
        categories: data.categories.filter((c) => c !== category),
        tasks: data.tasks.map((t) => (t.category === category ? { ...t, category: targetCategory } : t)),
        archivedTasks: data.archivedTasks.map((t) => (t.category === category ? { ...t, category: targetCategory } : t))
      }
    });
    if (filterCat === category) setFilterCat("全部");
    pushToast("分类已删除，原有任务已迁移", "warning", { onUndo: handleUndo });
  }

  async function handlePullFromCloud() {
    try {
      await sync.pullLatest();
      pushToast("已从服务端加载最新数据，本机版本已自动备份");
    } catch {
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

  function handleImportFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const imported = normalizeData(JSON.parse(e.target.result));
        recordBackup(data, "导入前自动备份");
        dispatch({ type: "replace", data: imported });
        pushToast("数据导入成功");
      } catch {
        pushToast("文件格式不正确或解析失败", "error");
      }
    };
    reader.readAsText(file);
    event.target.value = "";
  }

  function handleRestoreBackup() {
    const backup = loadBackup(backupOwner);
    if (!backup?.data) {
      pushToast("没有可恢复的本机备份", "warning");
      return;
    }
    askConfirm({
      title: "恢复本机备份",
      message: `将恢复 ${new Date(backup.savedAt).toLocaleString("zh-CN")} 保存的备份（${backup.reason}），当前数据会被替换。`,
      confirmLabel: "恢复备份",
      onConfirm: () => {
        dispatch({ type: "replace", data: backup.data });
        setConfirmState(null);
        pushToast("本机备份已恢复", "success", { onUndo: handleUndo });
      }
    });
  }

  function handleResetData() {
    askConfirm({
      title: "清空当前工作台",
      message: "所有活跃任务、归档记录和每日计划都会被清空。执行前系统会自动留存一份本机备份。",
      confirmLabel: "确认清空",
      confirmTone: "danger",
      onConfirm: () => {
        recordBackup(data, "重置前自动备份");
        dispatch({ type: "replace", data: defaultData() });
        setConfirmState(null);
        pushToast("工作台已重置", "warning", { onUndo: handleUndo });
      }
    });
  }

  // ---- Auth Gates ----
  if (authStatus === "loading") return <LoadingScreen />;
  if (authStatus === "unavailable") return <ServiceUnavailableScreen onRetry={() => window.location.reload()} />;
  if (!currentUser) return <LoginView onSubmit={handleLogin} error={loginError} loading={loginBusy} />;
  if (mustChangePassword) {
    return (
      <ForcePasswordChangeView
        user={currentUser}
        loading={forcePwBusy}
        error={forcePwError}
        onSubmit={handleForcePasswordChange}
        onLogout={handleLogout}
      />
    );
  }

  const isWeChat = /MicroMessenger/i.test(navigator.userAgent);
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
            <span>正在查看与管理 <strong>{workspaceUser.displayName || workspaceUser.username}</strong> 的工作台</span>
          </div>
          <div className="context-banner-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setWorkspaceUser(currentUser)}>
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
      isSuperAdmin={isSuperAdmin}
      canCreateProject={canAccessTeam}
      projects={projects}
      mentionUsers={mentionUsers}
      todayKey={todayKey}
      weekStart={weekStart}
      weekEnd={weekEnd}
      boardRefreshKey={projectBoardRefreshKey}
      categories={data.categories}
      onRefreshProjects={refreshProjects}
      onOwnWorkspaceMutated={() => {
        if (workspaceUser?.id === currentUser?.id) {
          sync.pullLatest().catch(() => {});
        }
      }}
      onOpenCollabTask={(target) => setCollabDrawer({ open: true, target })}
      onOpenOwnTask={(taskId) => {
        const found = data.tasks.find((t) => t.id === taskId);
        if (found) setTaskDrawer({ open: true, mode: "edit", task: found });
      }}
      onGoToProjectReport={(projectId) => {
        setReportTarget({ scope: "project", projectId });
        setView("report");
      }}
      onAskConfirm={(cfg) => askConfirm({ ...cfg, onConfirm: async () => { await cfg.onConfirm?.(); setConfirmState(null); } })}
      onToast={pushToast}
    />
  );

  const renderReport = () => (
    <ReportView
      data={data}
      todayKey={todayKey}
      authorName={workspaceUser?.displayName || workspaceUser?.username}
      canAccessTeam={canAccessTeam}
      isSuperAdmin={isSuperAdmin}
      departments={departments}
      projects={projects}
      initialScope={reportTarget.scope}
      initialDepartmentId={reportTarget.departmentId}
      initialProjectId={reportTarget.projectId}
      onToast={pushToast}
    />
  );

  const renderTeam = () => (
    <TeamView
      todayKey={todayKey}
      weekStart={weekStart}
      weekEnd={weekEnd}
      currentUser={currentUser}
      isSuperAdmin={isSuperAdmin}
      departments={departments}
      onSelectWorkspace={(user) => switchWorkspaceUser(user, { targetView: "today" })}
      onGoToDepartmentReport={(deptId) => {
        setReportTarget({ scope: "department", departmentId: deptId || null, projectId: null });
        setView("report");
      }}
      onToast={pushToast}
    />
  );

  const renderArchive = () => (
    <ArchiveView
      archivedTasks={data.archivedTasks}
      categories={data.categories}
      onRestore={(id) => {
        dispatch({ type: "restoreTask", id });
        pushToast("任务已恢复为进行中", "success", { onUndo: handleUndo });
      }}
      onDuplicate={(task) => {
        const copy = normalizeTask({ ...task, id: genId(), status: "待启动", archivedAt: undefined }, data.categories);
        dispatch({ type: "replace", data: { ...data, tasks: [...data.tasks, copy] } });
        pushToast("已复制为新任务");
      }}
      onDelete={(id) => askConfirm({
        title: "删除归档记录",
        message: "这条归档任务将被永久删除（可通过撤销恢复）。",
        confirmLabel: "确认删除",
        confirmTone: "danger",
        onConfirm: () => {
          dispatch({ type: "deleteArchivedTask", id });
          setConfirmState(null);
          pushToast("归档任务已删除", "warning", { onUndo: handleUndo });
        }
      })}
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
      sync={sync}
      backupInfo={backupInfo}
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
      onHistoryRestored={() => {
        sync.pullLatest().catch(() => {});
      }}
      onPullFromCloud={handlePullFromCloud}
      onExportData={handleExportData}
      onImportFile={handleImportFile}
      onRestoreBackup={handleRestoreBackup}
      onResetData={handleResetData}
      onAskConfirm={(cfg) => askConfirm({ ...cfg, onConfirm: async () => { await cfg.onConfirm?.(); setConfirmState(null); } })}
      onToast={pushToast}
      onLogout={handleLogout}
    />
  );

  const viewTitles = {
    today: { title: "今日聚焦", sub: `${todayKey} · 随手记、当日推进与协同提醒` },
    week: { title: "周历排期", sub: `${fmtDate(days[0])} - ${fmtDate(days[6])}` },
    tasks: { title: "全部任务", sub: `共 ${data.tasks.length} 项活跃任务` },
    projects: { title: "项目空间", sub: `已加入 ${projects.length} 个跨部门隔离项目组` },
    report: { title: "工作汇报", sub: "日报 / 周报 / 月报 · 个人、部门与项目汇总 · AI 润色与钉钉直推" },
    team: { title: "团队总览", sub: isSuperAdmin ? "全公司成员负荷、阻塞与风险穿透" : `${currentUser.departmentName || "本部门"}成员负荷与进展` },
    archive: { title: "已完结归档", sub: `共 ${data.archivedTasks.length} 项历史归档` },
    settings: { title: "设置中心", sub: "组织架构、钉钉推送、AI 助手与云端时光机" }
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
          adminUsers={adminUsers}
          projects={projects}
          view={view}
          setView={setView}
          data={data}
          filteredTasks={filteredTasks}
          todayKey={todayKey}
          mobileDay={mobileDay}
          setMobileDay={setMobileDay}
          filterCat={filterCat}
          setFilterCat={setFilterCat}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          sync={sync}
          unreadNotifications={unreadNotifications}
          onOpenNotifications={handleOpenNotifications}
          onOpenAiAssistant={() => setAiModal({ open: true, tab: "capture" })}
          onOpenCreateTask={() => setTaskDrawer({ open: true, mode: "create", task: null })}
          onOpenTask={handleOpenTask}
          onOpenPlanDrawer={handleOpenPlanDrawer}
          onToggleItemDone={handleToggleItemDone}
          onQuickAddPlan={handleQuickAddPlan}
          onCarryOverAll={handleCarryOverAll}
          onSwitchWorkspace={(u) => switchWorkspaceUser(u, { targetView: "today" })}
          onLoadSample={handleLoadSample}
          renderProjects={renderProjects}
          renderReport={renderReport}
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
                  <div className="brand-sub">部门协作工作台</div>
                </div>
              ) : null}
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                title={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
                aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
                onClick={() => setSidebarCollapsed((v) => !v)}
              >
                <Icon.PanelLeft size={15} />
              </button>
            </div>

            <button
              type="button"
              className="cmd-trigger"
              title="搜索或快捷命令 (Ctrl/⌘ + K)"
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
              <button type="button" className={`nav-item ${view === "today" ? "active" : ""}`} title="今日聚焦 (1)" onClick={() => setView("today")}>
                <Icon.Target size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">今日聚焦</span>
                    {todayPendingCount > 0 ? <span className="nav-badge tabular">{todayPendingCount}</span> : null}
                  </>
                ) : null}
              </button>

              <button type="button" className={`nav-item ${view === "week" ? "active" : ""}`} title="周历排期 (2)" onClick={() => setView("week")}>
                <Icon.Calendar size={16} />
                {!sidebarCollapsed ? <span className="nav-item-label">周历排期</span> : null}
              </button>

              <button type="button" className={`nav-item ${view === "tasks" ? "active" : ""}`} title="全部任务 (3)" onClick={() => setView("tasks")}>
                <Icon.ListTodo size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">全部任务</span>
                    <span className="nav-badge tabular">{data.tasks.length}</span>
                  </>
                ) : null}
              </button>

              <button type="button" className={`nav-item ${view === "projects" ? "active" : ""}`} title="项目空间 (4)" onClick={() => setView("projects")}>
                <Icon.Briefcase size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">项目空间</span>
                    {projects.length > 0 ? <span className="nav-badge tabular">{projects.length}</span> : null}
                  </>
                ) : null}
              </button>

              <button type="button" className={`nav-item ${view === "report" ? "active" : ""}`} title="工作汇报：日报 / 周报 / 月报 (5)" onClick={() => { setReportTarget({ scope: "personal", projectId: null }); setView("report"); }}>
                <Icon.FileText size={16} />
                {!sidebarCollapsed ? <span className="nav-item-label">工作汇报</span> : null}
              </button>

              {canAccessTeam ? (
                <button type="button" className={`nav-item ${view === "team" ? "active" : ""}`} title="团队总览" onClick={() => setView("team")}>
                  <Icon.Users size={16} />
                  {!sidebarCollapsed ? <span className="nav-item-label">团队总览</span> : null}
                </button>
              ) : null}
            </div>

            {!sidebarCollapsed ? <div className="nav-section-label">工作空间</div> : <div style={{ height: 12 }} />}

            <div className="nav-group">
              <button type="button" className={`nav-item ${view === "archive" ? "active" : ""}`} title="已完结归档" onClick={() => setView("archive")}>
                <Icon.Archive size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">已完结归档</span>
                    {data.archivedTasks.length > 0 ? <span className="nav-badge tabular">{data.archivedTasks.length}</span> : null}
                  </>
                ) : null}
              </button>

              <button type="button" className="nav-item" title="通知中心" onClick={handleOpenNotifications}>
                <Icon.Bell size={16} />
                {!sidebarCollapsed ? (
                  <>
                    <span className="nav-item-label">通知中心</span>
                    {unreadNotifications > 0 ? <span className="nav-badge alert tabular">{unreadNotifications > 99 ? "99+" : unreadNotifications}</span> : null}
                  </>
                ) : null}
              </button>

              <button type="button" className={`nav-item ${view === "settings" ? "active" : ""}`} title="设置中心" onClick={() => setView("settings")}>
                <Icon.Settings size={16} />
                {!sidebarCollapsed ? <span className="nav-item-label">设置中心</span> : null}
              </button>
            </div>

            <div className="sidebar-spacer" />

            <div className="sidebar-footer">
              <button
                type="button"
                className={`sync-chip ${sync.status === "error" ? "clickable" : ""}`}
                title={sync.errorMessage || syncMeta[1]}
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
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" title="退出登录" aria-label="退出登录" onClick={handleLogout}>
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

                {canAccessTeam && adminUsers.length > 0 && view !== "team" && view !== "projects" ? (
                  <CustomSelect
                    variant="compact"
                    value={workspaceUser?.id ? String(workspaceUser.id) : ""}
                    onChange={(val) => switchWorkspaceUser(adminUsers.find((u) => u.id === Number(val)), { targetView: null })}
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
                  className="btn btn-ai"
                  title="唤起 AI 工作台助手 (Ctrl/⌘ + J)"
                  onClick={() => setAiModal({ open: true, tab: "capture" })}
                >
                  <Icon.Sparkles size={14} /> AI 助手
                </button>

                <button type="button" className="btn btn-ghost btn-icon notif-btn" title="通知中心" aria-label="通知中心" onClick={handleOpenNotifications}>
                  <Icon.Bell size={17} />
                  {unreadNotifications > 0 ? <span className="notif-dot" /> : null}
                </button>

                <button type="button" className="btn btn-primary" onClick={() => setTaskDrawer({ open: true, mode: "create", task: null })}>
                  <Icon.Plus size={15} /> 新建任务
                </button>
              </div>
            </header>

            {view === "today" ? (
              <TodayView
                user={currentUser}
                workspaceUser={workspaceUser}
                tasks={data.tasks}
                inbox={data.inbox}
                categoryColors={data.categoryColors}
                projects={projects}
                mentionUsers={mentionUsers}
                todayKey={todayKey}
                notifications={notifications}
                onToggleItemDone={handleToggleItemDone}
                onQuickAddPlan={handleQuickAddPlan}
                onAddInboxItem={(text, day) => {
                  dispatch({ type: "addInboxItem", text, day });
                  pushToast("已记入随手记", "success", { onUndo: handleUndo });
                }}
                onToggleInboxItem={(id) => dispatch({ type: "toggleInboxItem", id })}
                onDeleteInboxItem={(id) => {
                  dispatch({ type: "deleteInboxItem", id });
                  pushToast("已删除随手记", "warning", { onUndo: handleUndo });
                }}
                onConvertInboxToTask={(item) => {
                  dispatch({ type: "convertInboxToTask", id: item.id, day: todayKey });
                  pushToast("已升级为正式任务并加入今日计划", "success", { onUndo: handleUndo });
                }}
                onDeferItemToDay={handleDeferItemToDay}
                onCarryOverAll={handleCarryOverAll}
                onOpenTask={handleOpenTask}
                onOpenPlanDrawer={handleOpenPlanDrawer}
                onCreateTask={() => setTaskDrawer({ open: true, mode: "create", task: null })}
                onLoadSample={handleLoadSample}
                onJumpToNotification={handleJumpToNotification}
                onCompleteNotification={handleCompleteNotification}
                onGoToReport={() => { setReportTarget({ scope: "personal", projectId: null }); setView("report"); }}
                onOpenAiAssistant={(tab) => setAiModal({ open: true, tab: tab || "capture" })}
              />
            ) : null}

            {view === "week" ? (
              <WeekView
                categories={data.categories}
                categoryColors={data.categoryColors}
                projects={projects}
                mentionUsers={mentionUsers}
                currentUser={currentUser}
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
                onOpenPlanDrawer={handleOpenPlanDrawer}
                onToggleItemDone={handleToggleItemDone}
                onQuickAddPlan={handleQuickAddPlan}
                onDropMovePlan={handleDropMovePlan}
                onCreateTask={() => setTaskDrawer({ open: true, mode: "create", task: null })}
                onLoadSample={handleLoadSample}
              />
            ) : null}

            {view === "tasks" ? (
              <TasksView
                categories={data.categories}
                categoryColors={data.categoryColors}
                projects={projects}
                filteredTasks={filteredTasks}
                todayKey={todayKey}
                weekStart={weekStart}
                weekEnd={weekEnd}
                filterCat={filterCat}
                setFilterCat={setFilterCat}
                onOpenTask={handleOpenTask}
                onOpenPlanDrawer={handleOpenPlanDrawer}
                onQuickUpdateTask={(updated) => dispatch({ type: "updateTask", task: updated })}
                onArchiveTask={handleArchiveTask}
                onCreateTask={() => setTaskDrawer({ open: true, mode: "create", task: null })}
              />
            ) : null}

            {view === "projects" ? renderProjects() : null}
            {view === "report" ? renderReport() : null}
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
        initialTask={taskDrawer.task}
        workspaceUserId={workspaceUser?.id}
        todayKey={todayKey}
        categories={data.categories}
        categoryColors={data.categoryColors}
        projects={projects}
        mentionUsers={mentionUsers}
        currentUser={currentUser}
        onClose={() => setTaskDrawer({ open: false, mode: "create", task: null })}
        onSave={(draft) => {
          if (taskDrawer.mode === "edit") {
            dispatch({ type: "updateTask", task: draft });
            pushToast("任务已更新");
          } else {
            dispatch({ type: "addTask", task: draft });
            pushToast("任务已创建", "success", { onUndo: handleUndo });
          }
          setTaskDrawer({ open: false, mode: "create", task: null });
        }}
        onArchive={handleArchiveTask}
        onDelete={handleDeleteTask}
        onCompleteMentionTask={handleCompleteMentionTask}
        onOpenPlanDay={(taskId, day) => {
          setTaskDrawer({ open: false, mode: "create", task: null });
          setPlanDrawer({ open: true, taskId, day });
        }}
        onApplyBreakdownPlans={(taskId, dailyPlans) => {
          dispatch({
            type: "applyDailyPlansBatch",
            entries: dailyPlans.map((p) => ({ taskId, day: p.day, title: p.title, content: p.content || "" }))
          });
          pushToast(`已将 ${dailyPlans.length} 天拆解计划排入周历`, "success", { onUndo: handleUndo });
        }}
        onToast={pushToast}
      />

      <CollabDetailDrawer
        open={collabDrawer.open}
        target={collabDrawer.target}
        todayKey={todayKey}
        mentionUsers={mentionUsers}
        currentUser={currentUser}
        projects={projects}
        onClose={() => setCollabDrawer({ open: false, target: null })}
        onClaimToMyToday={handleClaimCollabToToday}
        onCompleteNotification={handleCompleteNotification}
        onOpenOwnerWorkspace={(owner, task, day) => {
          setCollabDrawer({ open: false, target: null });
          const targetUser = adminUsers.find((u) => u.id === owner.id) || owner;
          pendingJumpRef.current = { taskId: task.id, day };
          setWorkspaceUser(targetUser);
          setView("week");
        }}
        onTaskMutated={({ workspaceUserId }) => {
          setProjectBoardRefreshKey((k) => k + 1);
          if (workspaceUserId && workspaceUser?.id === workspaceUserId) {
            sync.pullLatest().catch(() => {});
          }
        }}
        onToast={pushToast}
      />

      <AiAssistantModal
        open={aiModal.open}
        initialTab={aiModal.tab}
        aiStatus={aiStatus}
        todayKey={todayKey}
        categories={data.categories}
        projects={projects.filter((p) => p.status === "active")}
        tasks={data.tasks}
        mentionUsers={mentionUsers}
        currentUser={currentUser}
        onClose={() => setAiModal({ open: false, tab: "capture" })}
        onImportTasks={(parsedTasks) => {
          dispatch({ type: "addTasksBatch", tasks: parsedTasks });
          refreshAiStatus().catch(() => {});
          pushToast(`已智能创建 ${parsedTasks.length} 项任务并写入排期`, "success", { onUndo: handleUndo });
        }}
        onApplyTodayPlans={(recs, day) => {
          dispatch({
            type: "applyDailyPlansBatch",
            entries: recs.map((r) => ({ taskId: r.taskId, day, title: r.planTitle, content: r.reason ? `AI 建议：${r.reason}` : "" }))
          });
          refreshAiStatus().catch(() => {});
          setView("today");
          pushToast(`已将 ${recs.length} 项聚焦行动排入今日计划`, "success", { onUndo: handleUndo });
        }}
        onToast={pushToast}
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
        onSave={(taskId, day, validItems) => {
          dispatch({ type: "saveCellItems", taskId, day, items: validItems });
          setPlanDrawer({ open: false, taskId: null, day: null });
          pushToast(validItems.length ? "计划已保存" : "当日计划已清空", "success", { onUndo: handleUndo });
        }}
        onClear={(taskId, day) => {
          dispatch({ type: "saveCellItems", taskId, day, items: [] });
          setPlanDrawer({ open: false, taskId: null, day: null });
          pushToast("当日计划已清空", "warning", { onUndo: handleUndo });
        }}
        onMoveItem={(movePayload) => {
          dispatch({ type: "moveCellItem", ...movePayload });
          pushToast(`已移至 ${movePayload.targetDay}`, "success", { onUndo: handleUndo });
        }}
        onCompleteMentionPlan={handleCompleteMentionPlan}
      />

      <NotificationsDrawer
        open={showNotifications}
        notifications={notifications}
        unreadCount={unreadNotifications}
        onClose={() => setShowNotifications(false)}
        onMarkAllRead={async () => {
          await markNotificationsRead();
          await refreshNotifications();
          pushToast("已全部标为已读");
        }}
        onCompleteNotification={handleCompleteNotification}
        onJumpToNotification={handleJumpToNotification}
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
    </>
  );
}

createRoot(document.getElementById("app")).render(<App />);
