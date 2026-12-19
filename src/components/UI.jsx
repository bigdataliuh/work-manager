import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { diffDays, formatDeadline, getAvatarColor, getUserInitials } from "../data.js";
import { Icon } from "./Icons.jsx";

// Centralized overlay stack: fixes cascading Escape closure, permanent body scroll lock,
// and lets global keyboard shortcuts detect view-local modals automatically.
const overlayStack = [];
let savedBodyOverflow = "";
let globalEscAttached = false;

function handleOverlayGlobalKeyDown(event) {
  if (event.key !== "Escape") return;
  if (event.isComposing || event.keyCode === 229) return;
  if (!overlayStack.length) return;
  const top = overlayStack[overlayStack.length - 1];
  if (top?.onCloseRef?.current) {
    event.preventDefault();
    top.onCloseRef.current();
  }
}

export function hasOpenOverlay() {
  return overlayStack.length > 0;
}

function useOverlayBehavior(open, onClose) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const entry = { onCloseRef };
    const prevFocus = typeof document !== "undefined" ? document.activeElement : null;

    if (overlayStack.length === 0) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    overlayStack.push(entry);
    if (!globalEscAttached) {
      window.addEventListener("keydown", handleOverlayGlobalKeyDown);
      globalEscAttached = true;
    }

    return () => {
      const idx = overlayStack.lastIndexOf(entry);
      if (idx >= 0) overlayStack.splice(idx, 1);
      if (overlayStack.length === 0) {
        document.body.style.overflow = savedBodyOverflow;
        if (globalEscAttached) {
          window.removeEventListener("keydown", handleOverlayGlobalKeyDown);
          globalEscAttached = false;
        }
      }
      if (prevFocus && typeof prevFocus.focus === "function" && document.contains(prevFocus)) {
        window.setTimeout(() => prevFocus.focus(), 0);
      }
    };
  }, [open]);
}

export function Modal({ open, onClose, title, subtitle, width, elevated = false, footer, children }) {
  const titleId = useId();
  useOverlayBehavior(open, onClose);
  if (!open) return null;

  return (
    <div className={`backdrop center ${elevated ? "elevated" : ""}`} onClick={onClose}>
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={width ? { width } : undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="panel-header">
          <div>
            <div id={titleId} className="panel-title">{title}</div>
            {subtitle ? <div className="panel-subtitle">{subtitle}</div> : null}
          </div>
          {onClose ? (
            <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="关闭" onClick={onClose}>
              <Icon.X size={16} />
            </button>
          ) : null}
        </div>
        <div className="panel-body">{children}</div>
        {footer ? <div className="panel-footer">{footer}</div> : null}
      </div>
    </div>
  );
}

export function Drawer({ open, onClose, title, subtitle, width, footer, headerExtra, children }) {
  const titleId = useId();
  useOverlayBehavior(open, onClose);
  if (!open) return null;

  return (
    <div className="backdrop right" onClick={onClose}>
      <div
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={width ? { width } : undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="panel-header">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div id={titleId} className="panel-title">{title}</div>
            {subtitle ? <div className="panel-subtitle">{subtitle}</div> : null}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {headerExtra}
            <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="关闭" onClick={onClose}>
              <Icon.X size={16} />
            </button>
          </div>
        </div>
        <div className="panel-body">{children}</div>
        {footer ? <div className="panel-footer">{footer}</div> : null}
      </div>
    </div>
  );
}

export function ConfirmDialog({ open, title, message, confirmLabel = "确认", confirmTone = "primary", onConfirm, onClose }) {
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) setPending(false);
  }, [open]);

  async function handleConfirm() {
    if (pending || !onConfirm) return;
    setPending(true);
    try {
      await onConfirm();
    } catch (err) {
      console.error("[ConfirmDialog] confirm action failed:", err);
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={pending ? undefined : onClose}
      title={title || "请确认"}
      width={400}
      elevated
      footer={(
        <>
          <span />
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={pending}>取消</button>
            <button
              type="button"
              className={`btn ${confirmTone === "danger" ? "btn-danger" : "btn-primary"}`}
              onClick={handleConfirm}
              disabled={pending}
            >
              {pending ? "处理中…" : confirmLabel}
            </button>
          </div>
        </>
      )}
    >
      <div style={{ fontSize: 13.5, color: "var(--ink-secondary)", lineHeight: 1.65 }}>{message}</div>
    </Modal>
  );
}

