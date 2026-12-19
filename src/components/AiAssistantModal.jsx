import React, { useEffect, useRef, useState } from "react";
import { collectUnfinishedPastPlans } from "../data.js";
import { aiExtractMeeting, aiParseInput, aiPlanToday } from "../sync.js";
import { Checkbox, CustomDatePicker } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { MentionInput } from "./MentionInput.jsx";
import { Modal, PriorityBadge } from "./UI.jsx";

const SAMPLE_PROMPTS = [
  {
    label: "项目方案评审",
    text: "下周三前完成大报恩寺项目方案终稿，高优先级，明天先核对预算表，周五找领导评审"
  },
  {
    label: "商务报销审批",
    text: "明天上午整理行政报销单找财务盖章，后天下午提交季度盘点表"
  },
  {
    label: "跨部门合同协同",
    text: "本周五前完成客户合同审核，紧急，@张三 一起确认条款"
  }
];

export function AiAssistantModal({
  open,
  initialTab = "capture", // "capture" | "meeting" | "today"
  workspaceUserId,
  aiStatus,
  todayKey,
  categories = [],
  projects = [],
  tasks = [],
  mentionUsers = [],
  currentUser = null,
  onClose,
  onImportTasks,
  onApplyTodayPlans,
  onRefreshAiStatus,
  onToast
}) {
  const [tab, setTab] = useState(initialTab);
  const [busy, setBusy] = useState(false);

  // Capture tab
  const [captureText, setCaptureText] = useState("");
  const [captureResult, setCaptureResult] = useState(null);
  const [selectedCaptureIdx, setSelectedCaptureIdx] = useState(new Set());
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef(null);
  const intentionalStopRef = useRef(false);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const abortRef = useRef(null);
  const confirmingRef = useRef(false);

  // Meeting tab
  const [meetingText, setMeetingText] = useState("");
  const [meetingResult, setMeetingResult] = useState(null);
  const [selectedMeetingIdx, setSelectedMeetingIdx] = useState(new Set());

  // Today plan tab
  const [todayResult, setTodayResult] = useState(null);
  const [selectedTodayIdx, setSelectedTodayIdx] = useState(new Set());

  const supportsSpeech = typeof window !== "undefined" && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

  function stopSpeech() {
    const rec = recognitionRef.current;
    if (!rec) return;
    intentionalStopRef.current = true;
    recognitionRef.current = null;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      if (typeof rec.abort === "function") rec.abort();
      else rec.stop();
    } catch { /* ignore */ }
    setListening(false);
  }

  useEffect(() => {
    if (open) {
      setTab(initialTab || "capture");
      confirmingRef.current = false;
    } else {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      setBusy(false);
      stopSpeech();
    }
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      stopSpeech();
    };
  }, [open, initialTab]);

  useEffect(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setBusy(false);
    setCaptureResult(null);
    setMeetingResult(null);
    setTodayResult(null);
    setSelectedCaptureIdx(new Set());
    setSelectedMeetingIdx(new Set());
    setSelectedTodayIdx(new Set());
  }, [workspaceUserId]);

  function handleTabChange(nextTab) {
    if (nextTab === tab) return;
    stopSpeech();
    setTab(nextTab);
  }

  function toggleVoice() {
    if (!supportsSpeech) {
      onToast?.("当前浏览器不支持原生语音识别（推荐使用 Chrome / Edge 桌面端或移动端）", "warning");
      return;
    }
    if (listening) {
      stopSpeech();
      return;
    }
    try {
      const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
      const rec = new SpeechRec();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = false;
      intentionalStopRef.current = false;
      rec.onresult = (event) => {
        const pieces = [];
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const transcript = event.results[i]?.[0]?.transcript;
          if (event.results[i]?.isFinal && transcript) pieces.push(transcript);
        }
        if (pieces.length) {
          const joined = pieces.join(" ");
          if (tabRef.current === "meeting") setMeetingText((prev) => (prev ? `${prev}\n${joined}` : joined));
          else setCaptureText((prev) => (prev ? `${prev} ${joined}` : joined));
        }
      };
      rec.onerror = (event) => {
        setListening(false);
        recognitionRef.current = null;
        if (intentionalStopRef.current || event?.error === "aborted") return;
        onToast?.("语音识别中断，请检查麦克风权限", "warning");
      };
      rec.onend = () => {
        setListening(false);
        recognitionRef.current = null;
      };
      recognitionRef.current = rec;
      rec.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      setListening(false);
      onToast?.("无法启动语音识别，请检查浏览器麦克风权限或刷新重试", "warning");
    }
  }

  async function runCaptureParse() {
    if (!captureText.trim() || busy) return;
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    try {
      const res = await aiParseInput({ text: captureText.trim(), todayKey, categories }, { signal: controller.signal });
      if (abortRef.current !== controller) return;
      setCaptureResult(res);
      setSelectedCaptureIdx(new Set((res.tasks || []).map((_, idx) => idx)));
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || abortRef.current !== controller) return;
      onToast?.(err?.message || "解析失败", "error");
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
        onRefreshAiStatus?.();
      }
    }
  }

  async function runMeetingExtract() {
    if (!meetingText.trim() || busy) return;
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    try {
      const res = await aiExtractMeeting({ text: meetingText.trim(), todayKey, categories }, { signal: controller.signal });
      if (abortRef.current !== controller) return;
      setMeetingResult(res);
      setSelectedMeetingIdx(new Set((res.actionItems || []).map((_, idx) => idx)));
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || abortRef.current !== controller) return;
      onToast?.(err?.message || "提取失败", "error");
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
        onRefreshAiStatus?.();
      }
    }
  }

  async function runTodayPlanner() {
    if (busy) return;
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    try {
      const past = collectUnfinishedPastPlans(tasks, todayKey, 7).map((entry) => ({
        taskId: entry.task.id,
        taskName: entry.task.name,
        day: entry.day,
        title: entry.item.title || entry.item.content
      }));
      const res = await aiPlanToday({ todayKey, tasks, pastUnfinished: past }, { signal: controller.signal });
      if (abortRef.current !== controller) return;
      setTodayResult(res);
      setSelectedTodayIdx(new Set((res.recommendations || []).map((_, idx) => idx)));
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || abortRef.current !== controller) return;
      onToast?.(err?.message || "AI 规划失败", "error");
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
        onRefreshAiStatus?.();
      }
    }
  }

  function toggleIdx(setter, idx) {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  function updateCaptureTask(idx, patch) {
    setCaptureResult((prev) => {
      if (!prev?.tasks) return prev;
      return {
        ...prev,
        tasks: prev.tasks.map((t, i) => (i === idx ? { ...t, ...patch } : t))
      };
    });
  }

  function updateMeetingItem(idx, patch) {
    setMeetingResult((prev) => {
      if (!prev?.actionItems) return prev;
      return {
        ...prev,
        actionItems: prev.actionItems.map((item, i) => (i === idx ? { ...item, ...patch } : item))
      };
    });
  }

  function confirmImportCapture() {
    if (confirmingRef.current) return;
    const picked = (captureResult?.tasks || [])
      .filter((_, idx) => selectedCaptureIdx.has(idx))
      .map((t) => ({ ...t, checklist: [] }));
    if (!picked.length) return;
    confirmingRef.current = true;
    onImportTasks?.(picked);
    setCaptureText("");
    setCaptureResult(null);
    onClose?.();
  }

  function confirmImportMeeting() {
    if (confirmingRef.current) return;
    const picked = (meetingResult?.actionItems || [])
      .filter((_, idx) => selectedMeetingIdx.has(idx))
      .map((t) => ({ ...t, checklist: [] }));
    if (!picked.length) return;
    confirmingRef.current = true;
    onImportTasks?.(picked);
    setMeetingText("");
    setMeetingResult(null);
    onClose?.();
  }

  function confirmApplyToday() {
    if (confirmingRef.current) return;
    const picked = (todayResult?.recommendations || []).filter((_, idx) => selectedTodayIdx.has(idx));
    if (!picked.length) return;
    confirmingRef.current = true;
    onApplyTodayPlans?.(picked, todayKey);
    setTodayResult(null);
    onClose?.();
  }

  const projectNameById = (pid) => (projects || []).find((p) => Number(p.id) === Number(pid))?.name || "";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="AI 工作台助手"
      subtitle={
        aiStatus?.available
          ? `由 ${aiStatus.providerLabel} · ${aiStatus.model} 驱动（本小时剩余 ${aiStatus.remainingThisHour} 次）`
          : "本地智能语义模式（管理员在「设置 → AI 助手」配置大模型 API Key 后可解锁云端 AI 能力）"
      }
      width={680}
    >
      <div className="segmented full" style={{ marginBottom: 14 }}>
        {[
          { key: "capture", label: "一句话 / 语音建任务" },
          { key: "meeting", label: "会议纪要提取行动项" },
          { key: "today", label: "AI 帮我排今天" }
        ].map((item) => (
          <button
            key={item.key}
            type="button"
            className={`segmented-item ${tab === item.key ? "active" : ""}`}
            onClick={() => handleTabChange(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Tab 1: Natural Language & Voice Capture */}
      {tab === "capture" ? (
        <div>
          <div className="field">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <span className="field-label" style={{ marginBottom: 0 }}>
                说一句话或粘贴安排，AI 自动识别时间、优先级、项目组、@同事并排入周历
              </span>
              <button
                type="button"
                className={`btn btn-secondary btn-sm ${listening ? "mic-recording" : ""}`}
                onClick={toggleVoice}
              >
                <Icon.Mic size={13} /> {listening ? "停止语音" : "语音输入"}
              </button>
            </div>
            <MentionInput
              as="textarea"
              className="field-textarea"
              rows={3}
              users={mentionUsers}
              currentUser={currentUser}
              value={captureText}
              onChange={setCaptureText}
              placeholder="例如：下周三前完成朝天宫项目方案评审，高优先级，打 @ 可选同事，明天先核对报价，周五出初稿"
            />
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
              {SAMPLE_PROMPTS.map((sample, idx) => (
                <button
                  key={idx}
                  type="button"
                  className="mention-chip"
                  onClick={() => setCaptureText(sample.text)}
                >
                  示例：{sample.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
            <button type="button" className="btn btn-ai" disabled={!captureText.trim() || busy} onClick={runCaptureParse}>
              <Icon.Sparkles size={14} /> {busy ? "正在智能解析…" : "立即智能解析"}
            </button>
          </div>

          {captureResult ? (
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <span className="ai-badge">
                  <Icon.Sparkles size={12} /> {captureResult.summary || "解析完成"}
                </span>
                {(captureResult.tasks || []).length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!selectedCaptureIdx.size}
                    onClick={confirmImportCapture}
                  >
                    <Icon.Check size={14} /> 导入已选 ({selectedCaptureIdx.size})
                  </button>
                ) : null}
              </div>
              {!(captureResult.tasks || []).length ? (
                <div style={{ padding: "14px 12px", borderRadius: 10, background: "var(--surface-subtle)", fontSize: 12.5, color: "var(--ink-muted)", textAlign: "center" }}>
                  未从输入中识别出可创建的任务条目，请补充具体事项或截止时间后重试。
                </div>
              ) : (captureResult.tasks || []).map((t, idx) => {
                const checked = selectedCaptureIdx.has(idx);
                return (
                  <div
                    key={idx}
                    className={`ai-result-card ${checked ? "selected" : ""}`}
                    onClick={() => toggleIdx(setSelectedCaptureIdx, idx)}
                    style={{ cursor: "pointer" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                      <Checkbox checked={checked} readOnly />
                      <input
                        className="ai-inline-title-input"
                        value={t.name || ""}
                        aria-label="微调任务名称"
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => updateCaptureTask(idx, { name: e.target.value })}
                      />
                      <PriorityBadge priority={t.priority} />
                      <span className="badge badge-neutral">{t.category}</span>
                      {t.projectId && projectNameById(t.projectId) ? <span className="badge-project">{projectNameById(t.projectId)}</span> : null}
                      <span onClick={(e) => e.stopPropagation()} style={{ width: 134 }}>
                        <CustomDatePicker
                          variant="sm"
                          value={t.deadlineDate || ""}
                          onChange={(val) => updateCaptureTask(idx, { deadlineMode: val ? "date" : "none", deadlineDate: val || "" })}
                          placeholder="截止日期"
                          clearable
                          ariaLabel="微调截止日期"
                        />
                      </span>
                    </div>
                    {t.participants ? (
                      <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginBottom: 4 }}>协作者：{t.participants}</div>
                    ) : null}
                    {t.dailyPlans?.length ? (
                      <div style={{ fontSize: 12, color: "var(--accent)", display: "flex", flexDirection: "column", gap: 2 }}>
                        {t.dailyPlans.map((p, pIdx) => (
                          <span key={pIdx} className="tabular">📅 {p.day}：{p.title}</span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Tab 2: Meeting Notes / DingTalk Chat Extract */}
      {tab === "meeting" ? (
        <div>
          {!aiStatus?.available ? (
            <div style={{ padding: "8px 12px", borderRadius: 8, background: "var(--warn-soft)", color: "var(--warn-text)", fontSize: 12, marginBottom: 10 }}>
              提示：当前未配置云端 AI，本功能需要管理员在「设置 → AI 助手」配置可用大模型后使用。
            </div>
          ) : null}
          <div className="field">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <span className="field-label" style={{ marginBottom: 0 }}>粘贴会议纪要、钉钉群讨论或录音转文字稿</span>
              <button
                type="button"
                className={`btn btn-secondary btn-sm ${listening ? "mic-recording" : ""}`}
                onClick={toggleVoice}
              >
                <Icon.Mic size={13} /> {listening ? "停止语音" : "语音口述"}
              </button>
            </div>
            <MentionInput
              as="textarea"
              className="field-textarea"
              rows={5}
              users={mentionUsers}
              currentUser={currentUser}
              value={meetingText}
              onChange={setMeetingText}
              placeholder="将整段会议记录或钉钉群聊粘贴在这里（支持打 @ 提及同事），AI 自动提炼会议结论并抽取行动项…"
            />
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
            <button type="button" className="btn btn-ai" disabled={!meetingText.trim() || busy || !aiStatus?.available} onClick={runMeetingExtract}>
              <Icon.Sparkles size={14} /> {busy ? "正在提炼纪要…" : "AI 提炼摘要与行动项"}
            </button>
          </div>

          {meetingResult ? (
            <div>
              {meetingResult.summary ? (
                <div className="ai-insight-box" style={{ marginTop: 0, marginBottom: 12 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 4 }}>📝 会议核心摘要</div>
                  <div style={{ fontSize: 13, color: "var(--ink-primary)", lineHeight: 1.6 }}>{meetingResult.summary}</div>
                  {meetingResult.decisions?.length ? (
                    <ul style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 12.5, color: "var(--ink-secondary)" }}>
                      {meetingResult.decisions.map((d, i) => <li key={i}>{d}</li>)}
                    </ul>
                  ) : null}
                </div>
              ) : null}

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 700 }}>抽取出的行动项 ({meetingResult.actionItems?.length || 0})</span>
                {(meetingResult.actionItems || []).length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!selectedMeetingIdx.size}
                    onClick={confirmImportMeeting}
                  >
                    <Icon.Check size={14} /> 批量创建任务 ({selectedMeetingIdx.size})
                  </button>
                ) : null}
              </div>
              {!(meetingResult.actionItems || []).length ? (
                <div style={{ padding: "14px 12px", borderRadius: 10, background: "var(--surface-subtle)", fontSize: 12.5, color: "var(--ink-muted)", textAlign: "center" }}>
                  会议纪要中未识别到明确的待办行动项。
                </div>
              ) : (meetingResult.actionItems || []).map((item, idx) => {
                const checked = selectedMeetingIdx.has(idx);
                return (
                  <div
                    key={idx}
                    className={`ai-result-card ${checked ? "selected" : ""}`}
                    onClick={() => toggleIdx(setSelectedMeetingIdx, idx)}
                    style={{ cursor: "pointer" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4, flexWrap: "wrap" }}>
                      <Checkbox checked={checked} readOnly />
                      <input
                        className="ai-inline-title-input"
                        value={item.name || ""}
                        aria-label="微调行动项名称"
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => updateMeetingItem(idx, { name: e.target.value })}
                      />
                      <PriorityBadge priority={item.priority} />
                      <span onClick={(e) => e.stopPropagation()} style={{ width: 134 }}>
                        <CustomDatePicker
                          variant="sm"
                          value={item.deadlineDate || ""}
                          onChange={(val) => updateMeetingItem(idx, { deadlineMode: val ? "date" : "none", deadlineDate: val || "" })}
                          placeholder="截止日期"
                          clearable
                          ariaLabel="微调行动项截止日期"
                        />
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                      负责人：{item.responsible}{item.participants ? ` · ${item.participants}` : ""}
                      {item.description ? ` · ${item.description}` : ""}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Tab 3: AI Today Planner */}
      {tab === "today" ? (
        <div>
          {!aiStatus?.available ? (
            <div style={{ padding: "8px 12px", borderRadius: 8, background: "var(--warn-soft)", color: "var(--warn-text)", fontSize: 12, marginBottom: 10 }}>
              提示：当前未配置云端 AI，将以本地优先级规则为您推荐今日行动（配置大模型后支持深度语境排序）。
            </div>
          ) : null}
          <div style={{ padding: "12px 14px", borderRadius: 10, background: "var(--surface-subtle)", border: "1px solid var(--border)", marginBottom: 14, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div style={{ fontSize: 13, color: "var(--ink-secondary)", lineHeight: 1.5, flex: 1 }}>
              AI 会扫描你所有推进中的任务、逾期/临期截止日、阻塞卡点和近 7 天未完成计划，为你挑出今天最该聚焦的 <strong>Top 3~5 件事</strong>。
            </div>
            <button type="button" className="btn btn-ai" disabled={busy} onClick={runTodayPlanner}>
              <Icon.Sparkles size={14} /> {busy ? "正在分析排期…" : "生成今日聚焦方案"}
            </button>
          </div>

          {todayResult ? (
            <div>
              {todayResult.greetingAdvice ? (
                <div className="ai-insight-box" style={{ marginTop: 0, marginBottom: 12 }}>
                  <div style={{ fontSize: 13, color: "var(--ink-primary)", fontWeight: 500 }}>💡 {todayResult.greetingAdvice}</div>
                </div>
              ) : null}

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 700 }}>推荐今日行动 ({todayResult.recommendations?.length || 0})</span>
                {(todayResult.recommendations || []).length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!selectedTodayIdx.size}
                    onClick={confirmApplyToday}
                  >
                    <Icon.Check size={14} /> 加入今日排期 ({selectedTodayIdx.size})
                  </button>
                ) : null}
              </div>
              {!(todayResult.recommendations || []).length ? (
                <div style={{ padding: "14px 12px", borderRadius: 10, background: "var(--surface-subtle)", fontSize: 12.5, color: "var(--ink-muted)", textAlign: "center" }}>
                  当前没有需要紧急安排的待办任务，可先在「全部任务」中创建新事项。
                </div>
              ) : (todayResult.recommendations || []).map((rec, idx) => {
                const checked = selectedTodayIdx.has(idx);
                return (
                  <div
                    key={idx}
                    className={`ai-result-card ${checked ? "selected" : ""}`}
                    onClick={() => toggleIdx(setSelectedTodayIdx, idx)}
                    style={{ cursor: "pointer" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4, flexWrap: "wrap" }}>
                      <Checkbox checked={checked} readOnly />
                      <span className="badge badge-active">{rec.priorityTag}</span>
                      <strong style={{ fontSize: 13.5 }}>{rec.planTitle}</strong>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                      所属任务：{rec.taskName} · 推荐理由：{rec.reason}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
