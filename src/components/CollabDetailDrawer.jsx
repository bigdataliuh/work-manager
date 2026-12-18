import React, { useEffect, useState } from "react";
import { formatDateInput, getCellItems } from "../data.js";
import { addTaskComment, getCollabItem } from "../sync.js";
import { Icon } from "./Icons.jsx";
import { MentionInput } from "./MentionInput.jsx";
import { Avatar, DeadlineChip, Drawer, PriorityBadge, StatusBadge } from "./UI.jsx";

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
  onToast
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState(null);
  const [commentText, setCommentText] = useState("");
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!open || !target?.workspaceUserId || !target?.taskId) {
      setDetail(null);
      setError("");
      return;
    }
    let active = true;
    setLoading(true);
    setError("");
    getCollabItem({
      workspaceUserId: target.workspaceUserId,
      taskId: target.taskId,
      day: target.day || undefined
    })
      .then((res) => {
        if (active) setDetail(res);
      })
      .catch((err) => {
        if (active) setError(err?.message || "无法加载该协同任务详情");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [open, target?.workspaceUserId, target?.taskId, target?.day]);

  async function handleSendComment(event) {
    event.preventDefault();
    const content = commentText.trim();
    if (!content || !detail || sending) return;
    setSending(true);
    try {
      const created = await addTaskComment(detail.workspaceUser.id, detail.task.id, content);
      setDetail((prev) => (prev ? { ...prev, comments: [...(prev.comments || []), created] } : prev));
      setCommentText("");
      onToast?.("评论已发送");
    } catch (err) {
      onToast?.(err?.message || "评论发送失败", "error");
    } finally {
      setSending(false);
    }
  }

  const task = detail?.task;
  const owner = detail?.workspaceUser;
  const project = task?.projectId ? projects.find((p) => Number(p.id) === Number(task.projectId)) : null;
  const notification = target?.notification;

  const planDays = task
    ? Object.keys(task.dailyActions || {})
        .map((day) => [day, getCellItems(task, day, { includeCanceled: false })])
        .filter(([, items]) => items?.length)
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, 8)
    : [];

  const checklist = Array.isArray(task?.checklist) ? task.checklist : [];
  const links = Array.isArray(task?.links) ? task.links : [];

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={task ? task.name : "协同任务详情"}
      subtitle={
        owner
          ? `来自 ${owner.displayName || owner.username}${owner.departmentName ? `（${owner.departmentName}）` : ""} 的工作台`
          : "跨工作台协同视图"
      }
      width={500}
      footer={task ? (
        <>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => onClaimToMyToday?.({ task, owner, day: target?.day })}
            >
              <Icon.Plus size={14} /> 认领到我的今日排期
            </button>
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
          </div>
          {detail?.canEditWorkspace ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onOpenOwnerWorkspace?.(owner, task, target?.day)}
            >
              进入工作台编辑 <Icon.ArrowRight size={13} />
            </button>
          ) : (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>关闭</button>
          )}
        </>
      ) : null}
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
          {/* Meta Badges */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12, alignItems: "center" }}>
            <PriorityBadge priority={task.priority} />
            <StatusBadge status={detail.archived ? "已完成" : task.status} />
            {task.category ? <span className="badge badge-neutral">{task.category}</span> : null}
            {project ? (
              <span className="badge-project">
                <span className="pill-dot" style={{ background: project.color }} />
                {project.name}
              </span>
            ) : null}
            {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={11} /> 阻塞中</span> : null}
            <DeadlineChip task={task} todayKey={todayKey} />
          </div>

          {task.blocked ? (
            <div className="blocker-box">
              <div className="blocker-box-title"><Icon.AlertOctagon size={14} /> 当前任务存在阻塞</div>
              <div className="blocker-box-reason">{task.blockerReason || "负责人已标记阻塞，可在下方评论区协调处理。"}</div>
            </div>
          ) : null}

          {(task.responsible || task.participants) ? (
            <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", marginBottom: 12, display: "flex", gap: 14, flexWrap: "wrap" }}>
              {task.responsible ? <span><strong>负责人：</strong>{task.responsible}</span> : null}
              {task.participants ? <span><strong>参与人：</strong>{task.participants}</span> : null}
            </div>
          ) : null}

          {task.description ? (
            <div style={{ padding: "10px 12px", borderRadius: 10, background: "var(--surface-subtle)", border: "1px solid var(--border-subtle)", fontSize: 13, color: "var(--ink-primary)", whiteSpace: "pre-wrap", lineHeight: 1.6, marginBottom: 12 }}>
              {task.description}
            </div>
          ) : null}

          {/* Checklist */}
          {checklist.length > 0 ? (
            <div className="drawer-section" style={{ marginTop: 12 }}>
              <div className="drawer-section-head">
                <span className="drawer-section-title">
                  <Icon.CheckSquare size={14} /> 子任务清单 ({checklist.filter((c) => c.done).length}/{checklist.length})
                </span>
              </div>
              {checklist.map((item) => (
                <div key={item.id} className="checklist-row">
                  <span style={{ color: item.done ? "var(--success)" : "var(--ink-muted)", fontWeight: 700 }}>
                    {item.done ? "✓" : "○"}
                  </span>
                  <span className={`checklist-text ${item.done ? "done" : ""}`}>{item.text}</span>
                </div>
              ))}
            </div>
          ) : null}

          {/* Links */}
          {links.length > 0 ? (
            <div className="drawer-section" style={{ marginTop: 12 }}>
              <div className="drawer-section-head">
                <span className="drawer-section-title"><Icon.Link size={14} /> 关联链接与交付物</span>
              </div>
              {links.map((lk) => (
                <div key={lk.id} className="link-chip-row">
                  <a
                    className="link-chip-anchor"
                    href={/^https?:\/\//i.test(lk.url) ? lk.url : `https://${lk.url}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Icon.ExternalLink size={13} />
                    <span>{lk.title || lk.url}</span>
                  </a>
                </div>
              ))}
            </div>
          ) : null}

          {/* Related Daily Plans */}
          {planDays.length > 0 ? (
            <div className="drawer-section">
              <div className="drawer-section-head">
                <span className="drawer-section-title"><Icon.Calendar size={14} /> 近期每日计划</span>
              </div>
              {planDays.map(([day, items]) => (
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
                  {items.map((item, idx) => (
                    <div key={`${day}-${idx}`} style={{ fontSize: 12.5, padding: "2px 0", color: item.done ? "var(--ink-muted)" : "var(--ink-primary)", textDecoration: item.done ? "line-through" : "none" }}>
                      {item.done ? "✓ " : "· "}{item.title || item.content}
                      {item.title && item.content ? <span style={{ color: "var(--ink-muted)" }}> — {item.content}</span> : null}
                    </div>
                  ))}
                </div>
              ))}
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
                placeholder="写下进展、反馈或卡点，输入 @ 可直接提及同事…"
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
