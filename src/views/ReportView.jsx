import React, { useCallback, useEffect, useMemo, useState } from "react";
import { buildWorkReport, dateKey, getMonday, getMonthBounds, shiftDayKey } from "../data.js";
import { aiPolishReport, getTeamReport, listDingTalkWebhooks, pushReportToDingTalk } from "../sync.js";
import { CustomDatePicker, CustomMonthPicker, CustomSelect, CustomWeekPicker, Switch } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";

export function ReportView({
  data,
  todayKey,
  authorName,
  canAccessTeam,
  isSuperAdmin,
  departments = [],
  projects = [],
  initialScope = "personal", // "personal" | "department" | "project"
  initialDepartmentId = null,
  initialProjectId = null,
  onToast
}) {
  const [scope, setScope] = useState(initialScope);
  const [departmentId, setDepartmentId] = useState(() => (initialDepartmentId ? String(initialDepartmentId) : ""));
  const [projectId, setProjectId] = useState(() => (initialProjectId ? String(initialProjectId) : (projects[0] ? String(projects[0].id) : "")));
  const [groupBy, setGroupBy] = useState("member"); // member | category

  const [mode, setMode] = useState("weekly"); // daily | weekly | monthly
  const [dayKey, setDayKey] = useState(todayKey);
  const [selectedMonday, setSelectedMonday] = useState(() => dateKey(getMonday(new Date(`${todayKey}T00:00:00`))));
  const [monthKey, setMonthKey] = useState(() => todayKey.slice(0, 7));
  const [format, setFormat] = useState("chat"); // chat | markdown | compact
  const [includeUpcoming, setIncludeUpcoming] = useState(true);
  const [includeRisks, setIncludeRisks] = useState(true);
  const [copied, setCopied] = useState(false);

  // Remote team/project report
  const [remoteReport, setRemoteReport] = useState(null);
  const [remoteLoading, setRemoteLoading] = useState(false);

  // AI Polish state
  const [aiStyle, setAiStyle] = useState("executive"); // executive | team | dingtalk
  const [aiBusy, setAiBusy] = useState(false);
  const [aiInsights, setAiInsights] = useState(null);

  // DingTalk Push state
  const [webhooks, setWebhooks] = useState([]);
  const [selectedWebhookId, setSelectedWebhookId] = useState("");
  const [pushBusy, setPushBusy] = useState(false);

  useEffect(() => {
    if (initialScope) setScope(initialScope);
    if (initialDepartmentId !== undefined) setDepartmentId(initialDepartmentId ? String(initialDepartmentId) : "");
    if (initialProjectId) setProjectId(String(initialProjectId));
  }, [initialScope, initialDepartmentId, initialProjectId]);

  useEffect(() => {
    listDingTalkWebhooks()
      .then((res) => {
        const list = (res?.webhooks || []).filter((w) => w.isEnabled);
        setWebhooks(list);
        if (list.length && !selectedWebhookId) setSelectedWebhookId(String(list[0].id));
      })
      .catch(() => {});
  }, [selectedWebhookId]);

  const weekStart = selectedMonday;
  const weekEnd = useMemo(() => shiftDayKey(selectedMonday, 6), [selectedMonday]);
  const monthBounds = useMemo(() => {
    const [yy, mm] = String(monthKey || todayKey.slice(0, 7)).split("-").map(Number);
    return getMonthBounds(yy, mm);
  }, [monthKey, todayKey]);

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

  const effectiveProjectId = projectId || (projects[0] ? String(projects[0].id) : "");

  const loadRemoteReport = useCallback(async () => {
    if (scope === "personal") return;
    if (scope === "project" && !effectiveProjectId) return;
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
        includeRisks
      });
      setRemoteReport(res);
    } catch (err) {
      onToast?.(err?.message || "汇总汇报生成失败", "error");
    } finally {
      setRemoteLoading(false);
    }
  }, [scope, departmentId, effectiveProjectId, mode, dayKey, weekStart, weekEnd, monthBounds.start, monthBounds.end, groupBy, format, includeUpcoming, includeRisks, onToast]);

  useEffect(() => {
    loadRemoteReport();
  }, [loadRemoteReport]);

  const activeGenerated = scope === "personal"
    ? personalGenerated
    : (remoteReport || { text: remoteLoading ? "正在汇总团队进展…" : "", stats: { doneCount: 0, inProgressCount: 0, nextPlanCount: 0, riskCount: 0 } });

  const [draft, setDraft] = useState(activeGenerated.text);
  useEffect(() => {
    setDraft(activeGenerated.text || "");
    setAiInsights(null);
  }, [activeGenerated.text]);

  async function copyReport() {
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
    if (!draft.trim() || aiBusy) return;
    setAiBusy(true);
    try {
      const scopeLabel = scope === "personal" ? "个人" : scope === "project" ? "项目组" : "部门/团队";
      const res = await aiPolishReport({
        rawReport: draft,
        mode,
        style: aiStyle,
        format,
        scopeLabel
      });
      setDraft(res.polishedText);
      setAiInsights({
        model: res.model,
        highlights: res.highlights || [],
        risks: res.risks || [],
        nextSuggestions: res.nextSuggestions || []
      });
      onToast?.("AI 已完成汇报润色与复盘提炼");
    } catch (err) {
      onToast?.(err?.message || "AI 润色失败", "error");
    } finally {
      setAiBusy(false);
    }
  }

  async function handlePushDingTalk() {
    if (!selectedWebhookId || !draft.trim() || pushBusy) return;
    setPushBusy(true);
    try {
      const firstLine = draft.split("\n").find((l) => l.trim()) || "工作汇报";
      const res = await pushReportToDingTalk(Number(selectedWebhookId), {
        title: firstLine.replace(/^#+\s*/, ""),
        text: draft
      });
      onToast?.(`已推送到钉钉群「${res.webhookName}」`);
    } catch (err) {
      onToast?.(err?.message || "钉钉推送失败", "error");
    } finally {
      setPushBusy(false);
    }
  }

  return (
    <div className="stage-scroll">
      <div className="stage-container">
        <div className="report-grid">
          {/* Controls */}
          <div className="card">
            <div className="card-header">
              <div className="card-title">
                <Icon.Sliders size={15} />
                <span>汇报配置</span>
              </div>
            </div>
            <div className="card-body">
              {/* Scope Switcher */}
              {(canAccessTeam || projects.length > 0) ? (
                <div className="field">
                  <span className="field-label">汇总范围</span>
                  <div className="segmented full">
                    <button type="button" className={`segmented-item ${scope === "personal" ? "active" : ""}`} onClick={() => setScope("personal")}>
                      个人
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

              {scope === "department" && isSuperAdmin && departments.length > 0 ? (
                <div className="field">
                  <label className="field-label" htmlFor="report-dept">选择部门</label>
                  <CustomSelect
                    id="report-dept"
                    value={departmentId}
                    onChange={setDepartmentId}
                    options={[
                      { value: "", label: "全公司汇总" },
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
                  <label className="field-label" htmlFor="report-week">统计周次（{selectedMonday.slice(0, 4)}年 · 点击任选整周）</label>
                  <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      style={{ width: 32, height: 36, flexShrink: 0 }}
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
                      style={{ width: 32, height: 36, flexShrink: 0 }}
                      aria-label="下一周"
                      onClick={() => setSelectedMonday((m) => shiftDayKey(m, 7))}
                    >
                      <Icon.ChevronRight size={15} />
                    </button>
                  </div>
                </div>
              ) : (
                <div className="field">
                  <label className="field-label" htmlFor="report-month">统计月份（点击可任选年月）</label>
                  <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      style={{ width: 32, height: 36, flexShrink: 0 }}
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
                      style={{ width: 32, height: 36, flexShrink: 0 }}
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

              <div className="toggle-row" onClick={() => setIncludeUpcoming((v) => !v)}>
                <span>包含{mode === "monthly" ? "下月计划" : mode === "weekly" ? "下周计划" : "明日计划"}</span>
                <Switch checked={includeUpcoming} onChange={setIncludeUpcoming} ariaLabel="包含下阶段计划" />
              </div>
              <div className="toggle-row" onClick={() => setIncludeRisks((v) => !v)}>
                <span>包含阻塞与临期预警</span>
                <Switch checked={includeRisks} onChange={setIncludeRisks} ariaLabel="包含阻塞与临期预警" />
              </div>

              <div style={{ marginTop: 14, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <div className="stat-pill">
                  <span className="stat-pill-val tabular success">{activeGenerated.stats.doneCount}</span>
                  <span className="stat-pill-label">已完成项</span>
                </div>
                <div className="stat-pill">
                  <span className="stat-pill-val tabular accent">{activeGenerated.stats.inProgressCount}</span>
                  <span className="stat-pill-label">推进中项</span>
                </div>
                <div className="stat-pill">
                  <span className="stat-pill-val tabular">{activeGenerated.stats.nextPlanCount}</span>
                  <span className="stat-pill-label">下阶段计划</span>
                </div>
                <div className="stat-pill">
                  <span className={`stat-pill-val tabular ${activeGenerated.stats.riskCount ? "danger" : ""}`}>{activeGenerated.stats.riskCount}</span>
                  <span className="stat-pill-label">风险 / 阻塞</span>
                </div>
              </div>

              {/* AI Polish Control */}
              <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--border)" }}>
                <span className="field-label">AI 智能润色风格（滴答清单同款复盘）</span>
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

          {/* Live Editable Preview + DingTalk Push */}
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div className="card">
              <div className="card-header" style={{ flexWrap: "wrap" }}>
                <div className="card-title">
                  <Icon.FileText size={15} />
                  <span>汇报预览（支持微调、AI 润色、一键发钉钉）</span>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  {draft !== activeGenerated.text ? (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setDraft(activeGenerated.text || ""); setAiInsights(null); }}>
                      <Icon.RotateCcw size={13} /> 还原原文
                    </button>
                  ) : null}
                  {webhooks.length > 0 ? (
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <CustomSelect
                        variant="compact"
                        style={{ maxWidth: 188 }}
                        value={selectedWebhookId}
                        onChange={setSelectedWebhookId}
                        options={webhooks.map((w) => ({ value: String(w.id), label: w.name }))}
                        ariaLabel="选择钉钉群机器人"
                      />
                      <button type="button" className="btn btn-secondary btn-sm" disabled={pushBusy || !draft.trim()} onClick={handlePushDingTalk}>
                        <Icon.Send size={13} /> {pushBusy ? "推送中…" : "推钉钉群"}
                      </button>
                    </div>
                  ) : null}
                  <button type="button" className="btn btn-primary" onClick={copyReport}>
                    {copied ? <Icon.Check size={15} /> : <Icon.Copy size={15} />}
                    {copied ? "已复制" : "一键复制"}
                  </button>
                </div>
              </div>
              <textarea
                className="report-textarea"
                aria-label="汇报内容"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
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
