import React, { useCallback, useEffect, useMemo, useState } from "react";
import { getTeamOverview } from "../sync.js";
import { CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { Avatar, EmptyState, PriorityBadge } from "../components/UI.jsx";

export function TeamView({
  todayKey,
  weekStart,
  weekEnd,
  currentUser,
  isSuperAdmin,
  departments = [],
  onSelectWorkspace,
  onGoToDepartmentReport,
  onToast
}) {
  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [sortBy, setSortBy] = useState("load"); // load | blocked | overdue | name

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const list = await getTeamOverview({
        today: todayKey,
        weekStart,
        weekEnd,
        departmentId: departmentId ? Number(departmentId) : undefined
      });
      setMembers(list);
    } catch (error) {
      console.error(error);
      onToast?.("团队总览加载失败", "error");
    } finally {
      setLoading(false);
    }
  }, [todayKey, weekStart, weekEnd, departmentId, onToast]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const kpis = useMemo(() => {
    let activeTasks = 0;
    let todayTotal = 0;
    let todayDone = 0;
    let overdue = 0;
    let blocked = 0;
    for (const m of members) {
      activeTasks += m.activeTaskCount;
      todayTotal += m.todayPlanTotal;
      todayDone += m.todayPlanDone;
      overdue += m.overdueCount;
      blocked += m.blockedCount || 0;
    }
    return {
      memberCount: members.length,
      activeTasks,
      todayRate: todayTotal > 0 ? Math.round((todayDone / todayTotal) * 100) : null,
      todaySummary: `${todayDone}/${todayTotal}`,
      overdue,
      blocked
    };
  }, [members]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = members.filter((m) => {
      if (!q) return true;
      return (
        String(m.user.displayName || "").toLowerCase().includes(q) ||
        String(m.user.username || "").toLowerCase().includes(q) ||
        String(m.user.departmentName || "").toLowerCase().includes(q) ||
        m.topTasks.some((t) => String(t.name || "").toLowerCase().includes(q))
      );
    });
    return [...list].sort((a, b) => {
      if (sortBy === "blocked") return ((b.blockedCount || 0) - (a.blockedCount || 0)) || (b.overdueCount - a.overdueCount);
      if (sortBy === "overdue") return (b.overdueCount - a.overdueCount) || (b.highPriorityCount - a.highPriorityCount);
      if (sortBy === "name") return (a.user.displayName || a.user.username).localeCompare(b.user.displayName || b.user.username, "zh-CN");
      return (b.todayPlanTotal - a.todayPlanTotal) || (b.activeTaskCount - a.activeTaskCount);
    });
  }, [members, query, sortBy]);

  return (
    <div className="stage-scroll">
      <div className="stage-container">
        <div className="kpi-grid">
          <div className="card kpi-card">
            <span className="kpi-label"><Icon.Users size={14} /> {isSuperAdmin ? "可见成员" : `${currentUser?.departmentName || "本部门"}成员`}</span>
            <span className="kpi-value tabular">{kpis.memberCount}</span>
          </div>
          <div className="card kpi-card">
            <span className="kpi-label"><Icon.ListTodo size={14} /> 活跃任务总量</span>
            <span className="kpi-value tabular">{kpis.activeTasks}</span>
          </div>
          <div className="card kpi-card">
            <span className="kpi-label"><Icon.CheckCircle size={14} /> 今日团队完成率</span>
            <span className="kpi-value tabular" style={{ color: "var(--accent)" }}>
              {kpis.todayRate === null ? "—" : `${kpis.todayRate}%`}
              <span style={{ fontSize: 13, fontWeight: 500, color: "var(--ink-muted)", marginLeft: 8 }}>{kpis.todaySummary}</span>
            </span>
          </div>
          <div className="card kpi-card">
            <span className="kpi-label"><Icon.AlertOctagon size={14} /> 阻塞 / 逾期</span>
            <span className="kpi-value tabular" style={{ color: (kpis.blocked + kpis.overdue) > 0 ? "var(--danger-text)" : "var(--success-text)" }}>
              {kpis.blocked} / {kpis.overdue}
            </span>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 14, flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <div className="search-box">
              <Icon.Search size={14} className="search-box-icon" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索成员、部门或任务…"
                aria-label="搜索团队成员"
              />
            </div>
            {isSuperAdmin && departments.length > 0 ? (
              <CustomSelect
                variant="compact"
                value={departmentId}
                onChange={setDepartmentId}
                options={[
                  { value: "", label: "全公司部门" },
                  ...departments.map((d) => ({ value: String(d.id), label: d.name }))
                ]}
                ariaLabel="按部门隔离筛选"
              />
            ) : currentUser?.departmentName ? (
              <span className="badge badge-active">
                <Icon.Building size={12} /> 部门隔离视角：{currentUser.departmentName}
              </span>
            ) : null}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn btn-primary" onClick={onGoToDepartmentReport}>
              <Icon.FileText size={14} /> 一键生成汇总周报
            </button>
            <CustomSelect
              variant="compact"
              value={sortBy}
              onChange={setSortBy}
              options={[
                { value: "load", label: "按今日负荷排序" },
                { value: "blocked", label: "按阻塞告警排序" },
                { value: "overdue", label: "按逾期风险排序" },
                { value: "name", label: "按姓名排序" }
              ]}
              ariaLabel="排序方式"
            />
            <button type="button" className="btn btn-secondary" onClick={refresh} disabled={loading}>
              <Icon.Refresh size={14} /> 刷新
            </button>
          </div>
        </div>

        {loading && !members.length ? (
          <div className="card" style={{ padding: 40, textAlign: "center", color: "var(--ink-muted)" }}>
            正在汇总团队进度…
          </div>
        ) : !filtered.length ? (
          <EmptyState
            icon={<Icon.Users size={22} />}
            title="没有匹配的团队成员"
            description="试试清空搜索词，或在设置中心配置部门与成员账号。"
          />
        ) : (
          <div className="member-grid">
            {filtered.map((item) => {
              const weekPct = item.weekPlanTotal ? Math.round((item.weekPlanDone / item.weekPlanTotal) * 100) : 0;
              const isSelf = item.user.id === currentUser?.id;
              return (
                <div key={item.user.id} className="card member-card">
                  <div className="member-head">
                    <Avatar name={item.user.displayName || item.user.username} seed={item.user.username} size={38} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span style={{ fontWeight: 700, fontSize: 14.5, color: "var(--ink-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {item.user.displayName || item.user.username}
                        </span>
                        {isSelf ? <span className="badge badge-active">本人</span> : null}
                        {item.user.departmentName ? <span className="badge badge-neutral">{item.user.departmentName}</span> : null}
                        {item.blockedCount > 0 ? <span className="badge badge-blocked tabular">阻塞 {item.blockedCount}</span> : null}
                        {item.overdueCount > 0 ? <span className="badge badge-high tabular">逾期 {item.overdueCount}</span> : null}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                        @{item.user.username} · {item.updatedAt ? `更新于 ${new Date(item.updatedAt).toLocaleDateString("zh-CN")}` : "尚未同步"}
                      </div>
                    </div>
                  </div>

                  <div className="member-metrics tabular">
                    <div>
                      <div className="member-metric-val">{item.todayPlanDone}/{item.todayPlanTotal}</div>
                      <div className="member-metric-label">今日计划</div>
                    </div>
                    <div>
                      <div className="member-metric-val">{item.activeTaskCount}</div>
                      <div className="member-metric-label">活跃任务</div>
                    </div>
                    <div>
                      <div className="member-metric-val">{item.highPriorityCount}</div>
                      <div className="member-metric-label">高优先级</div>
                    </div>
                  </div>

                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, color: "var(--ink-muted)", marginBottom: 4 }}>
                      <span>本周计划完成率</span>
                      <span className="tabular">{item.weekPlanTotal ? `${item.weekPlanDone}/${item.weekPlanTotal} (${weekPct}%)` : "本周暂无排期"}</span>
                    </div>
                    <div className="progress-bar">
                      <div className={`progress-bar-fill ${weekPct === 100 && item.weekPlanTotal > 0 ? "done" : ""}`} style={{ width: `${weekPct}%` }} />
                    </div>
                  </div>

                  <div className="member-tasks-preview">
                    {!item.topTasks.length ? (
                      <div style={{ fontSize: 12, color: "var(--ink-faint)" }}>当前无进行中任务</div>
                    ) : item.topTasks.map((task) => (
                      <div key={task.id} className="member-task-line">
                        <PriorityBadge priority={task.priority} />
                        {task.blocked ? <span className="badge badge-blocked" style={{ padding: "0 4px", fontSize: 10 }}>阻塞</span> : null}
                        <span>{task.name}</span>
                      </div>
                    ))}
                  </div>

                  <button type="button" className="btn btn-secondary btn-block" onClick={() => onSelectWorkspace(item.user)}>
                    进入工作台 <Icon.ArrowRight size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
