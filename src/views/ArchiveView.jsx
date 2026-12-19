import React, { useEffect, useMemo, useState } from "react";
import { catColor, formatDateInput, formatDeadline, getCellItems } from "../data.js";
import { listTaskComments } from "../sync.js";
import { CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { Avatar, EmptyState, Modal, PriorityBadge } from "../components/UI.jsx";

function safeExternalUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
  return `https://${s}`;
}

function archivedMonthKey(task) {
  if (!task?.archivedAt) return "";
  const dt = new Date(task.archivedAt);
  if (Number.isNaN(dt.getTime())) return "";
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
}

const ARCHIVE_PAGE_SIZE = 10;

export function ArchiveView({
  archivedTasks = [],
  categories = [],
  categoryColors,
  projects = [],
  workspaceUserId = null,
  readOnly = false,
  initialSearch = "",
  onClearInitialSearch,
  onRestore,
  onDuplicate,
  onDelete
}) {
  const [query, setQuery] = useState(initialSearch || "");
  const [category, setCategory] = useState("全部");
  const [projectFilter, setProjectFilter] = useState("全部");
  const [monthFilter, setMonthFilter] = useState("全部");
  const [sort, setSort] = useState("latest");
  const [page, setPage] = useState(1);
  const [detailTask, setDetailTask] = useState(null);
  const [detailComments, setDetailComments] = useState([]);

  useEffect(() => {
    if (initialSearch) {
      setQuery(initialSearch);
      onClearInitialSearch?.();
    }
  }, [initialSearch, onClearInitialSearch]);

  useEffect(() => {
    setPage(1);
  }, [query, category, projectFilter, monthFilter, sort]);

  useEffect(() => {
    if (!detailTask?.id || !workspaceUserId) {
      setDetailComments([]);
      return;
    }
    let active = true;
    listTaskComments(workspaceUserId, detailTask.id)
      .then((list) => { if (active) setDetailComments(list || []); })
      .catch(() => { if (active) setDetailComments([]); });
    return () => { active = false; };
  }, [detailTask?.id, workspaceUserId]);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [Number(p.id), p])),
    [projects]
  );

  const monthOptions = useMemo(() => {
    const set = new Set();
    for (const t of archivedTasks || []) {
      const m = archivedMonthKey(t);
      if (m) set.add(m);
    }
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [archivedTasks]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...archivedTasks]
      .filter((task) => {
        if (category !== "全部" && task.category !== category) return false;
        if (projectFilter !== "全部" && String(task.projectId || "") !== projectFilter) return false;
        if (monthFilter !== "全部" && archivedMonthKey(task) !== monthFilter) return false;
        if (!q) return true;
        return (
          String(task.name || "").toLowerCase().includes(q) ||
          String(task.category || "").toLowerCase().includes(q) ||
          String(task.responsible || "").toLowerCase().includes(q) ||
          String(task.participants || "").toLowerCase().includes(q) ||
          String(task.description || "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const aTime = new Date(a.archivedAt || 0).getTime() || 0;
        const bTime = new Date(b.archivedAt || 0).getTime() || 0;
        if (sort === "earliest") return aTime - bTime;
        if (sort === "category") return String(a.category || "").localeCompare(String(b.category || ""), "zh-CN");
        return bTime - aTime;
      });
  }, [archivedTasks, query, category, projectFilter, monthFilter, sort]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / ARCHIVE_PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const visibleList = filtered.slice((currentPage - 1) * ARCHIVE_PAGE_SIZE, currentPage * ARCHIVE_PAGE_SIZE);

  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const pageNumbers = useMemo(() => {
    if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
    const nums = new Set([1, totalPages, currentPage, currentPage - 1, currentPage + 1]);
    return [...nums].filter((n) => n >= 1 && n <= totalPages).sort((a, b) => a - b);
  }, [totalPages, currentPage]);

  const detailDays = useMemo(() => {
    if (!detailTask) return [];
    return Object.keys(detailTask.dailyActions || {})
      .map((day) => [day, getCellItems(detailTask, day, { includeCanceled: true })])
      .filter(([, items]) => items?.length)
      .sort(([a], [b]) => b.localeCompare(a));
  }, [detailTask]);

  const detailProject = detailTask?.projectId ? projectById.get(Number(detailTask.projectId)) : null;
  const detailChecklist = Array.isArray(detailTask?.checklist) ? detailTask.checklist : [];
  const detailLinks = Array.isArray(detailTask?.links) ? detailTask.links : [];

  return (
    <>
      <div className="subbar">
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <div className="search-box">
            <Icon.Search size={14} className="search-box-icon" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索已完结任务…" aria-label="搜索已完结任务" />
            {query ? (
              <button type="button" className="search-box-clear" aria-label="清空搜索" onClick={() => setQuery("")}>
                <Icon.X size={13} />
              </button>
            ) : null}
          </div>
          <CustomSelect
            variant="compact"
            value={category}
            onChange={setCategory}
            options={[{ value: "全部", label: "全部分类" }, ...categories.map((c) => ({ value: c, label: c, color: catColor(c, categoryColors) }))]}
            ariaLabel="按分类筛选"
          />
          {projects.length > 0 ? (
            <CustomSelect
              variant="compact"
              value={projectFilter}
              onChange={setProjectFilter}
              options={[{ value: "全部", label: "全部项目组" }, ...projects.map((p) => ({ value: String(p.id), label: p.name, color: p.color }))]}
              ariaLabel="按项目筛选"
            />
          ) : null}
          {monthOptions.length > 0 ? (
            <CustomSelect
              variant="compact"
              value={monthFilter}
              onChange={setMonthFilter}
              options={[{ value: "全部", label: "全部月份" }, ...monthOptions.map((m) => ({ value: m, label: m }))]}
              ariaLabel="按归档月份筛选"
            />
          ) : null}
          <CustomSelect
            variant="compact"
            value={sort}
            onChange={setSort}
            options={[
              { value: "latest", label: "最近归档" },
              { value: "earliest", label: "最早归档" },
              { value: "category", label: "按分类" }
            ]}
            ariaLabel="排序方式"
          />
        </div>
        <span style={{ fontSize: 12.5, color: "var(--ink-muted)" }} className="tabular">共 {filtered.length} 条归档记录</span>
      </div>

      <div className="stage-scroll">
        <div className="stage-container">
          <div className="card">
            {!filtered.length ? (
              <EmptyState
                icon={<Icon.Archive size={22} />}
                title={archivedTasks.length ? "没有匹配的归档任务" : "还没有已完结的归档任务"}
                description="任务完结归档后会保留全部历史计划、清单与评论，方便复盘和周报汇总。"
              />
            ) : (
              <>
                {visibleList.map((task) => {
                  const proj = task.projectId ? projectById.get(Number(task.projectId)) : null;
                  return (
                    <div key={task.id} className="admin-table-row">
                      <div style={{ flex: 1, minWidth: 200 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span className="pill-dot" style={{ background: catColor(task.category, categoryColors) }} />
                          <span style={{ fontWeight: 600, fontSize: 14, color: "var(--ink-primary)" }}>{task.name}</span>
                          <span className="badge badge-neutral">{task.category}</span>
                          {proj ? (
                            <span className="badge-project">
                              <span className="pill-dot" style={{ background: proj.color }} />
                              {proj.name}
                            </span>
                          ) : null}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 4 }}>
                          归档于 {task.archivedAt ? new Date(task.archivedAt).toLocaleDateString("zh-CN") : "未知"}
                          {task.responsible ? ` · 负责人：${task.responsible}` : ""}
                          {formatDeadline(task) ? ` · 截止：${formatDeadline(task)}` : ""}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDetailTask(task)}>
                          <Icon.Calendar size={13} /> 完整快照
                        </button>
                        {!readOnly ? (
                          <>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onRestore(task.id)}>
                              <Icon.RotateCcw size={13} /> 恢复
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onDuplicate(task)}>
                              <Icon.Copy size={13} /> 复用建任务
                            </button>
                            <button type="button" className="btn btn-danger btn-sm" onClick={() => onDelete(task.id)}>
                              <Icon.Trash size={13} /> 删除
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
                {totalPages > 1 ? (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 10,
                      padding: "12px 16px",
                      borderTop: "1px solid var(--border-subtle)"
                    }}
                  >
                    <span style={{ fontSize: 12, color: "var(--ink-muted)" }} className="tabular">
                      第 {currentPage} / {totalPages} 页 · 每页 {ARCHIVE_PAGE_SIZE} 条（共 {filtered.length} 条）
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={currentPage <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                      >
                        上一页
                      </button>
                      {pageNumbers.map((num, idx) => {
                        const prev = pageNumbers[idx - 1];
                        const needEllipsis = prev && num - prev > 1;
                        return (
                          <React.Fragment key={num}>
                            {needEllipsis ? <span style={{ fontSize: 12, color: "var(--ink-faint)", padding: "0 2px" }}>…</span> : null}
                            <button
                              type="button"
                              className={`btn btn-sm tabular ${num === currentPage ? "btn-primary" : "btn-secondary"}`}
                              style={{ minWidth: 30, justifyContent: "center" }}
                              onClick={() => setPage(num)}
                            >
                              {num}
                            </button>
                          </React.Fragment>
                        );
                      })}
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={currentPage >= totalPages}
                        onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      >
                        下一页
                      </button>
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>

      <Modal
        open={Boolean(detailTask)}
        onClose={() => setDetailTask(null)}
        title={detailTask ? detailTask.name : ""}
        subtitle={detailTask ? `${detailTask.category} · 归档任务完整快照` : ""}
        width={600}
      >
        {detailTask ? (
          <>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
              <PriorityBadge priority={detailTask.priority} />
              <span className="badge badge-done">已归档</span>
              <span className="badge badge-neutral">
                <span className="badge-dot" style={{ background: catColor(detailTask.category, categoryColors) }} />
                {detailTask.category}
              </span>
              {detailProject ? (
                <span className="badge-project">
                  <span className="pill-dot" style={{ background: detailProject.color }} />
                  {detailProject.name}
                </span>
              ) : null}
              {formatDeadline(detailTask) ? (
                <span className="badge badge-neutral">截止：{formatDeadline(detailTask)}</span>
              ) : null}
            </div>

            {detailTask.description ? (
              <div style={{ padding: "10px 12px", borderRadius: 10, background: "var(--surface-subtle)", border: "1px solid var(--border-subtle)", fontSize: 13, color: "var(--ink-primary)", whiteSpace: "pre-wrap", lineHeight: 1.6, marginBottom: 12 }}>
                {detailTask.description}
              </div>
            ) : null}

            {(detailTask.responsible || detailTask.participants) ? (
              <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", marginBottom: 12, display: "flex", gap: 14, flexWrap: "wrap" }}>
                {detailTask.responsible ? <span><strong>负责人：</strong>{detailTask.responsible}</span> : null}
                {detailTask.participants ? <span><strong>协作者：</strong>{detailTask.participants}</span> : null}
              </div>
            ) : null}

            {detailChecklist.length > 0 ? (
              <div className="drawer-section" style={{ marginTop: 10 }}>
                <div className="drawer-section-head">
                  <span className="drawer-section-title">
                    <Icon.CheckSquare size={14} /> 历史子清单 ({detailChecklist.filter((c) => c.done).length}/{detailChecklist.length})
                  </span>
                </div>
                {detailChecklist.map((item) => (
                  <div key={item.id} className="checklist-row">
                    <span style={{ color: item.done ? "var(--success)" : "var(--ink-muted)", fontWeight: 700 }}>{item.done ? "✓" : "○"}</span>
                    <span className={`checklist-text ${item.done ? "done" : ""}`}>{item.text}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {detailLinks.length > 0 ? (
              <div className="drawer-section" style={{ marginTop: 10 }}>
                <div className="drawer-section-head">
                  <span className="drawer-section-title"><Icon.Link size={14} /> 历史关联链接 ({detailLinks.length})</span>
                </div>
                {detailLinks.map((lk) => {
                  const href = safeExternalUrl(lk.url);
                  return (
                    <div key={lk.id} className="link-chip-row">
                      {href ? (
                        <a className="link-chip-anchor" href={href} target="_blank" rel="noopener noreferrer">
                          <Icon.ExternalLink size={13} />
                          <span>{lk.title || lk.url}</span>
                        </a>
                      ) : (
                        <span className="link-chip-anchor" style={{ color: "var(--ink-muted)" }}>{lk.title || lk.url}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : null}

            <div className="drawer-section" style={{ marginTop: 10 }}>
              <div className="drawer-section-head">
                <span className="drawer-section-title"><Icon.Calendar size={14} /> 历史每日计划 ({detailDays.length} 天)</span>
              </div>
              {!detailDays.length ? (
                <div style={{ fontSize: 12.5, color: "var(--ink-muted)", padding: "8px 0" }}>暂无历史每日计划记录</div>
              ) : detailDays.map(([day, items]) => (
                <div key={day} className="plan-card">
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-primary)", marginBottom: 8 }} className="tabular">
                    {day}（{formatDateInput(day)}）
                  </div>
                  {items.map((item, idx) => (
                    <div key={`${day}-${idx}`} style={{ display: "flex", gap: 8, padding: "5px 0", fontSize: 13 }}>
                      <span style={{ color: item.done ? "var(--success)" : "var(--ink-muted)", fontWeight: 700 }}>
                        {item.done ? "✓" : item.status === "canceled" ? "×" : "·"}
                      </span>
                      <div style={{ flex: 1 }}>
                        <div style={{ textDecoration: item.done || item.status === "canceled" ? "line-through" : "none", color: item.done ? "var(--ink-muted)" : "var(--ink-primary)" }}>
                          {item.title || item.content}
                          {item.status === "waiting" ? " · 待跟进" : item.status === "canceled" ? " · 已取消" : ""}
                        </div>
                        {item.title && item.content ? <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>{item.content}</div> : null}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>

            {detailComments.length > 0 ? (
              <div className="drawer-section" style={{ marginTop: 10 }}>
                <div className="drawer-section-head">
                  <span className="drawer-section-title"><Icon.MessageSquare size={14} /> 历史协作评论 ({detailComments.length})</span>
                </div>
                {detailComments.map((c) => (
                  <div key={c.id} className="comment-item">
                    <div className="comment-head">
                      <div className="comment-author">
                        <Avatar name={c.author.displayName || c.author.username} seed={c.author.username} size={20} />
                        <span>{c.author.displayName || c.author.username}</span>
                      </div>
                      <time className="tabular" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                        {c.createdAt ? new Date(c.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}
                      </time>
                    </div>
                    <div className="comment-body">{c.content}</div>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </Modal>
    </>
  );
}
