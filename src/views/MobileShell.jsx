import React, { useMemo, useState } from "react";
import { catColor, collectUnfinishedPastPlans, dateKey, dayLabel, getCellItems, getMonday, isValidDayKey } from "../data.js";
import { CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { DeadlineChip, EmptyState, PriorityBadge, StatusBadge } from "../components/UI.jsx";

export function MobileShell({
  currentUser,
  workspaceUser,
  isAdmin,
  canAccessTeam,
  readOnly = false,
  adminUsers,
  projects = [],
  view,
  setView,
  data,
  filteredTasks,
  todayKey,
  mobileDay,
  setMobileDay,
  filterCat,
  setFilterCat,
  searchQuery,
  setSearchQuery,
  sync,
  unreadNotifications,
  onOpenNotifications,
  onOpenAiAssistant,
  onOpenCreateTask,
  onOpenTask,
  onOpenPlanDrawer,
  onToggleItemDone,
  onQuickAddPlan,
  onAddInboxItem,
  onEditInboxItem,
  onToggleInboxItem,
  onDeleteInboxItem,
  onConvertInboxToTask,
  onCarryOverAll,
  onSwitchWorkspace,
  onLoadSample,
  renderProjects,
  renderReport,
  renderKnowledge,
  renderTeam,
  renderArchive,
  renderSettings,
  banners
}) {
  const [showSearch, setShowSearch] = useState(false);
  const [quickTaskId, setQuickTaskId] = useState("__inbox__");
  const [quickText, setQuickText] = useState("");
  const [editingInboxId, setEditingInboxId] = useState(null);
  const [editingInboxText, setEditingInboxText] = useState("");
  const hasTeamAccess = Boolean(canAccessTeam ?? isAdmin);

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
  const days = useMemo(() => {
    const base = new Date(`${mondayStr}T00:00:00`);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(base);
      d.setDate(d.getDate() + i);
      return d;
    });
  }, [mondayStr]);

  const activeTasks = useMemo(
    () => (data.tasks || []).filter((t) => t.status !== "已完成"),
    [data.tasks]
  );

  const effectiveTaskId = quickTaskId === "__inbox__"
    ? "__inbox__"
    : (quickTaskId && activeTasks.some((t) => t.id === quickTaskId) ? quickTaskId : "__inbox__");

  // Decouple Mobile Today from Tasks tab's category filter so Today never silently drops plans
  const dayGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const planned = [];
    for (const task of data.tasks || []) {
      const items = getCellItems(task, safeMobileDay);
      if (!items?.length) continue;
      if (q) {
        const hit = String(task.name || "").toLowerCase().includes(q) || items.some((i) => (i.title || "").toLowerCase().includes(q) || (i.content || "").toLowerCase().includes(q));
        if (!hit) continue;
      }
      planned.push({ task, items });
    }
    return planned;
  }, [data.tasks, safeMobileDay, searchQuery]);

  const isSelectedToday = safeMobileDay === safeTodayKey;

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
    return { total, done };
  }, [dayGroups, activeInbox]);

  const dayHasPlan = useMemo(() => {
    const set = new Set();
    days.forEach((d) => {
      const key = dateKey(d);
      if (data.tasks.some((task) => Boolean(getCellItems(task, key)))) set.add(key);
    });
    return set;
  }, [days, data.tasks]);

  const pastUnfinished = useMemo(
    () => (isSelectedToday ? collectUnfinishedPastPlans(data.tasks, todayKey, 14) : []),
    [isSelectedToday, data.tasks, todayKey]
  );

  function handleQuickSubmit(event) {
    event.preventDefault();
    if (readOnly || !quickText.trim()) return;
    if (effectiveTaskId === "__inbox__") {
      onAddInboxItem?.(quickText.trim(), safeMobileDay);
    } else {
      onQuickAddPlan(effectiveTaskId, safeMobileDay, quickText.trim());
    }
    setQuickText("");
  }

  const isDayView = view === "today" || view === "week";
  const showSearchButton = isDayView || view === "tasks";
  const syncDotCls = sync.status === "ok" ? "ok" : sync.status === "error" || sync.status === "conflict" ? "error" : "syncing";

  return (
    <div className="mobile-shell">
      {banners}

      <header className="mobile-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <div className="brand-mark" style={{ width: 28, height: 28, borderRadius: 8 }}>
            <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" style={{ width: 18, height: 18 }} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {workspaceUser?.displayName || currentUser.displayName || currentUser.username}
            </div>
          </div>
          <button
            type="button"
            className={`mobile-sync-btn ${sync.status === "error" || sync.status === "conflict" ? "is-error" : ""}`}
            aria-label={sync.status === "error" ? "同步失败，点击重试" : `同步状态：${sync.status}`}
            data-tooltip={sync.errorMessage || sync.status}
            onClick={sync.status === "error" ? sync.retry : undefined}
          >
            <span className={`sync-dot ${syncDotCls}`} />
            {sync.status === "error" ? <span>重试</span> : null}
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {showSearchButton ? (
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              style={searchQuery ? { color: "var(--accent)" } : undefined}
              aria-label="搜索"
              onClick={() => setShowSearch((prev) => !prev)}
            >
              <Icon.Search size={17} />
            </button>
          ) : null}
          {isDayView && !isSelectedToday ? (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMobileDay(todayKey)}>回今日</button>
          ) : null}
          {projects.length > 0 ? (
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              style={view === "projects" ? { color: "var(--accent)", background: "var(--accent-soft)" } : undefined}
              aria-label="项目空间"
              data-tooltip={`项目空间 (${projects.length})`}
              onClick={() => setView("projects")}
            >
              <Icon.Briefcase size={17} />
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            style={view === "kb" ? { color: "var(--accent)", background: "var(--accent-soft)" } : undefined}
            aria-label="知识库"
            data-tooltip="知识库"
            onClick={() => setView("kb")}
          >
            <Icon.BookOpen size={17} />
          </button>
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
            {unreadNotifications > 0 ? <span className="notif-dot" /> : null}
          </button>
        </div>
      </header>

      {(showSearch || searchQuery) && showSearchButton ? (
        <div style={{ padding: "8px 14px", background: "var(--surface)", borderBottom: "1px solid var(--border)", display: "flex", gap: 6, alignItems: "center" }}>
          <input
            className="field-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索任务或计划内容…"
            autoFocus={showSearch}
          />
          {searchQuery ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setSearchQuery(""); setShowSearch(false); }}>
              清空
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Mobile View: Today / Day Plan */}
      {isDayView ? (
        <>
          <div className="mobile-day-strip">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              aria-label="上一周"
              onClick={() => {
                const prev = new Date(monday);
                prev.setDate(prev.getDate() - 7);
                setMobileDay(dateKey(prev));
              }}
            >
              <Icon.ChevronLeft size={16} />
            </button>
            {days.map((date) => {
              const key = dateKey(date);
              return (
                <button
                  key={key}
                  type="button"
                  className={`mobile-day-chip ${key === safeMobileDay ? "active" : ""} ${key === safeTodayKey ? "today" : ""}`}
                  onClick={() => setMobileDay(key)}
                >
                  <span className="dow">{dayLabel(date)}</span>
                  <span className="num tabular">{date.getDate()}</span>
                  <span className="dot-indicator" style={{ opacity: dayHasPlan.has(key) ? 1 : 0 }} />
                </button>
              );
            })}
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              aria-label="下一周"
              onClick={() => {
                const next = new Date(monday);
                next.setDate(next.getDate() + 7);
                setMobileDay(dateKey(next));
              }}
            >
              <Icon.ChevronRight size={16} />
            </button>
          </div>

          <div className="mobile-content">
            <div className="card" style={{ padding: "14px 16px", marginBottom: 12 }}>
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                {mobileDayObj.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "short" })}
              </div>
              <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 3 }}>
                {dayStat.total ? `已完成 ${dayStat.done} / ${dayStat.total} 项计划` : `${isSelectedToday ? "今天" : "当日"}暂无计划安排`}
              </div>
            </div>

            {!readOnly && pastUnfinished.length > 0 ? (
              <div className="card carryover-card" style={{ padding: "10px 12px", marginBottom: 12, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>近 14 天有 {pastUnfinished.length} 项未完成</span>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => onCarryOverAll?.(pastUnfinished, todayKey, 14)}>
                  顺延到今日
                </button>
              </div>
            ) : null}

            {!readOnly ? (
              <form className="card" style={{ padding: 10, marginBottom: 12, display: "flex", flexDirection: "column", gap: 8 }} onSubmit={handleQuickSubmit}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    className="field-input"
                    value={quickText}
                    onChange={(e) => setQuickText(e.target.value)}
                    placeholder={effectiveTaskId === "__inbox__" ? "写一条今日小事（勾完自动进日报）…" : `快速记录${isSelectedToday ? "今日" : "当日"}计划…`}
                  />
                  <button type="submit" className="btn btn-primary" style={{ height: 36 }} disabled={!quickText.trim()}>添加</button>
                </div>
                {activeTasks.length > 0 ? (
                  <CustomSelect
                    variant="sm"
                    value={effectiveTaskId}
                    onChange={setQuickTaskId}
                    options={[
                      { value: "__inbox__", label: "⚡ 今日小事（默认）" },
                      ...activeTasks.map((t) => ({ value: t.id, label: `关联到：${t.name}`, color: catColor(t.category, data.categoryColors) }))
                    ]}
                    ariaLabel="选择归属位置"
                  />
                ) : null}
              </form>
            ) : null}

            {activeInbox.length > 0 ? (
              <div className="card" style={{ marginBottom: 10, padding: "10px 12px" }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6, display: "flex", alignItems: "center", gap: 6 }}>
                  <Icon.Zap size={13} style={{ color: "#d97706" }} /> 今日小事 ({activeInbox.filter((i) => !i.done).length} 待完成)
                  <span className="badge badge-neutral" style={{ fontWeight: 500, fontSize: 10 }}>自动进汇报</span>
                </div>
                {activeInbox.map((item) => {
                  const isEditing = editingInboxId === item.id;
                  return (
                    <div key={item.id} className="plan-check-row">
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
                            style={{ height: 30, padding: "0 8px", fontSize: 13 }}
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
                        )}
                      </div>
                      {!readOnly && !isEditing ? (
                        <div style={{ display: "flex", gap: 2 }}>
                          {!item.done ? (
                            <button type="button" className="btn btn-ghost btn-sm" style={{ padding: "0 6px" }} onClick={() => onConvertInboxToTask?.(item)}>
                              转任务
                            </button>
                          ) : null}
                          <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="删除" onClick={() => onDeleteInboxItem?.(item.id)}>
                            <Icon.X size={13} />
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}

            {!dayGroups.length && !activeInbox.length ? (
              <div className="card">
                <EmptyState
                  icon={<Icon.Target size={22} />}
                  title={data.tasks.length ? `${isSelectedToday ? "今天" : "当日"}暂无计划` : "还没有任务"}
                  description={readOnly ? "该成员当日暂无排期。" : (data.tasks.length ? "在上方输入框里可以极速添加，或切到「任务」页查看全部事项。" : "先创建一个任务或载入示例体验吧。")}
                  actions={!readOnly ? (
                    <>
                      <button type="button" className="btn btn-primary" onClick={onOpenCreateTask}><Icon.Plus size={14} /> 新建任务</button>
                      {!data.tasks.length ? <button type="button" className="btn btn-secondary" onClick={onLoadSample}>载入示例</button> : null}
                    </>
                  ) : null}
                />
              </div>
            ) : dayGroups.map(({ task, items }) => {
              const singleSameTitle =
                items.length === 1 &&
                (items[0].title || "").trim() === (task.name || "").trim() &&
                !(items[0].content || "").trim();
              if (singleSameTitle) {
                const only = items[0];
                return (
                  <div key={task.id} className="card" style={{ marginBottom: 10, padding: "10px 14px", borderLeft: `3px solid ${catColor(task.category, data.categoryColors)}` }}>
                    <div className="plan-check-row" style={{ padding: 0 }}>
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
                      <button
                        type="button"
                        className="today-task-title-btn"
                        style={{ flex: 1, minWidth: 0, textAlign: "left" }}
                        onClick={() => onOpenTask(task)}
                      >
                        <span className={`today-task-name ${only.done ? "done" : ""}`}>{task.name}</span>
                        {only.status === "waiting" ? <span className="badge badge-hold" style={{ marginLeft: 6 }}>待跟进</span> : null}
                      </button>
                      {!readOnly ? (
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenPlanDrawer(task.id, safeMobileDay)}>编辑</button>
                      ) : null}
                    </div>
                  </div>
                );
              }
              return (
                <div key={task.id} className="card" style={{ marginBottom: 10, padding: "12px 14px", borderLeft: `3px solid ${catColor(task.category, data.categoryColors)}` }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 8 }}>
                    <button
                      type="button"
                      className="today-task-title-btn"
                      onClick={() => onOpenTask(task)}
                    >
                      <span className="today-task-name">{task.name}</span>
                    </button>
                    {!readOnly ? (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenPlanDrawer(task.id, safeMobileDay)}>编辑</button>
                    ) : null}
                  </div>
                  {items.map((item, idx) => (
                    <div key={`${task.id}-${safeMobileDay}-${idx}`} className="plan-check-row">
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
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </>
      ) : null}

      {/* Mobile View: All Tasks */}
      {view === "tasks" ? (
        <>
          <div style={{ padding: "8px 14px", background: "var(--surface)", borderBottom: "1px solid var(--border)" }}>
            <div className="pill-strip">
              {["全部", ...data.categories].map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`filter-pill ${filterCat === cat ? "active" : ""}`}
                  style={filterCat === cat && cat !== "全部" ? { background: catColor(cat, data.categoryColors), color: "#fff" } : undefined}
                  onClick={() => setFilterCat(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>
          <div className="mobile-content">
            {!filteredTasks.length ? (
              <div className="card">
                <EmptyState icon={<Icon.ListTodo size={22} />} title="没有匹配的任务" />
              </div>
            ) : filteredTasks.map((task) => (
              <div key={task.id} className="card" style={{ marginBottom: 10, padding: "12px 14px", borderLeft: `3px solid ${catColor(task.category, data.categoryColors)}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                  <div
                    style={{ flex: 1, minWidth: 0, cursor: "pointer" }}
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
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{task.name}</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6, alignItems: "center" }}>
                      <PriorityBadge priority={task.priority} />
                      <StatusBadge status={task.status} />
                      <DeadlineChip task={task} todayKey={todayKey} />
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {!readOnly ? (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpenPlanDrawer(task.id, safeMobileDay)}>记计划</button>
                    ) : null}
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenTask(task)}>详情</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      ) : null}

      {view === "projects" ? <div className="mobile-content" style={{ padding: 0 }}>{renderProjects?.()}</div> : null}
      {view === "report" ? <div className="mobile-content" style={{ padding: 0 }}>{renderReport()}</div> : null}
      {view === "kb" ? <div className="mobile-content" style={{ padding: 0 }}>{renderKnowledge?.()}</div> : null}
      {view === "team" && hasTeamAccess ? <div className="mobile-content" style={{ padding: 0 }}>{renderTeam()}</div> : null}
      {view === "archive" ? <div className="mobile-content" style={{ padding: 0 }}>{renderArchive()}</div> : null}
      {view === "settings" ? (
        <div className="mobile-content" style={{ padding: 0 }}>
          <div style={{ padding: "12px 14px 0", display: "flex", flexDirection: "column", gap: 10 }}>
            {hasTeamAccess && adminUsers.length > 0 ? (
              <div className="card" style={{ padding: "12px 14px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>切换工作台</span>
                <CustomSelect
                  variant="compact"
                  value={workspaceUser?.id ? String(workspaceUser.id) : ""}
                  onChange={(val) => onSwitchWorkspace(adminUsers.find((u) => u.id === Number(val)))}
                  options={adminUsers.map((u) => ({ value: String(u.id), label: u.displayName || u.username, sub: u.departmentName || undefined }))}
                  ariaLabel="切换工作台"
                />
              </div>
            ) : null}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setView("kb")}>
                <Icon.BookOpen size={14} /> 知识库
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setView("projects")}>
                <Icon.Briefcase size={14} /> 项目空间 ({projects.length})
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setView("archive")}>
                <Icon.Archive size={14} /> 已完结 ({data.archivedTasks.length})
              </button>
              {hasTeamAccess ? (
                <button type="button" className="btn btn-secondary" onClick={() => setView("team")}>
                  <Icon.Users size={14} /> 团队总览
                </button>
              ) : null}
            </div>
          </div>
          {renderSettings()}
        </div>
      ) : null}

      <nav className="mobile-tabbar" aria-label="主导航">
        <button type="button" className={`mobile-tab ${isDayView ? "active" : ""}`} onClick={() => setView("today")}>
          <Icon.Target size={19} />
          <span>今日</span>
        </button>
        <button type="button" className={`mobile-tab ${view === "tasks" ? "active" : ""}`} onClick={() => setView("tasks")}>
          <Icon.ListTodo size={19} />
          <span>任务</span>
        </button>
        {!readOnly ? (
          <button type="button" className="mobile-tab fab" aria-label="新建任务" onClick={onOpenCreateTask}>
            <Icon.Plus size={20} />
          </button>
        ) : (
          <button type="button" className={`mobile-tab ${view === "projects" ? "active" : ""}`} onClick={() => setView("projects")}>
            <Icon.Briefcase size={19} />
            <span>项目</span>
          </button>
        )}
        <button type="button" className={`mobile-tab ${view === "report" ? "active" : ""}`} onClick={() => setView("report")}>
          <Icon.FileText size={19} />
          <span>汇报</span>
        </button>
        <button type="button" className={`mobile-tab ${view === "settings" || view === "team" || view === "archive" || view === "projects" || view === "kb" ? "active" : ""}`} onClick={() => setView("settings")}>
          <Icon.Settings size={19} />
          <span>更多</span>
        </button>
      </nav>
    </div>
  );
}
