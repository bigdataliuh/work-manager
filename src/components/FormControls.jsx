import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { dateKey, dayLabel, getIsoWeekInfo, getMonday, shiftDayKey } from "../data.js";
import { useIsMobile } from "../useIsMobile.js";
import { Icon } from "./Icons.jsx";

export function MobilePickerSheet({ open, title, onClose, panelRef, role = "dialog", ariaLabel, children }) {
  useEffect(() => {
    if (!open) return undefined;
    function onKeyDown(event) {
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        onClose?.();
      }
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="mobile-sheet-backdrop"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onClose?.();
      }}
    >
      <div
        ref={panelRef}
        className="mobile-sheet-panel"
        role={role}
        aria-modal="true"
        aria-label={ariaLabel || title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-grab-handle" aria-hidden="true" />
        <div className="mobile-sheet-header">
          <span className="mobile-sheet-title">{title || ariaLabel || "请选择"}</span>
          <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="关闭" onClick={onClose}>
            <Icon.X size={16} />
          </button>
        </div>
        <div className="mobile-sheet-body">{children}</div>
      </div>
    </div>,
    document.body
  );
}

// Shared fixed-position portal popover with smart viewport collision & upward flip.
export function useAnchoredPopover(triggerRef, popoverRef, open, { minWidth = 140, matchTriggerWidth = true, maxHeight = 280, zIndex = 1100 } = {}) {
  const [style, setStyle] = useState({ position: "fixed", top: -9999, left: -9999, visibility: "hidden" });

  const reposition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const safeMaxW = Math.max(160, Math.min(360, vw - 16));
    const popHeight = Math.min(popoverRef.current?.offsetHeight || maxHeight, maxHeight);
    const desiredWidth = matchTriggerWidth ? Math.max(rect.width, minWidth) : minWidth;
    const width = Math.min(desiredWidth, safeMaxW);

    const spaceBelow = vh - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < Math.min(popHeight, 220) && spaceAbove > spaceBelow;

    let top = openUp ? Math.max(8, rect.top - popHeight - 6) : rect.bottom + 6;
    if (!openUp && top + popHeight > vh - 8) {
      top = Math.max(8, vh - popHeight - 8);
    }

    let left = rect.left;
    if (left + width > vw - 8) {
      left = Math.max(8, rect.right - width);
    }
    if (left < 8) left = 8;

    setStyle({
      position: "fixed",
      top,
      left,
      minWidth: Math.min(matchTriggerWidth ? rect.width : minWidth, safeMaxW),
      width: matchTriggerWidth ? undefined : width,
      maxWidth: safeMaxW,
      zIndex,
      visibility: "visible"
    });
  }, [triggerRef, popoverRef, minWidth, matchTriggerWidth, maxHeight, zIndex]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    reposition();
    const raf = window.requestAnimationFrame(reposition);
    return () => window.cancelAnimationFrame(raf);
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return undefined;
    const onResize = () => reposition();
    const onScroll = (event) => {
      // Ignore scrolling inside the popover's own scrollable list to avoid unnecessary re-renders
      if (popoverRef.current && event.target instanceof Node && popoverRef.current.contains(event.target)) return;
      reposition();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);

    let ro = null;
    if (typeof ResizeObserver === "function" && popoverRef.current) {
      ro = new ResizeObserver(() => reposition());
      ro.observe(popoverRef.current);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      ro?.disconnect();
    };
  }, [open, popoverRef, reposition]);

  return style;
}

export function useDismissOnOutsideAndEsc(open, refs, onClose) {
  const refsRef = useRef(refs);
  const onCloseRef = useRef(onClose);
  refsRef.current = refs;
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    function onPointerDown(event) {
      if ((refsRef.current || []).some((ref) => ref?.current && ref.current.contains(event.target))) return;
      onCloseRef.current?.();
    }
    function onKeyDown(event) {
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        onCloseRef.current?.();
      }
    }
    // Use pointerdown (plus touchstart fallback) so iOS Safari outside taps dismiss popovers reliably
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown, { passive: true });
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);
}

/**
 * Custom Linear/Feishu-style Select dropdown replacing native OS <select>.
 * options: Array<{ value: string|number, label: string, sub?: string, color?: string, disabled?: boolean }>
 */
