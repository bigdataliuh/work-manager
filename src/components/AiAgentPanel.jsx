import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatRecurrenceLabel } from "../data.js";
import {
  deleteAgentConversation,
  executeAgentProposal,
  getAgentConversation,
  getKbDocumentUrl,
  listAgentConversations,
  rejectAgentProposal,
  streamAgentChat
} from "../sync.js";
import { Checkbox } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { PriorityBadge, hasOpenOverlay } from "./UI.jsx";

const OP_TYPE_META = {
  add_daily_plan: { label: "排入计划", tone: "accent" },
  reschedule_plan: { label: "顺延改期", tone: "warning" },
  toggle_plan_done: { label: "完成状态", tone: "success" },
  update_task: { label: "更新任务", tone: "accent" },
  update_checklist: { label: "子清单", tone: "accent" },
  archive_task: { label: "完结归档", tone: "muted" },
  toggle_inbox_done: { label: "今日小事", tone: "success" },
  add_comment: { label: "发表评论", tone: "accent" },
  complete_notification: { label: "处理提醒", tone: "success" }
};

function getTimeGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "早上好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

function formatConvTime(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "昨天";
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function collectKbSourcesFromSteps(toolSteps = []) {
  const map = new Map();
  for (const step of toolSteps || []) {
    if (!Array.isArray(step?.kbSources)) continue;
    for (const src of step.kbSources) {
      const id = Number(src?.documentId || src?.id || 0);
      if (!id || map.has(id)) continue;
      map.set(id, { ...src, id, documentId: id });
    }
  }
  return [...map.values()];
}

function matchKbSourceByTitle(rawTitle, kbSources = []) {
  if (!rawTitle || !kbSources.length) return null;
  const clean = String(rawTitle).trim().toLowerCase().replace(/\.[^.]{1,8}$/, "");
  if (!clean) return null;
  const exact = kbSources.find((s) => {
    const t = String(s.title || "").trim().toLowerCase();
    const fn = String(s.fileName || "").trim().toLowerCase().replace(/\.[^.]{1,8}$/, "");
    return t === clean || fn === clean;
  });
  if (exact) return exact;
  return kbSources.find((s) => {
    const t = String(s.title || "").trim().toLowerCase();
    return t && (t.includes(clean) || clean.includes(t));
  }) || null;
}

function renderInlineSegments(text, taskLookup, onOpenTask, keyPrefix, kbSources = [], onOpenKbDoc = null) {
  if (!text) return null;
  // Tokenize **bold**, `code`, 「taskName」, and 《kbDocTitle》 safely into React nodes (no HTML injection)
  const tokenRe = /(\*\*[^*\n]+?\*\*|`[^`\n]+?`|「[^」\n]{2,60}」|《[^》\n]{1,120}》)/g;
  const parts = String(text).split(tokenRe);
  return parts.map((part, idx) => {
    if (!part) return null;
    const key = `${keyPrefix}-${idx}`;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={key} className="agent-inline-code">{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("「") && part.endsWith("」") && taskLookup && onOpenTask) {
      const inner = part.slice(1, -1).trim();
      const matchedTask = taskLookup.get(inner);
      if (matchedTask) {
        return (
          <button
            key={key}
            type="button"
            className="agent-task-link"
            data-tooltip="点击查看任务详情"
            onClick={() => onOpenTask(matchedTask)}
          >
            {part}
          </button>
        );
      }
    }
    if (part.startsWith("《") && part.endsWith("》") && kbSources.length) {
      const inner = part.slice(1, -1).trim();
      const matchedDoc = matchKbSourceByTitle(inner, kbSources);
      if (matchedDoc) {
        return (
          <button
            key={key}
            type="button"
            className="agent-kb-link"
            data-tooltip={matchedDoc.canPreview ? `点击在线预览《${matchedDoc.title}》` : `点击下载《${matchedDoc.title}》`}
            onClick={() => {
              if (matchedDoc.canPreview && onOpenKbDoc) {
                onOpenKbDoc(matchedDoc);
              } else {
                const a = document.createElement("a");
                a.href = getKbDocumentUrl(matchedDoc.documentId, "download");
                if (matchedDoc.fileName) a.download = matchedDoc.fileName;
                a.click();
              }
            }}
          >
            {part}
          </button>
        );
      }
    }
    return <React.Fragment key={key}>{part}</React.Fragment>;
  });
}

function parseTableCells(line) {
  return String(line || "")
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function isTableSeparatorLine(line) {
  const cells = parseTableCells(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function RichAgentText({ text, taskLookup, onOpenTask, kbSources = [], onOpenKbDoc = null }) {
  const blocks = useMemo(() => {
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let listBuf = null;

    function flushList() {
      if (listBuf) {
        out.push(listBuf);
        listBuf = null;
      }
    }

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx].trimEnd();
      const trimmed = line.trim();
      if (!trimmed) {
        flushList();
        continue;
      }
      if (/^-{3,}$/.test(trimmed)) {
        flushList();
        out.push({ type: "hr", key: `hr-${idx}` });
        continue;
      }
      if (trimmed.startsWith("|") && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1])) {
        flushList();
        const headers = parseTableCells(trimmed);
        const rows = [];
        idx += 2;
        while (idx < lines.length && lines[idx].trim().startsWith("|")) {
          rows.push(parseTableCells(lines[idx]));
          idx += 1;
        }
        idx -= 1;
        out.push({ type: "table", headers, rows, key: `tbl-${idx}` });
        continue;
      }
      const quoteMatch = trimmed.match(/^>\s?(.*)$/);
      if (quoteMatch) {
        flushList();
        out.push({ type: "quote", text: quoteMatch[1], key: `q-${idx}` });
        continue;
      }
      const headMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
      if (headMatch) {
        flushList();
        out.push({ type: "heading", text: headMatch[1], key: `h-${idx}` });
        continue;
      }
      const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
      if (ulMatch) {
        if (!listBuf || listBuf.type !== "ul") {
          flushList();
          listBuf = { type: "ul", items: [], key: `ul-${idx}` };
        }
        listBuf.items.push(ulMatch[1]);
        continue;
      }
      const olMatch = trimmed.match(/^(\d+)[.、]\s+(.+)$/);
      if (olMatch) {
        if (!listBuf || listBuf.type !== "ol") {
          flushList();
          listBuf = { type: "ol", items: [], key: `ol-${idx}` };
        }
        listBuf.items.push({ num: olMatch[1], text: olMatch[2] });
        continue;
      }
      flushList();
      out.push({ type: "p", text: trimmed, key: `p-${idx}` });
    }

    flushList();
    return out;
  }, [text]);

  if (!blocks.length) return null;

  return (
    <div className="agent-rich-text">
      {blocks.map((b) => {
        if (b.type === "hr") return <hr key={b.key} className="agent-hr" />;
        if (b.type === "quote") {
          return (
            <blockquote key={b.key} className="agent-quote">
              {renderInlineSegments(b.text, taskLookup, onOpenTask, b.key, kbSources, onOpenKbDoc)}
            </blockquote>
          );
        }
        if (b.type === "table") {
          return (
            <div key={b.key} className="agent-table-wrap">
              <table className="agent-table">
                <thead>
                  <tr>
                    {b.headers.map((h, i) => (
                      <th key={`${b.key}-h-${i}`}>{renderInlineSegments(h, taskLookup, onOpenTask, `${b.key}-h-${i}`, kbSources, onOpenKbDoc)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((row, rIdx) => (
                    <tr key={`${b.key}-r-${rIdx}`}>
                      {b.headers.map((_, cIdx) => (
                        <td key={`${b.key}-c-${rIdx}-${cIdx}`}>
                          {renderInlineSegments(row[cIdx] || "", taskLookup, onOpenTask, `${b.key}-c-${rIdx}-${cIdx}`, kbSources, onOpenKbDoc)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (b.type === "heading") {
          return (
            <div key={b.key} className="agent-heading">
              {renderInlineSegments(b.text, taskLookup, onOpenTask, b.key, kbSources, onOpenKbDoc)}
            </div>
          );
        }
        if (b.type === "ul") {
          return (
            <ul key={b.key} className="agent-list">
              {b.items.map((item, i) => (
                <li key={`${b.key}-${i}`}>
                  {renderInlineSegments(item, taskLookup, onOpenTask, `${b.key}-${i}`, kbSources, onOpenKbDoc)}
                </li>
              ))}
            </ul>
          );
        }
        if (b.type === "ol") {
          return (
            <ol key={b.key} className="agent-list agent-list-ol">
              {b.items.map((item, i) => (
                <li key={`${b.key}-${i}`}>
                  {renderInlineSegments(item.text, taskLookup, onOpenTask, `${b.key}-${i}`, kbSources, onOpenKbDoc)}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={b.key} className="agent-p">
            {renderInlineSegments(b.text, taskLookup, onOpenTask, b.key, kbSources, onOpenKbDoc)}
          </p>
        );
      })}
    </div>
  );
}

function ToolTraceBlock({ toolSteps = [], activeTool = null }) {
  const [expanded, setExpanded] = useState(false);
  const count = toolSteps.length;
  if (!count && !activeTool) return null;

  return (
    <div className="agent-tools-box">
      {activeTool ? (
        <div className="agent-tool-live">
          <span className="agent-pulse-dot" />
          <span>正在{activeTool.label}…</span>
        </div>
      ) : null}

      {count > 0 ? (
        <>
          <button
            type="button"
            className="agent-tools-toggle"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
          >
            <span>已调用 {count} 个工具</span>
            <Icon.ChevronDown size={13} className={`agent-tools-chevron ${expanded ? "open" : ""}`} />
          </button>
          {expanded ? (
            <div className="agent-tools-list">
              {toolSteps.map((step, idx) => (
                <div key={step.id || idx} className={`agent-tool-step ${step.ok === false ? "error" : ""}`}>
                  <span className="agent-tool-icon">
                    {step.ok === false ? <Icon.Alert size={13} /> : <Icon.CheckCircle size={13} />}
                  </span>
                  <div className="agent-tool-body">
                    <div className="agent-tool-head">
                      <span className="agent-tool-label">{step.label || step.tool}</span>
                      {typeof step.durationMs === "number" ? (
                        <span className="agent-tool-ms">{step.durationMs}ms</span>
                      ) : null}
                    </div>
                    {step.summary ? <div className="agent-tool-summary">{step.summary}</div> : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function ProposalCard({
  messageId,
  proposal,
  busy = false,
  readyToAct = true,
  onExecute,
  onReject,
  onUndo
}) {
  const listLength = useMemo(() => {
    if (proposal.type === "create_items") return (proposal.payload?.items || []).length;
    if (proposal.type === "update_workspace") return (proposal.payload?.operations || []).length;
    return 0;
  }, [proposal]);

  const [selectedSet, setSelectedSet] = useState(() => new Set(Array.from({ length: listLength }, (_, i) => i)));

  useEffect(() => {
    setSelectedSet(new Set(Array.from({ length: listLength }, (_, i) => i)));
  }, [proposal.id, listLength]);

  const isPending = proposal.status === "pending";
  const isApplied = proposal.status === "applied";
  const isRejected = proposal.status === "rejected";
  const selectable = isPending && (proposal.type === "create_items" || proposal.type === "update_workspace");
  const selectedCount = selectedSet.size;

  function toggleIdx(idx) {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  const headerIcon =
    proposal.type === "push_dingtalk"
      ? <Icon.Send size={14} />
      : proposal.type === "create_items" && proposal.payload?.mode === "inbox"
        ? <Icon.Inbox size={14} />
        : proposal.type === "create_items"
          ? <Icon.Plus size={14} />
          : <Icon.CheckSquare size={14} />;

  return (
    <div className={`agent-proposal-card status-${proposal.status || "pending"}`}>
      <div className="agent-proposal-head">
        <div className="agent-proposal-title-row">
          <span className="agent-proposal-icon">{headerIcon}</span>
          <span className="agent-proposal-title">{proposal.title || "确认操作"}</span>
        </div>
        <span className={`agent-proposal-pill ${proposal.status || "pending"}`}>
          {isApplied ? (proposal.undone ? "已撤销" : "已执行") : isRejected ? "已取消" : "待确认"}
        </span>
      </div>

      {proposal.summary ? <div className="agent-proposal-summary">{proposal.summary}</div> : null}

      {proposal.type === "create_items" ? (
        <div className="agent-proposal-items">
          {(proposal.payload?.items || []).map((item, idx) => {
            const checked = selectedSet.has(idx);
            const isInbox = proposal.payload?.mode === "inbox";
            return (
              <div
                key={idx}
                className={`agent-proposal-row ${selectable ? "selectable" : ""} ${selectable && !checked ? "unchecked" : ""}`}
                onClick={selectable ? () => toggleIdx(idx) : undefined}
              >
                {selectable ? (
                  <Checkbox
                    checked={checked}
                    onChange={() => toggleIdx(idx)}
                    ariaLabel={`选择 ${item.name}`}
                  />
                ) : null}
                <div className="agent-proposal-row-body">
                  <div className="agent-proposal-row-main">
                    <span className="agent-proposal-row-name">{item.name}</span>
                    {!isInbox && item.priority ? <PriorityBadge priority={item.priority} /> : null}
                  </div>
                  <div className="agent-proposal-meta">
                    {isInbox ? (
                      <span>今日小事 · {item.day || "今天"}</span>
                    ) : (
                      <>
                        {item.category ? <span>{item.category}</span> : null}
                        {item.projectName ? <span>项目：{item.projectName}</span> : null}
                        {item.deadlineDate ? <span>截止 {item.deadlineDate}</span> : null}
                        {item.participants ? <span>{item.participants}</span> : null}
                        {item.recurrence ? <span>↻ {formatRecurrenceLabel(item.recurrence)}</span> : null}
                        {Array.isArray(item.checklist) && item.checklist.length > 0 ? <span>清单 {item.checklist.length} 项</span> : null}
                      </>
                    )}
                  </div>
                  {!isInbox && Array.isArray(item.dailyPlans) && item.dailyPlans.length > 0 ? (
                    <div className="agent-proposal-plans">
                      {item.dailyPlans.slice(0, 4).map((p, pIdx) => (
                        <span key={pIdx} className="agent-plan-chip">
                          {p.day?.slice(5)} · {p.title}
                        </span>
                      ))}
                      {item.dailyPlans.length > 4 ? (
                        <span className="agent-plan-chip">+{item.dailyPlans.length - 4} 项</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {proposal.type === "update_workspace" ? (
        <div className="agent-proposal-items">
          {(proposal.payload?.operations || []).map((op, idx) => {
            const checked = selectedSet.has(idx);
            const meta = OP_TYPE_META[op.op] || { label: "更新", tone: "accent" };
            return (
              <div
                key={idx}
                className={`agent-proposal-row ${selectable ? "selectable" : ""} ${selectable && !checked ? "unchecked" : ""}`}
                onClick={selectable ? () => toggleIdx(idx) : undefined}
              >
                {selectable ? (
                  <Checkbox
                    checked={checked}
                    onChange={() => toggleIdx(idx)}
                    ariaLabel={`选择 ${op.label || op.op}`}
                  />
                ) : null}
                <div className="agent-proposal-row-body">
                  <div className="agent-proposal-row-main">
                    <span className={`agent-op-tag tone-${meta.tone}`}>{meta.label}</span>
                    <span className="agent-proposal-row-name">{op.label || op.taskName || op.title}</span>
                  </div>
                  {op.reason ? <div className="agent-proposal-meta">理由：{op.reason}</div> : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {proposal.type === "push_dingtalk" ? (
        <div className="agent-dingtalk-preview">
          <div className="agent-dingtalk-title">
            标题：{proposal.payload?.title || "工作汇报"}
          </div>
          <pre className="agent-dingtalk-body">{proposal.payload?.text || ""}</pre>
        </div>
      ) : null}

      <div className="agent-proposal-footer">
        {isPending ? (
          !readyToAct ? (
            <span className="agent-proposal-note">正在生成完整方案…</span>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || (selectable && selectedCount === 0)}
                onClick={() => onExecute(messageId, proposal, selectable ? [...selectedSet].sort((a, b) => a - b) : null)}
              >
                {busy
                  ? "执行中…"
                  : selectable && selectedCount < listLength
                    ? `确认执行 (${selectedCount}/${listLength})`
                    : "确认执行"}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy}
                onClick={() => onReject(messageId, proposal)}
              >
                取消
              </button>
            </>
          )
        ) : null}

        {isApplied ? (
          <div className="agent-proposal-done-row">
            <span className="agent-proposal-done-text">
              <Icon.CheckCircle size={14} />
              <span>{proposal.undone ? "已撤销本次修改" : (proposal.resultMessage || "已执行")}</span>
            </span>
            {proposal.type !== "push_dingtalk" && typeof proposal.previousRevision === "number" && !proposal.undone ? (
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                disabled={busy}
                onClick={() => onUndo(messageId, proposal)}
              >
                <Icon.Undo size={12} /> 撤销
              </button>
            ) : null}
          </div>
        ) : null}

        {isRejected ? (
          <span className="agent-proposal-note">已取消本次操作</span>
        ) : null}
      </div>
    </div>
  );
}

export function AiAgentPanel({
  open,
  currentUser = null,
  workspaceUser = null,
  isImpersonating = false,
  canAccessTeam = false,
  isSuperAdmin = false,
  currentView = "today",
  selectedProjectId = null,
  selectedProjectName = "",
  activeTaskId = "",
  activeTaskName = "",
  todayKey = "",
  aiStatus = null,
  tasks = [],
  launchRequest = null,
  onClose,
  onBeforeSend,
  onWorkspaceSnapshot,
  onNotificationsMutated,
  onUndoProposal,
  onOpenTask,
  onOpenKbDoc,
  onOpenAiSettings,
  onRefreshAiStatus,
  onToast
}) {
  const [conversations, setConversations] = useState([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingConv, setLoadingConv] = useState(false);
  const [conversationId, setConversationId] = useState("");
  const [conversationTitle, setConversationTitle] = useState("新会话");
  const [messages, setMessages] = useState([]);
  const [inputText, setInputText] = useState("");
  const [pinnedKbDoc, setPinnedKbDoc] = useState(null);
  const [streaming, setStreaming] = useState(false);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [busyProposalKey, setBusyProposalKey] = useState(null);
  const [copiedMsgKey, setCopiedMsgKey] = useState(null);
  const [listening, setListening] = useState(false);

  const panelRef = useRef(null);
  const scrollRef = useRef(null);
  const textareaRef = useRef(null);
  const historyWrapRef = useRef(null);
  const streamAbortRef = useRef(null);
  const isNearBottomRef = useRef(true);
  const convSwitchSeqRef = useRef(0);
  const lastLaunchIdRef = useRef(0);
  const sendingRef = useRef(false);
  const recognitionRef = useRef(null);
  const intentionalStopRef = useRef(false);

  const supportsSpeech =
    typeof window !== "undefined" && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

  const displayName = currentUser?.displayName || currentUser?.username || "你";
  const aiUnavailable = aiStatus && aiStatus.available === false;

  const taskLookup = useMemo(() => {
    if (isImpersonating) return null;
    const map = new Map();
    for (const t of tasks || []) {
      const name = String(t?.name || "").trim();
      if (name.length >= 2) map.set(name, t);
    }
    return map;
  }, [tasks, isImpersonating]);

  const starterPrompts = useMemo(() => {
    const kbPrompt = {
      id: "kb-search",
      icon: <Icon.BookOpen size={16} />,
      label: "检索公司 / 部门 / 个人知识库",
      prompt: "帮我在知识库里查一下：",
      autoSend: false
    };
    const items = [
      ...(currentView === "kb" ? [kbPrompt] : []),
      {
        id: "today-tasks",
        icon: <Icon.Search size={16} />,
        label: "今天有哪些任务和临期提醒",
        prompt: "帮我查一下今天有哪些任务、今日小事和临期/逾期提醒？",
        autoSend: true
      },
      {
        id: "daily-summary",
        icon: <Icon.FileText size={16} />,
        label: "总结一下今天，起草日报",
        prompt: "帮我汇总一下今天的工作进展，起草一份简洁清晰的日报",
        autoSend: true
      },
      {
        id: "plan-today",
        icon: <Icon.Target size={16} />,
        label: "规划今日安排",
        prompt: "结合我的未完成顺延、高优任务和临期风险，帮我规划今天最值得聚焦的 3~5 件事",
        autoSend: true
      }
    ];
    if (currentView !== "kb") {
      items.push(kbPrompt);
    }
    if (canAccessTeam) {
      items.push({
        id: "team-risks",
        icon: <Icon.Users size={16} />,
        label: "查看团队与项目阻塞风险",
        prompt: "帮我查一下团队和项目本周有没有阻塞或逾期风险？",
        autoSend: true
      });
    }
    items.push({
      id: "meeting-extract",
      icon: <Icon.ListTodo size={16} />,
      label: "粘贴会议纪要提取任务",
      prompt: "请帮我把下面这段纪要拆解成正式任务并排期：\n",
      autoSend: false
    });
    return items;
  }, [canAccessTeam, currentView]);

  const stopSpeech = useCallback(() => {
    const rec = recognitionRef.current;
    if (!rec) return;
    intentionalStopRef.current = true;
    recognitionRef.current = null;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      if (typeof rec.abort === "function") rec.abort();
      else rec.stop();
    } catch {
      // ignore
    }
    setListening(false);
  }, []);

  const abortActiveStream = useCallback(() => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
    sendingRef.current = false;
    setStreaming(false);
  }, []);

  const refreshConversations = useCallback(async () => {
    if (!currentUser?.id) return;
    setLoadingList(true);
    try {
      const list = await listAgentConversations(25);
      setConversations(list);
    } catch {
      // keep previous list silently
    } finally {
      setLoadingList(false);
    }
  }, [currentUser?.id]);

  // Reset all state when switching logged-in account
  useEffect(() => {
    abortActiveStream();
    stopSpeech();
    setConversations([]);
    setConversationId("");
    setConversationTitle("新会话");
    setMessages([]);
    setInputText("");
    setPinnedKbDoc(null);
    setHistoryOpen(false);
    setBusyProposalKey(null);
  }, [currentUser?.id, abortActiveStream, stopSpeech]);

  // Clean up speech / stream on unmount
  useEffect(() => {
    return () => {
      abortActiveStream();
      stopSpeech();
    };
  }, [abortActiveStream, stopSpeech]);

  // Load conversation list and focus textarea when panel opens
  useEffect(() => {
    if (!open) {
      setHistoryOpen(false);
      stopSpeech();
      return;
    }
    refreshConversations();
    const timer = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open, refreshConversations, stopSpeech]);

  // Close history dropdown on outside click
  useEffect(() => {
    if (!historyOpen) return undefined;
    function onDocPointerDown(event) {
      if (historyWrapRef.current && !historyWrapRef.current.contains(event.target)) {
        setHistoryOpen(false);
      }
    }
    document.addEventListener("mousedown", onDocPointerDown);
    return () => document.removeEventListener("mousedown", onDocPointerDown);
  }, [historyOpen]);

  // Escape closes dropdown first, then closes panel when focus is inside (if no modal overlay is open)
  useEffect(() => {
    if (!open) return undefined;
    function onKeyDown(event) {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      if (hasOpenOverlay()) return;
      if (historyOpen) {
        event.preventDefault();
        setHistoryOpen(false);
        return;
      }
      if (panelRef.current?.contains(document.activeElement)) {
        event.preventDefault();
        onClose?.();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, historyOpen, onClose]);

  // Auto-resize composer textarea without showing a scrollbar on short inputs
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, 124);
    el.style.height = `${Math.max(30, nextHeight)}px`;
    el.style.overflowY = el.scrollHeight > 124 ? "auto" : "hidden";
  }, [inputText, open]);

  const scrollToBottom = useCallback((behavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    try {
      el.scrollTo({ top: el.scrollHeight, behavior });
    } catch {
      el.scrollTop = el.scrollHeight;
    }
    isNearBottomRef.current = true;
    setShowScrollDown(false);
  }, []);

  // Auto-follow bottom while streaming or receiving new messages
  useEffect(() => {
    if (open && isNearBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [messages, open, scrollToBottom]);

  function handleMessagesScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 72;
    isNearBottomRef.current = near;
    setShowScrollDown(!near && el.scrollHeight > el.clientHeight + 120);
  }

  const handleNewConversation = useCallback(() => {
    abortActiveStream();
    convSwitchSeqRef.current += 1;
    setLoadingConv(false);
    setConversationId("");
    setConversationTitle("新会话");
    setMessages([]);
    setPinnedKbDoc(null);
    setHistoryOpen(false);
    setShowScrollDown(false);
    isNearBottomRef.current = true;
    window.setTimeout(() => textareaRef.current?.focus(), 40);
  }, [abortActiveStream]);

  async function handleSelectConversation(conv) {
    if (!conv?.id) return;
    setHistoryOpen(false);
    if (conv.id === conversationId && messages.length > 0) return;
    abortActiveStream();
    const seq = ++convSwitchSeqRef.current;
    setLoadingConv(true);
    try {
      const detail = await getAgentConversation(conv.id);
      if (convSwitchSeqRef.current !== seq) return;
      if (!detail) {
        onToast?.("该会话已被删除", "warning");
        refreshConversations();
        return;
      }
      setConversationId(detail.id);
      setConversationTitle(detail.title || "新会话");
      setMessages(
        (detail.messages || []).map((m) => ({
          id: m.id,
          clientKey: `db_${m.id}`,
          role: m.role,
          content: m.content || "",
          toolSteps: Array.isArray(m.toolSteps) ? m.toolSteps : [],
          proposals: Array.isArray(m.proposals) ? m.proposals : [],
          activeTool: null,
          streaming: false,
          errorText: ""
        }))
      );
      isNearBottomRef.current = true;
    } catch (err) {
      if (convSwitchSeqRef.current !== seq) return;
      onToast?.(err?.message || "加载会话失败", "error");
    } finally {
      if (convSwitchSeqRef.current === seq) {
        setLoadingConv(false);
      }
    }
  }

  async function handleDeleteConversation(event, convId) {
    event.stopPropagation();
    try {
      await deleteAgentConversation(convId);
      setConversations((prev) => prev.filter((c) => c.id !== convId));
      if (convId === conversationId) {
        handleNewConversation();
      }
    } catch (err) {
      onToast?.(err?.message || "删除会话失败", "error");
    }
  }

  const sendMessage = useCallback(async (overrideText = null, { forceNewChat = false, pinnedDocOverride = undefined } = {}) => {
    const text = String(overrideText !== null ? overrideText : inputText).trim();
    if (!text || sendingRef.current || loadingConv) return;
    const effectivePinnedDoc = pinnedDocOverride !== undefined ? pinnedDocOverride : pinnedKbDoc;

    stopSpeech();
    sendingRef.current = true;
    setStreaming(true);
    setHistoryOpen(false);
    if (overrideText === null) setInputText("");

    const activeConvId = forceNewChat ? "" : conversationId;
    if (forceNewChat) {
      setConversationId("");
      setConversationTitle(text.replace(/\s+/g, " ").slice(0, 34) || "新会话");
    }

    const userClientKey = `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const assistantClientKey = `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const baseMessages = forceNewChat ? [] : messages;
    setMessages([
      ...baseMessages,
      {
        id: 0,
        clientKey: userClientKey,
        role: "user",
        content: text,
        toolSteps: [],
        proposals: [],
        activeTool: null,
        streaming: false,
        errorText: ""
      },
      {
        id: 0,
        clientKey: assistantClientKey,
        role: "assistant",
        content: "",
        toolSteps: [],
        proposals: [],
        activeTool: null,
        streaming: true,
        errorText: "",
        retryPrompt: text
      }
    ]);
    isNearBottomRef.current = true;

    const controller = new AbortController();
    streamAbortRef.current = controller;

    const updateAssistant = (updater) => {
      setMessages((prev) =>
        prev.map((m) => (m.clientKey === assistantClientKey ? updater(m) : m))
      );
    };

    try {
      // Flush pending debounced workspace changes so backend tools read fresh DB state
      try {
        await onBeforeSend?.();
      } catch {
        // Proceed even if flush reports an error; sync layer notifies user separately
      }
      if (streamAbortRef.current !== controller) return;

      let receivedDone = false;
      await streamAgentChat(
        {
          conversationId: activeConvId,
          message: text,
          context: {
            todayKey,
            currentView,
            selectedProjectId,
            selectedProjectName,
            activeTaskId,
            activeTaskName,
            ...(effectivePinnedDoc?.id ? { pinnedKbDoc: effectivePinnedDoc } : {}),
            isImpersonating,
            workspaceUserName: workspaceUser?.displayName || workspaceUser?.username || ""
          }
        },
        {
          signal: controller.signal,
          onEvent: (eventName, payload) => {
            if (streamAbortRef.current !== controller) return;
            if (eventName === "session") {
              if (payload?.conversationId) setConversationId(payload.conversationId);
              if (payload?.title) setConversationTitle(payload.title);
            } else if (eventName === "tool_start") {
              updateAssistant((m) => ({
                ...m,
                activeTool: {
                  id: payload?.id || "",
                  tool: payload?.tool || "",
                  label: payload?.label || payload?.tool || "查询数据"
                }
              }));
            } else if (eventName === "tool_end") {
              updateAssistant((m) => ({
                ...m,
                activeTool: null,
                toolSteps: [...(m.toolSteps || []), payload]
              }));
            } else if (eventName === "proposal" && payload?.proposal) {
              updateAssistant((m) => ({
                ...m,
                proposals: [...(m.proposals || []), payload.proposal]
              }));
            } else if (eventName === "delta" && payload?.text) {
              updateAssistant((m) => ({
                ...m,
                content: (m.content || "") + payload.text
              }));
            } else if (eventName === "done") {
              receivedDone = true;
              if (payload?.conversationId) setConversationId(payload.conversationId);
              if (payload?.title) setConversationTitle(payload.title);
              updateAssistant((m) => ({
                ...m,
                id: Number(payload?.messageId || m.id || 0),
                content: typeof payload?.content === "string" ? payload.content : m.content,
                toolSteps: Array.isArray(payload?.toolSteps) ? payload.toolSteps : m.toolSteps,
                proposals: Array.isArray(payload?.proposals) ? payload.proposals : m.proposals,
                activeTool: null,
                streaming: false
              }));
            } else if (eventName === "error") {
              updateAssistant((m) => ({
                ...m,
                activeTool: null,
                streaming: false,
                errorText: payload?.message || "智能体处理失败，请重试"
              }));
            }
          }
        }
      );

      if (streamAbortRef.current === controller) {
        if (!receivedDone) {
          updateAssistant((m) => ({
            ...m,
            activeTool: null,
            streaming: false,
            errorText: m.errorText || (!m.content && !m.proposals?.length ? "连接提前结束，请重试" : "")
          }));
        }
        refreshConversations();
        onRefreshAiStatus?.();
      }
    } catch (err) {
      if (streamAbortRef.current !== controller) return;
      if (err?.code === "ABORTED" || err?.name === "AbortError") {
        updateAssistant((m) => ({
          ...m,
          activeTool: null,
          streaming: false,
          content: m.content ? `${m.content}\n\n（已停止生成）` : "（已停止生成）"
        }));
      } else {
        updateAssistant((m) => ({
          ...m,
          activeTool: null,
          streaming: false,
          errorText: err?.message || "请求失败，请稍后重试"
        }));
      }
    } finally {
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
        sendingRef.current = false;
        setStreaming(false);
      }
    }
  }, [
    inputText,
    loadingConv,
    stopSpeech,
    conversationId,
    messages,
    onBeforeSend,
    todayKey,
    currentView,
    selectedProjectId,
    selectedProjectName,
    activeTaskId,
    activeTaskName,
    pinnedKbDoc,
    isImpersonating,
    workspaceUser,
    refreshConversations,
    onRefreshAiStatus
  ]);

  // Handle external command palette & KB "问AI" launches
  useEffect(() => {
    if (!open || !launchRequest?.id || launchRequest.id === lastLaunchIdRef.current) return;
    lastLaunchIdRef.current = launchRequest.id;
    const nextKbDoc = launchRequest.kbDoc || null;
    if (launchRequest.prompt) {
      if (launchRequest.autoSend) {
        if (nextKbDoc) setPinnedKbDoc(nextKbDoc);
        sendMessage(launchRequest.prompt, {
          forceNewChat: Boolean(launchRequest.newChat),
          pinnedDocOverride: nextKbDoc
        });
      } else {
        if (launchRequest.newChat) handleNewConversation();
        setPinnedKbDoc(nextKbDoc);
        setInputText(launchRequest.prompt);
        window.setTimeout(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(el.value.length, el.value.length);
          }
        }, 60);
      }
    } else if (nextKbDoc) {
      if (launchRequest.newChat) handleNewConversation();
      setPinnedKbDoc(nextKbDoc);
      setInputText("");
      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 60);
    }
  }, [open, launchRequest, sendMessage, handleNewConversation]);

  function handleStarterClick(item) {
    if (streaming) return;
    if (item.autoSend) {
      sendMessage(item.prompt);
    } else {
      setInputText(item.prompt);
      window.setTimeout(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      }, 30);
    }
  }

  function toggleVoice() {
    if (!supportsSpeech) {
      onToast?.("当前浏览器不支持原生语音识别（推荐使用 Chrome / Edge）", "warning");
      return;
    }
    if (listening) {
      stopSpeech();
      return;
    }
    try {
      const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
      const rec = new SpeechRec();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = false;
      intentionalStopRef.current = false;
      rec.onresult = (event) => {
        const pieces = [];
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const transcript = event.results[i]?.[0]?.transcript;
          if (event.results[i]?.isFinal && transcript) pieces.push(transcript);
        }
        if (pieces.length) {
          const joined = pieces.join(" ");
          setInputText((prev) => (prev ? `${prev} ${joined}` : joined));
        }
      };
      rec.onerror = (event) => {
        setListening(false);
        recognitionRef.current = null;
        if (intentionalStopRef.current || event?.error === "aborted") return;
        onToast?.("语音识别中断，请检查麦克风权限", "warning");
      };
      rec.onend = () => {
        setListening(false);
        recognitionRef.current = null;
      };
      recognitionRef.current = rec;
      rec.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      setListening(false);
      onToast?.("无法启动语音识别，请检查麦克风权限", "warning");
    }
  }

  function patchProposalInState(messageId, proposalId, updater) {
    setMessages((prev) =>
      prev.map((m) => {
        if (Number(m.id) !== Number(messageId)) return m;
        return {
          ...m,
          proposals: (m.proposals || []).map((p) => (p.id === proposalId ? updater(p) : p))
        };
      })
    );
  }

  async function handleExecuteProposal(messageId, proposal, selectedIndices) {
    const key = `${messageId}:${proposal.id}`;
    if (busyProposalKey) return;
    setBusyProposalKey(key);
    try {
      try {
        await onBeforeSend?.();
      } catch {
        // ignore flush error here; server uses latest persisted revision
      }
      const res = await executeAgentProposal(messageId, proposal.id, {
        selectedIndices,
        todayKey
      });
      if (res?.proposal) {
        patchProposalInState(messageId, proposal.id, () => res.proposal);
      }
      if (res?.notificationsMutated) {
        onNotificationsMutated?.();
      }
      if (res?.workspaceMutated && res?.snapshot?.state) {
        onWorkspaceSnapshot?.(
          res.snapshot,
          res.previousRevision,
          res.proposal?.resultMessage || "已执行操作",
          res.targetWorkspaceId
        );
      } else {
        onToast?.(res?.proposal?.resultMessage || "已执行操作", "success");
      }
    } catch (err) {
      onToast?.(err?.message || "执行操作失败", "error");
    } finally {
      setBusyProposalKey(null);
    }
  }

  async function handleRejectProposal(messageId, proposal) {
    const key = `${messageId}:${proposal.id}`;
    if (busyProposalKey) return;
    setBusyProposalKey(key);
    try {
      const res = await rejectAgentProposal(messageId, proposal.id);
      if (res?.proposal) {
        patchProposalInState(messageId, proposal.id, () => res.proposal);
      }
    } catch (err) {
      onToast?.(err?.message || "取消操作失败", "error");
    } finally {
      setBusyProposalKey(null);
    }
  }

  async function handleUndoProposal(messageId, proposal) {
    const key = `${messageId}:${proposal.id}`;
    if (busyProposalKey || typeof proposal.previousRevision !== "number") return;
    setBusyProposalKey(key);
    try {
      const ok = await onUndoProposal?.(proposal.previousRevision, proposal.targetWorkspaceId);
      if (ok) {
        patchProposalInState(messageId, proposal.id, (p) => ({ ...p, undone: true }));
      }
    } finally {
      setBusyProposalKey(null);
    }
  }

  async function handleCopyText(msgKey, text) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgKey(msgKey);
      window.setTimeout(() => {
        setCopiedMsgKey((cur) => (cur === msgKey ? null : cur));
      }, 1800);
    } catch {
      onToast?.("复制失败，请手动选中复制", "warning");
    }
  }

  function handleComposerKeyDown(event) {
    if (event.key === "Enter" && !event.shiftKey) {
      if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!streaming && inputText.trim()) {
        sendMessage();
      }
    }
  }

  if (!open) return null;

  return (
    <aside
      ref={panelRef}
      className="ai-agent-panel"
      role="complementary"
      aria-label="工作台智能体"
    >
      {/* Header */}
      <div className="agent-header">
        <div className="agent-history-wrap" ref={historyWrapRef}>
          <button
            type="button"
            className="agent-title-btn"
            onClick={() => {
              setHistoryOpen((prev) => !prev);
              if (!historyOpen) refreshConversations();
            }}
            aria-expanded={historyOpen}
            data-tooltip="切换历史会话"
          >
            <span className="agent-title-text">{conversationTitle || "新会话"}</span>
            <Icon.ChevronDown size={14} className={`agent-title-chevron ${historyOpen ? "open" : ""}`} />
          </button>

          {historyOpen ? (
            <div className="agent-history-menu" role="menu">
              <div className="agent-history-head">
                <span>历史会话</span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={handleNewConversation}>
                  <Icon.Plus size={12} /> 新会话
                </button>
              </div>
              {loadingList && conversations.length === 0 ? (
                <div className="agent-history-empty">加载中…</div>
              ) : conversations.length === 0 ? (
                <div className="agent-history-empty">暂无历史会话</div>
              ) : (
                <div className="agent-history-list">
                  {conversations.map((conv) => (
                    <div
                      key={conv.id}
                      role="menuitem"
                      tabIndex={0}
                      className={`agent-history-item ${conv.id === conversationId ? "active" : ""}`}
                      onClick={() => handleSelectConversation(conv)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleSelectConversation(conv);
                        }
                      }}
                    >
                      <div className="agent-history-item-main">
                        <span className="agent-history-item-title">{conv.title || "新会话"}</span>
                        <span className="agent-history-item-time">{formatConvTime(conv.updatedAt)}</span>
                      </div>
                      <button
                        type="button"
                        className="agent-history-del"
                        data-tooltip="删除此会话"
                        aria-label="删除此会话"
                        onClick={(e) => handleDeleteConversation(e, conv.id)}
                      >
                        <Icon.Trash size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>

        <div className="agent-header-actions">
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            data-tooltip="开启新会话"
            aria-label="开启新会话"
            disabled={!conversationId && messages.length === 0 && !streaming}
            onClick={handleNewConversation}
          >
            <Icon.Plus size={16} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            data-tooltip="收起智能体 (Esc)"
            aria-label="收起智能体"
            onClick={onClose}
          >
            <Icon.Minus size={16} />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="agent-body" ref={scrollRef} onScroll={handleMessagesScroll}>
        {loadingConv ? (
          <div className="agent-loading-state">正在加载历史会话…</div>
        ) : messages.length === 0 ? (
          <div className="agent-welcome">
            <div className="agent-spark-mark" aria-hidden="true">
              <svg width="36" height="36" viewBox="0 0 36 36" fill="none">
                <defs>
                  <linearGradient id="agentSparkGrad" x1="4" y1="4" x2="32" y2="32" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="#60A5FA" />
                    <stop offset="100%" stopColor="#2563EB" />
                  </linearGradient>
                </defs>
                <path
                  d="M16.5 4.5C17.2 11.4 20.6 14.8 27.5 15.5C20.6 16.2 17.2 19.6 16.5 26.5C15.8 19.6 12.4 16.2 5.5 15.5C12.4 14.8 15.8 11.4 16.5 4.5Z"
                  fill="url(#agentSparkGrad)"
                />
                <path
                  d="M27.5 5C27.8 7.5 29 8.7 31.5 9C29 9.3 27.8 10.5 27.5 13C27.2 10.5 26 9.3 23.5 9C26 8.7 27.2 7.5 27.5 5Z"
                  fill="#3B82F6"
                />
              </svg>
            </div>
            <h3 className="agent-greeting">{getTimeGreeting()}，{displayName}</h3>
            <div className="agent-subline">
              {aiStatus?.configured ? "工作台智能体" : "直接对接你的任务、排期与汇报数据"}
            </div>

            {isImpersonating ? (
              <div className="agent-notice-chip">
                当前正在预览他人工作台，智能体的查询和写入仍对应你本人的工作台。
              </div>
            ) : null}

            {aiUnavailable ? (
              <div className="agent-unconfigured-box">
                <div>尚未配置大模型 API Key，配置后即可启用智能体对话与自动工具调用。</div>
                {isSuperAdmin && onOpenAiSettings ? (
                  <button type="button" className="btn btn-primary btn-xs" onClick={onOpenAiSettings}>
                    <Icon.Settings size={13} /> 前往配置 AI 模型
                  </button>
                ) : (
                  <span className="agent-unconfigured-hint">请联系超级管理员在设置中心完成配置</span>
                )}
              </div>
            ) : null}

            <div className="agent-starters">
              {starterPrompts.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="agent-starter-row"
                  disabled={aiUnavailable}
                  onClick={() => handleStarterClick(item)}
                >
                  <span className="agent-starter-icon">{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="agent-messages">
            {messages.map((msg) => {
              if (msg.role === "user") {
                return (
                  <div key={msg.clientKey} className="agent-msg-row user">
                    <div className="agent-user-bubble">{msg.content}</div>
                  </div>
                );
              }
              const showCopy = !msg.streaming && msg.content && msg.content.length >= 24 && !msg.errorText;
              const msgKbSources = collectKbSourcesFromSteps(msg.toolSteps);
              return (
                <div key={msg.clientKey} className="agent-msg-row assistant">
                  <ToolTraceBlock toolSteps={msg.toolSteps} activeTool={msg.activeTool} />

                  {msg.content ? (
                    <RichAgentText
                      text={msg.content}
                      taskLookup={taskLookup}
                      onOpenTask={onOpenTask}
                      kbSources={msgKbSources}
                      onOpenKbDoc={onOpenKbDoc}
                    />
                  ) : msg.streaming && !msg.activeTool && !(msg.proposals?.length) ? (
                    <div className="agent-thinking-line">
                      <span className="agent-pulse-dot" />
                      <span>正在思考…</span>
                    </div>
                  ) : null}

                  {!msg.streaming && msgKbSources.length > 0 ? (
                    <div className="agent-kb-sources">
                      <span className="agent-kb-sources-label">
                        <Icon.BookOpen size={11} /> 参考来源
                      </span>
                      <div className="agent-kb-sources-list">
                        {msgKbSources.map((src) => (
                          <span key={src.documentId} className="agent-kb-source-chip">
                            <button
                              type="button"
                              className="agent-kb-source-open"
                              data-tooltip={src.canPreview ? `在线预览：${src.title}` : `下载原件：${src.title}`}
                              onClick={() => {
                                if (src.canPreview && onOpenKbDoc) {
                                  onOpenKbDoc(src);
                                } else {
                                  const a = document.createElement("a");
                                  a.href = getKbDocumentUrl(src.documentId, "download");
                                  if (src.fileName) a.download = src.fileName;
                                  a.click();
                                }
                              }}
                            >
                              <Icon.FileText size={11} />
                              <span>《{src.title}》</span>
                            </button>
                            <a
                              className="agent-kb-source-dl"
                              href={getKbDocumentUrl(src.documentId, "download")}
                              download={src.fileName || undefined}
                              data-tooltip={`下载原件 (${src.fileName || src.title})`}
                              aria-label={`下载 ${src.title}`}
                            >
                              <Icon.Download size={11} />
                            </a>
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {msg.errorText ? (
                    <div className="agent-error-box" role="alert">
                      <Icon.Alert size={14} />
                      <span className="agent-error-text">{msg.errorText}</span>
                      {msg.retryPrompt && !streaming ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs agent-retry-btn"
                          onClick={() => sendMessage(msg.retryPrompt)}
                        >
                          <Icon.Refresh size={12} /> 重试
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {(msg.proposals || []).map((proposal) => {
                    const propKey = `${msg.id}:${proposal.id}`;
                    return (
                      <ProposalCard
                        key={proposal.id}
                        messageId={msg.id}
                        proposal={proposal}
                        busy={busyProposalKey === propKey}
                        readyToAct={!msg.streaming && Number(msg.id) > 0}
                        onExecute={handleExecuteProposal}
                        onReject={handleRejectProposal}
                        onUndo={handleUndoProposal}
                      />
                    );
                  })}

                  {showCopy ? (
                    <div className="agent-msg-actions">
                      <button
                        type="button"
                        className="agent-copy-btn"
                        onClick={() => handleCopyText(msg.clientKey, msg.content)}
                      >
                        {copiedMsgKey === msg.clientKey ? (
                          <><Icon.Check size={12} /> 已复制</>
                        ) : (
                          <><Icon.Copy size={12} /> 复制内容</>
                        )}
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {showScrollDown ? (
        <button
          type="button"
          className="agent-scroll-down"
          data-tooltip="回到底部"
          aria-label="回到底部"
          onClick={() => scrollToBottom("smooth")}
        >
          <Icon.ArrowDown size={15} />
        </button>
      ) : null}

      {/* Composer */}
      <div className="agent-composer-wrap">
        {pinnedKbDoc ? (
          <div className="agent-pinned-kb">
            <div className="agent-pinned-kb-row">
              <span className="agent-pinned-kb-pill" data-tooltip={`已精准锁定文档：${pinnedKbDoc.title}`}>
                <Icon.BookOpen size={12} />
                <span className="agent-pinned-kb-name">锁定文档：《{pinnedKbDoc.title}》</span>
              </span>
              <button
                type="button"
                className="agent-pinned-kb-clear"
                data-tooltip="取消锁定文档（恢复全库检索）"
                aria-label="取消锁定文档"
                onClick={() => setPinnedKbDoc(null)}
              >
                <Icon.X size={12} />
              </button>
            </div>
            {!streaming && !inputText.trim() ? (
              <div className="agent-pinned-quick-row">
                {[
                  "总结这篇文档的核心要点",
                  "提炼里面的关键条款、标准或数字",
                  "这份文档主要适用哪些场景和注意事项？"
                ].map((q) => (
                  <button
                    key={q}
                    type="button"
                    className="agent-pinned-quick-chip"
                    disabled={aiUnavailable}
                    onClick={() => sendMessage(q)}
                  >
                    {q}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className={`agent-composer-pill ${streaming ? "busy" : ""}`}>
          <textarea
            ref={textareaRef}
            className="agent-composer-input"
            rows={1}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={handleComposerKeyDown}
            disabled={aiUnavailable}
            placeholder={
              aiUnavailable
                ? "请先在设置中心配置大模型…"
                : pinnedKbDoc
                  ? `针对《${pinnedKbDoc.title}》提问…`
                  : "问任务、改排期、写日报，或粘贴会议纪要…"
            }
          />
          <div className="agent-composer-actions">
            {supportsSpeech ? (
              <button
                type="button"
                className={`agent-icon-btn ${listening ? "mic-recording" : ""}`}
                data-tooltip={listening ? "停止语音输入" : "语音输入"}
                aria-label={listening ? "停止语音输入" : "语音输入"}
                disabled={aiUnavailable || streaming}
                onClick={toggleVoice}
              >
                <Icon.Mic size={15} />
              </button>
            ) : null}
            {streaming ? (
              <button
                type="button"
                className="agent-send-btn stop"
                data-tooltip="停止生成"
                aria-label="停止生成"
                onClick={abortActiveStream}
              >
                <Icon.Square size={12} />
              </button>
            ) : (
              <button
                type="button"
                className="agent-send-btn"
                data-tooltip="发送 (Enter)"
                aria-label="发送"
                disabled={aiUnavailable || loadingConv || !inputText.trim()}
                onClick={() => sendMessage()}
              >
                <Icon.ArrowUp size={16} />
              </button>
            )}
          </div>
        </div>
        <div className="agent-footnote">内容由 AI 生成，写操作均需你确认后执行</div>
      </div>
    </aside>
  );
}
