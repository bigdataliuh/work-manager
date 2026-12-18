import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  clearUserCaches,
  createEmptyPlanItem,
  createEmptyTask,
  dateKey,
  dayLabel,
  defaultData,
  fmtDate,
  formatDateInput,
  formatDeadline,
  getCellItems,
  getMonday,
  loadBackup,
  normalizeData,
  normalizePlanItems,
  normalizeTask,
  purgeLegacyStorage,
  saveBackup,
  sortTasks,
  updateTimestamp,
  catColor,
  genId
} from "./data.js";
import {
  changePassword,
  completeMentionPlan,
  completeMentionTask,
  completeNotification,
  createAdminUser,
  deleteAdminUser,
  getCurrentUser,
  listAdminUsers,
  listMentionUsers,
  listNotifications,
  login,
  logout,
  markNotificationsRead,
  resetAdminUserPassword,
  updateAdminUser
} from "./sync.js";
import { useWorkspaceSync } from "./useWorkspaceSync.js";
import { DesktopTaskRow } from "./DesktopTaskRow.jsx";
import { ConfirmDialog, MentionPicker, Modal, MobileView, TaskForm, ToastStack } from "./components.jsx";

function dataReducer(state, action) {
  switch (action.type) {
    case "loadRemote":
      // Data coming from the server or local cache: keep its timestamp, it is not a local edit.
      return normalizeData(action.data);

    case "replace":
      return updateTimestamp(normalizeData(action.data));

    case "addTask":
      return updateTimestamp({
        ...state,
        tasks: [...state.tasks, normalizeTask({ ...action.task, id: genId(), dailyActions: {} }, state.categories)]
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
      const normalizedItems = normalizePlanItems(action.items);
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.taskId) return task;
          const nextDailyActions = { ...task.dailyActions };
          if (normalizedItems.length) nextDailyActions[action.day] = normalizedItems;
          else delete nextDailyActions[action.day];
          return { ...task, dailyActions: nextDailyActions };
        })
      });
    }

    case "toggleItemDone":
      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.taskId) return task;
          const allItems = getCellItems(task, action.day, { includeCanceled: true });
          const visibleIndexes = allItems
            ?.map((item, index) => (item.status === "canceled" ? -1 : index))
            .filter((index) => index >= 0);
          const targetIndex = visibleIndexes?.[action.index];
          if (!allItems || targetIndex === undefined) return task;
          const nextItems = allItems.map((item, index) => {
            if (index !== targetIndex) return item;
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
      const targetDay = action.targetDay || getNextDayKey(action.day);
      if (!targetDay) return state;

      return updateTimestamp({
        ...state,
        tasks: state.tasks.map((task) => {
          if (task.id !== action.taskId) return task;
          const items = action.items || getCellItems(task, action.day, { includeCanceled: true });
          if (!items || !items[action.index]) return task;

          const itemToMove = {
            ...items[action.index],
            done: false,
            status: "pending",
            handledAt: new Date().toISOString(),
            handledReason: action.reason || "deferred",
            deferredFrom: action.day
          };
          const remainingItems = items.filter((_, index) => index !== action.index);
          const targetDayItems = getCellItems(task, targetDay, { includeCanceled: true }) || [];
          const nextDailyActions = {
            ...task.dailyActions,
            [targetDay]: [...targetDayItems, itemToMove]
          };

          if (remainingItems.length) nextDailyActions[action.day] = remainingItems;
          else delete nextDailyActions[action.day];

          return { ...task, dailyActions: nextDailyActions };
        })
      });
    }

    default:
      return state;
  }
}

function getNextDayKey(day) {
  const date = new Date(`${day}T00:00:00`);
  if (Number.isNaN(date.getTime())) return "";
  date.setDate(date.getDate() + 1);
  return dateKey(date);
}

function makeEditorItem(item = null) {
  return { ...(item || createEmptyPlanItem()), _editorKey: genId() };
}

function withEditorKeys(items) {
  return items?.length ? items.map((item) => makeEditorItem(item)) : [makeEditorItem()];
}

function createToast(message, type = "success") {
  return { id: genId(), message, type };
}

