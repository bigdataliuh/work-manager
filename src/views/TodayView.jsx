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
import { CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { MentionInput } from "../components/MentionInput.jsx";
import { DeadlineChip, EmptyState, PriorityBadge, ProgressRing } from "../components/UI.jsx";

export function TodayView({
  user,
  workspaceUser,
  tasks,
  inbox = [],
  categoryColors,
  projects = [],
  mentionUsers = [],
  todayKey,
  notifications,
  onToggleItemDone,
  onQuickAddPlan,
  onAddInboxItem,
  onToggleInboxItem,
  onDeleteInboxItem,
  onConvertInboxToTask,
  onDeferItemToDay,
  onCarryOverAll,
  onOpenTask,
  onOpenPlanDrawer,
  onCreateTask,
  onLoadSample,
  onJumpToNotification,
  onCompleteNotification,
  onGoToReport,
  onOpenAiAssistant
}) {
  const [selectedTaskId, setSelectedTaskId] = useState("__inbox__");
  const [quickTitle, setQuickTitle] = useState("");
  const [showCarryOver, setShowCarryOver] = useState(true);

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
    if (selectedTaskId && tasks.some((t) => t.id === selectedTaskId)) return selectedTaskId;
    return "__inbox__";
  }, [selectedTaskId, tasks]);

  const todayGroups = useMemo(() => {
    const groups = [];
    for (const task of tasks) {
      const items = getCellItems(task, todayKey);
      if (items?.length) groups.push({ task, items });
    }
    return groups;
  }, [tasks, todayKey]);

  const activeInbox = useMemo(
    () => inbox.filter((item) => !item.done || item.day === todayKey),
    [inbox, todayKey]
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

  const blockedCount = useMemo(
    () => activeTasks.filter((t) => t.blocked).length,
    [activeTasks]
  );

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

  function handleQuickAdd(event) {
    event.preventDefault();
    const title = quickTitle.trim();
    if (!title) return;
    if (effectiveTargetId === "__inbox__") {
      onAddInboxItem?.(title, todayKey);
    } else {
      onQuickAddPlan(effectiveTargetId, todayKey, title);
    }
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
                {blockedCount > 0 ? ` · ${blockedCount} 项阻塞中` : ""}
              </div>
            </div>
          </div>

          <div className="today-stats">
            <div className="stat-pill">
              <span className={`stat-pill-val tabular ${stats.pending > 0 ? "accent" : "success"}`}>{stats.pending}</span>
              <span className="stat-pill-label">今日待办</span>
            </div>
            <div className="stat-pill">
              <span className={`stat-pill-val tabular ${deadlineAlerts.some((a) => a.delta < 0) || blockedCount > 0 ? "danger" : ""}`}>
                {deadlineAlerts.length + blockedCount}
              </span>
              <span className="stat-pill-label">临期 / 阻塞</span>
            </div>
            <button
              type="button"
              className="btn btn-ai"
              style={{ height: "auto", padding: "10px 14px" }}
              onClick={() => onOpenAiAssistant?.("today")}
            >
              <Icon.Sparkles size={15} /> AI 帮我排今天
            </button>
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

            {/* Today's Plan Stream + Quick Add (Inbox or Task + @ autocomplete + AI capture) */}
            <div className="card">
              <form className="quick-add-bar" onSubmit={handleQuickAdd}>
                <CustomSelect
                  variant="compact"
                  className="quick-add-select"
                  style={{ height: 36, maxWidth: 210, minWidth: 168 }}
                  value={effectiveTargetId}
                  onChange={setSelectedTaskId}
                  options={[
                    { value: "__inbox__", label: "⚡ 随手记（免建任务）" },
                    ...tasks.map((task) => ({
                      value: task.id,
                      label: task.name,
                      color: catColor(task.category, categoryColors)
                    }))
                  ]}
                  ariaLabel="选择归属位置"
                />
                <MentionInput
                  className="quick-add-input"
                  users={mentionUsers}
                  currentUser={user}
                  value={quickTitle}
                  onChange={setQuickTitle}
                  placeholder={effectiveTargetId === "__inbox__" ? "随手记一件临时小事，回车立即记录…" : "添加一条今日计划，打 @ 弹出同事列表…"}
                />
                <button type="submit" className="btn btn-primary" disabled={!quickTitle.trim()}>
                  <Icon.Plus size={15} /> 添加
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  title="用自然语言或语音让 AI 自动拆解并排期"
                  onClick={() => onOpenAiAssistant?.("capture")}
                >
                  <Icon.Sparkles size={14} /> AI 录入
                </button>
              </form>

              {/* Quick Inbox Section */}
              {activeInbox.length > 0 ? (
                <div style={{ borderBottom: todayGroups.length ? "1px solid var(--border)" : "none" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 14px 6px", fontSize: 12, fontWeight: 700, color: "var(--ink-muted)" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Icon.Inbox size={13} /> 随手记收件箱 ({activeInbox.filter((i) => !i.done).length} 待办)
                    </span>
                  </div>
                  {activeInbox.map((item) => (
                    <div key={item.id} className="inbox-row">
                      <button
                        type="button"
                        className={`check-circle ${item.done ? "done" : ""}`}
                        aria-label={item.done ? "取消完成" : "标记完成"}
                        onClick={() => onToggleInboxItem?.(item.id)}
                      >
                        {item.done ? <Icon.Check size={12} strokeWidth={2.6} /> : null}
                      </button>
                      <div className="plan-row-copy">
                        <div className={`plan-row-title ${item.done ? "done" : ""}`}>{item.text}</div>
                      </div>
                      <div className="inbox-row-actions">
                        {!item.done ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            title="升级为正式任务"
                            onClick={() => onConvertInboxToTask?.(item)}
                          >
                            转任务
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon btn-sm"
                          aria-label="删除随手记"
                          onClick={() => onDeleteInboxItem?.(item.id)}
                        >
                          <Icon.X size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {!todayGroups.length && !activeInbox.length ? (
                <EmptyState
                  icon={<Icon.Target size={22} />}
                  title={tasks.length ? "今天还没有安排计划" : "欢迎来到你的工作台"}
                  description={
                    tasks.length
                      ? "在上方直接输入随手记，或点击「AI 帮我排今天」自动挑选今日高优重点。"
                      : "先创建第一个任务，试试「AI 一句话建任务」，或载入示例体验周历与一键周报。"
                  }
                  actions={(
                    <>
                      <button type="button" className="btn btn-primary" onClick={onCreateTask}>
                        <Icon.Plus size={15} /> 新建任务
                      </button>
                      <button type="button" className="btn btn-ai" onClick={() => onOpenAiAssistant?.("capture")}>
                        <Icon.Sparkles size={15} /> AI 一句话建任务
                      </button>
                      {!tasks.length ? (
                        <button type="button" className="btn btn-secondary" onClick={onLoadSample}>
                          载入示例任务
                        </button>
                      ) : null}
                    </>
                  )}
                />
              ) : (
                <div>
                  {todayGroups.map(({ task, items }) => {
                    const project = task.projectId ? projectById.get(Number(task.projectId)) : null;
                    return (
                      <div key={task.id} className="today-task-group">
                        <div className="today-task-head">
                          <button type="button" className="today-task-title-btn" onClick={() => onOpenTask(task)}>
                            <span className="pill-dot" style={{ background: catColor(task.category, categoryColors) }} />
                            <span className="today-task-name">{task.name}</span>
                            <PriorityBadge priority={task.priority} />
                            {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={11} /> 阻塞</span> : null}
                            {project ? (
                              <span className="badge-project">
                                <span className="pill-dot" style={{ background: project.color }} />
                                {project.name}
                              </span>
                            ) : null}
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
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right rail: Deadline alerts + Open @ Mentions */}
          <div className="today-col">
            <div className="card">
              <div className="card-header">
                <div className="card-title">
                  <Icon.At size={15} style={{ color: "var(--accent)" }} />
                  <span>协作待办（同事 @ 我）</span>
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
