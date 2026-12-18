import React, { useEffect, useState } from "react";
import { PRIORITY_OPTIONS, STATUS_OPTIONS, catColor, createEmptyTask, formatDateInput, getCellItems } from "../data.js";
import { Icon } from "./Icons.jsx";
import { Drawer, Field, MentionPicker } from "./UI.jsx";

function taskHasMentions(task) {
  return /(^|\s)@[^@\s]+/.test([task?.name, task?.responsible, task?.participants].filter(Boolean).join(" "));
}

export function TaskDrawer({
  open,
  mode = "create", // "create" | "edit"
  initialTask,
  categories,
  mentionUsers,
  onClose,
  onSave,
  onArchive,
  onDelete,
  onCompleteMentionTask,
  onOpenPlanDay
}) {
  const [draft, setDraft] = useState(() => createEmptyTask(categories));

  useEffect(() => {
    if (!open) return;
    if (mode === "edit" && initialTask) {
      setDraft({ ...initialTask });
    } else {
      setDraft(createEmptyTask(categories));
    }
  }, [open, mode, initialTask, categories]);

  function update(key, value) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function updateDeadline(deadlineMode, value = "") {
    if (deadlineMode === "none") {
      setDraft((current) => ({ ...current, deadlineMode: "none", deadlineDate: "", deadlineText: "" }));
    } else if (deadlineMode === "date") {
      setDraft((current) => ({ ...current, deadlineMode: "date", deadlineDate: value || current.deadlineDate, deadlineText: "" }));
    } else {
      setDraft((current) => ({ ...current, deadlineMode: "text", deadlineDate: "", deadlineText: value || current.deadlineText }));
    }
  }

  function appendMention(user) {
    const token = `@${user.username}`;
    setDraft((current) => {
      const participants = String(current.participants || "");
      if (participants.split(/\s+/).includes(token)) return current;
      return { ...current, participants: participants ? `${participants} ${token}` : token };
    });
  }

  function handleSubmit(event) {
    event?.preventDefault();
    if (!draft.name?.trim()) return;
    onSave(draft);
  }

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
      onClose={onClose}
      title={mode === "edit" ? "任务详情" : "新建任务"}
      subtitle={mode === "edit" ? "编辑任务属性或查看近期每日计划" : "创建一项任务，之后可在周历或今日视图安排每日计划"}
      footer={(
        <>
          <div style={{ display: "flex", gap: 6 }}>
            {mode === "edit" ? (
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
            <button type="button" className="btn btn-secondary" onClick={onClose}>取消</button>
            <button type="button" className="btn btn-primary" disabled={!draft.name?.trim()} onClick={handleSubmit}>
              <Icon.Check size={14} /> {mode === "edit" ? "保存更改" : "创建任务"}
            </button>
          </div>
        </>
      )}
    >
      <form onSubmit={handleSubmit}>
        <Field
          label="任务名称"
          value={draft.name}
          onChange={(value) => update("name", value)}
          placeholder="如：朝天宫项目 · 现场联调测试"
          autoFocus
        />

        <div className="field">
          <span className="field-label">分类</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {categories.map((category) => {
              const active = draft.category === category;
              const color = catColor(category);
              return (
                <button
                  key={category}
                  type="button"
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
            <select className="field-select" value={draft.status} onChange={(event) => update("status", event.target.value)}>
              {STATUS_OPTIONS.map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
          </div>
        </div>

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
                className={`segmented-item ${draft.deadlineMode === option.key ? "active" : ""}`}
                onClick={() => updateDeadline(option.key)}
              >
                {option.label}
              </button>
            ))}
          </div>
          {draft.deadlineMode === "date" ? (
            <input
              type="date"
              className="field-input"
              value={draft.deadlineDate}
              onChange={(event) => updateDeadline("date", event.target.value)}
            />
          ) : null}
          {draft.deadlineMode === "text" ? (
            <input
              type="text"
              className="field-input"
              value={draft.deadlineText}
              onChange={(event) => updateDeadline("text", event.target.value)}
              placeholder="如：本周五、持续推进、待对方反馈"
            />
          ) : null}
        </div>

        <div className="field-row">
          <Field label="负责人" value={draft.responsible} onChange={(value) => update("responsible", value)} placeholder="谁负责" />
          <Field label="参与人" value={draft.participants} onChange={(value) => update("participants", value)} placeholder="支持 @账号 提及" />
        </div>

        <MentionPicker users={mentionUsers} onMention={appendMention} />

        {mode === "edit" && taskHasMentions(draft) ? (
          <div style={{ marginTop: 12 }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onCompleteMentionTask?.(draft)}>
              <Icon.CheckCircle size={14} /> 通知被 @ 成员：任务已完成
            </button>
          </div>
        ) : null}
      </form>

      {mode === "edit" ? (
        <div style={{ marginTop: 22, paddingTop: 16, borderTop: "1px solid var(--border)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ink-secondary)" }}>近期每日计划</span>
            <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>点击日期可编辑</span>
          </div>
          {!recentPlanDays.length ? (
            <div style={{ fontSize: 12.5, color: "var(--ink-muted)", padding: "12px 0" }}>
              暂未安排每日计划，可在周历或今日聚焦中直接添加。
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
                cursor: "pointer"
              }}
              onClick={() => onOpenPlanDay?.(draft.id, day)}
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
    </Drawer>
  );
}
