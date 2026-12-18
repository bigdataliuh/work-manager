import React from "react";
import { catColor, dateKey, formatDeadline, getCellItems } from "./data.js";
import { PBadge, SBadge } from "./components.jsx";

function PlanActionButton({ label, active, activeColor, title, onClick }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className="plan-check-btn"
      style={{
        borderColor: active ? activeColor : "#ccc",
        background: active ? activeColor : "transparent"
      }}
    >
      {active ? label : ""}
    </button>
  );
}

function CompactPlanItem({ item, onToggle }) {
  const label = item.title || item.content.split("\n")[0];
  const muted = item.done || item.status === "waiting";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
      <PlanActionButton
        label="✓"
        active={item.done}
        activeColor="#22c55e"
        title={item.done ? "取消完成" : "标记完成"}
        onClick={onToggle}
      />
      <span
        style={{
          fontSize: 12,
          lineHeight: 1.4,
          color: muted ? "#aaa" : "#333",
          textDecoration: item.done ? "line-through" : "none",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap"
        }}
      >
        {label}{item.status === "waiting" ? " · 待跟进" : ""}
      </span>
    </div>
  );
}

function onActivateKey(handler) {
  return (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handler();
    }
  };
}

export const DesktopTaskRow = React.memo(function DesktopTaskRow({
  task,
  days,
  todayKey,
  muted = false,
  expandedDay,
  onEditTask,
  onToggleItemDone,
  onOpenCellEditor,
  onToggleExpand
}) {
  const deadline = formatDeadline(task);
  const accent = catColor(task.category);

  return (
    <div className={`task-row ${muted ? "task-row-muted" : ""}`}>
      <div
        className={`task-info ${muted ? "task-info-muted" : ""}`}
        style={{ borderLeftColor: accent }}
        role="button"
        tabIndex={0}
        onClick={() => onEditTask(task)}
        onKeyDown={onActivateKey(() => onEditTask(task))}
      >
        <div className="task-name">{task.name}</div>
        <div className="task-meta">
          <PBadge priority={task.priority} small />
          <SBadge status={task.status} small />
          {deadline ? <span className="badge-deadline">截止:{deadline}</span> : null}
        </div>
        {task.responsible ? (
          <div className="task-people">
            {task.responsible}{task.participants ? ` · ${task.participants}` : ""}
          </div>
        ) : null}
      </div>

      {days.map((date) => {
        const day = dateKey(date);
        const items = getCellItems(task, day);
        const allItems = getCellItems(task, day, { includeCanceled: true });
        const isExpanded = expandedDay === day;
        const isTodayCell = day === todayKey;

        function handleCellClick() {
          if (isExpanded) {
            onToggleExpand(null, null);
          } else if (items) {
            onToggleExpand(task.id, day);
          } else {
            onOpenCellEditor(task.id, day, allItems);
          }
        }

        return (
          <div
            key={day}
            className={`daily-cell ${isTodayCell ? "today" : ""}`}
            role="button"
            tabIndex={0}
            aria-label={`${task.name} ${day} 计划`}
            onClick={handleCellClick}
            onKeyDown={onActivateKey(handleCellClick)}
          >
            {items ? (
              !isExpanded ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  {items.map((item, index) => (
                    <div key={`${task.id}-${day}-${index}`}>
                      <CompactPlanItem
                        item={item}
                        onToggle={() => onToggleItemDone(task.id, day, index)}
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="cell-expanded" onClick={(event) => event.stopPropagation()}>
                  {items.map((item, index) => (
                    <div
                      key={`${task.id}-${day}-full-${index}`}
                      style={{ display: "flex", alignItems: "flex-start", gap: 6, marginBottom: index < items.length - 1 ? 10 : 0 }}
                    >
                      <div style={{ display: "flex", gap: 4, flexShrink: 0, marginTop: 2 }}>
                        <PlanActionButton
                          label="✓"
                          active={item.done}
                          activeColor="#22c55e"
                          title={item.done ? "取消完成" : "标记完成"}
                          onClick={() => onToggleItemDone(task.id, day, index)}
                        />
                      </div>
                      <div style={{ opacity: item.done || item.status === "waiting" ? 0.5 : 1 }}>
                        {item.title ? (
                          <div style={{ fontWeight: 600, fontSize: 12, color: "#333", marginBottom: 2, textDecoration: item.done ? "line-through" : "none" }}>
                            {item.title}{item.status === "waiting" ? " · 待跟进" : ""}
                          </div>
                        ) : null}
                        {item.content ? (
                          <div className="cell-expanded-text" style={{ textDecoration: item.done ? "line-through" : "none" }}>
                            {item.content}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ))}
                  <div className="cell-expanded-actions">
                    <button
                      type="button"
                      className="btn btn-outline"
                      style={{ fontSize: 11, padding: "3px 10px" }}
                      onClick={() => {
                        onOpenCellEditor(task.id, day, allItems || items);
                        onToggleExpand(null, null);
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn"
                      style={{ fontSize: 11, padding: "3px 10px", background: "#f0f0f0", color: "#999", border: "none" }}
                      onClick={() => onToggleExpand(null, null)}
                    >
                      收起
                    </button>
                  </div>
                </div>
              )
            ) : (
              <div className={`daily-cell-empty ${muted ? "daily-cell-empty-muted" : ""}`}>+</div>
            )}
          </div>
        );
      })}
    </div>
  );
});
