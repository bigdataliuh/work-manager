import React, { useCallback, useEffect, useState } from "react";
import { getAnalyticsOverview } from "../sync.js";
import { Icon } from "./Icons.jsx";

const STATUS_COLORS = {
  进行中: "var(--accent)",
  待启动: "#64748B",
  已搁置: "var(--warning)",
  已完成: "var(--success)"
};

const PRIORITY_COLORS = {
  高: "var(--danger)",
  中: "var(--warning)",
  低: "#64748B"
};

export function AnalyticsPanel({ todayKey, departmentId = null, onToast }) {
  const [days, setDays] = useState(14);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getAnalyticsOverview({
        today: todayKey,
        days,
        departmentId: departmentId || undefined
      });
      setData(res);
    } catch (err) {
      onToast?.(err?.message || "数据看板加载失败", "error");
    } finally {
      setLoading(false);
    }
  }, [todayKey, days, departmentId, onToast]);

  useEffect(() => {
    load();
  }, [load]);

  if (loading && !data) {
    return (
      <div className="card" style={{ padding: 48, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
        正在基于 SQL 关系索引实时聚合团队数据…
      </div>
    );
  }

  if (!data) return null;

  const { summary, statusBreakdown = [], priorityBreakdown = [], categoryBreakdown = [], dailyTrend = [], departmentBreakdown = [], projectBreakdown = [] } = data;
  const maxTrendVal = Math.max(1, ...dailyTrend.map((d) => d.total || 0));
  const totalStatusCount = Math.max(1, statusBreakdown.reduce((acc, s) => acc + s.count, 0));
  const totalPriorityCount = Math.max(1, priorityBreakdown.reduce((acc, p) => acc + p.count, 0));
  const maxCatCount = Math.max(1, ...categoryBreakdown.map((c) => c.active + c.done));

  return (
    <div className="analytics-stack">
      {/* Toolbar */}
      <div className="analytics-head-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div className="segmented" role="tablist" aria-label="统计周期">
            {[7, 14, 30].map((d) => (
              <button
                key={d}
                type="button"
                role="tab"
                aria-selected={days === d}
                className={`segmented-item ${days === d ? "active" : ""}`}
                onClick={() => setDays(d)}
              >
                近 {d} 天
              </button>
            ))}
          </div>
          <span className="badge badge-neutral tabular">
            {data.range?.startDay} ~ {data.range?.endDay}
          </span>
          <span className="badge badge-active">关系型 SQL 实时统计</span>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={load} disabled={loading}>
          <Icon.Refresh size={13} /> {loading ? "刷新中…" : "刷新数据"}
        </button>
      </div>

      {/* Period Summary KPIs */}
      <div className="kpi-grid">
        <div className="card kpi-card">
          <span className="kpi-label"><Icon.CheckCircle size={14} /> 近 {days} 天计划完成率</span>
          <span className="kpi-value tabular" style={{ color: "var(--accent)" }}>
            {summary.periodCompletionRate === null ? "—" : `${summary.periodCompletionRate}%`}
            <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--ink-muted)", marginLeft: 8 }}>
              {summary.periodPlanDone}/{summary.periodPlanTotal} 项
            </span>
          </span>
        </div>
        <div className="card kpi-card">
          <span className="kpi-label"><Icon.ListTodo size={14} /> 活跃 / 已完结任务</span>
          <span className="kpi-value tabular">
            {summary.activeTasks}
            <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--ink-muted)", marginLeft: 8 }}>
              已完结 {summary.completedTasks}
            </span>
          </span>
        </div>
        <div className="card kpi-card">
          <span className="kpi-label"><Icon.AlertOctagon size={14} /> 阻塞 / 已逾期</span>
          <span className="kpi-value tabular" style={{ color: (summary.blockedTasks + summary.overdueTasks) > 0 ? "var(--danger-text)" : "var(--success-text)" }}>
            {summary.blockedTasks} / {summary.overdueTasks}
          </span>
        </div>
        <div className="card kpi-card">
          <span className="kpi-label"><Icon.Clock size={14} /> 3 天内临期提醒</span>
          <span className="kpi-value tabular" style={{ color: summary.dueSoonTasks > 0 ? "var(--warning)" : "var(--ink-primary)" }}>
            {summary.dueSoonTasks}
          </span>
        </div>
      </div>

      {/* Daily Execution Trend SVG Chart */}
      <div className="card">
        <div className="card-header">
          <div className="card-title"><Icon.BarChart size={15} /> 近 {days} 天每日计划执行趋势</div>
          <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 11.5, color: "var(--ink-muted)" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span className="analytics-legend-dot" style={{ background: "var(--accent)" }} /> 已完成
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span className="analytics-legend-dot" style={{ background: "var(--border-strong)" }} /> 计划总量
            </span>
          </div>
        </div>
        <div className="card-body">
          <div className="analytics-trend-chart">
            {dailyTrend.map((slot) => {
              const totalPct = Math.round((slot.total / maxTrendVal) * 100);
              const donePct = slot.total > 0 ? Math.round((slot.done / maxTrendVal) * 100) : 0;
              const rate = slot.total > 0 ? Math.round((slot.done / slot.total) * 100) : 0;
              const shortDay = slot.day.slice(5);
              const isTodaySlot = slot.day === todayKey;
              return (
                <div
                  key={slot.day}
                  className={`analytics-trend-col ${isTodaySlot ? "today" : ""}`}
                  title={`${slot.day}：完成 ${slot.done} / 总计 ${slot.total}（${rate}%）`}
                >
                  <div className="analytics-trend-count tabular">{slot.total > 0 ? slot.total : ""}</div>
                  <div className="analytics-trend-bar-track">
                    <div className="analytics-trend-bar-total" style={{ height: `${totalPct}%` }} />
                    <div className="analytics-trend-bar-done" style={{ height: `${donePct}%` }} />
                  </div>
                  <div className="analytics-trend-label tabular">
                    {days > 16 ? (Number(slot.day.slice(8)) % 3 === 1 || isTodaySlot ? shortDay : "") : shortDay}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 2-Col Breakdown: Status/Priority + Category */}
      <div className="analytics-grid-2">
        <div className="card">
          <div className="card-header">
            <div className="card-title"><Icon.Sliders size={15} /> 任务状态与优先级结构</div>
          </div>
          <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div>
              <div className="analytics-sub-title">活跃任务状态分布</div>
              <div className="analytics-stacked-bar">
                {statusBreakdown.map((item) => item.count > 0 ? (
                  <div
                    key={item.status}
                    style={{ width: `${(item.count / totalStatusCount) * 100}%`, background: STATUS_COLORS[item.status] || "var(--accent)" }}
                    title={`${item.status}：${item.count} 项`}
                  />
                ) : null)}
              </div>
              <div className="analytics-legend-grid">
                {statusBreakdown.map((item) => (
                  <div key={item.status} className="analytics-legend-item">
                    <span className="analytics-legend-dot" style={{ background: STATUS_COLORS[item.status] || "var(--accent)" }} />
                    <span>{item.status}</span>
                    <strong className="tabular">{item.count}</strong>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <div className="analytics-sub-title">未完成任务优先级分布</div>
              <div className="analytics-stacked-bar">
                {priorityBreakdown.map((item) => item.count > 0 ? (
                  <div
                    key={item.priority}
                    style={{ width: `${(item.count / totalPriorityCount) * 100}%`, background: PRIORITY_COLORS[item.priority] || "var(--accent)" }}
                    title={`${item.priority}优先级：${item.count} 项`}
                  />
                ) : null)}
              </div>
              <div className="analytics-legend-grid">
                {priorityBreakdown.map((item) => (
                  <div key={item.priority} className="analytics-legend-item">
                    <span className="analytics-legend-dot" style={{ background: PRIORITY_COLORS[item.priority] || "var(--accent)" }} />
                    <span>{item.priority}优先级</span>
                    <strong className="tabular">{item.count}</strong>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div className="card-title"><Icon.Folder size={15} /> 任务分类负载排行</div>
          </div>
          <div className="card-body">
            {!categoryBreakdown.length ? (
              <div style={{ textAlign: "center", padding: "24px 0", color: "var(--ink-muted)", fontSize: 12.5 }}>暂无任务数据</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {categoryBreakdown.map((cat) => {
                  const total = cat.active + cat.done;
                  const widthPct = Math.round((total / maxCatCount) * 100);
                  const donePct = total > 0 ? Math.round((cat.done / total) * 100) : 0;
                  return (
                    <div key={cat.category} className="analytics-hbar-row">
                      <div className="analytics-hbar-head">
                        <span style={{ fontWeight: 600, fontSize: 12.5 }}>{cat.category}</span>
                        <span className="tabular" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                          推进 {cat.active} · 已完结 {cat.done}
                          {cat.blocked > 0 ? <span style={{ color: "var(--danger-text)", marginLeft: 6 }}>阻塞 {cat.blocked}</span> : null}
                        </span>
                      </div>
                      <div className="analytics-hbar-track">
                        <div className="analytics-hbar-fill" style={{ width: `${widthPct}%` }}>
                          <div className="analytics-hbar-done" style={{ width: `${donePct}%` }} />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Department Execution Table */}
      <div className="card">
        <div className="card-header">
          <div className="card-title"><Icon.Building size={15} /> 部门负载与近 {days} 天执行完成率</div>
          <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>按活跃任务量排序</span>
        </div>
        {!departmentBreakdown.length ? (
          <div style={{ padding: 28, textAlign: "center", color: "var(--ink-muted)", fontSize: 12.5 }}>暂无部门统计数据</div>
        ) : (
          <div className="analytics-table-wrap">
            <table className="analytics-table">
              <thead>
                <tr>
                  <th>部门</th>
                  <th>人数</th>
                  <th>活跃任务</th>
                  <th>已完结</th>
                  <th>阻塞 / 逾期</th>
                  <th style={{ minWidth: 170 }}>近 {days} 天计划完成率</th>
                </tr>
              </thead>
              <tbody>
                {departmentBreakdown.map((dept) => (
                  <tr key={dept.departmentId || dept.departmentName}>
                    <td style={{ fontWeight: 600 }}>{dept.departmentName}</td>
                    <td className="tabular">{dept.memberCount}</td>
                    <td className="tabular">{dept.activeTasks}</td>
                    <td className="tabular" style={{ color: "var(--ink-muted)" }}>{dept.completedTasks}</td>
                    <td className="tabular">
                      {(dept.blockedTasks + dept.overdueTasks) > 0 ? (
                        <span style={{ color: "var(--danger-text)", fontWeight: 600 }}>
                          {dept.blockedTasks} / {dept.overdueTasks}
                        </span>
                      ) : (
                        <span style={{ color: "var(--success-text)" }}>0 / 0</span>
                      )}
                    </td>
                    <td>
                      <div className="analytics-rate-cell">
                        <div className="analytics-rate-bar">
                          <div style={{ width: `${dept.completionRate ?? 0}%` }} />
                        </div>
                        <span className="tabular" style={{ fontSize: 12, minWidth: 72, textAlign: "right" }}>
                          {dept.completionRate === null ? "—" : `${dept.completionRate}%`}
                          <span style={{ color: "var(--ink-faint)", marginLeft: 4 }}>({dept.planDone}/{dept.planTotal})</span>
                        </span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Active Cross-Department Projects Health */}
      {projectBreakdown.length > 0 ? (
        <div className="card">
          <div className="card-header">
            <div className="card-title"><Icon.Briefcase size={15} /> 跨部门项目健康度概览</div>
          </div>
          <div className="analytics-table-wrap">
            <table className="analytics-table">
              <thead>
                <tr>
                  <th>项目组</th>
                  <th>任务总数</th>
                  <th>推进中</th>
                  <th>已完成</th>
                  <th>阻塞 / 逾期</th>
                </tr>
              </thead>
              <tbody>
                {projectBreakdown.map((p) => (
                  <tr key={p.projectId}>
                    <td>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontWeight: 600 }}>
                        <span className="pill-dot" style={{ background: p.color }} />
                        {p.name}
                        {p.code ? <span className="badge badge-neutral">{p.code}</span> : null}
                      </span>
                    </td>
                    <td className="tabular">{p.totalTasks}</td>
                    <td className="tabular">{p.activeTasks}</td>
                    <td className="tabular" style={{ color: "var(--success-text)" }}>{p.completedTasks}</td>
                    <td className="tabular">
                      {(p.blockedTasks + p.overdueTasks) > 0 ? (
                        <span style={{ color: "var(--danger-text)", fontWeight: 600 }}>{p.blockedTasks} / {p.overdueTasks}</span>
                      ) : (
                        <span style={{ color: "var(--success-text)" }}>0 / 0</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
}
