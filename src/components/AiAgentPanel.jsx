import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatRecurrenceLabel } from "../data.js";
import {
  deleteAgentConversation,
  executeAgentProposal,
  getAgentConversation,
  getKbDocumentUrl,
  listAgentConversations,
  parseAgentAttachment,
  rejectAgentProposal,
  renameAgentConversation,
  streamAgentChat
} from "../sync.js";
import { Checkbox, CustomDatePicker, CustomSelect } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { PriorityBadge, hasOpenOverlay } from "./UI.jsx";

const WIDE_MODE_STORAGE_KEY = "wm_ai_panel_wide_v1";
const MAX_TEMP_ATTACHMENTS = 3;
const MAX_TEMP_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const ACCEPTED_ATTACHMENT_EXTS = ".docx,.xlsx,.pptx,.csv,.txt,.md,.markdown,.json,.log";

const OP_TYPE_META = {
  add_daily_plan: { label: "排入计划", tone: "accent" },
  reschedule_plan: { label: "顺延改期", tone: "warning" },
  cancel_plan: { label: "取消排期", tone: "warning" },
  toggle_plan_done: { label: "完成状态", tone: "success" },
  update_task: { label: "更新任务", tone: "accent" },
  update_checklist: { label: "子清单", tone: "accent" },
  add_link: { label: "参考链接", tone: "accent" },
  archive_task: { label: "完结归档", tone: "muted" },
  toggle_inbox_done: { label: "今日小事", tone: "success" },
  add_comment: { label: "发表评论", tone: "accent" },
  complete_notification: { label: "处理提醒", tone: "success" }
};

function stripAttachmentPrefix(text) {
  return String(text || "").replace(/^【临时附件：[^】\n]+】\n?/, "");
}

function buildFollowupSuggestions(msg, { canAccessTeam = false, pinnedKbDoc = null } = {}) {
  if (!msg || msg.streaming || msg.errorText) return [];
  const proposals = Array.isArray(msg.proposals) ? msg.proposals : [];
  if (proposals.some((p) => p?.status === "pending")) return [];

  const tools = new Set((msg.toolSteps || []).map((s) => s?.tool).filter(Boolean));
  if (tools.has("search_knowledge_base")) {
    return pinnedKbDoc
      ? ["提炼成 3~5 条核心执行要点", "列出里面的关键条款与注意事项", "把需要落实的事项拆解成任务并排期"]
      : ["把检索结论整理成简短要点", "列出对应的操作流程与注意事项", "把需要跟进的事项建成任务"];
  }
  if (tools.has("draft_work_report")) {
    return ["精简压缩成钉钉群快报风格", "突出核心交付成果与风险卡点", "生成推送到钉钉群的确认卡片"];
  }
  if (tools.has("query_analytics")) {
    return ["对比各部门/项目的逾期与阻塞风险", "梳理下周最需要重点盯防的里程碑", "整理成一份管理层复盘简报"];
  }
  if (tools.has("query_org_and_projects")) {
    return canAccessTeam
      ? ["筛出当前逾期或阻塞的高风险项", "对比一下团队下周的排期负荷", "把以上进展整理成部门简报"]
      : ["筛出当前需要我优先推进的任务", "帮我把相关任务排进本周日程"];
  }
  if (tools.has("get_my_notifications")) {
    return ["帮我逐条起草回复并标记已处理", "把涉及的协作事项排入今日计划"];
  }
  if (tools.has("query_workspace") || tools.has("get_task_detail")) {
    return ["帮我规划今天的优先执行顺序", "把未完成顺延项改期到今天或明天", "汇总今天进展起草一份日报"];
  }
  if (msg.content && msg.content.length >= 40) {
    return ["提炼成 3~5 条核心结论", "拆解成可执行任务并排期", "整理成适合发群同步的简短版本"];
  }
  return [];
}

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

