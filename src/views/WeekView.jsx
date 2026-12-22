import React, { useMemo, useRef, useState } from "react";
import { catColor, dateKey, dayLabel, formatRecurrenceLabel, getCellItems } from "../data.js";
import { Icon } from "../components/Icons.jsx";
import { MentionInput } from "../components/MentionInput.jsx";
import { DeadlineChip, EmptyState, PriorityBadge, StatusBadge } from "../components/UI.jsx";

const WeekTaskRow = React.memo(function WeekTaskRow({
  task,
  categoryColors,
  projectById,
  mentionUsers,
  currentUser,
  readOnly = false,
  days,
  todayKey,
  muted,
  highlighted,
  inlineCell,
  dragTarget,
  onStartInlineAdd,
  onCommitInlineAdd,
  onCancelInlineAdd,
  onOpenTask,
  onOpenPlanDrawer,
  onToggleItemDone,
  onDragStartItem,
  onDragEndItem,
  onDragOverCell,
  onDragLeaveCell,
  onDropOnCell
}) {
  const [inlineText, setInlineText] = useState("");
  const accent = catColor(task.category, categoryColors);
  const project = task.projectId ? projectById?.get(Number(task.projectId)) : null;
  const inputRef = useRef(null);

  function submitInline(day) {
    const text = inlineText.trim();
    if (text && !readOnly) onCommitInlineAdd(task.id, day, text);
    setInlineText("");
    onCancelInlineAdd();
  }

  return (
    <div
      data-task-row={task.id}
      className={`week-grid-row week-task-row ${muted ? "muted" : ""} ${highlighted ? "highlighted" : ""}`}
    >
      <div
        className="week-task-cell"
        style={{ borderLeftColor: accent }}
        role="button"
        tabIndex={0}
        onClick={() => onOpenTask(task)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpenTask(task);
          }
        }}
      >
        <div className="week-task-name">{task.name}</div>
        <div className="week-task-meta">
          <PriorityBadge priority={task.priority} />
          <StatusBadge status={task.status} />
          {task.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(task.recurrence)}</span> : null}
          {task.blocked ? <span className="badge badge-blocked">阻塞</span> : null}
          {project ? (
            <span className="badge-project">
              <span className="pill-dot" style={{ background: project.color }} />
              {project.name}
            </span>
          ) : null}
          <DeadlineChip task={task} todayKey={todayKey} />
        </div>
        {task.responsible || task.participants ? (
          <div className="week-task-people">
            {task.responsible}{task.participants ? ` · ${task.participants}` : ""}
          </div>
        ) : null}
      </div>

      {days.map((date) => {
        const day = dateKey(date);
        const items = getCellItems(task, day);
        const isTodayCell = day === todayKey;
        const isDeadlineCell = task.deadlineMode === "date" && task.deadlineDate === day && task.status !== "已完成";
        const isAdding = !readOnly && inlineCell?.taskId === task.id && inlineCell?.day === day;
        const isDropTarget = !readOnly && dragTarget?.taskId === task.id && dragTarget?.day === day;

        return (
          <div
            key={day}
            className={`week-day-cell ${isTodayCell ? "today" : ""} ${isDropTarget ? "drop-over" : ""}`}
            onDragOver={(event) => {
              if (readOnly) return;
              event.preventDefault();
              onDragOverCell(task.id, day);
            }}
            onDragLeave={(event) => {
              if (readOnly) return;
              if (event.currentTarget.contains(event.relatedTarget)) return;
              onDragLeaveCell(task.id, day);
            }}
            onDrop={(event) => {
              if (readOnly) return;
              event.preventDefault();
              onDropOnCell(task.id, day);
            }}
            onClick={() => {
              if (readOnly || isAdding) return;
              if (items?.length) {
                onOpenPlanDrawer(task.id, day);
              } else {
                setInlineText("");
                onStartInlineAdd(task.id, day);
                window.setTimeout(() => inputRef.current?.focus(), 0);
              }
            }}
          >
            {isDeadlineCell ? (
              <div style={{ fontSize: 10.5, fontWeight: 700, color: day < todayKey ? "var(--danger-text)" : "var(--warn-text)", marginBottom: 4, display: "flex", alignItems: "center", gap: 4 }}>
                <Icon.Clock size={11} /> 截止日
              </div>
            ) : null}

            {items?.map((item, index) => {
              const label = item.title || item.content.split("\n")[0];
              return (
                <div
                  key={`${task.id}-${day}-${index}`}
                  className={`week-plan-pill ${item.done ? "done" : ""} ${item.status === "waiting" ? "waiting" : ""}`}
                  draggable={!readOnly}
                  data-tooltip={`${label}${item.content && item.title ? `\n${item.content}` : ""}${readOnly ? "" : "\n拖拽可改期 · 点击打开详情"}`}
                  onDragStart={(event) => {
                    if (readOnly) return;
                    event.stopPropagation();
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", `${task.id}|${day}|${index}`);
                    onDragStartItem({ taskId: task.id, day, visibleIndex: index });
                  }}
                  onDragEnd={() => onDragEndItem?.()}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!readOnly) onOpenPlanDrawer(task.id, day);
                  }}
                >
                  <button
                    type="button"
                    disabled={readOnly}
                    className={`check-circle sm ${item.done ? "done" : ""}`}
                    aria-label={item.done ? "取消完成" : "标记完成"}
                    aria-pressed={item.done}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!readOnly) onToggleItemDone(task.id, day, index);
                    }}
                  >
                    {item.done ? <Icon.Check size={10} strokeWidth={2.8} /> : null}
                  </button>
                  <span className="week-plan-text">
                    {label}{item.status === "waiting" ? " · 待跟进" : ""}
                  </span>
                </div>
              );
            })}

            {isAdding ? (
              <div
                className="inline-add-box"
                onClick={(event) => event.stopPropagation()}
                onBlur={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget)) return;
                  if (document.querySelector(".mention-popover")) return;
                  if (inlineText.trim()) submitInline(day);
                  else onCancelInlineAdd();
                }}
              >
                <MentionInput
                  inputRef={inputRef}
                  className="inline-add-input"
                  users={mentionUsers}
                  currentUser={currentUser}
                  value={inlineText}
                  autoFocus
                  placeholder="输入计划，打 @ 选同事，回车保存…"
                  onChange={setInlineText}
                  onKeyDown={(event) => {
                    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      submitInline(day);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      setInlineText("");
                      onCancelInlineAdd();
                    }
                  }}
                />
                <div className="inline-add-hint">
                  <span>Enter 保存 · Esc 取消</span>
                  <div style={{ display: "flex", gap: 4 }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ height: 20, padding: "0 4px", fontSize: 11 }}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        submitInline(day);
                      }}
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ height: 20, padding: "0 4px", fontSize: 11 }}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        setInlineText("");
                        onCancelInlineAdd();
                        onOpenPlanDrawer(task.id, day);
                      }}
                    >
                      详细
                    </button>
                  </div>
                </div>
              </div>
            ) : !readOnly && items?.length ? (
              <div className="week-cell-footer-add">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ height: 22, padding: "0 6px", fontSize: 11, color: "var(--ink-muted)" }}
                  onClick={(event) => {
                    event.stopPropagation();
                    setInlineText("");
                    onStartInlineAdd(task.id, day);
                    window.setTimeout(() => inputRef.current?.focus(), 0);
                  }}
                >
                  <Icon.Plus size={11} /> 速记
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ height: 22, padding: "0 6px", fontSize: 11, color: "var(--ink-muted)" }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenPlanDrawer(task.id, day);
                  }}
                >
                  编辑
                </button>
              </div>
            ) : !readOnly ? (
              <div className="week-cell-add-hint">
                <Icon.Plus size={13} /> 速记
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
});

