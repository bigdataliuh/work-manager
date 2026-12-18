import React, { useMemo, useState } from "react";
import { catColor, formatDateInput, formatDeadline, getCellItems } from "../data.js";
import { CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { Drawer, EmptyState } from "../components/UI.jsx";

export function ArchiveView({ archivedTasks, categories, onRestore, onDuplicate, onDelete }) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("全部");
  const [sort, setSort] = useState("latest");
  const [detailTask, setDetailTask] = useState(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...archivedTasks]
      .filter((task) => {
        if (category !== "全部" && task.category !== category) return false;
        if (!q) return true;
        return (
          task.name.toLowerCase().includes(q) ||
          task.category.toLowerCase().includes(q) ||
          task.responsible.toLowerCase().includes(q) ||
          task.participants.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (sort === "earliest") return new Date(a.archivedAt || 0).getTime() - new Date(b.archivedAt || 0).getTime();
        if (sort === "category") return a.category.localeCompare(b.category, "zh-CN");
        return new Date(b.archivedAt || 0).getTime() - new Date(a.archivedAt || 0).getTime();
      });
  }, [archivedTasks, query, category, sort]);

  const detailDays = useMemo(() => {
    if (!detailTask) return [];
    return Object.keys(detailTask.dailyActions || {})
      .map((day) => [day, getCellItems(detailTask, day, { includeCanceled: true })])
      .filter(([, items]) => items?.length)
      .sort(([a], [b]) => b.localeCompare(a));
  }, [detailTask]);

  return (
    <>
      <div className="subbar">
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <div className="search-box">
            <Icon.Search size={14} className="search-box-icon" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索已完结任务…" aria-label="搜索已完结任务" />
          </div>
          <CustomSelect
            variant="compact"
            value={category}
            onChange={setCategory}
            options={[{ value: "全部", label: "全部分类" }, ...categories.map((c) => ({ value: c, label: c, color: catColor(c) }))]}
            ariaLabel="按分类筛选"
          />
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
                description="任务完结归档后会保留全部历史计划，方便复盘和周报汇总。"
              />
            ) : filtered.map((task) => (
              <div key={task.id} className="admin-table-row">
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="pill-dot" style={{ background: catColor(task.category) }} />
                    <span style={{ fontWeight: 600, fontSize: 14, color: "var(--ink-primary)" }}>{task.name}</span>
                    <span className="badge badge-neutral">{task.category}</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 4 }}>
                    归档于 {task.archivedAt ? new Date(task.archivedAt).toLocaleDateString("zh-CN") : "未知"}
                    {task.responsible ? ` · 负责人：${task.responsible}` : ""}
                    {formatDeadline(task) ? ` · 截止：${formatDeadline(task)}` : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDetailTask(task)}>
                    <Icon.Calendar size={13} /> 历史计划
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => onRestore(task.id)}>
                    <Icon.RotateCcw size={13} /> 恢复
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => onDuplicate(task)}>
                    <Icon.Copy size={13} /> 复制为新任务
                  </button>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => onDelete(task.id)}>
                    <Icon.Trash size={13} /> 删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <Drawer
        open={Boolean(detailTask)}
        onClose={() => setDetailTask(null)}
        title={detailTask ? detailTask.name : ""}
        subtitle={detailTask ? `${detailTask.category} · 历史计划复盘` : ""}
      >
        {!detailDays.length ? (
          <EmptyState icon={<Icon.Calendar size={20} />} title="暂无历史计划记录" />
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
      </Drawer>
    </>
  );
}