export function ToastStack({ toasts = [], onDismiss }) {
  if (!Array.isArray(toasts) || !toasts.length) return null;
  return (
    <div className="toast-stack">
      {toasts.map((toast) => {
        const isAlert = toast.type === "error" || toast.type === "warning";
        return (
          <div
            key={toast.id}
            className={`toast ${toast.type || "success"}`}
            role={isAlert ? "alert" : "status"}
            aria-live={isAlert ? "assertive" : "polite"}
          >
            <span className="toast-msg">{toast.message}</span>
            {toast.onUndo ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  toast.onUndo();
                  onDismiss?.(toast.id);
                }}
              >
                <Icon.Undo size={13} />
                撤销
              </button>
            ) : null}
            <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="关闭提示" onClick={() => onDismiss?.(toast.id)}>
              <Icon.X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function PriorityBadge({ priority }) {
  const cls = priority === "高" ? "badge-high" : priority === "中" ? "badge-mid" : "badge-low";
  return <span className={`badge ${cls}`}>{priority}</span>;
}

export function StatusBadge({ status }) {
  const cls = status === "进行中"
    ? "badge-active"
    : status === "已完成"
      ? "badge-done"
      : status === "已搁置"
        ? "badge-hold"
        : "badge-pending";
  return <span className={`badge ${cls}`}>{status}</span>;
}

export function DeadlineChip({ task, todayKey }) {
  if (!task) return null;
  const label = formatDeadline(task);
  if (!label) return null;
  let tone = "";
  let extra = "";
  if (task.deadlineMode === "date" && task.deadlineDate && todayKey && task.status !== "已完成") {
    const delta = diffDays(todayKey, task.deadlineDate);
    if (delta < 0) {
      tone = "overdue";
      extra = ` · 逾期${Math.abs(delta)}天`;
    } else if (delta === 0) {
      tone = "soon";
      extra = " · 今日";
    } else if (delta <= 3) {
      tone = "soon";
      extra = ` · 剩${delta}天`;
    }
  }
  return (
    <span className={`deadline-chip tabular ${tone}`}>
      <Icon.Clock size={11} />
      {label}{extra}
    </span>
  );
}

export function Avatar({ name, seed, size = 28 }) {
  const bg = getAvatarColor(seed || name);
  const fullInitials = getUserInitials(name);
  const initials = size <= 18
    ? (Array.from(String(name || fullInitials).trim())[0] || fullInitials.slice(0, 1)).toUpperCase()
    : fullInitials;
  const fontSize = size <= 18 ? Math.max(9, Math.round(size * 0.52)) : Math.max(10, Math.round(size * 0.36));
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, background: bg, fontSize, lineHeight: 1, whiteSpace: "nowrap", overflow: "hidden" }}
      aria-hidden="true"
    >
      {initials}
    </span>
  );
}

export { MentionPicker } from "./MentionPicker.jsx";

