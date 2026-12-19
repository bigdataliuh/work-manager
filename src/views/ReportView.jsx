import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildWorkReport, dateKey, getIsoWeekInfo, getMonday, getMonthBounds, shiftDayKey } from "../data.js";
import { aiPolishReport, getTeamReport, listDingTalkWebhooks, pushReportToDingTalk } from "../sync.js";
import { CustomDatePicker, CustomMonthPicker, CustomSelect, CustomWeekPicker, Switch } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";

const WEBHOOK_SCOPE_LABEL = {
  personal: "个人专属群",
  project: "项目协作群",
  department: "部门群",
  company: "全公司大群"
};

function pickSmartWebhookId(list, { scope, departmentId, projectId }) {
  if (!Array.isArray(list) || !list.length) return "";
  if (scope === "project" && projectId) {
    const exact = list.find((w) => w.scopeType === "project" && Number(w.scopeId) === Number(projectId));
    if (exact) return String(exact.id);
    return "";
  }
  if (scope === "department") {
    if (departmentId) {
      const exact = list.find((w) => w.scopeType === "department" && Number(w.scopeId) === Number(departmentId));
      if (exact) return String(exact.id);
    }
    const anyDept = list.find((w) => w.scopeType === "department");
    if (anyDept) return String(anyDept.id);
    // Do not auto-select company webhook blindly unless no dept/personal match and scope is whole-company
    if (!departmentId) {
      const comp = list.find((w) => w.scopeType === "company");
      if (comp) return String(comp.id);
    }
    return "";
  }
  // Personal report: ONLY auto-select a personal webhook — never default to a company/department group!
  const personal = list.find((w) => w.scopeType === "personal");
  return personal ? String(personal.id) : "";
}

