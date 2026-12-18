import React, { useMemo, useState } from "react";
import {
  catColor,
  collectUnfinishedPastPlans,
  diffDays,
  formatDateInput,
  getCellItems,
  getGreeting,
  shiftDayKey
} from "../data.js";
import { Icon } from "../components/Icons.jsx";
import { DeadlineChip, EmptyState, PriorityBadge, ProgressRing } from "../components/UI.jsx";

export function TodayView({
  user,
  workspaceUser,
  tasks,
  todayKey,
  notifications,
  onToggleItemDone,
  onQuickAddPlan,
  onDeferItemToDay,
  onCarryOverAll,
  onOpenTask,
  onOpenPlanDrawer,
  onCreateTask,
  onLoadSample,
  onJumpToNotification,
  onCompleteNotification,
  onGoToReport
}) {
  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [quickTitle, setQuickTitle] = useState("");
  const [showCarryOver, setShowCarryOver] = useState(true);

  const activeTasks = useMemo(
    () => tasks.filter((task) => task.status !== "已完成"),
    [tasks]
  );

  const effectiveTaskId = useMemo(() => {
    if (selectedTaskId && tasks.some((t) => t.id === selectedTaskId)) return selectedTaskId;
    return activeTasks[0]?.id || tasks[0]?.id || "";
  }, [selectedTaskId, tasks, activeTasks]);

  const todayGroups = useMemo(() => {
    const groups = [];
    for (const task of tasks) {
      const items = getCellItems(task, todayKey);
      if (items?.length) groups.push({ task, items });
    }
    return groups;
  }, [tasks, todayKey]);

  const stats = useMemo(() => {
    let total = 0;
    let done = 0;
    for (const group of todayGroups) {
      total += group.items.length;
      done += group.items.filter((item) => item.done).length;
    }
    return { total, done, pending: total - done };
  }, [todayGroups]);

  const pastUnfinished = useMemo(
    () => collectUnfinishedPastPlans(tasks, todayKey, 7),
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

  const openMentions = useMemo(
    () => notifications.filter((item) => !item.completedAt).slice(0, 5),
    [notifications]
  );

  const todayDateObj = new Date(`${todayKey}T00:00:00`);
  const formattedToday = todayDateObj.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long"
  });

  function handleQuickAdd(event) {
    event.preventDefault();
    const title = quickTitle.trim();
    if (!title || !effectiveTaskId) return;
    onQuickAddPlan(effectiveTaskId, todayKey, title);
    setQuickTitle("");
  }

  const displayName = workspaceUser?.id !== user?.id
    ? `${workspaceUser?.displayName || workspaceUser?.username} 的今日聚焦`
    : `${getGreeting()}，${user?.displayName || user?.username}`;

  return (
    <div className="stage-scroll">
      <div className="stage-container">
        {/* Hero Pulse */}
        <div className="card today-hero">
          <div className="today-hero-left">
            <ProgressRing value={stats.done} total={stats.total} size={58} stroke={5} />
            <div>
              <div className="today-greeting">{displayName}</div>
              <div className="today-date-sub">
                {formattedToday} · {stats.total ? `今日计划已完成 ${stats.done} / ${stats.total}` : "今天还没有排期，先写下最重要的 1-3 件事吧"}
              </div>
            </div>
          </div>

          <div className="today-stats">
            <div className="stat-pill">
              <span className={`stat-pill-val tabular ${stats.pending > 0 ? "accent" : "success"}`}>{stats.pending}</span>
              <span className="stat-pill-label">今日待办</span>
            </div>
            <div className="stat-pill">
              <span className={`stat-pill-val tabular ${deadlineAlerts.some((a) => a.delta < 0) ? "danger" : ""}`}>
                {deadlineAlerts.length}
              </span>
              <span className="stat-pill-label">7天内到期/逾期</span>
            </div>
            <div className="stat-pill">
              <span className="stat-pill-val tabular">{activeTasks.length}</span>
              <span className="stat-pill-label">推进中任务</span>
            </div>
            <button type="button" className="btn btn-secondary" style={{ height: "auto", padding: "10px 14px" }} onClick={onGoToReport}>
              <Icon.FileText size={15} /> 生成今日日报
            </button>
          </div>
        </div>

        {/* Main 2-column grid */}
        <div className="today-grid">
          <div className="today-col">
            {/* Carry-over unfinished plans from past 7 days */}
            {pastUnfinished.length > 0 ? (
              <div className="card carryover-card">
                <div className="card-header">
                  <div className="card-title">
                    <Icon.RotateCcw size={15} style={{ color: "var(--warning)" }} />
                    <span>近 7 天有 {pastUnfinished.length} 项未完成计划</span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onCarryOverAll(pastUnfinished, todayKey)}
                    >
                      全部顺延到今天
                    </button>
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
                    {pastUnfinished.slice(0, 8).map(({ task, day, rawIndex, item }) => (
                      <div key={`${task.id}-${day}-${rawIndex}`} className="carryover-row">
                        <div className="carryover-info">
                          <div className="carryover-title">{item.title || item.content}</div>
                          <div className="carryover-meta">
                            {task.name} · 原定 {formatDateInput(day)}{item.status === "waiting" ? " · 待跟进" : ""}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onDeferItemToDay(task.id, day, rawIndex, todayKey, "carry_over")}
                        >
                          移到今天
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Today's Plan Stream + Quick Add */}
            <div className="card">
              {tasks.length > 0 ? (
                <form className="quick-add-bar" onSubmit={handleQuickAdd}>
                  <select
                    className="quick-add-select"
                    aria-label="选择所属任务"
                    value={effectiveTaskId}
                    onChange={(event) => setSelectedTaskId(event.target.value)}
                  >
                    {tasks.map((task) => (
                      <option key={task.id} value={task.id}>{task.name}</option>
                    ))}
                  </select>
                  <input
                    className="quick-add-input"
                    value={quickTitle}
                    onChange={(event) => setQuickTitle(event.target.value)}
                    placeholder="添加一条今日计划，回车立即记录（支持 @同事）…"
                  />
                  <button type="submit" className="btn btn-primary" disabled={!quickTitle.trim()}>
                    <Icon.Plus size={15} /> 添加
                  </button>
                </form>
              ) : null}

              {!todayGroups.length ? (
                <EmptyState
                  icon={<Icon.Target size={22} />}
                  title={tasks.length ? "今天还没有安排计划" : "欢迎来到你的工作台"}
                  description={
                    tasks.length
                      ? "在上方输入框里选择任务并敲回车，就能极速记下今天要推进的事情。"
                      : "先创建第一个任务，或者载入示例任务体验周历排期、今日聚焦与一键日报。"
                  }
                  actions={(
                    <>
                      <button type="button" className="btn btn-primary" onClick={onCreateTask}>
                        <Icon.Plus size={15} /> 新建任务
                      </button>
                      {!tasks.length ? (
                        <button type="button" className="btn btn-secondary" onClick={onLoadSample}>
                          <Icon.Sparkles size={15} /> 载入示例任务
                        </button>
                      ) : null}
                    </>
                  )}
                />
              ) : (
                <div>
                  {todayGroups.map(({ task, items }) => (
                    <div key={task.id} className="today-task-group">
                      <div className="today-task-head">
                        <button type="button" className="today-task-title-btn" onClick={() => onOpenTask(task)}>
                          <span className="pill-dot" style={{ background: catColor(task.category) }} />
                          <span className="today-task-name">{task.name}</span>
                          <PriorityBadge priority={task.priority} />
                          <DeadlineChip task={task} todayKey={todayKey} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => onOpenPlanDrawer(task.id, todayKey)}
                        >
                          <Icon.Edit size={13} /> 编辑
                        </button>
                      </div>

                      {items.map((item, index) => (
                        <div key={`${task.id}-${todayKey}-${index}`} className="plan-check-row">
                          <button
                            type="button"
                            className={`check-circle ${item.done ? "done" : ""}`}
                            aria-label={item.done ? "取消完成" : "标记完成"}
                            aria-pressed={item.done}
                            onClick={() => onToggleItemDone(task.id, todayKey, index)}
                          >
                            {item.done ? <Icon.Check size={12} strokeWidth={2.6} /> : null}
                          </button>
                          <div className="plan-row-copy">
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
                          <div className="plan-row-actions">
                            {!item.done ? (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                title="顺延到明天"
                                onClick={() => onDeferItemToDay(task.id, todayKey, index, shiftDayKey(todayKey, 1), "deferred_tomorrow", { visibleIndex: true })}
                              >
                                <Icon.ArrowRight size={13} /> 明天
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Right rail: Deadline alerts + Open @ Mentions */}
          <div className="today-col">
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

            <div className="card">
              <div className="card-header">
                <div className="card-title">
                  <Icon.At size={15} style={{ color: "var(--accent)" }} />
                  <span>待处理的 @ 提及</span>
                </div>
                <span className="badge badge-neutral tabular">{openMentions.length}</span>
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
          </div>
        </div>
      </div>
    </div>
  );
}
