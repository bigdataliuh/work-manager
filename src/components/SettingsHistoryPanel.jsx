import React, { useCallback, useEffect, useRef, useState } from "react";
import { getStateHistorySnapshot, listStateHistory, restoreSingleTaskFromHistory, restoreStateHistory } from "../sync.js";
import { Icon } from "./Icons.jsx";
import { Modal, PriorityBadge, StatusBadge } from "./UI.jsx";

function formatSnapshotTime(value) {
  if (!value) return "未知时间";
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? "未知时间" : dt.toLocaleString("zh-CN");
}

function countTaskPlanItems(task) {
  let days = 0;
  let items = 0;
  for (const list of Object.values(task?.dailyActions || {})) {
    const arr = Array.isArray(list) ? list : [list].filter(Boolean);
    const active = arr.filter((it) => it && it.status !== "canceled");
    if (active.length) {
      days += 1;
      items += active.length;
    }
  }
  return { days, items };
}

export function SettingsHistoryPanel({ workspaceId, targetLabel = "", onRestored, onAskConfirm, onToast }) {
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [restoringRev, setRestoringRev] = useState(null);
  const [restoringTaskId, setRestoringTaskId] = useState("");
  const [previewEntry, setPreviewEntry] = useState(null);
  const [previewData, setPreviewData] = useState(null);
  const [previewLiveIds, setPreviewLiveIds] = useState(() => new Set());
  const [previewLoading, setPreviewLoading] = useState(false);
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const historyReqIdRef = useRef(0);
  const previewReqIdRef = useRef(0);

  const refresh = useCallback(async () => {
    const targetWs = workspaceId;
    if (!targetWs) {
      setHistory([]);
      setLoading(false);
      return;
    }
    const reqId = ++historyReqIdRef.current;
    setLoading(true);
    try {
      const list = await listStateHistory(targetWs);
      if (reqId !== historyReqIdRef.current || workspaceIdRef.current !== targetWs) return;
      setHistory(list);
    } catch (err) {
      if (reqId !== historyReqIdRef.current || workspaceIdRef.current !== targetWs) return;
      onToast?.(err?.message || "加载云端版本历史失败", "error");
    } finally {
      if (reqId === historyReqIdRef.current && workspaceIdRef.current === targetWs) {
        setLoading(false);
      }
    }
  }, [workspaceId, onToast]);

  useEffect(() => {
    previewReqIdRef.current += 1;
    setPreviewEntry(null);
    setPreviewData(null);
    setPreviewLiveIds(new Set());
    setPreviewLoading(false);
    setRestoringRev(null);
    setRestoringTaskId("");
    refresh();
  }, [refresh]);

  async function handlePreview(entry) {
    const targetWs = workspaceId;
    const reqId = ++previewReqIdRef.current;
    setPreviewEntry(entry);
    setPreviewData(null);
    setPreviewLiveIds(new Set());
    setPreviewLoading(true);
    try {
      const snap = await getStateHistorySnapshot(targetWs, entry.revision);
      if (reqId !== previewReqIdRef.current || workspaceIdRef.current !== targetWs) return;
      setPreviewData(snap?.snapshot?.state || snap?.state || snap);
      setPreviewLiveIds(new Set(Array.isArray(snap?.liveTaskIds) ? snap.liveTaskIds.map(String) : []));
    } catch (err) {
      if (reqId !== previewReqIdRef.current || workspaceIdRef.current !== targetWs) return;
      onToast?.(err?.message || "快照详情加载失败", "error");
      setPreviewEntry(null);
    } finally {
      if (reqId === previewReqIdRef.current && workspaceIdRef.current === targetWs) {
        setPreviewLoading(false);
      }
    }
  }

  function handleRestoreSingleTask(entry, task, bucket) {
    if (!entry || !task?.id || restoringRev !== null || restoringTaskId) return;
    const targetWs = workspaceId;
    const who = targetLabel ? `「${targetLabel}」的` : "";
    const { days, items } = countTaskPlanItems(task);
    onAskConfirm?.({
      title: `仅恢复任务「${task.name || "未命名任务"}」`,
      message: `将版本 #${entry.revision} 中的「${task.name || "未命名任务"}」（含 ${days} 天 / ${items} 条排期）合并补回${who}当前工作台。不会覆盖之后新增或修改的其他任务，且恢复前状态也会自动留存快照。`,
      confirmLabel: "确认仅恢复此任务",
      confirmTone: "primary",
      onConfirm: async () => {
        if (workspaceIdRef.current !== targetWs) return;
        setRestoringTaskId(String(task.id));
        try {
          const restored = await restoreSingleTaskFromHistory(targetWs, entry.revision, {
            taskId: String(task.id),
            bucket
          });
          if (workspaceIdRef.current !== targetWs) return;
          setPreviewLiveIds((prev) => new Set([...prev, String(task.id)]));
          onRestored?.(restored);
          await refresh();
          onToast?.(`已将「${task.name}」无损恢复到${who}工作台`);
        } catch (err) {
          if (workspaceIdRef.current === targetWs) {
            onToast?.(err?.message || "单条任务恢复失败", "error");
          }
        } finally {
          if (workspaceIdRef.current === targetWs) {
            setRestoringTaskId("");
          }
        }
      }
    });
  }

  function handleRestore(entry) {
    if (restoringRev !== null) return;
    const targetWs = workspaceId;
    const who = targetLabel ? `「${targetLabel}」的` : "";
    onAskConfirm?.({
      title: `恢复${who}工作台到历史版本 #${entry.revision}`,
      message: `将${who}工作台回滚到 ${formatSnapshotTime(entry.createdAt)} 的快照（含 ${entry.taskCount} 项活跃任务、${entry.planCount} 条计划）。如果近期有项目成员协同编辑过任务，回滚会覆盖这些变更；回滚前的当前版本也会自动保留为新快照，可随时再次恢复。`,
      confirmLabel: "确认回滚恢复",
      confirmTone: "danger",
      onConfirm: async () => {
        if (workspaceIdRef.current !== targetWs) return;
        setRestoringRev(entry.revision);
        try {
          const restored = await restoreStateHistory(targetWs, entry.revision);
          if (workspaceIdRef.current !== targetWs) return;
          setPreviewEntry(null);
          onRestored?.(restored);
          await refresh();
          onToast?.(`已成功将${who}工作台回滚到历史版本 #${entry.revision}`);
        } catch (err) {
          if (workspaceIdRef.current === targetWs) {
            onToast?.(err?.message || "回滚失败", "error");
          }
        } finally {
          if (workspaceIdRef.current === targetWs) {
            setRestoringRev(null);
          }
        }
      }
    });
  }

  const anyRestoring = restoringRev !== null || Boolean(restoringTaskId);

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div className="card-title">
            <Icon.History size={15} />
            <span>云端历史快照{targetLabel ? ` · ${targetLabel}` : ""}（自动保留最近 50 次版本）</span>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={refresh} disabled={loading || anyRestoring}>
            <Icon.Refresh size={13} /> 刷新
          </button>
        </div>
        {loading && !history.length ? (
          <div style={{ padding: 24, textAlign: "center", fontSize: 13, color: "var(--ink-muted)" }}>正在加载云端快照…</div>
        ) : !history.length ? (
          <div style={{ padding: 24, textAlign: "center", fontSize: 13, color: "var(--ink-muted)" }}>
            当前工作台暂无历史快照，每次自动云端保存都会留存一份版本记录。
          </div>
        ) : (
          <div style={{ maxHeight: 340, overflowY: "auto" }}>
            {history.map((entry) => (
              <div key={entry.id} className="admin-table-row">
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="badge badge-neutral tabular">版本 #{entry.revision}</span>
                    <strong className="tabular" style={{ fontSize: 13 }}>
                      {entry.createdAt ? formatSnapshotTime(entry.createdAt) : ""}
                    </strong>
                    {entry.actorUser ? (
                      <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                        操作人：{entry.actorUser.displayName || entry.actorUser.username}
                      </span>
                    ) : null}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 3 }} className="tabular">
                    活跃任务 {entry.taskCount} · 每日计划 {entry.planCount} · 已归档 {entry.archivedCount}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={anyRestoring}
                    onClick={() => handlePreview(entry)}
                  >
                    <Icon.Eye size={13} /> 预览内容
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={anyRestoring}
                    onClick={() => handleRestore(entry)}
                  >
                    <Icon.RotateCcw size={13} /> {restoringRev === entry.revision ? "恢复中…" : "恢复此版本"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <Modal
        open={Boolean(previewEntry)}
        onClose={() => { setPreviewEntry(null); setPreviewData(null); setPreviewLiveIds(new Set()); }}
        title={previewEntry ? `${targetLabel ? `${targetLabel} · ` : ""}版本快照 #${previewEntry.revision} 预览` : "快照预览"}
        subtitle={previewEntry?.createdAt ? `保存时间：${new Date(previewEntry.createdAt).toLocaleString("zh-CN")}` : ""}
        width={640}
        footer={previewEntry ? (
          <>
            <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>标有「当前已缺失」的任务可直接单条无损恢复，不影响其他新数据</span>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => { setPreviewEntry(null); setPreviewData(null); setPreviewLiveIds(new Set()); }}>关闭</button>
              <button type="button" className="btn btn-danger" disabled={anyRestoring} onClick={() => handleRestore(previewEntry)}>
                <Icon.RotateCcw size={13} /> 整版回滚此快照
              </button>
            </div>
          </>
        ) : null}
      >
        {previewLoading ? (
          <div style={{ padding: 28, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>正在读取历史快照内容…</div>
        ) : previewData ? (() => {
          const snapTasks = Array.isArray(previewData.tasks) ? previewData.tasks : [];
          const snapArchived = Array.isArray(previewData.archivedTasks) ? previewData.archivedTasks : [];
          const renderTaskList = (list, bucket, emptyText) => {
            if (!list.length) {
              return <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>{emptyText}</div>;
            }
            const sorted = [...list].sort((a, b) => {
              const aMiss = previewLiveIds.size > 0 && !previewLiveIds.has(String(a.id)) ? 1 : 0;
              const bMiss = previewLiveIds.size > 0 && !previewLiveIds.has(String(b.id)) ? 1 : 0;
              return bMiss - aMiss;
            });
            return (
              <div style={{ maxHeight: 240, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 8 }}>
                {sorted.map((t) => {
                  const { days, items } = countTaskPlanItems(t);
                  const isMissing = !previewLiveIds.has(String(t.id));
                  const isBusy = restoringTaskId === String(t.id);
                  return (
                    <div
                      key={`${bucket}:${t.id}`}
                      style={{
                        padding: "9px 11px",
                        borderBottom: "1px solid var(--border-subtle)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        background: isMissing ? "var(--warning-soft)" : undefined
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.name}</span>
                          {isMissing ? (
                            <span className="badge badge-warn">当前已缺失</span>
                          ) : (
                            <span className="badge badge-neutral">当前已存在</span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }} className="tabular">
                          {t.category || "未分类"}{items ? ` · ${days} 天 / ${items} 条排期` : " · 无拆日排期"}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <PriorityBadge priority={t.priority} />
                        <StatusBadge status={t.status} />
                        {isMissing ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={anyRestoring}
                            onClick={() => handleRestoreSingleTask(previewEntry, t, bucket)}
                          >
                            <Icon.RotateCcw size={12} /> {isBusy ? "恢复中…" : "仅恢复此任务"}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          };

          const missingCount = [...snapTasks, ...snapArchived].filter((t) => !previewLiveIds.has(String(t.id))).length;
          return (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 12.5 }}>
                <span className="badge badge-active tabular">活跃任务 {snapTasks.length}</span>
                <span className="badge badge-neutral tabular">已归档 {snapArchived.length}</span>
                <span className="badge badge-neutral tabular">今日小事 {(previewData.inbox || []).length}</span>
                {missingCount > 0 ? (
                  <span className="badge badge-warn tabular">相对当前缺失 {missingCount} 项</span>
                ) : (
                  <span className="badge badge-done">所有任务当前均存在</span>
                )}
              </div>
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>活跃任务列表</div>
                {renderTaskList(snapTasks, "tasks", "此快照中无活跃任务")}
              </div>
              {snapArchived.length > 0 ? (
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>已归档任务列表</div>
                  {renderTaskList(snapArchived, "archivedTasks", "此快照中无归档任务")}
                </div>
              ) : null}
            </div>
          );
        })() : null}
      </Modal>
    </>
  );
}
