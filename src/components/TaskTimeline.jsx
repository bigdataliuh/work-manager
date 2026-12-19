import React, { useEffect, useMemo, useState } from "react";
import { Icon } from "./Icons.jsx";
import { MentionInput } from "./MentionInput.jsx";
import { Avatar } from "./UI.jsx";

const DEFAULT_VISIBLE_LIMIT = 12;

function formatTimelineTime(iso) {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function activityDotTone(actionType, summary = "") {
  switch (actionType) {
    case "blocker_changed":
      return summary.includes("解除") ? "success" : "danger";
    case "archived":
      return "success";
    case "status_changed":
      return summary.includes("「已完成」") ? "success" : "accent";
    case "deadline_changed":
    case "priority_changed":
      return "warning";
    case "assigned":
    case "created":
    case "collaborators_changed":
    case "assignee_changed":
      return "accent";
    case "plan_changed":
      return summary.startsWith("完成了") ? "success" : "muted";
    default:
      return "muted";
  }
}

export function TaskTimeline({
  taskKey = "",
  comments = [],
  activities = [],
  mentionUsers = [],
  currentUser = null,
  commentText = "",
  onCommentTextChange,
  onSubmitComment,
  sending = false,
  placeholder = "补充进展或 @同事 协同处理（Ctrl+Enter 发送）…",
  emptyHint = "暂无动态或评论。在下方输入 @ 可直接提及同事并推送提醒。",
  avatarSize = 20,
  compactSubmit = true
}) {
  const [filterMode, setFilterMode] = useState("all"); // "all" | "comments"
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setFilterMode("all");
    setExpanded(false);
  }, [taskKey]);

  const safeComments = useMemo(() => (Array.isArray(comments) ? comments : []), [comments]);
  const safeActivities = useMemo(() => (Array.isArray(activities) ? activities : []), [activities]);

  const mergedEntries = useMemo(() => {
    if (filterMode === "comments") {
      return safeComments.map((c) => ({
        kind: "comment",
        key: `c-${c.id}`,
        sortTs: c.createdAt ? new Date(c.createdAt).getTime() : 0,
        sortId: Number(c.id || 0),
        data: c
      }));
    }
    const list = [
      ...safeActivities.map((a) => ({
        kind: "activity",
        key: `a-${a.id}`,
        sortTs: a.createdAt ? new Date(a.createdAt).getTime() : 0,
        sortId: Number(a.id || 0),
        data: a
      })),
      ...safeComments.map((c) => ({
        kind: "comment",
        key: `c-${c.id}`,
        sortTs: c.createdAt ? new Date(c.createdAt).getTime() : 0,
        sortId: Number(c.id || 0),
        data: c
      }))
    ];
    list.sort((x, y) => {
      if (x.sortTs !== y.sortTs) return x.sortTs - y.sortTs;
      if (x.kind !== y.kind) return x.kind === "activity" ? -1 : 1;
      return x.sortId - y.sortId;
    });
    return list;
  }, [filterMode, safeActivities, safeComments]);

  const totalCount = safeComments.length + safeActivities.length;
  const hiddenCount = !expanded && mergedEntries.length > DEFAULT_VISIBLE_LIMIT
    ? mergedEntries.length - DEFAULT_VISIBLE_LIMIT
    : 0;
  const visibleEntries = hiddenCount > 0 ? mergedEntries.slice(hiddenCount) : mergedEntries;

  return (
    <div className="drawer-section">
      <div className="drawer-section-head">
        <span className="drawer-section-title">
          <Icon.MessageSquare size={14} /> 协作动态与评论 ({totalCount})
        </span>
        {safeActivities.length > 0 ? (
          <div className="timeline-filter" role="tablist" aria-label="动态筛选">
            <button
              type="button"
              role="tab"
              aria-selected={filterMode === "all"}
              className={`timeline-filter-btn ${filterMode === "all" ? "active" : ""}`}
              onClick={() => setFilterMode("all")}
            >
              全部 ({totalCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filterMode === "comments"}
              className={`timeline-filter-btn ${filterMode === "comments" ? "active" : ""}`}
              onClick={() => setFilterMode("comments")}
            >
              仅评论 ({safeComments.length})
            </button>
          </div>
        ) : null}
      </div>

      {hiddenCount > 0 ? (
        <button
          type="button"
          className="timeline-fold-btn"
          onClick={() => setExpanded(true)}
        >
          展开更早的 {hiddenCount} 条记录
        </button>
      ) : null}

      {!visibleEntries.length ? (
        <div style={{ fontSize: 12.5, color: "var(--ink-muted)", padding: "4px 0 10px" }}>
          {filterMode === "comments" ? "暂无人工评论，可在下方写下进展或 @同事 发起讨论。" : emptyHint}
        </div>
      ) : (
        <div className="timeline-stream">
          {visibleEntries.map((entry) => {
            if (entry.kind === "activity") {
              const a = entry.data;
              const actorName = a.actor?.displayName || a.actor?.username || "系统";
              const tone = activityDotTone(a.actionType, a.summary);
              return (
                <div key={entry.key} className="activity-item">
                  <span className={`activity-dot tone-${tone}`} aria-hidden="true" />
                  <div className="activity-text">
                    <strong className="activity-actor">{actorName}</strong>{" "}
                    <span>{a.summary}</span>
                  </div>
                  <time className="activity-time tabular">{formatTimelineTime(a.createdAt)}</time>
                </div>
              );
            }
            const c = entry.data;
            return (
              <div key={entry.key} className="comment-item">
                <div className="comment-head">
                  <div className="comment-author">
                    <Avatar name={c.author?.displayName || c.author?.username || "成员"} seed={c.author?.username || c.author?.displayName} size={avatarSize} />
                    <span>{c.author?.displayName || c.author?.username}</span>
                    {c.author?.departmentName ? <span className="mention-option-dept">{c.author.departmentName}</span> : null}
                  </div>
                  <time className="tabular" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                    {formatTimelineTime(c.createdAt)}
                  </time>
                </div>
                <div className="comment-body">{c.content}</div>
              </div>
            );
          })}
        </div>
      )}

      <form onSubmit={onSubmitComment} style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "flex-end" }}>
        <MentionInput
          as="textarea"
          rows={2}
          className="field-textarea"
          users={mentionUsers}
          currentUser={currentUser}
          value={commentText}
          onChange={onCommentTextChange}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              onSubmitComment?.();
            }
          }}
          placeholder={placeholder}
        />
        <button
          type="submit"
          className={compactSubmit ? "btn btn-primary btn-sm" : "btn btn-primary"}
          style={compactSubmit ? { height: 34 } : undefined}
          disabled={!commentText.trim() || sending}
        >
          <Icon.Send size={compactSubmit ? 13 : 14} /> {sending ? "发送中" : "发送"}
        </button>
      </form>
    </div>
  );
}
