import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  getMentionLabel,
  groupUsersByDepartment,
  loadRecentMentionIds,
  rankMentionCandidates,
  recordRecentMention
} from "../mentions.js";
import { Checkbox, MobilePickerSheet, useAnchoredPopover, useDismissOnOutsideAndEsc } from "./FormControls.jsx";
import { useIsMobile } from "../useIsMobile.js";
import { Icon } from "./Icons.jsx";
import { Avatar } from "./UI.jsx";

/**
 * Compact enterprise `@` colleague selector (replaces flat 50-chip walls).
 * Inline bar displays only currently mentioned colleagues as removable chips + a sleek trigger.
 * Clicking opens a Portal-rendered searchable, department-grouped multi-select popover.
 */
export function MentionPicker({
  users = [],
  mentionedUsers = [],
  currentUser = null,
  triggerLabel = "提及同事",
  onAdd,
  onRemove,
  onMention
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [deptFilter, setDeptFilter] = useState("all");
  const [recentIds, setRecentIds] = useState(() => loadRecentMentionIds());
  const [activeSearchIdx, setActiveSearchIdx] = useState(0);

  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const searchRef = useRef(null);

  const validUsers = useMemo(
    () => (Array.isArray(users) ? users.filter((u) => u && (u.displayName || u.username)) : []),
    [users]
  );

  const duplicateNames = useMemo(() => {
    const counts = new Map();
    for (const u of validUsers) {
      const name = String(u?.displayName || "").trim();
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
    return counts;
  }, [validUsers]);

  const selectedIdSet = useMemo(
    () => new Set((mentionedUsers || []).map((u) => u?.id).filter((id) => id !== undefined && id !== null)),
    [mentionedUsers]
  );

  const currentDeptId = currentUser?.departmentId || null;

  const deptGroups = useMemo(
    () => groupUsersByDepartment(validUsers, currentDeptId),
    [validUsers, currentDeptId]
  );

  const recentUsers = useMemo(() => {
    if (!recentIds.length) return [];
    const byId = new Map(validUsers.map((u) => [Number(u.id), u]));
    return recentIds.map((id) => byId.get(Number(id))).filter(Boolean).slice(0, 6);
  }, [recentIds, validUsers]);

  const searchResults = useMemo(() => {
    if (!query.trim()) return [];
    return rankMentionCandidates(validUsers, {
      query,
      recentIds,
      currentDeptId
    });
  }, [validUsers, query, recentIds, currentDeptId]);

  const visibleGroups = useMemo(() => {
    if (deptFilter === "all") return deptGroups;
    return deptGroups.filter((g) => g.key === deptFilter);
  }, [deptGroups, deptFilter]);

  const safeMentionedUsers = Array.isArray(mentionedUsers) ? mentionedUsers : [];

  const closePopoverWithFocus = useCallback(() => {
    setOpen(false);
    window.setTimeout(() => triggerRef.current?.focus(), 0);
  }, []);

  const closePopoverSilent = useCallback(() => {
    setOpen(false);
  }, []);

  const isMobile = useIsMobile(768);
  const popRefs = useMemo(() => [triggerRef, popoverRef], []);
  useDismissOnOutsideAndEsc(open && !isMobile, popRefs, closePopoverSilent);

  const popStyle = useAnchoredPopover(triggerRef, popoverRef, open && !isMobile, {
    minWidth: 344,
    matchTriggerWidth: false,
    maxHeight: 410,
    zIndex: 1120
  });

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setDeptFilter("all");
    setActiveSearchIdx(0);
    setRecentIds(loadRecentMentionIds());
    if (!isMobile) {
      window.setTimeout(() => searchRef.current?.focus(), 20);
    }
  }, [open, isMobile]);

  useEffect(() => {
    setActiveSearchIdx(0);
  }, [query]);

  if (!validUsers.length) return null;

  function handleToggleUser(user) {
    if (!user) return;
    const isSelected = selectedIdSet.has(user.id);
    if (isSelected) {
      onRemove?.(user);
    } else {
      recordRecentMention(user.id);
      setRecentIds(loadRecentMentionIds());
      if (onAdd) onAdd(user);
      else onMention?.(user);
    }
  }

  function handleSearchKeyDown(event) {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if (!query.trim() || !searchResults.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveSearchIdx((i) => (i + 1) % searchResults.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveSearchIdx((i) => (i - 1 + searchResults.length) % searchResults.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      handleToggleUser(searchResults[activeSearchIdx] || searchResults[0]);
      setQuery("");
    }
  }

  function renderUserRow(user, showDeptBadge = false, isHighlighted = false) {
    const label = getMentionLabel(user);
    const checked = selectedIdSet.has(user.id);
    const isDup = user.displayName && (duplicateNames.get(user.displayName) || 0) > 1;
    const subParts = [user.jobTitle, isDup ? `@${user.username}` : ""].filter(Boolean).join(" · ");
    return (
      <div
        key={user.id}
        role="option"
        tabIndex={0}
        aria-selected={checked}
        className={`mention-picker-row ${checked ? "selected" : ""} ${isHighlighted ? "active" : ""}`}
        onClick={() => handleToggleUser(user)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleToggleUser(user);
          }
        }}
      >
        <Checkbox checked={checked} readOnly />
        <Avatar name={label} seed={user.username || label} size={22} />
        <div className="mention-picker-row-info">
          <span className="mention-picker-row-name">{label}</span>
          {subParts ? <span className="mention-picker-row-title">{subParts}</span> : null}
        </div>
        {showDeptBadge && user.departmentName ? (
          <span className="mention-option-dept">{user.departmentName}</span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mention-picker-bar">
      {safeMentionedUsers.map((user) => {
        const label = getMentionLabel(user);
        const tooltip = [label, user.departmentName, user.jobTitle].filter(Boolean).join(" · ");
        return (
          <span key={user.id ?? label} className="mention-selected-chip" data-tooltip={tooltip}>
            <Avatar name={label} seed={user.username || label} size={18} />
            <span className="mention-selected-name">@{label}</span>
            {onRemove ? (
              <button
                type="button"
                className="mention-selected-remove"
                aria-label={`移除 @${label}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(user);
                }}
              >
                <Icon.X size={11} />
              </button>
            ) : null}
          </span>
        );
      })}

      <button
        ref={triggerRef}
        type="button"
        className={`mention-add-btn ${open ? "open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon.At size={12} />
        <span>{safeMentionedUsers.length > 0 ? "添加" : triggerLabel}</span>
      </button>

      {open && typeof document !== "undefined"
        ? (() => {
            const innerContent = (
              <>
                {/* Search Bar */}
                <div className="mention-picker-search">
                  <Icon.Search size={13} className="mention-picker-search-icon" />
                  <input
                    ref={searchRef}
                    type="text"
                    className="mention-picker-search-input"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={handleSearchKeyDown}
                    placeholder="搜索姓名、拼音、职位或部门…"
                  />
                  {query ? (
                    <button
                      type="button"
                      className="mention-picker-search-clear"
                      aria-label="清空搜索"
                      onClick={() => {
                        setQuery("");
                        searchRef.current?.focus();
                      }}
                    >
                      <Icon.X size={12} />
                    </button>
                  ) : null}
                </div>

                {/* Department Filter Tabs */}
                {!query.trim() && deptGroups.length > 1 ? (
                  <div
                    className="mention-dept-tabs"
                    role="tablist"
                    aria-label="按部门筛选"
                    onWheel={(e) => {
                      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                        e.preventDefault();
                        e.currentTarget.scrollLeft += e.deltaY;
                      }
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={deptFilter === "all"}
                      className={`mention-dept-tab ${deptFilter === "all" ? "active" : ""}`}
                      onClick={() => setDeptFilter("all")}
                    >
                      全部 ({validUsers.length})
                    </button>
                    {deptGroups.map((group) => (
                      <button
                        key={group.key}
                        type="button"
                        role="tab"
                        aria-selected={deptFilter === group.key}
                        className={`mention-dept-tab ${deptFilter === group.key ? "active" : ""}`}
                        onClick={() => setDeptFilter(group.key)}
                      >
                        {group.isOwnDept ? `本部门 · ${group.name}` : group.name}
                      </button>
                    ))}
                  </div>
                ) : null}

                {/* People List */}
                <div className="mention-picker-list" role="listbox" aria-multiselectable="true">
                  {query.trim() ? (
                    searchResults.length > 0 ? (
                      searchResults.map((u, idx) => renderUserRow(u, true, idx === activeSearchIdx))
                    ) : (
                      <div className="mention-picker-empty">未找到匹配「{query.trim()}」的同事</div>
                    )
                  ) : (
                    <>
                      {deptFilter === "all" && recentUsers.length > 0 ? (
                        <div className="mention-recent-section">
                          <div className="mention-group-label">最近提及</div>
                          <div className="mention-recent-chips">
                            {recentUsers.map((u) => {
                              const label = getMentionLabel(u);
                              const checked = selectedIdSet.has(u.id);
                              return (
                                <button
                                  key={u.id}
                                  type="button"
                                  className={`mention-recent-chip ${checked ? "selected" : ""}`}
                                  onClick={() => handleToggleUser(u)}
                                >
                                  <Avatar name={label} seed={u.username || label} size={18} />
                                  <span>{label}</span>
                                  {checked ? <Icon.Check size={11} /> : null}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}

                      {visibleGroups.map((group) => (
                        <div key={group.key} className="mention-dept-group">
                          <div className="mention-group-label">
                            <span>{group.name}</span>
                            {group.isOwnDept ? <span className="mention-own-dept-tag">本部门</span> : null}
                            <span className="mention-group-count tabular">{group.users.length}</span>
                          </div>
                          {group.users.map((u) => renderUserRow(u, false))}
                        </div>
                      ))}
                    </>
                  )}
                </div>

                {/* Footer */}
                <div className="mention-picker-footer">
                  <span className="mention-picker-summary">
                    {safeMentionedUsers.length > 0 ? `已提及 ${safeMentionedUsers.length} 人` : "支持多选，点击即可切换"}
                  </span>
                  <button type="button" className="btn btn-primary btn-sm" style={{ height: 30, padding: "0 12px" }} onClick={closePopoverWithFocus}>
                    完成
                  </button>
                </div>
              </>
            );

            return isMobile ? (
              <MobilePickerSheet
                open={open}
                title="选择要提及的同事"
                ariaLabel="选择要提及的同事"
                panelRef={popoverRef}
                onClose={closePopoverSilent}
              >
                <div className="mention-picker-mobile-wrap">{innerContent}</div>
              </MobilePickerSheet>
            ) : createPortal(
              <div
                ref={popoverRef}
                className="mention-picker-pop"
                style={popStyle}
                role="dialog"
                aria-label="选择要提及的同事"
                onClick={(e) => e.stopPropagation()}
              >
                {innerContent}
              </div>,
              document.body
            );
          })()
        : null}
    </div>
  );
}
