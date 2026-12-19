import { useCallback, useEffect, useRef, useState } from "react";
import { defaultData, loadWorkspaceCache, normalizeData, sameContent, saveWorkspaceCache } from "./data.js";
import { getUtf8ByteLength, loadWorkspaceMeta, loadWorkspaceState, saveWorkspaceState, saveWorkspaceStateOnExit } from "./sync.js";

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

  const metaRef = useRef({ key: "", userId: null, workspaceId: null, baseRevision: 0, dirty: false, editSeq: 0, syncEpoch: 0, pushing: false, pushAgain: false });
  const dataRef = useRef(data);
  const readyRef = useRef(false);
  const conflictRef = useRef(null);
  const unmountedRef = useRef(false);
  const pushPromiseRef = useRef(null);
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
    if (unmountedRef.current) return;
    window.clearTimeout(retryTimerRef.current);
    const delay = RETRY_DELAYS_MS[Math.min(retryCountRef.current, RETRY_DELAYS_MS.length - 1)];
    retryCountRef.current += 1;
    retryTimerRef.current = window.setTimeout(fn, delay);
  }, []);

  const push = useCallback(async () => {
    const meta = metaRef.current;
    if (unmountedRef.current || !readyRef.current || conflictRef.current || !meta.dirty || !meta.workspaceId) return;
    if (meta.pushing) {
      meta.pushAgain = true;
      return;
    }

    const key = meta.key;
    const epoch = meta.syncEpoch;
    const savedUserId = meta.userId;
    const savedWorkspaceId = meta.workspaceId;
    const seq = meta.editSeq;
    const snapshot = dataRef.current;
    meta.pushing = true;
    setStatus("syncing");

    const runPromise = (async () => {
      try {
        const result = await saveWorkspaceState(savedWorkspaceId, snapshot, meta.baseRevision);
        retryCountRef.current = 0;
        window.clearTimeout(retryTimerRef.current);
        if (unmountedRef.current || metaRef.current.key !== key) {
          // Workspace switched mid-flight: still mark the previous workspace's cache clean so it isn't stuck dirty
          saveWorkspaceCache(savedUserId, savedWorkspaceId, {
            data: result.merged && result.state ? normalizeData(result.state) : snapshot,
            baseRevision: result.revision,
            dirty: false
          });
          return;
        }
        // Snapshot was externally replaced (e.g. Time Machine restore / pullLatest) while push was in flight
        if (metaRef.current.syncEpoch !== epoch) return;
        if (result.merged && result.state) {
          if (meta.editSeq === seq) {
            applyRemote(result.state, result.revision);
            callbacksRef.current.onNotice?.("已自动合并协作同事的最新修改");
          } else {
            // CRITICAL (BIZ-01): User kept editing while a 3-way merge was in flight.
            // Do NOT advance baseRevision without adopting result.state — keep prior baseRevision and
            // immediately schedule another push so the server cleanly 3-way merges against the new head!
            meta.pushAgain = true;
            writeCacheNow();
          }
        } else {
          meta.baseRevision = result.revision;
          if (meta.editSeq === seq) meta.dirty = false;
          writeCacheNow();
        }
        setErrorMessage("");
        setStatus(meta.dirty ? "pending" : "ok");
      } catch (error) {
        if (unmountedRef.current || metaRef.current.key !== key || metaRef.current.syncEpoch !== epoch) return;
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
              : error?.status >= 500
                ? "服务器暂时开小差，修改已保存在本机，稍后自动重试"
                : "网络异常，修改已保存在本机，稍后自动重试";
        setErrorMessage(message);
        setStatus("error");
        const retryable = !error?.status || error.status === 408 || error.status === 429 || error.status >= 500;
        if (retryable) scheduleRetry(() => push());
      } finally {
        if (pushPromiseRef.current === runPromise) {
          pushPromiseRef.current = null;
        }
        if (metaRef.current.key === key && metaRef.current.syncEpoch === epoch) {
          meta.pushing = false;
          if (!unmountedRef.current && meta.pushAgain) {
            meta.pushAgain = false;
            window.clearTimeout(pushTimerRef.current);
            pushTimerRef.current = window.setTimeout(() => push(), 0);
          }
        }
      }
    })();

    pushPromiseRef.current = runPromise;
    await runPromise;
  }, [applyRemote, scheduleRetry, setConflictState, writeCacheNow]);

  const fetchAndReconcile = useCallback(async (key) => {
    const meta = metaRef.current;
    try {
      const remote = await loadWorkspaceState(meta.workspaceId);
      if (metaRef.current.key !== key) return { ok: false, status: 0 };
      retryCountRef.current = 0;
      reconcile(remote);
      setErrorMessage("");
      return { ok: true, status: 200 };
    } catch (error) {
      if (metaRef.current.key !== key) return { ok: false, status: 0 };
      console.error(error);
      const msg = error?.status === 401
        ? "登录已过期，请重新登录"
        : error?.status >= 500
          ? "服务器暂时不可用，正在使用本机缓存，稍后自动重试"
          : "无法连接服务器，正在使用本机缓存，稍后自动重试";
      setErrorMessage(msg);
      setStatus("error");
      return { ok: false, status: error?.status || 0 };
    }
  }, [reconcile]);

  // 1) Workspace activation: show the local cache immediately, then reconcile with the server.
  useEffect(() => {
    if (!userId || !workspaceId) {
      window.clearTimeout(pushTimerRef.current);
      window.clearTimeout(retryTimerRef.current);
      window.clearTimeout(cacheTimerRef.current);
      pushTimerRef.current = null;
      retryTimerRef.current = null;
      cacheTimerRef.current = null;
      retryCountRef.current = 0;
      metaRef.current = { key: "", userId: null, workspaceId: null, baseRevision: 0, dirty: false, editSeq: 0, syncEpoch: 0, pushing: false, pushAgain: false };
      setReadyState(false);
      setConflictState(null);
      setErrorMessage("");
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
      syncEpoch: 0,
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
      const result = await fetchAndReconcile(key);
      if (cancelled || metaRef.current.key !== key) return;
      if (result.ok) {
        setReadyState(true);
        setInitialLoading(false);
        if (metaRef.current.dirty && !conflictRef.current) push();
      } else if (result.status !== 401) {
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
    return () => window.clearTimeout(cacheTimerRef.current);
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
        if (unmountedRef.current || metaRef.current.key !== key || remoteMeta.revision <= meta.baseRevision || meta.pushing) return;
        const wasDirty = meta.dirty;
        const result = await fetchAndReconcile(key);
        if (result.ok && !wasDirty && !conflictRef.current) {
          callbacksRef.current.onNotice?.("已同步其他设备上的最新修改");
        }
      } catch (error) {
        if (error?.status !== 401) console.error(error);
      } finally {
        checking = false;
      }
    };

    const timer = window.setInterval(check, POLL_INTERVAL_MS);
    const onVisible = () => {
      if (!document.hidden) {
        check();
        // Resume pushing if edits remained pending when tab was backgrounded
        if (metaRef.current.dirty && !metaRef.current.pushing && !conflictRef.current) {
          push();
        }
      }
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

  // 5) On tab hide, run normal push() (keeps baseRevision accurate); on pagehide, use keepalive; warn on beforeunload if unsaved & unsafe.
  useEffect(() => {
    let lastExitSeq = -1;
    const onPageHide = () => {
      const meta = metaRef.current;
      if (!meta.key) return;
      writeCacheNow();
      // Even if visibilitychange just kicked off a non-keepalive push() milliseconds earlier,
      // send the keepalive exit save once per editSeq so closing the tab never drops the last edit.
      if (meta.dirty && readyRef.current && !conflictRef.current && lastExitSeq !== meta.editSeq) {
        const sent = saveWorkspaceStateOnExit(meta.workspaceId, dataRef.current, meta.baseRevision);
        if (sent) {
          lastExitSeq = meta.editSeq;
          window.clearTimeout(pushTimerRef.current);
        }
      }
    };
    const onHidden = () => {
      if (document.visibilityState !== "hidden") return;
      const meta = metaRef.current;
      if (!meta.key) return;
      writeCacheNow();
      if (meta.dirty && readyRef.current && !conflictRef.current && !meta.pushing) {
        window.clearTimeout(pushTimerRef.current);
        push();
      }
    };
    const onBeforeUnload = (event) => {
      const meta = metaRef.current;
      if (!meta.key || !meta.dirty) return;
      const payloadBytes = getUtf8ByteLength(JSON.stringify({ state: dataRef.current, baseRevision: meta.baseRevision }));
      if (conflictRef.current || payloadBytes > 60000 || !navigator.onLine) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [push, writeCacheNow]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      window.clearTimeout(pushTimerRef.current);
      window.clearTimeout(retryTimerRef.current);
      window.clearTimeout(cacheTimerRef.current);
    };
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
    window.clearTimeout(pushTimerRef.current);
    pushTimerRef.current = window.setTimeout(() => push(), 0);
  }, [push, setConflictState, writeCacheNow]);

  const useCloud = useCallback(() => {
    const current = conflictRef.current;
    if (!current) return;
    callbacksRef.current.onBackup?.(dataRef.current, "使用云端版本前保存的本地版本");
    applyRemote(current.state, current.revision);
    setConflictState(null);
    setStatus("ok");
  }, [applyRemote, setConflictState]);

  // Try to push pending edits now (used before logout / workspace switch / external mutations).
  const flushNow = useCallback(async () => {
    window.clearTimeout(pushTimerRef.current);
    writeCacheNow();
    const key = metaRef.current.key;
    if (!key) return true;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const meta = metaRef.current;
      if (meta.key !== key) return false;
      if (!meta.dirty && !meta.pushing) return true;
      if (!readyRef.current || conflictRef.current) return false;
      if (meta.pushing && pushPromiseRef.current) {
        await pushPromiseRef.current;
        continue;
      }
      await push();
    }
    return !metaRef.current.dirty && !metaRef.current.pushing;
  }, [push, writeCacheNow]);

  // Explicit "restore from cloud" or post-mutation refresh:
  // When flushFirst is true, safely pushes any unsaved local debounce edits before pulling cloud state.
  const pullLatest = useCallback(async ({ flushFirst = false } = {}) => {
    const meta = metaRef.current;
    const key = meta.key;
    if (!key || !meta.workspaceId) return false;
    window.clearTimeout(pushTimerRef.current);
    if (flushFirst && meta.dirty && readyRef.current && !conflictRef.current) {
      await flushNow();
      if (metaRef.current.key !== key) return false;
      if (metaRef.current.dirty || conflictRef.current) return false;
    }
    setStatus("syncing");
    try {
      const remote = await loadWorkspaceState(meta.workspaceId);
      if (metaRef.current.key !== key) return false;
      if (!flushFirst && metaRef.current.dirty) {
        callbacksRef.current.onBackup?.(dataRef.current, "从云端恢复前自动备份");
      }
      applyRemote(remote.state, remote.revision);
      setConflictState(null);
      setErrorMessage("");
      setStatus("ok");
      return true;
    } catch (error) {
      if (metaRef.current.key !== key) return false;
      console.error(error);
      setErrorMessage(error?.message || "拉取云端数据失败，请稍后重试");
      setStatus("error");
      return false;
    }
  }, [applyRemote, flushNow, setConflictState]);

  // Apply an already-returned server snapshot (e.g. from Time Machine restore) directly without extra round-trip
  const applyServerSnapshot = useCallback((stateOrSnapshot, revision) => {
    const meta = metaRef.current;
    const nextState = revision === undefined && stateOrSnapshot && typeof stateOrSnapshot === "object" && stateOrSnapshot.state
      ? stateOrSnapshot.state
      : stateOrSnapshot;
    const nextRevision = revision === undefined && stateOrSnapshot && typeof stateOrSnapshot === "object" && stateOrSnapshot.revision !== undefined
      ? stateOrSnapshot.revision
      : revision;
    if (!meta.key || !nextState) return;
    window.clearTimeout(pushTimerRef.current);
    window.clearTimeout(retryTimerRef.current);
    meta.syncEpoch += 1;
    meta.pushing = false;
    meta.pushAgain = false;
    applyRemote(nextState, Number(nextRevision || 0));
    setConflictState(null);
    setErrorMessage("");
    setStatus("ok");
  }, [applyRemote, setConflictState]);

  const retry = useCallback(() => {
    const key = metaRef.current.key;
    if (!key || !metaRef.current.workspaceId) return;
    retryCountRef.current = 0;
    if (!readyRef.current) {
      fetchAndReconcile(key).then((result) => {
        if (!unmountedRef.current && result.ok && metaRef.current.key === key) {
          setReadyState(true);
          setInitialLoading(false);
          push();
        }
      });
      return;
    }
    push();
  }, [fetchAndReconcile, push, setReadyState]);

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
    applyServerSnapshot,
    retry,
    flushNow
  };
}