function App() {
  const [data, rawDispatch] = useReducer(dataReducer, undefined, defaultData);
  const [weekOffset, setWeekOffset] = useState(0);
  const [filterCat, setFilterCat] = useState("全部");
  const [desktopVisibility, setDesktopVisibility] = useState("active");
  const [showAdd, setShowAdd] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [archiveQuery, setArchiveQuery] = useState("");
  const [archiveCategory, setArchiveCategory] = useState("全部");
  const [archiveSort, setArchiveSort] = useState("latest");
  const [archiveDetailTask, setArchiveDetailTask] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [editTask, setEditTask] = useState(null);
  const [editCell, setEditCell] = useState(null);
  const [cellItems, setCellItems] = useState(() => [makeEditorItem()]);
  const [expandedCell, setExpandedCell] = useState(null);
  const [newTask, setNewTask] = useState(() => createEmptyTask());
  const [searchQuery, setSearchQuery] = useState("");
  const [isMobile, setIsMobile] = useState(() => window.innerWidth <= 768);
  const [todayKey, setTodayKey] = useState(() => dateKey(new Date()));
  const [mobileDay, setMobileDay] = useState(() => dateKey(new Date()));
  const [toasts, setToasts] = useState([]);
  const [confirmState, setConfirmState] = useState(null);
  const [backupInfo, setBackupInfo] = useState(null);
  const [collapsedCategories, setCollapsedCategories] = useState({});
  const [authStatus, setAuthStatus] = useState("loading");
  const [currentUser, setCurrentUser] = useState(null);
  const [workspaceUser, setWorkspaceUser] = useState(null);
  const [loginForm, setLoginForm] = useState({ username: "", password: "" });
  const [loginError, setLoginError] = useState("");
  const [passwordForm, setPasswordForm] = useState({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [adminUsers, setAdminUsers] = useState([]);
  const [adminUserForm, setAdminUserForm] = useState({ username: "", displayName: "", password: "", role: "user", adminLevel: 3 });
  const [mentionUsers, setMentionUsers] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [showNotifications, setShowNotifications] = useState(false);
  const fileRef = useRef(null);
  const todayColRef = useRef(null);
  const editCellInitialRef = useRef("");

  const workspaceId = workspaceUser ? String(workspaceUser.id) : null;
  const backupOwner = currentUser && workspaceId ? `${currentUser.id}:${workspaceId}` : null;

  const sync = useWorkspaceSync({
    userId: currentUser ? String(currentUser.id) : null,
    workspaceId,
    data,
    loadRemote: (next) => rawDispatch({ type: "loadRemote", data: next }),
    onBackup: (snapshot, reason) => {
      if (!backupOwner) return;
      saveBackup(backupOwner, snapshot, reason);
      setBackupInfo(loadBackup(backupOwner));
    },
    onNotice: (message) => pushToast(message, "success")
  });

  const pushToast = useCallback((message, type = "success") => {
    const toast = createToast(message, type);
    setToasts((current) => [...current.slice(-4), toast]);
    window.setTimeout(() => setToasts((current) => current.filter((item) => item.id !== toast.id)), 3200);
  }, []);

  const { markDirty } = sync;

  // Every action except loading remote data is a local edit that must be synced.
  const dispatch = useCallback((action) => {
    if (action.type !== "loadRemote") markDirty();
    rawDispatch(action);
  }, [markDirty]);

  const handleOpenEditTask = useCallback((task) => {
    setEditTask({ ...task });
  }, []);

  const handleToggleItemDone = useCallback((taskId, day, index) => {
    dispatch({ type: "toggleItemDone", taskId, day, index });
  }, [dispatch]);

  const handleOpenCellEditor = useCallback((taskId, day, items) => {
    const initial = withEditorKeys(items);
    editCellInitialRef.current = JSON.stringify(normalizePlanItems(initial));
    setEditCell({ taskId, day });
    setCellItems(initial);
  }, []);

  const handleToggleExpand = useCallback((taskId, day) => {
    setExpandedCell(taskId && day ? { taskId, day } : null);
  }, []);

  function applyStateUpdate(updater) {
    dispatch({ type: "replace", data: updater(data) });
  }

  function recordBackup(snapshot, reason) {
    if (!backupOwner) return;
    saveBackup(backupOwner, snapshot, reason);
    setBackupInfo(loadBackup(backupOwner));
  }

  function backupAndApply(reason, updater) {
    recordBackup(data, reason);
    applyStateUpdate(updater);
  }

  const isAdmin = currentUser?.role === "admin";
  const isSuperAdmin = currentUser?.role === "admin" && currentUser?.username === "admin";

  async function refreshMentionUsers() {
    const users = await listMentionUsers();
    setMentionUsers(users);
    return users;
  }

  async function refreshNotifications() {
    const result = await listNotifications();
    setNotifications(result.notifications);
    setUnreadNotifications(result.unreadCount);
    return result;
  }

  async function refreshAdminUsers() {
    if (!isAdmin) return [];
    const users = await listAdminUsers();
    setAdminUsers(users);
    setWorkspaceUser((current) => {
      if (!current) return current;
      return users.find((user) => user.id === current.id) || current;
    });
    return users;
  }

  const activateUserSession = useCallback((user) => {
    setCurrentUser(user);
    setWorkspaceUser(user);
    setAuthStatus("authenticated");
  }, []);

  const loadAuxiliaryData = useCallback(async (user, isActive = () => true) => {
    const results = await Promise.allSettled([
      listMentionUsers(),
      listNotifications(),
      user.role === "admin" ? listAdminUsers() : Promise.resolve(null)
    ]);
    if (!isActive()) return;
    const [mentions, notificationResult, admins] = results;
    if (mentions.status === "fulfilled") setMentionUsers(mentions.value);
    if (notificationResult.status === "fulfilled") {
      setNotifications(notificationResult.value.notifications);
      setUnreadNotifications(notificationResult.value.unreadCount);
    }
    if (admins.status === "fulfilled" && admins.value) setAdminUsers(admins.value);
    if (results.some((result) => result.status === "rejected")) {
      results.filter((result) => result.status === "rejected").forEach((result) => console.error(result.reason));
      pushToast("部分数据加载失败，可稍后刷新重试", "warning");
    }
  }, [pushToast]);

  async function handleLogin(event) {
    event.preventDefault();
    setLoginError("");
    setAuthStatus("loading");

    let user;
    try {
      user = await login(loginForm.username, loginForm.password);
    } catch (error) {
      console.error(error);
      setAuthStatus("anonymous");
      setLoginError(
        error?.status === 401
          ? "账号或密码不正确"
          : error?.status === 429
            ? "尝试次数过多，请 15 分钟后再试"
            : "登录失败，请检查网络后重试"
      );
      return;
    }

    activateUserSession(user);
    setLoginForm({ username: "", password: "" });
    await loadAuxiliaryData(user);
  }

  async function handleLogout() {
    const synced = await sync.flushNow();
    if (!synced) {
      pushToast("还有未同步的修改，已保存在本机，下次登录会自动同步", "warning");
    }

    try {
      await logout();
    } catch (error) {
      console.error(error);
    }

    if (currentUser) clearUserCaches(String(currentUser.id), { keepDirty: true });
    setCurrentUser(null);
    setWorkspaceUser(null);
    setAdminUsers([]);
    setMentionUsers([]);
    setNotifications([]);
    setUnreadNotifications(0);
    setShowNotifications(false);
    setShowSettings(false);
    setBackupInfo(null);
    setAuthStatus("anonymous");
    rawDispatch({ type: "loadRemote", data: defaultData() });
  }

  function switchWorkspaceUser(user) {
    if (!user || user.id === workspaceUser?.id) return;
    setWorkspaceUser(user);
    setShowArchive(false);
    setShowAdd(false);
    setEditTask(null);
    setEditCell(null);
    setExpandedCell(null);
    pushToast(`已切换到 ${user.displayName || user.username} 的工作台`, "warning");
  }

  async function handleChangePassword(event) {
    event.preventDefault();
    if (passwordForm.newPassword.length < 8) {
      pushToast("新密码至少 8 位", "warning");
      return;
    }
    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      pushToast("两次输入的新密码不一致", "warning");
      return;
    }
    try {
      await changePassword(passwordForm.currentPassword, passwordForm.newPassword);
      setPasswordForm({ currentPassword: "", newPassword: "", confirmPassword: "" });
      pushToast("密码已修改，其他设备上的登录已失效");
    } catch (error) {
      console.error(error);
      pushToast(error?.payload?.code === "INVALID_CURRENT_PASSWORD" ? "当前密码不正确" : error.message || "密码修改失败", "error");
    }
  }

  async function handleCreateAdminUser(event) {
    event.preventDefault();
    try {
      await createAdminUser(isSuperAdmin ? adminUserForm : { ...adminUserForm, role: "user", adminLevel: undefined });
      setAdminUserForm({ username: "", displayName: "", password: "", role: "user", adminLevel: 3 });
      await refreshAdminUsers();
      pushToast("账号已创建");
    } catch (error) {
      console.error(error);
      pushToast(error.message || "账号创建失败", "error");
    }
  }

  async function handleToggleUserActive(user) {
    if (user.id === currentUser?.id) {
      pushToast("不能停用当前登录账号", "warning");
      return;
    }
    if (!canManageListedUser(user)) {
      pushToast("不能管理该管理员账号", "warning");
      return;
    }

    try {
      await updateAdminUser(user.id, { isActive: !user.isActive, role: user.role, adminLevel: user.adminLevel, displayName: user.displayName });
      await refreshAdminUsers();
      pushToast(user.isActive ? "账号已停用" : "账号已启用", "warning");
    } catch (error) {
      console.error(error);
      pushToast("账号状态更新失败", "error");
    }
  }

  function handleDeleteAdminUser(user) {
    if (user.id === currentUser?.id) {
      pushToast("不能删除当前登录账号", "warning");
      return;
    }
    if (!canManageListedUser(user)) {
      pushToast("不能删除该管理员账号", "warning");
      return;
    }

    askConfirm({
      title: "删除账号",
      message: `确认删除 ${user.displayName || user.username}？该账号的工作台数据、登录会话和相关通知会一并删除。`,
      confirmLabel: "确认删除",
      confirmTone: "danger",
      onConfirm: async () => {
        try {
          await deleteAdminUser(user.id);
          const users = await refreshAdminUsers();
          await refreshMentionUsers();
          if (workspaceUser?.id === user.id) {
            switchWorkspaceUser(users.find((item) => item.id === currentUser?.id) || currentUser);
          }
          setConfirmState(null);
          pushToast("账号已删除", "warning");
        } catch (error) {
          console.error(error);
          setConfirmState(null);
          pushToast(error.message || "账号删除失败", "error");
        }
      }
    });
  }

  async function handleResetUserPassword(user) {
    if (!canManageListedUser(user)) {
      pushToast("不能重置该管理员账号密码", "warning");
      return;
    }

    const password = window.prompt(`输入 ${user.displayName || user.username} 的新密码，至少 8 位`);
    if (!password) return;

    try {
      await resetAdminUserPassword(user.id, password);
      await refreshAdminUsers();
      pushToast("密码已重置");
    } catch (error) {
      console.error(error);
      pushToast(error.message || "密码重置失败", "error");
    }
  }

  function canManageListedUser(user) {
    return isSuperAdmin || user.role !== "admin";
  }

  function adminRoleLabel(user) {
    if (user.role !== "admin") return "普通用户";
    if (!isSuperAdmin) return "管理员";
    const levelLabels = {
      1: "一级管理员",
      2: "二级管理员",
      3: "三级管理员"
    };
    return levelLabels[user.adminLevel] || "三级管理员";
  }

  function planItemStatusLabel(item) {
    if (item.status === "done" || item.done) return "已完成";
    if (item.status === "waiting") return "待跟进";
    if (item.status === "canceled") return "已取消";
    return "待办";
  }

  async function openNotifications() {
    setShowNotifications(true);
    try {
      const result = await refreshNotifications();
      if (result.unreadCount > 0) {
        await markNotificationsRead();
        await refreshNotifications();
      }
    } catch (error) {
      console.error(error);
      pushToast("通知加载失败", "error");
    }
  }

  async function handleCompleteNotification(notification) {
    try {
      await completeNotification(notification.id);
      await refreshNotifications();
      pushToast("已通知相关成员任务完成");
    } catch (error) {
      console.error(error);
      pushToast(error.message || "任务完成通知失败", "error");
    }
  }

  async function handleCompleteMentionTask(task) {
    try {
      const completedCount = await completeMentionTask(workspaceUser?.id || currentUser?.id, task.id);
      await refreshNotifications();
      pushToast(completedCount ? "已通知相关成员任务完成" : "没有找到可更新的@通知", completedCount ? "success" : "warning");
    } catch (error) {
      console.error(error);
      pushToast(error.message || "任务完成通知失败", "error");
    }
  }

  async function handleCompleteMentionPlan(index) {
    if (!editCell) return;
    try {
      const completedCount = await completeMentionPlan(workspaceUser?.id || currentUser?.id, editCell.taskId, editCell.day, index);
      await refreshNotifications();
      pushToast(completedCount ? "已通知相关成员任务完成" : "没有找到可更新的@通知", completedCount ? "success" : "warning");
    } catch (error) {
      console.error(error);
      pushToast(error.message || "任务完成通知失败", "error");
    }
  }

  useEffect(() => {
    let active = true;
    purgeLegacyStorage();

    getCurrentUser()
      .then(async (user) => {
        if (!active) return;
        activateUserSession(user);
        await loadAuxiliaryData(user, () => active);
      })
      .catch((error) => {
        if (active) {
          setAuthStatus(error?.status === 401 ? "anonymous" : "unavailable");
        }
      });

    return () => {
      active = false;
    };
  }, [activateUserSession, loadAuxiliaryData]);

  useEffect(() => {
    setBackupInfo(backupOwner ? loadBackup(backupOwner) : null);
  }, [backupOwner]);

  const currentUserId = currentUser?.id || null;

  useEffect(() => {
    if (!currentUserId) return undefined;
    const refreshIfVisible = () => {
      if (document.hidden) return;
      refreshNotifications().catch((error) => console.error(error));
    };
    const timer = window.setInterval(refreshIfVisible, 60000);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [currentUserId]);

  // Keep "today" accurate if the page stays open past midnight.
  useEffect(() => {
    let timer = null;
    function syncToday() {
      const next = dateKey(new Date());
      setTodayKey((prev) => {
        if (prev !== next) {
          setMobileDay((currentMobileDay) => (currentMobileDay === prev ? next : currentMobileDay));
          return next;
        }
        return prev;
      });
    }
    function scheduleNextMidnight() {
      const now = new Date();
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2);
      timer = window.setTimeout(() => {
        syncToday();
        scheduleNextMidnight();
      }, Math.max(1000, midnight.getTime() - now.getTime()));
    }
    scheduleNextMidnight();
    const onVisible = () => {
      if (!document.hidden) syncToday();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 768px)");
    const handleChange = () => setIsMobile(query.matches);
    handleChange();
    query.addEventListener("change", handleChange);
    return () => query.removeEventListener("change", handleChange);
  }, []);

  useEffect(() => {
    if (filterCat !== "全部" && !data.categories.includes(filterCat)) {
      setFilterCat("全部");
    }
  }, [data.categories, filterCat]);

  useEffect(() => {
    if (!data.categories.length) return;
    setNewTask((current) => (data.categories.includes(current.category) ? current : { ...current, category: data.categories[0] }));
    setEditTask((current) => (current && !data.categories.includes(current.category) ? { ...current, category: data.categories[0] } : current));
  }, [data.categories]);

  const days = useMemo(() => {
    const monday = getMonday(new Date(`${todayKey}T00:00:00`));
    monday.setDate(monday.getDate() + weekOffset * 7);
    return Array.from({ length: 7 }, (_, index) => {
      const date = new Date(monday);
      date.setDate(date.getDate() + index);
      return date;
    });
  }, [todayKey, weekOffset]);

  const query = searchQuery.trim().toLowerCase();
  const weekStart = dateKey(days[0]);
  const weekEnd = dateKey(days[6]);

  const nearbyDayKeys = useMemo(() => {
    const today = new Date(`${todayKey}T00:00:00`);
    return [-1, 0, 1].map((offset) => {
      const date = new Date(today);
      date.setDate(today.getDate() + offset);
      return dateKey(date);
    });
  }, [todayKey]);

  function hasItemsAroundToday(task) {
    return nearbyDayKeys.some((key) => Boolean(getCellItems(task, key)));
  }

  function hasNearbyDeadline(task) {
    if (task.deadlineMode !== "date" || !task.deadlineDate) return false;
    return task.deadlineDate >= weekStart && task.deadlineDate <= weekEnd;
  }

  function getLatestPlanSummary(task) {
    const entries = Object.keys(task.dailyActions || {})
      .map((day) => [day, getCellItems(task, day)])
      .filter(([, items]) => items?.length)
      .sort(([left], [right]) => right.localeCompare(left));
    if (!entries.length) return "";
    const [, items] = entries[0];
    const first = items[0];
    return first?.title || first?.content || "";
  }

  function getArchivePlanDays(task) {
    return Object.keys(task.dailyActions || {})
      .map((day) => [day, getCellItems(task, day, { includeCanceled: true })])
      .filter(([, items]) => items?.length)
      .sort(([left], [right]) => right.localeCompare(left));
  }

  function notificationActorLabel(notification) {
    return notification.actorUser?.displayName || notification.actorUser?.username || "有人";
  }

  function notificationCompletedByLabel(notification) {
    return notification.completedByUser?.displayName || notification.completedByUser?.username || "有人";
  }

  function notificationMeta(notification) {
    const workspaceName = notification.workspaceUser?.displayName || notification.workspaceUser?.username || "";
    const parts = [
      notification.sourceType === "plan" ? "每日计划" : "任务",
      notification.sourceMeta,
      workspaceName ? `${workspaceName} 的工作台` : ""
    ].filter(Boolean);
    return parts.join(" · ");
  }

  function taskHasMentions(task) {
    return /(^|\s)@[^@\s]+/.test([task?.name, task?.responsible, task?.participants].filter(Boolean).join(" "));
  }

  function planHasMentions(item) {
    return /(^|\s)@[^@\s]+/.test([item?.title, item?.content].filter(Boolean).join(" "));
  }

  function isActiveTask(task) {
    if (hasItemsAroundToday(task)) return true;
    if (hasNearbyDeadline(task)) return true;
    return false;
  }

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

  const desktopSections = useMemo(() => {
    const activeIds = new Set(filteredTasks.filter(isActiveTask).map((task) => task.id));
    return data.categories
      .map((category) => {
        const tasks = filteredTasks.filter((task) => task.category === category);
        const activeTasks = tasks.filter((task) => activeIds.has(task.id));
        const silentTasks = tasks.filter((task) => !activeIds.has(task.id));
        return { category, activeTasks, silentTasks, total: tasks.length };
      })
      .filter((section) => section.total > 0);
    // isActiveTask depends only on nearbyDayKeys and the visible week range
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredTasks, data.categories, nearbyDayKeys, weekStart, weekEnd]);

  // Mobile uses the same filter as desktop.
  const mobileTasks = filteredTasks;

  const archiveSearch = archiveQuery.trim().toLowerCase();
  const archiveTasks = useMemo(() => [...data.archivedTasks]
    .filter((task) => {
      if (archiveCategory !== "全部" && task.category !== archiveCategory) return false;
      if (!archiveSearch) return true;

      return (
        task.name.toLowerCase().includes(archiveSearch) ||
        task.category.toLowerCase().includes(archiveSearch) ||
        task.responsible.toLowerCase().includes(archiveSearch) ||
        task.participants.toLowerCase().includes(archiveSearch) ||
        formatDeadline(task).toLowerCase().includes(archiveSearch) ||
        getLatestPlanSummary(task).toLowerCase().includes(archiveSearch)
      );
    })
    .sort((left, right) => {
      if (archiveSort === "earliest") {
        return new Date(left.archivedAt || 0).getTime() - new Date(right.archivedAt || 0).getTime();
      }

      if (archiveSort === "category") {
        const categoryDiff = left.category.localeCompare(right.category, "zh-CN");
        if (categoryDiff !== 0) return categoryDiff;
      }

      return new Date(right.archivedAt || 0).getTime() - new Date(left.archivedAt || 0).getTime();
    }), [data.archivedTasks, archiveCategory, archiveSearch, archiveSort]);

  function askConfirm({ title, message, confirmLabel, confirmTone = "dark", onConfirm }) {
    setConfirmState({ title, message, confirmLabel, confirmTone, onConfirm });
  }

  function resetNewTask() {
    setNewTask(createEmptyTask(data.categories));
  }

  function isSilentCategoryExpanded(category) {
    if (query) return true;
    if (category in collapsedCategories) return !collapsedCategories[category];
    return desktopVisibility === "all";
  }

  function toggleSilentCategory(category) {
    const expanded = isSilentCategoryExpanded(category);
    setCollapsedCategories((current) => ({ ...current, [category]: expanded }));
  }

  function changeDesktopVisibility(mode) {
    setDesktopVisibility(mode);
    setCollapsedCategories({});
  }

  function moveCategory(category, direction) {
    const currentIndex = data.categories.indexOf(category);
    const nextIndex = currentIndex + direction;
    if (currentIndex < 0 || nextIndex < 0 || nextIndex >= data.categories.length) return;

    backupAndApply("调整分类顺序前自动备份", (current) => {
      const nextCategories = [...current.categories];
      const [item] = nextCategories.splice(currentIndex, 1);
      nextCategories.splice(nextIndex, 0, item);
      return { ...current, categories: nextCategories };
    });
    pushToast("分类顺序已更新");
  }

  function addCategory() {
    const input = window.prompt("输入新分类名称");
    const nextCategory = input?.trim();
    if (!nextCategory) return;
    if (data.categories.includes(nextCategory)) {
      pushToast("分类已存在", "warning");
      return;
    }

    backupAndApply("新增分类前自动备份", (current) => ({
      ...current,
      categories: [...current.categories, nextCategory]
    }));
    pushToast("分类已新增");
  }

  function renameCategory(category) {
    const input = window.prompt("输入新的分类名称", category);
    const nextCategory = input?.trim();
    if (!nextCategory || nextCategory === category) return;
    if (data.categories.includes(nextCategory)) {
      pushToast("分类名称已存在", "warning");
      return;
    }

    backupAndApply("重命名分类前自动备份", (current) => ({
      ...current,
      categories: current.categories.map((item) => (item === category ? nextCategory : item)),
      tasks: current.tasks.map((task) => (task.category === category ? { ...task, category: nextCategory } : task)),
      archivedTasks: current.archivedTasks.map((task) => (task.category === category ? { ...task, category: nextCategory } : task))
    }));
    setCollapsedCategories((current) => {
      if (!(category in current)) return current;
      return { ...current, [nextCategory]: current[category] };
    });
    pushToast("分类已重命名");
  }

  function removeCategory(category) {
    if (data.categories.length <= 1) {
      pushToast("至少保留一个分类", "warning");
      return;
    }

    const remainingCategories = data.categories.filter((item) => item !== category);
    const target = window.prompt(`删除后要迁移到哪个分类？\n可选：${remainingCategories.join("、")}`, remainingCategories[0]);
    const targetCategory = target?.trim();
    if (!targetCategory) return;
    if (!remainingCategories.includes(targetCategory)) {
      pushToast("迁移目标无效", "warning");
      return;
    }

    backupAndApply("删除分类前自动备份", (current) => ({
      ...current,
      categories: current.categories.filter((item) => item !== category),
      tasks: current.tasks.map((task) => (task.category === category ? { ...task, category: targetCategory } : task)),
      archivedTasks: current.archivedTasks.map((task) => (task.category === category ? { ...task, category: targetCategory } : task))
    }));
    setCollapsedCategories((current) => {
      if (!(category in current)) return current;
      const next = { ...current };
      delete next[category];
      return next;
    });
    if (filterCat === category) {
      setFilterCat("全部");
    }
    pushToast("分类已删除并迁移任务", "warning");
  }

  function duplicateArchivedTask(task) {
    const copiedTask = normalizeData({
      categories: data.categories,
      tasks: [{ ...task, id: genId(), status: "待启动", archivedAt: undefined }],
      archivedTasks: []
    }).tasks[0];

    dispatch({
      type: "replace",
      data: {
        ...data,
        tasks: [...data.tasks, copiedTask]
      }
    });
    setShowArchive(false);
    pushToast("已复制为新任务");
  }

  function openArchiveDetail(task) {
    setArchiveDetailTask(task);
  }

  function handleAddTask() {
    if (!newTask.name.trim()) {
      pushToast("任务名称不能为空", "warning");
      return;
    }
    dispatch({ type: "addTask", task: newTask });
    resetNewTask();
    setShowAdd(false);
    pushToast("任务已添加");
  }

  function handleSaveTaskEdit() {
    if (!editTask?.name.trim()) {
      pushToast("任务名称不能为空", "warning");
      return;
    }
    dispatch({ type: "updateTask", task: editTask });
    setEditTask(null);
    pushToast("任务已更新");
  }

  function resetCellEditor() {
    setEditCell(null);
    setCellItems([makeEditorItem()]);
    editCellInitialRef.current = "";
  }

  function requestCloseCellEditor() {
    const currentSnapshot = JSON.stringify(normalizePlanItems(cellItems));
    if (currentSnapshot !== editCellInitialRef.current) {
      askConfirm({
        title: "放弃未保存的修改？",
        message: "当前计划编辑器中有尚未保存的改动，关闭后会丢失这些修改。",
        confirmLabel: "放弃修改",
        confirmTone: "danger",
        onConfirm: () => {
          resetCellEditor();
          setConfirmState(null);
        }
      });
      return;
    }
    resetCellEditor();
  }

  function handleSaveCellEdit() {
    if (!editCell) return;
    const validItems = normalizePlanItems(cellItems);

    dispatch({ type: "saveCellItems", taskId: editCell.taskId, day: editCell.day, items: validItems });
    resetCellEditor();
    pushToast(validItems.length ? "计划已保存" : "计划已清空");
  }

  function appendMentionToPlan(index, user) {
    const token = `@${user.username}`;
    setCellItems((current) => current.map((item, itemIndex) => {
      if (itemIndex !== index) return item;
      const content = String(item.content || "");
      if (content.split(/\s+/).includes(token)) return item;
      return {
        ...item,
        content: content ? `${content} ${token}` : token
      };
    }));
  }

  function updateCellItemStatus(index, status) {
    const handledAt = new Date().toISOString();
    setCellItems((current) => current.map((item, itemIndex) => {
      if (itemIndex !== index) return item;
      return {
        ...item,
        done: status === "done",
        status,
        handledAt,
        handledReason: status
      };
    }));
  }

  function moveCellItemFromEditor(index, targetDay, reason) {
    if (!editCell) return;
    if (targetDay === editCell.day) {
      pushToast("目标日期不能和当前日期相同", "warning");
      return;
    }
    const normalizedEntries = cellItems
      .map((item, originalIndex) => ({ item: normalizePlanItems([item])[0], originalIndex }))
      .filter((entry) => entry.item);
    const normalizedIndex = normalizedEntries.findIndex((entry) => entry.originalIndex === index);
    if (normalizedIndex < 0) {
      pushToast("请先填写计划内容", "warning");
      return;
    }
    dispatch({
      type: "moveCellItem",
      taskId: editCell.taskId,
      day: editCell.day,
      targetDay,
      index: normalizedIndex,
      items: normalizedEntries.map((entry) => entry.item),
      reason
    });
    const remaining = cellItems.filter((_, itemIndex) => itemIndex !== index);
    const nextEditorItems = remaining.length ? remaining : [makeEditorItem()];
    editCellInitialRef.current = JSON.stringify(normalizePlanItems(nextEditorItems));
    setCellItems(nextEditorItems);
    pushToast(targetDay === getNextDayKey(editCell.day) ? "计划已顺延到明天" : "计划已改期");
  }

  function deferCellItemToTomorrow(index) {
    if (!editCell) return;
    moveCellItemFromEditor(index, getNextDayKey(editCell.day), "deferred_tomorrow");
  }

  function deferCellItemToDate(index) {
    if (!editCell) return;
    const targetDay = window.prompt("输入新的日期，格式为 YYYY-MM-DD", getNextDayKey(editCell.day));
    if (!targetDay) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDay) || Number.isNaN(new Date(`${targetDay}T00:00:00`).getTime()) || dateKey(new Date(`${targetDay}T00:00:00`)) !== targetDay) {
      pushToast("日期格式不正确", "warning");
      return;
    }
    moveCellItemFromEditor(index, targetDay, "deferred_date");
  }

  function handleImportFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (loadEvent) => {
      try {
        const imported = normalizeData(JSON.parse(loadEvent.target.result));
        recordBackup(data, "导入前自动备份");
        dispatch({ type: "replace", data: imported });
        pushToast("数据导入成功");
        setShowSettings(false);
      } catch (error) {
        console.error(error);
        pushToast("文件格式不正确或解析失败", "error");
      }
    };
    reader.readAsText(file);
    event.target.value = "";
  }

  function exportData() {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `work-mgr-backup-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    pushToast("数据已导出");
  }

  function resetDataWithBackup() {
    askConfirm({
      title: "重置所有数据",
      message: "当前任务、归档和每日计划都会被清空。系统会先保存一份本地备份。",
      confirmLabel: "确认重置",
      confirmTone: "danger",
      onConfirm: () => {
        recordBackup(data, "重置前自动备份");
        dispatch({ type: "replace", data: defaultData() });
        setShowSettings(false);
        pushToast("数据已重置", "warning");
        setConfirmState(null);
      }
    });
  }

  function restoreBackup() {
    const backup = loadBackup(backupOwner);
    if (!backup?.data) {
      pushToast("没有可恢复的本地备份", "warning");
      return;
    }

    askConfirm({
      title: "恢复本地备份",
      message: `将恢复 ${new Date(backup.savedAt).toLocaleString()} 的备份：${backup.reason}。当前数据会被覆盖。`,
      confirmLabel: "恢复备份",
      onConfirm: () => {
        dispatch({ type: "replace", data: backup.data });
        setConfirmState(null);
        pushToast("本地备份已恢复");
      }
    });
  }

  async function pullFromCloud() {
    try {
      await sync.pullLatest();
      pushToast("已从服务端加载最新数据，本地版本已备份");
    } catch (error) {
      console.error(error);
      pushToast("从服务端刷新失败", "error");
    }
  }

  function keepLocalVersion() {
    sync.keepLocal();
    pushToast("将用本地版本覆盖云端，云端版本已备份", "warning");
  }

  function useCloudVersion() {
    sync.useCloud();
    pushToast("已切换到云端版本，本地版本已备份", "warning");
  }

  function renderSyncPill() {
    if (!workspaceId) return null;
    const map = {
      idle: ["syncing", "同步中"],
      loading: ["syncing", "加载中"],
      syncing: ["syncing", "同步中"],
      pending: ["syncing", "待同步"],
      ok: ["ok", "已同步"],
      error: ["error", "同步失败"],
      conflict: ["error", "有冲突"]
    };
    const [tone, label] = map[sync.status] || map.idle;
    const clickable = sync.status === "error";
    return (
      <span
        className={`sync-pill ${tone}`}
        title={sync.errorMessage || label}
        role={clickable ? "button" : undefined}
        tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? sync.retry : undefined}
        onKeyDown={clickable ? (event) => { if (event.key === "Enter") sync.retry(); } : undefined}
        style={clickable ? { cursor: "pointer" } : undefined}
      >
        ☁ {label}{clickable ? " · 重试" : ""}
      </span>
    );
  }

  function scrollToToday() {
    if (weekOffset !== 0) {
      setWeekOffset(0);
      window.setTimeout(() => todayColRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" }), 100);
      return;
    }
    todayColRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
  }

  const isWeChat = /MicroMessenger/i.test(navigator.userAgent);

  if (authStatus === "loading") {
    return (
      <div className="auth-shell">
        <div className="auth-panel">
          <div className="auth-title">江苏文创 工作管理系统</div>
          <div className="auth-note">正在检查登录状态...</div>
        </div>
      </div>
    );
  }

  if (authStatus === "unavailable") {
    return (
      <div className="auth-shell">
        <div className="auth-panel" role="alert">
          <div className="auth-title">江苏文创 工作管理系统</div>
          <div className="auth-note">暂时无法连接服务器，请检查网络后重试。</div>
          <button className="btn btn-dark btn-block" onClick={() => window.location.reload()}>重试</button>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <div className="auth-shell">
        <form className="auth-panel" onSubmit={handleLogin}>
          <div className="auth-title">江苏文创 工作管理系统</div>
          <div className="auth-note">使用你的部门账号登录后进入个人工作台。</div>
          <label className="field-label" htmlFor="login-username">账号</label>
          <input
            id="login-username"
            className="field-input"
            value={loginForm.username}
            onChange={(event) => setLoginForm((current) => ({ ...current, username: event.target.value }))}
            autoComplete="username"
            autoFocus
          />
          <label className="field-label" htmlFor="login-password">密码</label>
          <input
            id="login-password"
            className="field-input"
            type="password"
            value={loginForm.password}
            onChange={(event) => setLoginForm((current) => ({ ...current, password: event.target.value }))}
            autoComplete="current-password"
          />
          {loginError ? <div className="auth-error">{loginError}</div> : null}
          <button className="btn btn-dark btn-block" type="submit">登录</button>
        </form>
      </div>
    );
  }

  return (
    <>
      {isWeChat ? (
        <div className="info-banner wechat">
          <span style={{ fontSize: 20 }}>💬</span>
          <div>
            <div style={{ fontWeight: 600 }}>请在外部浏览器中打开</div>
            <div style={{ opacity: 0.9, fontSize: 12 }}>点右上角 ··· → 选择「在浏览器打开」，数据同步才能正常工作</div>
          </div>
        </div>
      ) : null}

      <div className="header">
        {isMobile ? (
          <div className="header-top">
            <h1>{workspaceUser?.displayName || currentUser.displayName || currentUser.username}</h1>
            <div className="header-actions">
              {renderSyncPill()}
              <button className="btn btn-ghost notification-trigger" onClick={openNotifications}>
                通知{unreadNotifications > 0 ? <span className="notification-badge">{unreadNotifications > 99 ? "99+" : unreadNotifications}</span> : null}
              </button>
              <button type="button" className="btn btn-ghost" aria-label="设置" onClick={() => setShowSettings(true)}>⚙</button>
              <button type="button" className="btn btn-ghost" onClick={() => setMobileDay(todayKey)}>今日</button>
            </div>
          </div>
        ) : (
          <div className="header-desktop">
            <div className="header-brand">
              <div className="header-brand-mark">
                <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" className="header-brand-logo" />
              </div>
              <div className="header-brand-copy">
                <h1>{workspaceUser?.id === currentUser?.id ? `${currentUser.displayName || currentUser.username} 的工作台` : `${workspaceUser?.displayName || workspaceUser?.username} 的工作台`}</h1>
              </div>
            </div>

            <div className="header-center">
              <div className="week-nav">
                <button type="button" className="week-nav-arrow" aria-label="上一周" onClick={() => setWeekOffset((current) => current - 1)}>‹</button>
                <div className="week-nav-core">
                  <div className="week-info">{fmtDate(days[0])} - {fmtDate(days[6])}</div>
                  {weekOffset === 0 ? <span className="badge-week">本周</span> : null}
                  <button type="button" className="btn-today" onClick={scrollToToday}>今日</button>
                </div>
                <button type="button" className="week-nav-arrow" aria-label="下一周" onClick={() => setWeekOffset((current) => current + 1)}>›</button>
              </div>
            </div>

            <div className="header-actions">
              {renderSyncPill()}
              <button className="btn btn-ghost notification-trigger" onClick={openNotifications}>
                通知{unreadNotifications > 0 ? <span className="notification-badge">{unreadNotifications > 99 ? "99+" : unreadNotifications}</span> : null}
              </button>
              {isAdmin && adminUsers.length ? (
                <select
                  className="workspace-select"
                  value={workspaceUser?.id || ""}
                  onChange={(event) => switchWorkspaceUser(adminUsers.find((user) => user.id === Number(event.target.value)))}
                >
                  {adminUsers.map((user) => (
                    <option key={user.id} value={user.id}>{user.displayName || user.username}</option>
                  ))}
                </select>
              ) : null}
              <button className="btn btn-ghost" onClick={handleLogout}>退出</button>
              <button className="btn btn-ghost" onClick={() => setShowArchive(true)}>已完结</button>
              <button type="button" className="btn btn-ghost btn-icon" aria-label="设置" onClick={() => setShowSettings(true)}>⚙</button>
              <button className="btn btn-primary" onClick={() => setShowAdd(true)}>+ 新任务</button>
            </div>
          </div>
        )}
      </div>

      {sync.conflict ? (
        <div className="sync-banner" role="alert">
          <span>
            ☁️ 这个工作台在其他设备或页面上有新的保存{sync.conflict.updatedAt ? `（${new Date(sync.conflict.updatedAt).toLocaleString()}）` : ""}，而这里也有尚未同步的修改。请选择保留哪一份，另一份会自动存为本地备份。
          </span>
          <div className="sync-banner-actions">
            <button className="btn btn-outline" onClick={keepLocalVersion}>保留我的修改</button>
            <button className="btn btn-dark" onClick={useCloudVersion}>使用云端版本</button>
          </div>
        </div>
      ) : null}

      {sync.initialLoading ? (
        <div className="info-banner" role="status">正在加载工作台数据…</div>
      ) : null}

      {isMobile ? (
        <MobileView
          data={mobileTasks}
          categories={data.categories}
          mobileDay={mobileDay}
          todayKey={todayKey}
          setMobileDay={setMobileDay}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          filterCat={filterCat}
          setFilterCat={setFilterCat}
          getCellItems={getCellItems}
          onToggleItemDone={handleToggleItemDone}
          onEditTask={handleOpenEditTask}
          onOpenCellEditor={handleOpenCellEditor}
        />
      ) : (
        <div className="desktop-shell">
          <div className="filter-bar">
            {["全部", ...data.categories].map((category) => (
              <button
                key={category}
                type="button"
                className={`filter-btn ${filterCat === category ? "active" : ""}`}
                style={filterCat === category ? { background: category === "全部" ? "#1a1a2e" : catColor(category), borderColor: "transparent" } : {}}
                onClick={() => setFilterCat(category)}
              >
                {category}
              </button>
            ))}
            <div className="desktop-visibility-switch">
              <button type="button" className={`filter-btn visibility-toggle-btn ${desktopVisibility === "active" ? "active" : ""}`} onClick={() => changeDesktopVisibility("active")}>
                仅活跃
              </button>
              <button type="button" className={`filter-btn visibility-toggle-btn ${desktopVisibility === "all" ? "active" : ""}`} onClick={() => changeDesktopVisibility("all")}>
                含静默
              </button>
            </div>
            <div className="filter-search-wrap">
              <input className="search-input" aria-label="搜索任务" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder="🔍 搜索任务…" />
            </div>
          </div>

          <div className="main-area">
            <div className="day-header-row">
              <div className="corner-cell">事项 ({filteredTasks.length})</div>
              {days.map((date) => {
                const isTodayCol = dateKey(date) === todayKey;
                return (
                  <div key={dateKey(date)} ref={isTodayCol ? todayColRef : null} className={`day-cell ${isTodayCol ? "today" : ""}`}>
                    <div className="day-label">{dayLabel(date)}</div>
                    <div className="day-num">{date.getDate()}</div>
                  </div>
                );
              })}
            </div>

            {desktopSections.map(({ category, activeTasks, silentTasks, total }) => {
              const silentExpanded = isSilentCategoryExpanded(category);
              return (
                <React.Fragment key={category}>
                  <div className="grid-container">
                    <div className="cat-header" style={{ background: `${catColor(category)}12`, borderLeft: `3px solid ${catColor(category)}`, color: catColor(category) }}>
                      <div className="cat-header-row">
                        <span>{category}（{total}）</span>
                        {silentTasks.length && !query ? (
                          <button type="button" className="cat-toggle-btn" onClick={() => toggleSilentCategory(category)}>
                            {silentExpanded ? `收起静默任务（${silentTasks.length}）` : `展开静默任务（${silentTasks.length}）`}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  {activeTasks.map((task) => (
                    <DesktopTaskRow
                      key={task.id}
                      task={task}
                      days={days}
                      todayKey={todayKey}
                      expandedDay={expandedCell?.taskId === task.id ? expandedCell.day : null}
                      onEditTask={handleOpenEditTask}
                      onToggleItemDone={handleToggleItemDone}
                      onOpenCellEditor={handleOpenCellEditor}
                      onToggleExpand={handleToggleExpand}
                    />
                  ))}
                  {silentExpanded ? (
                    silentTasks.map((task) => (
                      <DesktopTaskRow
                        key={task.id}
                        task={task}
                        days={days}
                        todayKey={todayKey}
                        muted
                        expandedDay={expandedCell?.taskId === task.id ? expandedCell.day : null}
                        onEditTask={handleOpenEditTask}
                        onToggleItemDone={handleToggleItemDone}
                        onOpenCellEditor={handleOpenCellEditor}
                        onToggleExpand={handleToggleExpand}
                      />
                    ))
                  ) : null}
                </React.Fragment>
              );
            })}

            {filteredTasks.length === 0 ? <div className="empty-grid-state">暂无匹配任务，点击右上角“+ 新任务”添加</div> : null}
          </div>
        </div>
      )}

      {isMobile ? (
        <div className="mobile-bottom-bar">
          <button type="button" className="mobile-bottom-btn" onClick={() => setMobileDay(todayKey)}>
            <span className="mobile-bottom-icon">◉</span>
            <span>今天</span>
          </button>
          <button className="mobile-bottom-btn" onClick={() => setShowArchive(true)}>
            <span className="mobile-bottom-icon">✓</span>
            <span>归档</span>
          </button>
          <button className="mobile-bottom-btn" onClick={openNotifications}>
            <span className="mobile-bottom-icon">＠</span>
            <span>通知{unreadNotifications > 0 ? `(${unreadNotifications > 99 ? "99+" : unreadNotifications})` : ""}</span>
          </button>
          <button className="mobile-bottom-btn mobile-bottom-btn-primary" onClick={() => setShowAdd(true)}>
            <span className="mobile-bottom-icon">＋</span>
            <span>新任务</span>
          </button>
          <button className="mobile-bottom-btn" onClick={() => setShowSettings(true)}>
            <span className="mobile-bottom-icon">⚙</span>
            <span>设置</span>
          </button>
        </div>
      ) : null}

      <Modal open={showAdd} onClose={() => setShowAdd(false)} title="添加新任务">
        <TaskForm task={newTask} setTask={setNewTask} categories={data.categories} mentionUsers={mentionUsers} />
        <button className="btn btn-dark btn-block" onClick={handleAddTask}>添加</button>
      </Modal>

      <Modal open={Boolean(editTask)} onClose={() => setEditTask(null)} title="编辑任务">
        {editTask ? (
          <>
            <TaskForm task={editTask} setTask={setEditTask} categories={data.categories} mentionUsers={mentionUsers} />
            <div style={{ display: "flex", gap: 10, marginTop: 10 }}>
              <button className="btn btn-dark" style={{ flex: 1, padding: 11, borderRadius: 10, fontSize: 14 }} onClick={handleSaveTaskEdit}>保存</button>
              {taskHasMentions(editTask) ? (
                <button className="btn btn-outline" style={{ padding: "11px 16px", borderRadius: 10, fontSize: 14 }} onClick={() => handleCompleteMentionTask(editTask)}>任务已完成</button>
              ) : null}
              <button className="btn btn-success" style={{ padding: "11px 16px", borderRadius: 10, fontSize: 14 }} onClick={() => { dispatch({ type: "archiveTask", id: editTask.id }); setEditTask(null); pushToast("任务已完结归档"); }}>完结归档</button>
              <button
                className="btn btn-danger"
                style={{ padding: "11px 16px", borderRadius: 10, fontSize: 14 }}
                onClick={() => askConfirm({
                  title: "删除任务",
                  message: "任务本体和所有每日计划都会被删除。",
                  confirmLabel: "确认删除",
                  confirmTone: "danger",
                  onConfirm: () => {
                    dispatch({ type: "deleteTask", id: editTask.id });
                    setEditTask(null);
                    setConfirmState(null);
                    pushToast("任务已删除", "warning");
                  }
                })}
              >
                删除
              </button>
            </div>
          </>
        ) : null}
      </Modal>

      <Modal open={Boolean(editCell)} onClose={requestCloseCellEditor} title="编辑当日计划" width={420}>
        {editCell ? (
          <>
            <div style={{ fontSize: 12, color: "#999", marginBottom: 12 }}>
              {data.tasks.find((task) => task.id === editCell.taskId)?.name} · {editCell.day}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {cellItems.map((item, index) => (
                <div key={item._editorKey || `editor-${index}`} className="plan-editor-card" style={item.status === "canceled" ? { opacity: 0.65 } : undefined}>
                  <div className="plan-editor-head">
                    <span className="plan-editor-title">计划 {index + 1} · {planItemStatusLabel(item)}</span>
                    {cellItems.length > 1 ? (
                      <button type="button" className="ghost-icon-btn" aria-label="删除此条计划" onClick={() => setCellItems((current) => current.filter((_, itemIndex) => itemIndex !== index))}>×</button>
                    ) : null}
                  </div>
                  <input
                    className="field-input"
                    style={{ marginBottom: 6 }}
                    placeholder="标题（显示在日历格中）"
                    value={item.title}
                    onChange={(event) => setCellItems((current) => current.map((it, itemIndex) => (itemIndex === index ? { ...it, title: event.target.value } : it)))}
                  />
                  <textarea
                    className="field-textarea"
                    rows={2}
                    placeholder="详细内容（可选）"
                    value={item.content}
                    onChange={(event) => setCellItems((current) => current.map((it, itemIndex) => (itemIndex === index ? { ...it, content: event.target.value } : it)))}
                  />
                  <MentionPicker users={mentionUsers} onMention={(user) => appendMentionToPlan(index, user)} />
                  {planHasMentions(item) ? (
                    <div className="plan-editor-actions">
                      <button className="btn btn-outline" onClick={() => handleCompleteMentionPlan(index)}>任务已完成</button>
                    </div>
                  ) : null}
                  <div className="plan-editor-actions">
                    <button className="btn btn-outline" onClick={() => updateCellItemStatus(index, item.status === "done" || item.done ? "pending" : "done")}>
                      {item.status === "done" || item.done ? "恢复待办" : "标记完成"}
                    </button>
                    <button className="btn btn-outline" onClick={() => deferCellItemToTomorrow(index)}>顺延到明天</button>
                    <button className="btn btn-outline" onClick={() => deferCellItemToDate(index)}>改到指定日期</button>
                    <button className="btn btn-outline" onClick={() => updateCellItemStatus(index, item.status === "waiting" ? "pending" : "waiting")}>
                      {item.status === "waiting" ? "恢复待办" : "设为待跟进"}
                    </button>
                    <button className="btn btn-danger" onClick={() => updateCellItemStatus(index, item.status === "canceled" ? "pending" : "canceled")}>
                      {item.status === "canceled" ? "恢复待办" : "取消此项"}
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <button type="button" className="plan-add-btn" onClick={() => setCellItems((current) => [...current, makeEditorItem()])}>+ 添加计划</button>
            <div style={{ display: "flex", gap: 10, marginTop: 12 }}>
              <button type="button" className="btn btn-dark" style={{ flex: 1, padding: 11, borderRadius: 10, fontSize: 14 }} onClick={handleSaveCellEdit}>保存</button>
              <button
                type="button"
                className="btn btn-danger"
                style={{ padding: "11px 16px", borderRadius: 10, fontSize: 14 }}
                onClick={() => {
                  dispatch({ type: "saveCellItems", taskId: editCell.taskId, day: editCell.day, items: [] });
                  resetCellEditor();
                  pushToast("计划已清除", "warning");
                }}
              >
                清除
              </button>
            </div>
          </>
        ) : null}
      </Modal>

      <Modal open={showArchive} onClose={() => setShowArchive(false)} title={`已完结任务 (${data.archivedTasks.length})`} width={440}>
        {data.archivedTasks.length === 0 ? (
          <div style={{ padding: 20, textAlign: "center", color: "#bbb" }}>暂无已完结任务</div>
        ) : (
          <>
            <div className="archive-toolbar">
              <input
                className="archive-search-input"
                value={archiveQuery}
                onChange={(event) => setArchiveQuery(event.target.value)}
                placeholder="搜索已完成任务…"
              />
              <select className="archive-filter-select" value={archiveCategory} onChange={(event) => setArchiveCategory(event.target.value)}>
                {["全部", ...data.categories].map((category) => (
                  <option key={category} value={category}>{category}</option>
                ))}
              </select>
              <select className="archive-filter-select" value={archiveSort} onChange={(event) => setArchiveSort(event.target.value)}>
                <option value="latest">最近归档</option>
                <option value="earliest">最早归档</option>
                <option value="category">按分类</option>
              </select>
            </div>
            <div style={{ maxHeight: "60vh", overflow: "auto" }}>
            {archiveTasks.length === 0 ? (
              <div style={{ padding: 20, textAlign: "center", color: "#bbb" }}>没有匹配的已完成任务</div>
            ) : archiveTasks.map((task) => (
              <div key={task.id} className="archive-item">
                <div className="archive-main">
                  <div className="archive-name">{task.name}</div>
                  <div className="archive-meta">{task.category} · 归档于 {task.archivedAt ? new Date(task.archivedAt).toLocaleDateString() : ""}</div>
                  <div className="archive-meta">
                    {task.responsible ? `负责人：${task.responsible}` : "负责人：未填写"}
                    {formatDeadline(task) ? ` · 截止：${formatDeadline(task)}` : ""}
                  </div>
                  {getLatestPlanSummary(task) ? <div className="archive-summary">最近计划：{getLatestPlanSummary(task)}</div> : null}
                </div>
                <div className="archive-actions">
                  <button className="btn btn-outline" style={{ fontSize: 12, padding: "4px 10px", borderRadius: 6 }} onClick={() => openArchiveDetail(task)}>历史计划</button>
                  <button className="btn btn-outline" style={{ fontSize: 12, padding: "4px 10px", borderRadius: 6 }} onClick={() => dispatch({ type: "restoreTask", id: task.id })}>恢复</button>
                  <button className="btn btn-outline" style={{ fontSize: 12, padding: "4px 10px", borderRadius: 6 }} onClick={() => duplicateArchivedTask(task)}>复制</button>
                  <button
                    className="btn btn-danger"
                    style={{ fontSize: 12, padding: "4px 10px", borderRadius: 6 }}
                    onClick={() => askConfirm({
                      title: "删除归档任务",
                      message: "归档记录将被永久删除。",
                      confirmLabel: "确认删除",
                      confirmTone: "danger",
                      onConfirm: () => {
                        dispatch({ type: "deleteArchivedTask", id: task.id });
                        setConfirmState(null);
                        pushToast("归档任务已删除", "warning");
                      }
                    })}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
            </div>
          </>
        )}
      </Modal>

      <Modal open={Boolean(archiveDetailTask)} onClose={() => setArchiveDetailTask(null)} title={archiveDetailTask ? `${archiveDetailTask.name} · 历史计划` : "历史计划"} width={520}>
        {archiveDetailTask ? (
          <>
            <div className="archive-detail-meta">
              <div><strong>分类：</strong>{archiveDetailTask.category}</div>
              <div><strong>归档时间：</strong>{archiveDetailTask.archivedAt ? new Date(archiveDetailTask.archivedAt).toLocaleString() : "未记录"}</div>
              <div><strong>截止日期：</strong>{formatDeadline(archiveDetailTask) || "未设置"}</div>
            </div>
            {getArchivePlanDays(archiveDetailTask).length === 0 ? (
              <div style={{ padding: 20, textAlign: "center", color: "#bbb" }}>这个任务没有历史计划记录</div>
            ) : (
              <div className="archive-plan-list">
                {getArchivePlanDays(archiveDetailTask).map(([day, items]) => (
                  <div key={`${archiveDetailTask.id}-${day}`} className="archive-plan-day">
                    <div className="archive-plan-day-label">{formatDateInput(day)}</div>
                    <div className="archive-plan-items">
                      {items.map((item, index) => (
                        <div key={`${archiveDetailTask.id}-${day}-${index}`} className="archive-plan-item">
                          <div className={`archive-plan-check ${item.done ? "done" : ""}`}>{item.done ? "✓" : item.status === "canceled" ? "×" : ""}</div>
                          <div className="archive-plan-copy">
                            <div className={`archive-plan-title ${item.done || item.status === "canceled" ? "done" : ""}`}>
                              {item.title || item.content.split("\n")[0]}{item.status === "waiting" ? " · 待跟进" : item.status === "canceled" ? " · 已取消" : ""}
                            </div>
                            {item.title && item.content ? <div className={`archive-plan-detail ${item.done || item.status === "canceled" ? "done" : ""}`}>{item.content}</div> : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : null}
      </Modal>

      <Modal open={showSettings} onClose={() => setShowSettings(false)} title="设置" width={420}>
        <div className="data-section" style={{ marginTop: 0, paddingTop: 0, borderTop: "none" }}>
          <div className="data-section-title">☁️ 服务端同步</div>
          <div className="status-box">
            <div><strong>同步方式：</strong>Alibaba Cloud API + MySQL</div>
            <div><strong>当前工作台：</strong>{workspaceUser?.displayName || workspaceUser?.username}</div>
            <div><strong>同步状态：</strong>{{ ok: "已同步", syncing: "同步中", pending: "待同步", loading: "加载中", error: "同步失败", conflict: "有冲突待处理" }[sync.status] || "同步中"}</div>
            {sync.errorMessage ? <div><strong>说明：</strong>{sync.errorMessage}</div> : null}
          </div>
          <p className="settings-note" style={{ marginTop: 10 }}>
            服务端数据库是唯一真实数据源。修改会先保存在本机，再自动同步到服务端；网络中断时不会丢失，恢复后自动补传。
          </p>
          <div className="inline-actions">
            <button className="btn btn-outline" onClick={pullFromCloud}>↓ 从服务端刷新</button>
            <button className="btn btn-outline" onClick={handleLogout}>退出登录</button>
          </div>
        </div>

        <div className="data-section">
          <div className="data-section-title">修改密码</div>
          <form className="admin-user-form" onSubmit={handleChangePassword}>
            <input
              className="field-input"
              type="password"
              autoComplete="current-password"
              aria-label="当前密码"
              value={passwordForm.currentPassword}
              onChange={(event) => setPasswordForm((current) => ({ ...current, currentPassword: event.target.value }))}
              placeholder="当前密码"
            />
            <input
              className="field-input"
              type="password"
              autoComplete="new-password"
              aria-label="新密码"
              value={passwordForm.newPassword}
              onChange={(event) => setPasswordForm((current) => ({ ...current, newPassword: event.target.value }))}
              placeholder="新密码，至少 8 位"
            />
            <input
              className="field-input"
              type="password"
              autoComplete="new-password"
              aria-label="确认新密码"
              value={passwordForm.confirmPassword}
              onChange={(event) => setPasswordForm((current) => ({ ...current, confirmPassword: event.target.value }))}
              placeholder="再次输入新密码"
            />
            <button className="btn btn-dark" type="submit">修改密码</button>
          </form>
        </div>

        {isAdmin ? (
          <div className="data-section">
            <div className="data-section-title">账号管理</div>
            <form className="admin-user-form" onSubmit={handleCreateAdminUser}>
              <input
                className="field-input"
                value={adminUserForm.username}
                onChange={(event) => setAdminUserForm((current) => ({ ...current, username: event.target.value }))}
                placeholder="账号，如 zhangsan"
              />
              <input
                className="field-input"
                value={adminUserForm.displayName}
                onChange={(event) => setAdminUserForm((current) => ({ ...current, displayName: event.target.value }))}
                placeholder="显示名"
              />
              <input
                className="field-input"
                type="password"
                value={adminUserForm.password}
                onChange={(event) => setAdminUserForm((current) => ({ ...current, password: event.target.value }))}
                placeholder="初始密码，至少 8 位"
              />
              {isSuperAdmin ? (
                <select
                  className="field-select"
                  value={adminUserForm.role}
                  onChange={(event) => setAdminUserForm((current) => ({ ...current, role: event.target.value }))}
                >
                  <option value="user">普通用户</option>
                  <option value="admin">管理员</option>
                </select>
              ) : null}
              {isSuperAdmin && adminUserForm.role === "admin" ? (
                <select
                  className="field-select"
                  value={adminUserForm.adminLevel}
                  onChange={(event) => setAdminUserForm((current) => ({ ...current, adminLevel: Number(event.target.value) }))}
                >
                  <option value={1}>一级管理员</option>
                  <option value={2}>二级管理员</option>
                  <option value={3}>三级管理员</option>
                </select>
              ) : null}
              <button className="btn btn-dark" type="submit">创建账号</button>
            </form>
            <div className="admin-user-list">
              {adminUsers.map((user) => (
                <div key={user.id} className="admin-user-row">
                  <div className="admin-user-main">
                    <div className="admin-user-name">{user.displayName || user.username}</div>
                    <div className="admin-user-meta">
                      {user.username} · {adminRoleLabel(user)} · {user.isActive ? "启用" : "停用"}
                    </div>
                  </div>
                  <div className="admin-user-actions">
                    <button className="btn btn-outline" onClick={() => switchWorkspaceUser(user)}>工作台</button>
                    {canManageListedUser(user) ? (
                      <>
                        <button className="btn btn-outline" onClick={() => handleResetUserPassword(user)}>重置密码</button>
                        <button className="btn btn-danger" onClick={() => handleToggleUserActive(user)} disabled={user.id === currentUser?.id}>
                          {user.isActive ? "停用" : "启用"}
                        </button>
                        <button className="btn btn-danger" onClick={() => handleDeleteAdminUser(user)} disabled={user.id === currentUser?.id}>
                          删除
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="data-section">
          <div className="data-section-title">本地数据</div>
          <div className="data-actions">
            <button className="btn btn-primary" onClick={exportData}>📤 导出</button>
            <button className="btn btn-outline" onClick={() => fileRef.current?.click()}>📥 导入</button>
            <button className="btn btn-danger" onClick={resetDataWithBackup}>🗑 重置</button>
          </div>
        </div>

        <div className="data-section">
          <div className="data-section-title">本地备份</div>
          <div className="status-box">
            {backupInfo ? (
              <>
                <div><strong>最近备份：</strong>{new Date(backupInfo.savedAt).toLocaleString()}</div>
                <div><strong>原因：</strong>{backupInfo.reason}</div>
              </>
            ) : (
              <div>当前没有本地备份。</div>
            )}
          </div>
          <div className="inline-actions">
            <button className="btn btn-outline" onClick={restoreBackup}>恢复最近备份</button>
          </div>
        </div>

        <div className="data-section">
          <div className="data-section-title">分类管理</div>
          <div className="settings-note">分类顺序会同步到顶部标签栏和新增任务表单。删除分类时，系统会先要求你把现有任务迁移到其他分类，不会直接丢失任务。</div>
          <div className="category-admin-list">
            {data.categories.map((category, index) => (
              <div key={category} className="category-admin-row">
                <div className="category-admin-name">
                  <span className="category-admin-dot" style={{ background: catColor(category) }} />
                  <span>{category}</span>
                </div>
                <div className="category-admin-actions">
                  <button className="btn btn-outline" onClick={() => moveCategory(category, -1)} disabled={index === 0}>上移</button>
                  <button className="btn btn-outline" onClick={() => moveCategory(category, 1)} disabled={index === data.categories.length - 1}>下移</button>
                  <button className="btn btn-outline" onClick={() => renameCategory(category)}>重命名</button>
                  <button className="btn btn-danger" onClick={() => removeCategory(category)}>删除</button>
                </div>
              </div>
            ))}
          </div>
          <div className="inline-actions">
            <button className="btn btn-dark" onClick={addCategory}>新增分类</button>
          </div>
        </div>

        <div className="data-section">
          <div className="data-section-title">使用说明</div>
          <div className="settings-note">
            <p>1. 数据会优先写入服务端，再同步到其他设备，跨端一致性会比 Gist 方案稳定。</p>
            <p>2. 如果其他设备已经写入了新版本，顶部仍会提示你决定保留本地还是采用服务端版本。</p>
            <p>3. 导入、重置、覆盖服务端版本之前，系统仍会自动保留一份本地备份。</p>
          </div>
        </div>
      </Modal>

      <Modal open={showNotifications} onClose={() => setShowNotifications(false)} title="通知" width={460}>
        <div className="notification-panel">
          {notifications.length === 0 ? (
            <div className="notification-empty">暂无通知</div>
          ) : notifications.map((notification) => (
            <div key={notification.id} className={`notification-item ${notification.readAt ? "" : "unread"} ${notification.completedAt ? "completed" : ""}`}>
              <div className="notification-item-head">
                <span>{notification.completedAt ? `${notificationCompletedByLabel(notification)} 标记任务已完成` : `${notificationActorLabel(notification)} 提到了你`}</span>
                <time>{notification.createdAt ? new Date(notification.createdAt).toLocaleString() : ""}</time>
              </div>
              <div className="notification-item-title">{notification.sourceTitle}</div>
              {notification.sourceContent ? <div className="notification-item-content">{notification.sourceContent}</div> : null}
              <div className="notification-item-meta">
                {notificationMeta(notification)}
                {notification.completedAt ? ` · 已完成 ${new Date(notification.completedAt).toLocaleString()}` : ""}
              </div>
              {!notification.completedAt ? (
                <div className="notification-item-actions">
                  <button className="btn btn-outline" onClick={() => handleCompleteNotification(notification)}>任务已完成</button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title}
        message={confirmState?.message}
        confirmLabel={confirmState?.confirmLabel}
        confirmTone={confirmState?.confirmTone}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
      />

      <ToastStack toasts={toasts} />
      <input ref={fileRef} type="file" accept=".json" style={{ display: "none" }} onChange={handleImportFile} />
    </>
  );
}

createRoot(document.getElementById("app")).render(<App />);
