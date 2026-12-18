import React, { useEffect, useId, useState } from "react";
import { PRIORITY_OPTIONS, STATUS_OPTIONS, catColor, createEmptyPlanItem, dateKey, dayLabel, formatDeadline, getMonday } from "./data.js";

export function PBadge({ priority, small = false }) {
  const cls = priority === "高" ? "badge-priority-high" : priority === "中" ? "badge-priority-mid" : "badge-priority-low";
  return <span className={`badge ${small ? "badge-sm" : ""} ${cls}`}>{priority}</span>;
}

export function SBadge({ status, small = false }) {
  const cls = status === "进行中" ? "badge-status-active" : status === "已完成" ? "badge-status-done" : "badge-status-pending";
  return <span className={`badge ${small ? "badge-sm" : ""} ${cls}`}>{status}</span>;
}

let openModalCount = 0;

export function Modal({ open, onClose, title, width, children }) {
  const titleId = useId();

  useEffect(() => {
    if (!open) return undefined;
    openModalCount += 1;
    const prevOverflow = document.body.style.overflow;
    if (openModalCount === 1) document.body.style.overflow = "hidden";

    function handleKeyDown(event) {
      if (event.key === "Escape") onClose?.();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      openModalCount = Math.max(0, openModalCount - 1);
      if (openModalCount === 0) document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={{ width: width || 420 }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId} className="modal-title">{title}</span>
          <button type="button" className="modal-close" aria-label="关闭" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, value, onChange, placeholder, options, rows, type = "text", help }) {
  const inputId = useId();
  return (
    <div className="field">
      {label ? <label className="field-label" htmlFor={inputId}>{label}</label> : null}
      {options ? (
        <select id={inputId} className="field-select" value={value} onChange={(event) => onChange(event.target.value)}>
          {options.map((option) => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>
      ) : rows ? (
        <textarea
          id={inputId}
          className="field-textarea"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          rows={rows}
        />
      ) : (
        <input
          id={inputId}
          className="field-input"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          type={type}
        />
      )}
      {help ? <div className="field-help">{help}</div> : null}
    </div>
  );
}

export function MentionPicker({ users = [], onMention }) {
  const mentionableUsers = users.filter((user) => user?.username);
  if (!mentionableUsers.length) return null;

  return (
    <div className="mention-picker">
      <span className="mention-picker-label">@成员</span>
      <div className="mention-picker-list">
        {mentionableUsers.map((user) => (
          <button
            key={user.id}
            type="button"
            className="mention-chip"
            onClick={() => onMention?.(user)}
            title={`@${user.username}`}
          >
            {user.displayName || user.username}
          </button>
        ))}
      </div>
    </div>
  );
}

export function DeadlineField({ task, onChange }) {
  return (
    <div className="field">
      <label className="field-label">截止时间</label>
      <div className="segmented-control">
        {[
          { key: "none", label: "无" },
          { key: "date", label: "日期" },
          { key: "text", label: "说明" }
        ].map((option) => (
          <button
            key={option.key}
            type="button"
            className={`segmented-btn ${task.deadlineMode === option.key ? "active" : ""}`}
            onClick={() => onChange(option.key)}
          >
            {option.label}
          </button>
        ))}
      </div>
      {task.deadlineMode === "date" ? (
        <Field
          label=""
          type="date"
          value={task.deadlineDate}
          onChange={(value) => onChange("date", value)}
          help="日期型截止时间可以稳定排序。"
        />
      ) : null}
      {task.deadlineMode === "text" ? (
        <Field
          label=""
          value={task.deadlineText}
          onChange={(value) => onChange("text", value)}
          placeholder="如：本周五、持续、等对方确认"
          help="说明型截止时间适合不规则节点。"
        />
      ) : null}
      {task.deadlineMode === "none" ? <div className="field-help">不设置截止时间。</div> : null}
    </div>
  );
}

function renderMobilePlanItem(item, onToggle) {
  const label = item.title || item.content.split("\n")[0];
  const muted = item.done || item.status === "waiting";
  return (
    <div className="mobile-plan-row">
      <div className="mobile-plan-actions">
        <button
          type="button"
          className={`mobile-plan-check ${item.done ? "done" : ""}`}
          onClick={onToggle}
          aria-label={item.done ? "取消完成" : "标记完成"}
          aria-pressed={item.done}
        >
          {item.done ? "✓" : ""}
        </button>
      </div>
      <div className="mobile-plan-copy">
        <div className={`mobile-plan-title ${muted ? "done" : ""}`}>{label}{item.status === "waiting" ? " · 待跟进" : ""}</div>
        {item.title && item.content ? <div className={`mobile-plan-detail ${muted ? "done" : ""}`}>{item.content}</div> : null}
      </div>
    </div>
  );
}

export const MobileTaskCard = React.memo(function MobileTaskCard({
  task,
  day,
  isSelectedToday,
  getItems,
  onToggleItemDone,
  onEditTask,
  onOpenCellEditor
}) {
  const items = getItems(task, day);
  const allItems = getItems(task, day, { includeCanceled: true });
  const hasItems = items && items.length > 0;
  const deadline = formatDeadline(task);
  const dayPlanLabel = isSelectedToday ? "今日计划" : "当日计划";

  function openPlanEditor() {
    onOpenCellEditor(task.id, day, allItems?.length ? allItems : [createEmptyPlanItem()]);
  }

  return (
    <div className="mobile-task-card" style={{ borderLeftColor: catColor(task.category) }}>
      <div className="mobile-task-header">
        <div
          style={{ flex: 1, minWidth: 0 }}
          role="button"
          tabIndex={0}
          onClick={() => onEditTask(task)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onEditTask(task);
            }
          }}
        >
          <div className="mobile-task-name">{task.name}</div>
          <div className="mobile-task-meta-row">
            <span className="mobile-task-meta-pill" style={{ background: `${catColor(task.category)}12`, color: catColor(task.category) }}>{task.category}</span>
            {deadline ? <span className="mobile-task-meta-text">截止 {deadline}</span> : null}
          </div>
        </div>
        <div className="mobile-task-quick-actions">
          <button type="button" className="mobile-mini-btn" onClick={openPlanEditor}>{hasItems ? "记录计划" : `记录${dayPlanLabel}`}</button>
          <button type="button" className="mobile-mini-btn" onClick={() => onEditTask(task)}>编辑</button>
        </div>
      </div>
      {hasItems ? (
        <>
          <div className="mobile-plan-divider" />
          <div className="mobile-plan-area">
            <div className="mobile-plan-label">{dayPlanLabel}</div>
            {items.map((item, index) => (
              <div key={`${task.id}-${day}-${index}`} className="mobile-plan-item" style={{ borderBottom: index < items.length - 1 ? "1px solid #f5f5f5" : "none" }}>
                {renderMobilePlanItem(
                  item,
                  () => onToggleItemDone(task.id, day, index)
                )}
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
});

export function MobileView({
  data,
  categories,
  mobileDay,
  todayKey = dateKey(new Date()),
  setMobileDay,
  searchQuery,
  setSearchQuery,
  filterCat,
  setFilterCat,
  getCellItems,
  onToggleItemDone,
  onEditTask,
  onOpenCellEditor
}) {
  const mobileDayObj = new Date(`${mobileDay}T00:00:00`);
  const monday = getMonday(mobileDayObj);
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(monday);
    date.setDate(date.getDate() + index);
    return date;
  });
  const isSelectedToday = mobileDay === todayKey;
  const plannedCount = data.filter((task) => Boolean(getCellItems(task, mobileDay))).length;

  return (
    <>
      <div className="mobile-toolbar">
        <div className="mobile-search">
          <input value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder="🔍 搜索任务…" aria-label="搜索任务" />
        </div>
        <div className="mobile-filter-strip">
          {["全部", ...categories].map((category) => (
            <button
              key={category}
              type="button"
              className={`mobile-filter-chip ${filterCat === category ? "active" : ""}`}
              style={filterCat === category ? { background: category === "全部" ? "#1a1a2e" : catColor(category) } : {}}
              onClick={() => setFilterCat(category)}
            >
              {category}
            </button>
          ))}
        </div>
      </div>
      <div className="mobile-day-strip">
        <button
          type="button"
          aria-label="上一周"
          onClick={() => {
            const previous = new Date(monday);
            previous.setDate(previous.getDate() - 7);
            setMobileDay(dateKey(previous));
          }}
          style={{ background: "none", border: "none", color: "#bbb", cursor: "pointer", fontSize: 20, padding: "0 4px", flexShrink: 0 }}
        >
          ‹
        </button>
        {days.map((date) => {
          const key = dateKey(date);
          return (
            <button
              key={key}
              type="button"
              onClick={() => setMobileDay(key)}
              aria-pressed={key === mobileDay}
              className={`mobile-day-chip ${key === mobileDay ? "active" : ""} ${key === todayKey ? "today-chip" : ""}`}
            >
              <span className="mobile-day-chip-label">{dayLabel(date)}</span>
              <span className="mobile-day-chip-num">{date.getDate()}</span>
            </button>
          );
        })}
        <button
          type="button"
          aria-label="下一周"
          onClick={() => {
            const next = new Date(monday);
            next.setDate(next.getDate() + 7);
            setMobileDay(dateKey(next));
          }}
          style={{ background: "none", border: "none", color: "#bbb", cursor: "pointer", fontSize: 20, padding: "0 4px", flexShrink: 0 }}
        >
          ›
        </button>
      </div>
      <div className="mobile-day-summary">
        <div>
          <div className="mobile-day-summary-label">{mobileDayObj.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "short" })}</div>
          <div className="mobile-day-summary-count">共 {data.length} 个任务 · 当日有计划 {plannedCount} 个</div>
        </div>
      </div>
      <div className="mobile-task-list">
        {data.length === 0 ? <div className="empty-mobile-state">没有匹配的任务</div> : null}
        {data.map((task) => (
          <MobileTaskCard
            key={task.id}
            task={task}
            day={mobileDay}
            isSelectedToday={isSelectedToday}
            getItems={getCellItems}
            onToggleItemDone={onToggleItemDone}
            onEditTask={onEditTask}
            onOpenCellEditor={onOpenCellEditor}
          />
        ))}
      </div>
    </>
  );
}

export function TaskForm({ task, setTask, categories, mentionUsers = [] }) {
  function updateField(key, value) {
    setTask((current) => ({ ...current, [key]: value }));
  }

  function updateDeadline(mode, value = "") {
    if (mode === "none") {
      setTask((current) => ({ ...current, deadlineMode: "none", deadlineDate: "", deadlineText: "" }));
      return;
    }

    if (mode === "date") {
      setTask((current) => ({ ...current, deadlineMode: "date", deadlineDate: value || current.deadlineDate, deadlineText: "" }));
      return;
    }

    setTask((current) => ({ ...current, deadlineMode: "text", deadlineDate: "", deadlineText: value || current.deadlineText }));
  }

  function appendMention(user) {
    const token = `@${user.username}`;
    setTask((current) => {
      const participants = String(current.participants || "");
      if (participants.split(/\s+/).includes(token)) return current;
      return {
        ...current,
        participants: participants ? `${participants} ${token}` : token
      };
    });
  }

  return (
    <>
      <Field label="任务名称" value={task.name} onChange={(value) => updateField("name", value)} placeholder="如：朝天宫项目-现场测试" />
      <div className="field-row">
        <Field label="分类" value={task.category} onChange={(value) => updateField("category", value)} options={categories} />
        <Field label="优先级" value={task.priority} onChange={(value) => updateField("priority", value)} options={PRIORITY_OPTIONS} />
      </div>
      <div className="field-row">
        <Field label="负责人" value={task.responsible} onChange={(value) => updateField("responsible", value)} placeholder="谁负责" />
        <Field label="参与人" value={task.participants} onChange={(value) => updateField("participants", value)} placeholder="协作方" />
      </div>
      <div className="field-row">
        <DeadlineField task={task} onChange={updateDeadline} />
        <Field label="状态" value={task.status} onChange={(value) => updateField("status", value)} options={STATUS_OPTIONS} />
      </div>
      <MentionPicker users={mentionUsers} onMention={appendMention} />
    </>
  );
}

export function ConfirmDialog({ open, title, message, confirmLabel, confirmTone = "dark", onConfirm, onClose }) {
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) setPending(false);
  }, [open]);

  async function handleConfirm() {
    if (pending || !onConfirm) return;
    setPending(true);
    try {
      await onConfirm();
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal open={open} onClose={pending ? undefined : onClose} title={title || "请确认"} width={400}>
      <div className="dialog-text">{message}</div>
      <div className="dialog-actions">
        <button type="button" className="btn btn-outline" onClick={onClose} disabled={pending}>取消</button>
        <button
          type="button"
          className={`btn ${confirmTone === "danger" ? "btn-danger" : "btn-dark"}`}
          onClick={handleConfirm}
          disabled={pending}
        >
          {pending ? "处理中…" : (confirmLabel || "确认")}
        </button>
      </div>
    </Modal>
  );
}

export function ToastStack({ toasts }) {
  if (!toasts.length) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.type || ""}`}>{toast.message}</div>
      ))}
    </div>
  );
}
