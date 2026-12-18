import React, { useEffect, useMemo, useRef, useState } from "react";
import { PRIORITY_OPTIONS, STATUS_OPTIONS, catColor, createEmptyTask, formatDateInput, genId, getCellItems, shiftDayKey } from "../data.js";
import { appendUserMention, findMentionedUsers, hasMentionSyntax, removeUserMention } from "../mentions.js";
import { addTaskComment, aiBreakdownTask, listTaskComments } from "../sync.js";
import { CustomDatePicker, CustomSelect, Switch } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { MentionInput } from "./MentionInput.jsx";
import { MentionPicker } from "./MentionPicker.jsx";
import { Avatar, Drawer } from "./UI.jsx";

function taskHasMentions(task) {
  return hasMentionSyntax([task?.name, task?.responsible, task?.participants, task?.description].filter(Boolean).join(" "));
}

function safeExternalUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
  return `https://${s}`;
}

function draftComparableSnapshot(draft) {
  return JSON.stringify({
    name: String(draft?.name || "").trim(),
    category: draft?.category || "",
    projectId: draft?.projectId ? Number(draft.projectId) : null,
    priority: draft?.priority || "中",
    status: draft?.status || "进行中",
    blocked: Boolean(draft?.blocked),
    blockerReason: String(draft?.blockerReason || "").trim(),
    deadlineMode: draft?.deadlineMode || "none",
    deadlineDate: draft?.deadlineDate || "",
    deadlineText: String(draft?.deadlineText || "").trim(),
    responsible: String(draft?.responsible || "").trim(),
    participants: String(draft?.participants || "").trim(),
    description: String(draft?.description || "").trim(),
    checklist: Array.isArray(draft?.checklist) ? draft.checklist.map((c) => ({ id: c.id, text: c.text, done: Boolean(c.done) })) : [],
    links: Array.isArray(draft?.links) ? draft.links.map((l) => ({ id: l.id, title: l.title, url: l.url })) : []
  });
}

