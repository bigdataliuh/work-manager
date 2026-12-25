import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { groupUsersByDepartment, rankMentionCandidates } from "../mentions.js";
import {
  archiveKbDocument,
  checkDuplicateKbDocument,
  computeFileSha256,
  createKbFolder,
  deleteKbDocument,
  deleteKbFolder,
  getKbAnalytics,
  getKbDocumentUrl,
  listKbDocuments,
  listKbFolders,
  markKbDocumentReviewed,
  renameKbFolder,
  replaceKbDocumentVersion,
  restoreKbDocument,
  retryKbDocumentIndex,
  searchKbDocuments,
  updateKbDocument,
  uploadKbDocument
} from "../sync.js";
import { Checkbox, CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { KbPreviewModal } from "../components/KbPreviewModal.jsx";
import { EmptyState, Modal } from "../components/UI.jsx";
import { useIsMobile } from "../useIsMobile.js";

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_BATCH_FILES = 20;
const VIEW_MODE_KEY = "wm_kb_view_mode_v1";
const PAGE_SIZE_KEY = "wm_kb_page_size_v1";

const AI_NATIVE_PARSE_EXTS = new Set([
  ".pdf", ".doc", ".docx", ".wps", ".ppt", ".pptx",
  ".txt", ".md", ".markdown", ".html", ".htm", ".xls", ".xlsx",
  ".png", ".jpg", ".jpeg", ".bmp", ".gif"
]);

const FILE_GROUP_OPTIONS = [
  { key: "all", label: "全部格式" },
  { key: "doc", label: "文档" },
  { key: "sheet", label: "表格" },
  { key: "slide", label: "演示" },
  { key: "image", label: "图片" },
  { key: "other", label: "其他" }
];

const SORT_OPTIONS = [
  { value: "updated_desc", label: "按最近更新" },
  { value: "created_desc", label: "按最新上传" },
  { value: "popular_desc", label: "按热度排序" },
  { value: "size_desc", label: "按文件大小" },
  { value: "title_asc", label: "按标题排序" }
];

const PAGE_SIZE_OPTIONS = [
  { value: "20", label: "20 条/页" },
  { value: "50", label: "50 条/页" }
];

function loadSavedViewMode() {
  try {
    const v = window.localStorage.getItem(VIEW_MODE_KEY);
    return v === "card" ? "card" : "table";
  } catch {
    return "table";
  }
}

function loadSavedPageSize() {
  try {
    const v = Number(window.localStorage.getItem(PAGE_SIZE_KEY));
    return v === 50 ? 50 : 20;
  } catch {
    return 20;
  }
}

function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(iso, { compact = false } = {}) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (compact) {
    const nowY = new Date().getFullYear();
    return y === nowY ? `${m}-${day} ${hh}:${mm}` : `${y}-${m}-${day}`;
  }
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

function getExtInfo(fileExt = "", fileName = "") {
  const raw = String(fileExt || "").toLowerCase() || (fileName.includes(".") ? `.${fileName.split(".").pop().toLowerCase()}` : "");
  const label = raw ? raw.replace(/^\./, "").toUpperCase().slice(0, 5) : "FILE";
  if (raw === ".pdf") return { label, tone: "pdf" };
  if ([".doc", ".docx", ".wps", ".txt", ".md", ".markdown", ".html", ".htm"].includes(raw)) return { label, tone: "doc" };
  if ([".xls", ".xlsx", ".csv"].includes(raw)) return { label, tone: "sheet" };
  if ([".ppt", ".pptx"].includes(raw)) return { label, tone: "slide" };
  if ([".png", ".jpg", ".jpeg", ".bmp", ".gif", ".webp"].includes(raw)) return { label, tone: "image" };
  return { label, tone: "other" };
}

function defaultTitleFromFileName(name = "") {
  const clean = String(name || "").trim();
  const dot = clean.lastIndexOf(".");
  return dot > 0 ? clean.slice(0, dot) : clean;
}

function highlightKeywords(text = "", query = "") {
  const raw = String(text || "");
  const terms = String(query || "")
    .trim()
    .split(/[\s,，。；;、/|?？!！()（）《》「」]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 6);
  if (!raw || !terms.length) return raw;
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  const parts = raw.split(re);
  return parts.map((part, idx) => (
    idx % 2 === 1 ? <mark key={idx} className="kb-search-mark">{part}</mark> : <React.Fragment key={idx}>{part}</React.Fragment>
  ));
}

function splitTags(tagsStr) {
  return String(tagsStr || "")
    .split(/[,，、;；\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function getFileIndexHint(file) {
  if (!file) return null;
  const name = String(file.name || "");
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
  if (AI_NATIVE_PARSE_EXTS.has(ext)) {
    return {
      native: true,
      text: "支持 AI 全文解析：上传后 AI 助手可直接阅读文档全文并引用出处回答"
    };
  }
  return {
    native: false,
    text: "原件将完整保存供团队下载；同时按标题、简介与标签生成索引卡片，方便 AI 助手快速定位推荐"
  };
}

function buildPageNumbers(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push("...");
  for (let p = start; p <= end; p += 1) pages.push(p);
  if (end < total - 1) pages.push("...");
  pages.push(total);
  return pages;
}

function buildFolderSelectOptions(folders = []) {
  const byParent = new Map();
  for (const f of folders) {
    const key = f.parentId ? Number(f.parentId) : 0;
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(f);
  }
  const out = [{ value: "", label: "不放子目录（根目录 / 未归类）" }];
  for (const root of (byParent.get(0) || [])) {
    out.push({ value: String(root.id), label: root.name });
    for (const child of (byParent.get(root.id) || [])) {
      out.push({ value: String(child.id), label: `${root.name} / ${child.name}` });
    }
  }
  return out;
}

function KbIndexStatusBadge({ doc, onRetry, retrying }) {
  if (doc.isArchived) {
    return (
      <span className="kb-status-pill muted" data-tooltip="已归档文档不参与 AI 检索，原件仍可查阅下载">
        <Icon.Archive size={11} /> 已归档
      </span>
    );
  }
  const status = doc.indexStatus || "pending";
  // Silent when ready — only surface transitional or failure states so the list stays clean
  if (status === "ready") {
    return null;
  }
  if (status === "pending" || status === "parsing" || status === "indexing") {
    const label = status === "indexing" ? "写入索引中…" : "AI 解析中…";
    return (
      <span className="kb-status-pill working" data-tooltip="系统正在异步解析文档并建立 AI 检索索引，通常需要 15~60 秒">
        <span className="kb-dot-pulse" />
        {label}
      </span>
    );
  }
  if (status === "unconfigured") {
    return (
      <span className="kb-status-pill muted" data-tooltip="文件已安全存储并支持关键词搜索；管理员在设置中心启用 AI 知识库引擎后即可支持全文问答">
        原件已存
      </span>
    );
  }
  return (
    <span className="kb-status-pill failed" data-tooltip={doc.indexError || "AI 解析失败"}>
      <Icon.Alert size={11} />
      解析失败
      {doc.canManage ? (
        <button
          type="button"
          className="kb-retry-link"
          disabled={retrying}
          onClick={(e) => {
            e.stopPropagation();
            onRetry?.(doc);
          }}
        >
          {retrying ? "重试中…" : "重试"}
        </button>
      ) : null}
    </span>
  );
}

function KbVisibilityBadge({ doc, compact = false }) {
  if (doc.scopeType === "company") {
    return (
      <span className="kb-scope-pill company" data-tooltip={doc.majorDepartmentName ? `公司知识库 · ${doc.majorDepartmentName}` : "全员公开"}>
        <Icon.Globe size={11} />
        {compact ? "全员公开" : (doc.majorDepartmentName ? `全员 · ${doc.majorDepartmentName}` : "全员公开")}
      </span>
    );
  }
  if (doc.scopeType === "department") {
    return (
      <span className="kb-scope-pill department">
        <Icon.Building size={11} /> {doc.majorDepartmentName ? `${doc.majorDepartmentName}` : "本部门"}
      </span>
    );
  }
  if (doc.scopeType === "custom") {
    const deptNames = (doc.sharedDepartments || []).map((d) => d.name);
    const userNames = (doc.sharedUsers || []).map((u) => u.displayName);
    const summaryParts = [];
    if (deptNames.length) summaryParts.push(deptNames.slice(0, 2).join("、") + (deptNames.length > 2 ? ` 等${deptNames.length}部门` : ""));
    if (userNames.length) summaryParts.push(userNames.slice(0, 2).join("、") + (userNames.length > 2 ? ` 等${userNames.length}人` : ""));
    const fullTip = [
      deptNames.length ? `共享部门：${deptNames.join("、")}` : "",
      userNames.length ? `共享同事：${userNames.join("、")}` : ""
    ].filter(Boolean).join(" | ");
    return (
      <span className="kb-scope-pill custom" data-tooltip={fullTip || "自定义共享"}>
        <Icon.Share2 size={11} /> {compact ? "定向共享" : `定向共享${summaryParts.length ? ` · ${summaryParts.join(" / ")}` : ""}`}
      </span>
    );
  }
  return (
    <span className="kb-scope-pill personal">
      <Icon.Lock size={11} /> 仅自己
    </span>
  );
}

// ---- Upload / Edit & ACL Modal ----

function KbDocModal({
  open,
  mode, // "upload" | "edit"
  initialDoc = null,
  defaultScope = "company",
  defaultMajorDeptId = null,
  defaultFolderId = null,
  currentUser,
  isSuperAdmin,
  majorDepartments = [],
  actorMajorDeptId = null,
  mentionUsers = [],
  onClose,
  onSaved,
  onToast
}) {
  const [fileItems, setFileItems] = useState([]);
  const [dragActive, setDragActive] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [scopeType, setScopeType] = useState("personal");
  const [majorDeptId, setMajorDeptId] = useState("");
  const [folderId, setFolderId] = useState("");
  const [availableFolders, setAvailableFolders] = useState([]);
  const [selectedDeptIds, setSelectedDeptIds] = useState([]);
  const [selectedUserIds, setSelectedUserIds] = useState([]);
  const [userFilter, setUserFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [overwriteProgress, setOverwriteProgress] = useState(null);
  const fileInputRef = useRef(null);
  const dupCheckSeqRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    setDragActive(false);
    setUserFilter("");
    setBusy(false);
    setOverwriteProgress(null);
    dupCheckSeqRef.current += 1;
    if (mode === "edit" && initialDoc) {
      setFileItems([]);
      setTitle(initialDoc.title || "");
      setDescription(initialDoc.description || "");
      setTags(initialDoc.tags || "");
      setScopeType(initialDoc.scopeType || "personal");
      setMajorDeptId(initialDoc.majorDepartmentId ? String(initialDoc.majorDepartmentId) : "");
      setFolderId(initialDoc.folderId ? String(initialDoc.folderId) : "");
      setSelectedDeptIds((initialDoc.sharedDepartments || []).map((d) => Number(d.id)));
      setSelectedUserIds((initialDoc.sharedUsers || []).map((u) => Number(u.id)));
    } else {
      const preferredScope = defaultScope === "shared" ? "custom" : (defaultScope || "company");
      const canUseDept = Boolean(actorMajorDeptId || (isSuperAdmin && majorDepartments.length));
      const initialScope = preferredScope === "department" && !canUseDept ? "personal" : preferredScope;
      const numericDefaultDept = defaultMajorDeptId && defaultMajorDeptId !== "unassigned" ? Number(defaultMajorDeptId) : null;
      const initialDept = numericDefaultDept
        || actorMajorDeptId
        || (initialScope === "department" && isSuperAdmin && majorDepartments[0] ? majorDepartments[0].id : null);
      const numericDefaultFolder = defaultFolderId && defaultFolderId !== "unfiled" ? Number(defaultFolderId) : null;
      setFileItems([]);
      setTitle("");
      setDescription("");
      setTags("");
      setScopeType(initialScope);
      setMajorDeptId(initialDept ? String(initialDept) : "");
      setFolderId(numericDefaultFolder ? String(numericDefaultFolder) : "");
      setSelectedDeptIds([]);
      setSelectedUserIds([]);
    }
  }, [open, mode, initialDoc, defaultScope, defaultMajorDeptId, defaultFolderId, actorMajorDeptId, isSuperAdmin, majorDepartments]);

  // Dynamically load folders for the currently chosen scopeType + majorDeptId inside modal
  useEffect(() => {
    if (!open) return undefined;
    let canceled = false;
    if (!["company", "department", "personal"].includes(scopeType)) {
      setAvailableFolders([]);
      return undefined;
    }
    const targetDept = scopeType === "personal" ? null : (Number(majorDeptId || 0) || null);
    if (scopeType !== "personal" && !targetDept) {
      setAvailableFolders([]);
      return undefined;
    }
    listKbFolders({ scope: scopeType, majorDepartmentId: targetDept })
      .then((list) => {
        if (canceled) return;
        const filtered = scopeType === "company"
          ? list.filter((f) => Number(f.majorDepartmentId) === Number(targetDept))
          : list;
        setAvailableFolders(filtered);
        setFolderId((prev) => (prev && filtered.some((f) => String(f.id) === String(prev)) ? prev : ""));
      })
      .catch(() => {
        if (!canceled) setAvailableFolders([]);
      });
    return () => {
      canceled = true;
    };
  }, [open, scopeType, majorDeptId]);

  const ownMajorDept = useMemo(
    () => majorDepartments.find((d) => Number(d.id) === Number(actorMajorDeptId)) || null,
    [majorDepartments, actorMajorDeptId]
  );

  const canSelectDeptScope = Boolean(actorMajorDeptId || (isSuperAdmin && majorDepartments.length > 0));

  const selectableUsers = useMemo(
    () => (mentionUsers || []).filter((u) => Number(u.id) !== Number(currentUser?.id)),
    [mentionUsers, currentUser?.id]
  );

  const filteredUsers = useMemo(() => {
    if (!userFilter.trim()) return selectableUsers;
    return rankMentionCandidates(selectableUsers, {
      query: userFilter,
      currentDeptId: currentUser?.departmentId
    });
  }, [selectableUsers, userFilter, currentUser?.departmentId]);

  const groupedUsers = useMemo(
    () => groupUsersByDepartment(filteredUsers, currentUser?.departmentId),
    [filteredUsers, currentUser?.departmentId]
  );

  const userById = useMemo(
    () => new Map(selectableUsers.map((u) => [Number(u.id), u])),
    [selectableUsers]
  );

  function runDuplicateCheckForItems(newItems) {
    const seq = ++dupCheckSeqRef.current;
    for (const item of newItems) {
      computeFileSha256(item.file)
        .then((sha256) => {
          if (!sha256 || dupCheckSeqRef.current !== seq) return null;
          return checkDuplicateKbDocument({ sha256, fileName: item.file.name });
        })
        .then((res) => {
          if (!res || dupCheckSeqRef.current !== seq) return;
          const dups = Array.isArray(res.duplicates) ? res.duplicates : [];
          if (!dups.length) return;
          setFileItems((prev) => prev.map((entry) => (
            entry.uid === item.uid ? { ...entry, duplicates: dups } : entry
          )));
        })
        .catch(() => {});
    }
  }

  function handlePickFiles(rawFileList, { append = false } = {}) {
    const picked = Array.from(rawFileList || []).filter(Boolean);
    if (!picked.length) return;
    const valid = [];
    let skippedEmpty = 0;
    let skippedLarge = 0;
    for (const f of picked) {
      if (f.size <= 0) {
        skippedEmpty += 1;
        continue;
      }
      if (f.size > MAX_UPLOAD_BYTES) {
        skippedLarge += 1;
        continue;
      }
      valid.push(f);
    }
    if (skippedEmpty) onToast?.(`已忽略 ${skippedEmpty} 个空文件`, "warning");
    if (skippedLarge) onToast?.(`已忽略 ${skippedLarge} 个超过 50 MB 的文件`, "warning");
    if (!valid.length) return;

    const existingCount = append ? fileItems.length : 0;
    const remaining = Math.max(0, MAX_BATCH_FILES - existingCount);
    if (remaining <= 0) {
      onToast?.(`单次批量上传最多支持 ${MAX_BATCH_FILES} 份文件`, "warning");
      return;
    }
    if (valid.length > remaining) {
      onToast?.(`单次最多上传 ${MAX_BATCH_FILES} 份文件，已截取前 ${remaining} 份`, "warning");
    }

    const created = valid.slice(0, remaining).map((f) => ({
      uid: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      file: f,
      title: defaultTitleFromFileName(f.name),
      status: "ready",
      progress: 0,
      loaded: 0,
      total: f.size,
      error: "",
      duplicates: []
    }));

    const nextList = append ? [...fileItems, ...created] : created;
    setFileItems(nextList);
    if (nextList.length === 1) {
      setTitle((prev) => (append && prev.trim() ? prev : nextList[0].title));
    }
    runDuplicateCheckForItems(created);
  }

  function removeFileItem(uid) {
    setFileItems((prev) => {
      const next = prev.filter((it) => it.uid !== uid);
      if (next.length === 1) {
        setTitle(next[0].title);
      }
      return next;
    });
  }

  function updateFileItemTitle(uid, nextTitle) {
    setFileItems((prev) => prev.map((it) => (it.uid === uid ? { ...it, title: nextTitle } : it)));
  }

  async function handleOverwriteDuplicate(targetDoc, fileObj) {
    if (busy || !targetDoc || !fileObj) return;
    setBusy(true);
    setOverwriteProgress({ percent: 0, loaded: 0, total: fileObj.size });
    try {
      const updated = await replaceKbDocumentVersion(
        targetDoc.id,
        fileObj,
        {
          fileName: fileObj.name,
          mimeType: fileObj.type || "application/octet-stream",
          title: title.trim() || targetDoc.title,
          description: description.trim() || targetDoc.description,
          tags: tags.trim() || targetDoc.tags
        },
        {
          onProgress: (p) => setOverwriteProgress(p)
        }
      );
      onToast?.(`已直接覆盖《${targetDoc.title}》至 v${updated.versionNo}，AI 索引同步更新中`);
      onSaved?.();
      onClose?.();
    } catch (err) {
      onToast?.(err?.message || "覆盖更新失败", "error");
    } finally {
      setBusy(false);
      setOverwriteProgress(null);
    }
  }

  function handleScopeSwitch(nextScope) {
    setScopeType(nextScope);
    setFolderId("");
    if (nextScope === "department" && !isSuperAdmin && actorMajorDeptId) {
      setMajorDeptId(String(actorMajorDeptId));
    } else if ((nextScope === "department" || nextScope === "company") && !majorDeptId) {
      const fallback = actorMajorDeptId || (majorDepartments[0]?.id || "");
      setMajorDeptId(fallback ? String(fallback) : "");
    }
  }

  function toggleDeptId(id) {
    const num = Number(id);
    setSelectedDeptIds((prev) => (prev.includes(num) ? prev.filter((x) => x !== num) : [...prev, num]));
  }

  function toggleUserId(id) {
    const num = Number(id);
    setSelectedUserIds((prev) => (prev.includes(num) ? prev.filter((x) => x !== num) : [...prev, num]));
  }

  async function handleSubmit(event) {
    event?.preventDefault();
    if (busy) return;
    const isBatch = mode === "upload" && fileItems.length > 1;
    if (mode === "upload" && fileItems.length === 0) {
      onToast?.("请先选择要上传的文件", "warning");
      return;
    }
    const cleanTitle = title.trim();
    if (!isBatch && !cleanTitle) {
      onToast?.("请填写文档标题", "warning");
      return;
    }
    if (scopeType === "department" && !majorDeptId && !actorMajorDeptId) {
      onToast?.("当前账号未归属部门，请选择其他可见范围", "warning");
      return;
    }
    if (scopeType === "custom" && selectedDeptIds.length === 0 && selectedUserIds.length === 0) {
      onToast?.("自定义共享请至少选择一个部门或一位同事", "warning");
      return;
    }

    setBusy(true);
    try {
      const resolvedMajorDept = scopeType === "company"
        ? (majorDeptId ? Number(majorDeptId) : null)
        : scopeType === "department"
          ? Number(majorDeptId || actorMajorDeptId || 0) || null
          : null;
      const resolvedFolderId = ["company", "department", "personal"].includes(scopeType) && folderId
        ? Number(folderId)
        : null;

      const basePayload = {
        description: description.trim(),
        tags: tags.trim(),
        scopeType,
        majorDepartmentId: resolvedMajorDept,
        folderId: resolvedFolderId,
        sharedDepartmentIds: scopeType === "custom" ? selectedDeptIds : [],
        sharedUserIds: scopeType === "custom" ? selectedUserIds : []
      };

      if (mode === "edit") {
        const updated = await updateKbDocument(initialDoc.id, { ...basePayload, title: cleanTitle });
        onToast?.(
          updated?.visibilityRevokedForActor
            ? "权限已更新（当前文档对你本人不再可见，已从列表移出）"
            : "知识库文档信息、目录与权限已更新（即时生效）"
        );
        onSaved?.();
        onClose?.();
        return;
      }

      if (!isBatch) {
        const item = fileItems[0];
        setFileItems((prev) => prev.map((it) => (it.uid === item.uid ? { ...it, status: "uploading", progress: 0, error: "" } : it)));
        await uploadKbDocument(
          item.file,
          {
            ...basePayload,
            title: cleanTitle,
            fileName: item.file.name,
            mimeType: item.file.type || "application/octet-stream"
          },
          {
            onProgress: (p) => {
              setFileItems((prev) => prev.map((it) => (
                it.uid === item.uid ? { ...it, progress: p.percent, loaded: p.loaded, total: p.total } : it
              )));
            }
          }
        );
        onToast?.("文件已上传至知识库，正在后台同步 AI 解析");
        onSaved?.();
        onClose?.();
        return;
      }

      // Batch upload mode: concurrency = 2 to stay gentle on bandwidth & server memory
      const pendingItems = fileItems.filter((it) => it.status !== "done");
      if (!pendingItems.length) {
        onSaved?.();
        onClose?.();
        return;
      }
      let okCount = 0;
      let failCount = 0;
      let cursor = 0;

      const worker = async () => {
        while (cursor < pendingItems.length) {
          const idx = cursor;
          cursor += 1;
          const item = pendingItems[idx];
          setFileItems((prev) => prev.map((it) => (
            it.uid === item.uid ? { ...it, status: "uploading", progress: 0, error: "" } : it
          )));
          try {
            await uploadKbDocument(
              item.file,
              {
                ...basePayload,
                title: (item.title || defaultTitleFromFileName(item.file.name)).trim().slice(0, 200),
                fileName: item.file.name,
                mimeType: item.file.type || "application/octet-stream"
              },
              {
                onProgress: (p) => {
                  setFileItems((prev) => prev.map((it) => (
                    it.uid === item.uid ? { ...it, progress: p.percent, loaded: p.loaded, total: p.total } : it
                  )));
                }
              }
            );
            okCount += 1;
            setFileItems((prev) => prev.map((it) => (
              it.uid === item.uid ? { ...it, status: "done", progress: 100, error: "" } : it
            )));
          } catch (err) {
            failCount += 1;
            setFileItems((prev) => prev.map((it) => (
              it.uid === item.uid ? { ...it, status: "error", error: err?.message || "上传失败" } : it
            )));
          }
        }
      };

      await Promise.all([worker(), worker()]);
      onSaved?.();
      if (failCount === 0) {
        onToast?.(`已批量上传 ${okCount} 份知识文档，正在后台同步 AI 解析`);
        onClose?.();
      } else {
        onToast?.(`批量上传完成：成功 ${okCount} 份，失败 ${failCount} 份（可直接点「重试失败项」）`, "warning");
      }
    } catch (err) {
      if (mode === "upload" && fileItems.length === 1) {
        setFileItems((prev) => prev.map((it, i) => (i === 0 ? { ...it, status: "error", error: err?.message || "上传失败" } : it)));
      }
      onToast?.(err?.message || (mode === "upload" ? "上传失败" : "更新失败"), "error");
    } finally {
      setBusy(false);
    }
  }

  const isBatchMode = mode === "upload" && fileItems.length > 1;
  const singleItem = fileItems.length === 1 ? fileItems[0] : null;
  const singleFile = singleItem?.file || null;
  const fileHint = getFileIndexHint(singleFile);
  const failedBatchCount = fileItems.filter((it) => it.status === "error").length;
  const pendingBatchCount = fileItems.filter((it) => it.status !== "done").length;
  const folderOptions = useMemo(() => buildFolderSelectOptions(availableFolders), [availableFolders]);

  const scopeOptions = [
    {
      key: "company",
      title: "全员公开",
      desc: "归入公司知识库（按部门分文件夹），全员可查阅、AI 可问答",
      icon: <Icon.Globe size={16} />
    },
    {
      key: "department",
      title: "部门公开",
      desc: ownMajorDept
        ? `归入「${ownMajorDept.name}知识库」，本部门及下属团队可见`
        : (isSuperAdmin ? "选择归属的部门知识库，仅该部门全员可见" : "当前账号暂未分配部门"),
      icon: <Icon.Building size={16} />,
      disabled: !canSelectDeptScope
    },
    {
      key: "personal",
      title: "个人私密",
      desc: "归入个人知识库，严格仅你本人可见（管理员亦不可看）",
      icon: <Icon.Lock size={16} />
    },
    {
      key: "custom",
      title: "自定义共享",
      desc: "精确指定可查看的部门或同事，灵活跨部门定向共享",
      icon: <Icon.Share2 size={16} />
    }
  ];

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      title={mode === "upload" ? (isBatchMode ? `批量上传知识（${fileItems.length} 份）` : "上传知识到知识库") : "编辑文档、目录与权限"}
      subtitle={mode === "upload"
        ? `支持单份或一次拖入最多 ${MAX_BATCH_FILES} 份文件（单个最大 50 MB），上传后可随时调整目录或权限`
        : `原文件：${initialDoc?.fileName || ""}（v${initialDoc?.versionNo || 1} · ${formatFileSize(initialDoc?.fileSize)}）`}
      width={650}
      footer={(
        <>
          <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            目录与权限变更即时生效，AI 助手严格按权限检索
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>取消</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || (mode === "upload" && pendingBatchCount === 0) || (!isBatchMode && !title.trim())}
              onClick={handleSubmit}
            >
              {busy
                ? (mode === "upload" ? "上传中…" : "保存中…")
                : mode === "edit"
                  ? "保存更改"
                  : isBatchMode
                    ? (failedBatchCount > 0 ? `重试失败项 (${failedBatchCount})` : `开始批量上传 (${pendingBatchCount} 份)`)
                    : "确认上传"}
            </button>
          </div>
        </>
      )}
    >
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {mode === "upload" ? (
          <div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                const picked = e.target.files;
                if (picked?.length) handlePickFiles(picked, { append: fileItems.length > 0 });
                e.target.value = "";
              }}
            />
            <div
              className={`kb-dropzone ${dragActive ? "active" : ""} ${fileItems.length ? "has-file" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => { if (!busy) fileInputRef.current?.click(); }}
              onKeyDown={(e) => {
                if (!busy && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!busy) setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                if (busy) return;
                const dropped = e.dataTransfer?.files;
                if (dropped?.length) handlePickFiles(dropped, { append: fileItems.length > 0 });
              }}
            >
              {singleItem ? (
                <div className="kb-dropzone-file">
                  <div className={`kb-ext-badge ${getExtInfo("", singleFile.name).tone}`}>
                    {getExtInfo("", singleFile.name).label}
                  </div>
                  <div style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {singleFile.name}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>
                      {formatFileSize(singleFile.size)} · 点击或继续拖入更多文件可自动切换批量上传
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      setFileItems([]);
                    }}
                  >
                    重选
                  </button>
                </div>
              ) : isBatchMode ? (
                <div className="kb-dropzone-batch-bar">
                  <Icon.Upload size={15} style={{ color: "var(--accent)" }} />
                  <span>已选择 <strong>{fileItems.length}</strong> 份文件 · 点击或拖入继续添加（上限 {MAX_BATCH_FILES} 份）</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      setFileItems([]);
                    }}
                  >
                    清空
                  </button>
                </div>
              ) : (
                <div className="kb-dropzone-empty">
                  <Icon.Upload size={22} style={{ color: "var(--accent)" }} />
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>点击选择文件，或将单份 / 多份文件拖放到此处</div>
                  <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                    不限格式（PDF / Word / Excel / PPT / 图片 / 压缩包 / 设计稿等，支持批量上传，单文件上限 50 MB）
                  </div>
                </div>
              )}
            </div>

            {/* Single-file upload real-time progress bar */}
            {singleItem && (singleItem.status === "uploading" || overwriteProgress) ? (
              <div className="kb-upload-progress">
                <div className="kb-upload-progress-bar">
                  <div
                    className="kb-upload-progress-fill"
                    style={{ width: `${(overwriteProgress || singleItem).progress ?? (overwriteProgress?.percent || 0)}%` }}
                  />
                </div>
                <div className="kb-upload-progress-meta tabular">
                  <span>{overwriteProgress ? "正在覆盖更新版本…" : "正在上传原件…"}</span>
                  <span>
                    {overwriteProgress
                      ? `${overwriteProgress.percent}% (${formatFileSize(overwriteProgress.loaded)} / ${formatFileSize(overwriteProgress.total)})`
                      : `${singleItem.progress}% (${formatFileSize(singleItem.loaded)} / ${formatFileSize(singleItem.total)})`}
                  </span>
                </div>
              </div>
            ) : null}

            {/* Single-file SHA-256 duplicate warning with 1-click version overwrite */}
            {singleItem && singleItem.duplicates?.length > 0 ? (
              <div className="kb-dup-banner">
                <Icon.Alert size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>
                    检测到库内已有完全相同的原件：《{singleItem.duplicates[0].title}》
                  </div>
                  <div style={{ fontSize: 11.5, marginTop: 2, opacity: 0.9 }}>
                    归属：{singleItem.duplicates[0].scopeLabel} · 当前 v{singleItem.duplicates[0].versionNo} · 上传人：{singleItem.duplicates[0].ownerName}
                  </div>
                </div>
                {singleItem.duplicates[0].canManage ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={busy}
                    onClick={() => handleOverwriteDuplicate(singleItem.duplicates[0], singleFile)}
                  >
                    直接覆盖为新版
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* Batch queue list */}
            {isBatchMode ? (
              <div className="kb-batch-list">
                {fileItems.map((item) => {
                  const ext = getExtInfo("", item.file.name);
                  return (
                    <div key={item.uid} className={`kb-batch-item is-${item.status}`}>
                      <div className={`kb-ext-badge sm ${ext.tone}`}>{ext.label}</div>
                      <div className="kb-batch-item-main">
                        <div className="kb-batch-item-top">
                          <input
                            className="kb-batch-title-input"
                            value={item.title}
                            maxLength={200}
                            disabled={busy || item.status === "done"}
                            onChange={(e) => updateFileItemTitle(item.uid, e.target.value)}
                            aria-label={`文档标题 ${item.file.name}`}
                          />
                          <span className="kb-batch-size tabular">{formatFileSize(item.file.size)}</span>
                          <span className={`kb-batch-state is-${item.status} tabular`}>
                            {item.status === "done"
                              ? "已入库"
                              : item.status === "uploading"
                                ? `${item.progress}%`
                                : item.status === "error"
                                  ? "失败"
                                  : "待上传"}
                          </span>
                          {!busy && item.status !== "done" ? (
                            <button
                              type="button"
                              className="kb-batch-remove"
                              aria-label={`移除 ${item.file.name}`}
                              onClick={() => removeFileItem(item.uid)}
                            >
                              <Icon.X size={12} />
                            </button>
                          ) : null}
                        </div>
                        {item.status === "uploading" ? (
                          <div className="kb-upload-progress-bar compact">
                            <div className="kb-upload-progress-fill" style={{ width: `${item.progress}%` }} />
                          </div>
                        ) : null}
                        {item.duplicates?.length > 0 && item.status !== "done" ? (
                          <div className="kb-batch-dup-tip">
                            提示：与库内《{item.duplicates[0].title}》原件内容相同
                          </div>
                        ) : null}
                        {item.error ? <div className="kb-batch-err-tip">{item.error}</div> : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {!isBatchMode && fileHint ? (
              <div className={`kb-file-hint ${fileHint.native ? "native" : "meta"}`}>
                <Icon.Sparkles size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{fileHint.text}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {!isBatchMode ? (
          <div className="field" style={{ marginBottom: 0 }}>
            <label className="field-label" htmlFor="kb-doc-title">文档标题 *</label>
            <input
              id="kb-doc-title"
              className="field-input"
              value={title}
              maxLength={200}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：2026 年差旅费报销制度（财务部修订版）"
            />
          </div>
        ) : null}

        <div className="field" style={{ marginBottom: 0 }}>
          <label className="field-label" htmlFor="kb-doc-desc">
            {isBatchMode ? "统一说明 / 备注（选填，将应用于本次所有文档）" : "内容摘要 / 适用说明（选填）"}
          </label>
          <textarea
            id="kb-doc-desc"
            className="field-textarea"
            rows={2}
            maxLength={1000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="简要说明适用场景、版本号或核心要点；对于设计稿/压缩包/视频等附件尤为重要…"
          />
        </div>

        <div className="field" style={{ marginBottom: 0 }}>
          <label className="field-label" htmlFor="kb-doc-tags">关键词标签（选填，逗号或空格分隔）</label>
          <input
            id="kb-doc-tags"
            className="field-input"
            value={tags}
            maxLength={300}
            onChange={(e) => setTags(e.target.value)}
            placeholder="如：报销, 财务制度, 差旅标准"
          />
        </div>

        <div className="field" style={{ marginBottom: 0 }}>
          <div className="field-label">可见范围与权限定义 *</div>
          <div className="kb-scope-grid">
            {scopeOptions.map((opt) => (
              <button
                key={opt.key}
                type="button"
                disabled={opt.disabled}
                className={`kb-scope-card ${scopeType === opt.key ? "active" : ""}`}
                onClick={() => handleScopeSwitch(opt.key)}
              >
                <div className="kb-scope-card-head">
                  {opt.icon}
                  <span>{opt.title}</span>
                </div>
                <div className="kb-scope-card-desc">{opt.desc}</div>
              </button>
            ))}
          </div>
        </div>

        {/* Company Scope: Major Department Folder + optional Sub-folder */}
        {scopeType === "company" ? (
          <div className="field-row" style={{ marginBottom: 0 }}>
            <div className="field" style={{ marginBottom: 0 }}>
              <label className="field-label" htmlFor="kb-company-dept-select">归属部门文件夹</label>
              <CustomSelect
                id="kb-company-dept-select"
                value={majorDeptId}
                onChange={(val) => {
                  setMajorDeptId(val);
                  setFolderId("");
                }}
                options={[
                  { value: "", label: "通用 / 不分部门" },
                  ...majorDepartments.map((d) => ({ value: String(d.id), label: d.name }))
                ]}
                ariaLabel="选择公司知识库部门文件夹"
              />
            </div>
            {availableFolders.length > 0 ? (
              <div className="field" style={{ marginBottom: 0 }}>
                <label className="field-label" htmlFor="kb-company-sub-select">子目录（选填）</label>
                <CustomSelect
                  id="kb-company-sub-select"
                  value={folderId}
                  onChange={setFolderId}
                  options={folderOptions}
                  ariaLabel="选择子目录"
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Department Scope: Major Dept (super-admin) + Dept Custom Folder */}
        {scopeType === "department" ? (
          <div className="field-row" style={{ marginBottom: 0 }}>
            {isSuperAdmin && majorDepartments.length > 0 ? (
              <div className="field" style={{ marginBottom: 0 }}>
                <label className="field-label" htmlFor="kb-major-dept-select">归属部门知识库</label>
                <CustomSelect
                  id="kb-major-dept-select"
                  value={majorDeptId}
                  onChange={(val) => {
                    setMajorDeptId(val);
                    setFolderId("");
                  }}
                  options={majorDepartments.map((d) => ({
                    value: String(d.id),
                    label: d.name,
                    sub: d.subDeptNames?.length ? `含 ${d.subDeptNames.join("、")}` : undefined
                  }))}
                  ariaLabel="选择归属部门"
                />
              </div>
            ) : null}
            {availableFolders.length > 0 ? (
              <div className="field" style={{ marginBottom: 0 }}>
                <label className="field-label" htmlFor="kb-dept-folder-select">存放目录（选填）</label>
                <CustomSelect
                  id="kb-dept-folder-select"
                  value={folderId}
                  onChange={setFolderId}
                  options={folderOptions}
                  ariaLabel="选择目录"
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Personal Scope: Personal Custom Folder */}
        {scopeType === "personal" && availableFolders.length > 0 ? (
          <div className="field" style={{ marginBottom: 0 }}>
            <label className="field-label" htmlFor="kb-personal-folder-select">存放目录（选填）</label>
            <CustomSelect
              id="kb-personal-folder-select"
              value={folderId}
              onChange={setFolderId}
              options={folderOptions}
              ariaLabel="选择目录"
            />
          </div>
        ) : null}

        {scopeType === "custom" ? (
          <div className="kb-acl-box">
            <div className="kb-acl-section">
              <div className="kb-acl-title">
                <Icon.Building size={13} /> 指定可见部门（已选 {selectedDeptIds.length} 个）
              </div>
              <div className="kb-acl-dept-chips">
                {majorDepartments.map((dept) => {
                  const checked = selectedDeptIds.includes(Number(dept.id));
                  return (
                    <button
                      key={dept.id}
                      type="button"
                      className={`kb-acl-chip ${checked ? "active" : ""}`}
                      onClick={() => toggleDeptId(dept.id)}
                    >
                      <Checkbox checked={checked} readOnly ariaLabel={dept.name} />
                      <span>{dept.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="kb-acl-section">
              <div className="kb-acl-title" style={{ justifyContent: "space-between" }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <Icon.Users size={13} /> 指定可见同事（已选 {selectedUserIds.length} 人）
                </span>
                {selectedUserIds.length > 0 ? (
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => setSelectedUserIds([])}>
                    清空已选
                  </button>
                ) : null}
              </div>

              {selectedUserIds.length > 0 ? (
                <div className="kb-selected-users">
                  {selectedUserIds.map((uid) => {
                    const u = userById.get(uid);
                    return (
                      <span key={uid} className="kb-selected-user-tag">
                        {u?.displayName || u?.username || `成员#${uid}`}
                        <button type="button" aria-label="移除" onClick={() => toggleUserId(uid)}>
                          <Icon.X size={11} />
                        </button>
                      </span>
                    );
                  })}
                </div>
              ) : null}

              <div className="search-box" style={{ width: "100%", marginBottom: 8 }}>
                <Icon.Search size={13} className="search-box-icon" />
                <input
                  value={userFilter}
                  onChange={(e) => setUserFilter(e.target.value)}
                  placeholder="搜索同事姓名、部门或职位…"
                  style={{ width: "100%" }}
                />
                {userFilter ? (
                  <button type="button" className="search-box-clear" aria-label="清空" onClick={() => setUserFilter("")}>
                    <Icon.X size={12} />
                  </button>
                ) : null}
              </div>

              <div className="kb-acl-user-list">
                {!groupedUsers.length ? (
                  <div style={{ padding: "14px 8px", textAlign: "center", fontSize: 12, color: "var(--ink-muted)" }}>
                    没有匹配的同事
                  </div>
                ) : groupedUsers.map((group) => (
                  <div key={group.key} className="kb-acl-user-group">
                    <div className="kb-acl-group-name">{group.name}</div>
                    <div className="kb-acl-user-grid">
                      {group.users.map((u) => {
                        const checked = selectedUserIds.includes(Number(u.id));
                        return (
                          <button
                            key={u.id}
                            type="button"
                            className={`kb-acl-user-item ${checked ? "active" : ""}`}
                            onClick={() => toggleUserId(u.id)}
                          >
                            <Checkbox checked={checked} readOnly ariaLabel={u.displayName || u.username} />
                            <span className="kb-acl-user-name">{u.displayName || u.username}</span>
                            {u.jobTitle ? <span className="kb-acl-user-title">{u.jobTitle}</span> : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

// ---- Upload New Version (In-Place Replace) Modal ----

function KbVersionModal({ open, doc, onClose, onSaved, onToast }) {
  const [file, setFile] = useState(null);
  const [dragActive, setDragActive] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const inputRef = useRef(null);

  useEffect(() => {
    if (!open || !doc) return;
    setFile(null);
    setDragActive(false);
    setTitle(doc.title || "");
    setDescription(doc.description || "");
    setBusy(false);
    setProgress(null);
  }, [open, doc]);

  function pick(picked) {
    if (!picked) return;
    if (picked.size <= 0) {
      onToast?.("所选文件为空，请重新选择", "warning");
      return;
    }
    if (picked.size > MAX_UPLOAD_BYTES) {
      onToast?.("单个文件不能超过 50 MB", "warning");
      return;
    }
    setFile(picked);
  }

  async function handleSubmit(event) {
    event?.preventDefault();
    if (!doc || !file || busy) return;
    setBusy(true);
    setProgress({ percent: 0, loaded: 0, total: file.size });
    try {
      const updated = await replaceKbDocumentVersion(
        doc.id,
        file,
        {
          fileName: file.name,
          mimeType: file.type || "application/octet-stream",
          title: title.trim() || doc.title,
          description: description.trim()
        },
        { onProgress: (p) => setProgress(p) }
      );
      onToast?.(`已更新至 v${updated.versionNo}，旧版 AI 索引将自动清理并重新解析`);
      onSaved?.();
      onClose?.();
    } catch (err) {
      onToast?.(err?.message || "上传新版本失败", "error");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  if (!doc) return null;
  const nextVer = (doc.versionNo || 1) + 1;

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      title={`上传新版本（v${doc.versionNo || 1} → v${nextVer}）`}
      subtitle={`原地覆盖「${doc.title}」：完整保留现有目录与可见权限，自动移除旧版 AI 切片防干扰`}
      width={540}
      footer={(
        <>
          <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            原件与 AI 索引将自动切换为新版
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>取消</button>
            <button type="button" className="btn btn-primary" disabled={busy || !file} onClick={handleSubmit}>
              {busy ? "上传替换中…" : `确认发布 v${nextVer}`}
            </button>
          </div>
        </>
      )}
    >
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 13 }}>
        <input
          ref={inputRef}
          type="file"
          style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) pick(f);
            e.target.value = "";
          }}
        />
        <div
          className={`kb-dropzone ${dragActive ? "active" : ""} ${file ? "has-file" : ""}`}
          role="button"
          tabIndex={0}
          onClick={() => inputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            const f = e.dataTransfer?.files?.[0];
            if (f) pick(f);
          }}
        >
          {file ? (
            <div className="kb-dropzone-file">
              <div className={`kb-ext-badge ${getExtInfo("", file.name).tone}`}>{getExtInfo("", file.name).label}</div>
              <div style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
                <div style={{ fontWeight: 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{file.name}</div>
                <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>{formatFileSize(file.size)} · 将替换原文件 {doc.fileName}</div>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={(e) => { e.stopPropagation(); setFile(null); }}>重选</button>
            </div>
          ) : (
            <div className="kb-dropzone-empty">
              <Icon.Upload size={20} style={{ color: "var(--accent)" }} />
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>选择或拖拽新版文件覆盖旧版</div>
              <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>当前版本：v{doc.versionNo || 1} · {doc.fileName}（{formatFileSize(doc.fileSize)}）</div>
            </div>
          )}
        </div>

        {progress ? (
          <div className="kb-upload-progress">
            <div className="kb-upload-progress-bar">
              <div className="kb-upload-progress-fill" style={{ width: `${progress.percent}%` }} />
            </div>
            <div className="kb-upload-progress-meta tabular">
              <span>正在上传新版本…</span>
              <span>{progress.percent}% ({formatFileSize(progress.loaded)} / {formatFileSize(progress.total)})</span>
            </div>
          </div>
        ) : null}

        <div className="field" style={{ marginBottom: 0 }}>
          <label className="field-label" htmlFor="kb-ver-title">文档标题（可按需更新）</label>
          <input id="kb-ver-title" className="field-input" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        </div>

        <div className="field" style={{ marginBottom: 0 }}>
          <label className="field-label" htmlFor="kb-ver-desc">版本说明 / 摘要（选填）</label>
          <textarea
            id="kb-ver-desc"
            className="field-textarea"
            rows={2}
            maxLength={1000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="例如：更新 2026 Q2 差旅住宿上限标准…"
          />
        </div>
      </form>
    </Modal>
  );
}

// ---- Folder Create / Rename Modal ----

function KbFolderModal({ open, state, rootFolders = [], onClose, onSaved, onToast }) {
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !state) return;
    setName(state.mode === "rename" ? (state.folder?.name || "") : "");
    setParentId(state.parentId ? String(state.parentId) : "");
    setBusy(false);
  }, [open, state]);

  async function handleSubmit(event) {
    event?.preventDefault();
    if (busy || !state) return;
    const clean = name.trim();
    if (!clean) {
      onToast?.("请输入目录名称", "warning");
      return;
    }
    setBusy(true);
    try {
      if (state.mode === "rename") {
        const renamed = await renameKbFolder(state.folder.id, clean);
        onToast?.("目录名称已更新");
        onSaved?.(renamed);
      } else {
        const created = await createKbFolder({
          scopeType: state.scopeType,
          majorDepartmentId: state.majorDepartmentId ?? null,
          parentId: state.scopeType === "company" ? null : (parentId ? Number(parentId) : null),
          name: clean
        });
        onToast?.(`已新建目录「${clean}」`);
        onSaved?.(created);
      }
      onClose?.();
    } catch (err) {
      onToast?.(err?.message || "操作失败", "error");
    } finally {
      setBusy(false);
    }
  }

  if (!state) return null;
  const isRename = state.mode === "rename";
  const allowParentSelect = !isRename && state.scopeType !== "company" && rootFolders.length > 0;

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      title={isRename ? "重命名目录" : (state.title || "新建目录")}
      subtitle={state.subtitle || ""}
      width={420}
      footer={(
        <>
          <span />
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>取消</button>
            <button type="button" className="btn btn-primary" disabled={busy || !name.trim()} onClick={handleSubmit}>
              {busy ? "保存中…" : (isRename ? "保存名称" : "创建目录")}
            </button>
          </div>
        </>
      )}
    >
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="field" style={{ marginBottom: 0 }}>
          <label className="field-label" htmlFor="kb-folder-name">目录名称 *</label>
          <input
            id="kb-folder-name"
            className="field-input"
            autoFocus
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：报销制度 / 合同模板 / 客户方案"
          />
        </div>
        {allowParentSelect ? (
          <div className="field" style={{ marginBottom: 0 }}>
            <label className="field-label" htmlFor="kb-folder-parent">上级目录（选填，最多两级）</label>
            <CustomSelect
              id="kb-folder-parent"
              value={parentId}
              onChange={setParentId}
              options={[
                { value: "", label: "作为一级目录" },
                ...rootFolders.map((f) => ({ value: String(f.id), label: f.name }))
              ]}
              ariaLabel="选择上级目录"
            />
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

// ---- Main Knowledge Base View ----

export function KnowledgeView({
  currentUser,
  isSuperAdmin = false,
  mentionUsers = [],
  onAskAi,
  onOpenKbSettings,
  onAskConfirm,
  onToast
}) {
  const [scope, setScope] = useState("company"); // "company" | "department" | "personal" | "shared"
  const [showArchived, setShowArchived] = useState(false);

  // Directory filters
  const [companyDeptFilter, setCompanyDeptFilter] = useState(null); // number | "unassigned" | null
  const [deptTierDeptId, setDeptTierDeptId] = useState(null); // number | null (for super-admin switching dept KB)
  const [sharedDeptFilter, setSharedDeptFilter] = useState(null); // number | null
  const [selectedFolderId, setSelectedFolderId] = useState(null); // number | "unfiled" | null
  const [expandedNodes, setExpandedNodes] = useState(() => new Set());

  // List filters, sorting, view mode, pagination
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [searchMode, setSearchMode] = useState("filter"); // "filter" | "fulltext"
  const [fulltextLoading, setFulltextLoading] = useState(false);
  const [fulltextResult, setFulltextResult] = useState(null); // { query, hits, matchedFiles, ragEnabled }
  const [fileGroup, setFileGroup] = useState("all");
  const [onlyMine, setOnlyMine] = useState(false);
  const [onlyNeedsReview, setOnlyNeedsReview] = useState(false);
  const [showAnalytics, setShowAnalytics] = useState(false);
  const [analytics, setAnalytics] = useState(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const isMobile = useIsMobile(768);
  const [mobileDirOpen, setMobileDirOpen] = useState(false);
  const [mobileViewMode, setMobileViewMode] = useState(null);
  const [sortBy, setSortBy] = useState("updated_desc");
  const [viewMode, setViewMode] = useState(loadSavedViewMode);
  const effectiveViewMode = isMobile ? (mobileViewMode || "card") : viewMode;
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(loadSavedPageSize);

  // Server data
  const [loading, setLoading] = useState(true);
  const [ragReady, setRagReady] = useState(true);
  const [actorMajorDeptId, setActorMajorDeptId] = useState(null);
  const [majorDepartments, setMajorDepartments] = useState([]);
  const [folders, setFolders] = useState([]);
  const [folderCounts, setFolderCounts] = useState({ unfiled: 0, byFolderId: {} });
  const [counts, setCounts] = useState({
    company: 0,
    department: 0,
    personal: 0,
    shared: 0,
    myUploads: 0,
    archived: 0,
    needsReview: 0,
    companyByMajorDept: {},
    companyUnassigned: 0,
    byMajorDept: {},
    sharedByMajorDept: {}
  });
  const [pagination, setPagination] = useState({ page: 1, pageSize: 20, total: 0, totalPages: 1 });
  const [documents, setDocuments] = useState([]);
  const [retryingIds, setRetryingIds] = useState(() => new Set());
  const [openMenu, setOpenMenu] = useState(null); // { doc, top, right, dropUp }

  // Modals
  const [docModal, setDocModal] = useState({ open: false, mode: "upload", doc: null });
  const [versionModalDoc, setVersionModalDoc] = useState(null);
  const [folderModal, setFolderModal] = useState({ open: false, state: null });
  const [previewDoc, setPreviewDoc] = useState(null);

  const reqSeqRef = useRef(0);

  useEffect(() => {
    if (searchMode !== "filter") return undefined;
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query.trim());
      setPage(1);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [query, searchMode]);

  // Close row dropdown menu on outside click, Escape, scroll, or resize
  useEffect(() => {
    if (!openMenu) return undefined;
    function close() {
      setOpenMenu(null);
    }
    function onKey(e) {
      if (e.key === "Escape") setOpenMenu(null);
    }
    document.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [openMenu]);

  const effectiveMajorDeptId = useMemo(() => {
    if (showArchived) return null;
    if (scope === "company") return companyDeptFilter;
    if (scope === "department") {
      if (isSuperAdmin) return deptTierDeptId;
      return actorMajorDeptId || deptTierDeptId || null;
    }
    if (scope === "shared") return sharedDeptFilter;
    return null;
  }, [showArchived, scope, companyDeptFilter, isSuperAdmin, deptTierDeptId, actorMajorDeptId, sharedDeptFilter]);

  const loadDocuments = useCallback(async ({ silent = false } = {}) => {
    const seq = ++reqSeqRef.current;
    if (!silent) setLoading(true);
    try {
      const res = await listKbDocuments({
        scope: showArchived ? "all" : scope,
        majorDepartmentId: effectiveMajorDeptId,
        folderId: showArchived ? null : selectedFolderId,
        query: searchMode === "filter" ? debouncedQuery : "",
        fileGroup,
        onlyMine,
        onlyNeedsReview: showArchived ? false : onlyNeedsReview,
        archived: showArchived,
        sortBy,
        page,
        pageSize
      });
      if (reqSeqRef.current !== seq) return;
      setRagReady(Boolean(res?.ragReady));
      setActorMajorDeptId(res?.actorMajorDeptId ?? null);
      setMajorDepartments(Array.isArray(res?.majorDepartments) ? res.majorDepartments : []);
      setFolders(Array.isArray(res?.folders) ? res.folders : []);
      setFolderCounts(res?.folderCounts || { unfiled: 0, byFolderId: {} });
      setCounts(res?.counts || {
        company: 0, department: 0, personal: 0, shared: 0, myUploads: 0, archived: 0, needsReview: 0,
        companyByMajorDept: {}, companyUnassigned: 0, byMajorDept: {}, sharedByMajorDept: {}
      });
      setPagination(res?.pagination || { page: 1, pageSize, total: 0, totalPages: 1 });
      setDocuments(Array.isArray(res?.documents) ? res.documents : []);
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      if (!silent) onToast?.(err?.message || "加载知识库失败", "error");
    } finally {
      if (reqSeqRef.current === seq && !silent) setLoading(false);
    }
  }, [showArchived, scope, effectiveMajorDeptId, selectedFolderId, searchMode, debouncedQuery, fileGroup, onlyMine, onlyNeedsReview, sortBy, page, pageSize, onToast]);

  const loadAnalytics = useCallback(async () => {
    setAnalyticsLoading(true);
    try {
      const data = await getKbAnalytics();
      setAnalytics(data || null);
    } catch (err) {
      onToast?.(err?.message || "加载知识库运营统计失败", "error");
    } finally {
      setAnalyticsLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    if (showAnalytics) loadAnalytics();
  }, [showAnalytics, loadAnalytics]);

  async function runFulltextSearch(rawQuery = query) {
    const clean = String(rawQuery || "").trim();
    if (!clean) {
      setFulltextResult(null);
      return;
    }
    setFulltextLoading(true);
    try {
      const deptParam = effectiveMajorDeptId && effectiveMajorDeptId !== "unassigned" ? Number(effectiveMajorDeptId) : null;
      const res = await searchKbDocuments({
        query: clean,
        scope: showArchived ? "all" : scope,
        departmentId: deptParam,
        topK: 8
      });
      setFulltextResult({
        query: clean,
        hits: Array.isArray(res?.hits) ? res.hits : [],
        matchedFiles: Array.isArray(res?.matchedFiles) ? res.matchedFiles : [],
        ragEnabled: Boolean(res?.ragEnabled),
        totalAccessibleDocs: Number(res?.totalAccessibleDocs || 0)
      });
    } catch (err) {
      onToast?.(err?.message || "全文智能检索失败", "error");
    } finally {
      setFulltextLoading(false);
    }
  }

  function handleAskAiPinnedDoc(doc) {
    if (!doc) return;
    const docId = Number(doc.id || doc.documentId || 0);
    if (!docId) return;
    onAskAi?.("", {
      autoSend: false,
      newChat: true,
      kbDoc: {
        id: docId,
        title: doc.title || doc.fileName || "文档",
        fileName: doc.fileName || "",
        scopeLabel: doc.scopeLabel || "",
        versionNo: doc.versionNo || 1
      }
    });
  }

  async function handleMarkReviewed(doc) {
    try {
      await markKbDocumentReviewed(doc.id);
      onToast?.(`已确认《${doc.title}》仍为现行有效版本`);
      await loadDocuments({ silent: true });
      if (showAnalytics) loadAnalytics();
    } catch (err) {
      onToast?.(err?.message || "复审标记失败", "error");
    }
  }

  useEffect(() => {
    loadDocuments();
  }, [loadDocuments]);

  // Auto-poll every 5s while any visible doc is still being parsed/indexed by Bailian
  const hasIndexingDocs = useMemo(
    () => documents.some((d) => !d.isArchived && ["pending", "parsing", "indexing"].includes(d.indexStatus)),
    [documents]
  );

  useEffect(() => {
    if (!hasIndexingDocs) return undefined;
    const timer = window.setInterval(() => {
      loadDocuments({ silent: true });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [hasIndexingDocs, loadDocuments]);

  function handleChangeViewMode(mode) {
    if (isMobile) {
      setMobileViewMode(mode);
      return;
    }
    setViewMode(mode);
    try { window.localStorage.setItem(VIEW_MODE_KEY, mode); } catch { /* ignore */ }
  }

  function handleChangePageSize(val) {
    const nextSize = Number(val) === 50 ? 50 : 20;
    setPageSize(nextSize);
    setPage(1);
    try { window.localStorage.setItem(PAGE_SIZE_KEY, String(nextSize)); } catch { /* ignore */ }
  }

  function handleSwitchTier(nextScope) {
    setShowArchived(false);
    setScope(nextScope);
    setSelectedFolderId(null);
    setCompanyDeptFilter(null);
    setSharedDeptFilter(null);
    setFulltextResult(null);
    setPage(1);
  }

  function toggleExpand(key) {
    setExpandedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function ensureExpanded(key) {
    setExpandedNodes((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }

  const activeMajorDept = useMemo(() => {
    if (effectiveMajorDeptId && effectiveMajorDeptId !== "unassigned") {
      return majorDepartments.find((d) => Number(d.id) === Number(effectiveMajorDeptId)) || null;
    }
    return null;
  }, [majorDepartments, effectiveMajorDeptId]);

  const activeFolder = useMemo(() => {
    if (!selectedFolderId || selectedFolderId === "unfiled") return null;
    return folders.find((f) => Number(f.id) === Number(selectedFolderId)) || null;
  }, [folders, selectedFolderId]);

  // Structured folder maps for sidebar rendering
  const companyFoldersByDept = useMemo(() => {
    const map = new Map();
    if (scope !== "company") return map;
    for (const f of folders) {
      const did = Number(f.majorDepartmentId || 0);
      if (!did) continue;
      if (!map.has(did)) map.set(did, []);
      map.get(did).push(f);
    }
    return map;
  }, [scope, folders]);

  const rootCustomFolders = useMemo(
    () => folders.filter((f) => !f.parentId),
    [folders]
  );

  const childFoldersByParent = useMemo(() => {
    const map = new Map();
    for (const f of folders) {
      if (!f.parentId) continue;
      const pid = Number(f.parentId);
      if (!map.has(pid)) map.set(pid, []);
      map.get(pid).push(f);
    }
    return map;
  }, [folders]);

  const canCreateFolderInCurrentTree = useMemo(() => {
    if (showArchived) return false;
    if (scope === "personal") return true;
    if (scope === "department") {
      const targetDept = isSuperAdmin ? deptTierDeptId : actorMajorDeptId;
      return Boolean(targetDept);
    }
    return false;
  }, [showArchived, scope, isSuperAdmin, deptTierDeptId, actorMajorDeptId]);

  async function handleRetryIndex(doc) {
    setRetryingIds((prev) => new Set(prev).add(doc.id));
    try {
      await retryKbDocumentIndex(doc.id);
      onToast?.(`已重新提交「${doc.title}」进行 AI 解析入库`);
      await loadDocuments({ silent: true });
    } catch (err) {
      onToast?.(err?.message || "重新解析失败", "error");
    } finally {
      setRetryingIds((prev) => {
        const next = new Set(prev);
        next.delete(doc.id);
        return next;
      });
    }
  }

  function handleArchiveDoc(doc) {
    onAskConfirm?.({
      title: `归档过期文档「${doc.title}」？`,
      message: "归档后将自动移出 AI 检索索引（避免旧内容干扰 AI 回答），原文件仍会保留在「已归档文档」中随时可下载或恢复。",
      confirmLabel: "确认归档",
      confirmTone: "primary",
      onConfirm: async () => {
        try {
          await archiveKbDocument(doc.id);
          onToast?.("已归档并从 AI 检索索引移除（原件已保留）");
          await loadDocuments({ silent: true });
        } catch (err) {
          onToast?.(err?.message || "归档失败", "error");
        }
      }
    });
  }

  async function handleRestoreDoc(doc) {
    try {
      await restoreKbDocument(doc.id);
      onToast?.(`已恢复「${doc.title}」并重新提交 AI 索引解析`);
      await loadDocuments({ silent: true });
    } catch (err) {
      onToast?.(err?.message || "恢复失败", "error");
    }
  }

  function handleDeleteDoc(doc) {
    onAskConfirm?.({
      title: `彻底删除文档「${doc.title}」？`,
      message: "原文件与对应的 AI 检索索引将一并永久删除，不可恢复。如果只是版本过期，建议优先使用「上传新版本」或「归档」。",
      confirmLabel: "彻底删除",
      confirmTone: "danger",
      onConfirm: async () => {
        try {
          await deleteKbDocument(doc.id);
          onToast?.("已彻底删除该知识库文档", "warning");
          await loadDocuments({ silent: true });
        } catch (err) {
          onToast?.(err?.message || "删除文档失败", "error");
        }
      }
    });
  }

  function handleDeleteFolder(folder) {
    onAskConfirm?.({
      title: `删除目录「${folder.name}」？`,
      message: "删除目录不会删除其中的任何文档，目录内的文档会自动移回上一级或「未归类」。",
      confirmLabel: "确认删除目录",
      confirmTone: "danger",
      onConfirm: async () => {
        try {
          await deleteKbFolder(folder.id);
          if (Number(selectedFolderId) === Number(folder.id)) setSelectedFolderId(null);
          onToast?.(`已删除目录「${folder.name}」，原有文档已安全保留`);
          await loadDocuments({ silent: true });
        } catch (err) {
          onToast?.(err?.message || "删除目录失败", "error");
        }
      }
    });
  }

  function handleAskAiGeneral() {
    if (scope === "company") {
      const suffix = activeMajorDept ? `（${activeMajorDept.name}）` : "";
      onAskAi?.(`请帮我在【公司知识库${suffix}】里检索一下：`, { autoSend: false, newChat: true });
    } else if (scope === "department") {
      const deptName = activeMajorDept?.name || "本部门";
      onAskAi?.(`请帮我在【${deptName}知识库】里检索一下：`, { autoSend: false, newChat: true });
    } else if (scope === "personal") {
      onAskAi?.("请帮我在我的【个人知识库】里检索一下：", { autoSend: false, newChat: true });
    } else {
      onAskAi?.("请帮我在共享给我的知识库文档里检索一下：", { autoSend: false, newChat: true });
    }
  }

  const tierTabs = [
    { key: "company", label: "公司知识库", sub: "按部门分类 · 全员公开", count: counts.company || 0, icon: <Icon.Globe size={15} /> },
    { key: "department", label: "部门知识库", sub: "各部门自建目录 · 部门共享", count: counts.department || 0, icon: <Icon.Building size={15} /> },
    { key: "personal", label: "个人知识库", sub: "个人私密与自定义分享", count: counts.personal || 0, icon: <Icon.Lock size={15} /> },
    { key: "shared", label: "共享给我", sub: "同事或部门定向共享", count: counts.shared || 0, icon: <Icon.Share2 size={15} /> }
  ];

  // Current heading breadcrumb inside right pane
  const currentBreadcrumb = useMemo(() => {
    if (showArchived) return "已归档文档（历史留存 · 不参与 AI 问答）";
    const tierLabel = { company: "公司知识库", department: "部门知识库", personal: "个人知识库", shared: "共享给我" }[scope] || "知识库";
    const parts = [tierLabel];
    if (scope === "company") {
      if (companyDeptFilter === "unassigned") parts.push("未归属部门");
      else if (activeMajorDept) parts.push(activeMajorDept.name);
      if (activeFolder) parts.push(activeFolder.name);
    } else if (scope === "department") {
      if (activeMajorDept) parts.push(activeMajorDept.name);
      else if (isSuperAdmin) parts.push("全部部门");
      if (selectedFolderId === "unfiled") parts.push("未归类文档");
      else if (activeFolder) parts.push(activeFolder.name);
    } else if (scope === "personal") {
      if (selectedFolderId === "unfiled") parts.push("未归类文档");
      else if (activeFolder) parts.push(activeFolder.name);
    } else if (scope === "shared" && activeMajorDept) {
      parts.push(`来自 ${activeMajorDept.name}`);
    }
    return parts.join(" / ");
  }, [showArchived, scope, companyDeptFilter, activeMajorDept, activeFolder, selectedFolderId, isSuperAdmin]);

  const pageNumbers = useMemo(
    () => buildPageNumbers(pagination.page, pagination.totalPages),
    [pagination.page, pagination.totalPages]
  );

  const hasActiveFilters = Boolean((searchMode === "filter" && debouncedQuery) || fileGroup !== "all" || onlyMine || onlyNeedsReview);

  return (
    <div className="stage-scroll">
      <div className="stage-container kb-stage">
        {/* Top 3-Tier + Shared Tabs */}
        <div className="kb-tier-grid" role="tablist" aria-label="知识库层级">
          {tierTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={!showArchived && scope === t.key}
              className={`kb-tier-card ${!showArchived && scope === t.key ? "active" : ""}`}
              onClick={() => handleSwitchTier(t.key)}
            >
              <div className="kb-tier-top">
                <span className="kb-tier-icon">{t.icon}</span>
                <span className="kb-tier-label">{t.label}</span>
                <span className="kb-tier-count tabular">{t.count}</span>
              </div>
              <div className="kb-tier-sub">{t.sub}</div>
            </button>
          ))}
        </div>

        {/* Unconfigured Bailian Notice */}
        {!ragReady ? (
          <div className="kb-notice-banner">
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <Icon.Sparkles size={15} style={{ color: "var(--accent)", flexShrink: 0 }} />
              <span>
                当前已支持任意格式文件存储、在线预览下载与关键词检索；{isSuperAdmin
                  ? "完成「AI 知识库引擎」配置后，全员即可通过 AI 助手直接全文问答。"
                  : "管理员完成 AI 知识库引擎接入后，AI 助手将自动支持全文智能问答。"}
              </span>
            </div>
            {isSuperAdmin && onOpenKbSettings ? (
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenKbSettings}>
                前往配置
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 2-Column Split: Left Directory Tree + Right Document Stage */}
        <div className="kb-split-layout">
          {/* Left Light Directory Tree Sidebar (collapsible on mobile) */}
          {(!isMobile || mobileDirOpen) ? (
          <aside className="card kb-dir-sidebar" aria-label="知识库目录树">
            <div className="kb-dir-head">
              <div className="kb-dir-head-title">
                <Icon.Folder size={14} style={{ color: "var(--accent)" }} />
                <span>
                  {scope === "shared" ? "共享来源" : "目录"}
                </span>
              </div>
              {canCreateFolderInCurrentTree ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  data-tooltip="新建目录"
                  onClick={() => setFolderModal({
                    open: true,
                    state: {
                      mode: "create",
                      scopeType: scope,
                      majorDepartmentId: scope === "department" ? (isSuperAdmin ? deptTierDeptId : actorMajorDeptId) : null,
                      parentId: null,
                      title: "新建目录",
                      subtitle: scope === "department" && activeMajorDept ? `归属：${activeMajorDept.name}知识库` : ""
                    }
                  })}
                >
                  <Icon.FolderPlus size={13} /> 新建
                </button>
              ) : null}
            </div>

            {/* Super-Admin Department Switcher inside Department KB */}
            {scope === "department" && isSuperAdmin && majorDepartments.length > 0 ? (
              <div style={{ padding: "8px 10px 4px" }}>
                <CustomSelect
                  variant="sm"
                  value={deptTierDeptId ? String(deptTierDeptId) : ""}
                  onChange={(val) => {
                    setShowArchived(false);
                    setDeptTierDeptId(val ? Number(val) : null);
                    setSelectedFolderId(null);
                    setPage(1);
                  }}
                  options={[
                    { value: "", label: `全部部门 (${counts.department || 0})` },
                    ...majorDepartments.map((d) => ({
                      value: String(d.id),
                      label: `${d.name} (${counts.byMajorDept?.[d.id] || 0})`
                    }))
                  ]}
                  ariaLabel="切换部门知识库"
                />
              </div>
            ) : null}

            {/* Regular user own major dept badge in Department KB */}
            {scope === "department" && !isSuperAdmin && activeMajorDept ? (
              <div className="kb-dir-dept-caption">
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>{activeMajorDept.name}</div>
                {activeMajorDept.subDeptNames?.length ? (
                  <div style={{ fontSize: 11, color: "var(--ink-muted)", marginTop: 2 }}>
                    含：{activeMajorDept.subDeptNames.join("、")}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="kb-dir-body">
              {/* COMPANY KB TREE: Major Departments as Folders + Optional Subfolders */}
              {scope === "company" ? (
                <>
                  <button
                    type="button"
                    className={`kb-tree-node ${!showArchived && !companyDeptFilter && !selectedFolderId ? "active" : ""}`}
                    onClick={() => {
                      setShowArchived(false);
                      setCompanyDeptFilter(null);
                      setSelectedFolderId(null);
                      setPage(1);
                    }}
                  >
                    <Icon.Globe size={14} className="kb-tree-icon" />
                    <span className="kb-tree-name">全部公司文档</span>
                    <span className="kb-tree-count tabular">{counts.company || 0}</span>
                  </button>

                  {majorDepartments.map((dept) => {
                    const subFolders = companyFoldersByDept.get(dept.id) || [];
                    const expandKey = `co:${dept.id}`;
                    const isExpanded = expandedNodes.has(expandKey);
                    const isDeptActive = !showArchived && Number(companyDeptFilter) === Number(dept.id) && !selectedFolderId;
                    const canAddSub = isSuperAdmin || (actorMajorDeptId && Number(actorMajorDeptId) === Number(dept.id));
                    const deptCnt = counts.companyByMajorDept?.[dept.id] || 0;

                    return (
                      <div key={dept.id} className="kb-tree-group">
                        <div className={`kb-tree-node ${isDeptActive ? "active" : ""}`}>
                          {subFolders.length > 0 ? (
                            <button
                              type="button"
                              className="kb-tree-caret"
                              data-tooltip={isExpanded ? "收起子目录" : "展开子目录"}
                              aria-label={isExpanded ? "收起子目录" : "展开子目录"}
                              aria-expanded={isExpanded}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleExpand(expandKey);
                              }}
                            >
                              {isExpanded ? <Icon.ChevronDown size={13} /> : <Icon.ChevronRight size={13} />}
                            </button>
                          ) : (
                            <span className="kb-tree-caret-spacer" />
                          )}
                          <button
                            type="button"
                            className="kb-tree-main-btn"
                            onClick={() => {
                              setShowArchived(false);
                              setCompanyDeptFilter(dept.id);
                              setSelectedFolderId(null);
                              setPage(1);
                              if (subFolders.length > 0) ensureExpanded(expandKey);
                            }}
                          >
                            <Icon.Folder size={14} className="kb-tree-icon" />
                            <span className="kb-tree-name" data-tooltip={dept.name}>{dept.name}</span>
                          </button>
                          {canAddSub ? (
                            <button
                              type="button"
                              className="kb-tree-hover-btn"
                              data-tooltip={`在「${dept.name}」下新建子目录`}
                              aria-label={`在 ${dept.name} 下新建子目录`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setFolderModal({
                                  open: true,
                                  state: {
                                    mode: "create",
                                    scopeType: "company",
                                    majorDepartmentId: dept.id,
                                    parentId: null,
                                    title: `在「${dept.name}」下新建子目录`,
                                    subtitle: "用于细分该部门在公司知识库中的公开资料"
                                  }
                                });
                              }}
                            >
                              <Icon.Plus size={12} />
                            </button>
                          ) : null}
                          <span className="kb-tree-count tabular">{deptCnt}</span>
                        </div>

                        {isExpanded && subFolders.length > 0 ? (
                          <div className="kb-tree-children">
                            {subFolders.map((sf) => {
                              const isSubActive = !showArchived && Number(selectedFolderId) === Number(sf.id);
                              return (
                                <div key={sf.id} className={`kb-tree-node sub ${isSubActive ? "active" : ""}`}>
                                  <button
                                    type="button"
                                    className="kb-tree-main-btn"
                                    onClick={() => {
                                      setShowArchived(false);
                                      setCompanyDeptFilter(dept.id);
                                      setSelectedFolderId(sf.id);
                                      setPage(1);
                                    }}
                                  >
                                    <Icon.Folder size={13} className="kb-tree-icon" />
                                    <span className="kb-tree-name" data-tooltip={sf.name}>{sf.name}</span>
                                  </button>
                                  {sf.canManage ? (
                                    <div className="kb-tree-hover-actions">
                                      <button
                                        type="button"
                                        className="kb-tree-hover-btn"
                                        data-tooltip="重命名目录"
                                        aria-label={`重命名目录 ${sf.name}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setFolderModal({ open: true, state: { mode: "rename", folder: sf } });
                                        }}
                                      >
                                        <Icon.Edit size={11} />
                                      </button>
                                      <button
                                        type="button"
                                        className="kb-tree-hover-btn danger"
                                        data-tooltip="删除目录"
                                        aria-label={`删除目录 ${sf.name}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleDeleteFolder(sf);
                                        }}
                                      >
                                        <Icon.Trash size={11} />
                                      </button>
                                    </div>
                                  ) : null}
                                  <span className="kb-tree-count tabular">{sf.docCount || 0}</span>
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}

                  {(counts.companyUnassigned || 0) > 0 ? (
                    <button
                      type="button"
                      className={`kb-tree-node ${!showArchived && companyDeptFilter === "unassigned" ? "active" : ""}`}
                      onClick={() => {
                        setShowArchived(false);
                        setCompanyDeptFilter("unassigned");
                        setSelectedFolderId(null);
                        setPage(1);
                      }}
                    >
                      <span className="kb-tree-caret-spacer" />
                      <Icon.Inbox size={14} className="kb-tree-icon" />
                      <span className="kb-tree-name">通用 / 未分部门</span>
                      <span className="kb-tree-count tabular">{counts.companyUnassigned}</span>
                    </button>
                  ) : null}
                </>
              ) : null}

              {/* DEPARTMENT & PERSONAL KB TREE: User/Dept Custom 2-Level Folders */}
              {(scope === "department" || scope === "personal") ? (
                <>
                  <button
                    type="button"
                    className={`kb-tree-node ${!showArchived && !selectedFolderId ? "active" : ""}`}
                    onClick={() => {
                      setShowArchived(false);
                      setSelectedFolderId(null);
                      setPage(1);
                    }}
                  >
                    <Icon.Folder size={14} className="kb-tree-icon" />
                    <span className="kb-tree-name">全部文档</span>
                    <span className="kb-tree-count tabular">
                      {scope === "personal"
                        ? (counts.personal || 0)
                        : (activeMajorDept ? (counts.byMajorDept?.[activeMajorDept.id] || 0) : (counts.department || 0))}
                    </span>
                  </button>

                  {rootCustomFolders.map((folder) => {
                    const children = childFoldersByParent.get(folder.id) || [];
                    const expandKey = `f:${folder.id}`;
                    const isExpanded = expandedNodes.has(expandKey);
                    const isActive = !showArchived && Number(selectedFolderId) === Number(folder.id);

                    return (
                      <div key={folder.id} className="kb-tree-group">
                        <div className={`kb-tree-node ${isActive ? "active" : ""}`}>
                          {children.length > 0 ? (
                            <button
                              type="button"
                              className="kb-tree-caret"
                              data-tooltip={isExpanded ? "收起子目录" : "展开子目录"}
                              aria-label={isExpanded ? "收起子目录" : "展开子目录"}
                              aria-expanded={isExpanded}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleExpand(expandKey);
                              }}
                            >
                              {isExpanded ? <Icon.ChevronDown size={13} /> : <Icon.ChevronRight size={13} />}
                            </button>
                          ) : (
                            <span className="kb-tree-caret-spacer" />
                          )}
                          <button
                            type="button"
                            className="kb-tree-main-btn"
                            onClick={() => {
                              setShowArchived(false);
                              setSelectedFolderId(folder.id);
                              setPage(1);
                              if (children.length > 0) ensureExpanded(expandKey);
                            }}
                          >
                            <Icon.Folder size={14} className="kb-tree-icon" />
                            <span className="kb-tree-name" data-tooltip={folder.name}>{folder.name}</span>
                          </button>
                          <div className="kb-tree-hover-actions">
                            {canCreateFolderInCurrentTree ? (
                              <button
                                type="button"
                                className="kb-tree-hover-btn"
                                data-tooltip="新建二级子目录"
                                aria-label={`在 ${folder.name} 下新建子目录`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setFolderModal({
                                    open: true,
                                    state: {
                                      mode: "create",
                                      scopeType: scope,
                                      majorDepartmentId: scope === "department" ? folder.majorDepartmentId : null,
                                      parentId: folder.id,
                                      title: `在「${folder.name}」下新建子目录`
                                    }
                                  });
                                }}
                              >
                                <Icon.Plus size={11} />
                              </button>
                            ) : null}
                            {folder.canManage ? (
                              <>
                                <button
                                  type="button"
                                  className="kb-tree-hover-btn"
                                  data-tooltip="重命名目录"
                                  aria-label={`重命名目录 ${folder.name}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setFolderModal({ open: true, state: { mode: "rename", folder } });
                                  }}
                                >
                                  <Icon.Edit size={11} />
                                </button>
                                <button
                                  type="button"
                                  className="kb-tree-hover-btn danger"
                                  data-tooltip="删除目录"
                                  aria-label={`删除目录 ${folder.name}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteFolder(folder);
                                  }}
                                >
                                  <Icon.Trash size={11} />
                                </button>
                              </>
                            ) : null}
                          </div>
                          <span className="kb-tree-count tabular">{folder.docCount || 0}</span>
                        </div>

                        {isExpanded && children.length > 0 ? (
                          <div className="kb-tree-children">
                            {children.map((cf) => {
                              const isChildActive = !showArchived && Number(selectedFolderId) === Number(cf.id);
                              return (
                                <div key={cf.id} className={`kb-tree-node sub ${isChildActive ? "active" : ""}`}>
                                  <button
                                    type="button"
                                    className="kb-tree-main-btn"
                                    onClick={() => {
                                      setShowArchived(false);
                                      setSelectedFolderId(cf.id);
                                      setPage(1);
                                    }}
                                  >
                                    <Icon.Folder size={13} className="kb-tree-icon" />
                                    <span className="kb-tree-name" data-tooltip={cf.name}>{cf.name}</span>
                                  </button>
                                  {cf.canManage ? (
                                    <div className="kb-tree-hover-actions">
                                      <button
                                        type="button"
                                        className="kb-tree-hover-btn"
                                        data-tooltip="重命名"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setFolderModal({ open: true, state: { mode: "rename", folder: cf } });
                                        }}
                                      >
                                        <Icon.Edit size={11} />
                                      </button>
                                      <button
                                        type="button"
                                        className="kb-tree-hover-btn danger"
                                        data-tooltip="删除"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleDeleteFolder(cf);
                                        }}
                                      >
                                        <Icon.Trash size={11} />
                                      </button>
                                    </div>
                                  ) : null}
                                  <span className="kb-tree-count tabular">{cf.docCount || 0}</span>
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}

                  {rootCustomFolders.length > 0 ? (
                    <button
                      type="button"
                      className={`kb-tree-node ${!showArchived && selectedFolderId === "unfiled" ? "active" : ""}`}
                      onClick={() => {
                        setShowArchived(false);
                        setSelectedFolderId("unfiled");
                        setPage(1);
                      }}
                    >
                      <span className="kb-tree-caret-spacer" />
                      <Icon.Inbox size={14} className="kb-tree-icon" />
                      <span className="kb-tree-name">未归类文档</span>
                      <span className="kb-tree-count tabular">{folderCounts.unfiled || 0}</span>
                    </button>
                  ) : (
                    <div className="kb-dir-empty-hint">
                      {canCreateFolderInCurrentTree
                        ? "点右上角「新建」即可创建专题目录（如：客户方案、SOP、复盘）"
                        : "请先在上方选择具体部门以管理目录"}
                    </div>
                  )}
                </>
              ) : null}

              {/* SHARED WITH ME TREE */}
              {scope === "shared" ? (
                <>
                  <button
                    type="button"
                    className={`kb-tree-node ${!showArchived && !sharedDeptFilter ? "active" : ""}`}
                    onClick={() => {
                      setShowArchived(false);
                      setSharedDeptFilter(null);
                      setPage(1);
                    }}
                  >
                    <Icon.Share2 size={14} className="kb-tree-icon" />
                    <span className="kb-tree-name">全部共享给我</span>
                    <span className="kb-tree-count tabular">{counts.shared || 0}</span>
                  </button>
                  {majorDepartments
                    .filter((d) => (counts.sharedByMajorDept?.[d.id] || 0) > 0)
                    .map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        className={`kb-tree-node ${!showArchived && Number(sharedDeptFilter) === Number(d.id) ? "active" : ""}`}
                        onClick={() => {
                          setShowArchived(false);
                          setSharedDeptFilter(d.id);
                          setPage(1);
                        }}
                      >
                        <Icon.Building size={14} className="kb-tree-icon" />
                        <span className="kb-tree-name">来自 {d.name}</span>
                        <span className="kb-tree-count tabular">{counts.sharedByMajorDept[d.id]}</span>
                      </button>
                    ))}
                </>
              ) : null}
            </div>

            {/* Sidebar Footer: Archived Docs Entry */}
            <div className="kb-dir-footer">
              <button
                type="button"
                className={`kb-tree-node ${showArchived ? "active" : ""}`}
                onClick={() => {
                  setShowArchived((prev) => !prev);
                  setPage(1);
                }}
              >
                <Icon.Archive size={14} className="kb-tree-icon" />
                <span className="kb-tree-name">已归档文档</span>
                <span className="kb-tree-count tabular">{counts.archived || 0}</span>
              </button>
            </div>
          </aside>
          ) : null}

          {/* Right Main Document Stage */}
          <div className="kb-main-pane">
            {/* Archived Banner */}
            {showArchived ? (
              <div className="kb-archive-banner">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Icon.Archive size={15} />
                  <span>正在查看<strong>已归档文档</strong>：这些过期文档已自动移出 AI 检索，原件仍可下载或一键恢复。</span>
                </div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setShowArchived(false); setPage(1); }}>
                  返回在用知识库
                </button>
              </div>
            ) : null}

            {/* Toolbar Row 1: Breadcrumb + Search (Filter / Full-Text) + Primary Actions */}
            <div className="kb-toolbar">
              <div className="kb-toolbar-left">
                {isMobile ? (
                  <button
                    type="button"
                    className={`btn btn-secondary btn-sm mob-kb-dir-btn ${mobileDirOpen ? "is-open" : ""}`}
                    aria-expanded={mobileDirOpen}
                    onClick={() => setMobileDirOpen((v) => !v)}
                  >
                    <Icon.Folder size={13} /> {mobileDirOpen ? "收起目录" : "目录"}
                  </button>
                ) : null}
                <span className="kb-breadcrumb" data-tooltip={currentBreadcrumb}>{currentBreadcrumb}</span>
                <span className="kb-total-chip tabular">共 {pagination.total} 篇</span>
              </div>

              <div className="kb-toolbar-right">
                <div className="kb-search-combo">
                  <div className="kb-search-mode-toggle" role="group" aria-label="搜索模式">
                    <button
                      type="button"
                      className={`kb-search-mode-btn ${searchMode === "filter" ? "active" : ""}`}
                      onClick={() => {
                        setSearchMode("filter");
                        setFulltextResult(null);
                        setDebouncedQuery(query.trim());
                        setPage(1);
                      }}
                    >
                      标题
                    </button>
                    <button
                      type="button"
                      className={`kb-search-mode-btn ${searchMode === "fulltext" ? "active" : ""}`}
                      data-tooltip="跨文档语义检索正文内容"
                      onClick={() => {
                        setSearchMode("fulltext");
                        setDebouncedQuery("");
                        if (query.trim()) runFulltextSearch(query.trim());
                      }}
                    >
                      <Icon.Sparkles size={11} /> 搜全文
                    </button>
                  </div>
                  <div className="search-box kb-search-box">
                    <Icon.Search size={14} className="search-box-icon" />
                    <input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && searchMode === "fulltext") {
                          e.preventDefault();
                          runFulltextSearch(query);
                        }
                      }}
                      placeholder={searchMode === "fulltext" ? "输入正文关键词，回车搜全文…" : "搜索标题、文件名或标签…"}
                      aria-label="搜索知识库文档"
                    />
                    {query ? (
                      <button
                        type="button"
                        className="search-box-clear"
                        aria-label="清空搜索"
                        onClick={() => {
                          setQuery("");
                          setDebouncedQuery("");
                          setFulltextResult(null);
                        }}
                      >
                        <Icon.X size={13} />
                      </button>
                    ) : null}
                  </div>
                  {searchMode === "fulltext" ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={fulltextLoading || !query.trim()}
                      onClick={() => runFulltextSearch(query)}
                    >
                      {fulltextLoading ? "检索中…" : "检索"}
                    </button>
                  ) : null}
                </div>
                <button type="button" className="btn btn-ai-subtle" onClick={handleAskAiGeneral}>
                  <Icon.Sparkles size={14} /> 问 AI
                </button>
                {!showArchived ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setDocModal({ open: true, mode: "upload", doc: null })}
                  >
                    <Icon.Upload size={14} /> 上传知识
                  </button>
                ) : null}
              </div>
            </div>

            {/* Toolbar Row 2: Type Filters + Only Mine + Needs Review + Analytics Toggle + Sort + View Mode */}
            <div className="kb-subtoolbar">
              <div className="kb-type-pills" role="group" aria-label="按格式筛选">
                {FILE_GROUP_OPTIONS.map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    className={`filter-pill ${fileGroup === opt.key ? "active" : ""}`}
                    onClick={() => { setFileGroup(opt.key); setPage(1); }}
                  >
                    {opt.label}
                  </button>
                ))}
                <button
                  type="button"
                  className={`filter-pill ${onlyMine ? "active" : ""}`}
                  onClick={() => { setOnlyMine((v) => !v); setPage(1); }}
                >
                  仅看我上传
                </button>
                {!showArchived && (counts.needsReview || 0) > 0 ? (
                  <button
                    type="button"
                    className={`filter-pill kb-review-pill ${onlyNeedsReview ? "active" : ""}`}
                    data-tooltip="超过 1 年未更新或复审的公司/部门文档"
                    onClick={() => { setOnlyNeedsReview((v) => !v); setPage(1); }}
                  >
                    <Icon.Clock size={11} /> 待复审 ({counts.needsReview})
                  </button>
                ) : null}
              </div>

              <div className="kb-toolbar-right">
                <button
                  type="button"
                  className={`btn btn-ghost btn-xs kb-ops-toggle ${showAnalytics ? "active" : ""}`}
                  data-tooltip="展开/收起阅读、下载、AI 命中与容量概览"
                  onClick={() => setShowAnalytics((v) => !v)}
                >
                  <Icon.BarChart size={13} /> 运营概览
                </button>
                <CustomSelect
                  variant="compact"
                  value={sortBy}
                  onChange={(val) => { setSortBy(val); setPage(1); }}
                  options={SORT_OPTIONS}
                  ariaLabel="排序方式"
                />
                <div className="segmented" role="group" aria-label="切换视图">
                  <button
                    type="button"
                    className={`segmented-item ${effectiveViewMode === "table" ? "active" : ""}`}
                    data-tooltip="紧凑表格视图（适合大量文档）"
                    onClick={() => handleChangeViewMode("table")}
                  >
                    <Icon.List size={13} /> 表格
                  </button>
                  <button
                    type="button"
                    className={`segmented-item ${effectiveViewMode === "card" ? "active" : ""}`}
                    data-tooltip="详情卡片视图"
                    onClick={() => handleChangeViewMode("card")}
                  >
                    <Icon.LayoutGrid size={13} /> 卡片
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-sm"
                  data-tooltip="刷新列表"
                  aria-label="刷新列表"
                  onClick={() => {
                    loadDocuments();
                    if (showAnalytics) loadAnalytics();
                  }}
                >
                  <Icon.Refresh size={15} />
                </button>
              </div>
            </div>

            {/* Collapsible Lightweight Knowledge Operations Analytics Strip */}
            {showAnalytics ? (
              <div className="card kb-analytics-panel">
                {analyticsLoading && !analytics ? (
                  <div className="kb-analytics-loading">正在汇总知识库运营数据…</div>
                ) : analytics ? (
                  <>
                    <div className="kb-analytics-kpis">
                      <div className="kb-kpi-card">
                        <span className="kb-kpi-label">在用文档</span>
                        <strong className="kb-kpi-val tabular">{analytics.activeDocs} 篇</strong>
                        <span className="kb-kpi-sub tabular">已归档 {analytics.archivedDocs} 篇</span>
                      </div>
                      <div className="kb-kpi-card">
                        <span className="kb-kpi-label">累计查阅 / 下载</span>
                        <strong className="kb-kpi-val tabular">{analytics.totalViews} / {analytics.totalDownloads}</strong>
                        <span className="kb-kpi-sub">在线预览与原件下载</span>
                      </div>
                      <div className="kb-kpi-card">
                        <span className="kb-kpi-label">AI 引用命中</span>
                        <strong className="kb-kpi-val tabular">{analytics.totalAiHits} 次</strong>
                        <span className="kb-kpi-sub">智能问答与全文检索</span>
                      </div>
                      <div className="kb-kpi-card">
                        <span className="kb-kpi-label">存储容量</span>
                        <strong className="kb-kpi-val tabular">
                          {formatFileSize(analytics.totalStorageBytes)} / {(analytics.storageQuotaBytes / (1024 * 1024 * 1024)).toFixed(0)} GB
                        </strong>
                        <div className="kb-quota-bar">
                          <div
                            className="kb-quota-fill"
                            style={{ width: `${Math.min(100, Math.round((analytics.totalStorageBytes / Math.max(1, analytics.storageQuotaBytes)) * 100))}%` }}
                          />
                        </div>
                      </div>
                    </div>

                    {(analytics.topDocs?.length > 0 || analytics.needsReviewCount > 0) ? (
                      <div className="kb-analytics-bottom">
                        {analytics.topDocs?.length > 0 ? (
                          <div className="kb-hot-docs">
                            <span className="kb-hot-label"><Icon.Zap size={12} /> 高频文档：</span>
                            <div className="kb-hot-chips">
                              {analytics.topDocs.map((d) => (
                                <button
                                  key={d.id}
                                  type="button"
                                  className="kb-hot-chip"
                                  data-tooltip={`阅读 ${d.viewCount} · 下载 ${d.downloadCount} · AI 命中 ${d.aiHitCount}`}
                                  onClick={() => (d.canPreview ? setPreviewDoc(d) : handleAskAiPinnedDoc(d))}
                                >
                                  <span>《{d.title}》</span>
                                  <span className="kb-hot-stat tabular">AI {d.aiHitCount} · 阅 {d.viewCount}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null}

                        {analytics.needsReviewCount > 0 ? (
                          <button
                            type="button"
                            className="kb-stale-cta"
                            onClick={() => {
                              setShowArchived(false);
                              setOnlyNeedsReview(true);
                              setPage(1);
                            }}
                          >
                            <Icon.Clock size={13} />
                            <span>有 <strong>{analytics.needsReviewCount}</strong> 篇制度/文档超过 1 年未更新复审，点击集中核验</span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : null}

            {/* Full-Text Semantic Search Results Panel */}
            {searchMode === "fulltext" && (fulltextLoading || fulltextResult) ? (
              <div className="card kb-fulltext-panel">
                <div className="kb-fulltext-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Icon.Sparkles size={15} style={{ color: "var(--accent)" }} />
                    <strong>
                      {fulltextLoading
                        ? `正在全文语义检索「${query.trim()}」…`
                        : `全文智能检索「${fulltextResult?.query || ""}」：命中 ${fulltextResult?.hits?.length || 0} 段原文${fulltextResult?.matchedFiles?.length ? ` · ${fulltextResult.matchedFiles.length} 份标题匹配` : ""}`}
                    </strong>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => {
                      setSearchMode("filter");
                      setFulltextResult(null);
                    }}
                  >
                    返回文档列表
                  </button>
                </div>

                {fulltextLoading ? (
                  <div className="kb-preview-loading" style={{ padding: 36 }}>
                    <span className="kb-dot-pulse" />
                    <span>正在跨文档检索授权正文片段…</span>
                  </div>
                ) : (fulltextResult?.hits?.length || 0) === 0 && (fulltextResult?.matchedFiles?.length || 0) === 0 ? (
                  <div className="kb-preview-empty" style={{ padding: 32 }}>
                    在当前范围内未检索到匹配正文片段，可切换知识库层级或换个关键词重试。
                  </div>
                ) : (
                  <div className="kb-fulltext-list">
                    {(fulltextResult?.hits || []).map((hit, idx) => (
                      <article key={`${hit.documentId}-${idx}`} className="kb-hit-card">
                        <div className="kb-hit-top">
                          <div className="kb-hit-title-wrap">
                            <span className={`kb-ext-badge sm ${getExtInfo(hit.fileExt, hit.fileName).tone}`}>
                              {getExtInfo(hit.fileExt, hit.fileName).label}
                            </span>
                            {hit.canPreview ? (
                              <button
                                type="button"
                                className="kb-table-title-link"
                                onClick={() => setPreviewDoc({ id: hit.documentId, ...hit })}
                              >
                                {hit.title}
                              </button>
                            ) : (
                              <span className="kb-table-title-text">{hit.title}</span>
                            )}
                            {hit.versionNo > 1 ? <span className="kb-ver-pill tabular">v{hit.versionNo}</span> : null}
                            <span className="kb-hit-scope">{hit.scopeLabel}</span>
                          </div>
                          <div className="kb-table-actions">
                            {hit.canPreview ? (
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                data-tooltip="在线预览"
                                onClick={() => setPreviewDoc({ id: hit.documentId, ...hit })}
                              >
                                <Icon.Eye size={13} /> 预览
                              </button>
                            ) : null}
                            <a
                              className="btn btn-ghost btn-xs"
                              href={getKbDocumentUrl(hit.documentId, "download")}
                              download={hit.fileName}
                            >
                              <Icon.Download size={13} />
                            </a>
                            <button
                              type="button"
                              className="btn btn-kb-ai btn-xs"
                              onClick={() => handleAskAiPinnedDoc({ id: hit.documentId, ...hit })}
                            >
                              <Icon.Sparkles size={12} /> 问AI
                            </button>
                          </div>
                        </div>
                        <p className="kb-hit-excerpt">
                          {highlightKeywords(hit.excerpt, fulltextResult?.query)}
                        </p>
                      </article>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {/* Document Content Area */}
            {loading && !documents.length ? (
              <div className="card" style={{ padding: 48, textAlign: "center", color: "var(--ink-muted)" }}>
                正在加载知识库文档…
              </div>
            ) : !documents.length ? (
              <div className="card">
                <EmptyState
                  icon={showArchived ? <Icon.Archive size={24} /> : <Icon.BookOpen size={24} />}
                  title={hasActiveFilters ? "没有找到匹配的文档" : (showArchived ? "暂无已归档文档" : "当前目录暂无文档")}
                  description={hasActiveFilters
                    ? "试试清空搜索词、取消「仅看我上传」或切回「全部格式」。"
                    : (showArchived
                      ? "对过期文档执行「归档」后，会集中存放在这里且不再影响 AI 回答。"
                      : "点击右上角「上传知识」添加文档，不限格式，支持随时更换版本与目录。")}
                  actions={(
                    <>
                      {hasActiveFilters ? (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => { setQuery(""); setDebouncedQuery(""); setFileGroup("all"); setOnlyMine(false); setOnlyNeedsReview(false); setPage(1); }}
                        >
                          清除筛选条件
                        </button>
                      ) : null}
                      {!showArchived ? (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => setDocModal({ open: true, mode: "upload", doc: null })}
                        >
                          <Icon.Upload size={14} /> 上传知识
                        </button>
                      ) : null}
                    </>
                  )}
                />
              </div>
            ) : effectiveViewMode === "table" ? (
              /* COMPACT TABLE VIEW */
              <div className="card kb-table-card">
                <div className="kb-table-wrap">
                  <table className="kb-table">
                    <thead>
                      <tr>
                        <th>文档名称</th>
                        <th style={{ width: 132 }}>可见范围</th>
                        <th style={{ width: 168 }}>大小 / 更新</th>
                        <th style={{ width: 176, textAlign: "right" }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {documents.map((doc) => {
                        const extInfo = getExtInfo(doc.fileExt, doc.fileName);
                        const menuOpen = openMenu?.doc?.id === doc.id;
                        const tagList = splitTags(doc.tags);
                        return (
                          <tr key={doc.id} className="kb-table-row">
                            <td>
                              <div className="kb-table-title-cell">
                                <div className={`kb-ext-badge sm ${extInfo.tone}`}>{extInfo.label}</div>
                                <div className="kb-table-title-copy">
                                  <div className="kb-table-title-line">
                                    {doc.canPreview ? (
                                      <button
                                        type="button"
                                        className="kb-table-title-link"
                                        data-tooltip={`点击预览：${doc.title}`}
                                        onClick={() => setPreviewDoc(doc)}
                                      >
                                        {doc.title}
                                      </button>
                                    ) : (
                                      <span className="kb-table-title-text" data-tooltip={doc.title}>{doc.title}</span>
                                    )}
                                    {doc.versionNo > 1 ? (
                                      <span className="kb-ver-pill tabular" data-tooltip={`已迭代至第 ${doc.versionNo} 版`}>v{doc.versionNo}</span>
                                    ) : null}
                                    {doc.folderName ? (
                                      <span className="kb-folder-pill">
                                        <Icon.Folder size={10} /> {doc.folderName}
                                      </span>
                                    ) : null}
                                    <KbIndexStatusBadge
                                      doc={doc}
                                      onRetry={handleRetryIndex}
                                      retrying={retryingIds.has(doc.id)}
                                    />
                                    {doc.needsReview ? (
                                      <span className="kb-status-pill review" data-tooltip={`已 ${doc.daysSinceReview} 天未更新或复审，建议确认是否仍有效`}>
                                        <Icon.Clock size={10} /> 待复审
                                      </span>
                                    ) : null}
                                  </div>
                                  {(doc.description || tagList.length > 0) ? (
                                    <div className="kb-table-sub-line">
                                      {doc.description ? <span className="kb-table-desc">{doc.description}</span> : null}
                                      {tagList.slice(0, 3).map((tag) => (
                                        <button
                                          key={tag}
                                          type="button"
                                          className="kb-tag-chip inline"
                                          onClick={() => { setSearchMode("filter"); setFulltextResult(null); setQuery(tag); setPage(1); }}
                                        >
                                          #{tag}
                                        </button>
                                      ))}
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            </td>
                            <td>
                              <KbVisibilityBadge doc={doc} compact />
                            </td>
                            <td>
                              <div className="kb-table-meta-col tabular">
                                <span>{formatFileSize(doc.fileSize)} · {doc.ownerName}</span>
                                <span className="kb-table-meta-date">
                                  {formatDateTime(doc.updatedAt || doc.createdAt, { compact: true })}
                                  {(doc.viewCount > 0 || doc.downloadCount > 0 || doc.aiHitCount > 0) ? (
                                    <span className="kb-table-usage" data-tooltip={`预览 ${doc.viewCount} 次 · 下载 ${doc.downloadCount} 次 · AI 引用 ${doc.aiHitCount} 次`}>
                                      {doc.aiHitCount > 0 ? ` · AI ${doc.aiHitCount}` : ""}
                                      {(doc.viewCount + doc.downloadCount) > 0 ? ` · 阅 ${doc.viewCount + doc.downloadCount}` : ""}
                                    </span>
                                  ) : null}
                                </span>
                              </div>
                            </td>
                            <td>
                              <div className="kb-table-actions">
                                {doc.canPreview ? (
                                  <button type="button" className="btn btn-ghost btn-xs" data-tooltip="在线预览" onClick={() => setPreviewDoc(doc)}>
                                    <Icon.Eye size={13} />
                                  </button>
                                ) : null}
                                <a
                                  className="btn btn-ghost btn-xs"
                                  data-tooltip={`下载原件 (${doc.fileName})`}
                                  href={getKbDocumentUrl(doc.id, "download")}
                                  download={doc.fileName}
                                >
                                  <Icon.Download size={13} />
                                </a>
                                {!doc.isArchived ? (
                                  <button
                                    type="button"
                                    className="btn btn-kb-ai btn-xs"
                                    data-tooltip="锁定这篇文档直接向 AI 提问"
                                    onClick={() => handleAskAiPinnedDoc(doc)}
                                  >
                                    <Icon.Sparkles size={12} /> 问AI
                                  </button>
                                ) : null}
                                {doc.canManage ? (
                                  <div className="kb-menu-anchor" onClick={(e) => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      className={`btn btn-ghost btn-icon btn-xs ${menuOpen ? "active" : ""}`}
                                      aria-label="更多操作"
                                      aria-expanded={menuOpen}
                                      onClick={(e) => {
                                        if (menuOpen) {
                                          setOpenMenu(null);
                                          return;
                                        }
                                        const rect = e.currentTarget.getBoundingClientRect();
                                        const dropUp = window.innerHeight - rect.bottom < 190 && rect.top > 190;
                                        setOpenMenu({
                                          doc,
                                          top: dropUp ? rect.top - 4 : rect.bottom + 4,
                                          right: Math.max(12, window.innerWidth - rect.right),
                                          dropUp
                                        });
                                      }}
                                    >
                                      <Icon.MoreHorizontal size={15} />
                                    </button>
                                  </div>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              /* RICH CARD VIEW */
              <div className="kb-doc-list">
                {documents.map((doc) => {
                  const extInfo = getExtInfo(doc.fileExt, doc.fileName);
                  const tagList = splitTags(doc.tags);
                  const showFileName = doc.fileName && doc.fileName.replace(/\.[^.]+$/, "") !== doc.title;
                  return (
                    <article key={doc.id} className="card kb-doc-card">
                      <div className={`kb-ext-badge ${extInfo.tone}`}>{extInfo.label}</div>

                      <div className="kb-doc-main">
                        <div className="kb-doc-title-row">
                          <h3 className="kb-doc-title" data-tooltip={doc.title}>{doc.title}</h3>
                          {doc.versionNo > 1 ? <span className="kb-ver-pill tabular">v{doc.versionNo}</span> : null}
                          {doc.folderName ? (
                            <span className="kb-folder-pill">
                              <Icon.Folder size={10} /> {doc.folderName}
                            </span>
                          ) : null}
                          <KbVisibilityBadge doc={doc} />
                          <KbIndexStatusBadge
                            doc={doc}
                            onRetry={handleRetryIndex}
                            retrying={retryingIds.has(doc.id)}
                          />
                          {doc.needsReview ? (
                            <span className="kb-status-pill review" data-tooltip={`已 ${doc.daysSinceReview} 天未更新或复审`}>
                              <Icon.Clock size={10} /> 待复审
                            </span>
                          ) : null}
                        </div>

                        {doc.description ? <p className="kb-doc-desc">{doc.description}</p> : null}

                        <div className="kb-doc-meta">
                          {showFileName ? (
                            <span className="kb-doc-filename" data-tooltip={doc.fileName}>
                              <Icon.File size={12} /> {doc.fileName}
                            </span>
                          ) : null}
                          <span>{formatFileSize(doc.fileSize)}</span>
                          <span>上传人：{doc.ownerName}</span>
                          <span>更新于 {formatDateTime(doc.updatedAt || doc.createdAt)}</span>
                          {(doc.viewCount > 0 || doc.downloadCount > 0 || doc.aiHitCount > 0) ? (
                            <span className="tabular">
                              预览 {doc.viewCount} · 下载 {doc.downloadCount} · AI 命中 {doc.aiHitCount}
                            </span>
                          ) : null}
                        </div>

                        {tagList.length > 0 ? (
                          <div className="kb-doc-tags">
                            {tagList.map((tag) => (
                              <button
                                key={tag}
                                type="button"
                                className="kb-tag-chip"
                                onClick={() => { setSearchMode("filter"); setFulltextResult(null); setQuery(tag); setPage(1); }}
                                data-tooltip={`按标签「${tag}」筛选`}
                              >
                                #{tag}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>

                      <div className="kb-doc-actions">
                        {doc.canPreview ? (
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPreviewDoc(doc)}>
                            <Icon.Eye size={13} /> 预览
                          </button>
                        ) : null}
                        <a className="btn btn-secondary btn-sm" href={getKbDocumentUrl(doc.id, "download")} download={doc.fileName}>
                          <Icon.Download size={13} /> 下载
                        </a>
                        {!doc.isArchived ? (
                          <button
                            type="button"
                            className="btn btn-kb-ai btn-sm"
                            onClick={() => handleAskAiPinnedDoc(doc)}
                          >
                            <Icon.Sparkles size={13} /> 问 AI
                          </button>
                        ) : null}
                        {doc.canManage ? (
                          <>
                            {!doc.isArchived ? (
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setVersionModalDoc(doc)}>
                                <Icon.Upload size={13} /> 新版本
                              </button>
                            ) : null}
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDocModal({ open: true, mode: "edit", doc })}>
                              <Icon.Edit size={13} /> 权限
                            </button>
                            {doc.isArchived ? (
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleRestoreDoc(doc)}>
                                <Icon.RotateCcw size={13} /> 恢复
                              </button>
                            ) : (
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => handleArchiveDoc(doc)}>
                                <Icon.Archive size={13} /> 归档
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm kb-delete-btn"
                              data-tooltip="彻底删除"
                              aria-label={`删除文档 ${doc.title}`}
                              onClick={() => handleDeleteDoc(doc)}
                            >
                              <Icon.Trash size={14} />
                            </button>
                          </>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {/* Pagination Footer */}
            {pagination.total > 0 ? (
              <div className="kb-pagination">
                <div className="kb-pagination-left tabular">
                  <span>共 {pagination.total} 篇 · 第 {pagination.page} / {pagination.totalPages} 页</span>
                  <CustomSelect
                    variant="sm"
                    value={String(pageSize)}
                    onChange={handleChangePageSize}
                    options={PAGE_SIZE_OPTIONS}
                    ariaLabel="每页条数"
                  />
                </div>
                {pagination.totalPages > 1 ? (
                  <div className="kb-pagination-pages">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={pagination.page <= 1}
                      onClick={() => setPage(Math.max(1, pagination.page - 1))}
                    >
                      上一页
                    </button>
                    {pageNumbers.map((item, idx) => (
                      item === "..." ? (
                        <span key={`e-${idx}`} className="kb-page-ellipsis">…</span>
                      ) : (
                        <button
                          key={item}
                          type="button"
                          className={`kb-page-btn tabular ${pagination.page === item ? "active" : ""}`}
                          onClick={() => setPage(item)}
                        >
                          {item}
                        </button>
                      )
                    ))}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={pagination.page >= pagination.totalPages}
                      onClick={() => setPage(Math.min(pagination.totalPages, pagination.page + 1))}
                    >
                      下一页
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* Fixed-position Row Action Menu (never clipped by table overflow!) */}
      {openMenu?.doc ? (
        <div
          className={`kb-action-menu fixed ${openMenu.dropUp ? "drop-up" : ""}`}
          role="menu"
          style={{ top: openMenu.top, right: openMenu.right }}
          onClick={(e) => e.stopPropagation()}
        >
          {!openMenu.doc.isArchived ? (
            <button
              type="button"
              className="kb-action-menu-item"
              onClick={() => { const d = openMenu.doc; setOpenMenu(null); setVersionModalDoc(d); }}
            >
              <Icon.Upload size={13} /> 上传新版本（覆盖）
            </button>
          ) : null}
          {openMenu.doc.needsReview ? (
            <button
              type="button"
              className="kb-action-menu-item"
              onClick={() => { const d = openMenu.doc; setOpenMenu(null); handleMarkReviewed(d); }}
            >
              <Icon.CheckCircle size={13} /> 确认仍有效（完成复审）
            </button>
          ) : null}
          <button
            type="button"
            className="kb-action-menu-item"
            onClick={() => { const d = openMenu.doc; setOpenMenu(null); setDocModal({ open: true, mode: "edit", doc: d }); }}
          >
            <Icon.Edit size={13} /> 编辑目录与权限
          </button>
          {!openMenu.doc.isArchived && ragReady ? (
            <button
              type="button"
              className="kb-action-menu-item"
              onClick={() => { const d = openMenu.doc; setOpenMenu(null); handleRetryIndex(d); }}
            >
              <Icon.Refresh size={13} /> 重新建立 AI 索引
            </button>
          ) : null}
          {openMenu.doc.isArchived ? (
            <button
              type="button"
              className="kb-action-menu-item"
              onClick={() => { const d = openMenu.doc; setOpenMenu(null); handleRestoreDoc(d); }}
            >
              <Icon.RotateCcw size={13} /> 恢复到在用库
            </button>
          ) : (
            <button
              type="button"
              className="kb-action-menu-item"
              onClick={() => { const d = openMenu.doc; setOpenMenu(null); handleArchiveDoc(d); }}
            >
              <Icon.Archive size={13} /> 归档（移出 AI）
            </button>
          )}
          <div className="kb-action-menu-sep" />
          <button
            type="button"
            className="kb-action-menu-item danger"
            onClick={() => { const d = openMenu.doc; setOpenMenu(null); handleDeleteDoc(d); }}
          >
            <Icon.Trash size={13} /> 彻底删除
          </button>
        </div>
      ) : null}

      {/* Upload / Edit & ACL Modal */}
      <KbDocModal
        open={docModal.open}
        mode={docModal.mode}
        initialDoc={docModal.doc}
        defaultScope={scope}
        defaultMajorDeptId={effectiveMajorDeptId}
        defaultFolderId={selectedFolderId}
        currentUser={currentUser}
        isSuperAdmin={isSuperAdmin}
        majorDepartments={majorDepartments}
        actorMajorDeptId={actorMajorDeptId}
        mentionUsers={mentionUsers}
        onClose={() => setDocModal({ open: false, mode: "upload", doc: null })}
        onSaved={() => loadDocuments({ silent: true })}
        onToast={onToast}
      />

      {/* Upload New Version Modal */}
      <KbVersionModal
        open={Boolean(versionModalDoc)}
        doc={versionModalDoc}
        onClose={() => setVersionModalDoc(null)}
        onSaved={() => loadDocuments({ silent: true })}
        onToast={onToast}
      />

      {/* Create / Rename Folder Modal */}
      <KbFolderModal
        open={folderModal.open}
        state={folderModal.state}
        rootFolders={rootCustomFolders}
        onClose={() => setFolderModal({ open: false, state: null })}
        onSaved={(savedFolder) => {
          if (savedFolder) {
            setExpandedNodes((prev) => {
              const next = new Set(prev);
              if (savedFolder.scopeType === "company" && savedFolder.majorDepartmentId) {
                next.add(`co:${savedFolder.majorDepartmentId}`);
              } else if (savedFolder.parentId) {
                next.add(`f:${savedFolder.parentId}`);
              }
              return next;
            });
          }
          loadDocuments({ silent: true });
        }}
        onToast={onToast}
      />

      {/* Shared Safe In-App Preview Modal (PDF / Image / Word / Excel / PPT / CSV / Text) */}
      <KbPreviewModal
        doc={previewDoc}
        onClose={() => setPreviewDoc(null)}
        onAskAi={onAskAi}
      />
    </div>
  );
}