function ToolTraceBlock({ toolSteps = [], activeTools = [] }) {
  const [expanded, setExpanded] = useState(false);
  const count = toolSteps.length;
  const runningList = Array.isArray(activeTools) ? activeTools : [];
  if (!count && !runningList.length) return null;

  return (
    <div className="agent-tools-box">
      {runningList.length > 0 ? (
        <div className="agent-tool-live">
          <span className="agent-pulse-dot" />
          <span>
            {runningList.length > 1
              ? `正在并行：${runningList.map((t) => t.label).join("、")}…`
              : `正在${runningList[0].label}…`}
          </span>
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
  const [editingIdx, setEditingIdx] = useState(null);
  const [editingDingTalk, setEditingDingTalk] = useState(false);
  const [itemOverrides, setItemOverrides] = useState({});
  const [opOverrides, setOpOverrides] = useState({});
  const [dingTalkDraft, setDingTalkDraft] = useState(null);

  useEffect(() => {
    setSelectedSet(new Set(Array.from({ length: listLength }, (_, i) => i)));
    setEditingIdx(null);
    setEditingDingTalk(false);
    setItemOverrides({});
    setOpOverrides({});
    setDingTalkDraft(null);
  }, [proposal.id, listLength]);

  const isPending = proposal.status === "pending";
  const isApplied = proposal.status === "applied";
  const isRejected = proposal.status === "rejected";
  const selectable = isPending && (proposal.type === "create_items" || proposal.type === "update_workspace");
  const canInlineEdit = isPending && readyToAct && !busy;
  const selectedCount = selectedSet.size;

  function toggleIdx(idx) {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  function updateItemOverride(idx, patch) {
    setItemOverrides((prev) => ({
      ...prev,
      [idx]: { ...(prev[idx] || {}), ...patch }
    }));
  }

  function updateOpOverride(idx, patch) {
    setOpOverrides((prev) => ({
      ...prev,
      [idx]: { ...(prev[idx] || {}), ...patch }
    }));
  }

  function buildOverridesPayload() {
    if (proposal.type === "push_dingtalk" && dingTalkDraft) {
      const origTitle = proposal.payload?.title || "";
      const origText = proposal.payload?.text || "";
      if (dingTalkDraft.title !== origTitle || dingTalkDraft.text !== origText) {
        return { title: dingTalkDraft.title, text: dingTalkDraft.text };
      }
      return null;
    }
    if (proposal.type === "create_items" && Object.keys(itemOverrides).length > 0) {
      return { items: itemOverrides };
    }
    if (proposal.type === "update_workspace" && Object.keys(opOverrides).length > 0) {
      return { operations: opOverrides };
    }
    return null;
  }

  const headerIcon =
    proposal.type === "push_dingtalk"
      ? <Icon.Send size={14} />
      : proposal.type === "create_items" && proposal.payload?.mode === "inbox"
        ? <Icon.Inbox size={14} />
        : proposal.type === "create_items"
          ? <Icon.Plus size={14} />
          : <Icon.CheckSquare size={14} />;

  const effectiveDingTalkTitle = dingTalkDraft ? dingTalkDraft.title : (proposal.payload?.title || "工作汇报");
  const effectiveDingTalkText = dingTalkDraft ? dingTalkDraft.text : (proposal.payload?.text || "");
  const dingTalkModified = Boolean(
    dingTalkDraft && (dingTalkDraft.title !== (proposal.payload?.title || "工作汇报") || dingTalkDraft.text !== (proposal.payload?.text || ""))
  );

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
          {(proposal.payload?.items || []).map((rawItem, idx) => {
            const ov = itemOverrides[idx] || null;
            const item = ov ? { ...rawItem, ...ov } : rawItem;
            const checked = selectedSet.has(idx);
            const isInbox = proposal.payload?.mode === "inbox";
            const isRowEditing = canInlineEdit && editingIdx === idx;
            return (
              <div
                key={idx}
                className={`agent-proposal-row ${selectable ? "selectable" : ""} ${selectable && !checked ? "unchecked" : ""}`}
                onClick={selectable && !isRowEditing ? () => toggleIdx(idx) : undefined}
              >
                {selectable ? (
                  <Checkbox
                    checked={checked}
                    onChange={() => toggleIdx(idx)}
                    ariaLabel={`选择 ${item.name}`}
                  />
                ) : null}
                <div className="agent-proposal-row-body">
                  {isRowEditing ? (
                    <div className="agent-prop-editor" onClick={(e) => e.stopPropagation()}>
                      <input
                        className="agent-prop-input"
                        value={item.name || ""}
                        maxLength={isInbox ? 200 : 100}
                        placeholder={isInbox ? "输入待办内容" : "输入任务名称"}
                        onChange={(e) => updateItemOverride(idx, { name: e.target.value })}
                      />
                      <div className="agent-prop-editor-row">
                        {isInbox ? (
                          <CustomDatePicker
                            variant="sm"
                            value={item.day || ""}
                            onChange={(val) => updateItemOverride(idx, { day: val })}
                            placeholder="选择日期"
                            ariaLabel="选择待办日期"
                          />
                        ) : (
                          <>
                            <CustomSelect
                              variant="sm"
                              value={item.priority || "中"}
                              onChange={(val) => updateItemOverride(idx, { priority: val })}
                              options={[
                                { value: "高", label: "高优先级" },
                                { value: "中", label: "中优先级" },
                                { value: "低", label: "低优先级" }
                              ]}
                              ariaLabel="选择优先级"
                            />
                            <CustomDatePicker
                              variant="sm"
                              clearable
                              value={item.deadlineDate || ""}
                              onChange={(val) => updateItemOverride(idx, { deadlineDate: val })}
                              placeholder="截止日期"
                              ariaLabel="选择截止日期"
                            />
                          </>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => setEditingIdx(null)}
                        >
                          完成
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="agent-proposal-row-main">
                        <span className="agent-proposal-row-name">{item.name}</span>
                        {!isInbox && item.priority ? <PriorityBadge priority={item.priority} /> : null}
                        {ov ? <span className="agent-prop-edited-tag">已微调</span> : null}
                        {canInlineEdit ? (
                          <button
                            type="button"
                            className="agent-prop-edit-btn"
                            data-tooltip="微调名称、优先级或日期"
                            aria-label="微调该项"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingIdx(idx);
                            }}
                          >
                            <Icon.Edit size={12} />
                          </button>
                        ) : null}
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
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {proposal.type === "update_workspace" ? (
        <div className="agent-proposal-items">
          {(proposal.payload?.operations || []).map((rawOp, idx) => {
            const ov = opOverrides[idx] || null;
            const op = ov ? { ...rawOp, ...ov } : rawOp;
            const checked = selectedSet.has(idx);
            const meta = OP_TYPE_META[op.op] || { label: "更新", tone: "accent" };
            const isEditableOp = op.op === "add_daily_plan" || op.op === "add_comment" || op.op === "reschedule_plan" || op.op === "add_link";
            const isRowEditing = canInlineEdit && isEditableOp && editingIdx === idx;
            const displayLabel = ov
              ? (op.op === "add_daily_plan"
                  ? `${op.day ? `${op.day} ` : ""}${op.title || op.taskName || ""}${op.content ? `：${op.content}` : ""}`
                  : op.op === "add_comment"
                    ? `${op.taskName ? `「${op.taskName}」` : ""}${op.content || ""}`
                    : op.op === "reschedule_plan"
                      ? `${op.taskName || op.label || ""} → ${op.toDay || ""}`
                      : op.op === "add_link"
                        ? `挂载链接至「${op.taskName || ""}」：${op.linkTitle || op.linkUrl || ""}`
                        : (op.label || op.taskName || op.title))
              : (op.label || op.taskName || op.title);
            return (
              <div
                key={idx}
                className={`agent-proposal-row ${selectable ? "selectable" : ""} ${selectable && !checked ? "unchecked" : ""}`}
                onClick={selectable && !isRowEditing ? () => toggleIdx(idx) : undefined}
              >
                {selectable ? (
                  <Checkbox
                    checked={checked}
                    onChange={() => toggleIdx(idx)}
                    ariaLabel={`选择 ${displayLabel || op.op}`}
                  />
                ) : null}
                <div className="agent-proposal-row-body">
                  {isRowEditing ? (
                    <div className="agent-prop-editor" onClick={(e) => e.stopPropagation()}>
                      {op.op === "add_daily_plan" ? (
                        <>
                          <input
                            className="agent-prop-input"
                            value={op.title || ""}
                            maxLength={100}
                            placeholder="排期事项标题"
                            onChange={(e) => updateOpOverride(idx, { title: e.target.value })}
                          />
                          <input
                            className="agent-prop-input"
                            value={op.content || ""}
                            maxLength={300}
                            placeholder="补充说明或交付物（可选）"
                            onChange={(e) => updateOpOverride(idx, { content: e.target.value })}
                          />
                          <div className="agent-prop-editor-row">
                            <CustomDatePicker
                              variant="sm"
                              value={op.day || ""}
                              onChange={(val) => updateOpOverride(idx, { day: val })}
                              placeholder="排期日期"
                              ariaLabel="选择排期日期"
                            />
                            <button type="button" className="btn btn-secondary btn-xs" onClick={() => setEditingIdx(null)}>
                              完成
                            </button>
                          </div>
                        </>
                      ) : op.op === "add_comment" ? (
                        <>
                          <textarea
                            className="agent-prop-textarea"
                            rows={3}
                            maxLength={1000}
                            value={op.content || ""}
                            placeholder="输入评论内容（支持 @姓名）"
                            onChange={(e) => updateOpOverride(idx, { content: e.target.value })}
                          />
                          <div className="agent-prop-editor-row">
                            <button type="button" className="btn btn-secondary btn-xs" onClick={() => setEditingIdx(null)}>
                              完成
                            </button>
                          </div>
                        </>
                      ) : op.op === "add_link" ? (
                        <>
                          <input
                            className="agent-prop-input"
                            value={op.linkTitle || ""}
                            maxLength={200}
                            placeholder="链接名称（如：原型文档）"
                            onChange={(e) => updateOpOverride(idx, { linkTitle: e.target.value })}
                          />
                          <input
                            className="agent-prop-input"
                            value={op.linkUrl || ""}
                            maxLength={1000}
                            placeholder="https://..."
                            onChange={(e) => updateOpOverride(idx, { linkUrl: e.target.value })}
                          />
                          <div className="agent-prop-editor-row">
                            <button type="button" className="btn btn-secondary btn-xs" onClick={() => setEditingIdx(null)}>
                              完成
                            </button>
                          </div>
                        </>
                      ) : (
                        <div className="agent-prop-editor-row">
                          <span style={{ fontSize: 12, color: "var(--ink-secondary)" }}>调整至：</span>
                          <CustomDatePicker
                            variant="sm"
                            value={op.toDay || ""}
                            onChange={(val) => updateOpOverride(idx, { toDay: val })}
                            placeholder="目标日期"
                            ariaLabel="选择目标日期"
                          />
                          <button type="button" className="btn btn-secondary btn-xs" onClick={() => setEditingIdx(null)}>
                            完成
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      <div className="agent-proposal-row-main">
                        <span className={`agent-op-tag tone-${meta.tone}`}>{meta.label}</span>
                        <span className="agent-proposal-row-name">{displayLabel}</span>
                        {ov ? <span className="agent-prop-edited-tag">已微调</span> : null}
                        {canInlineEdit && isEditableOp ? (
                          <button
                            type="button"
                            className="agent-prop-edit-btn"
                            data-tooltip="微调该项内容或日期"
                            aria-label="微调该项"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingIdx(idx);
                            }}
                          >
                            <Icon.Edit size={12} />
                          </button>
                        ) : null}
                      </div>
                      {op.reason ? <div className="agent-proposal-meta">理由：{op.reason}</div> : null}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {proposal.type === "push_dingtalk" ? (
        <div className="agent-dingtalk-preview">
          <div className="agent-dingtalk-head">
            <div className="agent-dingtalk-title">
              标题：{effectiveDingTalkTitle}
              {dingTalkModified ? <span className="agent-prop-edited-tag" style={{ marginLeft: 6 }}>已微调</span> : null}
            </div>
            {canInlineEdit ? (
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => {
                  if (!editingDingTalk && !dingTalkDraft) {
                    setDingTalkDraft({
                      title: proposal.payload?.title || "工作汇报",
                      text: proposal.payload?.text || ""
                    });
                  }
                  setEditingDingTalk((prev) => !prev);
                }}
              >
                <Icon.Edit size={11} /> {editingDingTalk ? "预览" : "编辑正文"}
              </button>
            ) : null}
          </div>
          {editingDingTalk && canInlineEdit ? (
            <div className="agent-prop-editor" style={{ marginTop: 6 }}>
              <input
                className="agent-prop-input"
                maxLength={80}
                value={effectiveDingTalkTitle}
                placeholder="推送标题"
                onChange={(e) => setDingTalkDraft((prev) => ({
                  title: e.target.value,
                  text: prev ? prev.text : (proposal.payload?.text || "")
                }))}
              />
              <textarea
                className="agent-prop-textarea"
                rows={6}
                maxLength={4000}
                value={effectiveDingTalkText}
                placeholder="输入推送到钉钉群的正文内容…"
                onChange={(e) => setDingTalkDraft((prev) => ({
                  title: prev ? prev.title : (proposal.payload?.title || "工作汇报"),
                  text: e.target.value
                }))}
              />
            </div>
          ) : (
            <pre className="agent-dingtalk-body">{effectiveDingTalkText}</pre>
          )}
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
                onClick={() => onExecute(
                  messageId,
                  proposal,
                  selectable ? [...selectedSet].sort((a, b) => a - b) : null,
                  buildOverridesPayload()
                )}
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
  const [historySearch, setHistorySearch] = useState("");
  const [renamingConvId, setRenamingConvId] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingConv, setLoadingConv] = useState(false);
  const [conversationId, setConversationId] = useState("");
  const [conversationTitle, setConversationTitle] = useState("新会话");
  const [messages, setMessages] = useState([]);
  const [inputText, setInputText] = useState("");
  const [pinnedKbDoc, setPinnedKbDoc] = useState(null);
  const [attachments, setAttachments] = useState([]);
  const [parsingCount, setParsingCount] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [wideMode, setWideMode] = useState(() => {
    try {
      return window.localStorage.getItem(WIDE_MODE_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [streaming, setStreaming] = useState(false);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [busyProposalKey, setBusyProposalKey] = useState(null);
  const [copiedMsgKey, setCopiedMsgKey] = useState(null);
  const [listening, setListening] = useState(false);

  const panelRef = useRef(null);
  const scrollRef = useRef(null);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const historyWrapRef = useRef(null);
  const streamAbortRef = useRef(null);
  const isNearBottomRef = useRef(true);
  const convSwitchSeqRef = useRef(0);
  const lastLaunchIdRef = useRef(0);
  const sendingRef = useRef(false);
  const recognitionRef = useRef(null);
  const intentionalStopRef = useRef(false);
  const dragDepthRef = useRef(0);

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
    setAttachments([]);
    setParsingCount(0);
    setDragOver(false);
    setHistoryOpen(false);
    setHistorySearch("");
    setRenamingConvId(null);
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

  const toggleWideMode = useCallback(() => {
    setWideMode((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(WIDE_MODE_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  }, []);

  const filteredConversations = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter((c) => String(c.title || "新会话").toLowerCase().includes(q));
  }, [conversations, historySearch]);

  const handleNewConversation = useCallback(() => {
    abortActiveStream();
    convSwitchSeqRef.current += 1;
    setLoadingConv(false);
    setConversationId("");
    setConversationTitle("新会话");
    setMessages([]);
    setPinnedKbDoc(null);
    setAttachments([]);
    setHistoryOpen(false);
    setHistorySearch("");
    setRenamingConvId(null);
    setShowScrollDown(false);
    isNearBottomRef.current = true;
    window.setTimeout(() => textareaRef.current?.focus(), 40);
  }, [abortActiveStream]);

  async function handleSelectConversation(conv) {
    if (!conv?.id) return;
    setHistoryOpen(false);
    setRenamingConvId(null);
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
          activeTools: [],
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

  async function handleRenameConversation(event, convId) {
    event?.stopPropagation?.();
    const clean = renameDraft.trim();
    if (!clean || renamingBusy) return;
    setRenamingBusy(true);
    try {
      const updated = await renameAgentConversation(convId, clean);
      setConversations((prev) => prev.map((c) => (c.id === convId ? { ...c, title: updated.title } : c)));
      if (convId === conversationId) {
        setConversationTitle(updated.title);
      }
      setRenamingConvId(null);
      setRenameDraft("");
    } catch (err) {
      onToast?.(err?.message || "重命名会话失败", "error");
    } finally {
      setRenamingBusy(false);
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

  const handleAttachFiles = useCallback(async (fileList) => {
    const incoming = Array.from(fileList || []).filter(Boolean);
    if (!incoming.length) return;
    if (aiUnavailable) {
      onToast?.("请先配置大模型后再上传临时文件分析", "warning");
      return;
    }
    const remainingSlots = MAX_TEMP_ATTACHMENTS - attachments.length;
    if (remainingSlots <= 0) {
      onToast?.(`单轮最多附带 ${MAX_TEMP_ATTACHMENTS} 个临时文件`, "warning");
      return;
    }
    const queue = incoming.slice(0, remainingSlots);
    if (incoming.length > remainingSlots) {
      onToast?.(`单轮最多附带 ${MAX_TEMP_ATTACHMENTS} 个临时文件，已选取前 ${remainingSlots} 个`, "warning");
    }

    setParsingCount((c) => c + queue.length);
    for (const file of queue) {
      try {
        if (file.size > MAX_TEMP_ATTACHMENT_BYTES) {
          onToast?.(`「${file.name}」超过 20 MB 上限，无法作为临时附件解析`, "warning");
          continue;
        }
        const parsed = await parseAgentAttachment(file);
        setAttachments((prev) => {
          if (prev.length >= MAX_TEMP_ATTACHMENTS) return prev;
          return [
            ...prev,
            {
              id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              fileName: parsed.fileName || file.name,
              fileExt: parsed.fileExt || "",
              kind: parsed.kind || "",
              fileSize: parsed.fileSize || file.size,
              charCount: parsed.charCount || parsed.text?.length || 0,
              truncated: Boolean(parsed.truncated),
              text: parsed.text || ""
            }
          ];
        });
      } catch (err) {
        onToast?.(err?.message || `解析「${file.name}」失败`, "error");
      } finally {
        setParsingCount((c) => Math.max(0, c - 1));
      }
    }
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  }, [aiUnavailable, attachments.length, onToast]);

  function handlePanelDragEnter(event) {
    if (aiUnavailable) return;
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  }

  function handlePanelDragOver(event) {
    if (aiUnavailable) return;
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function handlePanelDragLeave(event) {
    if (!dragOver) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  }

  function handlePanelDrop(event) {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    if (event.dataTransfer.files?.length) {
      handleAttachFiles(event.dataTransfer.files);
    }
  }

  const sendMessage = useCallback(async (
    overrideText = null,
    { forceNewChat = false, pinnedDocOverride = undefined, regenerate = false, attachmentsOverride = null } = {}
  ) => {
    const activeAttachments = Array.isArray(attachmentsOverride)
      ? attachmentsOverride
      : (regenerate ? [] : attachments);
    const rawText = String(overrideText !== null ? overrideText : inputText).trim();
    const text = rawText || (activeAttachments.length ? "请先帮我总结附件的核心要点，并列出需要重点跟进的事项。" : "");
    if (!text || sendingRef.current || loadingConv) return;
    const effectivePinnedDoc = pinnedDocOverride !== undefined ? pinnedDocOverride : pinnedKbDoc;

    stopSpeech();
    sendingRef.current = true;
    setStreaming(true);
    setHistoryOpen(false);
    if (overrideText === null) setInputText("");
    if (!regenerate && !attachmentsOverride && attachments.length) {
      setAttachments([]);
    }

    const activeConvId = forceNewChat ? "" : conversationId;
    if (forceNewChat) {
      setConversationId("");
      setConversationTitle(text.replace(/\s+/g, " ").slice(0, 34) || "新会话");
    }

    const userClientKey = `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const assistantClientKey = `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const attachmentsPayload = activeAttachments.map((a) => ({
      fileName: a.fileName,
      fileExt: a.fileExt || "",
      charCount: a.charCount || 0,
      text: a.text
    }));
    const attachmentNames = activeAttachments.map((a) => a.fileName);

    const pendingAssistant = {
      id: 0,
      clientKey: assistantClientKey,
      role: "assistant",
      content: "",
      toolSteps: [],
      proposals: [],
      activeTools: [],
      streaming: true,
      errorText: "",
      retryPrompt: text,
      retryAttachments: attachmentsPayload
    };

    if (regenerate) {
      setMessages((prev) => {
        const trimmed = [...prev];
        if (trimmed.length && trimmed[trimmed.length - 1].role === "assistant") {
          trimmed.pop();
        }
        return [...trimmed, pendingAssistant];
      });
    } else {
      const baseMessages = forceNewChat ? [] : messages;
      setMessages([
        ...baseMessages,
        {
          id: 0,
          clientKey: userClientKey,
          role: "user",
          content: text,
          attachmentNames,
          attachmentsPayload,
          toolSteps: [],
          proposals: [],
          activeTools: [],
          streaming: false,
          errorText: ""
        },
        pendingAssistant
      ]);
    }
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
          regenerate: Boolean(regenerate && activeConvId),
          context: {
            todayKey,
            currentView,
            selectedProjectId,
            selectedProjectName,
            activeTaskId,
            activeTaskName,
            isWideMode: wideMode,
            ...(effectivePinnedDoc?.id ? { pinnedKbDoc: effectivePinnedDoc } : {}),
            ...(attachmentsPayload.length ? { attachments: attachmentsPayload } : {}),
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
              const nextTool = {
                id: payload?.id || `${payload?.tool || "t"}_${Date.now()}`,
                tool: payload?.tool || "",
                label: payload?.label || payload?.tool || "查询数据"
              };
              updateAssistant((m) => ({
                ...m,
                activeTools: [...(m.activeTools || []).filter((t) => t.id !== nextTool.id), nextTool]
              }));
            } else if (eventName === "tool_end") {
              updateAssistant((m) => ({
                ...m,
                activeTools: (m.activeTools || []).filter((t) => t.id !== payload?.id),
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
                activeTools: [],
                streaming: false
              }));
            } else if (eventName === "error") {
              updateAssistant((m) => ({
                ...m,
                activeTools: [],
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
            activeTools: [],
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
          activeTools: [],
          streaming: false,
          content: m.content ? `${m.content}\n\n（已停止生成）` : "（已停止生成）"
        }));
      } else {
        updateAssistant((m) => ({
          ...m,
          activeTools: [],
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
    attachments,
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
    wideMode,
    pinnedKbDoc,
    isImpersonating,
    workspaceUser,
    refreshConversations,
    onRefreshAiStatus
  ]);

  const handleRegenerateLast = useCallback(() => {
    if (streaming || loadingConv || !messages.length) return;
    let lastUserMsg = null;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "user") {
        lastUserMsg = messages[i];
        break;
      }
    }
    const lastAssistant = messages[messages.length - 1]?.role === "assistant" ? messages[messages.length - 1] : null;
    const promptText = stripAttachmentPrefix(lastAssistant?.retryPrompt || lastUserMsg?.content || "").trim();
    const retryAtts = lastAssistant?.retryAttachments?.length
      ? lastAssistant.retryAttachments
      : (lastUserMsg?.attachmentsPayload || []);
    if (!promptText && !retryAtts.length) return;
    sendMessage(promptText, {
      regenerate: Boolean(conversationId),
      attachmentsOverride: retryAtts
    });
  }, [streaming, loadingConv, messages, conversationId, sendMessage]);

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

  async function handleExecuteProposal(messageId, proposal, selectedIndices, overrides = null) {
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
        overrides,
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
      if (!streaming && parsingCount === 0 && (inputText.trim() || attachments.length > 0)) {
        sendMessage();
      }
    }
  }

  if (!open) return null;

  return (
    <aside
      ref={panelRef}
      className={`ai-agent-panel ${wideMode ? "wide" : ""} ${dragOver ? "drag-over" : ""}`}
      role="complementary"
      aria-label="工作台智能体"
      onDragEnter={handlePanelDragEnter}
      onDragOver={handlePanelDragOver}
      onDragLeave={handlePanelDragLeave}
      onDrop={handlePanelDrop}
    >
      {dragOver ? (
        <div className="agent-drop-overlay" aria-hidden="true">
          <div className="agent-drop-box">
            <Icon.Paperclip size={24} />
            <div className="agent-drop-title">松开即可解析临时文件</div>
            <div className="agent-drop-sub">支持 .docx / .xlsx / .pptx / .csv / .md / .txt / .json（不入知识库）</div>
          </div>
        </div>
      ) : null}

      {/* Header */}
      <div className="agent-header">
        <div className="agent-history-wrap" ref={historyWrapRef}>
          <button
            type="button"
            className="agent-title-btn"
            onClick={() => {
              const nextOpen = !historyOpen;
              setHistoryOpen(nextOpen);
              if (nextOpen) {
                refreshConversations();
              } else {
                setHistorySearch("");
                setRenamingConvId(null);
              }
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
              {conversations.length > 0 ? (
                <div className="agent-history-search">
                  <Icon.Search size={12} className="agent-history-search-icon" />
                  <input
                    className="agent-history-search-input"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    placeholder="搜索历史会话…"
                    aria-label="搜索历史会话"
                  />
                  {historySearch ? (
                    <button
                      type="button"
                      className="agent-history-search-clear"
                      aria-label="清空搜索"
                      onClick={() => setHistorySearch("")}
                    >
                      <Icon.X size={11} />
                    </button>
                  ) : null}
                </div>
              ) : null}
              {loadingList && conversations.length === 0 ? (
                <div className="agent-history-empty">加载中…</div>
              ) : filteredConversations.length === 0 ? (
                <div className="agent-history-empty">{historySearch ? "未找到匹配的会话" : "暂无历史会话"}</div>
              ) : (
                <div className="agent-history-list">
                  {filteredConversations.map((conv) => {
                    const isRenaming = renamingConvId === conv.id;
                    return (
                      <div
                        key={conv.id}
                        role="menuitem"
                        tabIndex={0}
                        className={`agent-history-item ${conv.id === conversationId ? "active" : ""}`}
                        onClick={() => {
                          if (!isRenaming) handleSelectConversation(conv);
                        }}
                        onKeyDown={(e) => {
                          if (isRenaming) return;
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            handleSelectConversation(conv);
                          }
                        }}
                      >
                        {isRenaming ? (
                          <div className="agent-history-rename-row" onClick={(e) => e.stopPropagation()}>
                            <input
                              className="agent-history-rename-input"
                              value={renameDraft}
                              maxLength={100}
                              autoFocus
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  handleRenameConversation(e, conv.id);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  setRenamingConvId(null);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="agent-history-act"
                              disabled={renamingBusy || !renameDraft.trim()}
                              data-tooltip="保存名称"
                              aria-label="保存名称"
                              onClick={(e) => handleRenameConversation(e, conv.id)}
                            >
                              <Icon.Check size={13} />
                            </button>
                            <button
                              type="button"
                              className="agent-history-act"
                              data-tooltip="取消"
                              aria-label="取消重命名"
                              onClick={(e) => {
                                e.stopPropagation();
                                setRenamingConvId(null);
                              }}
                            >
                              <Icon.X size={13} />
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="agent-history-item-main">
                              <span className="agent-history-item-title">{conv.title || "新会话"}</span>
                              <span className="agent-history-item-time">{formatConvTime(conv.updatedAt)}</span>
                            </div>
                            <div className="agent-history-item-actions">
                              <button
                                type="button"
                                className="agent-history-act"
                                data-tooltip="重命名会话"
                                aria-label="重命名会话"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRenamingConvId(conv.id);
                                  setRenameDraft(conv.title || "");
                                }}
                              >
                                <Icon.Edit size={12} />
                              </button>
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
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}
        </div>

        <div className="agent-header-actions">
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm agent-wide-toggle"
            data-tooltip={wideMode ? "切回标准宽度" : "展开宽屏模式"}
            aria-label={wideMode ? "切回标准宽度" : "展开宽屏模式"}
            onClick={toggleWideMode}
          >
            {wideMode ? <Icon.Minimize2 size={15} /> : <Icon.Maximize2 size={15} />}
          </button>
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
            {messages.map((msg, msgIndex) => {
              const isLastMessage = msgIndex === messages.length - 1;
              if (msg.role === "user") {
                const cleanBubblePrompt = stripAttachmentPrefix(msg.content);
                const inlineAttHeader = String(msg.content || "").match(/^【临时附件：([^】\n]+)】/);
                const shownAttNames = msg.attachmentNames?.length
                  ? msg.attachmentNames
                  : (inlineAttHeader ? inlineAttHeader[1].split("、").filter(Boolean) : []);
                return (
                  <div key={msg.clientKey} className="agent-msg-row user">
                    {!streaming && cleanBubblePrompt ? (
                      <button
                        type="button"
                        className="agent-user-reuse-btn"
                        data-tooltip="填入输入框重新编辑"
                        aria-label="填入输入框重新编辑"
                        onClick={() => {
                          setInputText(cleanBubblePrompt);
                          window.setTimeout(() => {
                            const el = textareaRef.current;
                            if (el) {
                              el.focus();
                              el.setSelectionRange(el.value.length, el.value.length);
                            }
                          }, 20);
                        }}
                      >
                        <Icon.Edit size={12} />
                      </button>
                    ) : null}
                    <div className="agent-user-bubble">
                      {shownAttNames.length > 0 ? (
                        <div className="agent-user-att-tags">
                          {shownAttNames.map((fn, i) => (
                            <span key={`${fn}-${i}`} className="agent-user-att-tag">
                              <Icon.Paperclip size={11} /> {fn}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      <div>{cleanBubblePrompt || msg.content}</div>
                    </div>
                  </div>
                );
              }
              const showCopy = !msg.streaming && msg.content && msg.content.length >= 20 && !msg.errorText;
              const showRegenerate = isLastMessage && !msg.streaming && !streaming && !msg.errorText;
              const msgKbSources = collectKbSourcesFromSteps(msg.toolSteps);
              const followups = isLastMessage && !streaming
                ? buildFollowupSuggestions(msg, { canAccessTeam, pinnedKbDoc })
                : [];
              return (
                <div key={msg.clientKey} className="agent-msg-row assistant">
                  <ToolTraceBlock toolSteps={msg.toolSteps} activeTools={msg.activeTools} />

                  {msg.content ? (
                    <RichAgentText
                      text={msg.content}
                      taskLookup={taskLookup}
                      onOpenTask={onOpenTask}
                      kbSources={msgKbSources}
                      onOpenKbDoc={onOpenKbDoc}
                    />
                  ) : msg.streaming && !(msg.activeTools?.length) && !(msg.proposals?.length) ? (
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
                          onClick={() => sendMessage(msg.retryPrompt, {
                            regenerate: Boolean(conversationId),
                            attachmentsOverride: msg.retryAttachments || []
                          })}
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

                  {showCopy || showRegenerate ? (
                    <div className="agent-msg-actions">
                      {showCopy ? (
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
                      ) : null}
                      {showRegenerate ? (
                        <button
                          type="button"
                          className="agent-copy-btn"
                          data-tooltip="基于本轮问题重新生成回答"
                          onClick={handleRegenerateLast}
                        >
                          <Icon.Refresh size={12} /> 重新生成
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {followups.length > 0 ? (
                    <div className="agent-followup-row">
                      {followups.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          className="agent-followup-chip"
                          disabled={aiUnavailable || streaming}
                          onClick={() => sendMessage(prompt)}
                        >
                          <Icon.Sparkles size={11} />
                          <span>{prompt}</span>
                        </button>
                      ))}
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
        {attachments.length > 0 || parsingCount > 0 ? (
          <div className="agent-attachments-bar">
            <div className="agent-attachments-list">
              {attachments.map((att) => (
                <span
                  key={att.id}
                  className="agent-attachment-chip"
                  data-tooltip={`${att.fileName}（已提取 ${att.charCount} 字${att.truncated ? "，超长已截断" : ""}）`}
                >
                  <Icon.FileText size={12} />
                  <span className="agent-attachment-name">{att.fileName}</span>
                  <span className="agent-attachment-meta">{att.charCount}字</span>
                  <button
                    type="button"
                    className="agent-attachment-remove"
                    aria-label={`移除 ${att.fileName}`}
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                  >
                    <Icon.X size={11} />
                  </button>
                </span>
              ))}
              {parsingCount > 0 ? (
                <span className="agent-attachment-chip parsing">
                  <span className="agent-pulse-dot" />
                  <span>正在解析文件 ({parsingCount})…</span>
                </span>
              ) : null}
            </div>
            {!streaming && parsingCount === 0 && attachments.length > 0 && !inputText.trim() ? (
              <div className="agent-pinned-quick-row">
                {[
                  "总结附件的核心要点",
                  "拆解成正式任务并排期",
                  "提取关键时间节点与风险"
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

        <input
          ref={fileInputRef}
          type="file"
          hidden
          multiple
          accept={ACCEPTED_ATTACHMENT_EXTS}
          onChange={(e) => {
            if (e.target.files?.length) handleAttachFiles(e.target.files);
            e.target.value = "";
          }}
        />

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
                : attachments.length > 0
                  ? "告诉 AI 想如何分析/拆解上方附件，或直接回车总结…"
                  : pinnedKbDoc
                    ? `针对《${pinnedKbDoc.title}》提问…`
                    : "问任务、改排期、写日报，或直接拖入文档分析…"
            }
          />
          <div className="agent-composer-actions">
            <button
              type="button"
              className="agent-icon-btn"
              data-tooltip={attachments.length >= MAX_TEMP_ATTACHMENTS ? `最多附带 ${MAX_TEMP_ATTACHMENTS} 个文件` : "附带临时文件分析（Word / Excel / PPT / TXT）"}
              aria-label="附带临时文件分析"
              disabled={aiUnavailable || streaming || attachments.length >= MAX_TEMP_ATTACHMENTS}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon.Paperclip size={15} />
            </button>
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
                disabled={aiUnavailable || loadingConv || parsingCount > 0 || (!inputText.trim() && attachments.length === 0)}
                onClick={() => sendMessage()}
              >
                <Icon.ArrowUp size={16} />
              </button>
            )}
          </div>
        </div>
        <div className="agent-footnote">支持直接拖入 Word/Excel/PPT 分析 · 写操作均需你确认后执行</div>
      </div>
    </aside>
  );
}