export function ProgressRing({ value = 0, total = 0, size = 54, stroke = 5 }) {
  const safeSize = Math.max(8, Number(size) || 54);
  const safeStroke = Math.max(1, Math.min(safeSize / 2 - 1, Number(stroke) || 5));
  const radius = Math.max(1, (safeSize - safeStroke) / 2);
  const circumference = 2 * Math.PI * radius;
  const safeVal = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
  const safeTotal = Number.isFinite(Number(total)) ? Math.max(0, Number(total)) : 0;
  const pct = safeTotal > 0 ? Math.min(1, safeVal / safeTotal) : 0;
  const offset = circumference * (1 - pct);

  const pctInt = safeTotal > 0 ? Math.round(pct * 100) : 0;

  return (
    <div
      role="progressbar"
      aria-valuenow={pctInt}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={safeTotal > 0 ? `完成进度 ${pctInt}%` : "暂无进度"}
      style={{ position: "relative", width: safeSize, height: safeSize, flexShrink: 0 }}
    >
      <svg width={safeSize} height={safeSize} style={{ transform: "rotate(-90deg)" }}>
        <circle cx={safeSize / 2} cy={safeSize / 2} r={radius} fill="none" stroke="var(--border)" strokeWidth={safeStroke} />
        <circle
          cx={safeSize / 2}
          cy={safeSize / 2}
          r={radius}
          fill="none"
          stroke={pct === 1 && safeTotal > 0 ? "var(--success)" : "var(--accent)"}
          strokeWidth={safeStroke}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          style={{ transition: "stroke-dashoffset 0.35s ease" }}
        />
      </svg>
      <div
        className="tabular"
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 12.5,
          fontWeight: 700,
          color: "var(--ink-primary)"
        }}
      >
        {total > 0 ? `${Math.round(pct * 100)}%` : "—"}
      </div>
    </div>
  );
}

export function EmptyState({ icon, title, description, actions }) {
  return (
    <div className="empty-state">
      {icon ? <div className="empty-icon">{icon}</div> : null}
      <div className="empty-title">{title}</div>
      {description ? <div className="empty-desc">{description}</div> : null}
      {actions ? <div className="empty-actions">{actions}</div> : null}
    </div>
  );
}

export function CommandPalette({ open, onClose, items = [] }) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useOverlayBehavior(open, onClose);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 14);
    return items
      .filter((item) => {
        const hay = `${item.label} ${item.keywords || ""} ${item.sub || ""}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 24);
  }, [items, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    setSelectedIndex((prev) => (filtered.length ? Math.min(prev, filtered.length - 1) : 0));
  }, [filtered.length]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const node = listRef.current.querySelector(".cmd-item.selected");
    node?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, open]);

  if (!open) return null;

  function runItem(item) {
    if (!item) return;
    onClose();
    item.action();
  }

  function handleKeyDown(event) {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((current) => (filtered.length ? (current + 1) % filtered.length : 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((current) => (filtered.length ? (current - 1 + filtered.length) % filtered.length : 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      runItem(filtered[selectedIndex]);
    }
  }

  // Group filtered items preserving order
  const groups = [];
  const byGroup = new Map();
  filtered.forEach((item, flatIndex) => {
    const groupName = item.group || "快捷操作";
    if (!byGroup.has(groupName)) {
      const entry = { name: groupName, items: [] };
      byGroup.set(groupName, entry);
      groups.push(entry);
    }
    byGroup.get(groupName).items.push({ ...item, flatIndex });
  });

  return (
    <div className="backdrop top" onClick={onClose}>
      <div className="cmd-panel" role="dialog" aria-modal="true" aria-label="快捷命令面板" onClick={(event) => event.stopPropagation()}>
        <div className="cmd-input-row">
          <Icon.Search size={17} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
          <input
            ref={inputRef}
            className="cmd-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="搜索任务、切换视图、跳转成员或执行命令…"
          />
          <span className="kbd">ESC</span>
        </div>
        <div className="cmd-list" ref={listRef}>
          {!filtered.length ? (
            <div style={{ padding: "28px 16px", textAlign: "center", fontSize: 13, color: "var(--ink-muted)" }}>
              没有匹配的命令或任务
            </div>
          ) : groups.map((group) => (
            <div key={group.name}>
              <div className="cmd-group-label">{group.name}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`cmd-item ${item.flatIndex === selectedIndex ? "selected" : ""}`}
                  onMouseEnter={() => setSelectedIndex(item.flatIndex)}
                  onClick={() => runItem(item)}
                >
                  {item.icon}
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.label}</span>
                  {item.sub ? <span className="cmd-item-sub">{item.sub}</span> : null}
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
