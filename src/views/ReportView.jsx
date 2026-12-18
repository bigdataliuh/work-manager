import React, { useEffect, useMemo, useState } from "react";
import { buildWorkReport, dateKey, getMonday, shiftDayKey } from "../data.js";
import { Icon } from "../components/Icons.jsx";

export function ReportView({ data, todayKey, authorName, onToast }) {
  const [mode, setMode] = useState("daily"); // daily | weekly
  const [dayKey, setDayKey] = useState(todayKey);
  const [weekOffset, setWeekOffset] = useState(0);
  const [format, setFormat] = useState("chat"); // chat | markdown | compact
  const [includeUpcoming, setIncludeUpcoming] = useState(true);
  const [includeRisks, setIncludeRisks] = useState(true);
  const [copied, setCopied] = useState(false);

  const { weekStart, weekEnd } = useMemo(() => {
    const mon = getMonday(new Date(`${todayKey}T00:00:00`));
    mon.setDate(mon.getDate() + weekOffset * 7);
    const start = dateKey(mon);
    return { weekStart: start, weekEnd: shiftDayKey(start, 6) };
  }, [todayKey, weekOffset]);

  const generated = useMemo(() => buildWorkReport(data, {
    mode,
    dayKey,
    weekStart,
    weekEnd,
    format,
    includeUpcoming,
    includeRisks,
    authorName
  }), [data, mode, dayKey, weekStart, weekEnd, format, includeUpcoming, includeRisks, authorName]);

  const [draft, setDraft] = useState(generated.text);
  useEffect(() => {
    setDraft(generated.text);
  }, [generated.text]);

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
              <div className="field">
                <span className="field-label">汇报周期</span>
                <div className="segmented full">
                  <button
                    type="button"
                    className={`segmented-item ${mode === "daily" ? "active" : ""}`}
                    onClick={() => setMode("daily")}
                  >
                    工作日报
                  </button>
                  <button
                    type="button"
                    className={`segmented-item ${mode === "weekly" ? "active" : ""}`}
                    onClick={() => setMode("weekly")}
                  >
                    工作周报
                  </button>
                </div>
              </div>

              {mode === "daily" ? (
                <div className="field">
                  <label className="field-label" htmlFor="report-date">统计日期</label>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      id="report-date"
                      type="date"
                      className="field-input"
                      value={dayKey}
                      onChange={(event) => setDayKey(event.target.value)}
                    />
                    <button type="button" className="btn btn-secondary" onClick={() => setDayKey(todayKey)}>今日</button>
                  </div>
                </div>
              ) : (
                <div className="field">
                  <span className="field-label">统计周次</span>
                  <div className="week-stepper" style={{ width: "100%", justifyContent: "space-between" }}>
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="上一周" onClick={() => setWeekOffset((v) => v - 1)}>
                      <Icon.ChevronLeft size={15} />
                    </button>
                    <span className="tabular" style={{ fontSize: 12.5, fontWeight: 600 }}>
                      {weekStart.slice(5)} ~ {weekEnd.slice(5)}
                    </span>
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="下一周" onClick={() => setWeekOffset((v) => v + 1)}>
                      <Icon.ChevronRight size={15} />
                    </button>
                  </div>
                </div>
              )}

              <div className="field">
                <span className="field-label">输出风格</span>
                <div className="segmented full">
                  {[
                    { key: "chat", label: "群聊版" },
                    { key: "markdown", label: "Markdown" },
                    { key: "compact", label: "精简版" }
                  ].map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className={`segmented-item ${format === item.key ? "active" : ""}`}
                      onClick={() => setFormat(item.key)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="toggle-row">
                <span>包含{mode === "weekly" ? "下周计划" : "明日计划"}</span>
                <input type="checkbox" checked={includeUpcoming} onChange={(e) => setIncludeUpcoming(e.target.checked)} />
              </label>
              <label className="toggle-row">
                <span>包含风险与临期提醒</span>
                <input type="checkbox" checked={includeRisks} onChange={(e) => setIncludeRisks(e.target.checked)} />
              </label>

              <div style={{ marginTop: 14, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <div className="stat-pill">
                  <span className="stat-pill-val tabular success">{generated.stats.doneCount}</span>
                  <span className="stat-pill-label">已完成项</span>
                </div>
                <div className="stat-pill">
                  <span className="stat-pill-val tabular accent">{generated.stats.inProgressCount}</span>
                  <span className="stat-pill-label">推进中项</span>
                </div>
                <div className="stat-pill">
                  <span className="stat-pill-val tabular">{generated.stats.nextPlanCount}</span>
                  <span className="stat-pill-label">下阶段计划</span>
                </div>
                <div className="stat-pill">
                  <span className={`stat-pill-val tabular ${generated.stats.riskCount ? "danger" : ""}`}>{generated.stats.riskCount}</span>
                  <span className="stat-pill-label">临期预警</span>
                </div>
              </div>
            </div>
          </div>

          {/* Live Editable Preview */}
          <div className="card">
            <div className="card-header">
              <div className="card-title">
                <Icon.FileText size={15} />
                <span>汇报预览（可直接微调后复制）</span>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {draft !== generated.text ? (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDraft(generated.text)}>
                    <Icon.RotateCcw size={13} /> 重置生成内容
                  </button>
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
        </div>
      </div>
    </div>
  );
}
