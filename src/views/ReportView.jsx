import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { dateKey, getMonday, getMonthBounds, shiftDayKey } from "../data.js";
import {
  buildPersonalReportSource,
  buildReportTitle,
  buildStructuredReportRows,
  computeReportSummaryStats,
  normalizeRemoteReportSource,
  renderStructuredTextReport
} from "../reportBuilder.js";
import {
  buildReportClipboardPayload,
  buildReportWorkbookData,
  downloadReportXlsx,
  resolveReportCellValue
} from "../reportXlsx.js";
import {
  aiPolishReportStream,
  aiPolishReportTable,
  getTeamReport,
  listDingTalkWebhooks,
  pushReportToDingTalk
} from "../sync.js";
import { Checkbox, CustomDatePicker, CustomMonthPicker, CustomSelect, CustomWeekPicker } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { useIsMobile } from "../useIsMobile.js";

const WEBHOOK_SCOPE_LABEL = {
  personal: "个人专属群",
  project: "项目协作群",
  department: "部门群",
  company: "全公司大群"
};

const TONE_TO_AI_PARAMS = {
  chat: { style: "team", format: "chat" },
  formal: { style: "executive", format: "formal" },
  exec: { style: "executive", format: "compact" }
};

function pickSmartWebhookId(list, { scope, departmentId, projectId }) {
  if (!Array.isArray(list) || !list.length) return "";
  if (scope === "project" && projectId) {
    const exact = list.find((w) => w.scopeType === "project" && Number(w.scopeId) === Number(projectId));
    return exact ? String(exact.id) : "";
  }
  if (scope === "department") {
    if (departmentId) {
      const exact = list.find((w) => w.scopeType === "department" && Number(w.scopeId) === Number(departmentId));
      if (exact) return String(exact.id);
    }
    const anyDept = list.find((w) => w.scopeType === "department");
    if (anyDept) return String(anyDept.id);
    if (!departmentId) {
      const comp = list.find((w) => w.scopeType === "company");
      if (comp) return String(comp.id);
    }
    return "";
  }
  const personal = list.find((w) => w.scopeType === "personal");
  return personal ? String(personal.id) : "";
}

function countWeekCellLines(text) {
  const s = String(text || "").trim();
  if (!s || s === "—" || s === "推进中") return 0;
  return s.split("\n").filter((l) => l.trim()).length;
}

/**
 * Inline editable table cell with zero cursor-jump (Chinese IME safe),
 * optional vertical clamping for long multi-line cells, and clean SSR rendering.
 */
function EditableCell({
  value,
  className = "",
  placeholder = "",
  collapsible = false,
  forceExpanded = false,
  onChange
}) {
  const ref = useRef(null);
  const text = String(value ?? "");
  const initialRef = useRef(text);
  const composingRef = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  const isExpanded = !collapsible || forceExpanded || expanded;
  const lineCount = useMemo(() => {
    if (!collapsible || !text) return 0;
    return text.split("\n").filter((l) => l.trim()).length;
  }, [collapsible, text]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    if (!(typeof document !== "undefined" && document.activeElement === el) && el.innerText !== text) {
      el.innerText = text;
    }

    if (!collapsible) {
      setOverflows(false);
      return undefined;
    }

    const measure = () => {
      // Threshold 236px (slightly above 216px clamp) avoids toggling for a tiny overflow
      setOverflows(el.scrollHeight > 236);
    };

    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [collapsible, text, isExpanded]);

  const editableNode = (
    <div
      ref={ref}
      className={`report-excel-editable ${className} ${collapsible && overflows && !isExpanded ? "is-clamped" : ""}`}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      data-placeholder={placeholder}
      onFocus={() => {
        if (collapsible && overflows && !expanded) setExpanded(true);
      }}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={(event) => {
        composingRef.current = false;
        onChange(event.currentTarget.innerText);
      }}
      onInput={(event) => {
        if (composingRef.current) return;
        onChange(event.currentTarget.innerText);
      }}
      onBlur={(event) => {
        const nextVal = event.currentTarget.innerText;
        if (nextVal !== text) onChange(nextVal);
      }}
      onPaste={(event) => {
        const plain = event.clipboardData?.getData("text/plain");
        if (plain === undefined) return;
        event.preventDefault();
        if (typeof document !== "undefined" && document.execCommand) {
          document.execCommand("insertText", false, plain);
        } else {
          event.currentTarget.innerText = plain;
          onChange(plain);
        }
      }}
    >
      {initialRef.current}
    </div>
  );

  if (!collapsible) return editableNode;

  return (
    <div className="report-excel-collapsible">
      {overflows && !forceExpanded ? (
        <div className="report-excel-cell-toolbar">
          <button
            type="button"
            className="report-excel-expand-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            {isExpanded ? "收起" : "展开全部"}
          </button>
          {lineCount > 1 ? (
            <span className="report-excel-cell-count tabular">共 {lineCount} 条</span>
          ) : null}
        </div>
      ) : null}
      <div className={`report-excel-clip-wrap ${overflows && !isExpanded ? "is-clamped" : ""}`}>
        {editableNode}
      </div>
    </div>
  );
}

/**
 * Project-level custom checkbox supporting indeterminate visual state (zero native OS inputs).
 */
function IndeterminateCheckbox({ checked, indeterminate, onChange, ariaLabel }) {
  return (
    <Checkbox
      checked={Boolean(checked)}
      indeterminate={Boolean(indeterminate)}
      ariaLabel={ariaLabel}
      onChange={(next) => onChange(next)}
    />
  );
}

