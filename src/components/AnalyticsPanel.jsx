import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getLeadershipDashboard } from "../sync.js";
import { CustomSelect } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { Avatar } from "./UI.jsx";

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
  const [subTeamFilter, setSubTeamFilter] = useState("all");
  const [hideBlankMembers, setHideBlankMembers] = useState(false);
  const reqIdRef = useRef(0);
  const abortRef = useRef(null);

  const load = useCallback(async () => {
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await getLeadershipDashboard({
        today: todayKey,
        departmentId: departmentId || undefined,
        signal: controller.signal
      });
      if (reqId !== reqIdRef.current) return;
      setData(res);
      setSubTeamFilter("all");
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || reqId !== reqIdRef.current) return;
      const msg = err?.message || "领导看板加载失败";
      setError(msg);
      onToast?.(msg, "error");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [todayKey, departmentId, onToast]);

  useEffect(() => {
    load();
    return () => {
      reqIdRef.current += 1;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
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
        if (!items.length && !ongoing.length) return false;
      }
      return true;
    });
  }, [data, subTeamFilter, hideBlankMembers, weekTab]);

  if (loading && !data) {
    return (
      <div className="card" style={{ padding: 48, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
        正在汇总领导看板数据…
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

  // ==================== COMPANY LEADERSHIP VIEW ====================
  if (data.mode === "company") {
    const s = data.summary || {};
    const departments = Array.isArray(data.departments) ? data.departments : [];
    const milestones = Array.isArray(data.nextWeekMilestones) ? data.nextWeekMilestones : [];

    return (
      <div className="leader-stack">
        {/* Single Quiet Fact Strip */}
        <div className="card leader-fact-strip tabular">
          <div className="leader-fact-items">
            <span>
              在推重点事 <strong>{Number(s.activeTasks || 0)}</strong> 项
            </span>
            <span>
              本月已完结 <strong>{Number(s.monthCompletedTasks || 0)}</strong> 项
            </span>
            <span>
              下周关键节点 <strong>{Number(s.nextWeekMilestonesCount || 0)}</strong> 个
            </span>
          </div>
          <div className="leader-fact-right">
            本周有更新：<strong>{Number(s.activeDepts || 0)}/{Number(s.totalDepts || 0)}</strong> 个部门 ·{" "}
            <strong>{Number(s.activeMembers || 0)}/{Number(s.totalMembers || 0)}</strong> 人
          </div>
        </div>

        {/* Block 1: Per-Department Current Key Workstreams */}
        <section className="leader-section">
          <div className="leader-section-head">
            <h2 className="leader-section-title">各部门当前重点推进情况</h2>
            <p className="leader-section-sub">
              直接看清每个部门正在推进的重点工作与最新进展，点击部门卡片进入查看成员本周安排
            </p>
          </div>

          {!departments.length ? (
            <div className="card" style={{ padding: 32, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
              暂无可见部门数据
            </div>
          ) : (
            <div className="leader-dept-grid">
              {departments.map((dept) => {
                const isSilent = Number(dept.activeTasks || 0) === 0 && Number(dept.membersActive || 0) === 0;
                const activePct = dept.membersTotal > 0
                  ? Math.min(100, Math.round((Number(dept.membersActive || 0) / Number(dept.membersTotal)) * 100))
                  : 0;
                const highlights = Array.isArray(dept.highlights) ? dept.highlights : [];

                return (
                  <article
                    key={dept.departmentId}
                    className={`card leader-dept-card ${isSilent ? "is-silent" : ""}`}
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
                    <div className="leader-dept-top">
                      <div className="leader-dept-title-wrap">
                        <div className="leader-dept-title-line">
                          <h3 className="leader-dept-name">{dept.name}</h3>
                          {isSilent ? <span className="badge badge-neutral">未填报</span> : null}
                        </div>
                        <div className="leader-dept-meta">
                          {[dept.leaderLabel, dept.subLabel].filter(Boolean).join(" · ") || "—"}
                        </div>
                      </div>

                      <div className="leader-dept-coverage tabular">
                        <div className="leader-dept-coverage-txt">
                          {Number(dept.membersActive || 0)}/{Number(dept.membersTotal || 0)} 人有更新
                        </div>
                        <div className="leader-mini-bar">
                          <div style={{ width: `${activePct}%` }} />
                        </div>
                      </div>
                    </div>

                    <div className="leader-dept-body">
                      {!highlights.length ? (
                        <div className="leader-dept-empty">
                          {isSilent ? "本周暂未在工作台录入推进事项" : "当前无推进中的重点任务"}
                        </div>
                      ) : (
                        highlights.map((h) => (
                          <div
                            key={`${h.workspaceUserId}:${h.taskId}`}
                            className="leader-highlight-item"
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
                            <div className="leader-highlight-head">
                              <div className="leader-highlight-name-wrap">
                                <span className="leader-dot" />
                                <span className="leader-highlight-name" title={h.name}>{h.name}</span>
                                {h.projectName ? <span className="badge badge-neutral">{h.projectName}</span> : null}
                              </div>
                              <span className="leader-highlight-owner tabular">
                                {h.ownerName}{h.collaboratorCount > 0 ? ` +${h.collaboratorCount}人` : ""}
                                {h.deadlineDate ? ` · 截止 ${fmtShortDay(h.deadlineDate)}` : ""}
                              </span>
                            </div>
                            {h.latestAction ? (
                              <div className="leader-highlight-latest">
                                {h.latestDay ? <span className="leader-highlight-day tabular">{fmtShortDay(h.latestDay)}</span> : null}
                                <span>{h.latestAction}</span>
                              </div>
                            ) : null}
                          </div>
                        ))
                      )}
                    </div>

                    <div className="leader-dept-foot tabular">
                      <div className="leader-dept-counts">
                        <span>在推 <strong>{Number(dept.activeTasks || 0)}</strong></span>
                        <span>本月完结 <strong>{Number(dept.monthCompletedTasks || 0)}</strong></span>
                        <span>下周节点 <strong>{Number(dept.nextWeekCount || 0)}</strong></span>
                      </div>
                      <span className="leader-drill-link">
                        查看本部门人员本周安排 <Icon.ArrowRight size={12} />
                      </span>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* Block 2: Next Week Company Milestones */}
        <section className="card leader-milestones-card">
          <div className="leader-section-head">
            <h2 className="leader-section-title">
              下周全公司关键节点预告（{fmtShortRange(data.nextWeek)}）
            </h2>
            <p className="leader-section-sub">提前掌握下周已排期的对外汇报、节点交付与重点推进事项</p>
          </div>

          {!milestones.length ? (
            <div className="leader-dept-empty" style={{ padding: "12px 0 4px" }}>
              下周暂未录入明确截止日或排期节点
            </div>
          ) : (
            <div className="leader-milestone-grid">
              {milestones.map((m, idx) => (
                <div
                  key={`${m.workspaceUserId}:${m.taskId}:${m.day}:${idx}`}
                  className="leader-milestone-item"
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenCollabTask?.({ workspaceUserId: m.workspaceUserId, taskId: m.taskId, day: m.day })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpenCollabTask?.({ workspaceUserId: m.workspaceUserId, taskId: m.taskId, day: m.day });
                    }
                  }}
                >
                  <div className="leader-milestone-top tabular">
                    <span className="leader-milestone-day">{fmtShortDay(m.day)} {m.weekday}</span>
                    <span className={`badge ${m.kind === "deadline" ? "badge-active" : "badge-neutral"}`}>
                      {m.kind === "deadline" ? "截止" : "排期"}
                    </span>
                  </div>
                  <div className="leader-milestone-title" title={m.title}>{m.title}</div>
                  <div className="leader-milestone-meta">
                    {m.departmentName} · {m.ownerName}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  // ==================== DEPARTMENT LEADER VIEW ====================
  const s = data.summary || {};
  const subTeams = Array.isArray(data.subTeams) ? data.subTeams : [];
  const isThisWeek = weekTab === "thisWeek";
  const activeMemberCount = isThisWeek ? Number(s.thisWeekActiveMembers || 0) : Number(s.nextWeekActiveMembers || 0);
  const totalMemberCount = Number(s.memberCount || 0);
  const blankMemberCount = Math.max(0, totalMemberCount - activeMemberCount);

  return (
    <div className="leader-stack">
      {/* Single Quiet Fact Strip */}
      <div className="card leader-fact-strip tabular">
        <div className="leader-fact-items">
          {data.canGoBackToCompany ? (
            <>
              <button
                type="button"
                className="leader-back-btn"
                onClick={() => onDrillDepartment?.(null)}
              >
                ← 返回全公司
              </button>
              <span className="leader-fact-sep">|</span>
            </>
          ) : null}
          <span className="leader-scope-name">{data.scopeLabel || scopeLabel || "本部门"}</span>
          <span>
            部门成员 <strong>{totalMemberCount}</strong> 人
          </span>
          <span>
            {isThisWeek ? "本周" : "下周"}有安排 <strong>{activeMemberCount}</strong> 人
            {blankMemberCount > 0 ? `（${blankMemberCount} 人空白）` : ""}
          </span>
          <span>
            {isThisWeek
              ? <>本周事项完成 <strong>{Number(s.thisWeekDone || 0)}/{Number(s.thisWeekTotal || 0)}</strong></>
              : <>下周已排事项 <strong>{Number(s.nextWeekTotal || 0)}</strong> 项</>
            }
          </span>
        </div>
      </div>

      {/* Simple Department Toolbar */}
      <div className="leader-dept-toolbar">
        <div className="segmented" role="tablist" aria-label="切换本周或下周">
          <button
            type="button"
            role="tab"
            aria-selected={isThisWeek}
            className={`segmented-item ${isThisWeek ? "active" : ""}`}
            onClick={() => setWeekTab("thisWeek")}
          >
            本周安排（{fmtShortRange(data.thisWeek)}）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!isThisWeek}
            className={`segmented-item ${!isThisWeek ? "active" : ""}`}
            onClick={() => setWeekTab("nextWeek")}
          >
            下周计划（{fmtShortRange(data.nextWeek)}）
          </button>
        </div>

        <div className="leader-dept-toolbar-right">
          {subTeams.length >= 2 ? (
            <CustomSelect
              variant="compact"
              value={subTeamFilter}
              onChange={setSubTeamFilter}
              options={[
                { value: "all", label: "全部成员" },
                ...subTeams.map((st) => ({ value: st, label: st }))
              ]}
              ariaLabel="按子团队筛选"
            />
          ) : null}
          <label className="leader-check-toggle">
            <input
              type="checkbox"
              checked={hideBlankMembers}
              onChange={(e) => setHideBlankMembers(e.target.checked)}
            />
            <span>隐藏空白成员</span>
          </label>
        </div>
      </div>

      {/* Clean Per-Member Weekly Schedule List */}
      {!deptMembersFiltered.length ? (
        <div className="card" style={{ padding: 36, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
          {hideBlankMembers ? "当前筛选下暂无已排期成员，可取消“隐藏空白成员”查看全员" : "当前范围内暂无成员数据"}
        </div>
      ) : (
        <div className="leader-member-list">
          {deptMembersFiltered.map((row) => {
            const u = row.user || {};
            const items = isThisWeek ? (row.thisWeekItems || []) : (row.nextWeekItems || []);
            const ongoing = isThisWeek ? (row.ongoingTasks || []) : [];
            const doneCnt = items.filter((it) => it.done).length;
            const isEmpty = !items.length && !ongoing.length;

            return (
              <div key={u.id} className={`card leader-member-row ${isEmpty ? "is-empty" : ""}`}>
                {/* Left: Member Identity */}
                <div className="leader-member-left">
                  <div className="leader-member-id">
                    <Avatar name={u.displayName || u.username} seed={u.username} size={34} />
                    <div className="leader-member-name-wrap">
                      <div className="leader-member-name">{u.displayName || u.username}</div>
                      <div className="leader-member-title">
                        {[u.jobTitle, subTeams.length >= 2 ? u.departmentName : ""].filter(Boolean).join(" · ") || "成员"}
                      </div>
                    </div>
                  </div>

                  <div className="leader-member-status">
                    {!items.length ? (
                      <span className="badge badge-neutral">
                        {ongoing.length > 0 ? `进行中 ${ongoing.length} 项` : (isThisWeek ? "本周暂无排期" : "下周暂未排期")}
                      </span>
                    ) : isThisWeek ? (
                      <span className={`badge tabular ${doneCnt === items.length ? "badge-done" : "badge-active"}`}>
                        已完成 {doneCnt}/{items.length}
                      </span>
                    ) : (
                      <span className="badge badge-active tabular">
                        已排 {items.length} 项
                      </span>
                    )}
                    {onSelectWorkspace ? (
                      <button
                        type="button"
                        className="leader-ws-link"
                        onClick={() => onSelectWorkspace(u)}
                      >
                        工作台 →
                      </button>
                    ) : null}
                  </div>
                </div>

                {/* Right: Concrete Weekly Items */}
                <div className="leader-member-right">
                  {items.length > 0 ? (
                    <div className="leader-item-list">
                      {items.map((it, idx) => {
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
                            <span className="leader-item-day tabular">{it.weekday || fmtShortDay(it.day)}</span>
                            <span className={`leader-item-task ${it.isInbox ? "inbox" : ""}`}>{it.taskName}</span>
                            {showText ? <span className="leader-item-text">{it.text}</span> : null}
                          </div>
                        );
                      })}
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

                  {isEmpty ? (
                    <div className="leader-member-empty">
                      工作台暂无{isThisWeek ? "本周" : "下周"}安排记录
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
