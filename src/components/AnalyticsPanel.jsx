import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getLeadershipDashboard, refreshLeadershipBrief } from "../sync.js";
import { Checkbox, CustomSelect } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { Avatar, Drawer } from "./UI.jsx";

const DEFAULT_WORKSTREAM_LIMIT = 8;

function fmtShortRange(range) {
  if (!range?.startDay || !range?.endDay) return "";
  const s = String(range.startDay).slice(5).replace("-", ".");
  const e = String(range.endDay).slice(5).replace("-", ".");
  return `${s} ~ ${e}`;
}

function fmtShortDay(dayKey) {
  if (!dayKey) return "";
  return String(dayKey).slice(5);
}

function fmtShortDotDay(dayKey) {
  if (!dayKey) return "";
  return String(dayKey).slice(5).replace("-", ".");
}

function fmtClockTime(isoString) {
  if (!isoString) return "";
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function statusBadgeClass(status) {
  if (status === "risk") return "badge-blocked";
  if (status === "warn") return "badge-warn";
  if (status === "silent") return "badge-neutral";
  return "badge-done";
}

function loadBadgeClass(loadLevel) {
  if (loadLevel === "risk") return "badge-blocked";
  if (loadLevel === "high") return "badge-warn";
  if (loadLevel === "normal") return "badge-done";
  return "badge-neutral";
}

function groupItemsByDay(items) {
  const map = new Map();
  for (const it of items || []) {
    const key = it.day || "undated";
    let group = map.get(key);
    if (!group) {
      group = {
        day: it.day || "",
        label: it.weekday ? `${it.weekday}${it.day ? ` ${fmtShortDay(it.day)}` : ""}` : (fmtShortDay(it.day) || "未排日"),
        items: []
      };
      map.set(key, group);
    }
    group.items.push(it);
  }
  return [...map.values()];
}

function CockpitDrawer({ open, title, subtitle, headerAction, onClose, children }) {
  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      width="min(520px, 94vw)"
      headerExtra={headerAction}
    >
      <div className="cockpit-drawer-content">{children}</div>
    </Drawer>
  );
}

