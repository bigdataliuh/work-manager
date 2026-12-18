import { useCallback, useEffect, useRef, useState } from "react";
import { defaultData, loadWorkspaceCache, normalizeData, sameContent, saveWorkspaceCache } from "./data.js";
import { loadWorkspaceMeta, loadWorkspaceState, saveWorkspaceState, saveWorkspaceStateOnExit } from "./sync.js";

const PUSH_DEBOUNCE_MS = 1200;
const CACHE_DEBOUNCE_MS = 400;
const POLL_INTERVAL_MS = 60000;
const RETRY_DELAYS_MS = [3000, 10000, 30000, 60000];

/**
 * Keeps one workspace in sync with the server.
 *
 * Model:
 * - The server owns a monotonically increasing `revision`.
 * - Local state remembers the revision it is based on (`baseRevision`) and whether it has
 *   unsynced edits (`dirty`). Both are persisted with the data in a per-user/per-workspace cache.
 * - Pushes send `baseRevision`; a 409 means someone else saved first. We never retry blindly;
 *   the user decides (keep mine / use cloud). Both choices keep a local backup of the other side.
 * - Remote changes are applied automatically only when there are no local edits.
 */
export function useWorkspaceSync({ userId, workspaceId, data, loadRemote, onBackup, onNotice }) {
  const [status, setStatus] = useState("idle"); // idle | loading | syncing | ok | pending | error | conflict
  const [errorMessage, setErrorMessage] = useState("");
  const [conflict, setConflict] = useState(null);
  const [ready, setReady] = useState(false);
  const [initialLoading, setInitialLoading] = useState(false);

  const metaRef = useRef({ key: "", userId: null, workspaceId: null, baseRevision: 0, dirty: false, editSeq: 0, pushing: false, pushAgain: false });
  const dataRef = useRef(data);
  const readyRef = useRef(false);
  const conflictRef = useRef(null);
  const pushTimerRef = useRef(null);
  const cacheTimerRef = useRef(null);
  const retryTimerRef = useRef(null);
  const retryCountRef = useRef(0);
  const callbacksRef = useRef({ loadRemote, onBackup, onNotice });
  callbacksRef.current = { loadRemote, onBackup, onNotice };
  dataRef.current = data;

  const setConflictState = useCallback((value) => {
    conflictRef.current = value;
    setConflict(value);
  }, []);

  const setReadyState = useCallback((value) => {
    readyRef.current = value;
    setReady(value);
  }, []);

  const writeCacheNow = useCallback(() => {
    window.clearTimeout(cacheTimerRef.current);
    cacheTimerRef.current = null;
    const meta = metaRef.current;
    if (!meta.userId || !meta.workspaceId) return;
    saveWorkspaceCache(meta.userId, meta.workspaceId, {
      data: dataRef.current,
      baseRevision: meta.baseRevision,
      dirty: meta.dirty
    });
  }, []);

  const applyRemote = useCallback((remoteState, revision) => {
    const meta = metaRef.current;
    meta.baseRevision = revision;
    meta.dirty = false;
    const next = normalizeData(remoteState || defaultData());
    dataRef.current = next;
    callbacksRef.current.loadRemote(next);
    saveWorkspaceCache(meta.userId, meta.workspaceId, { data: next, baseRevision: revision, dirty: false });
  }, []);

  // Reconcile a freshly fetched remote snapshot with local state.
  const reconcile = useCallback((remote) => {
    const meta = metaRef.current;
    if (!meta.dirty) {
      if (remote.revision !== meta.baseRevision || !sameContent(remote.state, dataRef.current)) {
        applyRemote(remote.state, remote.revision);
      }
      setStatus("ok");
      return;
    }
    if (remote.revision === meta.baseRevision) {
      setStatus("pending");
      return;
    }
    if (sameContent(remote.state, dataRef.current)) {
      // Our edits already reached the server (e.g. a save sent while the page was closing).
      meta.baseRevision = remote.revision;
      meta.dirty = false;
      writeCacheNow();
      setStatus("ok");
      return;
    }
    setConflictState(remote);
    setStatus("conflict");
  }, [applyRemote, setConflictState, writeCacheNow]);

  const scheduleRetry = useCallback((fn) => {
    window.clearTimeout(retryTimerRef.current);
    const delay = RETRY_DELAYS_MS[Math.min(retryCountRef.current, RETRY_DELAYS_MS.length - 1)];
    retryCountRef.current += 1;
    retryTimerRef.current = window.setTimeout(fn, delay);
  }, []);

  const push = useCallback(async () => {
    const meta = metaRef.current;
    if (!readyRef.current || conflictRef.current || !meta.dirty || !meta.workspaceId) return;
    if (meta.pushing) {
      meta.pushAgain = true;
      return;
    }

    const key = meta.key;
    const seq = meta.editSeq;
    const snapshot = dataRef.current;
    meta.pushing = true;
    setStatus("syncing");

    try {
      const result = await saveWorkspaceState(meta.workspaceId, snapshot, meta.baseRevision);
      retryCountRef.current = 0;
      window.clearTimeout(retryTimerRef.current);
      if (metaRef.current.key !== key) return;
      meta.baseRevision = result.revision;
      if (result.merged && result.state && meta.editSeq === seq) {
        applyRemote(result.state, result.revision);
        callbacksRef.current.onNotice?.("已自动合并协作同事的最新修改");
      } else {
        if (meta.editSeq === seq) meta.dirty = false;
        writeCacheNow();
      }
      setErrorMessage("");
      setStatus(meta.dirty ? "pending" : "ok");
    } catch (error) {
      if (metaRef.current.key !== key) return;
      if (error?.conflict) {
        setConflictState(error.conflict);
        setStatus("conflict");
        return;
      }
      console.error(error);
      const message = error?.status === 413
        ? "数据量超过上限，暂时无法同步，请联系管理员"
        : error?.status === 400
          ? `数据校验失败：${error.message}`
          : error?.status === 401
            ? "登录已过期，请重新登录"
            : "网络或服务异常，修改已保存在本机，稍后自动重试";
      setErrorMessage(message);
      setStatus("error");
      if (error?.status !== 401) scheduleRetry(() => push());
    } finally {
      if (metaRef.current.key === key) {
        meta.pushing = false;
        if (meta.pushAgain) {
          meta.pushAgain = false;
          window.setTimeout(() => push(), 0);
        }
      }
    }
  }, [applyRemote, scheduleRetry, setConflictState, writeCacheNow]);

  const fetchAndReconcile = useCallback(async (key) => {
    const meta = metaRef.current;
    try {
      const remote = await loadWorkspaceState(meta.workspaceId);
      if (metaRef.current.key !== key) return false;
      retryCountRef.current = 0;
      reconcile(remote);
      setErrorMessage("");
      return true;
    } catch (error) {
      if (metaRef.current.key !== key) return false;
      console.error(error);
      setErrorMessage(error?.status === 401 ? "登录已过期，请重新登录" : "无法连接服务器，正在使用本机缓存，稍后自动重试");
      setStatus("error");
      return false;
    }
  }, [reconcile]);

  // 1) Workspace activation: show the local cache immediately, then reconcile with the server.
  useEffect(() => {
    if (!userId || !workspaceId) {
      metaRef.current = { ...metaRef.current, key: "", userId: null, workspaceId: null };
      setReadyState(false);
      setConflictState(null);
      setStatus("idle");
      return undefined;
    }

    // Persist anything pending for the previous workspace before switching.
    if (cacheTimerRef.current) writeCacheNow();
    window.clearTimeout(pushTimerRef.current);
    window.clearTimeout(retryTimerRef.current);
    retryCountRef.current = 0;

    const key = `${userId}:${workspaceId}`;
    const cache = loadWorkspaceCache(userId, workspaceId);
    metaRef.current = {
      key,
      userId,
      workspaceId,
      baseRevision: cache?.baseRevision || 0,
      dirty: Boolean(cache?.dirty),
      editSeq: 0,
      pushing: false,
      pushAgain: false
    };
    const initial = cache?.data || defaultData();
    dataRef.current = initial;
    callbacksRef.current.loadRemote(initial);
    setConflictState(null);
    setReadyState(false);
    setInitialLoading(!cache);
    setStatus("loading");

    let cancelled = false;
    const attempt = async () => {
      if (cancelled) return;
      const ok = await fetchAndReconcile(key);
      if (cancelled || metaRef.current.key !== key) return;
      if (ok) {
        setReadyState(true);
        setInitialLoading(false);
        if (metaRef.current.dirty && !conflictRef.current) push();
      } else {
        scheduleRetry(attempt);
      }
    };
    attempt();

    return () => {
      cancelled = true;
    };
  }, [userId, workspaceId, fetchAndReconcile, push, scheduleRetry, setConflictState, setReadyState, writeCacheNow]);

  // 2) Persist to the local cache shortly after every change.
  useEffect(() => {
    if (!metaRef.current.key) return undefined;
    window.clearTimeout(cacheTimerRef.current);
    cacheTimerRef.current = window.setTimeout(writeCacheNow, CACHE_DEBOUNCE_MS);
    return undefined;
  }, [data, writeCacheNow]);

  // 3) Debounced push of local edits.
  useEffect(() => {
    if (!ready || conflict || !metaRef.current.dirty) return undefined;
    setStatus((current) => (current === "syncing" ? current : "pending"));
    window.clearTimeout(pushTimerRef.current);
    pushTimerRef.current = window.setTimeout(() => push(), PUSH_DEBOUNCE_MS);
    return () => window.clearTimeout(pushTimerRef.current);
  }, [data, ready, conflict, push]);

  // 4) Pick up changes made elsewhere: poll while visible, and check on focus / reconnect.
  useEffect(() => {
    if (!ready) return undefined;
    const key = metaRef.current.key;
    let checking = false;

    const check = async () => {
      const meta = metaRef.current;
      if (checking || document.hidden || meta.key !== key || meta.pushing || conflictRef.current) return;
      checking = true;
      try {
        const remoteMeta = await loadWorkspaceMeta(meta.workspaceId);
        if (metaRef.current.key !== key || remoteMeta.revision === meta.baseRevision || meta.pushing) return;
        const wasDirty = meta.dirty;
        await fetchAndReconcile(key);
        if (!wasDirty && !conflictRef.current) callbacksRef.current.onNotice?.("已同步其他设备上的最新修改");
      } catch (error) {
        console.error(error);
      } finally {
        checking = false;
      }
    };

    const timer = window.setInterval(check, POLL_INTERVAL_MS);
    const onVisible = () => {
      if (!document.hidden) check();
    };
    const onOnline = () => {
      check();
      push();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [ready, fetchAndReconcile, push]);

  // 5) When the page is hidden or closed, persist locally and try one last save.
  useEffect(() => {
    const flush = () => {
      const meta = metaRef.current;
      if (!meta.key) return;
      writeCacheNow();
      if (meta.dirty && readyRef.current && !conflictRef.current && !meta.pushing) {
        window.clearTimeout(pushTimerRef.current);
        saveWorkspaceStateOnExit(meta.workspaceId, dataRef.current, meta.baseRevision);
      }
    };
    const onHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, [writeCacheNow]);

  useEffect(() => () => {
    window.clearTimeout(pushTimerRef.current);
    window.clearTimeout(retryTimerRef.current);
    window.clearTimeout(cacheTimerRef.current);
  }, []);

  const markDirty = useCallback(() => {
    const meta = metaRef.current;
    meta.dirty = true;
    meta.editSeq += 1;
  }, []);

  const keepLocal = useCallback(() => {
    const current = conflictRef.current;
    if (!current) return;
    callbacksRef.current.onBackup?.(current.state, "覆盖云端前保存的云端版本");
    const meta = metaRef.current;
    meta.baseRevision = current.revision;
    meta.dirty = true;
    setConflictState(null);
    writeCacheNow();
    window.setTimeout(() => push(), 0);
  }, [push, setConflictState, writeCacheNow]);

  const useCloud = useCallback(() => {
    const current = conflictRef.current;
    if (!current) return;
    callbacksRef.current.onBackup?.(dataRef.current, "使用云端版本前保存的本地版本");
    applyRemote(current.state, current.revision);
    setConflictState(null);
    setStatus("ok");
  }, [applyRemote, setConflictState]);

  // Explicit "restore from cloud": discard local edits (after backing them up).
  const pullLatest = useCallback(async () => {
    const meta = metaRef.current;
    const key = meta.key;
    setStatus("syncing");
    const remote = await loadWorkspaceState(meta.workspaceId);
    if (metaRef.current.key !== key) return false;
    callbacksRef.current.onBackup?.(dataRef.current, "从云端恢复前自动备份");
    applyRemote(remote.state, remote.revision);
    setConflictState(null);
    setStatus("ok");
    return true;
  }, [applyRemote, setConflictState]);

  const retry = useCallback(() => {
    retryCountRef.current = 0;
    if (!readyRef.current) {
      const key = metaRef.current.key;
      fetchAndReconcile(key).then((ok) => {
        if (ok && metaRef.current.key === key) {
          setReadyState(true);
          setInitialLoading(false);
          push();
        }
      });
      return;
    }
    push();
  }, [fetchAndReconcile, push, setReadyState]);

  // Try to push pending edits now (used before logout). Resolves true when nothing is left unsynced.
  const flushNow = useCallback(async () => {
    window.clearTimeout(pushTimerRef.current);
    writeCacheNow();
    const meta = metaRef.current;
    if (!meta.dirty) return true;
    if (!readyRef.current || conflictRef.current) return false;
    await push();
    return !metaRef.current.dirty;
  }, [push, writeCacheNow]);

  return {
    status,
    errorMessage,
    conflict,
    ready,
    initialLoading,
    markDirty,
    keepLocal,
    useCloud,
    pullLatest,
    retry,
    flushNow
  };
}
