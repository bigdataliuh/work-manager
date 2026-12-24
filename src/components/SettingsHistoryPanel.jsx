import React, { useCallback, useEffect, useRef, useState } from "react";
import { getStateHistorySnapshot, listStateHistory, restoreStateHistory } from "../sync.js";
import { Icon } from "./Icons.jsx";
import { Modal, PriorityBadge, StatusBadge } from "./UI.jsx";

function formatSnapshotTime(value) {
  if (!value) return "未知时间";
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? "未知时间" : dt.toLocaleString("zh-CN");
}

export function SettingsHistoryPanel({ workspaceId, targetLabel = "", onRestored, onAskConfirm, onToast }) {
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [restoringRev, setRestoringRev] = useState(null);
  const [previewEntry, setPreviewEntry] = useState(null);
  const [previewData, setPreviewData] = useState(null);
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
    setPreviewLoading(false);
    setRestoringRev(null);
    refresh();
  }, [refresh]);

  async function handlePreview(entry) {
    const targetWs = workspaceId;
    const reqId = ++previewReqIdRef.current;
    setPreviewEntry(entry);
    setPreviewData(null);
    setPreviewLoading(true);
    try {
      const snap = await getStateHistorySnapshot(targetWs, entry.revision);
      if (reqId !== previewReqIdRef.current || workspaceIdRef.current !== targetWs) return;
      setPreviewData(snap?.snapshot?.state || snap?.state || snap);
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

  const anyRestoring = restoringRev !== null;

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
        onClose={() => { setPreviewEntry(null); setPreviewData(null); }}
        title={previewEntry ? `版本快照 #${previewEntry.revision} 预览` : "快照预览"}
        subtitle={previewEntry?.createdAt ? `保存时间：${new Date(previewEntry.createdAt).toLocaleString("zh-CN")}` : ""}
        width={580}
        footer={previewEntry ? (
          <>
            <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>仅展示快照内容，点击右侧可安全回滚</span>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => { setPreviewEntry(null); setPreviewData(null); }}>关闭</button>
              <button type="button" className="btn btn-primary" disabled={anyRestoring} onClick={() => handleRestore(previewEntry)}>
                <Icon.RotateCcw size={13} /> 恢复此版本
              </button>
            </div>
          </>
        ) : null}
      >
        {previewLoading ? (
          <div style={{ padding: 28, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>正在读取历史快照内容…</div>
        ) : previewData ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 12.5 }}>
              <span className="badge badge-active tabular">活跃任务 {(previewData.tasks || []).length}</span>
              <span className="badge badge-neutral tabular">已归档 {(previewData.archivedTasks || []).length}</span>
              <span className="badge badge-neutral tabular">今日小事 {(previewData.inbox || []).length}</span>
            </div>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>活跃任务列表</div>
              {!(previewData.tasks || []).length ? (
                <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>此快照中无活跃任务</div>
              ) : (
                <div style={{ maxHeight: 280, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 8 }}>
                  {(previewData.tasks || []).map((t) => {
                    const planDaysCount = Object.keys(t.dailyActions || {}).length;
                    return (
                      <div key={t.id} style={{ padding: "8px 10px", borderBottom: "1px solid var(--border-subtle)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.name}</div>
                          <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                            {t.category}{planDaysCount ? ` · ${planDaysCount} 天排期` : ""}
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                          <PriorityBadge priority={t.priority} />
                          <StatusBadge status={t.status} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </Modal>
    </>
  );
}
