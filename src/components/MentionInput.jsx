import React, { useMemo, useRef, useState } from "react";
import { Avatar } from "./UI.jsx";

// Detects active `@query` right before the cursor position.
function findMentionTrigger(text, caret) {
  const before = String(text || "").slice(0, caret);
  const match = before.match(/(^|[\s,，。；;:：、()[\]{}<>《》"'“”‘’])@([^\s@,，。；;:：、()[\]{}<>《》"'“”‘’]*)$/);
  if (!match) return null;
  const triggerStart = before.length - match[2].length - 1; // index of '@'
  return { query: match[2], start: triggerStart, end: caret };
}

/**
 * Drop-in input or textarea with live `@` colleague autocomplete dropdown.
 * Shows displayName, @username, and department badge so users never have to memorize usernames.
 */
export function MentionInput({
  as = "input",
  value,
  onChange,
  users = [],
  className = "",
  onKeyDown,
  inputRef,
  ...rest
}) {
  const internalRef = useRef(null);
  const elRef = inputRef || internalRef;
  const [trigger, setTrigger] = useState(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const candidates = useMemo(() => {
    if (!trigger) return [];
    const q = trigger.query.trim().toLowerCase();
    return users
      .filter((u) => {
        if (!u?.username) return false;
        if (!q) return true;
        return (
          u.username.toLowerCase().includes(q) ||
          String(u.displayName || "").toLowerCase().includes(q) ||
          String(u.departmentName || "").toLowerCase().includes(q)
        );
      })
      .slice(0, 7);
  }, [trigger, users]);

  function refreshTrigger(nextText, caretPos) {
    const found = findMentionTrigger(nextText, caretPos);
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
    const text = String(value || "");
    const token = `@${user.username} `;
    const nextText = text.slice(0, trigger.start) + token + text.slice(trigger.end);
    const nextCaret = trigger.start + token.length;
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
    if (trigger && candidates.length > 0) {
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
        className={className}
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onClick={(e) => refreshTrigger(e.target.value, e.target.selectionStart ?? e.target.value.length)}
        onBlur={() => window.setTimeout(() => setTrigger(null), 150)}
        {...rest}
      />
      {trigger && candidates.length > 0 ? (
        <div className="mention-popover" role="listbox" aria-label="选择要提及的同事">
          {candidates.map((user, idx) => (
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
            >
              <Avatar name={user.displayName || user.username} seed={user.username} size={22} />
              <span className="mention-option-name">{user.displayName || user.username}</span>
              <span className="mention-option-user">@{user.username}</span>
              {user.departmentName ? <span className="mention-option-dept">{user.departmentName}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
