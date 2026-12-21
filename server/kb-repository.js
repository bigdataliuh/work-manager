import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { isSuperAdmin, maskUsernameForActor } from "./auth-repository.js";
import {
  classifyBailianFileSupport,
  deleteBailianDocument,
  describeBailianFile,
  getBailianIndexJobStatus,
  loadKbRuntimeConfig,
  retrieveFromBailianIndex,
  submitBailianIndexAddJob,
  uploadBufferToBailianDataCenter
} from "./bailian-kb-client.js";
import { getDbPool } from "./db.js";
import { listDepartments } from "./org-repository.js";

export const KB_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
export const VALID_KB_SCOPES = new Set(["company", "department", "personal", "custom"]);

const INLINE_PREVIEW_MIMES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "text/plain",
  "text/markdown"
]);

const EXT_TO_MIME = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".wps": "application/octet-stream",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".zip": "application/zip"
};

export function resolveKbStorageDir() {
  const configured = String(process.env.KB_STORAGE_DIR || "").trim();
  if (configured) return path.resolve(configured);
  if (process.platform === "win32") {
    return path.resolve(process.cwd(), "data", "kb-files");
  }
  return "/var/lib/work-manager/kb-files";
}

export function isPreviewableMime(mimeType, fileExt = "") {
  const baseMime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (INLINE_PREVIEW_MIMES.has(baseMime)) return true;
  const ext = String(fileExt || "").toLowerCase();
  return ext === ".pdf" || ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".gif" || ext === ".webp" || ext === ".txt" || ext === ".md";
}

export function inferSafeMimeType(fileName, rawMime = "") {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  const clean = String(rawMime || "").split(";")[0].trim().toLowerCase();
  // Never serve HTML/SVG inline as executable content
  if (!clean || clean === "text/html" || clean === "image/svg+xml" || clean === "application/xhtml+xml") {
    return "application/octet-stream";
  }
  return clean.slice(0, 120);
}

// ---- Top-Level ("Major") Department Resolution ----

export function resolveMajorDepartmentId(departmentId, departments = []) {
  const startId = Number(departmentId);
  if (!Number.isInteger(startId) || startId <= 0) return null;
  const byId = new Map((departments || []).map((d) => [Number(d.id), d]));
  let cursor = byId.get(startId);
  if (!cursor) return null;
  const visited = new Set([cursor.id]);
  while (cursor.parentId && byId.has(Number(cursor.parentId))) {
    const parent = byId.get(Number(cursor.parentId));
    if (visited.has(parent.id)) break;
    visited.add(parent.id);
    cursor = parent;
  }
  return Number(cursor.id);
}

export function buildMajorDepartmentList(departments = []) {
  const all = Array.isArray(departments) ? departments : [];
  const roots = all
    .filter((d) => !d.parentId)
    .sort((a, b) => (Number(a.sortOrder || 0) - Number(b.sortOrder || 0)) || (Number(a.id) - Number(b.id)));

  const subNamesByRoot = new Map();
  const memberCountByRoot = new Map();
  for (const d of all) {
    const rootId = resolveMajorDepartmentId(d.id, all);
    if (!rootId) continue;
    memberCountByRoot.set(rootId, (memberCountByRoot.get(rootId) || 0) + Number(d.memberCount || 0));
    if (d.id !== rootId) {
      if (!subNamesByRoot.has(rootId)) subNamesByRoot.set(rootId, []);
      subNamesByRoot.get(rootId).push(d.name);
    }
  }

  return roots.map((r) => ({
    id: Number(r.id),
    name: r.name,
    description: r.description || "",
    sortOrder: Number(r.sortOrder || 0),
    memberCount: memberCountByRoot.get(Number(r.id)) || 0,
    subDeptNames: subNamesByRoot.get(Number(r.id)) || []
  }));
}

// ---- Strict Permission Matrix (Pure Helpers for Testing + Enforcement) ----

export function canActorViewKbDoc(actor, doc, { actorMajorDeptId = null, aclDeptIds = new Set(), aclUserIds = new Set() } = {}) {
  if (!actor || !doc) return false;
  if (Number(doc.ownerUserId) === Number(actor.id)) return true;
  if (doc.scopeType === "company") return true;
  if (doc.scopeType === "personal") return false;
  if (doc.scopeType === "department") {
    if (isSuperAdmin(actor)) return true;
    return Boolean(actorMajorDeptId && doc.majorDepartmentId && Number(actorMajorDeptId) === Number(doc.majorDepartmentId));
  }
  if (doc.scopeType === "custom") {
    if (aclUserIds.has(Number(actor.id))) return true;
    if (actorMajorDeptId && aclDeptIds.has(Number(actorMajorDeptId))) return true;
    return false;
  }
  return false;
}

export function canActorManageKbDoc(actor, doc, { actorMajorDeptId = null } = {}) {
  if (!actor || !doc) return false;
  if (Number(doc.ownerUserId) === Number(actor.id)) return true;
  if (doc.scopeType === "personal") return false;
  if (isSuperAdmin(actor)) return true;
  if (doc.scopeType === "department") {
    return Boolean(
      actor.deptRole === "manager" &&
      actorMajorDeptId &&
      doc.majorDepartmentId &&
      Number(actorMajorDeptId) === Number(doc.majorDepartmentId)
    );
  }
  return false;
}

