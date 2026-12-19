import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  catColor,
  collectUnfinishedPastPlans,
  diffDays,
  formatDateInput,
  formatRecurrenceLabel,
  getCellItems,
  getGreeting,
  shiftDayKey
} from "../data.js";
import { detectSmartCaptureIntent, splitCaptureLines } from "../smartCapture.js";
import { aiParseInput, aiPlanToday } from "../sync.js";
import { Checkbox, CustomDatePicker, CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { MentionInput } from "../components/MentionInput.jsx";
import { DeadlineChip, EmptyState, PriorityBadge } from "../components/UI.jsx";

const PRIO_WEIGHT = { 高: 0, 中: 1, 低: 2 };
const ONBOARDING_KEY_PREFIX = "wm_onboarding_dismissed_v1";
// Temporarily keep the 3-step onboarding card pinned for everyone during team rollout;
// flip to false once colleagues are familiar to re-enable "我知道了" dismissal.
const LOCK_ONBOARDING_GUIDE = true;

function loadOnboardingDismissed(userId) {
  try {
    return localStorage.getItem(`${ONBOARDING_KEY_PREFIX}:${userId || "anon"}`) === "1";
  } catch {
    return false;
  }
}

function saveOnboardingDismissed(userId) {
  try {
    localStorage.setItem(`${ONBOARDING_KEY_PREFIX}:${userId || "anon"}`, "1");
  } catch {
    // ignore storage quota errors
  }
}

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

export function TodayView({
  user,
  workspaceUser,
  isImpersonating = false,
  readOnly = false,
  tasks,
  collabTasks = [],
  inbox = [],
  categories = [],
  categoryColors,
  projects = [],
  mentionUsers = [],
  todayKey,
  notifications,
  onToggleItemDone,
  onQuickAddPlan,
  onAddInboxItem,
  onAddInboxItemsBatch,
  onToggleInboxItem,
  onEditInboxItem,
  onClearCompletedInbox,
  onDeleteInboxItem,
  onConvertInboxToTask,
  onDeferItemToDay,
  onUpdateDeferralStatus,
  onCarryOverAll,
  onArchiveTask,
  onOpenTask,
  onOpenCollabTask,
  onOpenPlanDrawer,
  onCreateTask,
  onLoadSample,
  onOpenNotifications,
  onOpenAiAssistant,
  onJumpToNotification,
  onCompleteNotification,
  onGoToReport,
  onImportTasks,
  onImportCaptureItems,
  onApplyTodayPlans,
  onRefreshAiStatus,
  onToast
}) {
  const [selectedTaskId, setSelectedTaskId] = useState("__inbox__");
  const [quickTitle, setQuickTitle] = useState("");
  const [showCarryOver, setShowCarryOver] = useState(true);
  const [showAllCarryOver, setShowAllCarryOver] = useState(false);
  const [showOldCompletedInbox, setShowOldCompletedInbox] = useState(false);
  const [editingInboxId, setEditingInboxId] = useState(null);
  const [editingInboxText, setEditingInboxText] = useState("");
  const [guideDismissed, setGuideDismissed] = useState(() => loadOnboardingDismissed(user?.id));

  // Inline smart capture state (lives inside the quick-add card, no modal jump)
  const [captureSourceText, setCaptureSourceText] = useState("");
  const [captureBusy, setCaptureBusy] = useState(false);
  const [captureResult, setCaptureResult] = useState(null);
  const [selectedCaptureIdx, setSelectedCaptureIdx] = useState(() => new Set());
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef(null);
  const intentionalStopRef = useRef(false);
  const captureAbortRef = useRef(null);
  const captureConfirmingRef = useRef(false);

  // Inline today focus planner state (expands right inside the today card)
  const [plannerOpen, setPlannerOpen] = useState(false);
  const [plannerBusy, setPlannerBusy] = useState(false);
  const [plannerResult, setPlannerResult] = useState(null);
  const [selectedPlanIdx, setSelectedPlanIdx] = useState(() => new Set());
  const plannerAbortRef = useRef(null);
  const plannerConfirmingRef = useRef(false);

  const supportsSpeech = typeof window !== "undefined" && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

  function stopSpeech() {
    if (!recognitionRef.current) return;
    intentionalStopRef.current = true;
    try { recognitionRef.current.stop(); } catch { /* ignore */ }
    recognitionRef.current = null;
    setListening(false);
  }

  useEffect(() => {
    if (captureAbortRef.current) {
      captureAbortRef.current.abort();
      captureAbortRef.current = null;
    }
    if (plannerAbortRef.current) {
      plannerAbortRef.current.abort();
      plannerAbortRef.current = null;
    }
    stopSpeech();
    setCaptureBusy(false);
    setCaptureResult(null);
    setCaptureSourceText("");
    setSelectedCaptureIdx(new Set());
    setPlannerOpen(false);
    setPlannerBusy(false);
    setPlannerResult(null);
    setSelectedPlanIdx(new Set());
  }, [workspaceUser?.id, todayKey]);

  useEffect(() => () => {
    if (captureAbortRef.current) {
      captureAbortRef.current.abort();
      captureAbortRef.current = null;
    }
    if (plannerAbortRef.current) {
      plannerAbortRef.current.abort();
      plannerAbortRef.current = null;
    }
    stopSpeech();
  }, []);

  function startEditInbox(item) {
    if (readOnly || !item?.id) return;
    setEditingInboxId(item.id);
    setEditingInboxText(item.text || "");
  }

  function commitEditInbox(item) {
    const trimmed = editingInboxText.trim();
    setEditingInboxId(null);
    if (!trimmed || trimmed === item.text) return;
    onEditInboxItem?.(item.id, trimmed);
  }

  function dismissGuide() {
    setGuideDismissed(true);
    saveOnboardingDismissed(user?.id);
  }

  const activeTasks = useMemo(
    () => tasks.filter((task) => task.status !== "已完成"),
    [tasks]
  );

  const projectById = useMemo(
    () => new Map(projects.map((p) => [Number(p.id), p])),
    [projects]
  );

  const effectiveTargetId = useMemo(() => {
    if (selectedTaskId === "__inbox__") return "__inbox__";
    if (selectedTaskId && activeTasks.some((t) => t.id === selectedTaskId)) return selectedTaskId;
    return "__inbox__";
  }, [selectedTaskId, activeTasks]);

  const todayGroups = useMemo(() => {
    const groups = [];
    for (const task of tasks) {
      const items = getCellItems(task, todayKey);
      if (items?.length) groups.push({ task, items });
    }
    return groups.sort((a, b) => {
      if (Boolean(a.task.blocked) !== Boolean(b.task.blocked)) return a.task.blocked ? -1 : 1;
      const aOverdue = a.task.deadlineMode === "date" && a.task.deadlineDate && a.task.deadlineDate < todayKey;
      const bOverdue = b.task.deadlineMode === "date" && b.task.deadlineDate && b.task.deadlineDate < todayKey;
      if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;
      const pa = PRIO_WEIGHT[a.task.priority] ?? 1;
      const pb = PRIO_WEIGHT[b.task.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      return String(a.task.name || "").localeCompare(String(b.task.name || ""), "zh-Hans-CN");
    });
  }, [tasks, todayKey]);

  const activeInbox = useMemo(
    () => inbox.filter((item) => !item.done || item.doneDay === todayKey || (!item.doneDay && item.day === todayKey)),
    [inbox, todayKey]
  );

  const olderCompletedInbox = useMemo(
    () => inbox.filter((item) => item.done && item.doneDay !== todayKey && (item.doneDay || item.day !== todayKey)),
    [inbox, todayKey]
  );

  const totalCompletedInboxCount = useMemo(
    () => inbox.filter((item) => item.done).length,
    [inbox]
  );

  const stats = useMemo(() => {
    let total = 0;
    let done = 0;
    for (const group of todayGroups) {
      total += group.items.length;
      done += group.items.filter((item) => item.done).length;
    }
    for (const item of activeInbox) {
      total += 1;
      if (item.done) done += 1;
    }
    return { total, done, pending: total - done };
  }, [todayGroups, activeInbox]);

  const blockedTasks = useMemo(
    () => activeTasks.filter((t) => t.blocked),
    [activeTasks]
  );

  const pastUnfinished = useMemo(
    () => collectUnfinishedPastPlans(tasks, todayKey, 14),
    [tasks, todayKey]
  );

  const deadlineAlerts = useMemo(() => {
    const list = [];
    for (const task of activeTasks) {
      if (task.deadlineMode !== "date" || !task.deadlineDate) continue;
      const delta = diffDays(todayKey, task.deadlineDate);
      if (delta <= 7) list.push({ task, delta });
    }
    return list.sort((a, b) => a.delta - b.delta);
  }, [activeTasks, todayKey]);

  // Deduplicated count of tasks that are overdue/near-due OR blocked
  const riskTaskCount = useMemo(() => {
    const ids = new Set();
    deadlineAlerts.forEach((a) => ids.add(a.task.id));
    blockedTasks.forEach((t) => ids.add(t.id));
    return ids.size;
  }, [deadlineAlerts, blockedTasks]);

  const openMentions = useMemo(
    () => notifications.filter((item) => !item.completedAt && item.sourceType !== "mention_done").slice(0, 6),
    [notifications]
  );

  const todayDateObj = new Date(`${todayKey}T00:00:00`);
  const formattedToday = todayDateObj.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long"
  });

  const unscheduledActiveTasks = useMemo(
    () => activeTasks.filter((task) => !getCellItems(task, todayKey)?.length),
    [activeTasks, todayKey]
  );

  const smartIntent = useMemo(
    () => detectSmartCaptureIntent(quickTitle),
    [quickTitle]
  );

  const capturePastedLines = useMemo(
    () => splitCaptureLines(captureSourceText),
    [captureSourceText]
  );

  const canRunTodayPlanner = !readOnly && (activeTasks.length > 0 || pastUnfinished.length > 0);

  function toggleVoiceCapture() {
    if (!supportsSpeech) {
      onToast?.("当前浏览器不支持原生语音识别（推荐使用 Chrome / Edge）", "warning");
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
          setQuickTitle((prev) => (prev ? `${prev} ${joined}` : joined));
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
      onToast?.("无法启动语音识别，请检查浏览器麦克风权限", "warning");
    }
  }

  function cancelInlineCapture() {
    if (captureAbortRef.current) {
      captureAbortRef.current.abort();
      captureAbortRef.current = null;
    }
    setCaptureBusy(false);
    setCaptureResult(null);
    setCaptureSourceText("");
    setSelectedCaptureIdx(new Set());
  }

  async function runInlineSmartParse(rawInput) {
    const clean = String(rawInput ?? quickTitle).trim();
    if (!clean || readOnly) return;
    stopSpeech();
    if (captureAbortRef.current) captureAbortRef.current.abort();
    const controller = new AbortController();
    captureAbortRef.current = controller;
    captureConfirmingRef.current = false;
    setCaptureSourceText(clean);
    setCaptureBusy(true);
    setCaptureResult(null);
    try {
      const res = await aiParseInput({ text: clean, todayKey, categories }, { signal: controller.signal });
      if (captureAbortRef.current !== controller) return;
      const normalizedTasks = (res.tasks || []).map((t) => ({
        ...t,
        kind: t.kind === "inbox" ? "inbox" : "task",
        day: t.day || t.deadlineDate || t.dailyPlans?.[0]?.day || todayKey
      }));
      setCaptureResult({ ...res, tasks: normalizedTasks });
      setSelectedCaptureIdx(new Set(normalizedTasks.map((_, idx) => idx)));
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError") return;
      onToast?.(err?.message || "智能识别失败，请稍后重试", "error");
    } finally {
      if (captureAbortRef.current === controller) {
        captureAbortRef.current = null;
        setCaptureBusy(false);
      }
      onRefreshAiStatus?.();
    }
  }

  function toggleCaptureIdx(idx) {
    setSelectedCaptureIdx((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  function updateCaptureTask(idx, patch) {
    setCaptureResult((prev) => {
      if (!prev?.tasks) return prev;
      return {
        ...prev,
        tasks: prev.tasks.map((t, i) => (i === idx ? { ...t, ...patch } : t))
      };
    });
  }

  function setAllCaptureKind(nextKind) {
    setCaptureResult((prev) => {
      if (!prev?.tasks) return prev;
      return {
        ...prev,
        tasks: prev.tasks.map((t) => ({ ...t, kind: nextKind }))
      };
    });
  }

  const selectedCaptureCounts = useMemo(() => {
    let inboxCount = 0;
    let taskCount = 0;
    (captureResult?.tasks || []).forEach((t, idx) => {
      if (!selectedCaptureIdx.has(idx)) return;
      if (t.kind === "inbox") inboxCount += 1;
      else taskCount += 1;
    });
    return { inboxCount, taskCount, total: inboxCount + taskCount };
  }, [captureResult, selectedCaptureIdx]);

  function confirmInlineCapture() {
    if (captureConfirmingRef.current) return;
    const picked = (captureResult?.tasks || []).filter((_, idx) => selectedCaptureIdx.has(idx));
    if (!picked.length) return;
    const inboxItems = [];
    const taskItems = [];
    for (const item of picked) {
      const cleanName = String(item.name || "").trim();
      if (!cleanName) continue;
      const itemDay = item.day || item.deadlineDate || item.dailyPlans?.[0]?.day || todayKey;
      if (item.kind === "inbox") {
        inboxItems.push({ text: cleanName, day: itemDay });
      } else {
        const plans = Array.isArray(item.dailyPlans) && item.dailyPlans.length
          ? item.dailyPlans
          : (itemDay ? [{ day: itemDay, title: cleanName, content: "" }] : []);
        taskItems.push({ ...item, name: cleanName, dailyPlans: plans, checklist: [] });
      }
    }
    if (!inboxItems.length && !taskItems.length) return;
    captureConfirmingRef.current = true;
    if (onImportCaptureItems) {
      onImportCaptureItems({ tasks: taskItems, inboxItems });
    } else {
      if (inboxItems.length) {
        if (onAddInboxItemsBatch) onAddInboxItemsBatch(inboxItems, todayKey);
        else inboxItems.forEach((entry) => onAddInboxItem?.(entry.text, entry.day || todayKey));
      }
      if (taskItems.length) onImportTasks?.(taskItems);
    }
    setQuickTitle("");
    setCaptureSourceText("");
    setCaptureResult(null);
    setSelectedCaptureIdx(new Set());
    captureConfirmingRef.current = false;
  }

  function handleAddCapturedAsInbox() {
    if (readOnly || !capturePastedLines.length) return;
    if (onAddInboxItemsBatch) {
      onAddInboxItemsBatch(capturePastedLines, todayKey);
    } else {
      capturePastedLines.forEach((line) => onAddInboxItem?.(line, todayKey));
    }
    setQuickTitle("");
    cancelInlineCapture();
  }

  function handleQuickInputPaste(event) {
    if (readOnly) return;
    const pasted = event.clipboardData?.getData("text/plain") || "";
    const lines = splitCaptureLines(pasted);
    if (lines.length >= 2) {
      event.preventDefault();
      const combined = quickTitle.trim() ? `${quickTitle.trim()}\n${pasted.trim()}` : pasted.trim();
      setQuickTitle("");
      runInlineSmartParse(combined);
    }
  }

  function closeInlinePlanner() {
    if (plannerAbortRef.current) {
      plannerAbortRef.current.abort();
      plannerAbortRef.current = null;
    }
    setPlannerOpen(false);
    setPlannerBusy(false);
    setPlannerResult(null);
    setSelectedPlanIdx(new Set());
  }

  async function runInlineTodayPlanner() {
    if (readOnly || !canRunTodayPlanner) return;
    if (plannerAbortRef.current) plannerAbortRef.current.abort();
    const controller = new AbortController();
    plannerAbortRef.current = controller;
    plannerConfirmingRef.current = false;
    setPlannerOpen(true);
    setPlannerBusy(true);
    try {
      const past = collectUnfinishedPastPlans(tasks, todayKey, 7).map((entry) => ({
        taskId: entry.task.id,
        taskName: entry.task.name,
        day: entry.day,
        title: entry.item.title || entry.item.content
      }));
      const res = await aiPlanToday({ todayKey, tasks, pastUnfinished: past }, { signal: controller.signal });
      if (plannerAbortRef.current !== controller) return;
      setPlannerResult(res);
      setSelectedPlanIdx(new Set((res.recommendations || []).map((_, idx) => idx)));
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError") return;
      onToast?.(err?.message || "生成今日建议失败", "error");
      if (!plannerResult) setPlannerOpen(false);
    } finally {
      if (plannerAbortRef.current === controller) {
        plannerAbortRef.current = null;
        setPlannerBusy(false);
      }
      onRefreshAiStatus?.();
    }
  }

  function togglePlanIdx(idx) {
    setSelectedPlanIdx((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  function confirmInlineTodayPlan() {
    if (plannerConfirmingRef.current) return;
    const picked = (plannerResult?.recommendations || []).filter((_, idx) => selectedPlanIdx.has(idx));
    if (!picked.length) return;
    plannerConfirmingRef.current = true;
    onApplyTodayPlans?.(picked, todayKey);
    closeInlinePlanner();
    plannerConfirmingRef.current = false;
  }

  function handleQuickAdd(event) {
    event.preventDefault();
    if (readOnly) return;
    const title = quickTitle.trim();
    if (!title) return;
    if (effectiveTargetId === "__inbox__") {
      onAddInboxItem?.(title, todayKey);
    } else {
      onQuickAddPlan(effectiveTargetId, todayKey, title);
    }
    setQuickTitle("");
    if (captureResult) cancelInlineCapture();
  }

  const displayName = workspaceUser?.id !== user?.id
    ? `${workspaceUser?.displayName || workspaceUser?.username} 的今日聚焦`
    : `${getGreeting()}，${user?.displayName || user?.username}`;

  const visibleCarryOver = showAllCarryOver ? pastUnfinished : pastUnfinished.slice(0, 8);

  return (
    <div className="stage-scroll">
      <div className="stage-container">
        {/* Hero Pulse */}
        <div className="card today-hero">
          <div className="today-hero-left">
            <div>
              <div className="today-greeting">{displayName}</div>
              <div className="today-date-sub">
                {formattedToday} · {stats.total ? `今日计划已完成 ${stats.done} / ${stats.total}` : "今天还没有排期，先写下最重要的 1-3 件事吧"}
                {blockedTasks.length > 0 ? ` · ${blockedTasks.length} 项阻塞中` : ""}
              </div>
            </div>
          </div>

          <div className="today-stats">
            <div className="stat-pill">
              <span className={`stat-pill-val tabular ${stats.pending > 0 ? "accent" : "success"}`}>{stats.pending}</span>
              <span className="stat-pill-label">今日待办</span>
            </div>
            <div className="stat-pill">
              <span className={`stat-pill-val tabular ${deadlineAlerts.some((a) => a.delta < 0) || blockedTasks.length > 0 ? "danger" : ""}`}>
                {riskTaskCount}
              </span>
              <span className="stat-pill-label">临期 / 阻塞</span>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ height: "auto", padding: "10px 14px" }}
              onClick={onGoToReport}
            >
              <Icon.FileText size={15} /> 生成日报
            </button>
          </div>
        </div>

        {/* 10-Second Onboarding Guide Card (pinned during rollout via LOCK_ONBOARDING_GUIDE) */}
        {!readOnly && !isImpersonating && (LOCK_ONBOARDING_GUIDE || !guideDismissed) ? (
          <div className="card onboarding-guide">
            <div className="onboarding-guide-head">
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700, color: "var(--ink-primary)" }}>
                <Icon.Compass size={14} style={{ color: "var(--accent)" }} />
                <span>3 步看懂怎么用工作台</span>
              </div>
              {!LOCK_ONBOARDING_GUIDE ? (
                <button type="button" className="btn btn-ghost btn-sm" onClick={dismissGuide}>
                  我知道了
                </button>
              ) : null}
            </div>
            <div className="onboarding-guide-grid">
              <div className="onboarding-step">
                <span className="onboarding-step-num">1</span>
                <div>
                  <div className="onboarding-step-title">零散小事 · 临时待办</div>
                  <div className="onboarding-step-desc">在下方直接输入回车，勾完自动计入日报与周报，不用填表单。</div>
                </div>
              </div>
              <div className="onboarding-step">
                <span className="onboarding-step-num">2</span>
                <div>
                  <div className="onboarding-step-title">跨天工作 · 新建任务</div>
                  <div className="onboarding-step-desc">点右上角「新建任务」写个标题就能建好，默认出现在今天，可在周历按天推进。</div>
                </div>
              </div>
              <div className="onboarding-step">
                <span className="onboarding-step-num">3</span>
                <div>
                  <div className="onboarding-step-title">团队协同与一键汇报</div>
                  <div className="onboarding-step-desc">跨部门多人大项进「项目空间」；下班或周五点「工作汇报」一键汇总。</div>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {/* Main 2-column grid */}
        <div className="today-grid">
          <div className="today-col">
            {/* Carry-over unfinished plans from past 14 days */}
            {pastUnfinished.length > 0 ? (
              <div className="card carryover-card">
                <div className="card-header">
                  <div className="card-title">
                    <Icon.RotateCcw size={15} style={{ color: "var(--warning)" }} />
                    <span>近 14 天有 {pastUnfinished.length} 项未完成计划</span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    {!readOnly ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => onCarryOverAll(pastUnfinished, todayKey, 14)}
                      >
                        全部顺延到今天
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setShowCarryOver((prev) => !prev)}
                    >
                      {showCarryOver ? "收起" : "展开"}
                    </button>
                  </div>
                </div>
                {showCarryOver ? (
                  <div className="card-body" style={{ paddingTop: 6, paddingBottom: 6 }}>
                    {visibleCarryOver.map(({ task, day, rawIndex, item }) => (
                      <div key={`${task.id}-${day}-${rawIndex}`} className="carryover-row">
                        <div className="carryover-info">
                          <div className="carryover-title">{item.title || item.content}</div>
                          <div className="carryover-meta">
                            {task.name} · 原定 {formatDateInput(day)}{item.status === "waiting" ? " · 待跟进" : ""}
                          </div>
                        </div>
                        {!readOnly ? (
                          <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              title="直接标为已完成"
                              onClick={() => onUpdateDeferralStatus?.(task.id, day, rawIndex, "done")}
                            >
                              <Icon.Check size={12} /> 完成
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onDeferItemToDay(task.id, day, rawIndex, todayKey, "carry_over")}
                            >
                              移到今天
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              title="取消该计划"
                              aria-label="取消该计划"
                              onClick={() => onUpdateDeferralStatus?.(task.id, day, rawIndex, "canceled")}
                            >
                              <Icon.X size={12} />
                            </button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                    {pastUnfinished.length > 8 ? (
                      <div style={{ textAlign: "center", paddingTop: 6 }}>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setShowAllCarryOver((v) => !v)}
                        >
                          {showAllCarryOver ? "收起部分" : `展开全部 ${pastUnfinished.length} 项`}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Today's Plan Stream + Smart Capture */}
            <div className="card">
              {!readOnly ? (
                <>
                  <form className="quick-add-bar" onSubmit={handleQuickAdd}>
                    <div className="quick-add-input-shell">
                      <MentionInput
                        className="quick-add-input has-inline-tools"
                        users={mentionUsers}
                        currentUser={user}
                        value={quickTitle}
                        onChange={setQuickTitle}
                        onPaste={handleQuickInputPaste}
                        onKeyDown={(event) => {
                          if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && quickTitle.trim()) {
                            event.preventDefault();
                            runInlineSmartParse(quickTitle);
                          }
                        }}
                        placeholder={
                          effectiveTargetId === "__inbox__"
                            ? "写一条临时待办，回车即加；带时间/@同事或粘贴多行可智能拆解…"
                            : "为所选任务加一条今日推进，打 @ 可提及同事…"
                        }
                      />
                      <div className="quick-add-inline-tools">
                        {quickTitle.trim() ? (
                          <button
                            type="button"
                            className="quick-add-tool-btn is-ai"
                            disabled={captureBusy}
                            title="智能识别时间、优先级和@同事，拆为正式任务 (Ctrl/⌘ + Enter)"
                            aria-label="智能识别拆为任务"
                            onClick={() => runInlineSmartParse(quickTitle)}
                          >
                            <Icon.Sparkles size={14} />
                          </button>
                        ) : null}
                        {supportsSpeech ? (
                          <button
                            type="button"
                            className={`quick-add-tool-btn ${listening ? "mic-recording" : ""}`}
                            title={listening ? "停止语音输入" : "语音输入"}
                            aria-label={listening ? "停止语音输入" : "语音输入"}
                            onClick={toggleVoiceCapture}
                          >
                            <Icon.Mic size={14} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {activeTasks.length > 0 ? (
                      <CustomSelect
                        variant="compact"
                        className="quick-add-select"
                        style={{ height: 36, maxWidth: 196, minWidth: 142 }}
                        value={effectiveTargetId}
                        onChange={setSelectedTaskId}
                        options={[
                          { value: "__inbox__", label: "⚡ 临时待办" },
                          ...activeTasks.map((task) => ({
                            value: task.id,
                            label: task.name,
                            color: catColor(task.category, categoryColors)
                          }))
                        ]}
                        ariaLabel="选择归属位置"
                      />
                    ) : null}
                    <button type="submit" className="btn btn-primary" disabled={!quickTitle.trim()}>
                      <Icon.Plus size={15} /> 添加
                    </button>
                  </form>

                  {/* Whisper-quiet contextual suggestion when structured cues are typed */}
                  {!captureBusy && !captureResult && effectiveTargetId === "__inbox__" && smartIntent.shouldSuggest ? (
                    <div className="smart-capture-hint">
                      <span className="smart-capture-hint-copy">
                        识别到 <strong>{smartIntent.signals.join("、")}</strong> · 回车直接记今日待办，或点智能识别自动换算日期并选临时待办/正式任务
                      </span>
                      <button
                        type="button"
                        className="btn btn-ai-subtle btn-sm"
                        onClick={() => runInlineSmartParse(quickTitle)}
                      >
                        <Icon.Sparkles size={12} /> 智能识别
                      </button>
                    </div>
                  ) : null}

                  {/* Inline Smart Capture Preview (no modal jump) */}
                  {(captureBusy || captureResult) ? (
                    <div className="inline-ai-panel">
                      {captureBusy ? (
                        <div className="inline-ai-head">
                          <span className="ai-badge">
                            <Icon.Sparkles size={12} /> 正在识别内容并生成排期建议…
                          </span>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={cancelInlineCapture}>
                            取消
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="inline-ai-head">
                            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                              <span className="ai-badge">
                                <Icon.Sparkles size={12} /> {captureResult?.engine === "ai" ? "智能识别" : "规则识别"}
                              </span>
                              <span className="inline-ai-summary">{captureResult?.summary || "解析完成"}</span>
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                              {(captureResult?.tasks || []).length >= 2 ? (
                                (captureResult?.tasks || []).some((t) => t.kind !== "inbox") ? (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => setAllCaptureKind("inbox")}
                                  >
                                    全部设为临时待办
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => setAllCaptureKind("task")}
                                  >
                                    全部设为正式任务
                                  </button>
                                )
                              ) : capturePastedLines.length >= 2 ? (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  onClick={handleAddCapturedAsInbox}
                                >
                                  改为逐条临时待办 ({capturePastedLines.length})
                                </button>
                              ) : null}
                              <button type="button" className="btn btn-ghost btn-sm" onClick={cancelInlineCapture}>
                                收起
                              </button>
                              {(captureResult?.tasks || []).length > 0 ? (
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={!selectedCaptureCounts.total}
                                  onClick={confirmInlineCapture}
                                >
                                  <Icon.Check size={13} />{" "}
                                  {selectedCaptureCounts.inboxCount > 0 && selectedCaptureCounts.taskCount === 0
                                    ? `添加临时待办 (${selectedCaptureCounts.inboxCount})`
                                    : selectedCaptureCounts.taskCount > 0 && selectedCaptureCounts.inboxCount === 0
                                      ? `创建正式任务 (${selectedCaptureCounts.taskCount})`
                                      : selectedCaptureCounts.total > 0
                                        ? `确认添加 (${selectedCaptureCounts.inboxCount} 待办 · ${selectedCaptureCounts.taskCount} 任务)`
                                        : "确认添加 (0)"}
                                </button>
                              ) : null}
                            </div>
                          </div>

                          {!(captureResult?.tasks || []).length ? (
                            <div className="inline-ai-empty">
                              未识别出可创建的事项条目，可直接按临时待办添加或补充具体内容后重试。
                            </div>
                          ) : (
                            <div className="inline-ai-list">
                              {(captureResult?.tasks || []).map((t, idx) => {
                                const checked = selectedCaptureIdx.has(idx);
                                const isInbox = t.kind === "inbox";
                                const matchedProject = t.projectId ? projectById.get(Number(t.projectId)) : null;
                                const dateValue = isInbox ? (t.day || t.deadlineDate || "") : (t.deadlineDate || t.day || "");
                                return (
                                  <div
                                    key={idx}
                                    className={`ai-result-card compact ${checked ? "selected" : ""}`}
                                    onClick={() => toggleCaptureIdx(idx)}
                                    style={{ cursor: "pointer" }}
                                  >
                                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: (!isInbox && (t.participants || t.dailyPlans?.length)) ? 5 : 0, flexWrap: "wrap" }}>
                                      <Checkbox checked={checked} readOnly />
                                      <input
                                        className="ai-inline-title-input"
                                        value={t.name || ""}
                                        aria-label={isInbox ? "微调临时待办内容" : "微调任务名称"}
                                        onClick={(e) => e.stopPropagation()}
                                        onChange={(e) => updateCaptureTask(idx, { name: e.target.value })}
                                      />
                                      <div className="capture-kind-switch" role="group" aria-label="选择录入类型" onClick={(e) => e.stopPropagation()}>
                                        <button
                                          type="button"
                                          className={`capture-kind-btn ${isInbox ? "active inbox" : ""}`}
                                          aria-pressed={isInbox}
                                          onClick={() => updateCaptureTask(idx, { kind: "inbox" })}
                                        >
                                          ⚡ 临时待办
                                        </button>
                                        <button
                                          type="button"
                                          className={`capture-kind-btn ${!isInbox ? "active task" : ""}`}
                                          aria-pressed={!isInbox}
                                          onClick={() => updateCaptureTask(idx, { kind: "task" })}
                                        >
                                          正式任务
                                        </button>
                                      </div>
                                      {!isInbox ? (
                                        <>
                                          <PriorityBadge priority={t.priority} />
                                          <span className="badge badge-neutral">{t.category}</span>
                                          {matchedProject ? (
                                            <span className="badge-project">
                                              <span className="pill-dot" style={{ background: matchedProject.color }} />
                                              {matchedProject.name}
                                            </span>
                                          ) : null}
                                        </>
                                      ) : null}
                                      <span onClick={(e) => e.stopPropagation()} style={{ width: 158, flexShrink: 0 }}>
                                        <CustomDatePicker
                                          variant="sm"
                                          value={dateValue}
                                          onChange={(val) => {
                                            const cleanVal = val || "";
                                            updateCaptureTask(idx, {
                                              day: cleanVal,
                                              deadlineMode: cleanVal ? "date" : "none",
                                              deadlineDate: cleanVal,
                                              dailyPlans: cleanVal && (!t.dailyPlans?.length || t.dailyPlans.length === 1)
                                                ? [{ day: cleanVal, title: t.dailyPlans?.[0]?.title || t.name || "", content: t.dailyPlans?.[0]?.content || "" }]
                                                : t.dailyPlans
                                            });
                                          }}
                                          placeholder={isInbox ? "计划日期" : "截止日期"}
                                          clearable
                                          ariaLabel={isInbox ? "微调待办日期" : "微调截止日期"}
                                        />
                                      </span>
                                    </div>
                                    {!isInbox && t.participants ? (
                                      <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginBottom: 3, paddingLeft: 26 }}>协作者：{t.participants}</div>
                                    ) : null}
                                    {!isInbox && t.dailyPlans?.length ? (
                                      <div style={{ fontSize: 12, color: "var(--accent)", display: "flex", flexWrap: "wrap", gap: "3px 12px", paddingLeft: 26 }}>
                                        {t.dailyPlans.map((p, pIdx) => (
                                          <span key={pIdx} className="tabular">📅 {p.day}：{p.title}</span>
                                        ))}
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ) : null}
                </>
              ) : null}

              {/* Inline Today Focus Planner (expands in place, zero modal) */}
              {!readOnly && plannerOpen ? (
                <div className="inline-ai-panel">
                  {plannerBusy ? (
                    <div className="inline-ai-head">
                      <span className="ai-badge">
                        <Icon.Sparkles size={12} /> 正在分析你现有的 {activeTasks.length} 项任务、截止日与阻塞情况…
                      </span>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={closeInlinePlanner}>
                        取消
                      </button>
                    </div>
                  ) : plannerResult ? (
                    <>
                      <div className="inline-ai-head">
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span className="ai-badge">
                            <Icon.Sparkles size={12} /> {plannerResult.engine === "ai" ? "今日聚焦建议" : "优先级聚焦建议"}
                          </span>
                          <span className="inline-ai-summary">
                            已挑出 {plannerResult.recommendations?.length || 0} 项建议，勾选后直接加入今日排期
                          </span>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={runInlineTodayPlanner}>
                            <Icon.Refresh size={12} /> 重新挑
                          </button>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={closeInlinePlanner}>
                            收起
                          </button>
                          {(plannerResult.recommendations || []).length > 0 ? (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={!selectedPlanIdx.size}
                              onClick={confirmInlineTodayPlan}
                            >
                              <Icon.Check size={13} /> 加入今日排期 ({selectedPlanIdx.size})
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {plannerResult.greetingAdvice ? (
                        <div className="inline-ai-note">
                          {plannerResult.greetingAdvice}
                        </div>
                      ) : null}

                      {!(plannerResult.recommendations || []).length ? (
                        <div className="inline-ai-empty">
                          当前没有需要紧急安排的待办任务，可先在上方新建或补充任务。
                        </div>
                      ) : (
                        <div className="inline-ai-list">
                          {(plannerResult.recommendations || []).map((rec, idx) => {
                            const checked = selectedPlanIdx.has(idx);
                            return (
                              <div
                                key={`${rec.taskId}-${idx}`}
                                className={`ai-result-card compact ${checked ? "selected" : ""}`}
                                onClick={() => togglePlanIdx(idx)}
                                style={{ cursor: "pointer" }}
                              >
                                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 3, flexWrap: "wrap" }}>
                                  <Checkbox checked={checked} readOnly />
                                  <span className="badge badge-active">{rec.priorityTag}</span>
                                  <strong style={{ fontSize: 13.5, color: "var(--ink-primary)" }}>{rec.planTitle}</strong>
                                </div>
                                <div style={{ fontSize: 12, color: "var(--ink-secondary)", paddingLeft: 26 }}>
                                  所属任务：{rec.taskName}{rec.reason ? ` · ${rec.reason}` : ""}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  ) : null}
                </div>
              ) : null}

              {/* Quick Temporary Todos Section */}
              {(activeInbox.length > 0 || olderCompletedInbox.length > 0) ? (
                <div style={{ borderBottom: todayGroups.length ? "1px solid var(--border)" : "none" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 14px 6px", fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", flexWrap: "wrap", gap: 6 }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Icon.Inbox size={13} /> 临时待办 ({activeInbox.filter((i) => !i.done).length} 待完成)
                      <span className="badge badge-neutral" style={{ fontWeight: 500, fontSize: 10.5 }}>勾完自动进汇报</span>
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      {olderCompletedInbox.length > 0 ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 22, fontSize: 11.5 }}
                          onClick={() => setShowOldCompletedInbox((v) => !v)}
                        >
                          {showOldCompletedInbox ? "隐藏历史已完成" : `历史已完成 (${olderCompletedInbox.length})`}
                        </button>
                      ) : null}
                      {!readOnly && totalCompletedInboxCount > 0 ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 22, fontSize: 11.5 }}
                          onClick={() => onClearCompletedInbox?.()}
                        >
                          清理已完成 ({totalCompletedInboxCount})
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {[...activeInbox, ...(showOldCompletedInbox ? olderCompletedInbox : [])].map((item) => {
                    const isEditing = editingInboxId === item.id;
                    const dayBadge = formatInboxDayBadge(item.day, todayKey);
                    return (
                      <div key={item.id} className="inbox-row">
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
                              className="inline-add-input"
                              autoFocus
                              value={editingInboxText}
                              onChange={(e) => setEditingInboxText(e.target.value)}
                              onBlur={() => commitEditInbox(item)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitEditInbox(item);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  setEditingInboxId(null);
                                }
                              }}
                            />
                          ) : (
                            <div className="inbox-row-title-line">
                              <div
                                className={`plan-row-title ${item.done ? "done" : ""} ${!readOnly ? "clickable-text" : ""}`}
                                title={!readOnly ? "点击直接修改文字" : undefined}
                                onClick={() => !readOnly && startEditInbox(item)}
                              >
                                {item.text}
                              </div>
                              {dayBadge ? (
                                <span
                                  className={`inbox-day-tag tabular ${dayBadge.overdue && !item.done ? "overdue" : ""}`}
                                  title={`计划日期：${item.day}`}
                                >
                                  {dayBadge.label}
                                </span>
                              ) : null}
                            </div>
                          )}
                        </div>
                        {!readOnly && !isEditing ? (
                          <div className="inbox-row-actions">
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              title="修改文字"
                              aria-label="修改临时待办"
                              onClick={() => startEditInbox(item)}
                            >
                              <Icon.Edit size={13} />
                            </button>
                            {!item.done ? (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                title="升级为可跨天排期的正式任务"
                                onClick={() => onConvertInboxToTask?.(item)}
                              >
                                转正式任务
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              aria-label="删除临时待办"
                              onClick={() => onDeleteInboxItem?.(item.id)}
                            >
                              <Icon.X size={13} />
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {!todayGroups.length && !activeInbox.length ? (
                !plannerOpen ? (
                  <EmptyState
                    icon={<Icon.Target size={22} />}
                    title={tasks.length ? "今天还没有安排待办" : "欢迎来到你的工作台"}
                    description={
                      readOnly
                        ? "该成员今天暂未安排每日计划。"
                        : (canRunTodayPlanner
                            ? `在上方直接写下临时待办（回车即加），或打开「AI 助手」帮你安排今日事项与重点。`
                            : "在上方直接记一条今天的临时待办，或点「新建任务」开始推进跨天工作。")
                    }
                    actions={!readOnly ? (
                      canRunTodayPlanner ? (
                        <>
                          <button type="button" className="btn btn-primary" onClick={() => onOpenAiAssistant?.()}>
                            <Icon.Sparkles size={14} /> AI 助手
                          </button>
                          <button type="button" className="btn btn-secondary" onClick={onCreateTask}>
                            <Icon.Plus size={15} /> 新建任务
                          </button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="btn btn-primary" onClick={onCreateTask}>
                            <Icon.Plus size={15} /> 新建任务
                          </button>
                          {!tasks.length ? (
                            <button type="button" className="btn btn-secondary" onClick={onLoadSample}>
                              载入示例任务
                            </button>
                          ) : null}
                        </>
                      )
                    ) : null}
                  />
                ) : null
              ) : (
                <div>
                  {todayGroups.map(({ task, items }) => {
                    const project = task.projectId ? projectById.get(Number(task.projectId)) : null;
                    const allTodayDone = items.length > 0 && items.every((i) => i.done);
                    const firstTitle = items.length === 1 ? String(items[0].title || items[0].content.split("\n")[0] || "").trim() : "";
                    const isCompactSingle = items.length === 1 && firstTitle === String(task.name || "").trim();

                    if (isCompactSingle) {
                      const onlyItem = items[0];
                      return (
                        <div key={task.id} className="today-task-group compact-single">
                          <div className="plan-check-row">
                            <button
                              type="button"
                              disabled={readOnly}
                              className={`check-circle ${onlyItem.done ? "done" : ""}`}
                              aria-label={onlyItem.done ? "取消完成" : "标记完成"}
                              aria-pressed={onlyItem.done}
                              onClick={() => onToggleItemDone(task.id, todayKey, 0)}
                            >
                              {onlyItem.done ? <Icon.Check size={12} strokeWidth={2.6} /> : null}
                            </button>
                            <div className="plan-row-copy">
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <span className="pill-dot" style={{ background: catColor(task.category, categoryColors) }} />
                                <button
                                  type="button"
                                  className={`today-single-title ${onlyItem.done ? "done" : ""}`}
                                  onClick={() => onOpenTask(task)}
                                >
                                  {task.name}
                                </button>
                                <PriorityBadge priority={task.priority} />
                                {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={11} /> 阻塞</span> : null}
                                {onlyItem.status === "waiting" ? <span className="badge badge-hold">待跟进</span> : null}
                                {project ? (
                                  <span className="badge-project">
                                    <span className="pill-dot" style={{ background: project.color }} />
                                    {project.name}
                                  </span>
                                ) : null}
                                <DeadlineChip task={task} todayKey={todayKey} />
                              </div>
                              {onlyItem.title && onlyItem.content ? (
                                <div className="plan-row-detail" style={{ cursor: readOnly ? "default" : "pointer" }} onClick={() => !readOnly && onOpenPlanDrawer(task.id, todayKey)}>
                                  {onlyItem.content}
                                </div>
                              ) : null}
                            </div>
                            {!readOnly ? (
                              <div className="plan-row-actions always-subtle">
                                {allTodayDone && task.status !== "已完成" ? (
                                  <button
                                    type="button"
                                    className="btn btn-success btn-sm"
                                    title="今日已完成，一键完结归档该任务"
                                    onClick={() => onArchiveTask?.(task.id)}
                                  >
                                    <Icon.Archive size={12} /> 完结归档
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    title="顺延到明天"
                                    onClick={() => onDeferItemToDay(task.id, todayKey, 0, shiftDayKey(todayKey, 1), "deferred_tomorrow", { visibleIndex: true })}
                                  >
                                    <Icon.ArrowRight size={13} /> 明天
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  title="拆分今日步骤或编辑备注"
                                  onClick={() => onOpenPlanDrawer(task.id, todayKey)}
                                >
                                  <Icon.Edit size={13} />
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div key={task.id} className="today-task-group">
                        <div className="today-task-head">
                          <button type="button" className="today-task-title-btn" onClick={() => onOpenTask(task)}>
                            <span className="pill-dot" style={{ background: catColor(task.category, categoryColors) }} />
                            <span className="today-task-name">{task.name}</span>
                            <PriorityBadge priority={task.priority} />
                            {task.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(task.recurrence)}</span> : null}
                            {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={11} /> 阻塞</span> : null}
                            {project ? (
                              <span className="badge-project">
                                <span className="pill-dot" style={{ background: project.color }} />
                                {project.name}
                              </span>
                            ) : null}
                            <DeadlineChip task={task} todayKey={todayKey} />
                          </button>
                          {!readOnly ? (
                            <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                              {allTodayDone && task.status !== "已完成" ? (
                                <button
                                  type="button"
                                  className="btn btn-success btn-sm"
                                  title="今日计划已全部完成，一键完结归档该任务"
                                  onClick={() => onArchiveTask?.(task.id)}
                                >
                                  <Icon.Archive size={12} /> 完结归档
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() => onOpenPlanDrawer(task.id, todayKey)}
                              >
                                <Icon.Edit size={13} /> 编辑
                              </button>
                            </div>
                          ) : null}
                        </div>

                        {items.map((item, index) => (
                          <div key={`${task.id}-${todayKey}-${index}`} className="plan-check-row">
                            <button
                              type="button"
                              disabled={readOnly}
                              className={`check-circle ${item.done ? "done" : ""}`}
                              aria-label={item.done ? "取消完成" : "标记完成"}
                              aria-pressed={item.done}
                              onClick={() => onToggleItemDone(task.id, todayKey, index)}
                            >
                              {item.done ? <Icon.Check size={12} strokeWidth={2.6} /> : null}
                            </button>
                            <div
                              className={`plan-row-copy ${!readOnly ? "clickable-text" : ""}`}
                              title={!readOnly ? "点击编辑今日计划与备注" : undefined}
                              onClick={() => !readOnly && onOpenPlanDrawer(task.id, todayKey)}
                            >
                              <div className={`plan-row-title ${item.done ? "done" : ""}`}>
                                {item.title || item.content.split("\n")[0]}
                                {item.status === "waiting" ? (
                                  <span className="badge badge-hold" style={{ marginLeft: 6 }}>待跟进</span>
                                ) : null}
                              </div>
                              {item.title && item.content ? (
                                <div className="plan-row-detail">{item.content}</div>
                              ) : null}
                            </div>
                            {!readOnly && !item.done ? (
                              <div className="plan-row-actions">
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  title="顺延到明天"
                                  onClick={() => onDeferItemToDay(task.id, todayKey, index, shiftDayKey(todayKey, 1), "deferred_tomorrow", { visibleIndex: true })}
                                >
                                  <Icon.ArrowRight size={13} /> 明天
                                </button>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Subtle in-flow footer strip when today already has items but more active tasks remain unscheduled */}
              {!readOnly && !plannerOpen && (todayGroups.length > 0 || activeInbox.length > 0) && unscheduledActiveTasks.length > 0 ? (
                <div className="today-planner-footer">
                  <span>还有 {unscheduledActiveTasks.length} 项进行中任务未排入今天</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm today-planner-trigger"
                    onClick={runInlineTodayPlanner}
                  >
                    <Icon.Sparkles size={13} /> 挑出今日重点
                  </button>
                </div>
              ) : null}
            </div>

            {/* True Single-Source Collaboration Reference Card (Zero Cloning!) */}
            {Array.isArray(collabTasks) && collabTasks.length > 0 ? (
              <div className="card" style={{ marginTop: 14 }}>
                <div className="card-header">
                  <div className="card-title">
                    <Icon.Users size={15} style={{ color: "var(--accent)" }} />
                    <span>我参与的同事协同</span>
                  </div>
                  <span className="badge badge-active tabular">{collabTasks.length}</span>
                </div>
                <div className="card-body" style={{ paddingTop: 6, paddingBottom: 6 }}>
                  {collabTasks.map((ct) => {
                    const ownerLabel = ct.workspaceUser?.displayName || ct.workspaceUser?.username || "同事";
                    const todayList = Array.isArray(ct.todayItems) ? ct.todayItems : [];
                    return (
                      <div
                        key={`${ct.workspaceUser?.id}:${ct.id}`}
                        className="side-list-item"
                        style={{ padding: "10px 6px" }}
                        onClick={() => onOpenCollabTask?.({ workspaceUserId: ct.workspaceUser?.id, taskId: ct.id, day: todayList.length ? todayKey : null })}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span className="side-list-title" style={{ margin: 0 }}>{ct.name}</span>
                            <PriorityBadge priority={ct.priority} />
                            {ct.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(ct.recurrence)}</span> : null}
                            {ct.blocked ? <span className="badge badge-blocked">阻塞</span> : null}
                            <DeadlineChip task={ct} todayKey={todayKey} />
                          </div>
                          <div className="side-list-sub" style={{ marginTop: 3 }}>
                            发起：{ownerLabel}
                            {ct.status ? ` · ${ct.status}` : ""}
                            {todayList.length > 0 ? ` · 今日 ${todayList.filter((i) => i.done).length}/${todayList.length} 项` : ""}
                            {ct.checklistTotal > 0 ? ` · 清单 ${ct.checklistDone}/${ct.checklistTotal}` : ""}
                          </div>
                        </div>
                        <span className="btn btn-ghost btn-sm" style={{ flexShrink: 0, height: 24, fontSize: 11.5 }}>
                          共编 →
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>

          {/* Right rail: Open @ Mentions (own workspace only) + Deadline alerts */}
          <div className="today-col">
            {!isImpersonating ? (
              <div className="card">
                <div className="card-header">
                  <div className="card-title">
                    <Icon.At size={15} style={{ color: "var(--accent)" }} />
                    <span>协作待办（同事 @ 我）</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="badge badge-neutral tabular">{openMentions.length}</span>
                    {onOpenNotifications ? (
                      <button type="button" className="btn btn-ghost btn-sm" style={{ height: 22, padding: "0 6px", fontSize: 11.5 }} onClick={onOpenNotifications}>
                        全部通知
                      </button>
                    ) : null}
                  </div>
                </div>
                <div className="card-body" style={{ paddingTop: 6, paddingBottom: 6 }}>
                  {!openMentions.length ? (
                    <div style={{ padding: "18px 0", textAlign: "center", fontSize: 12.5, color: "var(--ink-muted)" }}>
                      暂无待处理的协作 @ 提醒
                    </div>
                  ) : openMentions.map((item) => (
                    <div key={item.id} className="side-list-item" onClick={() => onJumpToNotification(item)}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="side-list-title">{item.sourceTitle}</div>
                        <div className="side-list-sub">
                          {item.actorUser?.displayName || item.actorUser?.username}
                          {item.sourceType === "comment" ? " · 评论" : ""}
                          {item.sourceMeta ? ` · ${item.sourceMeta}` : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={(event) => {
                          event.stopPropagation();
                          onCompleteNotification(item);
                        }}
                      >
                        完成
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="card">
              <div className="card-header">
                <div className="card-title">
                  <Icon.Clock size={15} style={{ color: "var(--warning)" }} />
                  <span>临期与逾期提醒</span>
                </div>
                <span className="badge badge-neutral tabular">{deadlineAlerts.length}</span>
              </div>
              <div className="card-body" style={{ paddingTop: 6, paddingBottom: 6 }}>
                {!deadlineAlerts.length ? (
                  <div style={{ padding: "18px 0", textAlign: "center", fontSize: 12.5, color: "var(--ink-muted)" }}>
                    未来 7 天内没有临期或逾期任务
                  </div>
                ) : deadlineAlerts.map(({ task, delta }) => (
                  <div key={task.id} className="side-list-item" onClick={() => onOpenTask(task)}>
                    <div style={{ minWidth: 0 }}>
                      <div className="side-list-title">{task.name}</div>
                      <div className="side-list-sub">{task.category} · {task.responsible || "未指定负责人"}</div>
                    </div>
                    <span className={`badge tabular ${delta < 0 ? "badge-high" : "badge-mid"}`}>
                      {delta < 0 ? `逾期 ${Math.abs(delta)} 天` : delta === 0 ? "今日截止" : `剩 ${delta} 天`}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
