import React, { useCallback, useEffect, useMemo, useState } from "react";
import { PRIORITY_OPTIONS, STATUS_OPTIONS, catColor, deadlineSortValue, formatRecurrenceLabel, getCellItems } from "../data.js";
import { Checkbox, CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { DeadlineChip, EmptyState, PriorityBadge, StatusBadge } from "../components/UI.jsx";

const PRIO_RANK = { 高: 0, 中: 1, 低: 2 };
const PRIO_PILL_CLASS = { 高: "tone-high", 中: "tone-mid", 低: "tone-low" };
const STATUS_PILL_CLASS = { 进行中: "tone-active", 待启动: "tone-pending", 已搁置: "tone-hold", 已完成: "tone-done" };

export function TasksView({
  categories,
  categoryColors,
  projects = [],
  readOnly = false,
  filteredTasks,
  collabTasks = [],
  todayKey,
  weekStart,
  weekEnd,
  filterCat,
  setFilterCat,
  onOpenTask,
  onOpenCollabTask,
  onOpenPlanDrawer,
  onQuickUpdateTask,
  onBatchUpdateTasks,
  onArchiveTask,
  onCreateTask
}) {
  const [statusFilter, setStatusFilter] = useState("全部");
  const [priorityFilter, setPriorityFilter] = useState("全部");
  const [projectFilter, setProjectFilter] = useState("全部");
  const [onlyBlocked, setOnlyBlocked] = useState(false);
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  const [sortBy, setSortBy] = useState("default"); // default | deadline | priority | progress | name
  const [showMoreFilters, setShowMoreFilters] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());

  const projectById = useMemo(
    () => new Map(projects.map((p) => [Number(p.id), p])),
    [projects]
  );

  useEffect(() => {
    if (projectFilter !== "全部" && !projects.some((p) => String(p.id) === projectFilter)) {
      setProjectFilter("全部");
    }
  }, [projectFilter, projects]);

  const getWeekProgress = useCallback((task) => {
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
  }, [weekStart, weekEnd]);

  const visibleTasks = useMemo(() => {
    const list = filteredTasks.filter((task) => {
      if (statusFilter !== "全部" && task.status !== statusFilter) return false;
      if (priorityFilter !== "全部" && task.priority !== priorityFilter) return false;
      if (projectFilter !== "全部" && String(task.projectId || "") !== projectFilter) return false;
      if (onlyBlocked && !task.blocked) return false;
      if (onlyOverdue) {
        const isOverdue = task.status !== "已完成" && task.deadlineMode === "date" && Boolean(task.deadlineDate) && task.deadlineDate < todayKey;
        if (!isOverdue) return false;
      }
      return true;
    });
    if (sortBy === "default") return list;
    return [...list].sort((a, b) => {
      if (sortBy === "deadline") {
        const da = deadlineSortValue(a);
        const db = deadlineSortValue(b);
        if (da !== db) return da - db;
        return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hans-CN");
      }
      if (sortBy === "priority") {
        const pa = PRIO_RANK[a.priority] ?? 1;
        const pb = PRIO_RANK[b.priority] ?? 1;
        if (pa !== pb) return pa - pb;
        return deadlineSortValue(a) - deadlineSortValue(b);
      }
      if (sortBy === "progress") {
        const ra = getWeekProgress(a);
        const rb = getWeekProgress(b);
        const pctA = ra.total ? ra.done / ra.total : -1;
        const pctB = rb.total ? rb.done / rb.total : -1;
        return pctB - pctA;
      }
      return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hans-CN");
    });
  }, [filteredTasks, statusFilter, priorityFilter, projectFilter, onlyBlocked, onlyOverdue, todayKey, sortBy, getWeekProgress]);

  const advancedFilterCount = (statusFilter !== "全部" ? 1 : 0) + (priorityFilter !== "全部" ? 1 : 0) + (projectFilter !== "全部" ? 1 : 0);
  const hasActiveFilter = filterCat !== "全部" || advancedFilterCount > 0 || onlyBlocked || onlyOverdue || sortBy !== "default";

  function resetAllFilters() {
    setFilterCat("全部");
    setStatusFilter("全部");
    setPriorityFilter("全部");
    setProjectFilter("全部");
    setOnlyBlocked(false);
    setOnlyOverdue(false);
    setSortBy("default");
  }

  const visibleSelectedIds = useMemo(
    () => visibleTasks.filter((t) => selectedIds.has(t.id)).map((t) => t.id),
    [visibleTasks, selectedIds]
  );

  const allVisibleSelected = visibleTasks.length > 0 && visibleSelectedIds.length === visibleTasks.length;

  function toggleSelectAll() {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleTasks.map((t) => t.id)));
    }
  }

  function toggleSelectOne(id) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function runBatch(op, value) {
    if (!visibleSelectedIds.length || readOnly) return;
    onBatchUpdateTasks?.(visibleSelectedIds, op, value);
    if (op === "archive" || op === "delete") setSelectedIds(new Set());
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

        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <button
            type="button"
            className={`filter-pill ${onlyBlocked ? "active" : ""}`}
            style={onlyBlocked ? { background: "var(--danger-solid)", color: "#fff" } : undefined}
            onClick={() => setOnlyBlocked((v) => !v)}
          >
            <Icon.AlertOctagon size={12} /> 阻塞
          </button>
          <button
            type="button"
            className={`filter-pill ${onlyOverdue ? "active" : ""}`}
            style={onlyOverdue ? { background: "var(--warning)", color: "#fff" } : undefined}
            onClick={() => setOnlyOverdue((v) => !v)}
          >
            <Icon.Clock size={12} /> 逾期
          </button>
          <button
            type="button"
            className={`filter-pill ${showMoreFilters || advancedFilterCount > 0 ? "active" : ""}`}
            aria-expanded={showMoreFilters}
            onClick={() => setShowMoreFilters((v) => !v)}
          >
            <Icon.Sliders size={12} /> 筛选{advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ""}
          </button>
          <CustomSelect
            variant="compact"
            value={sortBy}
            onChange={setSortBy}
            options={[
              { value: "default", label: "默认排序" },
              { value: "deadline", label: "按截止日期" },
              { value: "priority", label: "按优先级" },
              { value: "progress", label: "按本周进度" },
              { value: "name", label: "按任务名称" }
            ]}
            ariaLabel="排序方式"
          />
          {hasActiveFilter ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={resetAllFilters}>
              <Icon.RotateCcw size={12} /> 重置
            </button>
          ) : null}
        </div>
      </div>

      {showMoreFilters ? (
        <div className="subbar-extra-filters">
          <CustomSelect
            variant="compact"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[{ value: "全部", label: "全部状态" }, ...STATUS_OPTIONS.map((s) => ({ value: s, label: s }))]}
            ariaLabel="按状态筛选"
          />
          <CustomSelect
            variant="compact"
            value={priorityFilter}
            onChange={setPriorityFilter}
            options={[{ value: "全部", label: "全部优先级" }, ...PRIORITY_OPTIONS.map((p) => ({ value: p, label: `优先级：${p}` }))]}
            ariaLabel="按优先级筛选"
          />
          {projects.length > 0 ? (
            <CustomSelect
              variant="compact"
              value={projectFilter}
              onChange={setProjectFilter}
              options={[
                { value: "全部", label: "全部项目组" },
                ...projects.map((p) => ({ value: String(p.id), label: p.name, color: p.color }))
              ]}
              ariaLabel="按项目筛选"
            />
          ) : null}
        </div>
      ) : null}

      <div className="stage-scroll">
        <div className="stage-container">
          {!readOnly && visibleSelectedIds.length > 0 ? (
            <div className="card" style={{ padding: "10px 14px", marginBottom: 12, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", borderColor: "var(--accent)", background: "var(--accent-soft)" }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--accent)" }}>
                已选中 {visibleSelectedIds.length} 项任务
              </span>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => runBatch("status", "已完成")}>
                  <Icon.Check size={13} /> 标记完成
                </button>
                <button type="button" className="btn btn-success btn-sm" onClick={() => runBatch("archive")}>
                  <Icon.Archive size={13} /> 批量归档
                </button>
                <CustomSelect
                  variant="compact"
                  value=""
                  placeholder="改优先级…"
                  options={PRIORITY_OPTIONS.map((p) => ({ value: p, label: `设为 ${p} 优先级` }))}
                  onChange={(val) => { if (val) runBatch("priority", val); }}
                  ariaLabel="批量修改优先级"
                />
                <CustomSelect
                  variant="compact"
                  value=""
                  placeholder="改分类…"
                  options={categories.map((c) => ({ value: c, label: c, color: catColor(c, categoryColors) }))}
                  onChange={(val) => { if (val) runBatch("category", val); }}
                  ariaLabel="批量修改分类"
                />
                {projects.length > 0 ? (
                  <CustomSelect
                    variant="compact"
                    value=""
                    placeholder="改项目组…"
                    options={[
                      { value: "__none__", label: "移出项目组" },
                      ...projects.filter((p) => p.status === "active").map((p) => ({ value: String(p.id), label: p.name, color: p.color }))
                    ]}
                    onChange={(val) => { if (val) runBatch("projectId", val === "__none__" ? null : Number(val)); }}
                    ariaLabel="批量修改项目组"
                  />
                ) : null}
                <button type="button" className="btn btn-danger btn-sm" onClick={() => runBatch("delete")}>
                  <Icon.Trash size={13} /> 删除
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedIds(new Set())}>
                  取消
                </button>
              </div>
            </div>
          ) : null}

          <div className="card" style={{ overflow: "visible" }}>
            <div className="task-list-row head">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                {!readOnly ? (
                  <span onClick={(e) => e.stopPropagation()}>
                    <Checkbox checked={allVisibleSelected} onChange={toggleSelectAll} ariaLabel="全选当前列表" />
                  </span>
                ) : null}
                <span>任务名称</span>
              </span>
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
                  <div style={{ display: "flex", gap: 8 }}>
                    {hasActiveFilter ? (
                      <button type="button" className="btn btn-secondary" onClick={resetAllFilters}>
                        重置筛选
                      </button>
                    ) : null}
                    {!readOnly ? (
                      <button type="button" className="btn btn-primary" onClick={onCreateTask}>
                        <Icon.Plus size={15} /> 新建任务
                      </button>
                    ) : null}
                  </div>
                )}
              />
            ) : visibleTasks.map((task) => {
              const progress = getWeekProgress(task);
              const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
              const isSelected = selectedIds.has(task.id);
              return (
                <div key={task.id} className={`task-list-row ${isSelected ? "selected" : ""}`} onClick={() => onOpenTask(task)}>
                  <div style={{ minWidth: 0, display: "flex", alignItems: "flex-start", gap: 8 }}>
                    {!readOnly ? (
                      <span style={{ paddingTop: 2 }} onClick={(e) => e.stopPropagation()}>
                        <Checkbox checked={isSelected} onChange={() => toggleSelectOne(task.id)} ariaLabel={`选择 ${task.name}`} />
                      </span>
                    ) : null}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--ink-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {task.name}
                        </span>
                        {task.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(task.recurrence)}</span> : null}
                        {task.blocked ? <span className="badge badge-blocked">阻塞</span> : null}
                        {task.projectId && projectById.get(Number(task.projectId)) ? (
                          <span className="badge-project">
                            <span className="pill-dot" style={{ background: projectById.get(Number(task.projectId)).color }} />
                            {projectById.get(Number(task.projectId)).name}
                          </span>
                        ) : null}
                        <span className="col-show-md">
                          <DeadlineChip task={task} todayKey={todayKey} />
                        </span>
                      </div>
                      {task.responsible || task.participants ? (
                        <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }}>
                          {task.responsible}{task.participants ? ` · ${task.participants}` : ""}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div>
                    <span className="badge badge-neutral" style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis" }}>
                      <span className="badge-dot" style={{ background: catColor(task.category, categoryColors) }} />
                      {task.category}
                    </span>
                  </div>

                  <div onClick={(event) => event.stopPropagation()}>
                    {readOnly ? (
                      <PriorityBadge priority={task.priority} />
                    ) : (
                      <CustomSelect
                        variant="sm"
                        className={`cselect-pill ${PRIO_PILL_CLASS[task.priority] || "tone-mid"}`}
                        value={task.priority}
                        options={PRIORITY_OPTIONS.map((p) => ({ value: p, label: p }))}
                        onChange={(val) => onQuickUpdateTask({ ...task, priority: val }, `优先级已设为「${val}」`)}
                        ariaLabel="修改优先级"
                      />
                    )}
                  </div>

                  <div onClick={(event) => event.stopPropagation()}>
                    {readOnly ? (
                      <StatusBadge status={task.status} />
                    ) : (
                      <CustomSelect
                        variant="sm"
                        className={`cselect-pill ${STATUS_PILL_CLASS[task.status] || "tone-pending"}`}
                        value={task.status}
                        options={STATUS_OPTIONS.map((s) => ({ value: s, label: s }))}
                        onChange={(val) => onQuickUpdateTask({ ...task, status: val }, `状态已更新为「${val}」`)}
                        ariaLabel="修改状态"
                      />
                    )}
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
                    {!readOnly ? (
                      <>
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
                      </>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>

          {Array.isArray(collabTasks) && collabTasks.length > 0 ? (
            <div className="card" style={{ marginTop: 14 }}>
              <div className="card-header">
                <div className="card-title">
                  <Icon.Users size={15} style={{ color: "var(--accent)" }} />
                  <span>同事协同任务（同步共编，无副本）</span>
                </div>
                <span className="badge badge-active tabular">{collabTasks.length}</span>
              </div>
              <div className="card-body" style={{ paddingTop: 4, paddingBottom: 4 }}>
                {collabTasks.map((ct) => {
                  const ownerLabel = ct.workspaceUser?.displayName || ct.workspaceUser?.username || "同事";
                  const proj = ct.projectId ? projectById.get(Number(ct.projectId)) : null;
                  return (
                    <div
                      key={`${ct.workspaceUser?.id}:${ct.id}`}
                      className="side-list-item"
                      style={{ padding: "10px 6px" }}
                      onClick={() => onOpenCollabTask?.({ workspaceUserId: ct.workspaceUser?.id, taskId: ct.id })}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--ink-primary)" }}>{ct.name}</span>
                          <PriorityBadge priority={ct.priority} />
                          <StatusBadge status={ct.status} />
                          {ct.recurrence ? <span className="badge badge-neutral">↻ {formatRecurrenceLabel(ct.recurrence)}</span> : null}
                          {ct.blocked ? <span className="badge badge-blocked">阻塞</span> : null}
                          {proj ? (
                            <span className="badge-project">
                              <span className="pill-dot" style={{ background: proj.color }} />
                              {proj.name}
                            </span>
                          ) : null}
                          <DeadlineChip task={ct} todayKey={todayKey} />
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 3 }}>
                          发起人：{ownerLabel}
                          {ct.weekPlanTotal > 0 ? ` · 本周 ${ct.weekPlanDone}/${ct.weekPlanTotal}` : ""}
                          {ct.checklistTotal > 0 ? ` · 清单 ${ct.checklistDone}/${ct.checklistTotal}` : ""}
                        </div>
                      </div>
                      <span className="btn btn-secondary btn-sm" style={{ flexShrink: 0 }}>
                        打开共编
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}
