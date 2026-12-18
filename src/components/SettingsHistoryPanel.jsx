import React, { useCallback, useEffect, useState } from "react";
import { listStateHistory, restoreStateHistory } from "../sync.js";
import { Icon } from "./Icons.jsx";

export function SettingsHistoryPanel({ workspaceId, onRestored, onAskConfirm, onToast }) {
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [restoringRev, setRestoringRev] = useState(null);

  const refresh = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    try {
      const list = await listStateHistory(workspaceId);
      setHistory(list);
    } catch (err) {
      onToast?.(err?.message || "加载云端版本历史失败", "error");
    } finally {
      setLoading(false);
    }
  }, [workspaceId, onToast]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  function handleRestore(entry) {
    onAskConfirm?.({
      title: `恢复到云端历史版本 #${entry.revision}`,
      message: `将工作台回滚到 ${new Date(entry.createdAt).toLocaleString("zh-CN")} 的快照（含 ${entry.taskCount} 项活跃任务、${entry.planCount} 条计划）。回滚前的当前版本也会自动保留在历史记录中，可随时再次撤销。`,
      confirmLabel: "确认回滚恢复",
      confirmTone: "primary",
      onConfirm: async () => {
        setRestoringRev(entry.revision);
        try {
          const restored = await restoreStateHistory(workspaceId, entry.revision);
          onRestored?.(restored);
          await refresh();
          onToast?.(`已成功回滚到历史版本 #${entry.revision}`);
        } catch (err) {
          onToast?.(err?.message || "回滚失败", "error");
        } finally {
          setRestoringRev(null);
        }
      }
    });
  }

  return (
    <div className="card">
      <div className="card-header">
        <div className="card-title"><Icon.History size={15} /> 云端版本时光机（自动保留最近 50 次快照）</div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={refresh} disabled={loading}>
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
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="badge badge-neutral tabular">版本 #{entry.revision}</span>
                  <strong className="tabular" style={{ fontSize: 13 }}>
                    {entry.createdAt ? new Date(entry.createdAt).toLocaleString("zh-CN") : ""}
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
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={restoringRev === entry.revision}
                onClick={() => handleRestore(entry)}
              >
                <Icon.RotateCcw size={13} /> {restoringRev === entry.revision ? "恢复中…" : "恢复此版本"}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