// ---- Schema ----

export async function ensureKbSchema() {
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kb_documents (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      description VARCHAR(1000) NOT NULL DEFAULT '',
      tags VARCHAR(300) NOT NULL DEFAULT '',
      file_name VARCHAR(255) NOT NULL,
      file_ext VARCHAR(24) NOT NULL DEFAULT '',
      mime_type VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
      file_size BIGINT UNSIGNED NOT NULL DEFAULT 0,
      file_sha256 CHAR(64) NOT NULL DEFAULT '',
      storage_key VARCHAR(255) NOT NULL,
      scope_type VARCHAR(20) NOT NULL DEFAULT 'personal',
      major_department_id INT UNSIGNED NULL DEFAULT NULL,
      owner_user_id INT UNSIGNED NOT NULL,
      index_mode VARCHAR(20) NOT NULL DEFAULT 'native',
      bailian_file_id VARCHAR(128) NULL DEFAULT NULL,
      bailian_job_id VARCHAR(128) NULL DEFAULT NULL,
      index_status VARCHAR(24) NOT NULL DEFAULT 'pending',
      index_error VARCHAR(500) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_kb_scope_dept (scope_type, major_department_id, updated_at),
      INDEX idx_kb_owner (owner_user_id, updated_at),
      INDEX idx_kb_bailian_file (bailian_file_id),
      INDEX idx_kb_status (index_status),
      CONSTRAINT fk_kb_doc_dept FOREIGN KEY (major_department_id) REFERENCES departments(id) ON DELETE SET NULL,
      CONSTRAINT fk_kb_doc_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS kb_doc_acl (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      document_id BIGINT UNSIGNED NOT NULL,
      target_type VARCHAR(16) NOT NULL,
      target_id INT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_kb_acl (document_id, target_type, target_id),
      INDEX idx_kb_acl_target (target_type, target_id),
      CONSTRAINT fk_kb_acl_doc FOREIGN KEY (document_id) REFERENCES kb_documents(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

// ---- Storage Helpers ----

function resolveSafeFilePath(storageKey) {
  const rootDir = resolveKbStorageDir();
  const normalizedKey = String(storageKey || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalizedKey || normalizedKey.includes("..")) {
    throw Object.assign(new Error("无效的文件存储路径"), { code: "INVALID_STORAGE_KEY" });
  }
  const fullPath = path.resolve(rootDir, normalizedKey);
  if (!fullPath.startsWith(path.resolve(rootDir) + path.sep)) {
    throw Object.assign(new Error("非法的文件路径访问"), { code: "INVALID_STORAGE_KEY" });
  }
  return fullPath;
}

async function writeBufferToStorage(fileName, buffer) {
  const now = new Date();
  const ym = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
  const rawExt = path.extname(String(fileName || "")).toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 16);
  const storageKey = `${ym}/${Date.now().toString(36)}-${crypto.randomBytes(8).toString("hex")}${rawExt}`;
  const fullPath = resolveSafeFilePath(storageKey);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, buffer);
  return { storageKey, fullPath };
}

async function removeFileFromStorage(storageKey) {
  if (!storageKey) return;
  try {
    const fullPath = resolveSafeFilePath(storageKey);
    await fs.unlink(fullPath);
  } catch {
    // Ignore missing file on disk
  }
}

// ---- Normalization & Hydration ----

function scopeLabelForDoc(doc, deptNameById) {
  if (doc.scopeType === "company") return "公司知识库";
  if (doc.scopeType === "department") {
    const dName = doc.majorDepartmentId ? (deptNameById.get(Number(doc.majorDepartmentId)) || "部门") : "部门";
    return `${dName}知识库`;
  }
  if (doc.scopeType === "custom") return "定向共享知识";
  return "个人知识库";
}

function hydrateDocRow(row, { actor, actorMajorDeptId, aclByDocId, deptNameById, userNameById }) {
  const docId = Number(row.id);
  const aclEntries = aclByDocId.get(docId) || [];
  const aclDeptIds = new Set();
  const aclUserIds = new Set();
  const sharedDepartments = [];
  const sharedUsers = [];

  for (const entry of aclEntries) {
    if (entry.targetType === "department") {
      aclDeptIds.add(entry.targetId);
      sharedDepartments.push({
        id: entry.targetId,
        name: deptNameById.get(entry.targetId) || `部门#${entry.targetId}`
      });
    } else if (entry.targetType === "user") {
      aclUserIds.add(entry.targetId);
      sharedUsers.push({
        id: entry.targetId,
        displayName: userNameById.get(entry.targetId) || `成员#${entry.targetId}`
      });
    }
  }

  const base = {
    id: docId,
    title: row.title,
    description: row.description || "",
    tags: row.tags || "",
    fileName: row.file_name,
    fileExt: row.file_ext || "",
    mimeType: row.mime_type || "application/octet-stream",
    fileSize: Number(row.file_size || 0),
    storageKey: row.storage_key,
    scopeType: row.scope_type,
    majorDepartmentId: row.major_department_id ? Number(row.major_department_id) : null,
    majorDepartmentName: row.major_department_id ? (deptNameById.get(Number(row.major_department_id)) || "") : "",
    ownerUserId: Number(row.owner_user_id),
    ownerName: row.owner_display_name || row.owner_username || "",
    ownerUsername: maskUsernameForActor(actor, row.owner_username || ""),
    indexMode: row.index_mode || "native",
    bailianFileId: row.bailian_file_id || null,
    bailianJobId: row.bailian_job_id || null,
    indexStatus: row.index_status || "pending",
    indexError: row.index_error || "",
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    sharedDepartments,
    sharedUsers,
    _aclDeptIds: aclDeptIds,
    _aclUserIds: aclUserIds
  };

  return {
    ...base,
    scopeLabel: scopeLabelForDoc(base, deptNameById),
    canPreview: isPreviewableMime(base.mimeType, base.fileExt),
    canManage: canActorManageKbDoc(actor, base, { actorMajorDeptId }),
    downloadUrl: `/api/kb/documents/${docId}/download`,
    previewUrl: isPreviewableMime(base.mimeType, base.fileExt) ? `/api/kb/documents/${docId}/preview` : null
  };
}

function presentDocForClient(doc) {
  const { storageKey: _sk, bailianFileId: _bf, bailianJobId: _bj, _aclDeptIds: _ad, _aclUserIds: _au, ...rest } = doc;
  return rest;
}

async function loadAllDocsWithContext(actor) {
  const pool = getDbPool();
  const [departments, [docRows], [aclRows], [userRows]] = await Promise.all([
    listDepartments(),
    pool.query(`
      SELECT d.*, u.display_name AS owner_display_name, u.username AS owner_username
        FROM kb_documents d
        JOIN users u ON u.id = d.owner_user_id
       ORDER BY d.updated_at DESC, d.id DESC
    `),
    pool.query("SELECT document_id, target_type, target_id FROM kb_doc_acl"),
    pool.query("SELECT id, display_name, username FROM users")
  ]);

  const deptNameById = new Map(departments.map((d) => [Number(d.id), d.name]));
  const userNameById = new Map(userRows.map((u) => [Number(u.id), u.display_name || u.username]));
  const aclByDocId = new Map();
  for (const r of aclRows) {
    const id = Number(r.document_id);
    if (!aclByDocId.has(id)) aclByDocId.set(id, []);
    aclByDocId.get(id).push({ targetType: r.target_type, targetId: Number(r.target_id) });
  }

  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const majorDepartments = buildMajorDepartmentList(departments);
  const hydrated = docRows.map((row) =>
    hydrateDocRow(row, { actor, actorMajorDeptId, aclByDocId, deptNameById, userNameById })
  );

  return { departments, majorDepartments, actorMajorDeptId, deptNameById, hydrated };
}

// ---- Query & Management ----

export async function listKbOverviewAndDocs(actor, {
  scope = "all", // "company" | "department" | "personal" | "shared" | "all"
  majorDepartmentId = null,
  query = "",
  fileGroup = "all" // "all" | "doc" | "sheet" | "slide" | "image" | "other"
} = {}) {
  const { majorDepartments, actorMajorDeptId, hydrated } = await loadAllDocsWithContext(actor);

  const visible = hydrated.filter((doc) =>
    canActorViewKbDoc(actor, doc, {
      actorMajorDeptId,
      aclDeptIds: doc._aclDeptIds,
      aclUserIds: doc._aclUserIds
    })
  );

  // Per-tier counts across all accessible docs
  const counts = {
    company: 0,
    department: 0,
    personal: 0,
    shared: 0,
    myUploads: 0,
    byMajorDept: {}
  };
  for (const d of visible) {
    if (d.ownerUserId === Number(actor.id)) counts.myUploads += 1;
    if (d.scopeType === "company") {
      counts.company += 1;
    } else if (d.scopeType === "department") {
      counts.department += 1;
      if (d.majorDepartmentId) {
        counts.byMajorDept[d.majorDepartmentId] = (counts.byMajorDept[d.majorDepartmentId] || 0) + 1;
      }
    } else if (d.scopeType === "personal") {
      counts.personal += 1;
    } else if (d.scopeType === "custom") {
      if (d.ownerUserId === Number(actor.id)) {
        counts.personal += 1;
      }
      const isRecipient = d._aclUserIds.has(Number(actor.id)) || (actorMajorDeptId && d._aclDeptIds.has(Number(actorMajorDeptId)));
      if (isRecipient && d.ownerUserId !== Number(actor.id)) {
        counts.shared += 1;
      }
      // Also surface dept-targeted custom docs inside that department's count
      for (const targetDeptId of d._aclDeptIds) {
        if (isSuperAdmin(actor) || (actorMajorDeptId && Number(actorMajorDeptId) === Number(targetDeptId))) {
          counts.byMajorDept[targetDeptId] = (counts.byMajorDept[targetDeptId] || 0) + 1;
        }
      }
    }
  }

  const targetDeptId = majorDepartmentId ? Number(majorDepartmentId) : null;
  const q = String(query || "").trim().toLowerCase();

  const filtered = visible.filter((doc) => {
    if (scope === "company" && doc.scopeType !== "company") return false;
    if (scope === "department") {
      const effectiveDept = targetDeptId || actorMajorDeptId;
      const isDeptDoc = doc.scopeType === "department" && (!effectiveDept || Number(doc.majorDepartmentId) === Number(effectiveDept));
      const isCustomForDept = doc.scopeType === "custom" && effectiveDept && doc._aclDeptIds.has(Number(effectiveDept));
      if (!isDeptDoc && !isCustomForDept) return false;
    }
    if (scope === "personal") {
      if (doc.ownerUserId !== Number(actor.id)) return false;
      if (doc.scopeType !== "personal" && doc.scopeType !== "custom") return false;
    }
    if (scope === "shared") {
      if (doc.scopeType !== "custom" || doc.ownerUserId === Number(actor.id)) return false;
    }
    if (fileGroup !== "all") {
      const ext = doc.fileExt.toLowerCase();
      if (fileGroup === "doc" && ![".pdf", ".doc", ".docx", ".wps", ".txt", ".md", ".markdown", ".html", ".htm"].includes(ext)) return false;
      if (fileGroup === "sheet" && ![".xls", ".xlsx", ".csv"].includes(ext)) return false;
      if (fileGroup === "slide" && ![".ppt", ".pptx"].includes(ext)) return false;
      if (fileGroup === "image" && ![".png", ".jpg", ".jpeg", ".bmp", ".gif", ".webp"].includes(ext)) return false;
      if (fileGroup === "other" && [".pdf", ".doc", ".docx", ".wps", ".txt", ".md", ".markdown", ".html", ".htm", ".xls", ".xlsx", ".csv", ".ppt", ".pptx", ".png", ".jpg", ".jpeg", ".bmp", ".gif", ".webp"].includes(ext)) return false;
    }
    if (q) {
      const hay = [doc.title, doc.fileName, doc.description, doc.tags, doc.ownerName, doc.majorDepartmentName]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const kbCfg = await loadKbRuntimeConfig();
  return {
    ragReady: kbCfg.ready,
    actorMajorDeptId,
    majorDepartments,
    counts,
    documents: filtered.map(presentDocForClient)
  };
}

export async function getKbDocumentForActor(actor, documentId, { requireManage = false } = {}) {
  const docId = Number(documentId);
  if (!Number.isInteger(docId) || docId <= 0) {
    throw Object.assign(new Error("无效的知识库文档 ID"), { code: "INVALID_DOCUMENT_ID" });
  }
  const { actorMajorDeptId, hydrated } = await loadAllDocsWithContext(actor);
  const doc = hydrated.find((d) => d.id === docId);
  if (!doc) {
    throw Object.assign(new Error("该知识库文档不存在或已被删除"), { code: "NOT_FOUND" });
  }
  const allowed = requireManage
    ? canActorManageKbDoc(actor, doc, { actorMajorDeptId })
    : canActorViewKbDoc(actor, doc, {
        actorMajorDeptId,
        aclDeptIds: doc._aclDeptIds,
        aclUserIds: doc._aclUserIds
      });
  if (!allowed) {
    throw Object.assign(new Error(requireManage ? "你没有权限编辑或删除该文档" : "你没有权限查看该文档"), { code: "FORBIDDEN" });
  }
  return doc;
}

export async function readKbDocumentFileForActor(actor, documentId) {
  const doc = await getKbDocumentForActor(actor, documentId, { requireManage: false });
  const fullPath = resolveSafeFilePath(doc.storageKey);
  const stat = await fs.stat(fullPath).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw Object.assign(new Error("原文件在服务器上不存在，请联系管理员"), { code: "FILE_MISSING" });
  }
  return { doc, fullPath, fileSize: stat.size };
}

function normalizeScopeInput({ actor, departments, scopeType, majorDepartmentId, sharedDepartmentIds, sharedUserIds }) {
  const cleanScope = String(scopeType || "personal").trim().toLowerCase();
  if (!VALID_KB_SCOPES.has(cleanScope)) {
    throw Object.assign(new Error("无效的可见范围类型"), { code: "INVALID_SCOPE" });
  }
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const validMajorIds = new Set(departments.filter((d) => !d.parentId).map((d) => Number(d.id)));

  let resolvedMajorDeptId = null;
  const aclDepts = [];
  const aclUsers = [];

  if (cleanScope === "department") {
    const requested = majorDepartmentId ? resolveMajorDepartmentId(majorDepartmentId, departments) : null;
    if (requested && isSuperAdmin(actor) && validMajorIds.has(requested)) {
      resolvedMajorDeptId = requested;
    } else if (actorMajorDeptId && validMajorIds.has(actorMajorDeptId)) {
      resolvedMajorDeptId = actorMajorDeptId;
    } else {
      throw Object.assign(new Error("你尚未归属具体大部门，请选择全员公开、个人私密或自定义共享"), { code: "NO_DEPARTMENT" });
    }
  } else if (cleanScope === "custom") {
    const rawDepts = Array.isArray(sharedDepartmentIds) ? sharedDepartmentIds : [];
    const rawUsers = Array.isArray(sharedUserIds) ? sharedUserIds : [];
    const deptSet = new Set();
    for (const rawId of rawDepts) {
      const majorId = resolveMajorDepartmentId(rawId, departments);
      if (majorId && validMajorIds.has(majorId)) deptSet.add(majorId);
    }
    const userSet = new Set();
    for (const rawUid of rawUsers) {
      const uid = Number(rawUid);
      if (Number.isInteger(uid) && uid > 0 && uid !== Number(actor.id)) userSet.add(uid);
    }
    if (!deptSet.size && !userSet.size) {
      throw Object.assign(new Error("自定义共享请至少选择一个大部门或一位同事"), { code: "EMPTY_CUSTOM_ACL" });
    }
    aclDepts.push(...deptSet);
    aclUsers.push(...userSet);
    resolvedMajorDeptId = actorMajorDeptId || null;
  } else if (cleanScope === "company") {
    resolvedMajorDeptId = actorMajorDeptId || null;
  } else {
    resolvedMajorDeptId = actorMajorDeptId || null;
  }

  return { scopeType: cleanScope, majorDepartmentId: resolvedMajorDeptId, aclDepts, aclUsers };
}

function buildMetaCardBuffer(doc) {
  const lines = [
    `文档标题：${doc.title}`,
    `原始文件名：${doc.fileName}`,
    `文件格式：${doc.fileExt || "未知"}`,
    `知识归属：${doc.scopeLabel || doc.scopeType}`,
    doc.majorDepartmentName ? `所属大部门：${doc.majorDepartmentName}` : "",
    doc.ownerName ? `上传人：${doc.ownerName}` : "",
    doc.tags ? `关键词标签：${doc.tags}` : "",
    doc.description ? `内容说明：\n${doc.description}` : "",
    "说明：该条目为非文本/工程类附件原件的索引说明卡，可前往工作台知识库直接下载完整原文件。"
  ].filter(Boolean);
  return Buffer.from(lines.join("\n"), "utf8");
}

async function indexSingleDocumentToBailian(documentId, { replaceExisting = false } = {}) {
  const pool = getDbPool();
  const [rows] = await pool.query(`
    SELECT d.*, u.display_name AS owner_display_name, u.username AS owner_username, dept.name AS dept_name
      FROM kb_documents d
      JOIN users u ON u.id = d.owner_user_id
      LEFT JOIN departments dept ON dept.id = d.major_department_id
     WHERE d.id = ? LIMIT 1
  `, [documentId]);
  if (!rows.length) return;
  const row = rows[0];

  const config = await loadKbRuntimeConfig();
  if (!config.ready) {
    await pool.query(
      "UPDATE kb_documents SET index_status = 'unconfigured', index_error = '' WHERE id = ?",
      [documentId]
    );
    return;
  }

  if (replaceExisting && row.bailian_file_id) {
    await deleteBailianDocument(config, row.bailian_file_id);
  }

  try {
    const support = classifyBailianFileSupport(row.file_name, Number(row.file_size || 0));
    let uploadBuf;
    let uploadName;
    let indexMode;

    if (support.nativeSupported) {
      const fullPath = resolveSafeFilePath(row.storage_key);
      uploadBuf = await fs.readFile(fullPath);
      uploadName = row.file_name;
      indexMode = "native";
    } else {
      uploadBuf = buildMetaCardBuffer({
        title: row.title,
        fileName: row.file_name,
        fileExt: row.file_ext,
        scopeType: row.scope_type,
        scopeLabel: row.scope_type === "company" ? "公司知识库" : (row.dept_name ? `${row.dept_name}知识库` : "个人知识库"),
        majorDepartmentName: row.dept_name || "",
        ownerName: row.owner_display_name || row.owner_username || "",
        tags: row.tags || "",
        description: row.description || ""
      });
      uploadName = `kb_meta_${documentId}.txt`;
      indexMode = "meta_card";
    }

    const { fileId } = await uploadBufferToBailianDataCenter(config, {
      fileName: uploadName,
      buffer: uploadBuf
    });

    await pool.query(
      "UPDATE kb_documents SET index_mode = ?, bailian_file_id = ?, bailian_job_id = NULL, index_status = 'parsing', index_error = '' WHERE id = ?",
      [indexMode, fileId, documentId]
    );
  } catch (err) {
    console.error(`[kb] Bailian upload failed for doc #${documentId}:`, err?.message || err);
    await pool.query(
      "UPDATE kb_documents SET index_status = 'failed', index_error = ? WHERE id = ?",
      [String(err?.message || "上传至百炼解析失败").slice(0, 480), documentId]
    );
  }
}

export async function createKbDocument(actor, {
  fileName,
  mimeType,
  buffer,
  title = "",
  description = "",
  tags = "",
  scopeType = "personal",
  majorDepartmentId = null,
  sharedDepartmentIds = [],
  sharedUserIds = []
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw Object.assign(new Error("请选择要上传的文件"), { code: "EMPTY_FILE" });
  }
  if (buffer.length > KB_MAX_FILE_BYTES) {
    throw Object.assign(new Error("单个文件不能超过 50 MB"), { code: "FILE_TOO_LARGE" });
  }

  const cleanFileName = path.basename(String(fileName || "").trim()).replace(/[\r\n\t]/g, "").slice(0, 240);
  if (!cleanFileName) {
    throw Object.assign(new Error("无效的文件名"), { code: "INVALID_FILE_NAME" });
  }
  const fileExt = path.extname(cleanFileName).toLowerCase().slice(0, 24);
  const defaultTitle = cleanFileName.slice(0, cleanFileName.length - fileExt.length) || cleanFileName;
  const cleanTitle = String(title || defaultTitle).trim().slice(0, 200);
  if (!cleanTitle) {
    throw Object.assign(new Error("文档标题不能为空"), { code: "INVALID_TITLE" });
  }
  const cleanDesc = String(description || "").trim().slice(0, 1000);
  const cleanTags = String(tags || "").trim().slice(0, 300);
  const safeMime = inferSafeMimeType(cleanFileName, mimeType);
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");

  const departments = await listDepartments();
  const normalizedScope = normalizeScopeInput({
    actor,
    departments,
    scopeType,
    majorDepartmentId,
    sharedDepartmentIds,
    sharedUserIds
  });

  const { storageKey } = await writeBufferToStorage(cleanFileName, buffer);
  const kbCfg = await loadKbRuntimeConfig();
  const support = classifyBailianFileSupport(cleanFileName, buffer.length);
  const initialIndexMode = support.nativeSupported ? "native" : "meta_card";
  const initialStatus = kbCfg.ready ? "pending" : "unconfigured";

  const pool = getDbPool();
  const conn = await pool.getConnection();
  let insertedId;
  try {
    await conn.beginTransaction();
    const [result] = await conn.query(
      `INSERT INTO kb_documents
        (title, description, tags, file_name, file_ext, mime_type, file_size, file_sha256, storage_key,
         scope_type, major_department_id, owner_user_id, index_mode, index_status, index_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')`,
      [
        cleanTitle,
        cleanDesc,
        cleanTags,
        cleanFileName,
        fileExt,
        safeMime,
        buffer.length,
        sha256,
        storageKey,
        normalizedScope.scopeType,
        normalizedScope.majorDepartmentId,
        Number(actor.id),
        initialIndexMode,
        initialStatus
      ]
    );
    insertedId = Number(result.insertId);

    const aclValues = [
      ...normalizedScope.aclDepts.map((did) => [insertedId, "department", did]),
      ...normalizedScope.aclUsers.map((uid) => [insertedId, "user", uid])
    ];
    if (aclValues.length) {
      await conn.query("INSERT INTO kb_doc_acl (document_id, target_type, target_id) VALUES ?", [aclValues]);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    await removeFileFromStorage(storageKey);
    throw err;
  } finally {
    conn.release();
  }

  if (kbCfg.ready) {
    // Asynchronous upload to Bailian so the user gets immediate upload feedback
    setImmediate(() => {
      indexSingleDocumentToBailian(insertedId).catch((err) => {
        console.error("[kb] async index error:", err?.message || err);
      });
    });
  }

  const created = await getKbDocumentForActor(actor, insertedId, { requireManage: false });
  return presentDocForClient(created);
}

export async function updateKbDocument(actor, documentId, patch = {}) {
  const existing = await getKbDocumentForActor(actor, documentId, { requireManage: true });
  const departments = await listDepartments();

  const nextTitle = patch.title !== undefined ? String(patch.title || "").trim().slice(0, 200) : existing.title;
  if (!nextTitle) {
    throw Object.assign(new Error("文档标题不能为空"), { code: "INVALID_TITLE" });
  }
  const nextDesc = patch.description !== undefined ? String(patch.description || "").trim().slice(0, 1000) : existing.description;
  const nextTags = patch.tags !== undefined ? String(patch.tags || "").trim().slice(0, 300) : existing.tags;

  let nextScope = {
    scopeType: existing.scopeType,
    majorDepartmentId: existing.majorDepartmentId,
    aclDepts: [...existing._aclDeptIds],
    aclUsers: [...existing._aclUserIds]
  };
  let scopeChanged = false;
  if (patch.scopeType !== undefined || patch.majorDepartmentId !== undefined || patch.sharedDepartmentIds !== undefined || patch.sharedUserIds !== undefined) {
    scopeChanged = true;
    nextScope = normalizeScopeInput({
      actor,
      departments,
      scopeType: patch.scopeType !== undefined ? patch.scopeType : existing.scopeType,
      majorDepartmentId: patch.majorDepartmentId !== undefined ? patch.majorDepartmentId : existing.majorDepartmentId,
      sharedDepartmentIds: patch.sharedDepartmentIds !== undefined ? patch.sharedDepartmentIds : [...existing._aclDeptIds],
      sharedUserIds: patch.sharedUserIds !== undefined ? patch.sharedUserIds : [...existing._aclUserIds]
    });
  }

  const pool = getDbPool();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `UPDATE kb_documents
          SET title = ?, description = ?, tags = ?, scope_type = ?, major_department_id = ?
        WHERE id = ?`,
      [nextTitle, nextDesc, nextTags, nextScope.scopeType, nextScope.majorDepartmentId, existing.id]
    );
    if (scopeChanged) {
      await conn.query("DELETE FROM kb_doc_acl WHERE document_id = ?", [existing.id]);
      const aclValues = [
        ...nextScope.aclDepts.map((did) => [existing.id, "department", did]),
        ...nextScope.aclUsers.map((uid) => [existing.id, "user", uid])
      ];
      if (aclValues.length) {
        await conn.query("INSERT INTO kb_doc_acl (document_id, target_type, target_id) VALUES ?", [aclValues]);
      }
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  // If this is a metadata-card indexed binary file and its descriptive text changed, refresh its Bailian card
  const metaTextChanged = nextTitle !== existing.title || nextDesc !== existing.description || nextTags !== existing.tags;
  if (existing.indexMode === "meta_card" && metaTextChanged) {
    const kbCfg = await loadKbRuntimeConfig();
    if (kbCfg.ready) {
      setImmediate(() => {
        indexSingleDocumentToBailian(existing.id, { replaceExisting: true }).catch(() => {});
      });
    }
  }

  const updated = await getKbDocumentForActor(actor, existing.id, { requireManage: false });
  return presentDocForClient(updated);
}

export async function retryKbDocumentIndex(actor, documentId) {
  const existing = await getKbDocumentForActor(actor, documentId, { requireManage: true });
  const kbCfg = await loadKbRuntimeConfig();
  if (!kbCfg.ready) {
    throw Object.assign(new Error("阿里云百炼知识库尚未配置或未启用，请先在设置中心配置"), { code: "KB_NOT_CONFIGURED" });
  }
  const pool = getDbPool();
  await pool.query("UPDATE kb_documents SET index_status = 'pending', index_error = '' WHERE id = ?", [existing.id]);
  setImmediate(() => {
    indexSingleDocumentToBailian(existing.id, { replaceExisting: Boolean(existing.bailianFileId) }).catch(() => {});
  });
  const refreshed = await getKbDocumentForActor(actor, existing.id, { requireManage: false });
  return presentDocForClient(refreshed);
}

export async function deleteKbDocument(actor, documentId) {
  const existing = await getKbDocumentForActor(actor, documentId, { requireManage: true });
  const pool = getDbPool();
  await pool.query("DELETE FROM kb_documents WHERE id = ?", [existing.id]);
  await removeFileFromStorage(existing.storageKey);

  if (existing.bailianFileId) {
    const config = await loadKbRuntimeConfig();
    if (config.configured) {
      setImmediate(() => {
        deleteBailianDocument(config, existing.bailianFileId).catch(() => {});
      });
    }
  }
  return { deletedId: existing.id };
}

// ---- Background Bailian Parse / Index Status Poller ----

let pollerTimer = null;
let pollingNow = false;

export async function advancePendingKbDocumentsOnce() {
  if (pollingNow) return;
  pollingNow = true;
  try {
    const pool = getDbPool();
    const [rows] = await pool.query(
      `SELECT id, bailian_file_id, bailian_job_id, index_status, updated_at
         FROM kb_documents
        WHERE index_status IN ('parsing', 'indexing')
        ORDER BY updated_at ASC
        LIMIT 12`
    );
    if (!rows.length) return;
    const config = await loadKbRuntimeConfig();
    if (!config.ready) return;

    const nowMs = Date.now();
    for (const row of rows) {
      const docId = Number(row.id);
      const ageMs = row.updated_at ? nowMs - new Date(row.updated_at).getTime() : 0;
      if (ageMs > 20 * 60 * 1000) {
        await pool.query(
          "UPDATE kb_documents SET index_status = 'failed', index_error = '百炼解析或建索引超时，请点击重新解析' WHERE id = ?",
          [docId]
        );
        continue;
      }

      try {
        if (row.index_status === "parsing" && row.bailian_file_id) {
          const desc = await describeBailianFile(config, row.bailian_file_id);
          if (desc.status === "PARSE_SUCCESS") {
            const { jobId } = await submitBailianIndexAddJob(config, [row.bailian_file_id]);
            await pool.query(
              "UPDATE kb_documents SET bailian_job_id = ?, index_status = 'indexing', index_error = '' WHERE id = ?",
              [jobId, docId]
            );
          } else if (desc.status === "PARSE_FAILED" || desc.status === "FILE_IS_EXPIRED") {
            await pool.query(
              "UPDATE kb_documents SET index_status = 'failed', index_error = ? WHERE id = ?",
              [`百炼文档解析失败（${desc.status}）`, docId]
            );
          }
        } else if (row.index_status === "indexing" && row.bailian_job_id) {
          const st = await getBailianIndexJobStatus(config, row.bailian_job_id);
          if (st.status === "COMPLETED") {
            const docStatus = st.documents.find((d) => String(d.DocId || d.docId || "") === String(row.bailian_file_id));
            const failedDoc = docStatus && String(docStatus.Status || docStatus.status || "").toUpperCase() === "INSERT_ERROR";
            if (failedDoc) {
              await pool.query(
                "UPDATE kb_documents SET index_status = 'failed', index_error = ? WHERE id = ?",
                [String(docStatus.Message || docStatus.message || "文档入库失败").slice(0, 480), docId]
              );
            } else {
              await pool.query(
                "UPDATE kb_documents SET index_status = 'ready', index_error = '' WHERE id = ?",
                [docId]
              );
            }
          } else if (st.status === "FAILED") {
            await pool.query(
              "UPDATE kb_documents SET index_status = 'failed', index_error = '百炼知识库建索引任务失败，请重试' WHERE id = ?",
              [docId]
            );
          }
        }
      } catch (err) {
        console.warn(`[kb-poller] doc #${docId} poll error:`, err?.message || err);
      }
    }
  } finally {
    pollingNow = false;
  }
}

export function startKbIndexPoller() {
  if (pollerTimer) return;
  pollerTimer = setInterval(() => {
    advancePendingKbDocumentsOnce().catch((err) => {
      console.warn("[kb-poller] tick error:", err?.message || err);
    });
  }, 8000);
  if (typeof pollerTimer.unref === "function") pollerTimer.unref();
}

export function stopKbIndexPoller() {
  if (!pollerTimer) return;
  clearInterval(pollerTimer);
  pollerTimer = null;
}

// ---- Permission-Strict RAG + Metadata Search (for AI Agent & Global Search) ----

export async function searchKnowledgeBaseForActor(actor, {
  query = "",
  scope = "all", // "all" | "company" | "department" | "personal" | "shared"
  departmentId = null,
  topK = 6
} = {}) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) {
    return { ragEnabled: false, totalAccessibleDocs: 0, hits: [], matchedFiles: [] };
  }

  const { departments, actorMajorDeptId, hydrated } = await loadAllDocsWithContext(actor);
  const targetDeptId = departmentId ? resolveMajorDepartmentId(departmentId, departments) : null;

  const accessible = hydrated.filter((doc) => {
    if (!canActorViewKbDoc(actor, doc, {
      actorMajorDeptId,
      aclDeptIds: doc._aclDeptIds,
      aclUserIds: doc._aclUserIds
    })) {
      return false;
    }
    if (scope === "company") return doc.scopeType === "company";
    if (scope === "department") {
      const effDept = targetDeptId || actorMajorDeptId;
      if (!effDept) return doc.scopeType === "department";
      return (doc.scopeType === "department" && Number(doc.majorDepartmentId) === Number(effDept))
        || (doc.scopeType === "custom" && doc._aclDeptIds.has(Number(effDept)));
    }
    if (scope === "personal") {
      return doc.ownerUserId === Number(actor.id) && (doc.scopeType === "personal" || doc.scopeType === "custom");
    }
    if (scope === "shared") {
      return doc.scopeType === "custom" && doc.ownerUserId !== Number(actor.id);
    }
    if (targetDeptId) {
      return doc.scopeType === "company"
        || (doc.scopeType === "department" && Number(doc.majorDepartmentId) === Number(targetDeptId))
        || (doc.scopeType === "custom" && doc._aclDeptIds.has(Number(targetDeptId)));
    }
    return true;
  });

  if (!accessible.length) {
    return { ragEnabled: false, totalAccessibleDocs: 0, hits: [], matchedFiles: [] };
  }

  // 1. Metadata keyword match across all authorized docs (covers non-indexed / exact filename queries immediately)
  const terms = cleanQuery
    .toLowerCase()
    .split(/[\s,，。；;、/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1)
    .slice(0, 8);

  const matchedFiles = accessible
    .map((doc) => {
      const hay = `${doc.title} ${doc.fileName} ${doc.tags} ${doc.description} ${doc.majorDepartmentName} ${doc.ownerName}`.toLowerCase();
      let score = 0;
      if (hay.includes(cleanQuery.toLowerCase())) score += 5;
      for (const term of terms) {
        if (doc.title.toLowerCase().includes(term)) score += 3;
        else if (doc.tags.toLowerCase().includes(term)) score += 2;
        else if (hay.includes(term)) score += 1;
      }
      return { doc, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ doc }) => ({
      documentId: doc.id,
      title: doc.title,
      fileName: doc.fileName,
      scopeLabel: doc.scopeLabel,
      majorDepartmentName: doc.majorDepartmentName,
      ownerName: doc.ownerName,
      description: doc.description.slice(0, 200),
      tags: doc.tags,
      indexStatus: doc.indexStatus,
      downloadUrl: doc.downloadUrl
    }));

  // 2. Bailian semantic RAG retrieval, STRICTLY intersected with authorized bailianFileId map!
  const allowedByFileId = new Map();
  for (const doc of accessible) {
    if (doc.bailianFileId && doc.indexStatus === "ready") {
      allowedByFileId.set(String(doc.bailianFileId), doc);
    }
  }

  const config = await loadKbRuntimeConfig();
  const hits = [];
  let ragError = "";

  if (config.ready && allowedByFileId.size > 0) {
    try {
      const nodes = await retrieveFromBailianIndex(config, {
        query: cleanQuery,
        denseTopK: 50,
        sparseTopK: 50,
        enableReranking: true,
        rerankTopN: 20,
        rerankMinScore: 0.05
      });
      const limit = Math.min(10, Math.max(1, Number(topK || 6)));
      for (const node of nodes) {
        const authorizedDoc = allowedByFileId.get(String(node.docId));
        if (!authorizedDoc) continue; // HARD ACL GATE: never expose unauthorized chunks!
        hits.push({
          documentId: authorizedDoc.id,
          title: authorizedDoc.title,
          fileName: authorizedDoc.fileName,
          scopeLabel: authorizedDoc.scopeLabel,
          majorDepartmentName: authorizedDoc.majorDepartmentName,
          ownerName: authorizedDoc.ownerName,
          score: Number(node.score.toFixed(4)),
          excerpt: node.text.slice(0, 1200),
          downloadUrl: authorizedDoc.downloadUrl
        });
        if (hits.length >= limit) break;
      }
    } catch (err) {
      ragError = err?.message || "百炼知识库检索暂时不可用";
      console.warn("[kb] retrieveFromBailianIndex error:", ragError);
    }
  }

  return {
    ragEnabled: config.ready,
    ragError: ragError || undefined,
    totalAccessibleDocs: accessible.length,
    indexedAccessibleDocs: allowedByFileId.size,
    hits,
    matchedFiles
  };
}