export function TaskDrawer({
  open,
  mode = "create", // "create" | "edit"
  initialTask,
  workspaceUserId,
  todayKey,
  categories,
  categoryColors,
  projects = [],
  mentionUsers,
  currentUser,
  readOnly = false,
  onClose,
  onRequestCloseWithDirty,
  onSave,
  onArchive,
  onDelete,
  onCompleteMentionTask,
  onOpenPlanDay,
  onApplyBreakdownPlans,
  onRefreshAiStatus,
  onToast
}) {
  const [draft, setDraft] = useState(() => createEmptyTask(categories));
  const [createPlanTiming, setCreatePlanTiming] = useState("today"); // "today" | "tomorrow" | "none"
  const [showMoreFields, setShowMoreFields] = useState(false);
  const [newCheckText, setNewCheckText] = useState("");
  const [newLinkTitle, setNewLinkTitle] = useState("");
  const [newLinkUrl, setNewLinkUrl] = useState("");
  const [showLinkForm, setShowLinkForm] = useState(false);

  // AI Breakdown state
  const [aiBusy, setAiBusy] = useState(false);
  const [aiSuggestion, setAiSuggestion] = useState(null);
  const aiAbortRef = useRef(null);
  const openSessionRef = useRef(0);
  const initKeyRef = useRef("");
  const initialSnapshotRef = useRef("");

  // Comments state (edit mode)
  const [comments, setComments] = useState([]);
  const [commentText, setCommentText] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      initKeyRef.current = "";
      if (aiAbortRef.current) {
        aiAbortRef.current.abort();
        aiAbortRef.current = null;
      }
      setAiBusy(false);
      return;
    }
    const nextKey = `${mode}:${mode === "edit" ? (initialTask?.id || "") : "new"}:${workspaceUserId || ""}`;
    if (initKeyRef.current === nextKey) return;
    initKeyRef.current = nextKey;
    openSessionRef.current += 1;
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
    setAiBusy(false);
    setNewCheckText("");
    setNewLinkTitle("");
    setNewLinkUrl("");
    setShowLinkForm(false);
    setAiSuggestion(null);
    setCommentText("");
    setCreatePlanTiming("today");
    const defaultOwner = currentUser?.displayName || currentUser?.username || "";
    const nextDraft = initialTask
      ? {
          ...createEmptyTask(categories),
          ...initialTask,
          checklist: Array.isArray(initialTask.checklist) ? initialTask.checklist : [],
          links: Array.isArray(initialTask.links) ? initialTask.links : []
        }
      : {
          ...createEmptyTask(categories),
          responsible: defaultOwner
        };
    const hasPrefilledAdvanced = Boolean(
      mode === "create" && initialTask && (
        initialTask.description ||
        initialTask.participants ||
        initialTask.deadlineMode !== "none" ||
        (initialTask.checklist && initialTask.checklist.length > 0) ||
        (initialTask.links && initialTask.links.length > 0)
      )
    );
    setShowMoreFields(mode === "edit" || hasPrefilledAdvanced);
    setDraft(nextDraft);
    initialSnapshotRef.current = draftComparableSnapshot(nextDraft);
  }, [open, mode, initialTask, categories, workspaceUserId, currentUser]);

  useEffect(() => {
    if (!open || mode !== "edit" || !initialTask?.id || !workspaceUserId) {
      setComments([]);
      return;
    }
    let active = true;
    listTaskComments(workspaceUserId, initialTask.id)
      .then((list) => { if (active) setComments(list); })
      .catch(() => { if (active) setComments([]); });
    return () => { active = false; };
  }, [open, mode, initialTask?.id, workspaceUserId]);

  function handleCloseAttempt() {
    if (!readOnly) {
      const hasPendingInput = Boolean(newCheckText.trim() || newLinkUrl.trim());
      if (hasPendingInput || draftComparableSnapshot(draft) !== initialSnapshotRef.current) {
        if (onRequestCloseWithDirty) {
          onRequestCloseWithDirty(() => onClose?.());
          return;
        }
      }
    }
    onClose?.();
  }

  function update(key, value) {
    if (readOnly) return;
    setDraft((current) => {
      const next = { ...current, [key]: value };
      if (key === "status" && value === "已完成") {
        next.blocked = false;
        next.blockerReason = "";
      }
      if (key === "blocked" && !value) {
        next.blockerReason = "";
      }
      return next;
    });
  }

  function updateDeadline(deadlineMode, value = "") {
    if (readOnly) return;
    if (deadlineMode === "none") {
      setDraft((current) => ({ ...current, deadlineMode: "none", deadlineDate: "", deadlineText: "" }));
    } else if (deadlineMode === "date") {
      setDraft((current) => ({ ...current, deadlineMode: "date", deadlineDate: value || current.deadlineDate, deadlineText: "" }));
    } else {
      setDraft((current) => ({ ...current, deadlineMode: "text", deadlineDate: "", deadlineText: value || current.deadlineText }));
    }
  }

  function addMention(user) {
    if (readOnly) return;
    setDraft((current) => ({
      ...current,
      participants: appendUserMention(current.participants, user, mentionUsers)
    }));
  }

  function removeMention(user) {
    if (readOnly) return;
    setDraft((current) => ({
      ...current,
      participants: removeUserMention(current.participants, user, mentionUsers)
    }));
  }

  const mentionedParticipants = useMemo(
    () => findMentionedUsers(draft.participants, mentionUsers),
    [draft.participants, mentionUsers]
  );

  function addChecklistItem() {
    if (readOnly) return;
    const text = newCheckText.trim();
    if (!text) return;
    setDraft((cur) => ({
      ...cur,
      checklist: [...(cur.checklist || []), { id: genId(), text, done: false }]
    }));
    setNewCheckText("");
  }

  function toggleChecklistItem(id) {
    if (readOnly) return;
    setDraft((cur) => ({
      ...cur,
      checklist: (cur.checklist || []).map((item) => (item.id === id ? { ...item, done: !item.done } : item))
    }));
  }

  function removeChecklistItem(id) {
    if (readOnly) return;
    setDraft((cur) => ({
      ...cur,
      checklist: (cur.checklist || []).filter((item) => item.id !== id)
    }));
  }

  function addLinkItem() {
    if (readOnly) return;
    const rawUrl = newLinkUrl.trim();
    if (!rawUrl) return;
    const safeUrl = safeExternalUrl(rawUrl);
    if (!safeUrl) {
      onToast?.("仅支持 http:// 或 https:// 链接地址", "warning");
      return;
    }
    setDraft((cur) => ({
      ...cur,
      links: [...(cur.links || []), { id: genId(), title: newLinkTitle.trim() || safeUrl, url: safeUrl }]
    }));
    setNewLinkTitle("");
    setNewLinkUrl("");
    setShowLinkForm(false);
  }

  function removeLinkItem(id) {
    if (readOnly) return;
    setDraft((cur) => ({
      ...cur,
      links: (cur.links || []).filter((item) => item.id !== id)
    }));
  }

  async function handleAiBreakdown() {
    if (readOnly || !draft.name?.trim() || aiBusy) return;
    if (aiAbortRef.current) aiAbortRef.current.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    const token = openSessionRef.current;
    setAiBusy(true);
    try {
      const res = await aiBreakdownTask({
        name: draft.name,
        description: draft.description,
        category: draft.category,
        deadlineDate: draft.deadlineMode === "date" ? draft.deadlineDate : "",
        todayKey
      }, { signal: controller.signal });
      if (token !== openSessionRef.current) return;
      setAiSuggestion(res);
    } catch (err) {
      if (err?.code === "ABORTED" || token !== openSessionRef.current) return;
      onToast?.(err?.message || "AI 拆解失败", "error");
    } finally {
      if (aiAbortRef.current === controller) aiAbortRef.current = null;
      if (token === openSessionRef.current) setAiBusy(false);
      onRefreshAiStatus?.();
    }
  }

  function applyAiChecklist() {
    if (readOnly || !aiSuggestion?.checklist?.length || aiSuggestion.checklistApplied) return;
    setDraft((cur) => ({
      ...cur,
      checklist: [
        ...(cur.checklist || []),
        ...aiSuggestion.checklist.map((text) => ({ id: genId(), text, done: false }))
      ]
    }));
    setAiSuggestion((prev) => (prev ? { ...prev, checklistApplied: true } : prev));
    onToast?.(`已加入 ${aiSuggestion.checklist.length} 条交付检查点`);
  }

  function applyAiDailyPlans() {
    if (readOnly || !aiSuggestion?.dailyPlans?.length || aiSuggestion.plansApplied) return;
    if (mode === "edit" && draft.id) {
      onApplyBreakdownPlans?.(draft.id, aiSuggestion.dailyPlans);
      setAiSuggestion((prev) => (prev ? { ...prev, plansApplied: true } : prev));
    } else {
      // Attach directly onto draft.dailyActions for create mode
      setDraft((cur) => {
        const nextDaily = { ...(cur.dailyActions || {}) };
        for (const p of aiSuggestion.dailyPlans) {
          const list = Array.isArray(nextDaily[p.day]) ? nextDaily[p.day] : [];
          nextDaily[p.day] = [...list, { title: p.title, content: p.content || "", done: false, status: "pending" }];
        }
        return { ...cur, dailyActions: nextDaily };
      });
      setAiSuggestion((prev) => (prev ? { ...prev, plansApplied: true } : prev));
      onToast?.(`已预排 ${aiSuggestion.dailyPlans.length} 天每日计划，保存任务后生效`);
    }
  }

  async function handleAddComment(event) {
    event?.preventDefault();
    const content = commentText.trim();
    if (!content || !workspaceUserId || !draft.id || commentBusy) return;
    const taskId = draft.id;
    const token = openSessionRef.current;
    setCommentBusy(true);
    try {
      const created = await addTaskComment(workspaceUserId, taskId, content);
      if (token !== openSessionRef.current) return;
      setComments((prev) => [...prev, created]);
      setCommentText("");
      onToast?.("评论已发送");
    } catch (err) {
      if (token === openSessionRef.current) {
        onToast?.(err?.message || "评论发送失败", "error");
      }
    } finally {
      if (token === openSessionRef.current) setCommentBusy(false);
    }
  }

  function handleSubmit(event) {
    event?.preventDefault();
    if (readOnly || !draft.name?.trim()) return;
    let nextChecklist = Array.isArray(draft.checklist) ? [...draft.checklist] : [];
    const pendingCheck = newCheckText.trim();
    if (pendingCheck) {
      nextChecklist.push({ id: genId(), text: pendingCheck, done: false });
      setNewCheckText("");
    }
    let nextLinks = Array.isArray(draft.links) ? [...draft.links] : [];
    const pendingUrl = newLinkUrl.trim();
    if (pendingUrl) {
      const safeUrl = safeExternalUrl(pendingUrl);
      if (safeUrl) {
        nextLinks.push({ id: genId(), title: newLinkTitle.trim() || safeUrl, url: safeUrl });
        setNewLinkTitle("");
        setNewLinkUrl("");
        setShowLinkForm(false);
      }
    }

    let deadlineMode = draft.deadlineMode || "none";
    let deadlineDate = draft.deadlineDate || "";
    let deadlineText = String(draft.deadlineText || "").trim();
    if (deadlineMode === "date" && !deadlineDate) deadlineMode = "none";
    if (deadlineMode === "text" && !deadlineText) deadlineMode = "none";
    if (deadlineMode === "none") {
      deadlineDate = "";
      deadlineText = "";
    }

    const payload = {
      ...draft,
      name: draft.name.trim(),
      checklist: nextChecklist,
      links: nextLinks,
      deadlineMode,
      deadlineDate,
      deadlineText,
      blocked: draft.status === "已完成" ? false : Boolean(draft.blocked),
      blockerReason: draft.status === "已完成" || !draft.blocked ? "" : String(draft.blockerReason || "").trim()
    };

    if (mode === "edit") {
      // Never overwrite live dailyActions (e.g. AI breakdown plans or concurrent PlanDrawer updates) when saving task metadata.
      delete payload.dailyActions;
    } else {
      const existingPlanDays = Object.keys(payload.dailyActions || {});
      if (!existingPlanDays.length && createPlanTiming !== "none" && todayKey) {
        const targetDay = createPlanTiming === "tomorrow" ? shiftDayKey(todayKey, 1) : todayKey;
        payload.dailyActions = {
          [targetDay]: [{ title: payload.name, content: "", done: false, status: "pending" }]
        };
      }
      if (createPlanTiming === "none" && !existingPlanDays.length && !showMoreFields) {
        payload.status = "待启动";
      }
    }
    initialSnapshotRef.current = draftComparableSnapshot(payload);
    onSave(payload);
  }

  const isCreate = mode === "create";
  const aiPrePlannedCount = isCreate ? Object.keys(draft.dailyActions || {}).length : 0;
  const activeProjects = projects.filter((p) => p.status === "active" || Number(p.id) === Number(draft.projectId));

  const recentPlanDays = mode === "edit" && initialTask
    ? Object.keys(initialTask.dailyActions || {})
        .map((day) => [day, getCellItems(initialTask, day, { includeCanceled: false })])
        .filter(([, items]) => items?.length)
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, 6)
    : [];

  return (
    <Drawer
      open={open}
      onClose={handleCloseAttempt}
      title={mode === "edit" ? (readOnly ? "任务详情（只读预览）" : "任务详情") : "新建任务"}
      subtitle={
        readOnly
          ? "当前处于只读代管预览模式，如需编辑请在顶部横幅开启代管编辑"
          : (mode === "edit" ? "编辑任务信息、交付检查点、推进排期或协作评论" : "写个标题即可快速创建，需要时再展开补充更多细节")
      }
      width={500}
      footer={(
        <>
          <div style={{ display: "flex", gap: 6 }}>
            {mode === "edit" && !readOnly ? (
              <>
                <button type="button" className="btn btn-success btn-sm" onClick={() => onArchive?.(draft.id)}>
                  <Icon.Archive size={14} /> 完结归档
                </button>
                <button type="button" className="btn btn-danger btn-sm" onClick={() => onDelete?.(draft.id)}>
                  <Icon.Trash size={14} /> 删除
                </button>
              </>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={handleCloseAttempt}>{readOnly ? "关闭" : "取消"}</button>
            {!readOnly ? (
              <button type="submit" form="task-drawer-form" className="btn btn-primary" disabled={!draft.name?.trim()}>
                <Icon.Check size={14} /> {mode === "edit" ? "保存更改" : "创建任务"}
              </button>
            ) : null}
          </div>
        </>
      )}
    >
      <form id="task-drawer-form" onSubmit={handleSubmit}>
        <div className="field">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
            <span className="field-label" style={{ marginBottom: 0 }}>任务名称</span>
            {!readOnly ? (
              <button
                type="button"
                className="btn btn-ai btn-sm"
                disabled={!draft.name?.trim() || aiBusy}
                onClick={handleAiBreakdown}
                style={{ height: 24, padding: "0 9px", fontSize: 11.5 }}
              >
                <Icon.Sparkles size={12} /> {aiBusy ? "拆解中…" : "AI 智能拆解"}
              </button>
            ) : null}
          </div>
          <input
            className="field-input"
            value={draft.name}
            disabled={readOnly}
            onChange={(e) => update("name", e.target.value)}
            placeholder="写下要推进的事，例如：完成大报恩寺方案初稿"
            autoFocus={!readOnly}
          />
        </div>

        {/* Simple schedule timing for Create Mode so new tasks immediately show up in Today */}
        {isCreate ? (
          <div className="field">
            <span className="field-label">什么时候开始做</span>
            {aiPrePlannedCount > 0 ? (
              <div
                style={{
                  padding: "8px 11px",
                  borderRadius: 8,
                  background: "var(--accent-soft)",
                  color: "var(--accent)",
                  fontSize: 12.5,
                  fontWeight: 600
                }}
              >
                已使用 AI 智能拆解排期（{aiPrePlannedCount} 天），点击下方「创建任务」后自动写入周历
              </div>
            ) : (
              <>
                <div className="segmented full">
                  {[
                    { key: "today", label: "今天（加入今日待办）" },
                    { key: "tomorrow", label: "明天" },
                    { key: "none", label: "暂不排期" }
                  ].map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      disabled={readOnly}
                      className={`segmented-item ${createPlanTiming === opt.key ? "active" : ""}`}
                      onClick={() => setCreatePlanTiming(opt.key)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 5 }}>
                  {createPlanTiming === "today"
                    ? "创建后立刻出现在「今日聚焦」，做完可直接勾选并自动计入日报"
                    : createPlanTiming === "tomorrow"
                      ? "将自动排入明天的周历日程"
                      : "仅存入「全部任务」列表，后续可随时在周历或详情里安排日期"}
                </div>
              </>
            )}
          </div>
        ) : null}

        {/* AI Breakdown Preview */}
        {aiSuggestion ? (
          <div className="ai-insight-box" style={{ marginTop: 0, marginBottom: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <span className="ai-badge"><Icon.Sparkles size={12} /> AI 任务拆解建议</span>
              <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="收起建议" onClick={() => setAiSuggestion(null)}>
                <Icon.X size={13} />
              </button>
            </div>
            {aiSuggestion.advice ? <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", marginBottom: 8 }}>{aiSuggestion.advice}</div> : null}
            {aiSuggestion.checklist?.length ? (
              <div style={{ marginBottom: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>建议交付检查点 ({aiSuggestion.checklist.length})</span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ height: 24 }}
                    disabled={aiSuggestion.checklistApplied}
                    onClick={applyAiChecklist}
                  >
                    {aiSuggestion.checklistApplied ? "已写入清单" : "+ 写入清单"}
                  </button>
                </div>
                <div style={{ fontSize: 12, color: "var(--ink-secondary)", lineHeight: 1.6 }}>
                  {aiSuggestion.checklist.map((step, i) => <div key={i}>{i + 1}. {step}</div>)}
                </div>
              </div>
            ) : null}
            {aiSuggestion.dailyPlans?.length ? (
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>建议每日排期 ({aiSuggestion.dailyPlans.length} 天)</span>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    style={{ height: 24 }}
                    disabled={aiSuggestion.plansApplied}
                    onClick={applyAiDailyPlans}
                  >
                    {aiSuggestion.plansApplied ? "已写入排期" : "+ 一键排入周历"}
                  </button>
                </div>
                <div style={{ fontSize: 12, color: "var(--ink-secondary)", lineHeight: 1.6 }}>
                  {aiSuggestion.dailyPlans.map((p, i) => <div key={i} className="tabular">📅 {p.day}：{p.title}</div>)}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Cross-department Project Selector (shown cleanly on first screen if user belongs to projects) */}
        {activeProjects.length > 0 ? (
          <div className="field">
            <label className="field-label" htmlFor="task-project-select">关联项目（可选）</label>
            <CustomSelect
              id="task-project-select"
              disabled={readOnly}
              value={draft.projectId ? String(draft.projectId) : ""}
              onChange={(val) => update("projectId", val ? Number(val) : null)}
              options={[
                { value: "", label: "仅个人日常（不关联项目）" },
                ...activeProjects.map((p) => ({
                  value: String(p.id),
                  label: p.name,
                  sub: p.code || undefined,
                  color: p.color
                }))
              ]}
              ariaLabel="关联项目"
            />
          </div>
        ) : null}

        {/* Progressive disclosure toggle for Create Mode */}
        {isCreate ? (
          <div style={{ marginBottom: showMoreFields ? 14 : 4 }}>
            <button
              type="button"
              className="drawer-more-toggle"
              aria-expanded={showMoreFields}
              onClick={() => setShowMoreFields((v) => !v)}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <Icon.Sliders size={13} />
                {showMoreFields ? "收起更多设置" : "更多设置（分类、优先级、截止日、协作者、检查点）"}
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--ink-muted)" }}>
                {!showMoreFields ? (
                  <span>
                    {draft.category} · {draft.priority}优{draft.deadlineMode !== "none" ? " · 已设截止" : ""}
                    {draft.checklist?.length ? ` · ${draft.checklist.length}检查点` : ""}
                  </span>
                ) : null}
                <Icon.ChevronDown size={14} style={{ transform: showMoreFields ? "rotate(180deg)" : "none", transition: "transform 0.15s ease" }} />
              </span>
            </button>
          </div>
        ) : null}

        {(!isCreate || showMoreFields) ? (
          <>
            <div className="field">
              <span className="field-label">分类</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {categories.map((category) => {
                  const active = draft.category === category;
                  const color = catColor(category, categoryColors);
                  return (
                    <button
                      key={category}
                      type="button"
                      disabled={readOnly}
                      className={`filter-pill ${active ? "active" : ""}`}
                      style={active ? { background: color, color: "#fff" } : undefined}
                      onClick={() => update("category", category)}
                    >
                      {!active ? <span className="pill-dot" style={{ background: color }} /> : null}
                      {category}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <span className="field-label">优先级</span>
                <div className="segmented full">
                  {PRIORITY_OPTIONS.map((option) => (
                    <button
                      key={option}
                      type="button"
                      disabled={readOnly}
                      className={`segmented-item ${draft.priority === option ? "active" : ""}`}
                      onClick={() => update("priority", option)}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field">
                <span className="field-label">状态</span>
                <CustomSelect
                  disabled={readOnly}
                  value={draft.status}
                  onChange={(val) => update("status", val)}
                  options={STATUS_OPTIONS}
                  ariaLabel="任务状态"
                />
              </div>
            </div>

            {/* Blocker Flag (Edit Mode only — no one creates a brand-new task already blocked) */}
            {!isCreate ? (
              <div className="field">
                <div
                  className="toggle-row"
                  style={{ padding: "6px 0", borderBottom: "none", cursor: readOnly ? "default" : "pointer" }}
                  onClick={() => { if (!readOnly && draft.status !== "已完成") update("blocked", !draft.blocked); }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: draft.blocked ? "var(--danger-text)" : "var(--ink-secondary)", fontWeight: 600 }}>
                    <Icon.AlertOctagon size={14} /> 标记为阻塞（需要他人或上级协助疏通）
                  </span>
                  <Switch
                    checked={Boolean(draft.blocked)}
                    disabled={readOnly || draft.status === "已完成"}
                    onChange={(val) => update("blocked", val)}
                    ariaLabel="标记为阻塞"
                  />
                </div>
                {draft.blocked ? (
                  <input
                    className="field-input"
                    disabled={readOnly}
                    style={{ borderColor: "var(--danger)", marginTop: 4 }}
                    value={draft.blockerReason || ""}
                    onChange={(e) => update("blockerReason", e.target.value)}
                    placeholder="简述卡点或等待谁的反馈，如：等待法务审定合同条款"
                  />
                ) : null}
              </div>
            ) : null}

            <div className="field">
              <span className="field-label">截止时间</span>
              <div className="segmented full" style={{ marginBottom: draft.deadlineMode !== "none" ? 8 : 0 }}>
                {[
                  { key: "none", label: "不设截止" },
                  { key: "date", label: "指定日期" },
                  { key: "text", label: "文字说明" }
                ].map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    disabled={readOnly}
                    className={`segmented-item ${draft.deadlineMode === option.key ? "active" : ""}`}
                    onClick={() => updateDeadline(option.key)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              {draft.deadlineMode === "date" ? (
                <CustomDatePicker
                  disabled={readOnly}
                  value={draft.deadlineDate}
                  onChange={(val) => updateDeadline("date", val)}
                  placeholder="选择截止日期"
                  clearable
                  ariaLabel="截止日期"
                />
              ) : null}
              {draft.deadlineMode === "text" ? (
                <input
                  type="text"
                  disabled={readOnly}
                  className="field-input"
                  value={draft.deadlineText}
                  onChange={(event) => updateDeadline("text", event.target.value)}
                  placeholder="如：本周五、持续推进、待对方反馈"
                />
              ) : null}
            </div>

            <div className="field-row">
              <div className="field">
                <span className="field-label">负责人</span>
                <MentionInput
                  className="field-input"
                  disabled={readOnly}
                  users={mentionUsers}
                  currentUser={currentUser}
                  value={draft.responsible}
                  onChange={(value) => update("responsible", value)}
                  placeholder="谁负责（默认自己）"
                />
              </div>
              <div className="field">
                <span className="field-label">协作者（打 @ 可选人）</span>
                <MentionInput
                  className="field-input"
                  disabled={readOnly}
                  users={mentionUsers}
                  currentUser={currentUser}
                  value={draft.participants}
                  onChange={(value) => update("participants", value)}
                  placeholder="输入 @ 通知同事"
                />
              </div>
            </div>

            {!readOnly ? (
              <MentionPicker
                users={mentionUsers}
                mentionedUsers={mentionedParticipants}
                currentUser={currentUser}
                triggerLabel="选择协作者"
                onAdd={addMention}
                onRemove={removeMention}
              />
            ) : null}

            {/* Description */}
            <div className="field" style={{ marginTop: 12 }}>
              <span className="field-label">背景说明 / 备注</span>
              <MentionInput
                as="textarea"
                rows={3}
                disabled={readOnly}
                className="field-textarea"
                users={mentionUsers}
                currentUser={currentUser}
                value={draft.description || ""}
                onChange={(value) => update("description", value)}
                placeholder="记录背景要求、验收标准、对接人信息等（可选）"
              />
            </div>

            {mode === "edit" && !readOnly && taskHasMentions(draft) ? (
              <div style={{ marginTop: 6 }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onCompleteMentionTask?.(draft)}>
                  <Icon.CheckCircle size={14} /> 通知被 @ 成员：任务已完成
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </form>

      {/* Checklist & Links Sections (hidden until expanded in Create Mode, always visible in Edit Mode) */}
      {(!isCreate || showMoreFields) ? (
        <>
          <div className="drawer-section">
            <div className="drawer-section-head">
              <span className="drawer-section-title">
                <Icon.CheckSquare size={14} /> 交付检查点 ({(draft.checklist || []).filter((i) => i.done).length}/{(draft.checklist || []).length})
              </span>
              <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>验收步骤，不占每日日程</span>
            </div>
        {(draft.checklist || []).map((item) => (
          <div key={item.id} className="checklist-row">
            <button
              type="button"
              disabled={readOnly}
              className={`check-circle sm ${item.done ? "done" : ""}`}
              aria-label={item.done ? "取消完成" : "完成步骤"}
              onClick={() => toggleChecklistItem(item.id)}
            >
              {item.done ? <Icon.Check size={10} strokeWidth={2.8} /> : null}
            </button>
            <span className={`checklist-text ${item.done ? "done" : ""}`}>{item.text}</span>
            {!readOnly ? (
              <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="删除步骤" onClick={() => removeChecklistItem(item.id)}>
                <Icon.X size={13} />
              </button>
            ) : null}
          </div>
        ))}
        {!readOnly ? (
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            <input
              className="field-input"
              style={{ height: 32 }}
              value={newCheckText}
              onChange={(e) => setNewCheckText(e.target.value)}
              placeholder="新增一条子步骤，回车添加…"
              onKeyDown={(e) => {
                if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  addChecklistItem();
                }
              }}
            />
            <button type="button" className="btn btn-secondary btn-sm" disabled={!newCheckText.trim()} onClick={addChecklistItem}>
              <Icon.Plus size={13} /> 添加
            </button>
          </div>
        ) : null}
      </div>

      {/* Links Section */}
      <div className="drawer-section">
        <div className="drawer-section-head">
          <span className="drawer-section-title"><Icon.Link size={14} /> 关联链接 / 交付物 ({(draft.links || []).length})</span>
          {!readOnly ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowLinkForm((v) => !v)}>
              <Icon.Plus size={13} /> 添加链接
            </button>
          ) : null}
        </div>
        {(draft.links || []).map((lk) => {
          const href = safeExternalUrl(lk.url);
          return (
            <div key={lk.id} className="link-chip-row">
              {href ? (
                <a className="link-chip-anchor" href={href} target="_blank" rel="noopener noreferrer">
                  <Icon.ExternalLink size={13} />
                  <span>{lk.title || lk.url}</span>
                </a>
              ) : (
                <span className="link-chip-anchor" style={{ color: "var(--ink-muted)" }}>{lk.title || lk.url}</span>
              )}
              {!readOnly ? (
                <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="移除链接" onClick={() => removeLinkItem(lk.id)}>
                  <Icon.X size={13} />
                </button>
              ) : null}
            </div>
          );
        })}
        {!readOnly && showLinkForm ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: 10, borderRadius: 8, background: "var(--surface-subtle)", border: "1px solid var(--border)" }}>
            <input className="field-input" style={{ height: 32 }} value={newLinkTitle} onChange={(e) => setNewLinkTitle(e.target.value)} placeholder="链接标题（如：钉钉文档 - 活动方案V2）" />
            <input className="field-input" style={{ height: 32 }} value={newLinkUrl} onChange={(e) => setNewLinkUrl(e.target.value)} placeholder="https://..." />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowLinkForm(false)}>取消</button>
              <button type="button" className="btn btn-primary btn-sm" disabled={!newLinkUrl.trim()} onClick={addLinkItem}>确认添加</button>
            </div>
          </div>
        ) : null}
      </div>
        </>
      ) : null}

      {/* Recent Plans */}
      {mode === "edit" ? (
        <div className="drawer-section">
          <div className="drawer-section-head">
            <span className="drawer-section-title"><Icon.Calendar size={14} /> 近期每日计划</span>
            {!readOnly ? <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>点击日期可编辑</span> : null}
          </div>
          {!recentPlanDays.length ? (
            <div style={{ fontSize: 12.5, color: "var(--ink-muted)", padding: "6px 0" }}>
              暂未安排每日计划，可在周历、今日聚焦或上方「AI 智能拆解」中添加。
            </div>
          ) : recentPlanDays.map(([day, items]) => (
            <div
              key={day}
              style={{
                padding: "10px 12px",
                borderRadius: 10,
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-subtle)",
                marginBottom: 8,
                cursor: readOnly ? "default" : "pointer"
              }}
              onClick={() => { if (!readOnly) onOpenPlanDay?.(draft.id, day); }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 600, color: "var(--ink-primary)", marginBottom: 4 }}>
                <span className="tabular">{day}（{formatDateInput(day)}）</span>
                <span style={{ color: "var(--ink-muted)" }}>{items.filter((i) => i.done).length}/{items.length} 完成</span>
              </div>
              {items.map((item, idx) => (
                <div
                  key={`${day}-${idx}`}
                  style={{
                    fontSize: 12.5,
                    color: item.done ? "var(--ink-muted)" : "var(--ink-secondary)",
                    textDecoration: item.done ? "line-through" : "none",
                    padding: "2px 0"
                  }}
                >
                  · {item.title || item.content}
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}

      {/* Comments Stream (Edit Mode) */}
      {mode === "edit" && draft.id ? (
        <div className="drawer-section">
          <div className="drawer-section-head">
            <span className="drawer-section-title"><Icon.MessageSquare size={14} /> 协作评论与进展 ({comments.length})</span>
          </div>
          {!comments.length ? (
            <div style={{ fontSize: 12.5, color: "var(--ink-muted)", padding: "4px 0 10px" }}>
              暂无评论。在下方输入 @ 可直接提及同事并推送钉钉/站内提醒。
            </div>
          ) : comments.map((c) => (
            <div key={c.id} className="comment-item">
              <div className="comment-head">
                <div className="comment-author">
                  <Avatar name={c.author.displayName || c.author.username} seed={c.author.username} size={20} />
                  <span>{c.author.displayName || c.author.username}</span>
                  {c.author.departmentName ? <span className="mention-option-dept">{c.author.departmentName}</span> : null}
                </div>
                <time className="tabular" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                  {c.createdAt ? new Date(c.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}
                </time>
              </div>
              <div className="comment-body">{c.content}</div>
            </div>
          ))}
          <form onSubmit={handleAddComment} style={{ display: "flex", gap: 8, marginTop: 8, alignItems: "flex-end" }}>
            <MentionInput
              as="textarea"
              rows={2}
              className="field-textarea"
              users={mentionUsers}
              currentUser={currentUser}
              value={commentText}
              onChange={setCommentText}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  handleAddComment();
                }
              }}
              placeholder="补充进展或 @同事 协同处理（Ctrl+Enter 发送）…"
            />
            <button type="submit" className="btn btn-primary btn-sm" style={{ height: 34 }} disabled={!commentText.trim() || commentBusy}>
              <Icon.Send size={13} /> 发送
            </button>
          </form>
        </div>
      ) : null}
    </Drawer>
  );
}
