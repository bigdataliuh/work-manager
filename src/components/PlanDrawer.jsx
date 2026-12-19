import React, { useEffect, useRef, useState } from "react";
import { createEmptyPlanItem, genId, isValidDayKey, normalizePlanItems, shiftDayKey } from "../data.js";
import { appendUserMention, findMentionedUsers, hasMentionSyntax, isUserMentionedInText, removeUserMention } from "../mentions.js";
import { CustomDatePicker } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { MentionInput } from "./MentionInput.jsx";
import { MentionPicker } from "./MentionPicker.jsx";
import { Modal } from "./UI.jsx";

function makeEditorItem(item = null) {
  return { ...createEmptyPlanItem(), ...(item || {}), _editorKey: genId() };
}

function planHasMentions(item) {
  return hasMentionSyntax([item?.title, item?.content].filter(Boolean).join(" "));
}

const STATUS_TABS = [
  { key: "pending", label: "待办" },
  { key: "done", label: "已完成" },
  { key: "waiting", label: "待跟进" },
  { key: "canceled", label: "已取消" }
];

export function PlanDrawer({
  open,
  task,
  day,
  initialItems,
  mentionUsers,
  currentUser,
  onClose,
  onRequestCloseWithDirty,
  onAskConfirm,
  onSave,
  onClear,
  onMoveItem,
  onCompleteMentionPlan,
  onToast
}) {
  const [items, setItems] = useState(() => [makeEditorItem()]);
  const [rescheduleIndex, setRescheduleIndex] = useState(null);
  const [rescheduleDate, setRescheduleDate] = useState("");
  const initialSnapshotRef = useRef("");
  const initKeyRef = useRef("");

  useEffect(() => {
    if (!open || !task?.id || !day) {
      initKeyRef.current = "";
      return;
    }
    const nextKey = `${task.id}:${day}`;
    if (initKeyRef.current === nextKey) return;
    initKeyRef.current = nextKey;
    const prepared = initialItems?.length ? initialItems.map((item) => makeEditorItem(item)) : [makeEditorItem()];
    setItems(prepared);
    initialSnapshotRef.current = JSON.stringify(normalizePlanItems(prepared));
    setRescheduleIndex(null);
    setRescheduleDate(day ? shiftDayKey(day, 1) : "");
  }, [open, task?.id, day, initialItems]);

  function isDirty() {
    return JSON.stringify(normalizePlanItems(items)) !== initialSnapshotRef.current;
  }

  function handleCloseAttempt() {
    if (isDirty()) {
      onRequestCloseWithDirty?.(() => onClose());
      return;
    }
    onClose();
  }

  function updateItem(index, patch) {
    setItems((current) => current.map((item, idx) => (idx === index ? { ...item, ...patch } : item)));
  }

  function setItemStatus(index, status) {
    updateItem(index, {
      status,
      done: status === "done",
      handledAt: new Date().toISOString(),
      handledReason: status
    });
  }

  function addMention(index, user) {
    setItems((current) => current.map((item, idx) => {
      if (idx !== index) return item;
      const combined = [item.title, item.content].filter(Boolean).join(" ");
      if (isUserMentionedInText(combined, user, mentionUsers)) return item;
      return { ...item, content: appendUserMention(item.content, user, mentionUsers) };
    }));
  }

  function removeMention(index, user) {
    setItems((current) => current.map((item, idx) => {
      if (idx !== index) return item;
      return {
        ...item,
        title: removeUserMention(item.title, user, mentionUsers),
        content: removeUserMention(item.content, user, mentionUsers)
      };
    }));
  }

  function triggerMove(index, targetDay, reason) {
    if (!targetDay || !isValidDayKey(targetDay) || targetDay === day) return;
    const entries = items
      .map((item, originalIndex) => ({ item: normalizePlanItems([item])[0], originalIndex }))
      .filter((entry) => entry.item);
    const normalizedIndex = entries.findIndex((entry) => entry.originalIndex === index);
    if (normalizedIndex < 0) return;

    onMoveItem({
      taskId: task.id,
      day,
      targetDay,
      index: normalizedIndex,
      items: entries.map((entry) => entry.item),
      reason
    });

    const remaining = items.filter((_, idx) => idx !== index);
    setRescheduleIndex(null);
    if (!remaining.length) {
      initialSnapshotRef.current = "[]";
      onClose();
      return;
    }
    initialSnapshotRef.current = JSON.stringify(normalizePlanItems(remaining));
    setItems(remaining);
  }

  function handleSave() {
    const valid = normalizePlanItems(items);
    initialSnapshotRef.current = JSON.stringify(valid);
    onSave(task.id, day, valid);
  }

  function handleClearClick() {
    if (!task?.id) return;
    const doClear = () => {
      initialSnapshotRef.current = "[]";
      onClear(task.id, day);
    };
    if (onAskConfirm) {
      onAskConfirm({
        title: `清空 ${day} 的全部计划？`,
        description: `将移除「${task.name}」在 ${day} 下的所有计划条（可通过 Ctrl+Z 撤销）。`,
        danger: true,
        confirmText: "确认清空",
        onConfirm: doClear
      });
    } else {
      doClear();
    }
  }

  function handleCompleteMention(index) {
    if (isDirty()) {
      onToast?.("当前计划有未保存的改动，请先点击「保存计划」后再发送完成回执", "warning");
      return;
    }
    onCompleteMentionPlan?.(task.id, day, index);
  }

  return (
    <Modal
      open={open && Boolean(task)}
      onClose={handleCloseAttempt}
      title="编辑当日计划"
      subtitle={task ? `${task.name} · ${day}` : ""}
      width={600}
      footer={(
        <>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={handleClearClick}
          >
            <Icon.Trash size={14} /> 清空当日
          </button>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={handleCloseAttempt}>取消</button>
            <button type="button" className="btn btn-primary" onClick={handleSave}>
              <Icon.Check size={14} /> 保存计划
            </button>
          </div>
        </>
      )}
    >
      {items.map((item, index) => {
        const mentionedInItem = findMentionedUsers([item.title, item.content].filter(Boolean).join(" "), mentionUsers);
        return (
        <div key={item._editorKey} className={`plan-card ${item.status === "canceled" ? "canceled" : ""}`}>
          <div className="plan-card-head">
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--ink-muted)" }}>计划 {index + 1}</span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <div className="segmented">
                {STATUS_TABS.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    className={`segmented-item ${item.status === tab.key ? "active" : ""}`}
                    style={{ height: 24, padding: "0 7px", fontSize: 11.5 }}
                    onClick={() => setItemStatus(index, tab.key)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              {items.length > 1 ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-sm"
                  aria-label="删除此条计划"
                  onClick={() => setItems((current) => current.filter((_, idx) => idx !== index))}
                >
                  <Icon.X size={14} />
                </button>
              ) : null}
            </div>
          </div>

          <div style={{ marginBottom: 8 }}>
            <MentionInput
              className="field-input"
              users={mentionUsers}
              currentUser={currentUser}
              placeholder="标题（显示在周历与今日清单中，打 @ 提及同事）"
              value={item.title}
              onChange={(val) => updateItem(index, { title: val })}
            />
          </div>
          <MentionInput
            as="textarea"
            className="field-textarea"
            rows={2}
            users={mentionUsers}
            currentUser={currentUser}
            placeholder="详细说明或进展备注（可选，打 @ 弹出选人）"
            value={item.content}
            onChange={(val) => updateItem(index, { content: val })}
          />

          <MentionPicker
            users={mentionUsers}
            mentionedUsers={mentionedInItem}
            currentUser={currentUser}
            onAdd={(user) => addMention(index, user)}
            onRemove={(user) => removeMention(index, user)}
          />

          <div className="plan-card-actions">
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!String(item.title || "").trim() && !String(item.content || "").trim()}
                onClick={() => triggerMove(index, shiftDayKey(day, 1), "deferred_tomorrow")}
              >
                <Icon.ArrowRight size={13} /> 顺延明天
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!String(item.title || "").trim() && !String(item.content || "").trim()}
                onClick={() => {
                  setRescheduleIndex(rescheduleIndex === index ? null : index);
                  setRescheduleDate(shiftDayKey(day, 1));
                }}
              >
                <Icon.Calendar size={13} /> 改到指定日期
              </button>
            </div>
            {planHasMentions(item) ? (
              <button
                type="button"
                className="btn btn-success btn-sm"
                onClick={() => handleCompleteMention(index)}
              >
                <Icon.CheckCircle size={13} /> 通知 @ 已完成
              </button>
            ) : null}
          </div>

          {rescheduleIndex === index ? (
            <div className="date-popover">
              <CustomDatePicker
                variant="sm"
                style={{ flex: 1 }}
                value={rescheduleDate}
                onChange={setRescheduleDate}
                placeholder="选择改期日期"
                ariaLabel="改期目标日期"
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!isValidDayKey(rescheduleDate) || rescheduleDate === day}
                onClick={() => triggerMove(index, rescheduleDate, "deferred_date")}
              >
                确认改期
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRescheduleIndex(null)}>
                取消
              </button>
            </div>
          ) : null}
        </div>
        );
      })}

      <button
        type="button"
        className="btn btn-secondary btn-block"
        style={{ borderStyle: "dashed", height: 38 }}
        onClick={() => setItems((current) => [...current, makeEditorItem()])}
      >
        <Icon.Plus size={15} /> 添加一条当日计划
      </button>
    </Modal>
  );
}