export function ReportView({
  data,
  todayKey,
  authorName,
  isImpersonating = false,
  canAccessTeam,
  isSuperAdmin,
  departments = [],
  projects = [],
  initialScope = "personal", // "personal" | "department" | "project"
  initialMode = "weekly", // "daily" | "weekly" | "monthly"
  initialDepartmentId = null,
  initialProjectId = null,
  onAskConfirm,
  onRefreshAiStatus,
  onToast
}) {
  const [scope, setScope] = useState(initialScope);
  const [departmentId, setDepartmentId] = useState(() => (initialDepartmentId ? String(initialDepartmentId) : ""));
  const [projectId, setProjectId] = useState(() => (initialProjectId ? String(initialProjectId) : (projects[0] ? String(projects[0].id) : "")));
  const [groupBy, setGroupBy] = useState("member"); // member | category

  const [mode, setMode] = useState(initialMode || "weekly"); // daily | weekly | monthly
  const [dayKey, setDayKey] = useState(todayKey);
  const [selectedMonday, setSelectedMonday] = useState(() => dateKey(getMonday(new Date(`${todayKey}T00:00:00`))));
  const [monthKey, setMonthKey] = useState(() => todayKey.slice(0, 7));
  const [format, setFormat] = useState("chat"); // chat | formal | compact
  const [includeUpcoming, setIncludeUpcoming] = useState(true);
  const [includeRisks, setIncludeRisks] = useState(true);
  const [copied, setCopied] = useState(false);

  // Remote team/project report
  const [remoteReport, setRemoteReport] = useState(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const reportSeqRef = useRef(0);
  const reportAbortRef = useRef(null);

  // AI Polish state
  const [aiStyle, setAiStyle] = useState("executive"); // executive | team | dingtalk
  const [aiBusy, setAiBusy] = useState(false);
  const [aiInsights, setAiInsights] = useState(null);
  const aiSeqRef = useRef(0);
  const aiAbortRef = useRef(null);

  // DingTalk Push state
  const [webhooks, setWebhooks] = useState([]);
  const [selectedWebhookId, setSelectedWebhookId] = useState("");
  const [webhookManualPicked, setWebhookManualPicked] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [lastPushInfo, setLastPushInfo] = useState(null);

  // User-edit dirty tracking (never silently overwrite manual edits!)
  const [isUserEdited, setIsUserEdited] = useState(false);

  useEffect(() => {
    if (initialScope) setScope(initialScope);
    if (initialMode) setMode(initialMode);
    if (initialDepartmentId !== undefined) setDepartmentId(initialDepartmentId ? String(initialDepartmentId) : "");
    if (initialProjectId) setProjectId(String(initialProjectId));
  }, [initialScope, initialMode, initialDepartmentId, initialProjectId]);

  useEffect(() => {
    let active = true;
    listDingTalkWebhooks()
      .then((res) => {
        if (!active) return;
        const list = (res?.webhooks || []).filter((w) => w.isEnabled);
        setWebhooks(list);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const weekStart = selectedMonday;
  const weekEnd = useMemo(() => shiftDayKey(selectedMonday, 6), [selectedMonday]);
  const isoWeekInfo = useMemo(() => getIsoWeekInfo(selectedMonday), [selectedMonday]);
  const monthBounds = useMemo(() => {
    const [yy, mm] = String(monthKey || todayKey.slice(0, 7)).split("-").map(Number);
    return getMonthBounds(yy, mm);
  }, [monthKey, todayKey]);

  const effectiveProjectId = projectId || (projects[0] ? String(projects[0].id) : "");

  // Update smart default webhook when scope/target changes (unless user explicitly picked one)
  useEffect(() => {
    setWebhookManualPicked(false);
  }, [scope, departmentId, effectiveProjectId]);

  useEffect(() => {
    if (webhookManualPicked && webhooks.some((w) => String(w.id) === selectedWebhookId)) return;
    setSelectedWebhookId(pickSmartWebhookId(webhooks, { scope, departmentId, projectId: effectiveProjectId }));
  }, [webhooks, scope, departmentId, effectiveProjectId, webhookManualPicked, selectedWebhookId]);

  const personalGenerated = useMemo(() => buildWorkReport(data, {
    mode,
    dayKey,
    weekStart,
    weekEnd,
    monthStart: monthBounds.start,
    monthEnd: monthBounds.end,
    format,
    includeUpcoming,
    includeRisks,
    authorName
  }), [data, mode, dayKey, weekStart, weekEnd, monthBounds.start, monthBounds.end, format, includeUpcoming, includeRisks, authorName]);

  const loadRemoteReport = useCallback(async () => {
    if (reportAbortRef.current) {
      reportAbortRef.current.abort();
      reportAbortRef.current = null;
    }
    const seq = ++reportSeqRef.current;
    if (scope === "personal") {
      setRemoteReport(null);
      setRemoteLoading(false);
      return;
    }
    if (scope === "project" && !effectiveProjectId) {
      setRemoteReport(null);
      setRemoteLoading(false);
      return;
    }
    const controller = new AbortController();
    reportAbortRef.current = controller;
    setRemoteReport(null);
    setRemoteLoading(true);
    try {
      const res = await getTeamReport({
        scope,
        departmentId: scope === "department" && departmentId ? Number(departmentId) : undefined,
        projectId: scope === "project" ? Number(effectiveProjectId) : undefined,
        mode,
        dayKey,
        weekStart,
        weekEnd,
        monthStart: monthBounds.start,
        monthEnd: monthBounds.end,
        groupBy,
        format,
        includeUpcoming,
        includeRisks,
        signal: controller.signal
      });
      if (seq !== reportSeqRef.current) return;
      setRemoteReport(res);
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || seq !== reportSeqRef.current) return;
      setRemoteReport(null);
      onToast?.(err?.message || "汇总汇报生成失败", "error");
    } finally {
      if (reportAbortRef.current === controller) reportAbortRef.current = null;
      if (seq === reportSeqRef.current) setRemoteLoading(false);
    }
  }, [scope, departmentId, effectiveProjectId, mode, dayKey, weekStart, weekEnd, monthBounds.start, monthBounds.end, groupBy, format, includeUpcoming, includeRisks, onToast]);

  useEffect(() => {
    loadRemoteReport();
    return () => {
      reportSeqRef.current += 1;
      aiSeqRef.current += 1;
      if (reportAbortRef.current) {
        reportAbortRef.current.abort();
        reportAbortRef.current = null;
      }
      if (aiAbortRef.current) {
        aiAbortRef.current.abort();
        aiAbortRef.current = null;
      }
    };
  }, [loadRemoteReport]);

  const activeGenerated = scope === "personal"
    ? personalGenerated
    : (remoteReport || { text: "", stats: { doneCount: 0, inProgressCount: 0, nextPlanCount: 0, riskCount: 0 } });
  const activeStats = {
    doneCount: Number(activeGenerated?.stats?.doneCount || 0),
    inProgressCount: Number(activeGenerated?.stats?.inProgressCount || 0),
    nextPlanCount: Number(activeGenerated?.stats?.nextPlanCount || 0),
    riskCount: Number(activeGenerated?.stats?.riskCount || 0)
  };

  const [draft, setDraft] = useState(() => activeGenerated.text || "");
  const [hasNewerGenerated, setHasNewerGenerated] = useState(false);

  useEffect(() => {
    // Cancel in-flight AI polish when scope/range/mode changes
    if (aiAbortRef.current) {
      aiSeqRef.current += 1;
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
      setAiBusy(false);
    }
    if (!isUserEdited) {
      setDraft(activeGenerated.text || "");
      setAiInsights(null);
      setHasNewerGenerated(false);
    } else if ((activeGenerated.text || "") !== draft) {
      setHasNewerGenerated(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGenerated.text]);

  function applyLatestGenerated() {
    setDraft(activeGenerated.text || "");
    setAiInsights(null);
    setIsUserEdited(false);
    setHasNewerGenerated(false);
  }

  async function copyReport() {
    if (remoteLoading || aiBusy || !draft.trim()) return;
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      onToast?.("汇报内容已复制到剪贴板");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      onToast?.("复制失败，请手动全选复制", "warning");
    }
  }

  async function handleAiPolish() {
    if (!draft.trim() || aiBusy || remoteLoading) return;
    if (aiAbortRef.current) aiAbortRef.current.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    const seq = ++aiSeqRef.current;
    setAiBusy(true);
    try {
      const scopeLabel = scope === "personal" ? "个人" : scope === "project" ? "项目组" : "部门/团队";
      const res = await aiPolishReport({
        rawReport: draft,
        mode,
        style: aiStyle,
        format,
        scope,
        scopeLabel
      }, { signal: controller.signal });
      if (seq !== aiSeqRef.current) return;
      setDraft(res.polishedText);
      setIsUserEdited(true);
      setHasNewerGenerated(false);
      setAiInsights({
        model: res.model,
        highlights: res.highlights || [],
        risks: res.risks || [],
        nextSuggestions: res.nextSuggestions || []
      });
      onToast?.("AI 已完成汇报润色与复盘提炼");
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || seq !== aiSeqRef.current) return;
      onToast?.(err?.message || "AI 润色失败", "error");
    } finally {
      if (aiAbortRef.current === controller) aiAbortRef.current = null;
      if (seq === aiSeqRef.current) setAiBusy(false);
      onRefreshAiStatus?.();
    }
  }

  const selectedWebhook = webhooks.find((w) => String(w.id) === selectedWebhookId) || null;

  async function executePushDingTalk() {
    if (!selectedWebhookId || !draft.trim() || pushBusy || remoteLoading || aiBusy) return;
    setPushBusy(true);
    try {
      const firstLine = draft.split("\n").find((l) => l.trim()) || "工作汇报";
      const res = await pushReportToDingTalk(Number(selectedWebhookId), {
        title: firstLine.replace(/^#+\s*/, ""),
        text: draft
      });
      const timeStr = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
      setLastPushInfo({ name: res.webhookName || selectedWebhook?.name || "钉钉群", time: timeStr });
      onToast?.(`已推送到钉钉群「${res.webhookName}」`);
    } catch (err) {
      onToast?.(err?.message || "钉钉推送失败", "error");
    } finally {
      setPushBusy(false);
    }
  }

  function handlePushDingTalk() {
    if (!selectedWebhookId || !draft.trim() || pushBusy || remoteLoading || aiBusy) return;
    const scopeText = WEBHOOK_SCOPE_LABEL[selectedWebhook?.scopeType] || "钉钉群";
    const firstLine = (draft.split("\n").find((l) => l.trim()) || "工作汇报").slice(0, 60);
    const isBroadScope = selectedWebhook?.scopeType === "company" || selectedWebhook?.scopeType === "department";
    if (onAskConfirm) {
      onAskConfirm({
        title: `确认推送到「${selectedWebhook?.name || "所选钉钉群"}」？`,
        message: `目标群类型：${scopeText}。即将发送标题为「${firstLine}」的汇报内容（共 ${draft.length} 字），发送后不可撤回。`,
        confirmLabel: "确认发送",
        confirmTone: isBroadScope ? "danger" : "primary",
        onConfirm: executePushDingTalk
      });
    } else {
      executePushDingTalk();
    }
  }

  return (
    <div className="stage-scroll">
      <div className="stage-container">
        <div className="report-grid">
          {/* Controls (Compact, single-screen sidebar) */}
          <div className="card report-config-card">
            <div className="card-header">
              <div className="card-title">
                <Icon.Sliders size={15} />
                <span>汇报配置</span>
              </div>
            </div>
            <div className="card-body report-config-body">
              {/* Scope Switcher */}
              {(canAccessTeam || projects.length > 0) ? (
                <div className="field">
                  <span className="field-label">汇总范围</span>
                  <div className="segmented full">
                    <button type="button" className={`segmented-item ${scope === "personal" ? "active" : ""}`} onClick={() => setScope("personal")}>
                      {isImpersonating && authorName ? authorName : "个人"}
                    </button>
                    {canAccessTeam ? (
                      <button type="button" className={`segmented-item ${scope === "department" ? "active" : ""}`} onClick={() => setScope("department")}>
                        部门汇总
                      </button>
                    ) : null}
                    {projects.length > 0 ? (
                      <button type="button" className={`segmented-item ${scope === "project" ? "active" : ""}`} onClick={() => setScope("project")}>
                        项目汇总
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {scope === "department" && canAccessTeam && departments.length > 0 ? (
                <div className="field">
                  <label className="field-label" htmlFor="report-dept">选择部门</label>
                  <CustomSelect
                    id="report-dept"
                    value={departmentId}
                    onChange={setDepartmentId}
                    options={[
                      { value: "", label: isSuperAdmin ? "全公司汇总" : "全部管辖部门汇总" },
                      ...departments.map((d) => ({ value: String(d.id), label: d.name }))
                    ]}
                    ariaLabel="选择部门"
                  />
                </div>
              ) : null}

              {scope === "project" ? (
                <div className="field">
                  <label className="field-label" htmlFor="report-proj">选择项目组</label>
                  <CustomSelect
                    id="report-proj"
                    value={effectiveProjectId}
                    onChange={setProjectId}
                    options={projects.map((p) => ({ value: String(p.id), label: p.name, color: p.color }))}
                    ariaLabel="选择项目组"
                  />
                </div>
              ) : null}

              {scope !== "personal" ? (
                <div className="field">
                  <span className="field-label">聚合维度</span>
                  <div className="segmented full">
                    <button type="button" className={`segmented-item ${groupBy === "member" ? "active" : ""}`} onClick={() => setGroupBy("member")}>按成员</button>
                    <button type="button" className={`segmented-item ${groupBy === "category" ? "active" : ""}`} onClick={() => setGroupBy("category")}>按分类</button>
                  </div>
                </div>
              ) : null}

              <div className="field">
                <span className="field-label">汇报周期</span>
                <div className="segmented full">
                  <button type="button" className={`segmented-item ${mode === "daily" ? "active" : ""}`} onClick={() => setMode("daily")}>
                    日报
                  </button>
                  <button type="button" className={`segmented-item ${mode === "weekly" ? "active" : ""}`} onClick={() => setMode("weekly")}>
                    周报
                  </button>
                  <button type="button" className={`segmented-item ${mode === "monthly" ? "active" : ""}`} onClick={() => setMode("monthly")}>
                    月报
                  </button>
                </div>
              </div>

              {mode === "daily" ? (
                <div className="field">
                  <label className="field-label" htmlFor="report-date">统计日期</label>
                  <div style={{ display: "flex", gap: 6 }}>
                    <CustomDatePicker
                      id="report-date"
                      style={{ flex: 1 }}
                      value={dayKey}
                      onChange={setDayKey}
                      ariaLabel="统计日期"
                    />
                    <button type="button" className="btn btn-secondary" onClick={() => setDayKey(todayKey)}>今日</button>
                  </div>
                </div>
              ) : mode === "weekly" ? (
                <div className="field">
                  <label className="field-label" htmlFor="report-week">
                    统计周次（{isoWeekInfo.year}年第{isoWeekInfo.week}周）
                  </label>
                  <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      style={{ width: 30, height: 36, flexShrink: 0 }}
                      aria-label="上一周"
                      onClick={() => setSelectedMonday((m) => shiftDayKey(m, -7))}
                    >
                      <Icon.ChevronLeft size={15} />
                    </button>
                    <CustomWeekPicker
                      id="report-week"
                      style={{ flex: 1 }}
                      value={selectedMonday}
                      onChange={setSelectedMonday}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      style={{ width: 30, height: 36, flexShrink: 0 }}
                      aria-label="下一周"
                      onClick={() => setSelectedMonday((m) => shiftDayKey(m, 7))}
                    >
                      <Icon.ChevronRight size={15} />
                    </button>
                  </div>
                </div>
              ) : (
                <div className="field">
                  <label className="field-label" htmlFor="report-month">统计月份</label>
                  <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      style={{ width: 30, height: 36, flexShrink: 0 }}
                      aria-label="上个月"
                      onClick={() => {
                        const prev = getMonthBounds(monthBounds.year, monthBounds.month - 1);
                        setMonthKey(prev.monthKey);
                      }}
                    >
                      <Icon.ChevronLeft size={15} />
                    </button>
                    <CustomMonthPicker
                      id="report-month"
                      style={{ flex: 1 }}
                      value={monthKey}
                      onChange={setMonthKey}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      style={{ width: 30, height: 36, flexShrink: 0 }}
                      aria-label="下个月"
                      onClick={() => {
                        const next = getMonthBounds(monthBounds.year, monthBounds.month + 1);
                        setMonthKey(next.monthKey);
                      }}
                    >
                      <Icon.ChevronRight size={15} />
                    </button>
                  </div>
                </div>
              )}

              <div className="field">
                <span className="field-label">输出风格</span>
                <div className="segmented full">
                  {[
                    { key: "chat", label: "标准版" },
                    { key: "formal", label: "正式汇报" },
                    { key: "compact", label: "精简版" }
                  ].map((item) => (
                    <button key={item.key} type="button" className={`segmented-item ${format === item.key ? "active" : ""}`} onClick={() => setFormat(item.key)}>
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="toggle-row compact" onClick={() => setIncludeUpcoming((v) => !v)}>
                <span>包含{mode === "monthly" ? "下月计划" : mode === "weekly" ? "下周计划" : "明日计划"}</span>
                <Switch checked={includeUpcoming} onChange={setIncludeUpcoming} ariaLabel="包含下阶段计划" />
              </div>
              <div className="toggle-row compact" style={{ borderBottom: "none" }} onClick={() => setIncludeRisks((v) => !v)}>
                <span>包含阻塞与临期预警</span>
                <Switch checked={includeRisks} onChange={setIncludeRisks} ariaLabel="包含阻塞与临期预警" />
              </div>

              {/* AI Polish Control */}
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
                <span className="field-label">AI 智能润色与复盘</span>
                <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginBottom: 8, lineHeight: 1.45 }}>
                  {scope === "personal"
                    ? "将零散待办与推进记录归类提炼为可直接汇报的成果表达"
                    : "自动合并多人重复事项、提炼核心交付，并将阻塞与逾期卡点置顶"}
                </div>
                <div className="segmented full" style={{ marginBottom: 8 }}>
                  {[
                    { key: "executive", label: "管理层版" },
                    { key: "team", label: "团队同步" },
                    { key: "dingtalk", label: "钉钉简版" }
                  ].map((s) => (
                    <button key={s.key} type="button" className={`segmented-item ${aiStyle === s.key ? "active" : ""}`} onClick={() => setAiStyle(s.key)}>
                      {s.label}
                    </button>
                  ))}
                </div>
                <button type="button" className="btn btn-ai btn-block" disabled={aiBusy || remoteLoading || !draft.trim()} onClick={handleAiPolish}>
                  <Icon.Sparkles size={14} /> {aiBusy ? "AI 正在提炼与润色…" : "AI 一键润色与复盘"}
                </button>
              </div>
            </div>
          </div>

          {/* Live Editable Preview + Stats Bar + DingTalk Push */}
          <div className="report-preview-col">
            <div className="card report-preview-card">
              <div className="card-header" style={{ flexWrap: "wrap", gap: 8 }}>
                <div className="card-title">
                  <Icon.FileText size={15} />
                  <span>汇报预览</span>
                  {remoteLoading ? <span className="badge badge-active" style={{ marginLeft: 4 }}>汇总加载中…</span> : null}
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  {(draft !== (activeGenerated.text || "") || isUserEdited) ? (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={applyLatestGenerated}>
                      <Icon.RotateCcw size={13} /> 还原原文
                    </button>
                  ) : null}
                  {webhooks.length > 0 ? (
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <CustomSelect
                        variant="compact"
                        style={{ maxWidth: 210 }}
                        value={selectedWebhookId}
                        onChange={(val) => {
                          setSelectedWebhookId(val);
                          setWebhookManualPicked(true);
                        }}
                        placeholder="选择目标钉钉群…"
                        options={webhooks.map((w) => ({
                          value: String(w.id),
                          label: w.name,
                          sub: WEBHOOK_SCOPE_LABEL[w.scopeType] || w.scopeType
                        }))}
                        ariaLabel="选择钉钉群机器人"
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={pushBusy || remoteLoading || aiBusy || !selectedWebhookId || !draft.trim()}
                        onClick={handlePushDingTalk}
                      >
                        <Icon.Send size={13} /> {pushBusy ? "推送中…" : "推钉钉群"}
                      </button>
                    </div>
                  ) : null}
                  <button type="button" className="btn btn-primary" disabled={remoteLoading || aiBusy || !draft.trim()} onClick={copyReport}>
                    {copied ? <Icon.Check size={15} /> : <Icon.Copy size={15} />}
                    {copied ? "已复制" : "一键复制"}
                  </button>
                </div>
              </div>

              {/* Compact inline stats strip above the preview editor */}
              <div className="report-stats-strip tabular">
                <span className="report-stat-chip">
                  已完成 <strong style={{ color: "var(--success-text)" }}>{activeStats.doneCount}</strong>
                </span>
                <span className="report-stat-chip">
                  推进中 <strong style={{ color: "var(--accent)" }}>{activeStats.inProgressCount}</strong>
                </span>
                <span className="report-stat-chip">
                  下阶段计划 <strong>{activeStats.nextPlanCount}</strong>
                </span>
                <span className="report-stat-chip">
                  风险 / 阻塞 <strong style={{ color: activeStats.riskCount ? "var(--danger-text)" : "var(--ink-primary)" }}>{activeStats.riskCount}</strong>
                </span>
                <span className="report-stat-meta">
                  共 {draft.length} 字 · 可直接编辑微调
                </span>
              </div>

              {hasNewerGenerated ? (
                <div style={{ padding: "8px 16px", background: "var(--warn-soft)", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, fontSize: 12.5, color: "var(--warn-text)" }}>
                  <span>汇报配置或任务数据已更新，当前保留了你的手动编辑内容。</span>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={applyLatestGenerated}>
                    采用最新汇总
                  </button>
                </div>
              ) : null}

              {lastPushInfo ? (
                <div style={{ padding: "6px 16px", background: "var(--success-soft)", borderBottom: "1px solid var(--border)", fontSize: 12, color: "var(--success-text)", display: "flex", alignItems: "center", gap: 6 }}>
                  <Icon.CheckCircle size={13} />
                  <span>最近推送：{lastPushInfo.name}（{lastPushInfo.time}）</span>
                </div>
              ) : null}

              <textarea
                className="report-textarea"
                aria-label="汇报内容"
                placeholder={remoteLoading ? "正在汇总团队进展，请稍候…" : "当前时间范围内暂无任务记录，可直接输入或切换统计范围…"}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setIsUserEdited(true);
                }}
              />
            </div>

            {aiInsights ? (
              <div className="card" style={{ padding: "14px 18px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                  <span className="ai-badge"><Icon.Sparkles size={12} /> AI 复盘洞察（{aiInsights.model}）</span>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 12, fontSize: 12.5 }}>
                  {aiInsights.highlights?.length ? (
                    <div>
                      <div style={{ fontWeight: 700, color: "var(--success-text)", marginBottom: 4 }}>✨ 核心亮点</div>
                      {aiInsights.highlights.map((h, i) => <div key={i} style={{ color: "var(--ink-secondary)", lineHeight: 1.55 }}>· {h}</div>)}
                    </div>
                  ) : null}
                  {aiInsights.risks?.length ? (
                    <div>
                      <div style={{ fontWeight: 700, color: "var(--danger-text)", marginBottom: 4 }}>⚠️ 需关注风险</div>
                      {aiInsights.risks.map((r, i) => <div key={i} style={{ color: "var(--ink-secondary)", lineHeight: 1.55 }}>· {r}</div>)}
                    </div>
                  ) : null}
                  {aiInsights.nextSuggestions?.length ? (
                    <div>
                      <div style={{ fontWeight: 700, color: "var(--accent)", marginBottom: 4 }}>🎯 下阶段建议</div>
                      {aiInsights.nextSuggestions.map((s, i) => <div key={i} style={{ color: "var(--ink-secondary)", lineHeight: 1.55 }}>· {s}</div>)}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
