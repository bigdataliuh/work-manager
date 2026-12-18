import React, { useMemo, useState } from "react";
import { catColor, collectUnfinishedPastPlans, dateKey, dayLabel, getCellItems, getMonday } from "../data.js";
import { CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { DeadlineChip, EmptyState, PriorityBadge, ProgressRing, StatusBadge } from "../components/UI.jsx";

export function MobileShell({
  currentUser,
  workspaceUser,
  isAdmin,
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
  onCarryOverAll,
  onSwitchWorkspace,
  onLoadSample,
  renderProjects,
  renderReport,
  renderTeam,
  renderArchive,
  renderSettings,
  banners
}) {
  const [showSearch, setShowSearch] = useState(false);
  const [quickTaskId, setQuickTaskId] = useState("");
  const [quickText, setQuickText] = useState("");

  const mobileDayObj = new Date(`${mobileDay}T00:00:00`);
  const monday = getMonday(mobileDayObj);
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(d.getDate() + i);
    return d;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [dateKey(monday)]);

  const effectiveTaskId = (quickTaskId && data.tasks.some((t) => t.id === quickTaskId))
    ? quickTaskId
    : (data.tasks[0]?.id || "");

  const dayGroups = useMemo(() => {
    const planned = [];
    for (const task of filteredTasks) {
      const items = getCellItems(task, mobileDay);
      if (items?.length) planned.push({ task, items });
    }
    return planned;
  }, [filteredTasks, mobileDay]);

  const dayStat = useMemo(() => {
    let total = 0;
    let done = 0;
    for (const g of dayGroups) {
      total += g.items.length;
      done += g.items.filter((i) => i.done).length;
    }
    return { total, done };
  }, [dayGroups]);

  const dayHasPlan = useMemo(() => {
    const set = new Set();
    days.forEach((d) => {
      const key = dateKey(d);
      if (data.tasks.some((task) => Boolean(getCellItems(task, key)))) set.add(key);
    });
    return set;
  }, [days, data.tasks]);

  const isSelectedToday = mobileDay === todayKey;
  const pastUnfinished = useMemo(
    () => (isSelectedToday ? collectUnfinishedPastPlans(data.tasks, todayKey, 7) : []),
    [isSelectedToday, data.tasks, todayKey]
  );

  function handleQuickSubmit(event) {
    event.preventDefault();
    if (!quickText.trim() || !effectiveTaskId) return;
    onQuickAddPlan(effectiveTaskId, mobileDay, quickText.trim());
    setQuickText("");
  }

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
          <span
            className={`sync-dot ${syncDotCls}`}
            title={sync.errorMessage || sync.status}
            onClick={sync.status === "error" ? sync.retry : undefined}
          />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {view === "today" || view === "tasks" ? (
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              aria-label="搜索"
              onClick={() => setShowSearch((prev) => !prev)}
            >
              <Icon.Search size={17} />
            </button>
          ) : null}
          {view === "today" && !isSelectedToday ? (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMobileDay(todayKey)}>回今日</button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            aria-label="AI 助手"
            onClick={onOpenAiAssistant}
          >
            <Icon.Sparkles size={17} style={{ color: "#7c3aed" }} />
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

      {showSearch && (view === "today" || view === "tasks") ? (
        <div style={{ padding: "8px 14px", background: "var(--surface)", borderBottom: "1px solid var(--border)" }}>
          <input
            className="field-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索任务或计划内容…"
            autoFocus
          />
        </div>
      ) : null}

      {/* Mobile View: Today / Day Plan */}
      {view === "today" || view === "week" ? (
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
                  className={`mobile-day-chip ${key === mobileDay ? "active" : ""} ${key === todayKey ? "today" : ""}`}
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
            <div className="card" style={{ padding: "14px 16px", marginBottom: 12, display: "flex", alignItems: "center", gap: 14 }}>
              <ProgressRing value={dayStat.done} total={dayStat.total} size={48} stroke={4.5} />
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 700, fontSize: 15 }}>
                  {mobileDayObj.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "short" })}
                </div>
                <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>
                  {dayStat.total ? `已完成 ${dayStat.done} / ${dayStat.total} 项计划` : `${isSelectedToday ? "今天" : "当日"}暂无计划安排`}
                </div>
              </div>
            </div>

            {pastUnfinished.length > 0 ? (
              <div className="card carryover-card" style={{ padding: "10px 12px", marginBottom: 12, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>近 7 天有 {pastUnfinished.length} 项未完成</span>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => onCarryOverAll?.(pastUnfinished, todayKey)}>
                  顺延到今日
                </button>
              </div>
            ) : null}

            {data.tasks.length > 0 ? (
              <form className="card" style={{ padding: 10, marginBottom: 12, display: "flex", flexDirection: "column", gap: 8 }} onSubmit={handleQuickSubmit}>
                <CustomSelect
                  value={effectiveTaskId}
                  onChange={setQuickTaskId}
                  options={data.tasks.map((t) => ({ value: t.id, label: t.name, color: catColor(t.category, data.categoryColors) }))}
                  ariaLabel="选择任务"
                />
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    className="field-input"
                    value={quickText}
                    onChange={(e) => setQuickText(e.target.value)}
                    placeholder={`快速记录${isSelectedToday ? "今日" : "当日"}计划…`}
                  />
                  <button type="submit" className="btn btn-primary" disabled={!quickText.trim()}>添加</button>
                </div>
              </form>
            ) : null}

            {!dayGroups.length ? (
              <div className="card">
                <EmptyState
                  icon={<Icon.Target size={22} />}
                  title={data.tasks.length ? `${isSelectedToday ? "今天" : "当日"}暂无计划` : "还没有任务"}
                  description={data.tasks.length ? "在上方输入框里可以极速添加，或切到「任务」页查看全部事项。" : "先创建一个任务或载入示例体验吧。"}
                  actions={(
                    <>
                      <button type="button" className="btn btn-primary" onClick={onOpenCreateTask}><Icon.Plus size={14} /> 新建任务</button>
                      {!data.tasks.length ? <button type="button" className="btn btn-secondary" onClick={onLoadSample}>载入示例</button> : null}
                    </>
                  )}
                />
              </div>
            ) : dayGroups.map(({ task, items }) => (
              <div key={task.id} className="card" style={{ marginBottom: 10, padding: "12px 14px", borderLeft: `3px solid ${catColor(task.category)}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 8 }}>
                  <button
                    type="button"
                    className="today-task-title-btn"
                    onClick={() => onOpenTask(task)}
                  >
                    <span className="today-task-name">{task.name}</span>
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenPlanDrawer(task.id, mobileDay)}>编辑</button>
                </div>
                {items.map((item, idx) => (
                  <div key={`${task.id}-${mobileDay}-${idx}`} className="plan-check-row">
                    <button
                      type="button"
                      className={`check-circle ${item.done ? "done" : ""}`}
                      aria-label={item.done ? "取消完成" : "标记完成"}
                      aria-pressed={item.done}
                      onClick={() => onToggleItemDone(task.id, mobileDay, idx)}
                    >
                      {item.done ? <Icon.Check size={12} strokeWidth={2.6} /> : null}
                    </button>
                    <div className="plan-row-copy">
                      <div className={`plan-row-title ${item.done ? "done" : ""}`}>
                        {item.title || item.content}
                        {item.status === "waiting" ? <span className="badge badge-hold" style={{ marginLeft: 6 }}>待跟进</span> : null}
                      </div>
                      {item.title && item.content ? <div className="plan-row-detail">{item.content}</div> : null}
                    </div>
                  </div>
                ))}
              </div>
            ))}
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
                  style={filterCat === cat && cat !== "全部" ? { background: catColor(cat), color: "#fff" } : undefined}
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
              <div key={task.id} className="card" style={{ marginBottom: 10, padding: "12px 14px", borderLeft: `3px solid ${catColor(task.category)}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                  <div style={{ flex: 1, minWidth: 0 }} onClick={() => onOpenTask(task)}>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{task.name}</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6, alignItems: "center" }}>
                      <PriorityBadge priority={task.priority} />
                      <StatusBadge status={task.status} />
                      <DeadlineChip task={task} todayKey={todayKey} />
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpenPlanDrawer(task.id, mobileDay)}>记计划</button>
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
      {view === "team" ? <div className="mobile-content" style={{ padding: 0 }}>{renderTeam()}</div> : null}
      {view === "archive" ? <div className="mobile-content" style={{ padding: 0 }}>{renderArchive()}</div> : null}
      {view === "settings" ? (
        <div className="mobile-content" style={{ padding: 0 }}>
          <div style={{ padding: "12px 14px 0", display: "flex", flexDirection: "column", gap: 10 }}>
            {isAdmin && adminUsers.length > 0 ? (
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
              <button type="button" className="btn btn-secondary" onClick={() => setView("projects")}>
                <Icon.Briefcase size={14} /> 项目空间 ({projects.length})
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setView("archive")}>
                <Icon.Archive size={14} /> 已完结 ({data.archivedTasks.length})
              </button>
              {isAdmin ? (
                <button type="button" className="btn btn-secondary" style={{ gridColumn: "1 / -1" }} onClick={() => setView("team")}>
                  <Icon.Users size={14} /> 团队总览
                </button>
              ) : null}
            </div>
          </div>
          {renderSettings()}
        </div>
      ) : null}

      <nav className="mobile-tabbar" aria-label="主导航">
        <button type="button" className={`mobile-tab ${view === "today" || view === "week" ? "active" : ""}`} onClick={() => setView("today")}>
          <Icon.Target size={19} />
          <span>今日</span>
        </button>
        <button type="button" className={`mobile-tab ${view === "tasks" ? "active" : ""}`} onClick={() => setView("tasks")}>
          <Icon.ListTodo size={19} />
          <span>任务</span>
        </button>
        <button type="button" className="mobile-tab fab" aria-label="新建任务" onClick={onOpenCreateTask}>
          <Icon.Plus size={20} />
        </button>
        <button type="button" className={`mobile-tab ${view === "report" ? "active" : ""}`} onClick={() => setView("report")}>
          <Icon.FileText size={19} />
          <span>汇报</span>
        </button>
        <button type="button" className={`mobile-tab ${view === "settings" || view === "team" || view === "archive" || view === "projects" ? "active" : ""}`} onClick={() => setView("settings")}>
          <Icon.Settings size={19} />
          <span>更多</span>
        </button>
      </nav>
    </div>
  );
}