export function CustomSelect({
  id,
  value,
  onChange,
  options = [],
  placeholder = "请选择…",
  variant = "field", // "field" | "compact" | "sm"
  disabled = false,
  searchable,
  className = "",
  style,
  ariaLabel
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(-1);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const searchRef = useRef(null);
  const isMobile = useIsMobile(768);

  const normalizedOptions = useMemo(
    () =>
      (Array.isArray(options) ? options : []).map((opt) =>
        typeof opt === "string" || typeof opt === "number"
          ? { value: String(opt), label: String(opt) }
          : {
              ...(opt || {}),
              value: opt?.value === null || opt?.value === undefined ? "" : String(opt.value),
              label: String(opt?.label ?? "")
            }
      ),
    [options]
  );

  const currentValue = value === null || value === undefined ? "" : String(value);
  const selectedOption = normalizedOptions.find((opt) => opt.value === currentValue) || null;
  const showSearch = searchable ?? normalizedOptions.length >= 9;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return normalizedOptions;
    return normalizedOptions.filter(
      (opt) => opt.label.toLowerCase().includes(q) || String(opt.sub || "").toLowerCase().includes(q)
    );
  }, [normalizedOptions, query]);

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  useDismissOnOutsideAndEsc(open && !isMobile, [triggerRef, popoverRef], close);
  const popoverStyle = useAnchoredPopover(triggerRef, popoverRef, open && !isMobile, {
    minWidth: variant === "sm" ? 116 : 156,
    matchTriggerWidth: true,
    maxHeight: 290
  });

  const filteredRef = useRef(filtered);
  filteredRef.current = filtered;

  useEffect(() => {
    if (!open || !showSearch || isMobile) return undefined;
    const timer = window.setTimeout(() => searchRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open, showSearch, isMobile]);

  useEffect(() => {
    if (!open) return;
    const idx = filteredRef.current.findIndex((opt) => opt.value === currentValue);
    setActiveIdx(idx >= 0 ? idx : 0);
  }, [open, query, currentValue]);

  useEffect(() => {
    if (!open || !popoverRef.current) return;
    const activeNode = popoverRef.current.querySelector(".cselect-option.active");
    activeNode?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open]);

  function findNextEnabledIndex(startIdx, delta) {
    if (!filtered.length) return -1;
    for (let step = 1; step <= filtered.length; step += 1) {
      const idx = (startIdx + delta * step + filtered.length * 2) % filtered.length;
      if (!filtered[idx]?.disabled) return idx;
    }
    return startIdx;
  }

  function selectOption(opt) {
    if (!opt || opt.disabled) return;
    onChange?.(opt.value);
    close();
    window.setTimeout(() => triggerRef.current?.focus(), 0);
  }

  function handleKeyDown(event) {
    if (disabled) return;
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if (!open) {
      if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (event.key === "Tab") {
      close();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIdx((i) => findNextEnabledIndex(i < 0 ? -1 : i, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIdx((i) => findNextEnabledIndex(i < 0 ? 0 : i, -1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      selectOption(filtered[activeIdx] || filtered.find((o) => !o.disabled));
    }
  }

  const triggerCls = `cselect-trigger cselect-${variant} ${open ? "open" : ""} ${disabled ? "disabled" : ""} ${className}`.trim();

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        disabled={disabled}
        className={triggerCls}
        style={style}
        onClick={() => !disabled && setOpen((prev) => !prev)}
        onKeyDown={handleKeyDown}
      >
        <span className={`cselect-value ${selectedOption ? "" : "placeholder"}`}>
          {selectedOption?.color ? <span className="pill-dot" style={{ background: selectedOption.color }} /> : null}
          <span className="cselect-value-text">{selectedOption ? selectedOption.label : placeholder}</span>
        </span>
        <Icon.ChevronDown size={14} className={`cselect-chevron ${open ? "open" : ""}`} />
      </button>

      {open && typeof document !== "undefined"
        ? isMobile
          ? (
              <MobilePickerSheet
                open={open}
                title={ariaLabel || placeholder}
                ariaLabel={ariaLabel || placeholder}
                role="listbox"
                panelRef={popoverRef}
                onClose={close}
              >
                {showSearch ? (
                  <div className="cselect-search mobile-sheet-search">
                    <Icon.Search size={14} className="cselect-search-icon" />
                    <input
                      ref={searchRef}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={handleKeyDown}
                      placeholder="搜索选项…"
                      aria-label="搜索选项"
                    />
                  </div>
                ) : null}
                <div className="cselect-list mobile-sheet-list">
                  {!filtered.length ? (
                    <div className="cselect-empty">无匹配选项</div>
                  ) : (
                    filtered.map((opt, idx) => {
                      const isSelected = opt.value === currentValue;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          disabled={opt.disabled}
                          className={`cselect-option mobile-sheet-option ${isSelected ? "selected" : ""} ${idx === activeIdx ? "active" : ""}`}
                          onClick={() => selectOption(opt)}
                        >
                          <span className="cselect-option-main">
                            {opt.color ? <span className="pill-dot" style={{ background: opt.color }} /> : null}
                            <span className="cselect-option-label">{opt.label}</span>
                            {opt.sub ? <span className="cselect-option-sub">{opt.sub}</span> : null}
                          </span>
                          {isSelected ? <Icon.Check size={16} className="cselect-check" /> : null}
                        </button>
                      );
                    })
                  )}
                </div>
              </MobilePickerSheet>
            )
          : createPortal(
              <div ref={popoverRef} className="cselect-menu" style={popoverStyle} role="listbox" aria-label={ariaLabel || placeholder} onClick={(e) => e.stopPropagation()}>
                {showSearch ? (
                  <div className="cselect-search">
                    <Icon.Search size={13} className="cselect-search-icon" />
                    <input
                      ref={searchRef}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={handleKeyDown}
                      placeholder="搜索选项…"
                      aria-label="搜索选项"
                    />
                  </div>
                ) : null}
                <div className="cselect-list">
                  {!filtered.length ? (
                    <div className="cselect-empty">无匹配选项</div>
                  ) : (
                    filtered.map((opt, idx) => {
                      const isSelected = opt.value === currentValue;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          disabled={opt.disabled}
                          className={`cselect-option ${isSelected ? "selected" : ""} ${idx === activeIdx ? "active" : ""}`}
                          onMouseEnter={() => setActiveIdx(idx)}
                          onClick={() => selectOption(opt)}
                        >
                          <span className="cselect-option-main">
                            {opt.color ? <span className="pill-dot" style={{ background: opt.color }} /> : null}
                            <span className="cselect-option-label">{opt.label}</span>
                            {opt.sub ? <span className="cselect-option-sub">{opt.sub}</span> : null}
                          </span>
                          {isSelected ? <Icon.Check size={14} className="cselect-check" /> : null}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>,
              document.body
            )
        : null}
    </>
  );
}

/**
 * Custom Date Picker replacing native OS <input type="date">.
 */
export function CustomDatePicker({
  id,
  value = "",
  onChange,
  placeholder = "选择日期",
  variant = "field", // "field" | "sm"
  disabled = false,
  clearable = false,
  className = "",
  style,
  ariaLabel
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const isMobile = useIsMobile(768);

  // Recompute `today` whenever picker opens so overnight tabs never show yesterday as "今天"
  const today = useMemo(() => (open ? new Date() : new Date()), [open]);
  const todayStr = useMemo(() => dateKey(today), [today]);

  const initialCursor = useMemo(() => {
    if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const parsed = new Date(`${value}T00:00:00`);
      if (!Number.isNaN(parsed.getTime())) return { year: parsed.getFullYear(), month: parsed.getMonth() };
    }
    return { year: today.getFullYear(), month: today.getMonth() };
  }, [value, today]);

  const [cursor, setCursor] = useState(initialCursor);

  useEffect(() => {
    if (open) setCursor(initialCursor);
  }, [open, initialCursor]);

  const close = useCallback(() => setOpen(false), []);
  useDismissOnOutsideAndEsc(open && !isMobile, [triggerRef, popoverRef], close);
  const popoverStyle = useAnchoredPopover(triggerRef, popoverRef, open && !isMobile, {
    minWidth: 272,
    matchTriggerWidth: false,
    maxHeight: 350
  });

  const gridDays = useMemo(() => {
    const firstOfMonth = new Date(cursor.year, cursor.month, 1);
    const startDow = (firstOfMonth.getDay() + 6) % 7; // 0=Mon..6=Sun
    const gridStart = new Date(cursor.year, cursor.month, 1 - startDow);
    return Array.from({ length: 42 }, (_, idx) => {
      const dt = new Date(gridStart);
      dt.setDate(gridStart.getDate() + idx);
      return {
        date: dt,
        key: dateKey(dt),
        inMonth: dt.getMonth() === cursor.month
      };
    });
  }, [cursor]);

  const formattedDisplay = useMemo(() => {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
    const dt = new Date(`${value}T00:00:00`);
    if (Number.isNaN(dt.getTime())) return value;
    return `${value}（${dayLabel(dt)}）`;
  }, [value]);

  function stepMonth(delta) {
    setCursor((prev) => {
      const dt = new Date(prev.year, prev.month + delta, 1);
      return { year: dt.getFullYear(), month: dt.getMonth() };
    });
  }

  function pickDay(key) {
    onChange?.(key);
    close();
  }

  const nextMonday = useMemo(() => {
    const dow = today.getDay() === 0 ? 7 : today.getDay();
    return shiftDayKey(todayStr, 8 - dow);
  }, [today, todayStr]);

  const { thisFriday, fridayLabel } = useMemo(() => {
    const dow = today.getDay() === 0 ? 7 : today.getDay();
    const diff = 5 - dow;
    return {
      thisFriday: shiftDayKey(todayStr, diff >= 0 ? diff : diff + 7),
      fridayLabel: diff >= 0 ? "本周五" : "下周五"
    };
  }, [today, todayStr]);

  return (
    <>
      <div className="cdate-trigger-wrap" style={style}>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel || placeholder}
          aria-expanded={open}
          className={`cselect-trigger cselect-${variant} ${open ? "open" : ""} ${disabled ? "disabled" : ""} ${className}`.trim()}
          style={{ width: "100%", paddingRight: clearable && value ? 30 : undefined }}
          onClick={() => !disabled && setOpen((prev) => !prev)}
        >
          <span className={`cselect-value tabular ${formattedDisplay ? "" : "placeholder"}`}>
            <Icon.Calendar size={14} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
            <span className="cselect-value-text">{formattedDisplay || placeholder}</span>
          </span>
          {!(clearable && value) ? (
            <Icon.ChevronDown size={14} className={`cselect-chevron ${open ? "open" : ""}`} />
          ) : null}
        </button>
        {clearable && value && !disabled ? (
          <button
            type="button"
            className="cdate-clear cdate-clear-btn"
            aria-label="清除日期"
            onClick={(e) => {
              e.stopPropagation();
              onChange?.("");
            }}
          >
            <Icon.X size={12} />
          </button>
        ) : null}
      </div>

      {open && typeof document !== "undefined"
        ? (() => {
            const content = (
              <>
                <div className="cdate-presets">
                  <button type="button" className="cdate-preset-btn" onClick={() => pickDay(todayStr)}>今天</button>
                  <button type="button" className="cdate-preset-btn" onClick={() => pickDay(shiftDayKey(todayStr, 1))}>明天</button>
                  <button type="button" className="cdate-preset-btn" onClick={() => pickDay(thisFriday)}>{fridayLabel}</button>
                  <button type="button" className="cdate-preset-btn" onClick={() => pickDay(nextMonday)}>下周一</button>
                </div>
                <div className="cdate-head">
                  <div style={{ display: "flex", gap: 2 }}>
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="上一年" data-tooltip="上一年" onClick={() => stepMonth(-12)}>
                      <Icon.ChevronLeft size={13} />
                    </button>
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="上个月" data-tooltip="上个月" onClick={() => stepMonth(-1)}>
                      <Icon.ChevronLeft size={15} />
                    </button>
                  </div>
                  <span className="cdate-month-label tabular">{cursor.year} 年 {cursor.month + 1} 月</span>
                  <div style={{ display: "flex", gap: 2 }}>
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="下个月" data-tooltip="下个月" onClick={() => stepMonth(1)}>
                      <Icon.ChevronRight size={15} />
                    </button>
                    <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="下一年" data-tooltip="下一年" onClick={() => stepMonth(12)}>
                      <Icon.ChevronRight size={13} />
                    </button>
                  </div>
                </div>
                <div className="cdate-weekdays">
                  {["一", "二", "三", "四", "五", "六", "日"].map((d) => <span key={d}>{d}</span>)}
                </div>
                <div className="cdate-grid">
                  {gridDays.map(({ date, key, inMonth }) => (
                    <button
                      key={key}
                      type="button"
                      className={`cdate-day tabular ${inMonth ? "" : "outside"} ${key === todayStr ? "today" : ""} ${key === value ? "selected" : ""}`}
                      onClick={() => pickDay(key)}
                    >
                      {date.getDate()}
                    </button>
                  ))}
                </div>
              </>
            );
            return isMobile ? (
              <MobilePickerSheet open={open} title={ariaLabel || placeholder} ariaLabel="选择日期" panelRef={popoverRef} onClose={close}>
                <div className="mobile-sheet-cal">{content}</div>
              </MobilePickerSheet>
            ) : createPortal(
              <div ref={popoverRef} className="cdate-popover" style={popoverStyle} role="dialog" aria-label="选择日期" onClick={(e) => e.stopPropagation()}>
                {content}
              </div>,
              document.body
            );
          })()
        : null}
    </>
  );
}

/**
 * Custom Time Picker replacing native OS <input type="time">.
 */
const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
const MINUTES = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, "0"));
const TIME_PRESETS = ["08:30", "09:00", "09:30", "16:30", "17:30", "18:00"];

export function CustomTimePicker({
  id,
  value = "09:00",
  onChange,
  variant = "sm",
  disabled = false,
  className = "",
  style,
  ariaLabel
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const isMobile = useIsMobile(768);

  const [curHour, curMin] = useMemo(() => {
    const match = String(value || "09:00").match(/^(\d{2}):(\d{2})$/);
    return match ? [match[1], match[2]] : ["09", "00"];
  }, [value]);

  const close = useCallback(() => setOpen(false), []);
  useDismissOnOutsideAndEsc(open && !isMobile, [triggerRef, popoverRef], close);
  const popoverStyle = useAnchoredPopover(triggerRef, popoverRef, open && !isMobile, {
    minWidth: 210,
    matchTriggerWidth: false,
    maxHeight: 280
  });

  useEffect(() => {
    if (!open) return;
    window.setTimeout(() => {
      popoverRef.current?.querySelectorAll(".ctime-cell.selected").forEach((el) => {
        const list = el.parentElement;
        if (list) {
          list.scrollTop = Math.max(0, el.offsetTop - list.clientHeight / 2 + el.clientHeight / 2);
        }
      });
    }, 0);
  }, [open]);

  function setHour(h) {
    onChange?.(`${h}:${curMin}`);
  }

  function setMinute(m) {
    onChange?.(`${curHour}:${m}`);
    close();
  }

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel || "选择时间"}
        aria-expanded={open}
        className={`cselect-trigger cselect-${variant} ${open ? "open" : ""} ${disabled ? "disabled" : ""} ${className}`.trim()}
        style={style}
        onClick={() => !disabled && setOpen((prev) => !prev)}
      >
        <span className="cselect-value tabular">
          <Icon.Clock size={13} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
          <span className="cselect-value-text">{curHour}:{curMin}</span>
        </span>
        <Icon.ChevronDown size={13} className={`cselect-chevron ${open ? "open" : ""}`} />
      </button>

      {open && typeof document !== "undefined"
        ? (() => {
            const content = (
              <>
                <div className="cdate-presets" style={{ marginBottom: 8 }}>
                  {TIME_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`cdate-preset-btn tabular ${value === preset ? "active" : ""}`}
                      onClick={() => {
                        onChange?.(preset);
                        close();
                      }}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
                <div className="ctime-cols">
                  <div className="ctime-col">
                    <div className="ctime-col-head">时</div>
                    <div className="ctime-col-list">
                      {HOURS.map((h) => (
                        <button
                          key={h}
                          type="button"
                          className={`ctime-cell tabular ${h === curHour ? "selected" : ""}`}
                          onClick={() => setHour(h)}
                        >
                          {h}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="ctime-col">
                    <div className="ctime-col-head">分</div>
                    <div className="ctime-col-list">
                      {MINUTES.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={`ctime-cell tabular ${m === curMin ? "selected" : ""}`}
                          onClick={() => setMinute(m)}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            );
            return isMobile ? (
              <MobilePickerSheet open={open} title={ariaLabel || "选择时间"} ariaLabel="选择时间" panelRef={popoverRef} onClose={close}>
                <div className="mobile-sheet-cal">{content}</div>
              </MobilePickerSheet>
            ) : createPortal(
              <div ref={popoverRef} className="ctime-popover" style={popoverStyle} role="dialog" aria-label="选择时间" onClick={(e) => e.stopPropagation()}>
                {content}
              </div>,
              document.body
            );
          })()
        : null}
    </>
  );
}

/**
 * Custom Smooth Toggle Switch replacing native checkboxes on settings/flags.
 */
export function Switch({ checked = false, onChange, disabled = false, ariaLabel }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`cswitch ${checked ? "checked" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange?.(!checked);
      }}
    >
      <span className="cswitch-thumb" />
    </button>
  );
}

/**
 * Custom Rounded Checkbox replacing native OS checkboxes in selectable cards/lists.
 */
export function Checkbox({ checked = false, indeterminate = false, onChange, readOnly = false, ariaLabel }) {
  const isActive = Boolean(checked || indeterminate);
  return (
    <span
      role="checkbox"
      aria-checked={indeterminate ? "mixed" : Boolean(checked)}
      aria-label={ariaLabel}
      tabIndex={readOnly ? -1 : 0}
      className={`ccheckbox ${isActive ? "checked" : ""}`}
      onClick={(e) => {
        if (readOnly) return;
        e.stopPropagation();
        onChange?.(!checked);
      }}
      onKeyDown={(e) => {
        if (readOnly) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onChange?.(!checked);
        }
      }}
    >
      {indeterminate ? <Icon.Minus size={11} strokeWidth={3} /> : checked ? <Icon.Check size={11} strokeWidth={3} /> : null}
    </span>
  );
}

/**
 * Custom Week Picker with ISO week column, whole-week hover highlight & quick presets.
 * value: Monday ISO date key ("YYYY-MM-DD")
 */
export function CustomWeekPicker({
  id,
  value, // monday YYYY-MM-DD
  onChange,
  variant = "field", // "field" | "compact" | "sm"
  disabled = false,
  className = "",
  style,
  ariaLabel = "选择统计周次"
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const isMobile = useIsMobile(768);

  const today = useMemo(() => (open ? new Date() : new Date()), [open]);
  const thisMondayStr = useMemo(() => dateKey(getMonday(today)), [today]);
  const selectedMonday = useMemo(() => {
    if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const dt = new Date(`${value}T00:00:00`);
      if (!Number.isNaN(dt.getTime())) return dateKey(getMonday(dt));
    }
    return thisMondayStr;
  }, [value, thisMondayStr]);
  const selectedSunday = shiftDayKey(selectedMonday, 6);
  const selectedWeekInfo = useMemo(() => getIsoWeekInfo(selectedMonday), [selectedMonday]);

  const initialCursor = useMemo(() => {
    const dt = new Date(`${selectedMonday}T00:00:00`);
    return Number.isNaN(dt.getTime())
      ? { year: today.getFullYear(), month: today.getMonth() }
      : { year: dt.getFullYear(), month: dt.getMonth() };
  }, [selectedMonday, today]);

  const [cursor, setCursor] = useState(initialCursor);

  useEffect(() => {
    if (open) setCursor(initialCursor);
  }, [open, initialCursor]);

  const close = useCallback(() => setOpen(false), []);
  useDismissOnOutsideAndEsc(open && !isMobile, [triggerRef, popoverRef], close);
  const popoverStyle = useAnchoredPopover(triggerRef, popoverRef, open && !isMobile, {
    minWidth: 308,
    matchTriggerWidth: false,
    maxHeight: 370
  });

  const weekRows = useMemo(() => {
    const firstOfMonth = new Date(cursor.year, cursor.month, 1);
    const startDow = (firstOfMonth.getDay() + 6) % 7;
    const gridStart = new Date(cursor.year, cursor.month, 1 - startDow);
    return Array.from({ length: 6 }, (_, rowIdx) => {
      const mondayDt = new Date(gridStart);
      mondayDt.setDate(gridStart.getDate() + rowIdx * 7);
      const mondayKey = dateKey(mondayDt);
      const iso = getIsoWeekInfo(mondayKey);
      const days = Array.from({ length: 7 }, (_, colIdx) => {
        const dt = new Date(mondayDt);
        dt.setDate(mondayDt.getDate() + colIdx);
        return { date: dt, key: dateKey(dt), inMonth: dt.getMonth() === cursor.month };
      });
      return { mondayKey, iso, days };
    });
  }, [cursor]);

  function stepMonth(delta) {
    setCursor((prev) => {
      const dt = new Date(prev.year, prev.month + delta, 1);
      return { year: dt.getFullYear(), month: dt.getMonth() };
    });
  }

  function pickWeek(mondayKey) {
    onChange?.(mondayKey);
    close();
  }

  const shortRange = `${selectedMonday.slice(5).replace("-", "/")}~${selectedSunday.slice(5).replace("-", "/")}`;
  const fullLabel = `${selectedWeekInfo.year}年第${selectedWeekInfo.week}周 · ${selectedMonday} ~ ${selectedSunday}`;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        data-tooltip={fullLabel}
        aria-label={ariaLabel}
        aria-expanded={open}
        className={`cselect-trigger cselect-${variant} ${open ? "open" : ""} ${disabled ? "disabled" : ""} ${className}`.trim()}
        style={{ padding: "0 8px 0 9px", gap: 4, ...style }}
        onClick={() => !disabled && setOpen((prev) => !prev)}
      >
        <span className="cselect-value tabular" style={{ gap: 5 }}>
          <Icon.Calendar size={13} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
          <span className="cselect-value-text" style={{ fontSize: 12.5 }}>
            第{selectedWeekInfo.week}周 {shortRange}
          </span>
        </span>
        <Icon.ChevronDown size={13} className={`cselect-chevron ${open ? "open" : ""}`} />
      </button>

      {open && typeof document !== "undefined"
        ? (() => {
            const content = (
              <>
                <div className="cdate-presets">
                  <button type="button" className={`cdate-preset-btn ${selectedMonday === thisMondayStr ? "active" : ""}`} onClick={() => pickWeek(thisMondayStr)}>本周</button>
                  <button type="button" className={`cdate-preset-btn ${selectedMonday === shiftDayKey(thisMondayStr, -7) ? "active" : ""}`} onClick={() => pickWeek(shiftDayKey(thisMondayStr, -7))}>上周</button>
                  <button type="button" className={`cdate-preset-btn ${selectedMonday === shiftDayKey(thisMondayStr, -14) ? "active" : ""}`} onClick={() => pickWeek(shiftDayKey(thisMondayStr, -14))}>上上周</button>
                  <button type="button" className={`cdate-preset-btn ${selectedMonday === shiftDayKey(thisMondayStr, 7) ? "active" : ""}`} onClick={() => pickWeek(shiftDayKey(thisMondayStr, 7))}>下周</button>
                </div>
                <div className="cdate-head">
                  <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="上个月" onClick={() => stepMonth(-1)}>
                    <Icon.ChevronLeft size={15} />
                  </button>
                  <span className="cdate-month-label tabular">{cursor.year} 年 {cursor.month + 1} 月</span>
                  <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="下个月" onClick={() => stepMonth(1)}>
                    <Icon.ChevronRight size={15} />
                  </button>
                </div>
                <div className="cweek-header">
                  <span>周次</span>
                  {["一", "二", "三", "四", "五", "六", "日"].map((d) => <span key={d}>{d}</span>)}
                </div>
                <div className="cweek-rows">
                  {weekRows.map(({ mondayKey, iso, days }) => {
                    const isSelected = mondayKey === selectedMonday;
                    const isCurrentWeek = mondayKey === thisMondayStr;
                    return (
                      <button
                        key={mondayKey}
                        type="button"
                        className={`cweek-row tabular ${isSelected ? "selected" : ""} ${isCurrentWeek ? "current" : ""}`}
                        onClick={() => pickWeek(mondayKey)}
                      >
                        <span className="cweek-num">W{iso.week}</span>
                        {days.map((d) => (
                          <span key={d.key} className={`cweek-day ${d.inMonth ? "" : "outside"}`}>
                            {d.date.getDate()}
                          </span>
                        ))}
                      </button>
                    );
                  })}
                </div>
              </>
            );
            return isMobile ? (
              <MobilePickerSheet open={open} title={ariaLabel || "选择统计周次"} ariaLabel="选择统计周次" panelRef={popoverRef} onClose={close}>
                <div className="mobile-sheet-cal">{content}</div>
              </MobilePickerSheet>
            ) : createPortal(
              <div ref={popoverRef} className="cdate-popover" style={popoverStyle} role="dialog" aria-label="选择统计周次" onClick={(e) => e.stopPropagation()}>
                {content}
              </div>,
              document.body
            );
          })()
        : null}
    </>
  );
}

/**
 * Custom Month Picker (Year stepper + 12-month grid, zero native controls).
 * value: "YYYY-MM"
 */
export function CustomMonthPicker({
  id,
  value = "",
  onChange,
  variant = "field", // "field" | "compact" | "sm"
  disabled = false,
  className = "",
  style,
  ariaLabel = "选择统计月份"
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const isMobile = useIsMobile(768);

  const today = useMemo(() => (open ? new Date() : new Date()), [open]);
  const thisMonthKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
  const prevMonthDate = useMemo(() => new Date(today.getFullYear(), today.getMonth() - 1, 1), [today]);
  const prevMonthKey = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, "0")}`;

  const [selYear, selMonth] = useMemo(() => {
    const match = String(value || thisMonthKey).match(/^(\d{4})-(\d{2})$/);
    return match ? [Number(match[1]), Number(match[2])] : [today.getFullYear(), today.getMonth() + 1];
  }, [value, thisMonthKey, today]);

  const [viewYear, setViewYear] = useState(selYear);

  useEffect(() => {
    if (open) setViewYear(selYear);
  }, [open, selYear]);

  const close = useCallback(() => setOpen(false), []);
  useDismissOnOutsideAndEsc(open && !isMobile, [triggerRef, popoverRef], close);
  const popoverStyle = useAnchoredPopover(triggerRef, popoverRef, open && !isMobile, {
    minWidth: 256,
    matchTriggerWidth: false,
    maxHeight: 280
  });

  function pickMonth(year, month) {
    onChange?.(`${year}-${String(month).padStart(2, "0")}`);
    close();
  }

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-expanded={open}
        className={`cselect-trigger cselect-${variant} ${open ? "open" : ""} ${disabled ? "disabled" : ""} ${className}`.trim()}
        style={style}
        onClick={() => !disabled && setOpen((prev) => !prev)}
      >
        <span className="cselect-value tabular">
          <Icon.Calendar size={14} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
          <span className="cselect-value-text">{selYear}年{String(selMonth).padStart(2, "0")}月</span>
        </span>
        <Icon.ChevronDown size={14} className={`cselect-chevron ${open ? "open" : ""}`} />
      </button>

      {open && typeof document !== "undefined"
        ? (() => {
            const content = (
              <>
                <div className="cdate-presets">
                  <button type="button" className={`cdate-preset-btn ${value === thisMonthKey ? "active" : ""}`} onClick={() => pickMonth(today.getFullYear(), today.getMonth() + 1)}>本月</button>
                  <button type="button" className={`cdate-preset-btn ${value === prevMonthKey ? "active" : ""}`} onClick={() => pickMonth(prevMonthDate.getFullYear(), prevMonthDate.getMonth() + 1)}>上月</button>
                </div>
                <div className="cdate-head">
                  <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="上一年" onClick={() => setViewYear((y) => y - 1)}>
                    <Icon.ChevronLeft size={15} />
                  </button>
                  <span className="cdate-month-label tabular">{viewYear} 年</span>
                  <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="下一年" onClick={() => setViewYear((y) => y + 1)}>
                    <Icon.ChevronRight size={15} />
                  </button>
                </div>
                <div className="cmonth-grid">
                  {Array.from({ length: 12 }, (_, idx) => {
                    const m = idx + 1;
                    const key = `${viewYear}-${String(m).padStart(2, "0")}`;
                    const isSelected = viewYear === selYear && m === selMonth;
                    const isCurrent = key === thisMonthKey;
                    return (
                      <button
                        key={m}
                        type="button"
                        className={`cmonth-cell tabular ${isSelected ? "selected" : ""} ${isCurrent ? "today" : ""}`}
                        onClick={() => pickMonth(viewYear, m)}
                      >
                        {m}月
                      </button>
                    );
                  })}
                </div>
              </>
            );
            return isMobile ? (
              <MobilePickerSheet open={open} title={ariaLabel || "选择统计月份"} ariaLabel="选择统计月份" panelRef={popoverRef} onClose={close}>
                <div className="mobile-sheet-cal">{content}</div>
              </MobilePickerSheet>
            ) : createPortal(
              <div ref={popoverRef} className="cdate-popover" style={popoverStyle} role="dialog" aria-label="选择统计月份" onClick={(e) => e.stopPropagation()}>
                {content}
              </div>,
              document.body
            );
          })()
        : null}
    </>
  );
}
