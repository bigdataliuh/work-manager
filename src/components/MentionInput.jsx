import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  findMentionTriggerAtCaret,
  formatMentionToken,
  getMentionLabel,
  loadRecentMentionIds,
  rankMentionCandidates,
  recordRecentMention
} from "../mentions.js";
import { useAnchoredPopover } from "./FormControls.jsx";
import { Avatar } from "./UI.jsx";

/**
 * Drop-in input or textarea with live `@` colleague autocomplete dropdown.
 * Inserts `@中文姓名 ` (supports searching by Chinese name, pinyin, department, or job title).
 * Rendered via Portal so it never clips inside drawers, tables, or scrollable panels.
 */
export function MentionInput({
  as = "input",
  value,
  onChange,
  users = [],
  currentUser = null,
  className = "",
  onKeyDown,
  onKeyUp,
  onClick,
  onFocus,
  onBlur,
  onCompositionStart,
  onCompositionEnd,
  inputRef,
  ...rest
}) {
  const safeUsers = useMemo(() => (Array.isArray(users) ? users : []), [users]);
  const internalRef = useRef(null);
  const elRef = inputRef || internalRef;
  const popoverRef = useRef(null);
  const isComposingRef = useRef(false);
  const blurTimerRef = useRef(null);
  const [trigger, setTrigger] = useState(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [recentIds, setRecentIds] = useState(() => loadRecentMentionIds());

  const duplicateNames = useMemo(() => {
    const counts = new Map();
    for (const u of safeUsers) {
      const name = String(u?.displayName || "").trim();
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
    return counts;
  }, [safeUsers]);

  const candidates = useMemo(() => {
    if (!trigger) return [];
    return rankMentionCandidates(safeUsers, {
      query: trigger.query,
      recentIds,
      currentDeptId: currentUser?.departmentId || null
    }).slice(0, 12);
  }, [trigger, safeUsers, recentIds, currentUser?.departmentId]);

  const isOpen = Boolean(trigger && candidates.length > 0);
  const popStyle = useAnchoredPopover(elRef, popoverRef, isOpen, {
    minWidth: 260,
    matchTriggerWidth: false,
    maxHeight: 260,
    zIndex: 1150
  });

  // Intercept Escape at native capture phase so closing the @ popup NEVER closes the parent Drawer/Modal
  useEffect(() => {
    if (!isOpen) return undefined;
    function onNativeEsc(event) {
      if (event.key !== "Escape") return;
      if (event.isComposing || event.keyCode === 229 || isComposingRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      setTrigger(null);
    }
    document.addEventListener("keydown", onNativeEsc, true);
    return () => document.removeEventListener("keydown", onNativeEsc, true);
  }, [isOpen]);

  useEffect(() => () => {
    window.clearTimeout(blurTimerRef.current);
  }, []);

  useEffect(() => {
    if (!isOpen || !popoverRef.current) return;
    const activeNode = popoverRef.current.querySelector(".mention-option.selected");
    activeNode?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, isOpen]);

  function refreshTrigger(nextText, caretPos) {
    const found = findMentionTriggerAtCaret(nextText, caretPos);
    if (found && !trigger) {
      setRecentIds(loadRecentMentionIds());
    }
    setTrigger(found);
    setSelectedIndex(0);
  }

  function handleChange(event) {
    const nextValue = event.target.value;
    onChange?.(nextValue);
    refreshTrigger(nextValue, event.target.selectionStart ?? nextValue.length);
  }

  function insertUser(user) {
    if (!trigger || !user) return;
    window.clearTimeout(blurTimerRef.current);
    const text = String(value || "");
    const token = `${formatMentionToken(user, safeUsers)} `;
    const nextText = text.slice(0, trigger.start) + token + text.slice(trigger.end);
    const nextCaret = trigger.start + token.length;
    recordRecentMention(user.id);
    setRecentIds(loadRecentMentionIds());
    onChange?.(nextText);
    setTrigger(null);
    window.setTimeout(() => {
      const node = elRef.current;
      if (node) {
        node.focus();
        if (typeof node.setSelectionRange === "function") {
          node.setSelectionRange(nextCaret, nextCaret);
        }
      }
    }, 0);
  }

  function handleKeyDown(event) {
    // Guard against Chinese/Japanese/Korean IME composition so Enter/Arrow/Esc never hijacks IME candidates
    if (event.nativeEvent?.isComposing || event.keyCode === 229 || isComposingRef.current) {
      return;
    }
    if (isOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((i) => (i + 1) % candidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((i) => (i - 1 + candidates.length) % candidates.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        insertUser(candidates[selectedIndex] || candidates[0]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setTrigger(null);
        return;
      }
    }
    onKeyDown?.(event);
  }

  const Tag = as === "textarea" ? "textarea" : "input";

  return (
    <div className="mention-input-wrap">
      <Tag
        ref={elRef}
        {...rest}
        className={className}
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onCompositionStart={(e) => {
          isComposingRef.current = true;
          onCompositionStart?.(e);
        }}
        onCompositionEnd={(e) => {
          isComposingRef.current = false;
          refreshTrigger(e.target.value, e.target.selectionStart ?? e.target.value.length);
          onCompositionEnd?.(e);
        }}
        onKeyUp={(e) => {
          if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
            refreshTrigger(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }
          onKeyUp?.(e);
        }}
        onClick={(e) => {
          refreshTrigger(e.target.value, e.target.selectionStart ?? e.target.value.length);
          onClick?.(e);
        }}
        onFocus={(e) => {
          window.clearTimeout(blurTimerRef.current);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          window.clearTimeout(blurTimerRef.current);
          blurTimerRef.current = window.setTimeout(() => setTrigger(null), 160);
          onBlur?.(e);
        }}
      />
      {isOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popoverRef}
              className="mention-popover mention-popover-portal"
              style={popStyle}
              role="listbox"
              aria-label="选择要提及的同事"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mention-popover-hint">
                {trigger.query
                  ? `匹配同事 (${candidates.length})`
                  : "输入姓名、拼音或部门快速筛选 · ↑↓ 选择 · 回车插入"}
              </div>
              {candidates.map((user, idx) => {
                const label = getMentionLabel(user);
                const isDup = user.displayName && (duplicateNames.get(user.displayName) || 0) > 1;
                const subText = user.jobTitle || (isDup ? user.username : "");
                return (
                  <button
                    key={user.id}
                    type="button"
                    role="option"
                    aria-selected={idx === selectedIndex}
                    className={`mention-option ${idx === selectedIndex ? "selected" : ""}`}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      insertUser(user);
                    }}
                    onMouseEnter={() => setSelectedIndex(idx)}
                  >
                    <Avatar name={label} seed={user.username || label} size={22} />
                    <span className="mention-option-name">{label}</span>
                    {subText ? <span className="mention-option-user">{subText}</span> : null}
                    {user.departmentName ? <span className="mention-option-dept">{user.departmentName}</span> : null}
                  </button>
                );
              })}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}
