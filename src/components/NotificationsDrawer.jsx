import React, { useMemo, useState } from "react";
import { Icon } from "./Icons.jsx";
import { Drawer, EmptyState } from "./UI.jsx";

export function NotificationsDrawer({
  open,
  notifications,
  unreadCount,
  hasMore = false,
  loadingMore = false,
  onClose,
  onMarkAllRead,
  onCompleteNotification,
  onJumpToNotification,
  onLoadMore
}) {
  const [tab, setTab] = useState("all"); // all | open | completed
  const [busyIds, setBusyIds] = useState(() => new Set());
  const [markingAll, setMarkingAll] = useState(false);

  const filtered = useMemo(() => {
    if (tab === "open") return notifications.filter((item) => !item.completedAt);
    if (tab === "completed") return notifications.filter((item) => Boolean(item.completedAt));
    return notifications;
  }, [notifications, tab]);

  async function handleMarkAllRead() {
    if (markingAll) return;
    setMarkingAll(true);
    try {
      await onMarkAllRead?.();
    } finally {
      setMarkingAll(false);
    }
  }

  async function handleComplete(item) {
    if (!item?.id || busyIds.has(item.id)) return;
    setBusyIds((prev) => new Set(prev).add(item.id));
    try {
      await onCompleteNotification?.(item);
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="通知中心"
      subtitle="点击任意 @ 提及、评论或回执可直接打开任务详情与评论区"
      headerExtra={unreadCount > 0 ? (
        <button type="button" className="btn btn-ghost btn-sm" disabled={markingAll} onClick={handleMarkAllRead}>
          {markingAll ? "处理中…" : "全部已读"}
        </button>
      ) : null}
    >
      <div className="segmented full" style={{ marginBottom: 14 }}>
        {[
          { key: "all", label: `全部 (${notifications.length})` },
          { key: "open", label: `待处理 (${notifications.filter((n) => !n.completedAt).length})` },
          { key: "completed", label: "已完成" }
        ].map((item) => (
          <button
            key={item.key}
            type="button"
            className={`segmented-item ${tab === item.key ? "active" : ""}`}
            onClick={() => setTab(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {!filtered.length ? (
        <EmptyState
          icon={<Icon.Bell size={22} />}
          title="没有通知"
          description={tab === "open" ? "所有 @ 提及都已经处理完毕。" : "当同事在任务或每日计划中 @ 你时，会出现在这里。"}
        />
      ) : (
        <>
          {filtered.map((item) => {
            const actor = item.actorUser?.displayName || item.actorUser?.username || "成员";
            const completer = item.completedByUser?.displayName || item.completedByUser?.username || "成员";
            const workspace = item.workspaceUser?.displayName || item.workspaceUser?.username || "";
            const sourceLabel = item.sourceType === "plan"
              ? "每日计划"
              : item.sourceType === "comment"
                ? "任务评论"
                : item.sourceType === "mention_done"
                  ? "完成回执"
                  : "任务";
            const meta = [
              sourceLabel,
              item.sourceMeta,
              workspace ? `${workspace} 的工作台` : ""
            ].filter(Boolean).join(" · ");

            const headline = item.sourceType === "mention_done"
              ? `${actor} 完成了你 @ 的事项`
              : item.completedAt
                ? `${completer} 标记已完成`
                : item.sourceType === "comment"
                  ? `${actor} 评论并提及了你`
                  : `${actor} 提到了你`;
            const isBusy = busyIds.has(item.id);

            return (
              <div
                key={item.id}
                className={`notif-item ${item.readAt ? "" : "unread"} ${item.completedAt ? "completed" : ""}`}
                role="button"
                tabIndex={0}
                onClick={() => onJumpToNotification?.(item)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onJumpToNotification?.(item);
                  }
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
                  <span style={{ fontWeight: 600, color: "var(--ink-primary)" }}>
                    {headline}
                  </span>
                  <time className="tabular" style={{ color: "var(--ink-muted)", flexShrink: 0 }}>
                    {item.createdAt ? new Date(item.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}
                  </time>
                </div>
                <div style={{ marginTop: 6, fontSize: 13.5, fontWeight: 600, color: "var(--ink-primary)" }}>
                  {item.sourceTitle}
                </div>
                {item.sourceContent ? (
                  <div style={{ marginTop: 4, fontSize: 12.5, color: "var(--ink-secondary)", whiteSpace: "pre-wrap", lineHeight: 1.5 }}>
                    {item.sourceContent}
                  </div>
                ) : null}
                <div style={{ marginTop: 8, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>{meta}</span>
                  <div style={{ display: "flex", gap: 6 }} onClick={(event) => event.stopPropagation()}>
                    {!item.completedAt && item.sourceType !== "mention_done" ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={isBusy}
                        onClick={() => handleComplete(item)}
                      >
                        <Icon.Check size={13} /> {isBusy ? "处理中…" : "标记完成"}
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}
          {hasMore ? (
            <div style={{ marginTop: 10, textAlign: "center" }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={loadingMore}
                onClick={() => onLoadMore?.()}
              >
                {loadingMore ? "加载中…" : "加载更多历史通知"}
              </button>
            </div>
          ) : null}
        </>
      )}
    </Drawer>
  );
}
