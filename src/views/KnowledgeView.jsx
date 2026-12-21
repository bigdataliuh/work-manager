import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { groupUsersByDepartment, rankMentionCandidates } from "../mentions.js";
import {
  deleteKbDocument,
  getKbDocumentUrl,
  listKbDocuments,
  retryKbDocumentIndex,
  updateKbDocument,
  uploadKbDocument
} from "../sync.js";
import { Checkbox, CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { EmptyState, Modal } from "../components/UI.jsx";

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const BAILIAN_NATIVE_EXTS = new Set([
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
  { key: "other", label: "其他附件" }
];

function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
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

function isImageDoc(doc) {
  const mime = String(doc?.mimeType || "").toLowerCase();
  const ext = String(doc?.fileExt || "").toLowerCase();
  return mime.startsWith("image/") || [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext);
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
  if (BAILIAN_NATIVE_EXTS.has(ext)) {
    return {
      native: true,
      text: "支持百炼全文解析：上传后 AI 助手可直接阅读文档全文并引用出处回答"
    };
  }
  return {
    native: false,
    text: "原件将完整保存供团队下载；同时按标题、简介与标签生成索引卡片，方便 AI 助手快速定位推荐"
  };
}

function KbIndexStatusBadge({ doc, onRetry, retrying }) {
  const status = doc.indexStatus || "pending";
  if (status === "ready") {
    return (
      <span
        className={`kb-status-pill ${doc.indexMode === "meta_card" ? "meta" : "ready"}`}
        title={doc.indexMode === "meta_card" ? "原文件已保存，元数据索引卡片已入库供 AI 检索" : "文档全文已完成百炼 RAG 解析，AI 助手可直接问答"}
      >
        <Icon.Sparkles size={11} />
        {doc.indexMode === "meta_card" ? "原件已存 · AI 可检索" : "AI 全文可答"}
      </span>
    );
  }
  if (status === "pending" || status === "parsing" || status === "indexing") {
    const label = status === "indexing" ? "写入知识库中…" : "AI 解析中…";
    return (
      <span className="kb-status-pill working" title="阿里云百炼正在异步解析文档并建立检索索引，通常需要 15~60 秒">
        <span className="kb-dot-pulse" />
        {label}
      </span>
    );
  }
  if (status === "unconfigured") {
    return (
      <span className="kb-status-pill muted" title="文件已安全存储并支持关键词搜索；管理员配置阿里云百炼后即可启用全文 AI 问答">
        原件已存（待接百炼）
      </span>
    );
  }
  return (
    <span className="kb-status-pill failed" title={doc.indexError || "AI 解析失败"}>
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

function KbVisibilityBadge({ doc }) {
  if (doc.scopeType === "company") {
    return (
      <span className="kb-scope-pill company">
        <Icon.Globe size={11} /> 全员公开
      </span>
    );
  }
  if (doc.scopeType === "department") {
    return (
      <span className="kb-scope-pill department">
        <Icon.Building size={11} /> {doc.majorDepartmentName ? `${doc.majorDepartmentName}公开` : "本大部门公开"}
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
      <span className="kb-scope-pill custom" title={fullTip || "自定义共享"}>
        <Icon.Share2 size={11} /> 定向共享{summaryParts.length ? ` · ${summaryParts.join(" / ")}` : ""}
      </span>
    );
  }
  return (
    <span className="kb-scope-pill personal">
      <Icon.Lock size={11} /> 仅自己可见
    </span>
  );
}

function KbDocModal({
  open,
  mode, // "upload" | "edit"
  initialDoc = null,
  defaultScope = "company",
  defaultMajorDeptId = null,
  currentUser,
  isSuperAdmin,
  majorDepartments = [],
  actorMajorDeptId = null,
  mentionUsers = [],
  onClose,
  onSaved,
  onToast
}) {
  const [file, setFile] = useState(null);
  const [dragActive, setDragActive] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [scopeType, setScopeType] = useState("personal");
  const [majorDeptId, setMajorDeptId] = useState("");
  const [selectedDeptIds, setSelectedDeptIds] = useState([]);
  const [selectedUserIds, setSelectedUserIds] = useState([]);
  const [userFilter, setUserFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setDragActive(false);
    setUserFilter("");
    setBusy(false);
    if (mode === "edit" && initialDoc) {
      setFile(null);
      setTitle(initialDoc.title || "");
      setDescription(initialDoc.description || "");
      setTags(initialDoc.tags || "");
      setScopeType(initialDoc.scopeType || "personal");
      setMajorDeptId(initialDoc.majorDepartmentId ? String(initialDoc.majorDepartmentId) : (actorMajorDeptId ? String(actorMajorDeptId) : ""));
      setSelectedDeptIds((initialDoc.sharedDepartments || []).map((d) => Number(d.id)));
      setSelectedUserIds((initialDoc.sharedUsers || []).map((u) => Number(u.id)));
    } else {
      const preferredScope = defaultScope === "shared" ? "custom" : (defaultScope || "company");
      const canUseDept = Boolean(actorMajorDeptId || (isSuperAdmin && majorDepartments.length));
      const initialScope = preferredScope === "department" && !canUseDept ? "personal" : preferredScope;
      setFile(null);
      setTitle("");
      setDescription("");
      setTags("");
      setScopeType(initialScope);
      setMajorDeptId(
        defaultMajorDeptId
          ? String(defaultMajorDeptId)
          : (actorMajorDeptId ? String(actorMajorDeptId) : (isSuperAdmin && majorDepartments[0] ? String(majorDepartments[0].id) : ""))
      );
      setSelectedDeptIds([]);
      setSelectedUserIds([]);
    }
  }, [open, mode, initialDoc, defaultScope, defaultMajorDeptId, actorMajorDeptId, isSuperAdmin, majorDepartments]);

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

  function handlePickFile(picked) {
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
    setTitle((prev) => {
      if (prev.trim()) return prev;
      const name = String(picked.name || "");
      const dot = name.lastIndexOf(".");
      return dot > 0 ? name.slice(0, dot) : name;
    });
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
    if (mode === "upload" && !file) {
      onToast?.("请先选择要上传的文件", "warning");
      return;
    }
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      onToast?.("请填写文档标题", "warning");
      return;
    }
    if (scopeType === "department" && !majorDeptId && !actorMajorDeptId) {
      onToast?.("当前账号未归属大部门，请选择其他可见范围", "warning");
      return;
    }
    if (scopeType === "custom" && selectedDeptIds.length === 0 && selectedUserIds.length === 0) {
      onToast?.("自定义共享请至少选择一个大部门或一位同事", "warning");
      return;
    }

    setBusy(true);
    try {
      const payload = {
        title: cleanTitle,
        description: description.trim(),
        tags: tags.trim(),
        scopeType,
        majorDepartmentId: scopeType === "department" ? Number(majorDeptId || actorMajorDeptId || 0) || null : null,
        sharedDepartmentIds: scopeType === "custom" ? selectedDeptIds : [],
        sharedUserIds: scopeType === "custom" ? selectedUserIds : []
      };

      if (mode === "upload") {
        await uploadKbDocument(file, {
          ...payload,
          fileName: file.name,
          mimeType: file.type || "application/octet-stream"
        });
        onToast?.("文件已上传至知识库，正在后台同步 AI 解析");
      } else {
        await updateKbDocument(initialDoc.id, payload);
        onToast?.("知识库文档信息与权限已更新（即时生效）");
      }
      onSaved?.();
      onClose?.();
    } catch (err) {
      onToast?.(err?.message || (mode === "upload" ? "上传失败" : "更新失败"), "error");
    } finally {
      setBusy(false);
    }
  }

  const fileHint = getFileIndexHint(file);

  const scopeOptions = [
    {
      key: "company",
      title: "全员公开",
      desc: "归入公司知识库，全公司成员可查阅、AI 助手可引用回答",
      icon: <Icon.Globe size={16} />
    },
    {
      key: "department",
      title: "大部门公开",
      desc: ownMajorDept
        ? `归入「${ownMajorDept.name}知识库」，本大部门及下属团队可见`
        : (isSuperAdmin ? "选择归属的大部门知识库，仅该大部门全员可见" : "当前账号暂未分配大部门"),
      icon: <Icon.Building size={16} />,
      disabled: !canSelectDeptScope
    },
    {
      key: "personal",
      title: "个人私密",
      desc: "归入个人知识库，仅你本人可见与 AI 提问（管理员亦不可看）",
      icon: <Icon.Lock size={16} />
    },
    {
      key: "custom",
      title: "自定义共享",
      desc: "精确指定可查看的大部门或同事，灵活跨部门定向共享",
      icon: <Icon.Share2 size={16} />
    }
  ];

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      title={mode === "upload" ? "上传知识到知识库" : `编辑文档与权限`}
      subtitle={mode === "upload"
        ? "支持任意格式文件（单个最大 50 MB），上传后可随时调整公开或共享范围"
        : `原文件：${initialDoc?.fileName || ""}（${formatFileSize(initialDoc?.fileSize)}）`}
      width={620}
      footer={(
        <>
          <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            权限变更即时生效，AI 助手严格按权限检索
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>取消</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || (mode === "upload" && !file) || !title.trim()}
              onClick={handleSubmit}
            >
              {busy ? (mode === "upload" ? "上传中…" : "保存中…") : (mode === "upload" ? "确认上传" : "保存更改")}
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
              style={{ display: "none" }}
              onChange={(e) => {
                const picked = e.target.files?.[0];
                if (picked) handlePickFile(picked);
                e.target.value = "";
              }}
            />
            <div
              className={`kb-dropzone ${dragActive ? "active" : ""} ${file ? "has-file" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const dropped = e.dataTransfer?.files?.[0];
                if (dropped) handlePickFile(dropped);
              }}
            >
              {file ? (
                <div className="kb-dropzone-file">
                  <div className={`kb-ext-badge ${getExtInfo("", file.name).tone}`}>
                    {getExtInfo("", file.name).label}
                  </div>
                  <div style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {file.name}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>
                      {formatFileSize(file.size)} · 点击或拖拽可更换文件
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      setFile(null);
                    }}
                  >
                    重选
                  </button>
                </div>
              ) : (
                <div className="kb-dropzone-empty">
                  <Icon.Upload size={22} style={{ color: "var(--accent)" }} />
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>点击选择文件，或将任意文件拖放到此处</div>
                  <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                    不限格式（PDF / Word / Excel / PPT / 图片 / 压缩包 / 设计稿 / 音视频均可，上限 50 MB）
                  </div>
                </div>
              )}
            </div>
            {fileHint ? (
              <div className={`kb-file-hint ${fileHint.native ? "native" : "meta"}`}>
                <Icon.Sparkles size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{fileHint.text}</span>
              </div>
            ) : null}
          </div>
        ) : null}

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

        <div className="field" style={{ marginBottom: 0 }}>
          <label className="field-label" htmlFor="kb-doc-desc">内容摘要 / 适用说明（选填，便于同事与 AI 快速理解）</label>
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
                onClick={() => setScopeType(opt.key)}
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

        {scopeType === "department" && isSuperAdmin && majorDepartments.length > 0 ? (
          <div className="field" style={{ marginBottom: 0 }}>
            <label className="field-label" htmlFor="kb-major-dept-select">归属大部门知识库</label>
            <CustomSelect
              id="kb-major-dept-select"
              value={majorDeptId}
              onChange={setMajorDeptId}
              options={majorDepartments.map((d) => ({
                value: String(d.id),
                label: d.name,
                sub: d.subDeptNames?.length ? `含 ${d.subDeptNames.join("、")}` : undefined
              }))}
              ariaLabel="选择归属大部门"
            />
          </div>
        ) : null}

        {scopeType === "custom" ? (
          <div className="kb-acl-box">
            <div className="kb-acl-section">
              <div className="kb-acl-title">
                <Icon.Building size={13} /> 指定可见大部门（已选 {selectedDeptIds.length} 个）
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
  const [selectedMajorDeptId, setSelectedMajorDeptId] = useState(null);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [fileGroup, setFileGroup] = useState("all");

  const [loading, setLoading] = useState(true);
  const [ragReady, setRagReady] = useState(true);
  const [actorMajorDeptId, setActorMajorDeptId] = useState(null);
  const [majorDepartments, setMajorDepartments] = useState([]);
  const [counts, setCounts] = useState({ company: 0, department: 0, personal: 0, shared: 0, myUploads: 0, byMajorDept: {} });
  const [documents, setDocuments] = useState([]);
  const [retryingIds, setRetryingIds] = useState(() => new Set());

  const [docModal, setDocModal] = useState({ open: false, mode: "upload", doc: null });
  const [previewDoc, setPreviewDoc] = useState(null);

  const reqSeqRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  const effectiveMajorDeptId = useMemo(() => {
    if (scope !== "department") return null;
    if (isSuperAdmin) return selectedMajorDeptId;
    return actorMajorDeptId || selectedMajorDeptId || null;
  }, [scope, isSuperAdmin, selectedMajorDeptId, actorMajorDeptId]);

  const loadDocuments = useCallback(async ({ silent = false } = {}) => {
    const seq = ++reqSeqRef.current;
    if (!silent) setLoading(true);
    try {
      const res = await listKbDocuments({
        scope,
        majorDepartmentId: effectiveMajorDeptId,
        query: debouncedQuery,
        fileGroup
      });
      if (reqSeqRef.current !== seq) return;
      setRagReady(Boolean(res?.ragReady));
      setActorMajorDeptId(res?.actorMajorDeptId ?? null);
      setMajorDepartments(Array.isArray(res?.majorDepartments) ? res.majorDepartments : []);
      setCounts(res?.counts || { company: 0, department: 0, personal: 0, shared: 0, myUploads: 0, byMajorDept: {} });
      setDocuments(Array.isArray(res?.documents) ? res.documents : []);
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      if (!silent) onToast?.(err?.message || "加载知识库失败", "error");
    } finally {
      if (reqSeqRef.current === seq && !silent) setLoading(false);
    }
  }, [scope, effectiveMajorDeptId, debouncedQuery, fileGroup, onToast]);

  useEffect(() => {
    loadDocuments();
  }, [loadDocuments]);

  // Auto-poll every 5s while any visible doc is still being parsed/indexed by Bailian
  const hasIndexingDocs = useMemo(
    () => documents.some((d) => ["pending", "parsing", "indexing"].includes(d.indexStatus)),
    [documents]
  );

  useEffect(() => {
    if (!hasIndexingDocs) return undefined;
    const timer = window.setInterval(() => {
      loadDocuments({ silent: true });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [hasIndexingDocs, loadDocuments]);

  const activeMajorDept = useMemo(() => {
    const targetId = effectiveMajorDeptId || actorMajorDeptId;
    return majorDepartments.find((d) => Number(d.id) === Number(targetId)) || null;
  }, [majorDepartments, effectiveMajorDeptId, actorMajorDeptId]);

  async function handleRetryIndex(doc) {
    setRetryingIds((prev) => new Set(prev).add(doc.id));
    try {
      await retryKbDocumentIndex(doc.id);
      onToast?.(`已重新提交「${doc.title}」至百炼解析入库`);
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

  function handleDeleteDoc(doc) {
    onAskConfirm?.({
      title: `删除知识文档「${doc.title}」？`,
      message: "原文件与阿里云百炼中的检索索引将一并删除，删除后不可恢复。",
      confirmLabel: "确认删除",
      confirmTone: "danger",
      onConfirm: async () => {
        try {
          await deleteKbDocument(doc.id);
          onToast?.("已删除该知识库文档", "warning");
          await loadDocuments({ silent: true });
        } catch (err) {
          onToast?.(err?.message || "删除文档失败", "error");
        }
      }
    });
  }

  function handleAskAiGeneral() {
    if (scope === "company") {
      onAskAi?.("请帮我在【公司知识库】里检索一下：", { autoSend: false, newChat: true });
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
    { key: "company", label: "公司知识库", sub: "全员公开制度与公共资料", count: counts.company || 0, icon: <Icon.Globe size={15} /> },
    { key: "department", label: "部门知识库", sub: "大部门沉淀与部门内共享", count: counts.department || 0, icon: <Icon.Building size={15} /> },
    { key: "personal", label: "个人知识库", sub: "个人私密与我发起的分享", count: counts.personal || 0, icon: <Icon.Lock size={15} /> },
    { key: "shared", label: "共享给我", sub: "同事或部门定向分享给你", count: counts.shared || 0, icon: <Icon.Share2 size={15} /> }
  ];

  const emptyCopy = {
    company: {
      title: "公司知识库暂无文档",
      desc: "可上传财务报销制度、办公室材料、公司规章、公共模板等，上传后全员可查、AI 助手可直接问答。"
    },
    department: {
      title: activeMajorDept ? `「${activeMajorDept.name}」知识库暂无文档` : "部门知识库暂无文档",
      desc: activeMajorDept
        ? "由本大部门成员共同维护，上传的方案、SOP、复盘资料仅本大部门及下属团队可见。"
        : "你当前尚未归属具体大部门，可以先使用公司知识库或个人知识库。"
    },
    personal: {
      title: "个人知识库还是空的",
      desc: "沉淀你的笔记、资料与工作模板；个人私密文档严格仅自己可见，也能随时调整为共享给指定同事或部门。"
    },
    shared: {
      title: "暂无定向共享给你的文档",
      desc: "当同事将文档设置为「自定义共享」并勾选你或你所在大部门时，会出现在这里。"
    }
  }[scope];

  return (
    <div className="stage-scroll">
      <div className="stage-container kb-stage">
        {/* 3-Tier + Shared Tabs Header */}
        <div className="kb-tier-grid" role="tablist" aria-label="知识库层级">
          {tierTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={scope === t.key}
              className={`kb-tier-card ${scope === t.key ? "active" : ""}`}
              onClick={() => setScope(t.key)}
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
                  ? "完成「阿里云百炼知识库」AccessKey 配置后，全员即可通过 AI 助手直接全文问答。"
                  : "管理员完成阿里云百炼知识库接入后，AI 助手将自动支持全文智能问答。"}
              </span>
            </div>
            {isSuperAdmin && onOpenKbSettings ? (
              <button type="button" className="btn btn-primary btn-sm" onClick={onOpenKbSettings}>
                前往配置百炼
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Major Department Strip (only in Department tier) */}
        {scope === "department" && majorDepartments.length > 0 ? (
          <div className="card kb-dept-bar">
            <div className="kb-dept-bar-head">
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
                <Icon.Building size={14} style={{ color: "var(--accent)" }} />
                <span>{isSuperAdmin ? "大部门知识库目录（按一级大部门归口）" : "所属大部门知识库"}</span>
              </div>
              {activeMajorDept?.subDeptNames?.length ? (
                <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                  包含下属团队：{activeMajorDept.subDeptNames.join("、")}
                </span>
              ) : null}
            </div>
            <div className="kb-dept-pills">
              {isSuperAdmin ? (
                <button
                  type="button"
                  className={`pill-btn ${selectedMajorDeptId === null ? "active" : ""}`}
                  onClick={() => setSelectedMajorDeptId(null)}
                >
                  全部大部门 ({counts.department || 0})
                </button>
              ) : null}
              {majorDepartments
                .filter((d) => isSuperAdmin || Number(d.id) === Number(actorMajorDeptId))
                .map((dept) => {
                  const isActive = isSuperAdmin
                    ? Number(selectedMajorDeptId) === Number(dept.id)
                    : Number(actorMajorDeptId) === Number(dept.id);
                  const cnt = counts.byMajorDept?.[dept.id] || 0;
                  return (
                    <button
                      key={dept.id}
                      type="button"
                      className={`pill-btn ${isActive ? "active" : ""}`}
                      onClick={() => {
                        if (isSuperAdmin) setSelectedMajorDeptId(dept.id);
                      }}
                    >
                      {dept.name}
                      <span className="kb-dept-pill-count tabular">{cnt}</span>
                    </button>
                  );
                })}
            </div>
          </div>
        ) : null}

        {/* Toolbar */}
        <div className="kb-toolbar">
          <div className="kb-toolbar-left">
            <div className="search-box kb-search-box">
              <Icon.Search size={14} className="search-box-icon" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索标题、文件名、标签、简介或上传人…"
                aria-label="搜索知识库文档"
              />
              {query ? (
                <button type="button" className="search-box-clear" aria-label="清空搜索" onClick={() => setQuery("")}>
                  <Icon.X size={13} />
                </button>
              ) : null}
            </div>

            <div className="kb-type-pills" role="group" aria-label="按格式筛选">
              {FILE_GROUP_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`filter-pill ${fileGroup === opt.key ? "active" : ""}`}
                  onClick={() => setFileGroup(opt.key)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="kb-toolbar-right">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              title="刷新列表"
              aria-label="刷新列表"
              onClick={() => loadDocuments()}
            >
              <Icon.Refresh size={15} />
            </button>
            <button type="button" className="btn btn-ai-subtle" onClick={handleAskAiGeneral}>
              <Icon.Sparkles size={14} /> 问 AI 知识库
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setDocModal({ open: true, mode: "upload", doc: null })}
            >
              <Icon.Upload size={14} /> 上传知识
            </button>
          </div>
        </div>

        {/* Document List */}
        {loading && !documents.length ? (
          <div className="card" style={{ padding: 42, textAlign: "center", color: "var(--ink-muted)" }}>
            正在加载知识库文档…
          </div>
        ) : !documents.length ? (
          <div className="card">
            <EmptyState
              icon={<Icon.BookOpen size={24} />}
              title={debouncedQuery || fileGroup !== "all" ? "没有找到匹配的文档" : emptyCopy.title}
              description={debouncedQuery || fileGroup !== "all" ? "试试换个关键词或切换到「全部格式」查看。" : emptyCopy.desc}
              actions={(
                <>
                  {debouncedQuery || fileGroup !== "all" ? (
                    <button type="button" className="btn btn-secondary" onClick={() => { setQuery(""); setFileGroup("all"); }}>
                      清除筛选条件
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setDocModal({ open: true, mode: "upload", doc: null })}
                  >
                    <Icon.Upload size={14} /> 上传第一份知识
                  </button>
                </>
              )}
            />
          </div>
        ) : (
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
                      <h3 className="kb-doc-title" title={doc.title}>{doc.title}</h3>
                      <KbVisibilityBadge doc={doc} />
                      <KbIndexStatusBadge
                        doc={doc}
                        onRetry={handleRetryIndex}
                        retrying={retryingIds.has(doc.id)}
                      />
                    </div>

                    {doc.description ? (
                      <p className="kb-doc-desc">{doc.description}</p>
                    ) : null}

                    <div className="kb-doc-meta">
                      {showFileName ? (
                        <span className="kb-doc-filename" title={doc.fileName}>
                          <Icon.File size={12} /> {doc.fileName}
                        </span>
                      ) : null}
                      <span>{formatFileSize(doc.fileSize)}</span>
                      <span>上传人：{doc.ownerName}</span>
                      <span>更新于 {formatDateTime(doc.updatedAt || doc.createdAt)}</span>
                    </div>

                    {tagList.length > 0 ? (
                      <div className="kb-doc-tags">
                        {tagList.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className="kb-tag-chip"
                            onClick={() => setQuery(tag)}
                            title={`按标签「${tag}」筛选`}
                          >
                            #{tag}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="kb-doc-actions">
                    {doc.canPreview ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setPreviewDoc(doc)}
                      >
                        <Icon.Eye size={13} /> 预览
                      </button>
                    ) : null}
                    <a
                      className="btn btn-secondary btn-sm"
                      href={getKbDocumentUrl(doc.id, "download")}
                      download={doc.fileName}
                    >
                      <Icon.Download size={13} /> 下载
                    </a>
                    <button
                      type="button"
                      className="btn btn-ai-subtle btn-sm"
                      onClick={() => onAskAi?.(`请结合知识库文档《${doc.title}》回答：`, { autoSend: false, newChat: true })}
                    >
                      <Icon.Sparkles size={13} /> 问 AI
                    </button>
                    {doc.canManage ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title="编辑标题、摘要与权限"
                          onClick={() => setDocModal({ open: true, mode: "edit", doc })}
                        >
                          <Icon.Edit size={13} /> 权限/编辑
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon btn-sm kb-delete-btn"
                          title="删除文档"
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
      </div>

      {/* Upload / Edit & ACL Modal */}
      <KbDocModal
        open={docModal.open}
        mode={docModal.mode}
        initialDoc={docModal.doc}
        defaultScope={scope}
        defaultMajorDeptId={effectiveMajorDeptId}
        currentUser={currentUser}
        isSuperAdmin={isSuperAdmin}
        majorDepartments={majorDepartments}
        actorMajorDeptId={actorMajorDeptId}
        mentionUsers={mentionUsers}
        onClose={() => setDocModal({ open: false, mode: "upload", doc: null })}
        onSaved={() => loadDocuments({ silent: true })}
        onToast={onToast}
      />

      {/* Safe In-App Preview Modal (PDF / Image / Plaintext) */}
      <Modal
        open={Boolean(previewDoc)}
        onClose={() => setPreviewDoc(null)}
        title={previewDoc?.title || "文件预览"}
        subtitle={previewDoc ? `${previewDoc.fileName} · ${formatFileSize(previewDoc.fileSize)} · ${previewDoc.scopeLabel}` : ""}
        width={880}
        footer={previewDoc ? (
          <>
            <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
              上传人：{previewDoc.ownerName}
            </span>
            <div style={{ display: "flex", gap: 8 }}>
              <a
                className="btn btn-secondary"
                href={getKbDocumentUrl(previewDoc.id, "preview")}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Icon.ExternalLink size={14} /> 新窗口打开
              </a>
              <a
                className="btn btn-primary"
                href={getKbDocumentUrl(previewDoc.id, "download")}
                download={previewDoc.fileName}
              >
                <Icon.Download size={14} /> 下载原件
              </a>
            </div>
          </>
        ) : null}
      >
        {previewDoc ? (
          <div className="kb-preview-stage">
            {isImageDoc(previewDoc) ? (
              <img
                src={getKbDocumentUrl(previewDoc.id, "preview")}
                alt={previewDoc.title}
                className="kb-preview-img"
              />
            ) : (
              <iframe
                title={previewDoc.title}
                src={getKbDocumentUrl(previewDoc.id, "preview")}
                className="kb-preview-frame"
              />
            )}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