export function ReportView({
  data,
  collabTasks = [],
  todayKey,
  authorName,
  isImpersonating = false,
  currentUser = null,
  canAccessTeam,
  isSuperAdmin,
  departments = [],
  projects = [],
  initialScope = "personal", // "personal" | "department" | "project"
  initialMode = "weekly", // "daily" | "weekly" | "monthly"
  initialDepartmentId = null,
  initialProjectId = null,
  onAskConfirm,
  onRefreshAiStatus,
  onToast
}) {
  const [scope, setScope] = useState(initialScope);
  const [departmentId, setDepartmentId] = useState(() => (initialDepartmentId ? String(initialDepartmentId) : ""));
  const [projectId, setProjectId] = useState(() => (initialProjectId ? String(initialProjectId) : (projects[0] ? String(projects[0].id) : "")));
  const [mode, setMode] = useState(initialMode || "weekly"); // daily | weekly | monthly
  const [dayKey, setDayKey] = useState(todayKey);
  const [selectedMonday, setSelectedMonday] = useState(() => dateKey(getMonday(new Date(`${todayKey}T00:00:00`))));
  const [monthKey, setMonthKey] = useState(() => todayKey.slice(0, 7));

  const isMobile = useIsMobile(768);
  // Primary view: Excel table first on desktop (matches company workflow), clean text first on mobile
  const [viewMode, setViewMode] = useState(() => (typeof window !== "undefined" && window.innerWidth <= 768 ? "text" : "excel")); // "excel" | "text"
  const [mobileWideTable, setMobileWideTable] = useState(false);
  const [groupByProject, setGroupByProject] = useState(() => initialScope !== "project");
  const [excelLayout, setExcelLayout] = useState("assessment"); // "assessment" | "standard" (monthly only)
  const [tone, setTone] = useState("chat"); // "chat" | "formal" | "exec"
  const [sidebarOpen, setSidebarOpen] = useState(() => !(typeof window !== "undefined" && window.innerWidth <= 768));
  const [expandAllRows, setExpandAllRows] = useState(false);
  const [monthlyWeekTab, setMonthlyWeekTab] = useState("overview"); // "overview" | 0..5
  const [expandedMonthlyRowIds, setExpandedMonthlyRowIds] = useState(() => new Set());
  const [showEmptyWeeksByRow, setShowEmptyWeeksByRow] = useState({});
  const [focusedWeekByRow, setFocusedWeekByRow] = useState({});
  const [monthlyOnlyActiveWeek, setMonthlyOnlyActiveWeek] = useState(false);

  // Selection & inline edit overrides (automatically reset when scope/period changes)
  const [excludedIds, setExcludedIds] = useState(() => new Set());
  const [editedCells, setEditedCells] = useState({});
  const [editedText, setEditedText] = useState(null);
  const [copied, setCopied] = useState(false);

  // Remote team/project report
  const [remoteReport, setRemoteReport] = useState(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const reportSeqRef = useRef(0);
  const reportAbortRef = useRef(null);

  // AI Polish state (separate clean state for Excel table & Text, with instant Raw vs AI compare)
  const [aiBusy, setAiBusy] = useState(false);
  const [aiPendingRefine, setAiPendingRefine] = useState(null); // null | "" | "compact" | "result"
  const [aiElapsedSec, setAiElapsedSec] = useState(0);
  const [aiStreamText, setAiStreamText] = useState("");
  const [aiStreamStage, setAiStreamStage] = useState(""); // "" | "writing" | "insights"
  const [aiTextResult, setAiTextResult] = useState(null); // { text, model, highlights, risks, nextSuggestions, refine }
  const [aiTableResult, setAiTableResult] = useState(null); // { rowsById, model, summary, layout, refine }
  const [showAiVersion, setShowAiVersion] = useState(true);
  const [insightsExpanded, setInsightsExpanded] = useState(false);
  const aiSeqRef = useRef(0);
  const aiAbortRef = useRef(null);
  const reportTextareaRef = useRef(null);

  // DingTalk Push state
  const [webhooks, setWebhooks] = useState([]);
  const [selectedWebhookId, setSelectedWebhookId] = useState("");
  const [webhookManualPicked, setWebhookManualPicked] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [lastPushInfo, setLastPushInfo] = useState(null);

  const cancelActiveAi = useCallback(() => {
    aiSeqRef.current += 1;
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
    setAiBusy(false);
    setAiPendingRefine(null);
    setAiStreamText("");
    setAiStreamStage("");
  }, []);

  useEffect(() => {
    if (!aiBusy) {
      setAiElapsedSec(0);
      return undefined;
    }
    setAiElapsedSec(1);
    const timer = window.setInterval(() => {
      setAiElapsedSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [aiBusy]);

  const resetTransientState = useCallback(() => {
    cancelActiveAi();
    setAiTextResult(null);
    setAiTableResult(null);
    setShowAiVersion(true);
    setInsightsExpanded(false);
    setEditedCells({});
    setEditedText(null);
    setMonthlyWeekTab("overview");
    setExpandedMonthlyRowIds(new Set());
    setShowEmptyWeeksByRow({});
    setFocusedWeekByRow({});
    setMonthlyOnlyActiveWeek(false);
  }, [cancelActiveAi]);

  useEffect(() => () => {
    aiSeqRef.current += 1;
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (initialScope) {
      setScope(initialScope);
      setGroupByProject(initialScope !== "project");
    }
    if (initialMode) setMode(initialMode);
    if (initialDepartmentId !== undefined) setDepartmentId(initialDepartmentId ? String(initialDepartmentId) : "");
    if (initialProjectId) setProjectId(String(initialProjectId));
  }, [initialScope, initialMode, initialDepartmentId, initialProjectId]);

  useEffect(() => {
    let active = true;
    listDingTalkWebhooks()
      .then((res) => {
        if (!active) return;
        const list = (res?.webhooks || []).filter((w) => w.isEnabled);
        setWebhooks(list);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const managedDepartments = useMemo(() => {
    if (isSuperAdmin || !currentUser?.departmentId) return departments;
    const allowed = new Set([Number(currentUser.departmentId)]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const d of departments || []) {
        const id = Number(d.id);
        const pid = d.parentId ? Number(d.parentId) : null;
        if (pid && allowed.has(pid) && !allowed.has(id)) {
          allowed.add(id);
          changed = true;
        }
      }
    }
    return (departments || []).filter((d) => allowed.has(Number(d.id)));
  }, [isSuperAdmin, currentUser?.departmentId, departments]);

  useEffect(() => {
    if (!departmentId || isSuperAdmin || !managedDepartments.length) return;
    if (!managedDepartments.some((d) => String(d.id) === String(departmentId))) {
      setDepartmentId("");
    }
  }, [departmentId, isSuperAdmin, managedDepartments]);

  const weekStart = selectedMonday;
  const weekEnd = useMemo(() => shiftDayKey(selectedMonday, 6), [selectedMonday]);
  const monthBounds = useMemo(() => {
    const [yy, mm] = String(monthKey || todayKey.slice(0, 7)).split("-").map(Number);
    return getMonthBounds(yy, mm);
  }, [monthKey, todayKey]);

  const effectiveProjectId = projectId || (projects[0] ? String(projects[0].id) : "");

  // Reset overrides & exclusions whenever scope, target, or time window changes (never lock stale preview!)
  const periodSignature = `${scope}|${departmentId}|${effectiveProjectId}|${mode}|${dayKey}|${weekStart}|${monthKey}`;
  useEffect(() => {
    resetTransientState();
    setExcludedIds(new Set());
  }, [periodSignature, resetTransientState]);

  // Smart DingTalk webhook selection
  useEffect(() => {
    setWebhookManualPicked(false);
  }, [scope, departmentId, effectiveProjectId]);

  useEffect(() => {
    if (webhookManualPicked && webhooks.some((w) => String(w.id) === selectedWebhookId)) return;
    setSelectedWebhookId(pickSmartWebhookId(webhooks, { scope, departmentId, projectId: effectiveProjectId }));
  }, [webhooks, scope, departmentId, effectiveProjectId, webhookManualPicked, selectedWebhookId]);

  // Load remote team/project structured report
  const loadRemoteReport = useCallback(async () => {
    if (reportAbortRef.current) {
      reportAbortRef.current.abort();
      reportAbortRef.current = null;
    }
    const seq = ++reportSeqRef.current;
    if (scope === "personal") {
      setRemoteReport(null);
      setRemoteLoading(false);
      return;
    }
    if (scope === "project" && !effectiveProjectId) {
      setRemoteReport(null);
      setRemoteLoading(false);
      return;
    }
    const controller = new AbortController();
    reportAbortRef.current = controller;
    setRemoteReport(null);
    setRemoteLoading(true);
    try {
      const res = await getTeamReport({
        scope,
        departmentId: scope === "department" && departmentId ? Number(departmentId) : undefined,
        projectId: scope === "project" ? Number(effectiveProjectId) : undefined,
        mode,
        dayKey,
        weekStart,
        weekEnd,
        monthStart: monthBounds.start,
        monthEnd: monthBounds.end,
        groupBy: "member",
        format: "chat",
        includeUpcoming: true,
        includeRisks: true,
        signal: controller.signal
      });
      if (seq !== reportSeqRef.current) return;
      setRemoteReport(res);
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || seq !== reportSeqRef.current) return;
      setRemoteReport(null);
      onToast?.(err?.message || "汇总汇报加载失败", "error");
    } finally {
      if (reportAbortRef.current === controller) reportAbortRef.current = null;
      if (seq === reportSeqRef.current) setRemoteLoading(false);
    }
  }, [scope, departmentId, effectiveProjectId, mode, dayKey, weekStart, weekEnd, monthBounds.start, monthBounds.end, onToast]);

  useEffect(() => {
    loadRemoteReport();
    return () => {
      reportSeqRef.current += 1;
      if (reportAbortRef.current) {
        reportAbortRef.current.abort();
        reportAbortRef.current = null;
      }
    };
  }, [loadRemoteReport]);

  // Unified structured source (Personal local + collabTasks, or Remote team/project)
  const source = useMemo(() => {
    if (scope === "personal") {
      return buildPersonalReportSource({
        data,
        collabTasks,
        projects,
        authorName,
        mode,
        dayKey,
        weekStart,
        weekEnd,
        monthStart: monthBounds.start,
        monthEnd: monthBounds.end,
        todayKey
      });
    }
    return normalizeRemoteReportSource(remoteReport, {
      mode,
      dayKey,
      weekStart,
      weekEnd,
      monthStart: monthBounds.start,
      monthEnd: monthBounds.end,
      todayKey
    });
  }, [scope, data, collabTasks, projects, authorName, mode, dayKey, weekStart, weekEnd, monthBounds.start, monthBounds.end, todayKey, remoteReport]);

  const selectedIds = useMemo(() => {
    const set = new Set();
    for (const item of source.items) {
      if (!excludedIds.has(item.id)) set.add(item.id);
    }
    return set;
  }, [source.items, excludedIds]);

  const effectiveGroupByProject = scope === "project" ? false : groupByProject;

  const rows = useMemo(() => buildStructuredReportRows({
    items: source.items,
    selectedIds,
    mode,
    groupByProject: effectiveGroupByProject,
    weekBuckets: source.weekBuckets
  }), [source.items, selectedIds, mode, effectiveGroupByProject, source.weekBuckets]);

  const summaryStats = useMemo(() => computeReportSummaryStats(source.items, selectedIds), [source.items, selectedIds]);

  const scopeLabel = useMemo(() => {
    if (scope === "personal") return authorName || "个人";
    if (scope === "project") {
      const p = projects.find((x) => String(x.id) === effectiveProjectId);
      return p ? `项目「${p.name}」` : (remoteReport?.structured?.scopeLabel || "项目汇总");
    }
    if (departmentId) {
      const d = departments.find((x) => String(x.id) === departmentId);
      if (d) return d.name;
    }
    return remoteReport?.structured?.scopeLabel || (isSuperAdmin ? "全公司" : "本部门");
  }, [scope, authorName, projects, effectiveProjectId, departments, departmentId, remoteReport, isSuperAdmin]);

  const reportTitle = useMemo(() => buildReportTitle({
    scope,
    scopeLabel,
    authorName,
    mode,
    rangeStart: source.rangeStart,
    rangeEnd: source.rangeEnd
  }), [scope, scopeLabel, authorName, mode, source.rangeStart, source.rangeEnd]);

  const rawTextReport = useMemo(() => renderStructuredTextReport({
    title: reportTitle,
    rows,
    mode,
    scope,
    tone
  }), [reportTitle, rows, mode, scope, tone]);

  const activeAiTableRows = (showAiVersion && aiTableResult && aiTableResult.layout === (mode === "monthly" ? excelLayout : "standard"))
    ? aiTableResult.rowsById
    : null;

  const isStreamingText = aiBusy && viewMode === "text" && aiStreamText.length > 0;

  const displayedText = useMemo(() => {
    if (isStreamingText) return aiStreamText;
    if (editedText !== null) return editedText;
    if (showAiVersion && aiTextResult?.text) return aiTextResult.text;
    return rawTextReport;
  }, [isStreamingText, aiStreamText, editedText, showAiVersion, aiTextResult, rawTextReport]);

  useEffect(() => {
    if (!isStreamingText) return;
    const el = reportTextareaRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distFromBottom < 120) {
      el.scrollTop = el.scrollHeight;
    }
  }, [isStreamingText, aiStreamText]);

  const workbookData = useMemo(() => buildReportWorkbookData({
    title: reportTitle,
    mode,
    excelLayout,
    weekBuckets: source.weekBuckets,
    rows,
    editedCells,
    aiRows: activeAiTableRows
  }), [reportTitle, mode, excelLayout, source.weekBuckets, rows, editedCells, activeAiTableRows]);

  // Left picker grouping: Projects first -> Standalone tasks -> 今日小事
  const pickerGroups = useMemo(() => {
    const projectMap = new Map();
    const standalone = [];
    const inbox = [];

    for (const item of source.items) {
      if (item.kind === "inbox") {
        inbox.push(item);
      } else if (item.projectName) {
        const key = item.projectId ? String(item.projectId) : item.projectName;
        if (!projectMap.has(key)) {
          projectMap.set(key, { key, name: item.projectName, color: item.projectColor || "var(--accent)", items: [] });
        }
        projectMap.get(key).items.push(item);
      } else {
        standalone.push(item);
      }
    }

    return {
      projects: [...projectMap.values()],
      standalone,
      inbox
    };
  }, [source.items]);

  const mergedProjectCount = useMemo(
    () => rows.filter((r) => r.isProjectGroup && r.subTaskCount > 1).length,
    [rows]
  );

  // Handlers
  function handleScopeChange(nextScope) {
    setScope(nextScope);
    setGroupByProject(nextScope !== "project");
  }

  function handleModeChange(nextMode) {
    setMode(nextMode);
    if (nextMode === "monthly") setExcelLayout("assessment");
  }

  function toggleItemSelection(itemId) {
    cancelActiveAi();
    setExcludedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
    setEditedText(null);
    setAiTextResult(null);
    setAiTableResult(null);
  }

  function toggleProjectSelection(projectItems, shouldSelect) {
    cancelActiveAi();
    setExcludedIds((prev) => {
      const next = new Set(prev);
      for (const item of projectItems) {
        if (shouldSelect) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
    setEditedText(null);
    setAiTextResult(null);
    setAiTableResult(null);
  }

  function handleSelectAll() {
    cancelActiveAi();
    setExcludedIds(new Set());
    setEditedText(null);
    setAiTextResult(null);
    setAiTableResult(null);
  }

  function handleSelectCoreOnly() {
    cancelActiveAi();
    const next = new Set();
    for (const item of source.items) {
      if (item.kind === "inbox") next.add(item.id);
    }
    setExcludedIds(next);
    setEditedText(null);
    setAiTextResult(null);
    setAiTableResult(null);
  }

  function handleCellChange(rowId, colKey, value) {
    setEditedCells((prev) => ({ ...prev, [`${rowId}::${colKey}`]: value }));
  }

  function handleResetEdits() {
    setEditedCells({});
    setEditedText(null);
    onToast?.("已还原为自动汇总内容");
  }

  function handleExportXlsx() {
    if (!rows.length || remoteLoading || aiBusy) return;
    try {
      downloadReportXlsx(reportTitle, workbookData);
      onToast?.("已导出 Excel (.xlsx) 文件，可直接用 WPS / Excel 打开");
    } catch (err) {
      onToast?.(err?.message || "Excel 导出失败", "error");
    }
  }

  async function handleCopyTable() {
    if (!rows.length || remoteLoading || aiBusy) return;
    const { tsv, html } = buildReportClipboardPayload(workbookData);
    try {
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([html], { type: "text/html" }),
            "text/plain": new Blob([tsv], { type: "text/plain" })
          })
        ]);
      } else {
        await navigator.clipboard.writeText(tsv);
      }
      setCopied(true);
      onToast?.("已复制表格，打开 WPS / Excel 按 Ctrl+V 即可直接分列粘贴");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      try {
        await navigator.clipboard.writeText(tsv);
        setCopied(true);
        onToast?.("已复制表格数据，打开 WPS / Excel 按 Ctrl+V 即可粘贴");
        window.setTimeout(() => setCopied(false), 2000);
      } catch {
        onToast?.("复制失败，请直接使用「导出 Excel」按钮", "warning");
      }
    }
  }

  async function handleCopyText() {
    if (remoteLoading || aiBusy || !displayedText.trim()) return;
    try {
      await navigator.clipboard.writeText(displayedText);
      setCopied(true);
      onToast?.("汇报内容已复制到剪贴板");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      onToast?.("复制失败，请手动全选复制", "warning");
    }
  }

  async function handleAiPolish(refineDirective = "") {
    if (aiBusy || remoteLoading || !rows.length) return;
    if (aiAbortRef.current) aiAbortRef.current.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    const seq = ++aiSeqRef.current;
    setAiBusy(true);
    setAiPendingRefine(refineDirective);

    try {
      if (viewMode === "excel") {
        const currentLayout = mode === "monthly" ? excelLayout : "standard";
        const isAssessment = mode === "monthly" && currentLayout === "assessment" && source.weekBuckets.length > 0;
        const maxRows = 80;
        const slicedRows = rows.slice(0, maxRows);
        const payloadRows = slicedRows.map((row) => {
          if (isAssessment) {
            // Only transmit non-empty week cells so the LLM doesn't waste tokens on blank weeks
            const compactWeeks = [];
            (row.weeks || []).forEach((w, idx) => {
              const p = String(w?.plan || "").trim();
              const d = String(w?.done || "").trim();
              if (p || d) compactWeeks.push({ i: idx, p, d });
            });
            return { id: row.id, name: row.name, weeks: compactWeeks };
          }
          return {
            id: row.id,
            name: row.name,
            status: row.status,
            progress: row.progressText,
            next: row.nextText
          };
        });
        const res = await aiPolishReportTable({
          rows: payloadRows,
          mode,
          scopeLabel,
          layout: currentLayout,
          weekCount: isAssessment ? source.weekBuckets.length : 0,
          weekLabels: isAssessment ? source.weekBuckets.map((b) => `${b.label}(${b.shortRange})`) : [],
          refine: refineDirective
        }, { signal: controller.signal });

        if (seq !== aiSeqRef.current) return;
        const rowsById = {};
        for (const r of res.rows || []) {
          if (r?.id) rowsById[r.id] = r;
        }
        setAiTableResult({
          rowsById,
          model: res.model,
          summary: res.summary || "已完成表格内容提炼去重",
          layout: currentLayout,
          refine: refineDirective
        });
        setShowAiVersion(true);
        setEditedCells({});
        onToast?.(
          rows.length > maxRows
            ? `AI 已提炼前 ${maxRows} 行填入表格，可随时切回「原始汇总」对照`
            : "AI 已提炼填入表格，可随时切回「原始汇总」对照"
        );
      } else {
        const aiCfg = TONE_TO_AI_PARAMS[tone] || TONE_TO_AI_PARAMS.chat;
        setAiStreamText("");
        setAiStreamStage("");
        let streamedAcc = "";

        const res = await aiPolishReportStream({
          rawReport: rawTextReport,
          mode,
          style: aiCfg.style,
          format: aiCfg.format,
          scope,
          scopeLabel,
          refine: refineDirective
        }, {
          signal: controller.signal,
          onEvent: (eventName, payload) => {
            if (seq !== aiSeqRef.current) return;
            if (eventName === "delta" && payload?.text) {
              streamedAcc += payload.text;
              setAiStreamStage("writing");
              setAiStreamText(streamedAcc);
            } else if (eventName === "stage" && payload?.stage) {
              setAiStreamStage(payload.stage);
            }
          }
        });

        if (seq !== aiSeqRef.current) return;
        const finalText = res?.polishedText || streamedAcc.trim();
        if (!finalText) throw new Error("AI 未返回有效润色内容，请重试");
        setAiTextResult({
          text: finalText,
          model: res?.model || "",
          highlights: res?.highlights || [],
          risks: res?.risks || [],
          nextSuggestions: res?.nextSuggestions || [],
          refine: refineDirective
        });
        setShowAiVersion(true);
        setEditedText(null);
        setAiStreamText("");
        setAiStreamStage("");
        onToast?.("AI 已完成汇报润色，可随时切回「原始汇总」对照");
      }
    } catch (err) {
      if (err?.code === "ABORTED" || err?.name === "AbortError" || seq !== aiSeqRef.current) return;
      onToast?.(err?.message || "AI 提炼失败", "error");
    } finally {
      if (aiAbortRef.current === controller) aiAbortRef.current = null;
      if (seq === aiSeqRef.current) {
        setAiBusy(false);
        setAiPendingRefine(null);
        setAiStreamText("");
        setAiStreamStage("");
      }
      onRefreshAiStatus?.();
    }
  }

  const selectedWebhook = webhooks.find((w) => String(w.id) === selectedWebhookId) || null;

  async function executePushDingTalk() {
    if (!selectedWebhookId || !displayedText.trim() || pushBusy || remoteLoading || aiBusy) return;
    setPushBusy(true);
    try {
      const firstLine = displayedText.split("\n").find((l) => l.trim()) || "工作汇报";
      const res = await pushReportToDingTalk(Number(selectedWebhookId), {
        title: firstLine.replace(/^#+\s*/, ""),
        text: displayedText
      });
      const timeStr = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
      setLastPushInfo({ name: res.webhookName || selectedWebhook?.name || "钉钉群", time: timeStr });
      onToast?.(`已推送到钉钉群「${res.webhookName}」`);
    } catch (err) {
      onToast?.(err?.message || "钉钉推送失败", "error");
    } finally {
      setPushBusy(false);
    }
  }

  function handlePushDingTalk() {
    if (!selectedWebhookId || !displayedText.trim() || pushBusy || remoteLoading || aiBusy) return;
    const scopeText = WEBHOOK_SCOPE_LABEL[selectedWebhook?.scopeType] || "钉钉群";
    const firstLine = (displayedText.split("\n").find((l) => l.trim()) || "工作汇报").slice(0, 60);
    const isBroadScope = selectedWebhook?.scopeType === "company" || selectedWebhook?.scopeType === "department";
    if (onAskConfirm) {
      onAskConfirm({
        title: `确认推送到「${selectedWebhook?.name || "所选钉钉群"}」？`,
        message: `目标群类型：${scopeText}。即将发送标题为「${firstLine}」的汇报内容（共 ${displayedText.length} 字），发送后不可撤回。`,
        confirmLabel: "确认发送",
        confirmTone: isBroadScope ? "danger" : "primary",
        onConfirm: executePushDingTalk
      });
    } else {
      executePushDingTalk();
    }
  }

  const isMonthlyAssessment = viewMode === "excel" && mode === "monthly" && excelLayout === "assessment" && source.weekBuckets.length > 0;
  const hasActiveAi = viewMode === "excel"
    ? Boolean(aiTableResult && aiTableResult.layout === (mode === "monthly" ? excelLayout : "standard"))
    : Boolean(aiTextResult);
  const currentAiRefine = viewMode === "excel" ? (aiTableResult?.refine || "") : (aiTextResult?.refine || "");
  const hasManualEdits = viewMode === "excel" ? Object.keys(editedCells).length > 0 : editedText !== null;

  const monthlyTotalScore = useMemo(() => {
    if (!isMonthlyAssessment) return { total: 0, hasValue: false };
    let total = 0;
    let hasValue = false;
    for (const row of rows) {
      const raw = resolveReportCellValue(row, "score", { editedCells, aiRows: null, fallback: "" });
      if (raw !== "" && !Number.isNaN(Number(raw))) {
        total += Number(raw);
        hasValue = true;
      }
    }
    return { total, hasValue };
  }, [isMonthlyAssessment, rows, editedCells]);

  const cellVal = (row, colKey, fallback) => resolveReportCellValue(row, colKey, {
    editedCells,
    aiRows: activeAiTableRows,
    fallback
  });

  const hasAnyNextPlan = useMemo(() => rows.some((row) => {
    const val = String(resolveReportCellValue(row, "next", {
      editedCells,
      aiRows: activeAiTableRows,
      fallback: row.nextText
    }) || "").trim();
    return val !== "" && val !== "—";
  }), [rows, editedCells, activeAiTableRows]);

  const hasAnyRisk = useMemo(() => rows.some((row) => {
    const val = String(resolveReportCellValue(row, "risk", {
      editedCells,
      aiRows: activeAiTableRows,
      fallback: row.risk
    }) || "").trim();
    return val !== "" && val !== "—";
  }), [rows, editedCells, activeAiTableRows]);

  const hasLongStandardCells = useMemo(() => rows.some((row) => {
    const prog = String(resolveReportCellValue(row, "progress", {
      editedCells,
      aiRows: activeAiTableRows,
      fallback: row.progressText
    }) || "");
    const next = String(resolveReportCellValue(row, "next", {
      editedCells,
      aiRows: activeAiTableRows,
      fallback: row.nextText
    }) || "");
    return prog.length > 220 || prog.split("\n").length > 6 || next.length > 220 || next.split("\n").length > 6;
  }), [rows, editedCells, activeAiTableRows]);

  // Safe active week index for Monthly Assessment single-week tab
  const activeMonthlyWeekIdx = (
    typeof monthlyWeekTab === "number" &&
    monthlyWeekTab >= 0 &&
    monthlyWeekTab < source.weekBuckets.length
  ) ? monthlyWeekTab : null;

  const activeMonthlyBucket = activeMonthlyWeekIdx !== null
    ? source.weekBuckets[activeMonthlyWeekIdx]
    : null;

  // Per-week active row counts for the top week switcher tabs
  const monthlyWeekRowCounts = useMemo(() => {
    if (!isMonthlyAssessment) return [];
    return source.weekBuckets.map((_, wi) => {
      let count = 0;
      for (const row of rows) {
        const p = String(resolveReportCellValue(row, `w${wi}p`, { editedCells, aiRows: activeAiTableRows, fallback: row.weeks?.[wi]?.plan || "" }) || "").trim();
        const d = String(resolveReportCellValue(row, `w${wi}d`, { editedCells, aiRows: activeAiTableRows, fallback: row.weeks?.[wi]?.done || "" }) || "").trim();
        if (p || d) count += 1;
      }
      return count;
    });
  }, [isMonthlyAssessment, source.weekBuckets, rows, editedCells, activeAiTableRows]);

  const monthlyVisibleSingleWeekRows = useMemo(() => {
    if (!isMonthlyAssessment || activeMonthlyWeekIdx === null) return rows;
    if (!monthlyOnlyActiveWeek) return rows;
    return rows.filter((row) => {
      const p = String(resolveReportCellValue(row, `w${activeMonthlyWeekIdx}p`, { editedCells, aiRows: activeAiTableRows, fallback: row.weeks?.[activeMonthlyWeekIdx]?.plan || "" }) || "").trim();
      const d = String(resolveReportCellValue(row, `w${activeMonthlyWeekIdx}d`, { editedCells, aiRows: activeAiTableRows, fallback: row.weeks?.[activeMonthlyWeekIdx]?.done || "" }) || "").trim();
      return Boolean(p || d);
    });
  }, [isMonthlyAssessment, activeMonthlyWeekIdx, monthlyOnlyActiveWeek, rows, editedCells, activeAiTableRows]);

  const hasLongMonthlyWeekCells = useMemo(() => {
    if (!isMonthlyAssessment || activeMonthlyWeekIdx === null) return false;
    return monthlyVisibleSingleWeekRows.some((row) => {
      const p = String(resolveReportCellValue(row, `w${activeMonthlyWeekIdx}p`, { editedCells, aiRows: activeAiTableRows, fallback: row.weeks?.[activeMonthlyWeekIdx]?.plan || "" }) || "");
      const d = String(resolveReportCellValue(row, `w${activeMonthlyWeekIdx}d`, { editedCells, aiRows: activeAiTableRows, fallback: row.weeks?.[activeMonthlyWeekIdx]?.done || "" }) || "");
      return p.length > 200 || p.split("\n").length > 6 || d.length > 200 || d.split("\n").length > 6;
    });
  }, [isMonthlyAssessment, activeMonthlyWeekIdx, monthlyVisibleSingleWeekRows, editedCells, activeAiTableRows]);

  const allMonthlyRowsExpanded = rows.length > 0 && rows.every((r) => expandedMonthlyRowIds.has(r.id));

  function toggleMonthlyRowExpand(rowId) {
    setExpandedMonthlyRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  }

  function handleClickMonthlyWeekPill(rowId, weekIndex, isEmptyWeek) {
    setExpandedMonthlyRowIds((prev) => {
      const next = new Set(prev);
      next.add(rowId);
      return next;
    });
    setFocusedWeekByRow((prev) => ({ ...prev, [rowId]: weekIndex }));
    if (isEmptyWeek) {
      setShowEmptyWeeksByRow((prev) => ({ ...prev, [rowId]: true }));
    }
  }

  function handleToggleExpandAllMonthlyRows() {
    if (allMonthlyRowsExpanded) {
      setExpandedMonthlyRowIds(new Set());
    } else {
      setExpandedMonthlyRowIds(new Set(rows.map((r) => r.id)));
    }
  }

  const renderPickerItem = (item, inProject) => {
    const checked = selectedIds.has(item.id);
    return (
      <div
        key={item.id}
        role="button"
        tabIndex={0}
        className={`report-picker-item ${inProject ? "in-project" : ""} ${checked ? "" : "unchecked"}`}
        onClick={() => toggleItemSelection(item.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleItemSelection(item.id);
          }
        }}
      >
        <div className="report-picker-checkbox-wrap">
          <Checkbox checked={checked} readOnly ariaLabel={`选择 ${item.name}`} />
        </div>
        <div className="report-picker-item-content">
          <div className="report-picker-item-name">{item.name}</div>
          <div className="report-picker-item-meta">
            {item.isCollab ? (
              <span className="badge badge-active">协同·{item.collabOwner}</span>
            ) : item.kind === "inbox" ? (
              <span className="badge badge-neutral">小事</span>
            ) : (
              <span className="badge badge-neutral">{item.category}</span>
            )}
            {scope !== "personal" && item.ownerName ? <span>{item.ownerName}</span> : null}
            {item.risk ? <span className="badge badge-blocked">需关注</span> : null}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="stage-scroll">
      <div className="stage-container report-stage">
        <div className="report-shell">
          {/* Top Compact Control Bar */}
          <div className="card report-topbar-card">
            <div className="report-topbar-row">
              <div className="report-topbar-left">
                {(canAccessTeam || projects.length > 0) ? (
                  <div className="segmented" role="tablist" aria-label="汇报范围">
                    <button
                      type="button"
                      className={`segmented-item ${scope === "personal" ? "active" : ""}`}
                      onClick={() => handleScopeChange("personal")}
                    >
                      {isImpersonating && authorName ? authorName : "个人"}
                    </button>
                    {canAccessTeam ? (
                      <button
                        type="button"
                        className={`segmented-item ${scope === "department" ? "active" : ""}`}
                        onClick={() => handleScopeChange("department")}
                      >
                        部门汇总
                      </button>
                    ) : null}
                    {projects.length > 0 ? (
                      <button
                        type="button"
                        className={`segmented-item ${scope === "project" ? "active" : ""}`}
                        onClick={() => handleScopeChange("project")}
                      >
                        项目汇总
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {scope === "department" && canAccessTeam && managedDepartments.length > 0 ? (
                  (isSuperAdmin || managedDepartments.length > 1) ? (
                    <CustomSelect
                      variant="compact"
                      style={{ minWidth: 150, maxWidth: 200 }}
                      value={departmentId}
                      onChange={setDepartmentId}
                      options={[
                        { value: "", label: isSuperAdmin ? "全公司汇总" : "全部管辖部门" },
                        ...managedDepartments.map((d) => ({ value: String(d.id), label: d.name }))
                      ]}
                      ariaLabel="选择部门"
                    />
                  ) : (
                    <span className="badge badge-neutral" style={{ height: 32, padding: "0 11px", fontSize: 12.5 }}>
                      {managedDepartments[0].name}
                    </span>
                  )
                ) : null}

                {scope === "project" && projects.length > 0 ? (
                  <CustomSelect
                    variant="compact"
                    style={{ minWidth: 160, maxWidth: 220 }}
                    value={effectiveProjectId}
                    onChange={setProjectId}
                    options={projects.map((p) => ({ value: String(p.id), label: p.name, color: p.color }))}
                    ariaLabel="选择项目组"
                  />
                ) : null}

                <div className="segmented" role="tablist" aria-label="汇报周期">
                  <button type="button" className={`segmented-item ${mode === "daily" ? "active" : ""}`} onClick={() => handleModeChange("daily")}>
                    日报
                  </button>
                  <button type="button" className={`segmented-item ${mode === "weekly" ? "active" : ""}`} onClick={() => handleModeChange("weekly")}>
                    周报
                  </button>
                  <button type="button" className={`segmented-item ${mode === "monthly" ? "active" : ""}`} onClick={() => handleModeChange("monthly")}>
                    月报
                  </button>
                </div>

                {mode === "daily" ? (
                  <div className="report-period-stepper">
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      aria-label="前一天"
                      onClick={() => setDayKey((d) => shiftDayKey(d, -1))}
                    >
                      <Icon.ChevronLeft size={14} />
                    </button>
                    <CustomDatePicker
                      variant="compact"
                      style={{ width: 144 }}
                      value={dayKey}
                      onChange={setDayKey}
                      ariaLabel="统计日期"
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      aria-label="后一天"
                      onClick={() => setDayKey((d) => shiftDayKey(d, 1))}
                    >
                      <Icon.ChevronRight size={14} />
                    </button>
                    {dayKey !== todayKey ? (
                      <button type="button" className="btn btn-ghost" style={{ padding: "0 8px", fontSize: 12.5 }} onClick={() => setDayKey(todayKey)}>今日</button>
                    ) : null}
                  </div>
                ) : mode === "weekly" ? (
                  <div className="report-period-stepper">
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      aria-label="上一周"
                      onClick={() => setSelectedMonday((m) => shiftDayKey(m, -7))}
                    >
                      <Icon.ChevronLeft size={14} />
                    </button>
                    <CustomWeekPicker
                      variant="compact"
                      style={{ width: 204 }}
                      value={selectedMonday}
                      onChange={setSelectedMonday}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      aria-label="下一周"
                      onClick={() => setSelectedMonday((m) => shiftDayKey(m, 7))}
                    >
                      <Icon.ChevronRight size={14} />
                    </button>
                  </div>
                ) : (
                  <div className="report-period-stepper">
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      aria-label="上个月"
                      onClick={() => {
                        const prev = getMonthBounds(monthBounds.year, monthBounds.month - 1);
                        setMonthKey(prev.monthKey);
                      }}
                    >
                      <Icon.ChevronLeft size={14} />
                    </button>
                    <CustomMonthPicker
                      variant="compact"
                      style={{ width: 140 }}
                      value={monthKey}
                      onChange={setMonthKey}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-icon"
                      aria-label="下个月"
                      onClick={() => {
                        const next = getMonthBounds(monthBounds.year, monthBounds.month + 1);
                        setMonthKey(next.monthKey);
                      }}
                    >
                      <Icon.ChevronRight size={14} />
                    </button>
                  </div>
                )}
              </div>

              <div className="report-topbar-right">
                <div className="segmented" role="tablist" aria-label="输出形式">
                  <button
                    type="button"
                    className={`segmented-item ${viewMode === "excel" ? "active" : ""}`}
                    onClick={() => setViewMode("excel")}
                  >
                    <Icon.Table size={13} /> Excel 表格
                  </button>
                  <button
                    type="button"
                    className={`segmented-item ${viewMode === "text" ? "active" : ""}`}
                    onClick={() => setViewMode("text")}
                  >
                    <Icon.FileText size={13} /> 纯文本
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Main Workspace: Collapsible Left Checklist + Right Excel/Text Area */}
          <div className={`report-workspace ${sidebarOpen ? "" : "sidebar-collapsed"}`}>
            {sidebarOpen ? (
              <aside className="card report-picker-card">
                <div className="report-picker-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-primary)" }}>汇报事项</span>
                    <span className="badge badge-active tabular">{selectedIds.size}/{source.items.length}</span>
                  </div>
                  <div className="report-picker-actions">
                    {source.items.length > 0 ? (
                      <>
                        <button type="button" className="report-picker-link" onClick={handleSelectAll}>全选</button>
                        {pickerGroups.inbox.length > 0 ? (
                          <>
                            <span style={{ color: "var(--border-strong)" }}>|</span>
                            <button type="button" className="report-picker-link muted" onClick={handleSelectCoreOnly}>仅重点</button>
                          </>
                        ) : null}
                      </>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm report-picker-collapse-btn"
                      data-tooltip="收起事项栏"
                      aria-label="收起事项栏"
                      onClick={() => setSidebarOpen(false)}
                    >
                      <Icon.PanelLeft size={14} />
                    </button>
                  </div>
                </div>

                <div className="report-picker-body">
                  {remoteLoading ? (
                    <div className="report-empty-pane" style={{ padding: "28px 12px" }}>正在汇总事项…</div>
                  ) : !source.items.length ? (
                    <div className="report-empty-pane" style={{ padding: "28px 12px" }}>
                      当前周期内暂无任务排期或今日小事。
                    </div>
                  ) : (
                    <>
                      {pickerGroups.projects.map((proj) => {
                        const checkedCount = proj.items.filter((i) => selectedIds.has(i.id)).length;
                        const allChecked = checkedCount === proj.items.length;
                        const partial = checkedCount > 0 && checkedCount < proj.items.length;
                        return (
                          <div key={proj.key} className="report-picker-proj-box">
                            <div
                              className="report-picker-proj-head"
                              role="button"
                              tabIndex={0}
                              onClick={() => toggleProjectSelection(proj.items, !allChecked)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  toggleProjectSelection(proj.items, !allChecked);
                                }
                              }}
                            >
                              <span className="report-picker-proj-title">
                                <IndeterminateCheckbox
                                  checked={allChecked}
                                  indeterminate={partial}
                                  ariaLabel={`选择项目 ${proj.name}`}
                                  onChange={(checked) => toggleProjectSelection(proj.items, checked)}
                                />
                                <span className="pill-dot" style={{ background: proj.color }} />
                                <span className="truncate">{proj.name}</span>
                              </span>
                              <span className="badge badge-neutral tabular" style={{ flexShrink: 0 }}>
                                {checkedCount}/{proj.items.length}
                              </span>
                            </div>
                            <div className="report-picker-proj-items">
                              {proj.items.map((item) => renderPickerItem(item, true))}
                            </div>
                          </div>
                        );
                      })}

                      {pickerGroups.standalone.length > 0 ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <div className="report-picker-sec-head">
                            <span>独立任务</span>
                            <span className="tabular">
                              {pickerGroups.standalone.filter((i) => selectedIds.has(i.id)).length}/{pickerGroups.standalone.length}
                            </span>
                          </div>
                          {pickerGroups.standalone.map((item) => renderPickerItem(item, false))}
                        </div>
                      ) : null}

                      {pickerGroups.inbox.length > 0 ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <div className="report-picker-sec-head">
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              <Icon.Zap size={12} style={{ color: "var(--warning)" }} /> 今日小事
                            </span>
                            <span className="tabular">
                              {pickerGroups.inbox.filter((i) => selectedIds.has(i.id)).length}/{pickerGroups.inbox.length}
                            </span>
                          </div>
                          {pickerGroups.inbox.map((item) => renderPickerItem(item, false))}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </aside>
            ) : null}

            {/* Right Main Output Panel */}
            <div className="card report-main-card">
              {/* Unified Document Header: Title + Quiet Stats on Left, Output Actions on Right */}
              <div className="report-doc-header">
                <div className="report-doc-heading">
                  {!sidebarOpen ? (
                    <button
                      type="button"
                      className="btn btn-secondary report-action-btn"
                      onClick={() => setSidebarOpen(true)}
                    >
                      <Icon.PanelLeft size={13} />
                      筛选事项 ({selectedIds.size}/{source.items.length})
                    </button>
                  ) : null}
                  <div className="report-doc-title-block">
                    <span className="report-doc-title">{reportTitle}</span>
                    <div className="report-doc-stats tabular">
                      {remoteLoading ? (
                        <span>汇总加载中…</span>
                      ) : (
                        <>
                          <span>
                            {rows.length} 行{mergedProjectCount > 0 ? `（含 ${mergedProjectCount} 个合并项目）` : ""}
                          </span>
                          <span>已完成 <strong style={{ color: "var(--success-text)" }}>{summaryStats.doneCount}</strong></span>
                          <span>推进中 <strong style={{ color: "var(--accent)" }}>{summaryStats.inProgressCount}</strong></span>
                          {summaryStats.nextPlanCount > 0 ? (
                            <span>下阶段 <strong>{summaryStats.nextPlanCount}</strong></span>
                          ) : null}
                          {summaryStats.riskCount > 0 ? (
                            <span>需关注 <strong style={{ color: "var(--danger-text)" }}>{summaryStats.riskCount}</strong></span>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="report-doc-actions">
                  {!hasActiveAi ? (
                    <button
                      type="button"
                      className={`btn btn-ai report-action-btn ${aiBusy ? "is-ai-working" : ""}`}
                      disabled={aiBusy || remoteLoading || !rows.length}
                      onClick={() => handleAiPolish("")}
                    >
                      {aiBusy ? <span className="report-ai-spinner sm" aria-hidden="true" /> : <Icon.Sparkles size={13} />}
                      {aiBusy ? "提炼中…" : (viewMode === "excel" ? "AI 提炼" : "AI 润色")}
                    </button>
                  ) : null}

                  {viewMode === "excel" ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary report-action-btn"
                        data-tooltip="复制到剪贴板，打开 WPS / Excel 按 Ctrl+V 直接分列粘贴"
                        disabled={remoteLoading || aiBusy || !rows.length}
                        onClick={handleCopyTable}
                      >
                        {copied ? <Icon.Check size={13} /> : <Icon.Copy size={13} />}
                        {copied ? "已复制" : "复制 WPS"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary report-action-btn"
                        disabled={remoteLoading || aiBusy || !rows.length}
                        onClick={handleExportXlsx}
                      >
                        <Icon.Download size={13} /> 导出 Excel
                      </button>
                    </>
                  ) : (
                    <>
                      {webhooks.length > 0 ? (
                        <div className="report-dingtalk-group">
                          <CustomSelect
                            variant="sm"
                            style={{ maxWidth: 168 }}
                            value={selectedWebhookId}
                            onChange={(val) => {
                              setSelectedWebhookId(val);
                              setWebhookManualPicked(true);
                            }}
                            placeholder="选择钉钉群…"
                            options={webhooks.map((w) => ({
                              value: String(w.id),
                              label: w.name,
                              sub: WEBHOOK_SCOPE_LABEL[w.scopeType] || w.scopeType
                            }))}
                            ariaLabel="选择钉钉群机器人"
                          />
                          <button
                            type="button"
                            className="btn btn-secondary report-action-btn"
                            disabled={pushBusy || remoteLoading || aiBusy || !selectedWebhookId || !displayedText.trim()}
                            onClick={handlePushDingTalk}
                          >
                            <Icon.Send size={13} /> {pushBusy ? "推送中…" : "推钉钉"}
                          </button>
                        </div>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-primary report-action-btn"
                        disabled={remoteLoading || aiBusy || !displayedText.trim()}
                        onClick={handleCopyText}
                      >
                        {copied ? <Icon.Check size={13} /> : <Icon.Copy size={13} />}
                        {copied ? "已复制" : "一键复制"}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Slim View Options Strip (lightweight switches + quiet inline links only) */}
              <div className="report-subbar">
                <div className="report-subbar-left">
                  {scope !== "project" ? (
                    <div className="segmented" role="tablist" aria-label="归并方式">
                      <button
                        type="button"
                        className={`segmented-item ${groupByProject ? "active" : ""}`}
                        onClick={() => {
                          cancelActiveAi();
                          setGroupByProject(true);
                          setEditedCells({});
                          setEditedText(null);
                          setAiTableResult(null);
                          setAiTextResult(null);
                        }}
                      >
                        按项目归并
                      </button>
                      <button
                        type="button"
                        className={`segmented-item ${!groupByProject ? "active" : ""}`}
                        onClick={() => {
                          cancelActiveAi();
                          setGroupByProject(false);
                          setEditedCells({});
                          setEditedText(null);
                          setAiTableResult(null);
                          setAiTextResult(null);
                        }}
                      >
                        按任务明细
                      </button>
                    </div>
                  ) : (
                    <span className="badge badge-active">单项目子任务明细</span>
                  )}

                  {viewMode === "excel" && mode === "monthly" ? (
                    <div className="segmented" role="tablist" aria-label="月报表格样式">
                      <button
                        type="button"
                        data-tooltip="按周拆列（月报考核表）"
                        className={`segmented-item ${excelLayout === "assessment" ? "active" : ""}`}
                        onClick={() => setExcelLayout("assessment")}
                      >
                        按周考核表
                      </button>
                      <button
                        type="button"
                        className={`segmented-item ${excelLayout === "standard" ? "active" : ""}`}
                        onClick={() => setExcelLayout("standard")}
                      >
                        简明表
                      </button>
                    </div>
                  ) : null}

                  {viewMode === "text" ? (
                    <div className="segmented" role="tablist" aria-label="汇报口径">
                      {[
                        { key: "chat", label: "工作群速览" },
                        { key: "formal", label: "正式汇报" },
                        { key: "exec", label: "管理层摘要" }
                      ].map((opt) => (
                        <button
                          key={opt.key}
                          type="button"
                          className={`segmented-item ${tone === opt.key ? "active" : ""}`}
                          onClick={() => {
                            cancelActiveAi();
                            setTone(opt.key);
                            setEditedText(null);
                            setAiTextResult(null);
                          }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="report-subbar-right">
                  {viewMode === "excel" && !isMonthlyAssessment && !isMobile && hasLongStandardCells ? (
                    <button
                      type="button"
                      className="report-picker-link muted"
                      onClick={() => setExpandAllRows((v) => !v)}
                    >
                      {expandAllRows ? "折叠长内容" : "全部展开"}
                    </button>
                  ) : null}
                  {hasManualEdits ? (
                    <button type="button" className="report-picker-link" onClick={handleResetEdits}>
                      还原汇总
                    </button>
                  ) : null}
                </div>
              </div>

              {/* Prominent Live AI Progress Banner (replaces subtle disabled button as primary feedback) */}
              {aiBusy ? (
                <div className="report-ai-loading-banner" role="status" aria-live="polite">
                  <div className="report-ai-loading-row">
                    <div className="report-ai-loading-main">
                      <span className="report-ai-spinner" aria-hidden="true" />
                      <div className="report-ai-loading-copy">
                        <strong>
                          {viewMode === "text" && aiStreamStage === "insights"
                            ? "正文已生成，正在整理复盘要点…"
                            : viewMode === "text" && isStreamingText
                              ? (aiPendingRefine === "compact"
                                  ? "AI 正在实时生成「更精简」版本…"
                                  : aiPendingRefine === "result"
                                    ? "AI 正在实时生成「突出成果」版本…"
                                    : "AI 正在实时流式撰写汇报正文…")
                              : aiPendingRefine === "compact"
                                ? "AI 正在按「更精简」口径重新提炼…"
                                : aiPendingRefine === "result"
                                  ? "AI 正在按「突出成果」口径重新提炼…"
                                  : viewMode === "excel"
                                    ? `AI 正在提炼并去重 ${Math.min(rows.length, 80)} 行表格内容…`
                                    : "AI 正在阅读原文并准备流式润色…"}
                        </strong>
                        <span className="report-ai-elapsed tabular">
                          {viewMode === "text" && isStreamingText
                            ? `已生成 ${aiStreamText.length} 字 · ${aiElapsedSec}s`
                            : `已进行 ${aiElapsedSec}s · ${viewMode === "text" ? "即将实时输出到下方正文" : "完成后将自动更新下方内容"}`}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm report-ai-cancel-btn"
                      onClick={() => {
                        cancelActiveAi();
                        onToast?.("已取消 AI 提炼");
                      }}
                    >
                      取消提炼
                    </button>
                  </div>
                  <div className="report-ai-progress-track" aria-hidden="true">
                    <div className="report-ai-progress-bar" />
                  </div>
                </div>
              ) : hasActiveAi ? (
                <div className="report-ai-banner">
                  <div className="report-ai-banner-top">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--accent)", fontWeight: 600 }}>
                      <Icon.Sparkles size={13} />
                      {showAiVersion
                        ? (viewMode === "excel"
                            ? (aiTableResult?.summary || "AI 已完成表格提炼去重")
                            : "AI 已完成润色与复盘提炼")
                        : "当前显示原始汇总（可切回 AI 提炼版）"}
                    </span>
                    <div className="report-ai-banner-controls">
                      <div className="segmented" role="tablist" aria-label="对比原稿与 AI 版本">
                        <button
                          type="button"
                          disabled={aiBusy}
                          className={`segmented-item ${!showAiVersion ? "active" : ""}`}
                          onClick={() => {
                            setShowAiVersion(false);
                            setEditedText(null);
                          }}
                        >
                          原始汇总
                        </button>
                        <button
                          type="button"
                          disabled={aiBusy}
                          className={`segmented-item ${showAiVersion ? "active" : ""}`}
                          onClick={() => {
                            setShowAiVersion(true);
                            setEditedText(null);
                          }}
                        >
                          AI 提炼版
                        </button>
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm report-month-action-btn ${currentAiRefine === "compact" ? "btn-primary" : "btn-secondary"}`}
                        disabled={aiBusy || remoteLoading}
                        onClick={() => handleAiPolish(currentAiRefine === "compact" ? "" : "compact")}
                      >
                        更精简
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm report-month-action-btn ${currentAiRefine === "result" ? "btn-primary" : "btn-secondary"}`}
                        disabled={aiBusy || remoteLoading}
                        onClick={() => handleAiPolish(currentAiRefine === "result" ? "" : "result")}
                      >
                        突出成果
                      </button>
                      {showAiVersion && viewMode === "text" && (aiTextResult?.highlights?.length || aiTextResult?.risks?.length || aiTextResult?.nextSuggestions?.length) ? (
                        <button
                          type="button"
                          className="report-picker-link"
                          onClick={() => setInsightsExpanded((v) => !v)}
                        >
                          {insightsExpanded ? "收起复盘" : "复盘要点"}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {showAiVersion && viewMode === "text" && insightsExpanded && aiTextResult ? (
                    <div className="report-ai-insights-grid">
                      {aiTextResult.highlights?.length ? (
                        <div>
                          <div style={{ fontWeight: 700, color: "var(--success-text)", marginBottom: 3 }}>核心亮点</div>
                          {aiTextResult.highlights.map((h, i) => <div key={i} style={{ lineHeight: 1.5 }}>· {h}</div>)}
                        </div>
                      ) : null}
                      {aiTextResult.risks?.length ? (
                        <div>
                          <div style={{ fontWeight: 700, color: "var(--danger-text)", marginBottom: 3 }}>需关注风险</div>
                          {aiTextResult.risks.map((r, i) => <div key={i} style={{ lineHeight: 1.5 }}>· {r}</div>)}
                        </div>
                      ) : null}
                      {aiTextResult.nextSuggestions?.length ? (
                        <div>
                          <div style={{ fontWeight: 700, color: "var(--accent)", marginBottom: 3 }}>下阶段建议</div>
                          {aiTextResult.nextSuggestions.map((s, i) => <div key={i} style={{ lineHeight: 1.5 }}>· {s}</div>)}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {lastPushInfo && viewMode === "text" ? (
                <div style={{ padding: "6px 16px", background: "var(--success-soft)", borderBottom: "1px solid var(--border-subtle)", fontSize: 12, color: "var(--success-text)", display: "flex", alignItems: "center", gap: 6 }}>
                  <Icon.CheckCircle size={13} />
                  <span>最近推送：{lastPushInfo.name}（{lastPushInfo.time}）</span>
                </div>
              ) : null}

              {/* Body: Excel Table (with Mobile Card Editor) OR Clean Text Editor */}
              {remoteLoading ? (
                <div className="report-empty-pane">正在汇总当前周期的工作记录，请稍候…</div>
              ) : viewMode === "excel" ? (
                !rows.length ? (
                  <div className="report-empty-pane">
                    {source.items.length
                      ? "当前未勾选任何汇报事项，请先点击上方「筛选事项」勾选需要纳入的内容。"
                      : "当前时间范围内暂无任务排期或今日小事，可切换上方周期或范围查看。"}
                  </div>
                ) : isMobile && !mobileWideTable ? (
                  <div className={`mob-report-cards-wrap ${aiBusy ? "report-body-busy" : ""}`}>
                    <div className="mob-report-mode-bar">
                      <span>移动卡片模式 · 修改实时同步导出</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ height: 26, fontSize: 11.5, padding: "0 8px" }}
                        onClick={() => setMobileWideTable(true)}
                      >
                        <Icon.Table size={12} /> 切横表
                      </button>
                    </div>
                    <div className="mob-report-cards">
                      {rows.map((row, idx) => (
                        <article key={row.id} className="mob-report-card">
                          <div className="mob-report-card-head">
                            <span className="mob-report-idx tabular">{idx + 1}</span>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <EditableCell
                                className="mob-report-card-title"
                                value={cellVal(row, "name", row.name)}
                                onChange={(val) => handleCellChange(row.id, "name", val)}
                              />
                              <div className="mob-report-card-badges">
                                <span className={`badge ${row.isProjectGroup ? "badge-done" : "badge-neutral"}`}>
                                  {row.isProjectGroup ? `项目 · ${row.subTaskCount}项` : row.category}
                                </span>
                                {!row.isProjectGroup && row.tag ? (
                                  <span className="badge badge-active">{row.tag}</span>
                                ) : null}
                                <span className={`badge ${row.status === "已完成" ? "badge-done" : row.status === "推进中" ? "badge-active" : "badge-neutral"}`}>
                                  {row.status}
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="mob-report-meta tabular">
                            <span>责任人：{row.owner}{row.members && row.members !== "—" ? ` · ${row.members}` : ""}</span>
                            <span>
                              {row.startLabel}
                              {row.endLabel && row.endLabel !== row.startLabel ? ` ~ ${row.endLabel}` : ""}
                            </span>
                          </div>

                          {isMonthlyAssessment ? (
                            <div className="mob-report-fields">
                              <div className="mob-report-field">
                                <div className="mob-report-field-label">工作内容及结果要求</div>
                                <EditableCell
                                  className="mob-report-editable"
                                  collapsible
                                  placeholder="补充结果要求…"
                                  value={cellVal(row, "deliverables", row.deliverables)}
                                  onChange={(val) => handleCellChange(row.id, "deliverables", val)}
                                />
                              </div>
                              {source.weekBuckets.map((b, wi) => {
                                const wp = cellVal(row, `w${wi}p`, row.weeks?.[wi]?.plan || "");
                                const wd = cellVal(row, `w${wi}d`, row.weeks?.[wi]?.done || "");
                                if (!wp && !wd) return null;
                                return (
                                  <div key={b.index} className="mob-report-week-box">
                                    <div className="mob-report-field-label tabular">{b.label}（{b.shortRange}）</div>
                                    <div className="mob-report-week-pair">
                                      <div>
                                        <span className="mob-report-mini-tag">计划</span>
                                        <EditableCell
                                          className="mob-report-editable"
                                          collapsible
                                          value={wp}
                                          onChange={(val) => handleCellChange(row.id, `w${wi}p`, val)}
                                        />
                                      </div>
                                      <div>
                                        <span className="mob-report-mini-tag">完成</span>
                                        <EditableCell
                                          className="mob-report-editable"
                                          collapsible
                                          value={wd}
                                          onChange={(val) => handleCellChange(row.id, `w${wi}d`, val)}
                                        />
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                              <div className="mob-report-field">
                                <div className="mob-report-field-label">自评 / 备注</div>
                                <EditableCell
                                  className="mob-report-editable"
                                  placeholder="补充自评或备注…"
                                  value={cellVal(row, "risk", row.risk)}
                                  onChange={(val) => handleCellChange(row.id, "risk", val)}
                                />
                              </div>
                            </div>
                          ) : (
                            <div className="mob-report-fields">
                              <div className="mob-report-field">
                                <div className="mob-report-field-label">
                                  {mode === "daily" ? "今日进展与完成情况" : mode === "monthly" ? "本月进展与完成情况" : "本周进展与完成情况"}
                                </div>
                                <EditableCell
                                  className="mob-report-editable"
                                  collapsible
                                  placeholder="填写进展…"
                                  value={cellVal(row, "progress", row.progressText)}
                                  onChange={(val) => handleCellChange(row.id, "progress", val)}
                                />
                              </div>
                              <div className="mob-report-field">
                                <div className="mob-report-field-label">
                                  {mode === "daily" ? "明日计划" : mode === "monthly" ? "下月计划" : "下周计划"}
                                </div>
                                <EditableCell
                                  className="mob-report-editable"
                                  collapsible
                                  placeholder="填写下阶段计划…"
                                  value={cellVal(row, "next", row.nextText)}
                                  onChange={(val) => handleCellChange(row.id, "next", val)}
                                />
                              </div>
                              {(row.risk || editedCells[`${row.id}::risk`]) ? (
                                <div className="mob-report-field">
                                  <div className="mob-report-field-label">状态 / 风险备注</div>
                                  <EditableCell
                                    className="mob-report-editable report-excel-risk"
                                    value={cellVal(row, "risk", row.risk)}
                                    onChange={(val) => handleCellChange(row.id, "risk", val)}
                                  />
                                </div>
                              ) : null}
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                    <div className="report-excel-footer tabular">
                      <span>点文字可直接编辑，复制与导出保留修改</span>
                      <span>共 {rows.length} 项</span>
                    </div>
                  </div>
                ) : isMonthlyAssessment ? (
                  <>
                    {isMobile ? (
                      <div className="mob-report-mode-bar">
                        <span>表格预览</span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 26, fontSize: 11.5, padding: "0 8px" }}
                          onClick={() => setMobileWideTable(false)}
                        >
                          切回卡片
                        </button>
                      </div>
                    ) : null}

                    {/* Monthly Week Switcher Bar: Overview + W1..W5 focused single-week tabs */}
                    <div className="report-month-weekbar">
                      <div className="report-month-week-tabs" role="tablist" aria-label="月报周次视图">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={activeMonthlyWeekIdx === null}
                          className={`report-month-week-tab ${activeMonthlyWeekIdx === null ? "active" : ""}`}
                          onClick={() => setMonthlyWeekTab("overview")}
                        >
                          <span>整月概览</span>
                          <span className="report-month-tab-badge tabular">{rows.length}</span>
                        </button>
                        {source.weekBuckets.map((b, wi) => {
                          const cnt = monthlyWeekRowCounts[wi] || 0;
                          const isActive = activeMonthlyWeekIdx === wi;
                          return (
                            <button
                              key={b.index}
                              type="button"
                              role="tab"
                              aria-selected={isActive}
                              className={`report-month-week-tab ${isActive ? "active" : ""} ${cnt === 0 ? "is-empty" : ""}`}
                              onClick={() => setMonthlyWeekTab(wi)}
                            >
                              <span>{b.label}</span>
                              <span className="report-month-tab-range tabular">{b.shortRange}</span>
                              <span className="report-month-tab-badge tabular">{cnt}</span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="report-month-week-actions">
                        {activeMonthlyWeekIdx === null ? (
                          <button
                            type="button"
                            className="report-picker-link muted"
                            onClick={handleToggleExpandAllMonthlyRows}
                          >
                            {allMonthlyRowsExpanded ? "全部收起" : "全部展开"}
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className={`btn btn-sm report-month-action-btn ${monthlyOnlyActiveWeek ? "btn-primary" : "btn-secondary"}`}
                              onClick={() => setMonthlyOnlyActiveWeek((v) => !v)}
                            >
                              仅看本周有记录 ({monthlyWeekRowCounts[activeMonthlyWeekIdx] || 0}/{rows.length})
                            </button>
                            {hasLongMonthlyWeekCells ? (
                              <button
                                type="button"
                                className="report-picker-link muted"
                                onClick={() => setExpandAllRows((v) => !v)}
                              >
                                {expandAllRows ? "折叠长内容" : "全部展开"}
                              </button>
                            ) : null}
                          </>
                        )}
                      </div>
                    </div>

                    <div className={`report-excel-wrap ${aiBusy ? "report-body-busy" : ""}`}>
                      {activeMonthlyWeekIdx === null ? (
                        <table className="report-excel-table monthly-overview-table">
                          <colgroup>
                            <col style={{ width: 46 }} />
                            <col />
                            <col style={{ width: 96 }} />
                            <col style={{ width: 108 }} />
                            <col style={{ width: 60 }} />
                            <col style={{ width: 332 }} />
                            <col style={{ width: 132 }} />
                          </colgroup>
                          <thead>
                            <tr>
                              <th>序号</th>
                              <th className="col-left">工作内容及结果要求</th>
                              <th>起止时间</th>
                              <th>责任人 / 组员</th>
                              <th>分值</th>
                              <th className="col-left week-group">各周进展（点击展开明细）</th>
                              <th className="score-col">自评 / 备注</th>
                            </tr>
                          </thead>
                          <tbody>
                            {rows.map((row, idx) => {
                              const isExpanded = expandedMonthlyRowIds.has(row.id);
                              const showEmptyWeeks = Boolean(showEmptyWeeksByRow[row.id]);
                              const focusedWeekIdx = focusedWeekByRow[row.id];
                              const weekSummaries = source.weekBuckets.map((b, wi) => {
                                const plan = cellVal(row, `w${wi}p`, row.weeks?.[wi]?.plan || "");
                                const done = cellVal(row, `w${wi}d`, row.weeks?.[wi]?.done || "");
                                const hasPlan = Boolean(String(plan || "").trim());
                                const hasDone = Boolean(String(done || "").trim());
                                const hasData = hasPlan || hasDone;
                                const count = Math.max(countWeekCellLines(plan), countWeekCellLines(done));
                                const doneLooksFinished = hasDone && String(done).trim() !== "推进中";
                                return { bucket: b, wi, plan, done, hasData, count, doneLooksFinished };
                              });
                              const activeWeeks = weekSummaries.filter((w) => w.hasData);
                              const cardsToRender = (showEmptyWeeks || activeWeeks.length === 0) ? weekSummaries : activeWeeks;

                              return (
                                <React.Fragment key={row.id}>
                                  <tr className={isExpanded ? "report-month-row-expanded" : ""}>
                                    <td className="report-excel-center tabular" style={{ color: "var(--ink-muted)" }}>{idx + 1}</td>
                                    <td>
                                      <div className="report-excel-cell-title">
                                        <span>{row.name}</span>
                                        {row.isProjectGroup ? (
                                          <span className="badge badge-done">项目 · {row.subTaskCount}项</span>
                                        ) : row.tag ? (
                                          <span className="badge badge-active">{row.tag}</span>
                                        ) : null}
                                      </div>
                                      <EditableCell
                                        className="report-excel-subtext"
                                        collapsible
                                        placeholder="补充结果要求…"
                                        value={cellVal(row, "deliverables", row.deliverables)}
                                        onChange={(val) => handleCellChange(row.id, "deliverables", val)}
                                      />
                                    </td>
                                    <td className="report-excel-center report-excel-muted tabular">
                                      <div className="report-excel-dates">
                                        <span>{row.startLabel}</span>
                                        {row.endLabel && row.endLabel !== row.startLabel ? (
                                          <span className="report-excel-date-end">至 {row.endLabel}</span>
                                        ) : null}
                                      </div>
                                    </td>
                                    <td className="report-excel-people">
                                      <div style={{ fontWeight: 500 }}>{row.owner}</div>
                                      {row.members && row.members !== "—" ? (
                                        <div className="report-excel-muted" style={{ marginTop: 3 }}>{row.members}</div>
                                      ) : null}
                                    </td>
                                    <td className="report-excel-center tabular">
                                      <EditableCell
                                        placeholder="—"
                                        value={cellVal(row, "score", row.score)}
                                        onChange={(val) => handleCellChange(row.id, "score", val)}
                                      />
                                    </td>
                                    <td>
                                      <div className="report-month-pills-wrap">
                                        <div className="report-month-pills">
                                          {weekSummaries.map((w) => (
                                            <button
                                              key={w.wi}
                                              type="button"
                                              className={`report-month-pill ${w.hasData ? (w.doneLooksFinished ? "is-done" : "is-active") : "is-empty"} ${isExpanded && focusedWeekIdx === w.wi ? "is-selected" : ""}`}
                                              onClick={() => handleClickMonthlyWeekPill(row.id, w.wi, !w.hasData)}
                                            >
                                              <span className="report-month-pill-wk">第{w.wi + 1}周</span>
                                              <span className="report-month-pill-meta tabular">
                                                {w.hasData ? (w.count > 0 ? `${w.count}条` : "有记录") : "空"}
                                              </span>
                                            </button>
                                          ))}
                                        </div>
                                        <button
                                          type="button"
                                          className="report-month-row-toggle"
                                          onClick={() => toggleMonthlyRowExpand(row.id)}
                                        >
                                          {isExpanded ? (
                                            <>
                                              <Icon.ChevronDown size={13} /> 收起周明细
                                            </>
                                          ) : (
                                            <>
                                              <Icon.ChevronRight size={13} />
                                              {activeWeeks.length > 0
                                                ? `展开 ${activeWeeks.length} 周明细`
                                                : "展开补充周计划"}
                                            </>
                                          )}
                                        </button>
                                      </div>
                                    </td>
                                    <td>
                                      <EditableCell
                                        className={row.risk ? "report-excel-risk" : "report-excel-muted"}
                                        placeholder="补充自评/备注…"
                                        value={cellVal(row, "risk", row.risk)}
                                        onChange={(val) => handleCellChange(row.id, "risk", val)}
                                      />
                                    </td>
                                  </tr>

                                  {isExpanded ? (
                                    <tr className="report-month-expand-row">
                                      <td colSpan={7}>
                                        <div className="report-month-expand-panel">
                                          <div className="report-month-expand-head">
                                            <div className="report-month-expand-title">
                                              <strong>{row.name}</strong>
                                              <span className="report-excel-muted tabular">
                                                本月 {activeWeeks.length}/{source.weekBuckets.length} 周有记录 · 点卡片内文字可直接微调
                                              </span>
                                            </div>
                                            <div className="report-month-expand-actions">
                                              {activeWeeks.length < source.weekBuckets.length && activeWeeks.length > 0 ? (
                                                <button
                                                  type="button"
                                                  className="report-picker-link muted"
                                                  onClick={() => setShowEmptyWeeksByRow((prev) => ({
                                                    ...prev,
                                                    [row.id]: !prev[row.id]
                                                  }))}
                                                >
                                                  {showEmptyWeeks ? "隐藏空周" : `显示全部 ${source.weekBuckets.length} 周`}
                                                </button>
                                              ) : null}
                                              <button
                                                type="button"
                                                className="report-picker-link"
                                                onClick={() => toggleMonthlyRowExpand(row.id)}
                                              >
                                                收起
                                              </button>
                                            </div>
                                          </div>

                                          <div className="report-month-week-grid">
                                            {cardsToRender.map((w) => (
                                              <div
                                                key={w.wi}
                                                className={`report-month-week-card ${focusedWeekIdx === w.wi ? "is-focused" : ""} ${!w.hasData ? "is-empty" : ""}`}
                                              >
                                                <div className="report-month-week-card-head">
                                                  <span className="report-month-week-card-title tabular">
                                                    {w.bucket.label}
                                                    <span className="report-month-week-card-range">（{w.bucket.shortRange}）</span>
                                                  </span>
                                                  <button
                                                    type="button"
                                                    className="report-month-jump-btn"
                                                    onClick={() => setMonthlyWeekTab(w.wi)}
                                                  >
                                                    看本周全员 <Icon.ArrowRight size={11} />
                                                  </button>
                                                </div>
                                                <div className="report-month-week-card-body">
                                                  <div className="report-month-week-field">
                                                    <div className="report-month-field-label plan">工作计划</div>
                                                    <EditableCell
                                                      className="report-excel-progress"
                                                      collapsible
                                                      placeholder="点击补充本周计划…"
                                                      value={w.plan}
                                                      onChange={(val) => handleCellChange(row.id, `w${w.wi}p`, val)}
                                                    />
                                                  </div>
                                                  <div className="report-month-week-field">
                                                    <div className="report-month-field-label done">完成情况</div>
                                                    <EditableCell
                                                      className="report-excel-progress"
                                                      collapsible
                                                      placeholder="点击补充完成情况…"
                                                      value={w.done}
                                                      onChange={(val) => handleCellChange(row.id, `w${w.wi}d`, val)}
                                                    />
                                                  </div>
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                        </div>
                                      </td>
                                    </tr>
                                  ) : null}
                                </React.Fragment>
                              );
                            })}
                          </tbody>
                        </table>
                      ) : (
                        <table className="report-excel-table monthly-single-week-table">
                          <colgroup>
                            <col style={{ width: 44 }} />
                            <col style={{ width: 196 }} />
                            <col style={{ width: 92 }} />
                            <col style={{ width: 102 }} />
                            <col style={{ width: 56 }} />
                            <col />
                            <col />
                            <col style={{ width: 128 }} />
                          </colgroup>
                          <thead>
                            <tr>
                              <th>序号</th>
                              <th className="col-left">工作内容及结果要求</th>
                              <th>起止时间</th>
                              <th>责任人 / 组员</th>
                              <th>分值</th>
                              <th className="col-left week-group">
                                {activeMonthlyBucket.label}（{activeMonthlyBucket.shortRange}）· 工作计划
                              </th>
                              <th className="col-left week-group">
                                {activeMonthlyBucket.label} · 完成情况
                              </th>
                              <th className="score-col">自评 / 备注</th>
                            </tr>
                          </thead>
                          <tbody>
                            {monthlyVisibleSingleWeekRows.length === 0 ? (
                              <tr>
                                <td colSpan={8} className="report-excel-center" style={{ padding: "32px 16px", color: "var(--ink-muted)" }}>
                                  <div>{activeMonthlyBucket.label}暂无任务记录。</div>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    style={{ marginTop: 10 }}
                                    onClick={() => setMonthlyOnlyActiveWeek(false)}
                                  >
                                    显示全部 {rows.length} 行（可直接补充本周计划）
                                  </button>
                                </td>
                              </tr>
                            ) : monthlyVisibleSingleWeekRows.map((row) => {
                              const origIdx = rows.indexOf(row);
                              const wp = cellVal(row, `w${activeMonthlyWeekIdx}p`, row.weeks?.[activeMonthlyWeekIdx]?.plan || "");
                              const wd = cellVal(row, `w${activeMonthlyWeekIdx}d`, row.weeks?.[activeMonthlyWeekIdx]?.done || "");
                              return (
                                <tr key={row.id}>
                                  <td className="report-excel-center tabular" style={{ color: "var(--ink-muted)" }}>{origIdx + 1}</td>
                                  <td>
                                    <div className="report-excel-cell-title">
                                      <span>{row.name}</span>
                                      {row.isProjectGroup ? (
                                        <span className="badge badge-done">项目 · {row.subTaskCount}项</span>
                                      ) : row.tag ? (
                                        <span className="badge badge-active">{row.tag}</span>
                                      ) : null}
                                    </div>
                                    <EditableCell
                                      className="report-excel-subtext"
                                      collapsible
                                      forceExpanded={expandAllRows}
                                      placeholder="补充结果要求…"
                                      value={cellVal(row, "deliverables", row.deliverables)}
                                      onChange={(val) => handleCellChange(row.id, "deliverables", val)}
                                    />
                                  </td>
                                  <td className="report-excel-center report-excel-muted tabular">
                                    <div className="report-excel-dates">
                                      <span>{row.startLabel}</span>
                                      {row.endLabel && row.endLabel !== row.startLabel ? (
                                        <span className="report-excel-date-end">至 {row.endLabel}</span>
                                      ) : null}
                                    </div>
                                  </td>
                                  <td className="report-excel-people">
                                    <div style={{ fontWeight: 500 }}>{row.owner}</div>
                                    {row.members && row.members !== "—" ? (
                                      <div className="report-excel-muted" style={{ marginTop: 3 }}>{row.members}</div>
                                    ) : null}
                                  </td>
                                  <td className="report-excel-center tabular">
                                    <EditableCell
                                      placeholder="—"
                                      value={cellVal(row, "score", row.score)}
                                      onChange={(val) => handleCellChange(row.id, "score", val)}
                                    />
                                  </td>
                                  <td>
                                    <EditableCell
                                      className="report-excel-progress"
                                      collapsible
                                      forceExpanded={expandAllRows}
                                      placeholder="点击补充本周计划…"
                                      value={wp}
                                      onChange={(val) => handleCellChange(row.id, `w${activeMonthlyWeekIdx}p`, val)}
                                    />
                                  </td>
                                  <td>
                                    <EditableCell
                                      className="report-excel-progress"
                                      collapsible
                                      forceExpanded={expandAllRows}
                                      placeholder="点击补充完成情况…"
                                      value={wd}
                                      onChange={(val) => handleCellChange(row.id, `w${activeMonthlyWeekIdx}d`, val)}
                                    />
                                  </td>
                                  <td>
                                    <EditableCell
                                      className={row.risk ? "report-excel-risk" : "report-excel-muted"}
                                      placeholder="补充自评/备注…"
                                      value={cellVal(row, "risk", row.risk)}
                                      onChange={(val) => handleCellChange(row.id, "risk", val)}
                                    />
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      )}
                    </div>
                    <div className="report-excel-footer tabular">
                      <span>
                        合计分值：<strong>{monthlyTotalScore.hasValue ? monthlyTotalScore.total : "—"}</strong>
                        {" · "}共 {rows.length} 项工作 · 导出 Excel / 复制到 WPS 自动输出完整 {7 + source.weekBuckets.length * 2 + 1} 列月报考核表
                      </span>
                      <span>点击文字可直接微调</span>
                    </div>
                  </>
                ) : (
                  <>
                    {isMobile ? (
                      <div className="mob-report-mode-bar">
                        <span>横表预览（可左右滑动）</span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 26, fontSize: 11.5, padding: "0 8px" }}
                          onClick={() => setMobileWideTable(false)}
                        >
                          切回卡片
                        </button>
                      </div>
                    ) : null}
                    <div className={`report-excel-wrap ${aiBusy ? "report-body-busy" : ""}`}>
                      <table className="report-excel-table standard-table">
                      <colgroup>
                        <col style={{ width: 44 }} />
                        <col style={{ width: 172 }} />
                        <col style={{ width: 106 }} />
                        <col style={{ width: 96 }} />
                        <col />
                        <col style={{ width: hasAnyNextPlan ? 204 : 104 }} />
                        <col style={{ width: hasAnyRisk ? 136 : 96 }} />
                      </colgroup>
                      <thead>
                        <tr>
                          <th>序号</th>
                          <th className="col-left">项目 / 工作事项</th>
                          <th>责任人 / 组员</th>
                          <th>起止时间</th>
                          <th className="col-left">{mode === "daily" ? "今日进展与完成情况" : mode === "monthly" ? "本月进展与完成情况" : "本周进展与完成情况"}</th>
                          <th className="col-left">{mode === "daily" ? "明日计划" : mode === "monthly" ? "下月计划" : "下周计划"}</th>
                          <th>状态 / 风险备注</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row, idx) => (
                          <tr key={row.id}>
                            <td className="report-excel-center tabular" style={{ color: "var(--ink-muted)" }}>{idx + 1}</td>
                            <td>
                              <EditableCell
                                className="report-excel-cell-title"
                                value={cellVal(row, "name", row.name)}
                                onChange={(val) => handleCellChange(row.id, "name", val)}
                              />
                              <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6 }}>
                                <span className={`badge ${row.isProjectGroup ? "badge-done" : "badge-neutral"}`}>
                                  {row.isProjectGroup ? `项目 · 含 ${row.subTaskCount} 项` : row.category}
                                </span>
                                {!row.isProjectGroup && row.tag ? (
                                  <span className="badge badge-active">{row.tag}</span>
                                ) : null}
                              </div>
                            </td>
                            <td className="report-excel-people">
                              <div style={{ fontWeight: 500 }}>{row.owner}</div>
                              {row.members && row.members !== "—" ? (
                                <div className="report-excel-muted" style={{ marginTop: 3 }}>{row.members}</div>
                              ) : null}
                            </td>
                            <td className="report-excel-center report-excel-muted tabular">
                              <div className="report-excel-dates">
                                <span>{row.startLabel}</span>
                                {row.endLabel && row.endLabel !== row.startLabel ? (
                                  <span className="report-excel-date-end">至 {row.endLabel}</span>
                                ) : null}
                              </div>
                            </td>
                            <td>
                              <EditableCell
                                className="report-excel-progress"
                                collapsible
                                forceExpanded={expandAllRows}
                                value={cellVal(row, "progress", row.progressText)}
                                onChange={(val) => handleCellChange(row.id, "progress", val)}
                              />
                            </td>
                            <td>
                              <EditableCell
                                className="report-excel-muted report-excel-next"
                                collapsible
                                forceExpanded={expandAllRows}
                                value={cellVal(row, "next", row.nextText)}
                                onChange={(val) => handleCellChange(row.id, "next", val)}
                              />
                            </td>
                            <td className="report-excel-status-cell">
                              <span className={`badge ${row.status === "已完成" ? "badge-done" : row.status === "推进中" ? "badge-active" : "badge-neutral"}`}>
                                {row.status}
                              </span>
                              <EditableCell
                                className={row.risk ? "report-excel-risk" : "report-excel-muted report-excel-risk-empty"}
                                placeholder="补充备注…"
                                value={cellVal(row, "risk", row.risk)}
                                onChange={(val) => handleCellChange(row.id, "risk", val)}
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                    <div className="report-excel-footer tabular">
                      <span>点击表格内文字可直接微调，导出与复制保留修改</span>
                      <span>共 {rows.length} 行</span>
                    </div>
                  </>
                )
              ) : (
                <div className={`report-text-wrap ${aiBusy && !isStreamingText ? "report-body-busy" : ""}`}>
                  <textarea
                    ref={reportTextareaRef}
                    className={`report-textarea ${isStreamingText ? "is-streaming" : ""}`}
                    aria-label="汇报内容"
                    readOnly={aiBusy}
                    placeholder="当前时间范围内暂无勾选的汇报事项，可直接输入或切换周期…"
                    value={displayedText}
                    onChange={(event) => {
                      if (aiBusy) return;
                      setEditedText(event.target.value);
                    }}
                  />
                  <div className="report-text-footer tabular">
                    <span>
                      {isStreamingText
                        ? "AI 正在实时撰写，完成后可直接编辑微调"
                        : `${effectiveGroupByProject ? "已按项目归类" : "按任务明细展示"} · 自动隐藏空板块 · 可直接编辑微调`}
                    </span>
                    <span>共 {displayedText.length} 字</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
