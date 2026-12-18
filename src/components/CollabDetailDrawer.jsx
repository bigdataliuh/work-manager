import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PRIORITY_OPTIONS, STATUS_OPTIONS, formatDateInput, genId, getCellItems, isValidDayKey } from "../data.js";
import { appendUserMention, findMentionedUsers, removeUserMention } from "../mentions.js";
import { addTaskComment, getCollabItem, patchCollabTask, saveCollabTaskPlans } from "../sync.js";
import { CustomDatePicker, CustomSelect, Switch } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { MentionInput } from "./MentionInput.jsx";
import { MentionPicker } from "./MentionPicker.jsx";
import { Avatar, DeadlineChip, Drawer, PriorityBadge, StatusBadge } from "./UI.jsx";

function safeExternalUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
  return `https://${s}`;
}

export function CollabDetailDrawer({
  open,
  target, // { workspaceUserId, taskId, day, notification }
  todayKey,
  mentionUsers,
  currentUser,
  projects,
  onClose,
  onClaimToMyToday,
  onCompleteNotification,
  onOpenOwnerWorkspace,
  onOpenFullEdit,
  onTaskMutated,
  onToast
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState(null);
  const [savingTask, setSavingTask] = useState(false);
  const [conflictTask, setConflictTask] = useState(null);

  // Co-edit inline controls
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaDraft, setMetaDraft] = useState(null);
  const [newCheckText, setNewCheckText] = useState("");
  const [newPlanText, setNewPlanText] = useState("");
  const [planDay, setPlanDay] = useState(todayKey);
  const [blockerInput, setBlockerInput] = useState("");
  const [showLinkForm, setShowLinkForm] = useState(false);
  const [newLinkTitle, setNewLinkTitle] = useState("");
  const [newLinkUrl, setNewLinkUrl] = useState("");

  // Comments
  const [commentText, setCommentText] = useState("");
  const [sending, setSending] = useState(false);

  const targetKey = open && target?.workspaceUserId && target?.taskId
    ? `${target.workspaceUserId}:${target.taskId}`
    : "";
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;

  const loadDetail = useCallback(() => {
    setCommentText("");
    setNewCheckText("");
    setNewPlanText("");
    setShowLinkForm(false);
    setNewLinkTitle("");
    setNewLinkUrl("");
    setMetaDraft(null);
    setEditingMeta(false);
    setConflictTask(null);
    setPlanDay(target?.day || todayKey);

    if (!open || !target?.workspaceUserId || !target?.taskId) {
      setDetail(null);
      setError("");
      setLoading(false);
      return () => {};
    }
    let active = true;
    const reqKey = `${target.workspaceUserId}:${target.taskId}`;
    setLoading(true);
    setError("");
    getCollabItem({
      workspaceUserId: target.workspaceUserId,
      taskId: target.taskId,
      day: target.day || undefined
    })
      .then((res) => {
        if (!active || targetKeyRef.current !== reqKey) return;
        if (!res?.task) {
          setDetail(null);
          setError("未找到该协同任务详情，可能已被删除或无权访问");
          return;
        }
        setDetail(res);
        setBlockerInput(res?.task?.blockerReason || "");
        setEditingMeta(false);
      })
      .catch((err) => {
        if (active && targetKeyRef.current === reqKey) {
          setDetail(null);
          setError(err?.message || "无法加载该协同任务详情");
        }
      })
      .finally(() => {
        if (active && targetKeyRef.current === reqKey) setLoading(false);
      });
    return () => { active = false; };
  }, [open, target?.workspaceUserId, target?.taskId, target?.day, todayKey]);

  useEffect(() => loadDetail(), [loadDetail]);

  const task = detail?.task;
  const owner = detail?.workspaceUser;
  const canCoEdit = Boolean(detail?.canCoEdit && !detail?.archived && task && owner);
  const coEditBlocked = savingTask || Boolean(conflictTask);
  const project = task?.projectId ? projects.find((p) => Number(p.id) === Number(task.projectId)) : null;
  const notification = target?.notification;
  const isOwnTask = Boolean(owner && currentUser && Number(owner.id) === Number(currentUser.id));

  const mentionedDraftUsers = useMemo(
    () => findMentionedUsers(metaDraft?.participants || "", mentionUsers),
    [metaDraft?.participants, mentionUsers]
  );

  async function applyPatch(patch, successMessage) {
    if (!canCoEdit || coEditBlocked) return false;
    const reqKey = targetKeyRef.current;
    setSavingTask(true);
    setConflictTask(null);
    try {
      const res = await patchCollabTask(owner.id, task.id, patch, task.version ?? null);
      if (targetKeyRef.current !== reqKey) return false;
      setDetail((prev) => (prev ? { ...prev, task: res.task } : prev));
      setBlockerInput(res.task?.blockerReason || "");
      onTaskMutated?.({ workspaceUserId: owner.id, task: res.task });
      if (successMessage) onToast?.(successMessage);
      return true;
    } catch (err) {
      if (targetKeyRef.current !== reqKey) return false;
      if (err?.status === 409 && err?.payload?.latestTask) {
        setConflictTask(err.payload.latestTask);
        onToast?.("其他成员刚刚更新了该任务，请先加载最新版本", "warning");
      } else {
        onToast?.(err?.message || "保存修改失败", "error");
      }
      return false;
    } finally {
      if (targetKeyRef.current === reqKey) setSavingTask(false);
    }
  }

  function openMetaEditor() {
    if (!task || coEditBlocked) return;
    setMetaDraft({
      name: task.name || "",
      responsible: task.responsible || "",
      participants: task.participants || "",
      description: task.description || "",
      deadlineMode: task.deadlineMode || "none",
      deadlineDate: task.deadlineDate || "",
      deadlineText: task.deadlineText || ""
    });
    setEditingMeta(true);
  }

  async function handleSaveMeta(event) {
    event.preventDefault();
    if (!metaDraft?.name?.trim()) return;
    let deadlineMode = metaDraft.deadlineMode || "none";
    let deadlineDate = metaDraft.deadlineDate || "";
    let deadlineText = String(metaDraft.deadlineText || "").trim();
    if (deadlineMode === "date" && !deadlineDate) deadlineMode = "none";
    if (deadlineMode === "text" && !deadlineText) deadlineMode = "none";
    if (deadlineMode === "none") {
      deadlineDate = "";
      deadlineText = "";
    }
    const ok = await applyPatch({
      ...metaDraft,
      name: metaDraft.name.trim(),
      deadlineMode,
      deadlineDate,
      deadlineText
    }, "任务属性已协同更新");
    if (ok) setEditingMeta(false);
  }

  async function handleToggleChecklist(itemId) {
    if (!canCoEdit || coEditBlocked) return;
    const next = (task.checklist || []).map((c) => (c.id === itemId ? { ...c, done: !c.done } : c));
    await applyPatch({ checklist: next });
  }

  async function handleRemoveChecklist(itemId) {
    if (!canCoEdit || coEditBlocked) return;
    const next = (task.checklist || []).filter((c) => c.id !== itemId);
    await applyPatch({ checklist: next }, "已移除子任务");
  }

  async function handleAddChecklist(event) {
    event?.preventDefault();
    const text = newCheckText.trim();
    if (!text || !canCoEdit || coEditBlocked) return;
    const next = [...(task.checklist || []), { id: genId(), text, done: false }];
    const ok = await applyPatch({ checklist: next }, "已添加子任务");
    if (ok) setNewCheckText("");
  }

  async function handleAddLink(event) {
    event?.preventDefault();
    if (!canCoEdit || coEditBlocked) return;
    const safeUrl = safeExternalUrl(newLinkUrl);
    if (!safeUrl) {
      onToast?.("仅支持 http:// 或 https:// 链接地址", "warning");
      return;
    }
    const next = [...(task.links || []), { id: genId(), title: newLinkTitle.trim() || safeUrl, url: safeUrl }];
    const ok = await applyPatch({ links: next }, "已添加关联链接");
    if (ok) {
      setNewLinkTitle("");
      setNewLinkUrl("");
      setShowLinkForm(false);
    }
  }

  async function handleRemoveLink(linkId) {
    if (!canCoEdit || coEditBlocked) return;
    const next = (task.links || []).filter((l) => l.id !== linkId);
    await applyPatch({ links: next }, "已移除关联链接");
  }

  async function handleTogglePlanItem(day, rawIdx) {
    if (!canCoEdit || coEditBlocked) return;
    const reqKey = targetKeyRef.current;
    const items = getCellItems(task, day, { includeCanceled: true }) || [];
    if (rawIdx < 0 || rawIdx >= items.length) return;
    const nextItems = items.map((it, i) => {
      if (i !== rawIdx) return it;
      const nextDone = !(it.done || it.status === "done");
      return {
        ...it,
        done: nextDone,
        status: nextDone ? "done" : "pending",
        handledAt: new Date().toISOString()
      };
    });
    setSavingTask(true);
    setConflictTask(null);
    try {
      const res = await saveCollabTaskPlans(owner.id, task.id, day, nextItems, task.version ?? null);
      if (targetKeyRef.current !== reqKey) return;
      setDetail((prev) => (prev ? { ...prev, task: res.task } : prev));
      onTaskMutated?.({ workspaceUserId: owner.id, task: res.task });
    } catch (err) {
      if (targetKeyRef.current !== reqKey) return;
      if (err?.status === 409 && err?.payload?.latestTask) {
        setConflictTask(err.payload.latestTask);
        onToast?.("其他成员刚刚更新了该任务，请先加载最新版本", "warning");
      } else {
        onToast?.(err?.message || "更新排期状态失败", "error");
      }
    } finally {
      if (targetKeyRef.current === reqKey) setSavingTask(false);
    }
  }

  async function handleAddTodayPlan(event) {
    event.preventDefault();
    const title = newPlanText.trim();
    if (!title || !canCoEdit || coEditBlocked) return;
    const reqKey = targetKeyRef.current;
    const targetDay = isValidDayKey(planDay) ? planDay : (target?.day || todayKey);
    const existing = getCellItems(task, targetDay, { includeCanceled: true }) || [];
    const nextItems = [...existing, { title, content: "", done: false, status: "pending" }];
    setSavingTask(true);
    setConflictTask(null);
    try {
      const res = await saveCollabTaskPlans(owner.id, task.id, targetDay, nextItems, task.version ?? null);
      if (targetKeyRef.current !== reqKey) return;
      setDetail((prev) => (prev ? { ...prev, task: res.task } : prev));
      setNewPlanText("");
      onTaskMutated?.({ workspaceUserId: owner.id, task: res.task });
      onToast?.(`已协同排入 ${targetDay}`);
    } catch (err) {
      if (targetKeyRef.current !== reqKey) return;
      if (err?.status === 409 && err?.payload?.latestTask) {
        setConflictTask(err.payload.latestTask);
        onToast?.("其他成员刚刚更新了该任务，请先加载最新版本", "warning");
      } else {
        onToast?.(err?.message || "添加排期失败", "error");
      }
    } finally {
      if (targetKeyRef.current === reqKey) setSavingTask(false);
    }
  }

  async function handleSendComment(event) {
    event?.preventDefault();
    const content = commentText.trim();
    if (!content || !detail || sending) return;
    const reqKey = targetKeyRef.current;
    setSending(true);
    try {
      const created = await addTaskComment(detail.workspaceUser.id, detail.task.id, content);
      if (targetKeyRef.current !== reqKey) return;
      setDetail((prev) => (prev ? { ...prev, comments: [...(prev.comments || []), created] } : prev));
      setCommentText("");
      onToast?.("评论已发送");
    } catch (err) {
      if (targetKeyRef.current === reqKey) {
        onToast?.(err?.message || "评论发送失败", "error");
      }
    } finally {
      if (targetKeyRef.current === reqKey) setSending(false);
    }
  }

  const planDays = useMemo(() => {
    if (!task) return [];
    return Object.keys(task.dailyActions || {})
      .map((day) => {
        const rawItems = getCellItems(task, day, { includeCanceled: true }) || [];
        const visibleItems = rawItems
          .map((item, rawIndex) => ({ item, rawIndex }))
          .filter(({ item }) => item.status !== "canceled");
        return [day, visibleItems];
      })
      .filter(([, items]) => items.length > 0)
      .sort(([a], [b]) => b.localeCompare(a))
      .slice(0, 8);
  }, [task]);

  const checklist = Array.isArray(task?.checklist) ? task.checklist : [];
  const links = Array.isArray(task?.links) ? task.links : [];

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={task ? task.name : "协同任务详情"}
      subtitle={
        owner
          ? `归属 ${owner.displayName || owner.username}${owner.departmentName ? `（${owner.departmentName}）` : ""}${task?.version ? ` · v${task.version}` : ""}${task?.updatedByName ? ` · 最近编辑：${task.updatedByName}` : ""}`
          : "跨工作台协同视图"
      }
      width={520}
      footer={task ? (
        <>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {!isOwnTask ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => onClaimToMyToday?.({ task, owner, day: target?.day })}
              >
                <Icon.Plus size={14} /> 认领到我的今日排期
              </button>
            ) : null}
            {notification && !notification.completedAt ? (
              <button
                type="button"
                className="btn btn-success btn-sm"
                onClick={async () => {
                  await onCompleteNotification?.(notification);
                  onClose?.();
                }}
              >
                <Icon.CheckCircle size={14} /> 标记完成并回执
              </button>
            ) : null}
            {detail?.canEditWorkspace && !detail?.archived ? (
              <button
                type="button"
                className="btn btn-success btn-sm"
                disabled={coEditBlocked}
                onClick={async () => {
                  const ok = await applyPatch({ isArchived: true, status: "已完成" }, "任务已完结归档");
                  if (ok) onClose?.();
                }}
              >
                <Icon.Archive size={13} /> 完结归档
              </button>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {isOwnTask && !detail?.archived && onOpenFullEdit ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onOpenFullEdit(task)}
              >
                <Icon.Edit size={13} /> 完整编辑 / AI 拆解
              </button>
            ) : detail?.canEditWorkspace ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onOpenOwnerWorkspace?.(owner, task, target?.day)}
              >
                进入工作台 <Icon.ArrowRight size={13} />
              </button>
            ) : (
              <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>关闭</button>
            )}
          </div>
        </>
      ) : (
        error && notification && !notification.completedAt ? (
          <>
            <button
              type="button"
              className="btn btn-success btn-sm"
              onClick={async () => {
                await onCompleteNotification?.(notification);
                onClose?.();
              }}
            >
              <Icon.CheckCircle size={14} /> 标记此通知已完成
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>关闭</button>
          </>
        ) : null
      )}
    >
      {loading ? (
        <div style={{ padding: "36px 0", textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
          正在加载协同任务详情…
        </div>
      ) : error ? (
        <div className="blocker-box">
          <div className="blocker-box-title"><Icon.Alert size={14} /> 无法打开该任务</div>
          <div className="blocker-box-reason">{error}</div>
        </div>
      ) : task ? (
        <>
          {/* Conflict Recovery Banner */}
          {conflictTask ? (
            <div className="blocker-box" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <div>
                <div className="blocker-box-title"><Icon.Alert size={14} /> 检测到多人并发更新（v{conflictTask.version}）</div>
                <div className="blocker-box-reason">
                  {conflictTask.updatedByName ? `${conflictTask.updatedByName} 刚更新了此任务，` : ""}为避免覆盖他人修改，请先加载最新版本。
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ flexShrink: 0 }}
                onClick={() => {
                  setDetail((prev) => (prev ? { ...prev, task: conflictTask } : prev));
                  setBlockerInput(conflictTask.blockerReason || "");
                  setConflictTask(null);
                  onToast?.(editingMeta ? "已加载最新版本，可核对草稿后重新提交" : "已同步最新版本");
                }}
              >
                加载最新
              </button>
            </div>
          ) : null}

          {/* Meta Badges & Quick Co-Edit Bar */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12, alignItems: "center" }}>
            {canCoEdit ? (
              <span className="badge badge-active"><Icon.Users size={11} /> 多人共编</span>
            ) : (
              <span className="badge badge-neutral">只读协同</span>
            )}
            {!canCoEdit ? <PriorityBadge priority={task.priority} /> : null}
            {!canCoEdit ? <StatusBadge status={detail.archived ? "已完成" : task.status} /> : null}
            {task.category ? <span className="badge badge-neutral">{task.category}</span> : null}
            {project ? (
              <span className="badge-project">
                <span className="pill-dot" style={{ background: project.color }} />
                {project.name}
              </span>
            ) : null}
            {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={11} /> 阻塞中</span> : null}
            <DeadlineChip task={task} todayKey={todayKey} />
            {canCoEdit && !editingMeta ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={coEditBlocked}
                style={{ marginLeft: "auto", height: 24, padding: "0 8px", fontSize: 11.5 }}
                onClick={openMetaEditor}
              >
                <Icon.Edit size={12} /> 编辑属性
              </button>
            ) : null}
          </div>

          {/* Quick Interactive Status / Priority / Blocker Co-Edit Controls */}
          {canCoEdit ? (
            <div className="coedit-quick-bar">
              <div style={{ flex: 1, minWidth: 110 }}>
                <div className="coedit-mini-label">任务状态</div>
                <CustomSelect
                  variant="sm"
                  value={task.status}
                  disabled={coEditBlocked}
                  options={STATUS_OPTIONS}
                  onChange={(val) => applyPatch({
                    status: val,
                    ...(val === "已完成" ? { blocked: false, blockerReason: "" } : {})
                  }, `状态已更新为「${val}」`)}
                  ariaLabel="协同修改任务状态"
                />
              </div>
              <div style={{ flex: 1, minWidth: 96 }}>
                <div className="coedit-mini-label">优先级</div>
                <CustomSelect
                  variant="sm"
                  value={task.priority}
                  disabled={coEditBlocked}
                  options={PRIORITY_OPTIONS.map((p) => ({ value: p, label: `${p}优先级` }))}
                  onChange={(val) => applyPatch({ priority: val }, `优先级已改为「${val}」`)}
                  ariaLabel="协同修改优先级"
                />
              </div>
              <div style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end", gap: 4 }}>
                <div className="coedit-mini-label">阻塞状态</div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, height: 30 }}>
                  <Switch
                    checked={Boolean(task.blocked)}
                    disabled={coEditBlocked || task.status === "已完成"}
                    onChange={(val) => applyPatch({ blocked: val, blockerReason: val ? blockerInput : "" }, val ? "已标记任务阻塞" : "已解除阻塞")}
                    ariaLabel="切换阻塞状态"
                  />
                  <span style={{ fontSize: 12, color: task.blocked ? "var(--danger-text)" : "var(--ink-muted)", fontWeight: 600 }}>
                    {task.blocked ? "阻塞中" : "正常"}
                  </span>
                </div>
              </div>
            </div>
          ) : null}

          {/* Blocker Box (Editable for Co-Editors) */}
          {task.blocked ? (
            <div className="blocker-box">
              <div className="blocker-box-title"><Icon.AlertOctagon size={14} /> 当前任务存在阻塞</div>
              {canCoEdit ? (
                <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                  <input
                    className="field-input"
                    disabled={coEditBlocked}
                    style={{ height: 30, fontSize: 12.5, borderColor: "var(--danger)" }}
                    value={blockerInput}
                    onChange={(e) => setBlockerInput(e.target.value)}
                    placeholder="填写卡点或需要谁协助疏通…"
                  />
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={coEditBlocked || blockerInput === (task.blockerReason || "")}
                    onClick={() => applyPatch({ blocked: true, blockerReason: blockerInput }, "阻塞说明已更新")}
                  >
                    保存
                  </button>
                </div>
              ) : (
                <div className="blocker-box-reason">{task.blockerReason || "负责人已标记阻塞，可在下方评论区协调处理。"}</div>
              )}
            </div>
          ) : null}

          {/* Full Inline Metadata Co-Editor */}
          {editingMeta && metaDraft ? (
            <form className="coedit-form-card" onSubmit={handleSaveMeta}>
              <div className="field">
                <span className="field-label">任务名称</span>
                <input
                  className="field-input"
                  value={metaDraft.name}
                  onChange={(e) => setMetaDraft((d) => ({ ...d, name: e.target.value }))}
                />
              </div>
              <div className="field">
                <span className="field-label">负责人</span>
                <MentionInput
                  className="field-input"
                  users={mentionUsers}
                  currentUser={currentUser}
                  value={metaDraft.responsible}
                  onChange={(val) => setMetaDraft((d) => ({ ...d, responsible: val }))}
                />
              </div>
              <div className="field">
                <span className="field-label">截止时间</span>
                <div className="segmented full" style={{ marginBottom: metaDraft.deadlineMode !== "none" ? 6 : 0 }}>
                  {[
                    { key: "none", label: "不设截止" },
                    { key: "date", label: "指定日期" },
                    { key: "text", label: "文字说明" }
                  ].map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      className={`segmented-item ${metaDraft.deadlineMode === opt.key ? "active" : ""}`}
                      onClick={() => setMetaDraft((d) => ({
                        ...d,
                        deadlineMode: opt.key,
                        deadlineDate: opt.key === "date" ? d.deadlineDate : "",
                        deadlineText: opt.key === "text" ? d.deadlineText : ""
                      }))}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                {metaDraft.deadlineMode === "date" ? (
                  <CustomDatePicker
                    value={metaDraft.deadlineDate}
                    onChange={(val) => setMetaDraft((d) => ({
                      ...d,
                      deadlineMode: val ? "date" : "none",
                      deadlineDate: val || "",
                      deadlineText: ""
                    }))}
                    placeholder="选择截止日期"
                    clearable
                    ariaLabel="协同修改截止日期"
                  />
                ) : null}
                {metaDraft.deadlineMode === "text" ? (
                  <input
                    className="field-input"
                    value={metaDraft.deadlineText}
                    onChange={(e) => setMetaDraft((d) => ({ ...d, deadlineText: e.target.value }))}
                    placeholder="如：本周五、持续推进"
                  />
                ) : null}
              </div>
              <div className="field">
                <span className="field-label">协作者</span>
                <MentionInput
                  className="field-input"
                  users={mentionUsers}
                  currentUser={currentUser}
                  value={metaDraft.participants}
                  onChange={(val) => setMetaDraft((d) => ({ ...d, participants: val }))}
                  placeholder="打 @ 选择同事"
                />
                <MentionPicker
                  users={mentionUsers}
                  mentionedUsers={mentionedDraftUsers}
                  currentUser={currentUser}
                  triggerLabel="选择协作者"
                  onAdd={(u) => setMetaDraft((d) => ({ ...d, participants: appendUserMention(d.participants, u, mentionUsers) }))}
                  onRemove={(u) => setMetaDraft((d) => ({ ...d, participants: removeUserMention(d.participants, u, mentionUsers) }))}
                />
              </div>
              <div className="field">
                <span className="field-label">任务背景 / 说明</span>
                <MentionInput
                  as="textarea"
                  rows={3}
                  className="field-textarea"
                  users={mentionUsers}
                  currentUser={currentUser}
                  value={metaDraft.description}
                  onChange={(val) => setMetaDraft((d) => ({ ...d, description: val }))}
                />
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditingMeta(false)}>取消</button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={coEditBlocked || !metaDraft.name.trim()}>
                  <Icon.Check size={13} /> {savingTask ? "保存中…" : "保存协同修改"}
                </button>
              </div>
            </form>
          ) : (
            <>
              {(task.responsible || task.participants) ? (
                <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", marginBottom: 12, display: "flex", gap: 14, flexWrap: "wrap" }}>
                  {task.responsible ? <span><strong>负责人：</strong>{task.responsible}</span> : null}
                  {task.participants ? <span><strong>协作者：</strong>{task.participants}</span> : null}
                </div>
              ) : null}

              {task.description ? (
                <div style={{ padding: "10px 12px", borderRadius: 10, background: "var(--surface-subtle)", border: "1px solid var(--border-subtle)", fontSize: 13, color: "var(--ink-primary)", whiteSpace: "pre-wrap", lineHeight: 1.6, marginBottom: 12 }}>
                  {task.description}
                </div>
              ) : null}
            </>
          )}

          {/* Checklist (Interactive when canCoEdit!) */}
          {(checklist.length > 0 || canCoEdit) ? (
            <div className="drawer-section" style={{ marginTop: 12 }}>
              <div className="drawer-section-head">
                <span className="drawer-section-title">
                  <Icon.CheckSquare size={14} /> 交付检查点 ({checklist.filter((c) => c.done).length}/{checklist.length})
                </span>
                {canCoEdit ? <span style={{ fontSize: 11, color: "var(--ink-muted)" }}>点击直接勾选</span> : null}
              </div>
              {checklist.map((item) => (
                <div key={item.id} className="checklist-row">
                  {canCoEdit ? (
                    <button
                      type="button"
                      className={`check-circle sm ${item.done ? "done" : ""}`}
                      disabled={coEditBlocked}
                      aria-label={item.done ? "取消完成" : "完成子任务"}
                      onClick={() => handleToggleChecklist(item.id)}
                    >
                      {item.done ? <Icon.Check size={10} strokeWidth={2.8} /> : null}
                    </button>
                  ) : (
                    <span style={{ color: item.done ? "var(--success)" : "var(--ink-muted)", fontWeight: 700 }}>
                      {item.done ? "✓" : "○"}
                    </span>
                  )}
                  <span className={`checklist-text ${item.done ? "done" : ""}`}>{item.text}</span>
                  {canCoEdit ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      disabled={coEditBlocked}
                      aria-label="移除子任务"
                      onClick={() => handleRemoveChecklist(item.id)}
                    >
                      <Icon.X size={12} />
                    </button>
                  ) : null}
                </div>
              ))}
              {canCoEdit ? (
                <form onSubmit={handleAddChecklist} style={{ display: "flex", gap: 6, marginTop: 6 }}>
                  <input
                    className="field-input"
                    disabled={coEditBlocked}
                    style={{ height: 30, fontSize: 12.5 }}
                    value={newCheckText}
                    onChange={(e) => setNewCheckText(e.target.value)}
                    placeholder="协同新增一条子步骤，回车添加…"
                  />
                  <button type="submit" className="btn btn-secondary btn-sm" disabled={!newCheckText.trim() || coEditBlocked}>
                    <Icon.Plus size={12} /> 添加
                  </button>
                </form>
              ) : null}
            </div>
          ) : null}

          {/* Links */}
          {(links.length > 0 || canCoEdit) ? (
            <div className="drawer-section" style={{ marginTop: 12 }}>
              <div className="drawer-section-head">
                <span className="drawer-section-title"><Icon.Link size={14} /> 关联链接与交付物 ({links.length})</span>
                {canCoEdit ? (
                  <button type="button" className="btn btn-ghost btn-sm" disabled={coEditBlocked} onClick={() => setShowLinkForm((v) => !v)}>
                    <Icon.Plus size={12} /> 添加链接
                  </button>
                ) : null}
              </div>
              {links.map((lk) => {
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
                    {canCoEdit ? (
                      <button type="button" className="btn btn-ghost btn-icon btn-sm" disabled={coEditBlocked} aria-label="移除链接" onClick={() => handleRemoveLink(lk.id)}>
                        <Icon.X size={12} />
                      </button>
                    ) : null}
                  </div>
                );
              })}
              {canCoEdit && showLinkForm ? (
                <form onSubmit={handleAddLink} style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6, padding: 10, borderRadius: 8, background: "var(--surface-subtle)", border: "1px solid var(--border)" }}>
                  <input className="field-input" style={{ height: 30, fontSize: 12.5 }} value={newLinkTitle} onChange={(e) => setNewLinkTitle(e.target.value)} placeholder="链接标题（可选）" />
                  <input className="field-input" style={{ height: 30, fontSize: 12.5 }} value={newLinkUrl} onChange={(e) => setNewLinkUrl(e.target.value)} placeholder="https://..." />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowLinkForm(false)}>取消</button>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={!newLinkUrl.trim() || coEditBlocked}>确认添加</button>
                  </div>
                </form>
              ) : null}
            </div>
          ) : null}

          {/* Related Daily Plans (Interactive Co-Edit for Project Members) */}
          {(planDays.length > 0 || canCoEdit) ? (
            <div className="drawer-section">
              <div className="drawer-section-head">
                <span className="drawer-section-title"><Icon.Calendar size={14} /> 近期每日计划</span>
                {canCoEdit ? <span style={{ fontSize: 11, color: "var(--ink-muted)" }}>可直接勾选完成或追加</span> : null}
              </div>
              {planDays.map(([day, entries]) => (
                <div
                  key={day}
                  style={{
                    padding: "8px 10px",
                    borderRadius: 8,
                    border: day === target?.day ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                    background: day === target?.day ? "var(--accent-soft)" : "var(--surface-subtle)",
                    marginBottom: 8
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-primary)", marginBottom: 4 }} className="tabular">
                    {day}（{formatDateInput(day)}）{day === target?.day ? " · 提及日期" : ""}
                  </div>
                  {entries.map(({ item, rawIndex }) => (
                    <div key={`${day}-${rawIndex}`} style={{ display: "flex", alignItems: "flex-start", gap: 7, fontSize: 12.5, padding: "3px 0" }}>
                      {canCoEdit ? (
                        <button
                          type="button"
                          className={`check-circle sm ${item.done ? "done" : ""}`}
                          style={{ marginTop: 2 }}
                          disabled={coEditBlocked}
                          aria-label={item.done ? "取消完成" : "标记完成"}
                          onClick={() => handleTogglePlanItem(day, rawIndex)}
                        >
                          {item.done ? <Icon.Check size={10} strokeWidth={2.8} /> : null}
                        </button>
                      ) : (
                        <span style={{ color: item.done ? "var(--success)" : "var(--ink-muted)" }}>{item.done ? "✓" : "·"}</span>
                      )}
                      <span style={{ color: item.done ? "var(--ink-muted)" : "var(--ink-primary)", textDecoration: item.done ? "line-through" : "none" }}>
                        {item.title || item.content}
                        {item.title && item.content ? <span style={{ color: "var(--ink-muted)" }}> — {item.content}</span> : null}
                      </span>
                    </div>
                  ))}
                </div>
              ))}
              {canCoEdit ? (
                <form onSubmit={handleAddTodayPlan} style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <CustomDatePicker
                      variant="sm"
                      disabled={coEditBlocked}
                      value={planDay}
                      onChange={(val) => setPlanDay(val || todayKey)}
                      style={{ width: 152, flexShrink: 0 }}
                      ariaLabel="协同排期日期"
                    />
                    <MentionInput
                      className="field-input"
                      disabled={coEditBlocked}
                      style={{ height: 30, fontSize: 12.5 }}
                      users={mentionUsers}
                      currentUser={currentUser}
                      value={newPlanText}
                      onChange={setNewPlanText}
                      placeholder="追加推进计划（可打 @ 提及同事）…"
                    />
                    <button type="submit" className="btn btn-secondary btn-sm" disabled={!newPlanText.trim() || coEditBlocked}>
                      <Icon.Plus size={12} /> 排入
                    </button>
                  </div>
                </form>
              ) : null}
            </div>
          ) : null}

          {/* Comments Thread */}
          <div className="drawer-section">
            <div className="drawer-section-head">
              <span className="drawer-section-title">
                <Icon.MessageSquare size={14} /> 协作评论 ({detail.comments?.length || 0})
              </span>
            </div>

            {!detail.comments?.length ? (
              <div style={{ fontSize: 12.5, color: "var(--ink-muted)", padding: "8px 0 12px" }}>
                还没有评论，输入进展或 @同事 发起讨论。
              </div>
            ) : detail.comments.map((c) => (
              <div key={c.id} className="comment-item">
                <div className="comment-head">
                  <div className="comment-author">
                    <Avatar name={c.author.displayName || c.author.username} seed={c.author.username} size={22} />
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

            <form onSubmit={handleSendComment} style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "flex-end" }}>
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
                    handleSendComment();
                  }
                }}
                placeholder="写下进展、反馈或卡点，输入 @ 提及同事（Ctrl+Enter 发送）…"
              />
              <button type="submit" className="btn btn-primary" disabled={!commentText.trim() || sending}>
                <Icon.Send size={14} /> {sending ? "发送中" : "发送"}
              </button>
            </form>
          </div>
        </>
      ) : null}
    </Drawer>
  );
}
