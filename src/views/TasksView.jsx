import React, { useMemo, useState } from "react";
import { PRIORITY_OPTIONS, STATUS_OPTIONS, catColor, getCellItems } from "../data.js";
import { Icon } from "../components/Icons.jsx";
import { DeadlineChip, EmptyState, PriorityBadge, StatusBadge } from "../components/UI.jsx";

function nextOption(list, current) {
  const idx = list.indexOf(current);
  return list[(idx + 1) % list.length];
}

export function TasksView({
  categories,
  categoryColors,
  projects = [],
  filteredTasks,
  todayKey,
  weekStart,
  weekEnd,
  filterCat,
  setFilterCat,
  onOpenTask,
  onOpenPlanDrawer,
  onQuickUpdateTask,
  onArchiveTask,
  onCreateTask
}) {
  const [statusFilter, setStatusFilter] = useState("全部");
  const [priorityFilter, setPriorityFilter] = useState("全部");
  const [projectFilter, setProjectFilter] = useState("全部");

  const projectById = useMemo(
    () => new Map(projects.map((p) => [Number(p.id), p])),
    [projects]
  );

  const visibleTasks = useMemo(() => {
    return filteredTasks.filter((task) => {
      if (statusFilter !== "全部" && task.status !== statusFilter) return false;
      if (priorityFilter !== "全部" && task.priority !== priorityFilter) return false;
      if (projectFilter === "blocked" && !task.blocked) return false;
      if (projectFilter !== "全部" && projectFilter !== "blocked" && String(task.projectId || "") !== projectFilter) return false;
      return true;
    });
  }, [filteredTasks, statusFilter, priorityFilter, projectFilter]);

  function getWeekProgress(task) {
    let total = 0;
    let done = 0;
    for (const day of Object.keys(task.dailyActions || {})) {
      if (day < weekStart || day > weekEnd) continue;
      const items = getCellItems(task, day);
      if (items?.length) {
        total += items.length;
        done += items.filter((i) => i.done).length;
      }
    }
    return { total, done };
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

        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <select
            className="workspace-switcher"
            aria-label="按状态筛选"
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
          >
            <option value="全部">全部状态</option>
            {STATUS_OPTIONS.map((status) => <option key={status} value={status}>{status}</option>)}
          </select>
          <select
            className="workspace-switcher"
            aria-label="按优先级筛选"
            value={priorityFilter}
            onChange={(event) => setPriorityFilter(event.target.value)}
          >
            <option value="全部">全部优先级</option>
            {PRIORITY_OPTIONS.map((priority) => <option key={priority} value={priority}>优先级：{priority}</option>)}
          </select>
          <select
            className="workspace-switcher"
            aria-label="按项目或阻塞筛选"
            value={projectFilter}
            onChange={(event) => setProjectFilter(event.target.value)}
          >
            <option value="全部">全部项目/范围</option>
            <option value="blocked">仅看阻塞任务</option>
            {projects.map((p) => <option key={p.id} value={String(p.id)}>项目：{p.name}</option>)}
          </select>
        </div>
      </div>

      <div className="stage-scroll">
        <div className="stage-container">
          <div className="card" style={{ overflow: "hidden" }}>
            <div className="task-list-row head">
              <span>任务名称（点击状态/优先级可快速切换）</span>
              <span>分类</span>
              <span>优先级</span>
              <span>状态</span>
              <span className="col-hide-md">截止时间</span>
              <span className="col-hide-md">本周计划</span>
              <span style={{ textAlign: "right" }}>操作</span>
            </div>

            {!visibleTasks.length ? (
              <EmptyState
                icon={<Icon.ListTodo size={22} />}
                title="没有符合条件的任务"
                description="调整上方筛选条件，或者点击下方按钮新建一个任务。"
                actions={(
                  <button type="button" className="btn btn-primary" onClick={onCreateTask}>
                    <Icon.Plus size={15} /> 新建任务
                  </button>
                )}
              />
            ) : visibleTasks.map((task) => {
              const progress = getWeekProgress(task);
              const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
              return (
                <div key={task.id} className="task-list-row" onClick={() => onOpenTask(task)}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--ink-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {task.name}
                      </span>
                      {task.blocked ? <span className="badge badge-blocked">阻塞</span> : null}
                      {task.projectId && projectById.get(Number(task.projectId)) ? (
                        <span className="badge-project">
                          <span className="pill-dot" style={{ background: projectById.get(Number(task.projectId)).color }} />
                          {projectById.get(Number(task.projectId)).name}
                        </span>
                      ) : null}
                    </div>
                    {task.responsible || task.participants || task.checklist?.length ? (
                      <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }}>
                        {task.responsible}{task.participants ? ` · ${task.participants}` : ""}
                        {task.checklist?.length ? ` · 清单 ${task.checklist.filter((c) => c.done).length}/${task.checklist.length}` : ""}
                      </div>
                    ) : null}
                  </div>

                  <div>
                    <span className="badge badge-neutral" style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis" }}>
                      <span className="badge-dot" style={{ background: catColor(task.category, categoryColors) }} />
                      {task.category}
                    </span>
                  </div>

                  <div>
                    <button
                      type="button"
                      style={{ background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      title="点击切换优先级"
                      onClick={(event) => {
                        event.stopPropagation();
                        onQuickUpdateTask({ ...task, priority: nextOption(PRIORITY_OPTIONS, task.priority) });
                      }}
                    >
                      <PriorityBadge priority={task.priority} />
                    </button>
                  </div>

                  <div>
                    <button
                      type="button"
                      style={{ background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      title="点击切换状态"
                      onClick={(event) => {
                        event.stopPropagation();
                        onQuickUpdateTask({ ...task, status: nextOption(STATUS_OPTIONS, task.status) });
                      }}
                    >
                      <StatusBadge status={task.status} />
                    </button>
                  </div>

                  <div className="col-hide-md">
                    <DeadlineChip task={task} todayKey={todayKey} />
                  </div>

                  <div className="col-hide-md">
                    {progress.total > 0 ? (
                      <div>
                        <div className="tabular" style={{ fontSize: 11.5, color: "var(--ink-secondary)", marginBottom: 4 }}>
                          {progress.done}/{progress.total} ({pct}%)
                        </div>
                        <div className="progress-bar">
                          <div className={`progress-bar-fill ${pct === 100 ? "done" : ""}`} style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    ) : (
                      <span style={{ fontSize: 12, color: "var(--ink-faint)" }}>未排期</span>
                    )}
                  </div>

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 4 }} onClick={(event) => event.stopPropagation()}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      title="记录今日计划"
                      aria-label="记录今日计划"
                      onClick={() => onOpenPlanDrawer(task.id, todayKey)}
                    >
                      <Icon.Calendar size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      title="完结归档"
                      aria-label="完结归档"
                      onClick={() => onArchiveTask(task.id)}
                    >
                      <Icon.Archive size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