const WORKDAYS_PREF_KEY = "wm_week_workdays_only_v2";
const INBOX_COLLAPSED_PREF_KEY = "wm_week_inbox_collapsed_v1";

function loadWorkdaysPref() {
  try {
    const saved = localStorage.getItem(WORKDAYS_PREF_KEY);
    if (saved === "1") return true;
    if (saved === "0") return false;
  } catch {
    // ignore
  }
  return true;
}

function loadInboxCollapsedPref() {
  try {
    return localStorage.getItem(INBOX_COLLAPSED_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

const WeekCollabRow = React.memo(function WeekCollabRow({
  task,
  projectById,
  days,
  todayKey,
  muted,
  onOpenCollabTask
}) {
  const project = task.projectId ? projectById?.get(Number(task.projectId)) : null;
  const ownerLabel = task.workspaceUser?.displayName || task.workspaceUser?.username || "同事";
  const openTarget = (day = null) => {
    if (!task.workspaceUser?.id) return;
    onOpenCollabTask?.({ workspaceUserId: task.workspaceUser.id, taskId: task.id, day });
  };

  return (
    <div
      data-collab-task-row={`${task.workspaceUser?.id || ""}:${task.id}`}
      className={`week-grid-row week-task-row ${muted ? "muted" : ""}`}
    >
      <div
        className="week-task-cell"
        style={{ borderLeftColor: "var(--accent)" }}
        role="button"
        tabIndex={0}
        onClick={() => openTarget(null)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openTarget(null);
          }
        }}
      >
        <div className="week-task-name">{task.name}</div>
        <div className="week-task-meta">
          <span className="badge badge-active">协同 · {ownerLabel}</span>
          <PriorityBadge priority={task.priority} />
          <StatusBadge status={task.status} />
          {task.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(task.recurrence)}</span> : null}
          {task.blocked ? <span className="badge badge-blocked">阻塞</span> : null}
          {project ? (
            <span className="badge-project">
              <span className="pill-dot" style={{ background: project.color }} />
              {project.name}
            </span>
          ) : null}
          <DeadlineChip task={task} todayKey={todayKey} />
        </div>
        {task.responsible || task.participants ? (
          <div className="week-task-people">
            {task.responsible}{task.participants ? ` · ${task.participants}` : ""}
          </div>
        ) : null}
      </div>

      {days.map((date) => {
        const day = dateKey(date);
        const items = getCellItems(task, day);
        const isTodayCell = day === todayKey;
        const isDeadlineCell = task.deadlineMode === "date" && task.deadlineDate === day && task.status !== "已完成";

        return (
          <div
            key={day}
            className={`week-day-cell ${isTodayCell ? "today" : ""}`}
            data-tooltip={items?.length ? "点击打开协同共编抽屉" : "点击查看或补充协同排期"}
            onClick={() => openTarget(day)}
          >
            {isDeadlineCell ? (
              <div style={{ fontSize: 10.5, fontWeight: 700, color: day < todayKey ? "var(--danger-text)" : "var(--warn-text)", marginBottom: 4, display: "flex", alignItems: "center", gap: 4 }}>
                <Icon.Clock size={11} /> 截止日
              </div>
            ) : null}

            {items?.map((item, index) => {
              const label = item.title || item.content.split("\n")[0];
              return (
                <div
                  key={`${task.workspaceUser?.id || ""}-${task.id}-${day}-${index}`}
                  className={`week-plan-pill ${item.done ? "done" : ""} ${item.status === "waiting" ? "waiting" : ""}`}
                  data-tooltip={`${label}${item.content && item.title ? `\n${item.content}` : ""}\n来自 ${ownerLabel} · 点击打开协同详情`}
                  onClick={(event) => {
                    event.stopPropagation();
                    openTarget(day);
                  }}
                >
                  <span className={`check-circle sm ${item.done ? "done" : ""}`} aria-hidden="true">
                    {item.done ? <Icon.Check size={10} strokeWidth={2.8} /> : null}
                  </span>
                  <span className="week-plan-text">
                    {label}{item.status === "waiting" ? " · 待跟进" : ""}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
});

export function WeekView({
  categories,
  categoryColors,
  projects = [],
  inbox = [],
  collabTasks = [],
  mentionUsers = [],
  currentUser = null,
  readOnly = false,
  weekOffset = 0,
  filteredTasks,
  allTasksCount,
  days,
  todayKey,
  filterCat,
  setFilterCat,
  desktopVisibility,
  onChangeVisibility,
  collapsedCategories,
  onToggleSilentCategory,
  searchQuery,
  highlightedTaskId,
  todayColRef,
  onOpenTask,
  onOpenCollabTask,
  onOpenPlanDrawer,
  onToggleItemDone,
  onAddInboxItem,
  onToggleInboxItem,
  onEditInboxItem,
  onDeleteInboxItem,
  onConvertInboxToTask,
  onMoveInboxItemDay,
  onQuickAddPlan,
  onDropMovePlan,
  onCreateTask,
  onLoadSample
}) {
  const [inlineCell, setInlineCell] = useState(null);
  const [dragSource, setDragSource] = useState(null);
  const [dragTarget, setDragTarget] = useState(null);
  const [workdaysOnly, setWorkdaysOnly] = useState(() => loadWorkdaysPref());
  const [inboxCollapsed, setInboxCollapsed] = useState(() => loadInboxCollapsedPref());
  const [inboxAddingDay, setInboxAddingDay] = useState(null);
  const [inboxAddText, setInboxAddText] = useState("");
  const [editingInboxId, setEditingInboxId] = useState(null);
  const [editingInboxText, setEditingInboxText] = useState("");
  const [dragInboxId, setDragInboxId] = useState(null);
  const [dragInboxDay, setDragInboxDay] = useState(null);

  function updateWorkdaysOnly(next) {
    setWorkdaysOnly(next);
    try {
      localStorage.setItem(WORKDAYS_PREF_KEY, next ? "1" : "0");
    } catch {
      // ignore
    }
  }

  function toggleInboxCollapsed() {
    setInboxCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(INBOX_COLLAPSED_PREF_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }

  function submitInboxAdd(day) {
    const clean = inboxAddText.trim();
    setInboxAddText("");
    setInboxAddingDay(null);
    if (clean && !readOnly) onAddInboxItem?.(clean, day);
  }

  function commitInboxEdit(item) {
    const clean = editingInboxText.trim();
    setEditingInboxId(null);
    setEditingInboxText("");
    if (!clean || clean === item.text || readOnly) return;
    onEditInboxItem?.(item.id, clean);
  }

  function handleInboxDrop(targetDay) {
    setDragInboxDay(null);
    if (!dragInboxId || readOnly) return;
    const movingId = dragInboxId;
    setDragInboxId(null);
    const existing = (Array.isArray(inbox) ? inbox : []).find((i) => i.id === movingId);
    const currentDay = existing ? ((existing.done && existing.doneDay) ? existing.doneDay : (existing.day || "")) : "";
    if (currentDay === targetDay) return;
    onMoveInboxItemDay?.(movingId, targetDay);
  }

  const visibleDays = useMemo(() => (workdaysOnly ? days.slice(0, 5) : days), [days, workdaysOnly]);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [Number(p.id), p])),
    [projects]
  );

  const weekStart = dateKey(days[0]);
  const weekEnd = dateKey(days[6]);
  const query = searchQuery.trim().toLowerCase();

  const nearbyDayKeys = useMemo(() => {
    if (weekOffset !== 0) return [];
    const today = new Date(`${todayKey}T00:00:00`);
    return [-1, 0, 1].map((offset) => {
      const date = new Date(today);
      date.setDate(today.getDate() + offset);
      return dateKey(date);
    });
  }, [todayKey, weekOffset]);

  const sections = useMemo(() => {
    const isActive = (task) => {
      if (nearbyDayKeys.some((k) => Boolean(getCellItems(task, k)))) return true;
      if (days.some((d) => Boolean(getCellItems(task, dateKey(d))))) return true;
      if (task.deadlineMode === "date" && task.deadlineDate && task.deadlineDate >= weekStart && task.deadlineDate <= weekEnd) return true;
      return false;
    };
    const activeIds = new Set(filteredTasks.filter(isActive).map((t) => t.id));
    return categories
      .map((category) => {
        const list = filteredTasks.filter((t) => t.category === category);
        return {
          category,
          activeTasks: list.filter((t) => activeIds.has(t.id)),
          silentTasks: list.filter((t) => !activeIds.has(t.id)),
          total: list.length
        };
      })
      .filter((sec) => sec.total > 0);
  }, [categories, filteredTasks, nearbyDayKeys, days, weekStart, weekEnd]);

  const weekInboxByDay = useMemo(() => {
    const map = {};
    const daySet = new Set(days.map((d) => dateKey(d)));
    for (const item of Array.isArray(inbox) ? inbox : []) {
      const text = String(item?.text || "").trim();
      if (!text) continue;
      if (query && !text.toLowerCase().includes(query)) continue;
      const effectiveDay = (item.done && item.doneDay) ? item.doneDay : (item.day || "");
      if (!effectiveDay || !daySet.has(effectiveDay)) continue;
      if (!map[effectiveDay]) map[effectiveDay] = [];
      map[effectiveDay].push(item);
    }
    return map;
  }, [inbox, days, query]);

  const weekInboxTotal = useMemo(
    () => Object.values(weekInboxByDay).reduce((sum, arr) => sum + arr.length, 0),
    [weekInboxByDay]
  );

  const weekInboxDone = useMemo(
    () => Object.values(weekInboxByDay).reduce((sum, arr) => sum + arr.filter((i) => i.done).length, 0),
    [weekInboxByDay]
  );

  const showInboxLane = filterCat === "全部" && (!readOnly || weekInboxTotal > 0);
  const effectiveInboxCollapsed = inboxCollapsed && !(query && weekInboxTotal > 0);

  const filteredCollabTasks = useMemo(() => {
    const list = Array.isArray(collabTasks) ? collabTasks : [];
    return list.filter((task) => {
      if (filterCat !== "全部" && task.category !== filterCat) return false;
      if (!query) return true;
      const hay = [
        task.name,
        task.description,
        task.responsible,
        task.participants,
        task.workspaceUser?.displayName,
        task.workspaceUser?.username,
        ...Object.values(task.dailyActions || {}).flatMap((items) =>
          Array.isArray(items) ? items.map((i) => `${i?.title || ""} ${i?.content || ""}`) : []
        )
      ].join(" ").toLowerCase();
      return hay.includes(query);
    });
  }, [collabTasks, filterCat, query]);

  const collabSection = useMemo(() => {
    if (!filteredCollabTasks.length) return null;
    const isActive = (task) => {
      if (nearbyDayKeys.some((k) => Boolean(getCellItems(task, k)))) return true;
      if (days.some((d) => Boolean(getCellItems(task, dateKey(d))))) return true;
      if (task.deadlineMode === "date" && task.deadlineDate && task.deadlineDate >= weekStart && task.deadlineDate <= weekEnd) return true;
      return false;
    };
    const active = [];
    const silent = [];
    for (const task of filteredCollabTasks) {
      if (isActive(task)) active.push(task);
      else silent.push(task);
    }
    return { activeTasks: active, silentTasks: silent, total: filteredCollabTasks.length };
  }, [filteredCollabTasks, nearbyDayKeys, days, weekStart, weekEnd]);

  const dayTotals = useMemo(() => {
    const map = {};
    days.forEach((date) => {
      const key = dateKey(date);
      let count = 0;
      let done = 0;
      filteredTasks.forEach((task) => {
        const items = getCellItems(task, key);
        if (items?.length) {
          count += items.length;
          done += items.filter((i) => i.done).length;
        }
      });
      filteredCollabTasks.forEach((task) => {
        const items = getCellItems(task, key);
        if (items?.length) {
          count += items.length;
          done += items.filter((i) => i.done).length;
        }
      });
      if (filterCat === "全部") {
        const dayInbox = weekInboxByDay[key] || [];
        count += dayInbox.length;
        done += dayInbox.filter((i) => i.done).length;
      }
      map[key] = { count, done, pending: count - done };
    });
    return map;
  }, [days, filteredTasks, filteredCollabTasks, weekInboxByDay, filterCat]);

  function isSilentExpanded(category) {
    if (query) return true;
    if (category in collapsedCategories) return !collapsedCategories[category];
    return desktopVisibility === "all";
  }

  function handleDrop(targetTaskId, targetDay) {
    setDragTarget(null);
    if (!dragSource || readOnly) return;
    if (dragSource.taskId === targetTaskId && dragSource.day === targetDay) {
      setDragSource(null);
      return;
    }
    onDropMovePlan({
      fromTaskId: dragSource.taskId,
      fromDay: dragSource.day,
      visibleIndex: dragSource.visibleIndex,
      toTaskId: targetTaskId,
      toDay: targetDay
    });
    setDragSource(null);
  }

  return (
    <>
      <div className="subbar">
        <div className="pill-strip">
          {["全部", ...categories].map((category) => {
            const active = filterCat === category;
            const color = category === "全部" ? null : catColor(category, categoryColors);
            return (
              <button
                key={category}
                type="button"
                className={`filter-pill ${active ? "active" : ""}`}
                style={active && color ? { background: color, color: "#fff" } : undefined}
                onClick={() => setFilterCat(category)}
              >
                {!active && color ? <span className="pill-dot" style={{ background: color }} /> : null}
                {category}
              </button>
            );
          })}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div className="segmented" role="group" aria-label="周历显示天数">
            <button
              type="button"
              className={`segmented-item ${workdaysOnly ? "active" : ""}`}
              aria-pressed={workdaysOnly}
              data-tooltip="仅展示周一至周五"
              onClick={() => updateWorkdaysOnly(true)}
            >
              工作日
            </button>
            <button
              type="button"
              className={`segmented-item ${!workdaysOnly ? "active" : ""}`}
              aria-pressed={!workdaysOnly}
              data-tooltip="展示周一至周日完整七天"
              onClick={() => updateWorkdaysOnly(false)}
            >
              七天
            </button>
          </div>
          <div className="segmented">
            <button
              type="button"
              className={`segmented-item ${desktopVisibility === "active" ? "active" : ""}`}
              onClick={() => onChangeVisibility("active")}
            >
              本周有安排
            </button>
            <button
              type="button"
              className={`segmented-item ${desktopVisibility === "all" ? "active" : ""}`}
              onClick={() => onChangeVisibility("all")}
            >
              全部任务
            </button>
          </div>
        </div>
      </div>

      <div className="week-stage" style={{ "--week-cols": visibleDays.length }}>
        <div className="week-grid-row week-header">
          <div className="week-corner">
            <span>事项 <small style={{ fontWeight: 400, color: "var(--ink-faint)" }}>· 点空格速记</small></span>
            <span className="badge badge-neutral tabular">{filteredTasks.length + filteredCollabTasks.length}</span>
          </div>
          {visibleDays.map((date) => {
            const key = dateKey(date);
            const isTodayCol = key === todayKey;
            const stat = dayTotals[key];
            const overloaded = stat.pending >= 6;
            return (
              <div
                key={key}
                ref={isTodayCol ? todayColRef : null}
                className={`week-day-head ${isTodayCol ? "today" : ""}`}
              >
                <div className="week-day-dow">
                  {dayLabel(date)}{isTodayCol ? " · 今天" : ""}
                </div>
                <div className="week-day-num tabular">{date.getMonth() + 1}/{date.getDate()}</div>
                <div className="week-day-count tabular" style={overloaded ? { color: "var(--danger-text)", fontWeight: 600 } : undefined}>
                  {stat.count > 0 ? `${stat.done}/${stat.count}${overloaded ? " · 负荷高" : " 完成"}` : "—"}
                </div>
              </div>
            );
          })}
        </div>

        {showInboxLane ? (
          effectiveInboxCollapsed ? (
            <div className="week-grid-row">
              <div className="week-inbox-collapsed-bar">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="week-inbox-title" style={{ fontSize: 12.5 }}>
                    <Icon.Zap size={13} className="week-inbox-icon" /> 今日小事
                  </span>
                  <span className="badge badge-neutral tabular">
                    {weekInboxTotal > 0 ? `本周 ${weekInboxDone}/${weekInboxTotal} 已完成` : "本周暂无小事"}
                  </span>
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={toggleInboxCollapsed}>
                  <Icon.ChevronDown size={13} /> 展开小事
                </button>
              </div>
            </div>
          ) : (
            <div className={`week-grid-row week-inbox-row ${weekInboxTotal === 0 && !inboxAddingDay ? "compact" : ""}`}>
              <div className="week-inbox-cell">
                <div className="week-inbox-head">
                  <span className="week-inbox-title">
                    <Icon.Zap size={14} className="week-inbox-icon" />
                    <span>今日小事</span>
                  </span>
                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    {weekInboxTotal > 0 ? (
                      <span className="badge badge-neutral tabular">{weekInboxDone}/{weekInboxTotal}</span>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ height: 22, padding: "0 6px", fontSize: 11 }}
                      data-tooltip="收起今日小事"
                      onClick={toggleInboxCollapsed}
                    >
                      收起
                    </button>
                  </div>
                </div>
                {weekInboxTotal > 0 || inboxAddingDay ? (
                  <div className="week-inbox-sub">
                    <span>零散碎事 · 勾完进汇报</span>
                  </div>
                ) : null}
              </div>

              {visibleDays.map((date) => {
                const day = dateKey(date);
                const items = weekInboxByDay[day] || [];
                const isAddingHere = !readOnly && inboxAddingDay === day;
                const isDropHere = !readOnly && dragInboxDay === day;
                return (
                  <div
                    key={day}
                    className={`week-inbox-day-cell ${day === todayKey ? "today" : ""} ${isDropHere ? "drop-over" : ""}`}
                    onDragOver={(event) => {
                      if (readOnly || !dragInboxId) return;
                      event.preventDefault();
                      if (dragInboxDay !== day) setDragInboxDay(day);
                    }}
                    onDragLeave={(event) => {
                      if (readOnly || !dragInboxId) return;
                      if (event.currentTarget.contains(event.relatedTarget)) return;
                      if (dragInboxDay === day) setDragInboxDay(null);
                    }}
                    onDrop={(event) => {
                      if (readOnly || !dragInboxId) return;
                      event.preventDefault();
                      handleInboxDrop(day);
                    }}
                    onClick={() => {
                      if (readOnly || isAddingHere || editingInboxId) return;
                      setInboxAddText("");
                      setInboxAddingDay(day);
                    }}
                  >
                    {items.map((item) => {
                      const isEditing = !readOnly && editingInboxId === item.id;
                      return (
                        <div
                          key={item.id}
                          className={`week-inbox-pill ${item.done ? "done" : ""}`}
                          draggable={!readOnly && !isEditing}
                          data-tooltip={readOnly ? item.text : `${item.text}\n拖拽可改期 · 点击文字修改`}
                          onDragStart={(event) => {
                            if (readOnly || isEditing) return;
                            event.stopPropagation();
                            event.dataTransfer.effectAllowed = "move";
                            event.dataTransfer.setData("text/plain", `inbox:${item.id}`);
                            setDragInboxId(item.id);
                          }}
                          onDragEnd={() => {
                            setDragInboxId(null);
                            setDragInboxDay(null);
                          }}
                          onClick={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            disabled={readOnly}
                            className={`check-circle sm ${item.done ? "done" : ""}`}
                            aria-label={item.done ? "取消完成" : "标记完成"}
                            onClick={() => onToggleInboxItem?.(item.id)}
                          >
                            {item.done ? <Icon.Check size={10} strokeWidth={2.8} /> : null}
                          </button>

                          {isEditing ? (
                            <input
                              className="inline-add-input"
                              style={{ padding: "2px 6px", fontSize: 12 }}
                              autoFocus
                              value={editingInboxText}
                              onChange={(e) => setEditingInboxText(e.target.value)}
                              onBlur={() => commitInboxEdit(item)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitInboxEdit(item);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  setEditingInboxId(null);
                                  setEditingInboxText("");
                                }
                              }}
                            />
                          ) : (
                            <>
                              <span
                                className={`week-plan-text ${!readOnly ? "clickable-text" : ""}`}
                                onClick={() => {
                                  if (readOnly) return;
                                  setEditingInboxId(item.id);
                                  setEditingInboxText(item.text || "");
                                }}
                              >
                                {item.text}
                              </span>
                              {!readOnly ? (
                                <div className="week-inbox-pill-actions">
                                  {!item.done && onConvertInboxToTask ? (
                                    <button
                                      type="button"
                                      className="week-inbox-action-btn"
                                      data-tooltip="转为正式任务（支持跨天排期与协作）"
                                      aria-label="转为正式任务"
                                      onClick={() => onConvertInboxToTask(item)}
                                    >
                                      <Icon.ArrowUp size={11} />
                                    </button>
                                  ) : null}
                                  {onDeleteInboxItem ? (
                                    <button
                                      type="button"
                                      className="week-inbox-action-btn danger"
                                      data-tooltip="删除小事"
                                      aria-label="删除小事"
                                      onClick={() => onDeleteInboxItem(item.id)}
                                    >
                                      <Icon.X size={11} />
                                    </button>
                                  ) : null}
                                </div>
                              ) : null}
                            </>
                          )}
                        </div>
                      );
                    })}

                    {isAddingHere ? (
                      <div
                        className="inline-add-box"
                        onClick={(event) => event.stopPropagation()}
                        onBlur={(event) => {
                          if (event.currentTarget.contains(event.relatedTarget)) return;
                          submitInboxAdd(day);
                        }}
                      >
                        <input
                          className="inline-add-input"
                          autoFocus
                          value={inboxAddText}
                          placeholder="记一条小事，回车添加…"
                          onChange={(e) => setInboxAddText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
                            if (e.key === "Enter") {
                              e.preventDefault();
                              submitInboxAdd(day);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setInboxAddText("");
                              setInboxAddingDay(null);
                            }
                          }}
                        />
                        <div className="inline-add-hint">
                          <span>Enter 添加</span>
                          <span>Esc 取消</span>
                        </div>
                      </div>
                    ) : !readOnly ? (
                      items.length > 0 ? (
                        <div className="week-inbox-footer-add">
                          <Icon.Plus size={11} /> 再记一条
                        </div>
                      ) : (
                        <div className="week-inbox-add-hint">
                          <Icon.Plus size={11} /> 记小事
                        </div>
                      )
                    ) : null}
                  </div>
                );
              })}
            </div>
          )
        ) : null}

        {!sections.length && weekInboxTotal === 0 && !collabSection ? (
          <EmptyState
            icon={<Icon.Calendar size={22} />}
            title={allTasksCount ? "没有匹配当前筛选的任务" : "还没有创建任务"}
            description={
              allTasksCount
                ? "试试切换分类、清空搜索词，或新建一条任务。"
                : "创建任务后，你可以在周历格子里点击直接回车记计划，或拖拽排期。"
            }
            actions={!readOnly ? (
              <>
                <button type="button" className="btn btn-primary" onClick={onCreateTask}>
                  <Icon.Plus size={15} /> 新建任务
                </button>
                {!allTasksCount ? (
                  <button type="button" className="btn btn-secondary" onClick={onLoadSample}>
                    <Icon.Sparkles size={15} /> 载入示例任务
                  </button>
                ) : null}
              </>
            ) : null}
          />
        ) : sections.map(({ category, activeTasks, silentTasks, total }) => {
          const expanded = isSilentExpanded(category);
          return (
            <React.Fragment key={category}>
              <div className="week-grid-row">
                <div className="week-cat-bar">
                  <div className="week-cat-left">
                    <span className="pill-dot" style={{ background: catColor(category, categoryColors) }} />
                    <span>{category}</span>
                    <span className="badge badge-neutral tabular">{total}</span>
                  </div>
                  {silentTasks.length > 0 && !query ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ position: "sticky", left: 260 }}
                      onClick={() => onToggleSilentCategory(category, expanded)}
                    >
                      {expanded ? `收起未排期任务 (${silentTasks.length})` : `展开本周未排期 (${silentTasks.length})`}
                    </button>
                  ) : null}
                </div>
              </div>

              {activeTasks.map((task) => (
                <WeekTaskRow
                  key={task.id}
                  task={task}
                  categoryColors={categoryColors}
                  projectById={projectById}
                  mentionUsers={mentionUsers}
                  currentUser={currentUser}
                  readOnly={readOnly}
                  days={visibleDays}
                  todayKey={todayKey}
                  muted={false}
                  highlighted={highlightedTaskId === task.id}
                  inlineCell={inlineCell}
                  dragTarget={dragTarget}
                  onStartInlineAdd={(taskId, day) => setInlineCell({ taskId, day })}
                  onCommitInlineAdd={onQuickAddPlan}
                  onCancelInlineAdd={() => setInlineCell(null)}
                  onOpenTask={onOpenTask}
                  onOpenPlanDrawer={onOpenPlanDrawer}
                  onToggleItemDone={onToggleItemDone}
                  onDragStartItem={setDragSource}
                  onDragEndItem={() => { setDragSource(null); setDragTarget(null); }}
                  onDragOverCell={(taskId, day) => setDragTarget((prev) => (prev?.taskId === taskId && prev?.day === day ? prev : { taskId, day }))}
                  onDragLeaveCell={(taskId, day) => setDragTarget((prev) => (prev?.taskId === taskId && prev?.day === day ? null : prev))}
                  onDropOnCell={handleDrop}
                />
              ))}

              {expanded ? silentTasks.map((task) => (
                <WeekTaskRow
                  key={task.id}
                  task={task}
                  categoryColors={categoryColors}
                  projectById={projectById}
                  mentionUsers={mentionUsers}
                  currentUser={currentUser}
                  readOnly={readOnly}
                  days={visibleDays}
                  todayKey={todayKey}
                  muted
                  highlighted={highlightedTaskId === task.id}
                  inlineCell={inlineCell}
                  dragTarget={dragTarget}
                  onStartInlineAdd={(taskId, day) => setInlineCell({ taskId, day })}
                  onCommitInlineAdd={onQuickAddPlan}
                  onCancelInlineAdd={() => setInlineCell(null)}
                  onOpenTask={onOpenTask}
                  onOpenPlanDrawer={onOpenPlanDrawer}
                  onToggleItemDone={onToggleItemDone}
                  onDragStartItem={setDragSource}
                  onDragEndItem={() => { setDragSource(null); setDragTarget(null); }}
                  onDragOverCell={(taskId, day) => setDragTarget((prev) => (prev?.taskId === taskId && prev?.day === day ? prev : { taskId, day }))}
                  onDragLeaveCell={(taskId, day) => setDragTarget((prev) => (prev?.taskId === taskId && prev?.day === day ? null : prev))}
                  onDropOnCell={handleDrop}
                />
              )) : null}
            </React.Fragment>
          );
        })}

        {collabSection ? (() => {
          const expanded = isSilentExpanded("__collab__");
          return (
            <React.Fragment key="__collab__">
              <div className="week-grid-row">
                <div className="week-cat-bar">
                  <div className="week-cat-left">
                    <Icon.Users size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                    <span>同事协同（参与中）</span>
                    <span className="badge badge-active tabular">{collabSection.total}</span>
                  </div>
                  {collabSection.silentTasks.length > 0 && !query ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ position: "sticky", left: 260 }}
                      onClick={() => onToggleSilentCategory("__collab__", expanded)}
                    >
                      {expanded ? `收起未排期协同 (${collabSection.silentTasks.length})` : `展开本周未排期 (${collabSection.silentTasks.length})`}
                    </button>
                  ) : null}
                </div>
              </div>

              {collabSection.activeTasks.map((task) => (
                <WeekCollabRow
                  key={`${task.workspaceUser?.id || ""}:${task.id}`}
                  task={task}
                  projectById={projectById}
                  days={visibleDays}
                  todayKey={todayKey}
                  muted={false}
                  onOpenCollabTask={onOpenCollabTask}
                />
              ))}

              {expanded ? collabSection.silentTasks.map((task) => (
                <WeekCollabRow
                  key={`${task.workspaceUser?.id || ""}:${task.id}`}
                  task={task}
                  projectById={projectById}
                  days={visibleDays}
                  todayKey={todayKey}
                  muted
                  onOpenCollabTask={onOpenCollabTask}
                />
              )) : null}
            </React.Fragment>
          );
        })() : null}
      </div>
    </>
  );
}