export function AnalyticsPanel({
  todayKey,
  departmentId = null,
  scopeLabel = "",
  refreshSignal = 0,
  onDrillDepartment,
  onOpenCollabTask,
  onSelectWorkspace,
  onToast
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [weekTab, setWeekTab] = useState("thisWeek"); // thisWeek | nextWeek
  const [deptSubView, setDeptSubView] = useState("overview"); // overview | details
  const [companyDeptFilter, setCompanyDeptFilter] = useState("all"); // all | alert | silent
  const [subTeamFilter, setSubTeamFilter] = useState("all");
  const [hideBlankMembers, setHideBlankMembers] = useState(false);
  const [expandedMemberIds, setExpandedMemberIds] = useState(() => new Set());
  const [showAllWorkstreams, setShowAllWorkstreams] = useState(false);
  const [drawerState, setDrawerState] = useState(null); // { type: 'project' | 'workstream' | 'member', id }

  const [briefOverrides, setBriefOverrides] = useState({});
  const [briefMeta, setBriefMeta] = useState(null);
  const [briefRefreshing, setBriefRefreshing] = useState(false);
  const [briefFailed, setBriefFailed] = useState(false);

  const reqIdRef = useRef(0);
  const abortRef = useRef(null);
  const briefAbortRef = useRef(null);
  const riskPanelRef = useRef(null);

  const triggerBriefGeneration = useCallback(async ({ force = false, silent = false } = {}) => {
    if (briefAbortRef.current) briefAbortRef.current.abort();
    const controller = new AbortController();
    briefAbortRef.current = controller;
    setBriefRefreshing(true);
    setBriefFailed(false);
    try {
      const res = await refreshLeadershipBrief({
        today: todayKey,
        departmentId: departmentId || undefined,
        force,
        signal: controller.signal
      });
      if (briefAbortRef.current !== controller) return;
      if (res?.summaries && typeof res.summaries === "object") {
        setBriefOverrides((prev) => ({ ...prev, ...res.summaries }));
      }
      if (res?.briefMeta) {
        setBriefMeta((prev) => ({ ...(prev || {}), ...res.briefMeta }));
      }
      if (force && !silent) {
        onToast?.("驾驶舱简报已更新");
      }
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError") return;
      if (briefAbortRef.current !== controller) return;
      setBriefFailed(true);
      if (force && !silent) {
        onToast?.(err?.message || "简报刷新失败，当前显示原始进展", "error");
      }
    } finally {
      if (briefAbortRef.current === controller) {
        briefAbortRef.current = null;
        setBriefRefreshing(false);
      }
    }
  }, [todayKey, departmentId, onToast]);

  const load = useCallback(async () => {
    if (abortRef.current) abortRef.current.abort();
    if (briefAbortRef.current) {
      briefAbortRef.current.abort();
      briefAbortRef.current = null;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError("");
    setBriefRefreshing(false);
    setBriefFailed(false);
    setShowAllWorkstreams(false);
    try {
      const res = await getLeadershipDashboard({
        today: todayKey,
        departmentId: departmentId || undefined,
        signal: controller.signal
      });
      if (reqId !== reqIdRef.current) return;
      setData(res);
      setBriefOverrides({});
      setBriefMeta(res?.briefMeta || null);
      setSubTeamFilter("all");
      setCompanyDeptFilter("all");
      setDrawerState(null);

      // Default expand only the first active member in opt-in details tab
      if (res?.mode === "department" && Array.isArray(res.members) && res.members.length > 0) {
        const firstActive = res.members.find((m) => (m.thisWeekItems?.length || 0) > 0) || res.members[0];
        setExpandedMemberIds(firstActive?.user?.id ? new Set([firstActive.user.id]) : new Set());
      } else {
        setExpandedMemberIds(new Set());
      }

      // Silently generate/refresh cached AI one-line summaries in background when cache is missing or stale
      if (res?.briefMeta?.available && res?.briefMeta?.hasItems && (res.briefMeta.status === "empty" || res.briefMeta.status === "stale")) {
        triggerBriefGeneration({ force: false, silent: true });
      }
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || reqId !== reqIdRef.current) return;
      const msg = err?.message || "驾驶舱加载失败";
      setError(msg);
      onToast?.(msg, "error");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [todayKey, departmentId, onToast, triggerBriefGeneration]);

  useEffect(() => {
    load();
    return () => {
      reqIdRef.current += 1;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (briefAbortRef.current) {
        briefAbortRef.current.abort();
        briefAbortRef.current = null;
      }
    };
  }, [load, refreshSignal]);

  const deptMembersFiltered = useMemo(() => {
    if (!data || data.mode !== "department") return [];
    const list = Array.isArray(data.members) ? data.members : [];
    return list.filter((m) => {
      if (subTeamFilter !== "all" && m.user?.departmentName !== subTeamFilter) return false;
      if (hideBlankMembers) {
        const items = weekTab === "nextWeek" ? (m.nextWeekItems || []) : (m.thisWeekItems || []);
        const ongoing = weekTab === "thisWeek" ? (m.ongoingTasks || []) : [];
        const collabs = weekTab === "thisWeek" ? (m.collabTasks || []) : [];
        if (!items.length && !ongoing.length && !collabs.length) return false;
      }
      return true;
    });
  }, [data, subTeamFilter, hideBlankMembers, weekTab]);

  const scrollToRisks = () => {
    riskPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  if (loading && !data) {
    return (
      <div className="card" style={{ padding: 48, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
        正在汇总驾驶舱全盘数据…
      </div>
    );
  }

  if (!data && error) {
    return (
      <div className="card" style={{ padding: 36, textAlign: "center" }}>
        <div style={{ color: "var(--danger-text)", fontWeight: 600, marginBottom: 10 }}>{error}</div>
        <button type="button" className="btn btn-primary btn-sm" onClick={load}>
          <Icon.Refresh size={13} /> 重新加载
        </button>
      </div>
    );
  }

  if (!data) return null;

  const isThisWeek = weekTab === "thisWeek";
  const briefUpdatedClock = fmtClockTime(briefMeta?.updatedAt);
  const canRefreshBrief = Boolean(isThisWeek && briefMeta?.available && briefMeta?.hasItems);

  const briefControls = canRefreshBrief ? (
    <div className="cockpit-brief-controls">
      <span className="cockpit-cache-meta tabular">
        {briefRefreshing
          ? "正在提炼简报…"
          : briefUpdatedClock
            ? `摘要更新于 ${briefUpdatedClock}`
            : briefFailed
              ? "暂显示原始进展"
              : "等待生成简报"}
      </span>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={briefRefreshing}
        onClick={() => triggerBriefGeneration({ force: true, silent: false })}
      >
        <Icon.Refresh size={12} className={briefRefreshing ? "cockpit-spin" : ""} />
        <span>{briefRefreshing ? "更新中" : "刷新简报"}</span>
      </button>
    </div>
  ) : null;

  // ==================== MODE 1: COMPANY EXECUTIVE DUAL-TRACK VIEW ====================
  if (data.mode === "company") {
    const s = data.summary || {};
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const escalations = Array.isArray(data.escalations) ? data.escalations : [];
    const milestones = Array.isArray(data.nextWeekMilestones) ? data.nextWeekMilestones : [];
    const departments = Array.isArray(data.departments) ? data.departments : [];

    const alertDeptCount = departments.filter((d) => d.hasAlert).length;
    const silentDeptCount = departments.filter((d) => d.isSilent).length;
    const visibleDepartments = departments.filter((d) => {
      if (companyDeptFilter === "alert") return d.hasAlert;
      if (companyDeptFilter === "silent") return d.isSilent;
      return true;
    });

    const activeProject = drawerState?.type === "project"
      ? projects.find((p) => p.projectId === drawerState.id)
      : null;

    return (
      <div className="cockpit-stack">
        {/* Compact Executive Control Strip */}
        <div className="card cockpit-topbar">
          <div className="cockpit-topbar-left">
            <div className="cockpit-scope-pill">
              <span className="cockpit-scope-dot" />
              <span>全公司大盘（{Number(s.totalDepts || departments.length)} 大板块 · {Number(s.totalMembers || 0)} 人）</span>
            </div>
            <div className="segmented" role="tablist" aria-label="周期切换">
              <button
                type="button"
                role="tab"
                aria-selected={isThisWeek}
                className={`segmented-item ${isThisWeek ? "active" : ""}`}
                onClick={() => setWeekTab("thisWeek")}
              >
                本周 {fmtShortRange(data.thisWeek)}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={!isThisWeek}
                className={`segmented-item ${!isThisWeek ? "active" : ""}`}
                onClick={() => setWeekTab("nextWeek")}
              >
                下周 {fmtShortRange(data.nextWeek)}
              </button>
            </div>
          </div>
          <div className="cockpit-topbar-right">
            {briefControls}
          </div>
        </div>

        {/* Layer 1: 4 Executive KPI Cards */}
        <section className="cockpit-kpi-grid tabular" aria-label="全公司核心态势">
          <div className="card cockpit-kpi-card">
            <div className="cockpit-kpi-top">
              <span>公司级重点专项</span>
              <span className="badge badge-active">项目空间</span>
            </div>
            <div className="cockpit-kpi-main">
              <span className="cockpit-kpi-num">{Number(s.projectCount || 0)}</span>
              <span className="cockpit-kpi-unit">项活跃专项在推</span>
            </div>
            <div className="cockpit-kpi-foot">
              <span>综合进度 <strong>{s.projectAvgPct === null || s.projectAvgPct === undefined ? "—" : `${s.projectAvgPct}%`}</strong></span>
              <span>活跃任务 {Number(s.activeTasks || 0)} 项</span>
            </div>
          </div>

          <div className="card cockpit-kpi-card">
            <div className="cockpit-kpi-top">
              <span>{isThisWeek ? "全公司本周推进" : "全公司下周排期"}</span>
              <span className={`badge ${isThisWeek ? "badge-done" : "badge-active"}`}>
                {isThisWeek ? (s.thisWeekRate >= 70 ? "推进顺畅" : "进行中") : "已排定"}
              </span>
            </div>
            <div className="cockpit-kpi-main">
              <span className="cockpit-kpi-num">
                {isThisWeek
                  ? (s.thisWeekRate === null || s.thisWeekRate === undefined ? "—" : `${s.thisWeekRate}%`)
                  : Number(s.nextWeekTotal || 0)}
              </span>
              <span className="cockpit-kpi-unit">
                {isThisWeek
                  ? `${Number(s.thisWeekDone || 0)} / ${Number(s.thisWeekTotal || 0)} 项完成`
                  : "项下周计划"}
              </span>
            </div>
            {isThisWeek ? (
              <div className="progress-bar" style={{ height: 5 }}>
                <div
                  className={`progress-bar-fill ${(s.thisWeekRate || 0) >= 80 ? "done" : ""}`}
                  style={{ width: `${Math.min(100, Number(s.thisWeekRate || 0))}%` }}
                />
              </div>
            ) : (
              <div className="cockpit-kpi-foot">
                <span>关键里程碑 <strong>{Number(s.nextWeekMilestonesCount || 0)}</strong> 项</span>
                <span>活跃板块 {Number(s.activeDepts || 0)}/{Number(s.totalDepts || 0)}</span>
              </div>
            )}
          </div>

          <div className="card cockpit-kpi-card">
            <div className="cockpit-kpi-top">
              <span>板块填报覆盖</span>
              <span className="badge badge-neutral">
                {Number(s.activeDepts || 0)} / {Number(s.totalDepts || 0)} 板块有更新
              </span>
            </div>
            <div className="cockpit-kpi-main">
              <span className="cockpit-kpi-num">
                {Number(s.activeMembers || 0)}
                <small className="cockpit-kpi-denom">/{Number(s.totalMembers || 0)}</small>
              </span>
              <span className="cockpit-kpi-unit">人本周有更新</span>
            </div>
            <div className="cockpit-kpi-foot">
              <span>{silentDeptCount > 0 ? `${silentDeptCount} 个板块未填报` : "全板块已覆盖"}</span>
              <span>本月完结 {Number(s.monthCompletedTasks || 0)} 项</span>
            </div>
          </div>

          <div
            className={`card cockpit-kpi-card ${Number(s.riskCount || 0) > 0 ? "has-alert is-clickable" : ""}`}
            role={Number(s.riskCount || 0) > 0 ? "button" : undefined}
            tabIndex={Number(s.riskCount || 0) > 0 ? 0 : undefined}
            onClick={Number(s.riskCount || 0) > 0 ? scrollToRisks : undefined}
            onKeyDown={Number(s.riskCount || 0) > 0 ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                scrollToRisks();
              }
            } : undefined}
          >
            <div className="cockpit-kpi-top">
              <span>需协调 / 临期卡点</span>
              <span className={`badge ${Number(s.riskCount || 0) > 0 ? "badge-blocked" : "badge-done"}`}>
                {Number(s.riskCount || 0) > 0 ? "需关注" : "无异常"}
              </span>
            </div>
            <div className="cockpit-kpi-main">
              <span
                className="cockpit-kpi-num"
                style={{ color: Number(s.riskCount || 0) > 0 ? "var(--danger-text)" : "var(--success-text)" }}
              >
                {Number(s.riskCount || 0)}
              </span>
              <span className="cockpit-kpi-unit">
                {Number(s.riskCount || 0) > 0
                  ? `${Number(s.blockedCount || 0)} 阻塞 · ${Number(s.overdueCount || 0)} 逾期 · ${Number(s.dueSoonCount || 0)} 临期`
                  : "当前无阻塞或临期项"}
              </span>
            </div>
            <div className="cockpit-kpi-foot">
              {Number(s.riskCount || 0) > 0 ? (
                <span style={{ color: "var(--danger-text)", fontWeight: 500 }}>点击定位卡点明细 →</span>
              ) : (
                <span>各板块交付节奏正常</span>
              )}
            </div>
          </div>
        </section>

        {/* Layer 2 (Track 1): Company Strategic Projects + Escalations & Next-Week Milestones */}
        <section className="cockpit-top-stage">
          <div className="card cockpit-panel">
            <div className="cockpit-panel-head">
              <div className="cockpit-panel-title-wrap">
                <h2 className="cockpit-panel-title">{isThisWeek ? "公司重点专项推进" : "下周重点专项计划"}</h2>
                <span className="cockpit-panel-sub">来源：项目空间 · 点击任意专项查看各部门原始进展</span>
              </div>
              <span className="badge badge-neutral tabular">{projects.length} 个活跃专项</span>
            </div>

            {!projects.length ? (
              <div className="cockpit-empty-box">
                在左侧「项目空间」中立项跨部门专项后，将自动汇聚展示于此，实现跨部门进度与卡点一屏掌控。
              </div>
            ) : (
              <div className="cockpit-workstream-list">
                {projects.map((p) => {
                  const summaryText = isThisWeek
                    ? (briefOverrides[p.briefId] || p.aiSummary || p.fallbackSummary)
                    : p.nextWeekSummary;
                  const cardCls = p.status === "risk" ? "is-risk" : p.status === "warn" ? "is-warn" : "";
                  return (
                    <article
                      key={p.projectId}
                      className={`cockpit-ws-card ${cardCls}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => setDrawerState({ type: "project", id: p.projectId })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setDrawerState({ type: "project", id: p.projectId });
                        }
                      }}
                    >
                      <div className="cockpit-ws-top">
                        <div className="cockpit-ws-name-row">
                          <span className="cockpit-ws-dot" style={{ background: p.color || "var(--accent)" }} />
                          <span className="cockpit-ws-name">{p.name}</span>
                          <span className={`badge ${statusBadgeClass(p.status)}`}>{p.statusLabel}</span>
                        </div>
                        <div className="cockpit-ws-prog tabular">
                          {isThisWeek && p.thisWeekTotal > 0 ? (
                            <div className="cockpit-mini-track">
                              <div
                                className={`progress-bar-fill ${p.progressPct === 100 ? "done" : ""}`}
                                style={{ width: `${p.progressPct}%` }}
                              />
                            </div>
                          ) : null}
                          <span className="cockpit-ws-pct">
                            {isThisWeek
                              ? (p.thisWeekTotal > 0 ? `${p.progressPct}% (${p.thisWeekDone}/${p.thisWeekTotal})` : `在推 ${p.activeTaskCount} 项`)
                              : `下周排 ${p.nextWeekTotal} 项`}
                          </span>
                        </div>
                      </div>

                      <div className="cockpit-ws-summary">{summaryText}</div>

                      <div className="cockpit-ws-foot">
                        <div className="cockpit-dept-chips">
                          {(p.departments || []).map((dn) => (
                            <span key={dn} className="cockpit-dept-tag">{dn}</span>
                          ))}
                          <span>
                            {p.ownerName ? `牵头：${p.ownerName} · ` : ""}{Number(p.memberCount || 0)} 人参与
                          </span>
                        </div>
                        {p.nearestDeadline ? (
                          <span className="tabular">节点：{fmtShortDay(p.nearestDeadline)}</span>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>

          <div className="cockpit-side-stack">
            <div className="card cockpit-panel" ref={riskPanelRef}>
              <div className="cockpit-panel-head">
                <div className="cockpit-panel-title-wrap">
                  <h2 className="cockpit-panel-title">需关注与跨部门卡点</h2>
                </div>
                <span className={`badge tabular ${escalations.length > 0 ? "badge-blocked" : "badge-done"}`}>
                  {escalations.length > 0 ? `${escalations.length} 项` : "正常"}
                </span>
              </div>
              {!escalations.length ? (
                <div className="cockpit-empty-box is-ok">当前全公司暂无阻塞或临期异常事项</div>
              ) : (
                <div className="cockpit-risk-list">
                  {escalations.map((esc, idx) => (
                    <div
                      key={`${esc.workspaceUserId}:${esc.taskId}:${idx}`}
                      className="cockpit-risk-item"
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (esc.projectId && projects.some((p) => p.projectId === esc.projectId)) {
                          setDrawerState({ type: "project", id: esc.projectId });
                        } else {
                          onOpenCollabTask?.({ workspaceUserId: esc.workspaceUserId, taskId: esc.taskId, day: null });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          if (esc.projectId && projects.some((p) => p.projectId === esc.projectId)) {
                            setDrawerState({ type: "project", id: esc.projectId });
                          } else {
                            onOpenCollabTask?.({ workspaceUserId: esc.workspaceUserId, taskId: esc.taskId, day: null });
                          }
                        }
                      }}
                    >
                      <div className="cockpit-risk-head">
                        <span className="cockpit-risk-title">{esc.title}</span>
                        <span className={`badge ${esc.kind === "due_soon" ? "badge-warn" : "badge-blocked"}`}>{esc.badge}</span>
                      </div>
                      <div className="cockpit-risk-desc">{esc.detail}</div>
                      <div className="cockpit-risk-meta">
                        {esc.departmentName} · {esc.ownerName}{esc.projectName ? ` · ${esc.projectName}` : ""}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="card cockpit-panel">
              <div className="cockpit-panel-head">
                <div className="cockpit-panel-title-wrap">
                  <h2 className="cockpit-panel-title">下周关键里程碑</h2>
                  <span className="cockpit-panel-sub">{fmtShortRange(data.nextWeek)}</span>
                </div>
                <span className="badge badge-neutral tabular">{milestones.length} 项</span>
              </div>
              {!milestones.length ? (
                <div className="cockpit-empty-box">下周暂未录入明确截止节点或排期</div>
              ) : (
                <div className="cockpit-milestone-list">
                  {milestones.slice(0, 6).map((ms, idx) => (
                    <div
                      key={`${ms.workspaceUserId}:${ms.taskId}:${ms.day}:${idx}`}
                      className="cockpit-ms-row"
                      role="button"
                      tabIndex={0}
                      onClick={() => onOpenCollabTask?.({ workspaceUserId: ms.workspaceUserId, taskId: ms.taskId, day: ms.day })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onOpenCollabTask?.({ workspaceUserId: ms.workspaceUserId, taskId: ms.taskId, day: ms.day });
                        }
                      }}
                    >
                      <div className="cockpit-ms-date tabular">
                        <span>{fmtShortDotDay(ms.day)}</span>
                        <small>{ms.weekday}</small>
                      </div>
                      <div className="cockpit-ms-info">
                        <div className="cockpit-ms-title">{ms.title}</div>
                        <div className="cockpit-ms-meta">
                          {ms.departmentName} · {ms.ownerName}{ms.kind === "deadline" ? " · 截止日" : ""}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Layer 3 (Track 2): Root Departments Operations Grid */}
        <section className="card cockpit-panel">
          <div className="cockpit-panel-head">
            <div className="cockpit-panel-title-wrap">
              <h2 className="cockpit-panel-title">各板块运转大盘</h2>
              <span className="cockpit-panel-sub">点击任意板块下钻进入该部门全盘驾驶舱</span>
            </div>
            <div className="segmented" role="tablist" aria-label="板块状态筛选">
              <button
                type="button"
                role="tab"
                aria-selected={companyDeptFilter === "all"}
                className={`segmented-item ${companyDeptFilter === "all" ? "active" : ""}`}
                onClick={() => setCompanyDeptFilter("all")}
              >
                全部 ({departments.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={companyDeptFilter === "alert"}
                className={`segmented-item ${companyDeptFilter === "alert" ? "active" : ""}`}
                onClick={() => setCompanyDeptFilter("alert")}
              >
                有卡点 ({alertDeptCount})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={companyDeptFilter === "silent"}
                className={`segmented-item ${companyDeptFilter === "silent" ? "active" : ""}`}
                onClick={() => setCompanyDeptFilter("silent")}
              >
                未填报 ({silentDeptCount})
              </button>
            </div>
          </div>

          {!visibleDepartments.length ? (
            <div className="cockpit-empty-box">当前筛选下暂无对应板块</div>
          ) : (
            <div className="cockpit-dept-grid tabular">
              {visibleDepartments.map((dept) => {
                const highlights = Array.isArray(dept.highlights) ? dept.highlights : [];
                return (
                  <article
                    key={dept.departmentId}
                    className={`card cockpit-dept-card ${dept.isSilent ? "is-silent" : ""}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => onDrillDepartment?.(dept.departmentId)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onDrillDepartment?.(dept.departmentId);
                      }
                    }}
                  >
                    <div className="cockpit-dept-head">
                      <div className="cockpit-dept-title-wrap">
                        <div className="cockpit-dept-name-row">
                          <h3 className="cockpit-dept-name">{dept.name}</h3>
                          <span className={`badge ${statusBadgeClass(dept.status)}`}>{dept.statusLabel}</span>
                        </div>
                        <div className="cockpit-dept-leader">
                          {[dept.leaderLabel, dept.subLabel].filter(Boolean).join(" · ") || "—"}
                        </div>
                      </div>
                      <div className="cockpit-dept-rate">
                        <div className="cockpit-dept-rate-num">
                          {dept.thisWeekRate === null || dept.thisWeekRate === undefined ? "—" : `${dept.thisWeekRate}%`}
                        </div>
                        <div className="cockpit-dept-rate-sub">
                          {Number(dept.membersActive || 0)}/{Number(dept.membersTotal || 0)} 人活跃
                        </div>
                      </div>
                    </div>

                    <div className="cockpit-dept-highlights">
                      {!highlights.length ? (
                        <div className="cockpit-dept-empty">
                          {dept.isSilent ? "本周暂未在工作台录入推进事项" : "当前无推进中的重点任务"}
                        </div>
                      ) : (
                        highlights.map((h) => {
                          const dotCls = h.blocked || h.overdue ? "risk" : h.dueSoon ? "warn" : "";
                          const lineText = briefOverrides[h.briefId] || h.aiSummary || h.latestAction;
                          return (
                            <div
                              key={`${h.workspaceUserId}:${h.taskId}`}
                              className="cockpit-dh-item"
                              role="button"
                              tabIndex={0}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenCollabTask?.({ workspaceUserId: h.workspaceUserId, taskId: h.taskId, day: h.latestDay || null });
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  onOpenCollabTask?.({ workspaceUserId: h.workspaceUserId, taskId: h.taskId, day: h.latestDay || null });
                                }
                              }}
                            >
                              <span className={`cockpit-dh-dot ${dotCls}`} />
                              <div className="cockpit-dh-text">
                                <strong>{h.name}：</strong>
                                <span>{lineText}</span>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>

                    <div className="cockpit-dept-foot">
                      <span>
                        {dept.thisWeekTotal > 0
                          ? `本周事项 ${dept.thisWeekDone}/${dept.thisWeekTotal}`
                          : `在推 ${Number(dept.activeTasks || 0)} 项`}
                      </span>
                      <span className="cockpit-drill-link">
                        进入部门驾驶舱 <Icon.ArrowRight size={12} />
                      </span>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* Project Drill-down Drawer */}
        <CockpitDrawer
          open={Boolean(activeProject)}
          title={activeProject?.name || ""}
          subtitle={activeProject ? `${activeProject.ownerName ? `牵头：${activeProject.ownerName} · ` : ""}涉及 ${(activeProject.departments || []).join(" / ") || "多部门"}${activeProject.nearestDeadline ? ` · 节点 ${fmtShortDay(activeProject.nearestDeadline)}` : ""}` : ""}
          onClose={() => setDrawerState(null)}
        >
          {activeProject ? (
            <>
              <div className="cockpit-drawer-summary">
                <div className="cockpit-drawer-summary-label tabular">
                  本周进度 {activeProject.progressPct}%（{activeProject.thisWeekDone}/{activeProject.thisWeekTotal}）· 活跃任务 {activeProject.activeTaskCount} 项
                </div>
                <div>{briefOverrides[activeProject.briefId] || activeProject.aiSummary || activeProject.fallbackSummary}</div>
              </div>
              <div>
                <div className="cockpit-drawer-section-title">底层原始推进记录</div>
                {!activeProject.items?.length ? (
                  <div className="cockpit-empty-box">该项目暂未录入本周拆日排期</div>
                ) : (
                  <div className="cockpit-drawer-item-list">
                    {activeProject.items.map((it, idx) => (
                      <div
                        key={`${it.workspaceUserId}:${it.taskId}:${it.day}:${idx}`}
                        className="cockpit-drawer-item is-clickable"
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          setDrawerState(null);
                          onOpenCollabTask?.({ workspaceUserId: it.workspaceUserId, taskId: it.taskId, day: it.day || null });
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setDrawerState(null);
                            onOpenCollabTask?.({ workspaceUserId: it.workspaceUserId, taskId: it.taskId, day: it.day || null });
                          }
                        }}
                      >
                        <div className="cockpit-drawer-item-head">
                          <span className="cockpit-drawer-item-meta">
                            <span className={`leader-item-mark ${it.done ? "done" : ""}`}>{it.done ? "✓" : "○"}</span>
                            <span>{it.day ? `${it.weekday} ${fmtShortDay(it.day)}` : "进行中"}</span>
                            <span>· {it.departmentName}</span>
                            <span>· {it.ownerName}</span>
                          </span>
                          {it.blocked ? (
                            <span className="badge badge-blocked">阻塞</span>
                          ) : it.done ? (
                            <span className="badge badge-done">已完成</span>
                          ) : (
                            <span className="badge badge-active">推进中</span>
                          )}
                        </div>
                        <div className="cockpit-drawer-item-task">{it.taskName}</div>
                        {it.text && it.text !== it.taskName ? (
                          <div className="cockpit-drawer-item-text">{it.text}</div>
                        ) : null}
                        {it.blocked && it.blockerReason ? (
                          <div className="cockpit-drawer-blocker">卡点：{it.blockerReason}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : null}
        </CockpitDrawer>
      </div>
    );
  }

  // ==================== MODE 2: HOLISTIC DEPARTMENT COCKPIT + OPT-IN DETAILS ====================
  const s = data.summary || {};
  const subTeams = Array.isArray(data.subTeams) ? data.subTeams : [];
  const workstreams = isThisWeek
    ? (Array.isArray(data.workstreams) ? data.workstreams : [])
    : (Array.isArray(data.nextWeekWorkstreams) ? data.nextWeekWorkstreams : []);
  const totalWorkstreamCount = isThisWeek
    ? Math.max(workstreams.length, Number(s.workstreamCount || 0))
    : Math.max(workstreams.length, Number(s.nextWeekWorkstreamCount || 0));
  const visibleWorkstreams = showAllWorkstreams ? workstreams : workstreams.slice(0, DEFAULT_WORKSTREAM_LIMIT);
  const hiddenWorkstreamCount = Math.max(0, workstreams.length - visibleWorkstreams.length);
  const rhythm = isThisWeek
    ? (Array.isArray(data.thisWeekRhythm) ? data.thisWeekRhythm : [])
    : (Array.isArray(data.nextWeekRhythm) ? data.nextWeekRhythm : []);
  const risks = Array.isArray(data.risks) ? data.risks : [];
  const allMembers = Array.isArray(data.members) ? data.members : [];
  const activeMemberCount = isThisWeek ? Number(s.thisWeekActiveMembers || 0) : Number(s.nextWeekActiveMembers || 0);
  const totalMemberCount = Number(s.memberCount || allMembers.length);
  const maxRhythmTotal = Math.max(...rhythm.map((r) => r.total || 0), 1);
  const remainingThisWeek = Math.max(0, Number(s.thisWeekTotal || 0) - Number(s.thisWeekDone || 0));

  const activeWorkstream = drawerState?.type === "workstream"
    ? [...(data.workstreams || []), ...(data.nextWeekWorkstreams || [])].find((w) => w.key === drawerState.id)
    : null;
  const activeMember = drawerState?.type === "member"
    ? allMembers.find((m) => m.user?.id === drawerState.id)
    : null;

  const toggleExpandedMember = (uid) => {
    setExpandedMemberIds((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  };

  return (
    <div className="cockpit-stack">
      {/* Consolidated Single Department Bar */}
      <div className="card cockpit-topbar">
        <div className="cockpit-topbar-left">
          {data.canGoBackToCompany ? (
            <button
              type="button"
              className="cockpit-back-btn"
              onClick={() => onDrillDepartment?.(null)}
            >
              ← 返回全公司
            </button>
          ) : null}
          <div className="cockpit-scope-pill">
            <span className="cockpit-scope-dot" />
            <span>{data.scopeLabel || scopeLabel || "本部门"}（{totalMemberCount} 人）</span>
          </div>

          <div className="segmented" role="tablist" aria-label="驾驶舱视图层级">
            <button
              type="button"
              role="tab"
              aria-selected={deptSubView === "overview"}
              className={`segmented-item ${deptSubView === "overview" ? "active" : ""}`}
              onClick={() => setDeptSubView("overview")}
            >
              全盘总览
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={deptSubView === "details"}
              className={`segmented-item ${deptSubView === "details" ? "active" : ""}`}
              onClick={() => setDeptSubView("details")}
            >
              成员明细
            </button>
          </div>

          <div className="segmented" role="tablist" aria-label="切换本周或下周">
            <button
              type="button"
              role="tab"
              aria-selected={isThisWeek}
              className={`segmented-item ${isThisWeek ? "active" : ""}`}
              onClick={() => {
                setWeekTab("thisWeek");
                setShowAllWorkstreams(false);
              }}
            >
              本周 {fmtShortRange(data.thisWeek)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isThisWeek}
              className={`segmented-item ${!isThisWeek ? "active" : ""}`}
              onClick={() => {
                setWeekTab("nextWeek");
                setShowAllWorkstreams(false);
              }}
            >
              下周 {fmtShortRange(data.nextWeek)}
            </button>
          </div>
        </div>

        <div className="cockpit-topbar-right">
          {deptSubView === "overview" ? briefControls : null}
        </div>
      </div>

      {/* ==================== SUB-VIEW 1: HOLISTIC OVERVIEW (DEFAULT) ==================== */}
      {deptSubView === "overview" ? (
        <>
          {/* Layer 1: 4 Executive KPI Cards */}
          <section className="cockpit-kpi-grid tabular" aria-label="部门核心态势">
            <div className="card cockpit-kpi-card">
              <div className="cockpit-kpi-top">
                <span>{isThisWeek ? "本周交付进度" : "下周排期总量"}</span>
                <span className={`badge ${isThisWeek ? ((s.thisWeekRate || 0) >= 70 ? "badge-done" : "badge-active") : "badge-active"}`}>
                  {isThisWeek ? ((s.thisWeekRate || 0) >= 70 ? "进展顺利" : "推进中") : "已排定"}
                </span>
              </div>
              <div className="cockpit-kpi-main">
                <span className="cockpit-kpi-num">
                  {isThisWeek
                    ? (s.thisWeekRate === null || s.thisWeekRate === undefined ? "—" : `${s.thisWeekRate}%`)
                    : Number(s.nextWeekTotal || 0)}
                </span>
                <span className="cockpit-kpi-unit">
                  {isThisWeek
                    ? `${Number(s.thisWeekDone || 0)} / ${Number(s.thisWeekTotal || 0)} 项完成`
                    : "项已排定计划"}
                </span>
              </div>
              {isThisWeek ? (
                <div className="progress-bar" style={{ height: 5 }}>
                  <div
                    className={`progress-bar-fill ${(s.thisWeekRate || 0) >= 80 ? "done" : ""}`}
                    style={{ width: `${Math.min(100, Number(s.thisWeekRate || 0))}%` }}
                  />
                </div>
              ) : (
                <div className="cockpit-kpi-foot">
                  <span>覆盖成员 <strong>{activeMemberCount}/{totalMemberCount}</strong> 人</span>
                  <span>{totalWorkstreamCount} 条主线</span>
                </div>
              )}
            </div>

            <div className="card cockpit-kpi-card">
              <div className="cockpit-kpi-top">
                <span>核心工作线</span>
                <span className="badge badge-active">
                  {totalWorkstreamCount} 条主线
                </span>
              </div>
              <div className="cockpit-kpi-main">
                <span className="cockpit-kpi-num">{Number(s.activeTasks || 0)}</span>
                <span className="cockpit-kpi-unit">项活跃任务在推</span>
              </div>
              <div className="cockpit-kpi-foot">
                <span>本月完结 <strong>{Number(s.monthCompletedTasks || 0)}</strong> 项</span>
                <span>高优 {Number(s.highPriorityTasks || 0)} 项</span>
              </div>
            </div>

            <div className="card cockpit-kpi-card">
              <div className="cockpit-kpi-top">
                <span>团队投入与负荷</span>
                <span className="badge badge-neutral">
                  {activeMemberCount} / {totalMemberCount} 有排期
                </span>
              </div>
              <div className="cockpit-kpi-main">
                <span className="cockpit-kpi-num">
                  {totalMemberCount > 0 ? `${Math.round((activeMemberCount / totalMemberCount) * 100)}%` : "—"}
                </span>
                <span className="cockpit-kpi-unit">成员排期覆盖</span>
              </div>
              <div className="cockpit-kpi-foot">
                <span>高负荷 <strong style={{ color: Number(s.highLoadMembers || 0) > 0 ? "var(--warning-text)" : "var(--ink-primary)" }}>{Number(s.highLoadMembers || 0)} 人</strong></span>
                <span>正常 {Number(s.normalLoadMembers || 0)} · 较松 {Number(s.lightLoadMembers || 0)}</span>
              </div>
            </div>

            <div
              className={`card cockpit-kpi-card ${Number(s.riskCount || 0) > 0 ? "has-alert is-clickable" : ""}`}
              role={Number(s.riskCount || 0) > 0 ? "button" : undefined}
              tabIndex={Number(s.riskCount || 0) > 0 ? 0 : undefined}
              onClick={Number(s.riskCount || 0) > 0 ? scrollToRisks : undefined}
              onKeyDown={Number(s.riskCount || 0) > 0 ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  scrollToRisks();
                }
              } : undefined}
            >
              <div className="cockpit-kpi-top">
                <span>需关注卡点</span>
                <span className={`badge ${Number(s.riskCount || 0) > 0 ? "badge-blocked" : "badge-done"}`}>
                  {Number(s.riskCount || 0) > 0 ? "需关注" : "正常"}
                </span>
              </div>
              <div className="cockpit-kpi-main">
                <span
                  className="cockpit-kpi-num"
                  style={{ color: Number(s.riskCount || 0) > 0 ? "var(--danger-text)" : "var(--success-text)" }}
                >
                  {Number(s.riskCount || 0)}
                </span>
                <span className="cockpit-kpi-unit">
                  {Number(s.riskCount || 0) > 0
                    ? `${Number(s.blockedCount || 0)} 阻塞 · ${Number(s.overdueCount || 0)} 逾期 · ${Number(s.dueSoonCount || 0)} 临期`
                    : "无阻塞或逾期"}
                </span>
              </div>
              <div className="cockpit-kpi-foot">
                {Number(s.riskCount || 0) > 0 ? (
                  <span style={{ color: "var(--danger-text)", fontWeight: 500 }}>点击定位异常事项 →</span>
                ) : (
                  <span>团队整体交付平稳</span>
                )}
              </div>
            </div>
          </section>

          {/* Layer 2: Aggregated Workstreams (Left) + Rhythm & Risks (Right) */}
          <section className="cockpit-top-stage">
            <div className="card cockpit-panel">
              <div className="cockpit-panel-head">
                <div className="cockpit-panel-title-wrap">
                  <h2 className="cockpit-panel-title">{isThisWeek ? "核心工作线推进全景" : "下周重点工作线规划"}</h2>
                  <span className="cockpit-panel-sub">按项目与任务自动聚合，点击查看底层原始明细</span>
                </div>
                <span className="badge badge-neutral tabular">
                  {hiddenWorkstreamCount > 0
                    ? `展示前 ${visibleWorkstreams.length} / 共 ${totalWorkstreamCount} 条`
                    : `${totalWorkstreamCount} 条主线`}
                </span>
              </div>

              {!workstreams.length ? (
                <div className="cockpit-empty-box">
                  当前范围暂未录入{isThisWeek ? "本周" : "下周"}重点工作线记录
                </div>
              ) : (
                <div className="cockpit-workstream-list">
                  {visibleWorkstreams.map((ws) => {
                    const summaryText = isThisWeek
                      ? (briefOverrides[ws.briefId] || ws.aiSummary || ws.fallbackSummary)
                      : ws.fallbackSummary;
                    const cardCls = ws.status === "risk" ? "is-risk" : ws.status === "warn" ? "is-warn" : "";
                    return (
                      <article
                        key={ws.key}
                        className={`cockpit-ws-card ${cardCls}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => setDrawerState({ type: "workstream", id: ws.key })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setDrawerState({ type: "workstream", id: ws.key });
                          }
                        }}
                      >
                        <div className="cockpit-ws-top">
                          <div className="cockpit-ws-name-row">
                            <span className="cockpit-ws-name">{ws.name}</span>
                            {ws.kind === "project" ? <span className="badge badge-active">项目组</span> : null}
                            <span className={`badge ${statusBadgeClass(ws.status)}`}>{ws.statusLabel}</span>
                          </div>
                          <div className="cockpit-ws-prog tabular">
                            {isThisWeek && ws.total > 0 ? (
                              <div className="cockpit-mini-track">
                                <div
                                  className={`progress-bar-fill ${ws.progressPct === 100 ? "done" : ""}`}
                                  style={{ width: `${ws.progressPct}%` }}
                                />
                              </div>
                            ) : null}
                            <span className="cockpit-ws-pct">
                              {isThisWeek
                                ? (ws.total > 0 ? `${ws.done}/${ws.total} (${ws.progressPct}%)` : `在推 ${ws.activeTaskCount} 项`)
                                : `排 ${ws.total} 项`}
                            </span>
                          </div>
                        </div>

                        <div className="cockpit-ws-summary">{summaryText}</div>

                        <div className="cockpit-ws-foot">
                          <div className="cockpit-ws-people">
                            <div className="cockpit-avatar-stack">
                              {(ws.people || []).slice(0, 4).map((p) => (
                                <Avatar key={p.id} name={p.name} seed={p.username} size={22} />
                              ))}
                            </div>
                            <span>{(ws.people || []).map((p) => p.name).join("、")}</span>
                          </div>
                          {ws.nearestDeadline ? (
                            <span className="tabular">节点：{fmtShortDay(ws.nearestDeadline)}</span>
                          ) : null}
                        </div>
                      </article>
                    );
                  })}
                  {workstreams.length > DEFAULT_WORKSTREAM_LIMIT ? (
                    <button
                      type="button"
                      className="cockpit-expand-btn"
                      onClick={() => setShowAllWorkstreams((v) => !v)}
                    >
                      {showAllWorkstreams
                        ? `收起至前 ${DEFAULT_WORKSTREAM_LIMIT} 条`
                        : `展开其余 ${hiddenWorkstreamCount} 条工作线（共 ${totalWorkstreamCount} 条）`}
                    </button>
                  ) : null}
                </div>
              )}
            </div>

            <div className="cockpit-side-stack">
              {/* Weekly Delivery Rhythm */}
              <div className="card cockpit-panel">
                <div className="cockpit-panel-head">
                  <div className="cockpit-panel-title-wrap">
                    <h2 className="cockpit-panel-title">{isThisWeek ? "本周交付节奏" : "下周排期分布"}</h2>
                    <span className="cockpit-panel-sub">按天分布</span>
                  </div>
                </div>
                <div
                  className="cockpit-rhythm-bars tabular"
                  style={{ gridTemplateColumns: `repeat(${Math.max(rhythm.length, 5)}, minmax(0, 1fr))` }}
                >
                  {rhythm.map((col) => {
                    const outerH = col.total > 0 ? Math.max(16, Math.round((col.total / maxRhythmTotal) * 68)) : 6;
                    const donePct = col.total > 0 ? Math.round((col.done / col.total) * 100) : 0;
                    const allDone = col.total > 0 && col.done === col.total;
                    return (
                      <div
                        key={col.day}
                        className={`cockpit-rhythm-col ${col.isToday ? "is-today" : ""} ${allDone ? "is-all-done" : ""}`}
                        data-tooltip={`${col.weekday} ${fmtShortDay(col.day)}：已完成 ${col.done}/${col.total}`}
                      >
                        <span className="cockpit-rhythm-val">
                          {isThisWeek ? (col.total > 0 ? `${col.done}/${col.total}` : "0") : col.total}
                        </span>
                        <div className="cockpit-rhythm-outer" style={{ height: outerH }}>
                          <div className="cockpit-rhythm-done" style={{ height: `${donePct}%` }} />
                        </div>
                        <span className="cockpit-rhythm-day">{col.weekday}</span>
                      </div>
                    );
                  })}
                </div>
                <div className="cockpit-rhythm-legend">
                  <span>深色已完成 · 浅色待推进</span>
                  <span className="tabular">
                    {isThisWeek ? `剩余 ${remainingThisWeek} 项待收口` : `共排定 ${Number(s.nextWeekTotal || 0)} 项`}
                  </span>
                </div>
              </div>

              {/* Risk & Attention Radar */}
              <div className="card cockpit-panel" ref={riskPanelRef}>
                <div className="cockpit-panel-head">
                  <div className="cockpit-panel-title-wrap">
                    <h2 className="cockpit-panel-title">风险与关键节点</h2>
                    <span className="cockpit-panel-sub">阻塞 / 逾期 / 临期</span>
                  </div>
                  <span className={`badge tabular ${risks.length > 0 ? "badge-blocked" : "badge-done"}`}>
                    {risks.length > 0 ? `${risks.length} 项` : "正常"}
                  </span>
                </div>
                {!risks.length ? (
                  <div className="cockpit-empty-box is-ok">当前无阻塞、逾期或 3 天内临期事项</div>
                ) : (
                  <div className="cockpit-risk-list">
                    {risks.map((rk, idx) => (
                      <div
                        key={`${rk.workspaceUserId}:${rk.taskId}:${idx}`}
                        className="cockpit-risk-item"
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (workstreams.some((w) => w.key === rk.workstreamKey)) {
                            setDrawerState({ type: "workstream", id: rk.workstreamKey });
                          } else {
                            onOpenCollabTask?.({ workspaceUserId: rk.workspaceUserId, taskId: rk.taskId, day: null });
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            if (workstreams.some((w) => w.key === rk.workstreamKey)) {
                              setDrawerState({ type: "workstream", id: rk.workstreamKey });
                            } else {
                              onOpenCollabTask?.({ workspaceUserId: rk.workspaceUserId, taskId: rk.taskId, day: null });
                            }
                          }
                        }}
                      >
                        <div className="cockpit-risk-head">
                          <span className="cockpit-risk-title">{rk.title}</span>
                          <span className={`badge ${rk.kind === "due_soon" ? "badge-warn" : "badge-blocked"}`}>{rk.badge}</span>
                        </div>
                        <div className="cockpit-risk-desc">{rk.detail}</div>
                        <div className="cockpit-risk-meta">{rk.ownerName} · {rk.workstreamName}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Layer 3: Compact 1-Screen All-Member Workload Overview */}
          <section className="card cockpit-panel">
            <div className="cockpit-panel-head">
              <div className="cockpit-panel-title-wrap">
                <h2 className="cockpit-panel-title">团队成员负荷一览</h2>
                <span className="cockpit-panel-sub">全员紧凑总览，点击任意成员查看按天明细</span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setDeptSubView("details")}
              >
                切换成员明细视图 <Icon.ArrowRight size={12} />
              </button>
            </div>

            {!allMembers.length ? (
              <div className="cockpit-empty-box">当前范围内暂无成员数据</div>
            ) : (
              <div className="cockpit-member-compact-grid tabular">
                {allMembers.map((row) => {
                  const u = row.user || {};
                  const done = isThisWeek ? Number(row.thisWeekDone || 0) : 0;
                  const total = isThisWeek ? Number(row.thisWeekTotal || 0) : Number(row.nextWeekTotal || 0);
                  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
                  const focusStr = (row.focusTags || []).join(" · ") || (row.activeTaskCount > 0 ? `进行中 ${row.activeTaskCount} 项任务` : "本周暂无排期");

                  return (
                    <div
                      key={u.id}
                      className="cockpit-member-pill"
                      role="button"
                      tabIndex={0}
                      onClick={() => setDrawerState({ type: "member", id: u.id })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setDrawerState({ type: "member", id: u.id });
                        }
                      }}
                    >
                      <div className="cockpit-mp-left">
                        <Avatar name={u.displayName || u.username} seed={u.username} size={30} />
                        <div className="cockpit-mp-info">
                          <div className="cockpit-mp-name-line">
                            <span className="cockpit-mp-name">{u.displayName || u.username}</span>
                            <span className="cockpit-mp-role">
                              {[u.jobTitle, subTeams.length >= 2 ? u.departmentName : ""].filter(Boolean).join(" · ")}
                            </span>
                          </div>
                          <div className="cockpit-mp-tags" data-tooltip={focusStr}>{focusStr}</div>
                        </div>
                      </div>

                      <div className="cockpit-mp-right">
                        <span className={`badge ${loadBadgeClass(row.loadLevel)}`}>{row.loadLabel}</span>
                        <div className="cockpit-mp-prog">
                          <span className="cockpit-mp-prog-txt">
                            {isThisWeek ? (total > 0 ? `${done}/${total}` : "—") : (total > 0 ? `排 ${total}` : "—")}
                          </span>
                          <div className="progress-bar" style={{ height: 4, width: 64 }}>
                            <div
                              className={`progress-bar-fill ${pct === 100 && total > 0 ? "done" : ""}`}
                              style={{ width: `${isThisWeek ? pct : (total > 0 ? 40 : 0)}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      ) : (
        /* ==================== SUB-VIEW 2: OPT-IN MEMBER DETAILS (COLLAPSIBLE + DAY-GROUPED) ==================== */
        <div className="cockpit-detail-wrap">
          <div className="cockpit-detail-bar">
            <div className="cockpit-detail-bar-left">
              <button
                type="button"
                className="leader-check-toggle"
                aria-pressed={hideBlankMembers}
                onClick={() => setHideBlankMembers((v) => !v)}
              >
                <Checkbox checked={hideBlankMembers} readOnly ariaLabel="隐藏空白成员" />
                <span>隐藏空白成员</span>
              </button>
              {subTeams.length >= 2 ? (
                <CustomSelect
                  variant="compact"
                  value={subTeamFilter}
                  onChange={setSubTeamFilter}
                  options={[
                    { value: "all", label: "全部子团队" },
                    ...subTeams.map((st) => ({ value: st, label: st }))
                  ]}
                  ariaLabel="按子团队筛选"
                />
              ) : null}
            </div>
            <div className="cockpit-detail-bar-right">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setExpandedMemberIds(new Set(deptMembersFiltered.map((r) => r.user?.id).filter(Boolean)))}
              >
                全部展开
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setExpandedMemberIds(new Set())}
              >
                全部折叠
              </button>
            </div>
          </div>

          {!deptMembersFiltered.length ? (
            <div className="card" style={{ padding: 36, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
              {hideBlankMembers ? "当前筛选下暂无已排期成员，可取消“隐藏空白成员”查看全员" : "当前范围内暂无成员数据"}
            </div>
          ) : (
            <div className="cockpit-detail-list">
              {deptMembersFiltered.map((row) => {
                const u = row.user || {};
                const items = isThisWeek ? (row.thisWeekItems || []) : (row.nextWeekItems || []);
                const ongoing = isThisWeek ? (row.ongoingTasks || []) : [];
                const collabs = isThisWeek ? (row.collabTasks || []) : [];
                const doneCnt = items.filter((it) => it.done).length;
                const isEmpty = !items.length && !ongoing.length && !collabs.length;
                const isOpen = expandedMemberIds.has(u.id);
                const dayGroups = groupItemsByDay(items);
                const focusStr = (row.focusTags || []).join(" · ");

                return (
                  <article key={u.id} className={`card cockpit-detail-card ${isEmpty ? "is-empty" : ""}`}>
                    <div
                      className="cockpit-detail-head"
                      role="button"
                      tabIndex={0}
                      onClick={() => toggleExpandedMember(u.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          toggleExpandedMember(u.id);
                        }
                      }}
                    >
                      <div className="cockpit-mp-left">
                        <span className="cockpit-detail-caret">
                          {isOpen ? <Icon.ChevronDown size={15} /> : <Icon.ChevronRight size={15} />}
                        </span>
                        <Avatar name={u.displayName || u.username} seed={u.username} size={32} />
                        <div className="cockpit-mp-info">
                          <div className="cockpit-mp-name-line">
                            <span className="cockpit-mp-name">{u.displayName || u.username}</span>
                            <span className="cockpit-mp-role">
                              {[u.jobTitle, subTeams.length >= 2 ? u.departmentName : ""].filter(Boolean).join(" · ") || "成员"}
                            </span>
                            <span className={`badge ${loadBadgeClass(row.loadLevel)}`}>{row.loadLabel}</span>
                          </div>
                          {focusStr ? <div className="cockpit-mp-tags">{focusStr}</div> : null}
                        </div>
                      </div>

                      <div className="cockpit-detail-head-right tabular">
                        {!items.length ? (
                          <span className="badge badge-neutral">
                            {ongoing.length > 0 ? `进行中 ${ongoing.length} 项` : (isThisWeek ? "本周暂无排期" : "下周暂未排期")}
                          </span>
                        ) : isThisWeek ? (
                          <span className={`badge ${doneCnt === items.length ? "badge-done" : "badge-active"}`}>
                            已完成 {doneCnt}/{items.length}
                          </span>
                        ) : (
                          <span className="badge badge-active">已排 {items.length} 项</span>
                        )}
                        {onSelectWorkspace ? (
                          <button
                            type="button"
                            className="leader-ws-link"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectWorkspace(u);
                            }}
                          >
                            工作台 →
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {isOpen ? (
                      <div className="cockpit-detail-body">
                        {dayGroups.length > 0 ? (
                          <div className="cockpit-day-groups">
                            {dayGroups.map((dg) => (
                              <div key={dg.day || dg.label} className="cockpit-day-group">
                                <div className="cockpit-day-label tabular">{dg.label}</div>
                                <div className="cockpit-day-items">
                                  {dg.items.map((it, idx) => {
                                    const clickable = !it.isInbox && Boolean(it.taskId);
                                    const showText = it.text && it.text !== it.taskName;
                                    return (
                                      <div
                                        key={`${it.day}:${it.taskId || "inbox"}:${idx}`}
                                        className={`leader-item-row ${clickable ? "is-clickable" : ""} ${it.done ? "is-done" : ""}`}
                                        role={clickable ? "button" : undefined}
                                        tabIndex={clickable ? 0 : undefined}
                                        onClick={clickable ? () => onOpenCollabTask?.({ workspaceUserId: u.id, taskId: it.taskId, day: it.day }) : undefined}
                                        onKeyDown={clickable ? (e) => {
                                          if (e.key === "Enter" || e.key === " ") {
                                            e.preventDefault();
                                            onOpenCollabTask?.({ workspaceUserId: u.id, taskId: it.taskId, day: it.day });
                                          }
                                        } : undefined}
                                      >
                                        <span className={`leader-item-mark ${it.done ? "done" : ""}`}>{it.done ? "✓" : "○"}</span>
                                        <span className={`leader-item-task ${it.isInbox ? "inbox" : ""}`}>
                                          {it.isRecurring ? "↻ " : ""}{it.taskName}
                                        </span>
                                        {showText ? <span className="leader-item-text">{it.text}</span> : null}
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : null}

                        {ongoing.length > 0 ? (
                          <div className={`leader-ongoing-strip ${items.length > 0 ? "has-items" : ""}`}>
                            <span className="leader-ongoing-label">
                              {items.length > 0 ? "其他进行中：" : "进行中任务（本周暂未拆日排期）："}
                            </span>
                            <div className="leader-ongoing-chips">
                              {ongoing.map((ot) => (
                                <button
                                  key={ot.taskId}
                                  type="button"
                                  className="leader-ongoing-chip"
                                  onClick={() => onOpenCollabTask?.({ workspaceUserId: u.id, taskId: ot.taskId, day: null })}
                                >
                                  <span>{ot.name}</span>
                                  {ot.deadlineDate ? <small className="tabular">截止 {fmtShortDay(ot.deadlineDate)}</small> : null}
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null}

                        {collabs.length > 0 ? (
                          <div className={`leader-ongoing-strip ${(items.length > 0 || ongoing.length > 0) ? "has-items" : ""}`}>
                            <span className="leader-ongoing-label">参与协同：</span>
                            <div className="leader-ongoing-chips">
                              {collabs.map((ct) => (
                                <button
                                  key={`${ct.workspaceUserId}:${ct.taskId}`}
                                  type="button"
                                  className="leader-ongoing-chip"
                                  onClick={() => onOpenCollabTask?.({ workspaceUserId: ct.workspaceUserId, taskId: ct.taskId, day: null })}
                                >
                                  <span>{ct.name}</span>
                                  <small>发起：{ct.ownerName}</small>
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null}

                        {isEmpty ? (
                          <div className="leader-member-empty">
                            工作台暂无{isThisWeek ? "本周" : "下周"}安排记录
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Workstream Drill-Down Drawer */}
      <CockpitDrawer
        open={Boolean(activeWorkstream)}
        title={activeWorkstream?.name || ""}
        subtitle={activeWorkstream ? `参与：${(activeWorkstream.people || []).map((p) => p.name).join("、") || "—"}${activeWorkstream.nearestDeadline ? ` · 节点 ${fmtShortDay(activeWorkstream.nearestDeadline)}` : ""}` : ""}
        onClose={() => setDrawerState(null)}
      >
        {activeWorkstream ? (
          <>
            <div className="cockpit-drawer-summary">
              <div className="cockpit-drawer-summary-label tabular">
                {activeWorkstream.total > 0
                  ? `已完成 ${activeWorkstream.done}/${activeWorkstream.total}（${activeWorkstream.progressPct}%）`
                  : `活跃任务 ${activeWorkstream.activeTaskCount} 项`}
              </div>
              <div>{briefOverrides[activeWorkstream.briefId] || activeWorkstream.aiSummary || activeWorkstream.fallbackSummary}</div>
            </div>
            <div>
              <div className="cockpit-drawer-section-title">底层原始推进记录（点击进入任务详情）</div>
              <div className="cockpit-drawer-item-list">
                {(activeWorkstream.details || []).map((it, idx) => (
                  <div
                    key={`${it.workspaceUserId}:${it.taskId}:${it.day}:${idx}`}
                    className="cockpit-drawer-item is-clickable"
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setDrawerState(null);
                      onOpenCollabTask?.({ workspaceUserId: it.workspaceUserId, taskId: it.taskId, day: it.day || null });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setDrawerState(null);
                        onOpenCollabTask?.({ workspaceUserId: it.workspaceUserId, taskId: it.taskId, day: it.day || null });
                      }
                    }}
                  >
                    <div className="cockpit-drawer-item-head">
                      <span className="cockpit-drawer-item-meta">
                        <span className={`leader-item-mark ${it.done ? "done" : ""}`}>{it.done ? "✓" : "○"}</span>
                        <span>{it.day ? `${it.weekday} ${fmtShortDay(it.day)}` : "进行中"}</span>
                        <span>· {it.ownerName}</span>
                      </span>
                      {it.blocked ? (
                        <span className="badge badge-blocked">阻塞</span>
                      ) : it.done ? (
                        <span className="badge badge-done">已完成</span>
                      ) : (
                        <span className="badge badge-active">推进中</span>
                      )}
                    </div>
                    {it.taskName !== activeWorkstream.name ? (
                      <div className="cockpit-drawer-item-task">{it.taskName}</div>
                    ) : null}
                    <div className="cockpit-drawer-item-text">{it.text}</div>
                    {it.blocked && it.blockerReason ? (
                      <div className="cockpit-drawer-blocker">卡点：{it.blockerReason}</div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          </>
        ) : null}
      </CockpitDrawer>

      {/* Member Drill-Down Drawer */}
      <CockpitDrawer
        open={Boolean(activeMember)}
        title={activeMember ? `${activeMember.user?.displayName || activeMember.user?.username}${activeMember.user?.jobTitle ? ` · ${activeMember.user.jobTitle}` : ""}` : ""}
        subtitle={activeMember ? (isThisWeek
          ? `本周已完成 ${activeMember.thisWeekDone || 0}/${activeMember.thisWeekTotal || 0} 项 · 活跃任务 ${activeMember.activeTaskCount || 0} 项`
          : `下周已排 ${activeMember.nextWeekTotal || 0} 项计划`) : ""}
        headerAction={activeMember && onSelectWorkspace ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              const target = activeMember.user;
              setDrawerState(null);
              onSelectWorkspace(target);
            }}
          >
            进入工作台 <Icon.ArrowRight size={12} />
          </button>
        ) : null}
        onClose={() => setDrawerState(null)}
      >
        {activeMember ? (() => {
          const mItems = isThisWeek ? (activeMember.thisWeekItems || []) : (activeMember.nextWeekItems || []);
          const mGroups = groupItemsByDay(mItems);
          const mOngoing = isThisWeek ? (activeMember.ongoingTasks || []) : [];
          return (
            <>
              {mGroups.length > 0 ? (
                <div className="cockpit-drawer-days">
                  {mGroups.map((dg) => (
                    <div key={dg.day || dg.label}>
                      <div className="cockpit-drawer-section-title tabular">{dg.label}</div>
                      <div className="cockpit-drawer-item-list">
                        {dg.items.map((it, idx) => {
                          const clickable = !it.isInbox && Boolean(it.taskId);
                          return (
                            <div
                              key={`${it.day}:${it.taskId || "inbox"}:${idx}`}
                              className={`cockpit-drawer-item ${clickable ? "is-clickable" : ""}`}
                              role={clickable ? "button" : undefined}
                              tabIndex={clickable ? 0 : undefined}
                              onClick={clickable ? () => {
                                setDrawerState(null);
                                onOpenCollabTask?.({ workspaceUserId: activeMember.user.id, taskId: it.taskId, day: it.day });
                              } : undefined}
                              onKeyDown={clickable ? (e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  setDrawerState(null);
                                  onOpenCollabTask?.({ workspaceUserId: activeMember.user.id, taskId: it.taskId, day: it.day });
                                }
                              } : undefined}
                            >
                              <div className="cockpit-drawer-item-head">
                                <span className="cockpit-drawer-item-meta">
                                  <span className={`leader-item-mark ${it.done ? "done" : ""}`}>{it.done ? "✓" : "○"}</span>
                                  <span className="cockpit-drawer-item-task">{it.isRecurring ? "↻ " : ""}{it.taskName}</span>
                                </span>
                              </div>
                              {it.text && it.text !== it.taskName ? (
                                <div className="cockpit-drawer-item-text">{it.text}</div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="cockpit-empty-box">
                  该成员暂无{isThisWeek ? "本周" : "下周"}拆日排期记录
                </div>
              )}

              {mOngoing.length > 0 ? (
                <div>
                  <div className="cockpit-drawer-section-title">其他进行中任务</div>
                  <div className="leader-ongoing-chips">
                    {mOngoing.map((ot) => (
                      <button
                        key={ot.taskId}
                        type="button"
                        className="leader-ongoing-chip"
                        onClick={() => {
                          setDrawerState(null);
                          onOpenCollabTask?.({ workspaceUserId: activeMember.user.id, taskId: ot.taskId, day: null });
                        }}
                      >
                        <span>{ot.name}</span>
                        {ot.deadlineDate ? <small className="tabular">截止 {fmtShortDay(ot.deadlineDate)}</small> : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          );
        })() : null}
      </CockpitDrawer>
    </div>
  );
}
