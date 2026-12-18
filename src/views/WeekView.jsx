import React, { useMemo, useRef, useState } from "react";
import { catColor, dateKey, dayLabel, getCellItems } from "../data.js";
import { Icon } from "../components/Icons.jsx";
import { MentionInput } from "../components/MentionInput.jsx";
import { DeadlineChip, EmptyState, PriorityBadge, StatusBadge } from "../components/UI.jsx";

const WeekTaskRow = React.memo(function WeekTaskRow({
  task,
  categoryColors,
  projectById,
  mentionUsers,
  currentUser,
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
    if (text) onCommitInlineAdd(task.id, day, text);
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
        const isAdding = inlineCell?.taskId === task.id && inlineCell?.day === day;
        const isDropTarget = dragTarget?.taskId === task.id && dragTarget?.day === day;

        return (
          <div
            key={day}
            className={`week-day-cell ${isTodayCell ? "today" : ""} ${isDropTarget ? "drop-over" : ""}`}
            onDragOver={(event) => {
              event.preventDefault();
              onDragOverCell(task.id, day);
            }}
            onDragLeave={() => onDragLeaveCell(task.id, day)}
            onDrop={(event) => {
              event.preventDefault();
              onDropOnCell(task.id, day);
            }}
            onClick={() => {
              if (isAdding) return;
              if (items?.length) {
                onOpenPlanDrawer(task.id, day);
              } else {
                setInlineText("");
                onStartInlineAdd(task.id, day);
                window.setTimeout(() => inputRef.current?.focus(), 0);
              }
            }}
          >
            {items?.map((item, index) => {
              const label = item.title || item.content.split("\n")[0];
              return (
                <div
                  key={`${task.id}-${day}-${index}`}
                  className={`week-plan-pill ${item.done ? "done" : ""} ${item.status === "waiting" ? "waiting" : ""}`}
                  draggable
                  title={`${label}${item.content && item.title ? `\n${item.content}` : ""}\n拖拽可改期 · 点击打开详情`}
                  onDragStart={(event) => {
                    event.stopPropagation();
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", `${task.id}|${day}|${index}`);
                    onDragStartItem({ taskId: task.id, day, visibleIndex: index });
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenPlanDrawer(task.id, day);
                  }}
                >
                  <button
                    type="button"
                    className={`check-circle sm ${item.done ? "done" : ""}`}
                    aria-label={item.done ? "取消完成" : "标记完成"}
                    aria-pressed={item.done}
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggleItemDone(task.id, day, index);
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
              <div className="inline-add-box" onClick={(event) => event.stopPropagation()}>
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
            ) : items?.length ? (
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
            ) : (
              <div className="week-cell-add-hint">
                <Icon.Plus size={13} /> 速记
              </div>
            )}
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
  mentionUsers = [],
  currentUser = null,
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
  onOpenPlanDrawer,
  onToggleItemDone,
  onQuickAddPlan,
  onDropMovePlan,
  onCreateTask,
  onLoadSample
}) {
  const [inlineCell, setInlineCell] = useState(null);
  const [dragSource, setDragSource] = useState(null);
  const [dragTarget, setDragTarget] = useState(null);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [Number(p.id), p])),
    [projects]
  );

  const weekStart = dateKey(days[0]);
  const weekEnd = dateKey(days[6]);
  const query = searchQuery.trim().toLowerCase();

  const nearbyDayKeys = useMemo(() => {
    const today = new Date(`${todayKey}T00:00:00`);
    return [-1, 0, 1].map((offset) => {
      const date = new Date(today);
      date.setDate(today.getDate() + offset);
      return dateKey(date);
    });
  }, [todayKey]);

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
      map[key] = { count, done };
    });
    return map;
  }, [days, filteredTasks]);

  function isSilentExpanded(category) {
    if (query) return true;
    if (category in collapsedCategories) return !collapsedCategories[category];
    return desktopVisibility === "all";
  }

  function handleDrop(targetTaskId, targetDay) {
    setDragTarget(null);
    if (!dragSource) return;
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

        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            点击空格回车速记 · 拖拽计划可改期
          </span>
          <div className="segmented">
            <button
              type="button"
              className={`segmented-item ${desktopVisibility === "active" ? "active" : ""}`}
              onClick={() => onChangeVisibility("active")}
            >
              仅活跃
            </button>
            <button
              type="button"
              className={`segmented-item ${desktopVisibility === "all" ? "active" : ""}`}
              onClick={() => onChangeVisibility("all")}
            >
              含静默
            </button>
          </div>
        </div>
      </div>

      <div className="week-stage">
        <div className="week-grid-row week-header">
          <div className="week-corner">
            <span>事项</span>
            <span className="badge badge-neutral tabular">{filteredTasks.length}</span>
          </div>
          {days.map((date) => {
            const key = dateKey(date);
            const isTodayCol = key === todayKey;
            const stat = dayTotals[key];
            return (
              <div
                key={key}
                ref={isTodayCol ? todayColRef : null}
                className={`week-day-head ${isTodayCol ? "today" : ""}`}
              >
                <div className="week-day-dow">{dayLabel(date)}{isTodayCol ? " · 今天" : ""}</div>
                <div className="week-day-num tabular">{date.getMonth() + 1}/{date.getDate()}</div>
                <div className="week-day-count tabular">
                  {stat.count > 0 ? `${stat.done}/${stat.count} 完成` : "—"}
                </div>
              </div>
            );
          })}
        </div>

        {!sections.length ? (
          <EmptyState
            icon={<Icon.Calendar size={22} />}
            title={allTasksCount ? "没有匹配当前筛选的任务" : "还没有创建任务"}
            description={
              allTasksCount
                ? "试试切换分类、清空搜索词，或新建一条任务。"
                : "创建任务后，你可以在周历格子里点击直接回车记计划，或拖拽排期。"
            }
            actions={(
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
            )}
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
                      onClick={() => onToggleSilentCategory(category, expanded)}
                    >
                      {expanded ? `收起静默任务 (${silentTasks.length})` : `展开静默任务 (${silentTasks.length})`}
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
                  days={days}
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
                  days={days}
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
                  onDragOverCell={(taskId, day) => setDragTarget((prev) => (prev?.taskId === taskId && prev?.day === day ? prev : { taskId, day }))}
                  onDragLeaveCell={(taskId, day) => setDragTarget((prev) => (prev?.taskId === taskId && prev?.day === day ? null : prev))}
                  onDropOnCell={handleDrop}
                />
              )) : null}
            </React.Fragment>
          );
        })}
      </div>
    </>
  );
}
