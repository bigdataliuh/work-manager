import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { loadAiRuntimeConfig } from "./ai-service.js";
import { isSuperAdmin, maskUsernameForActor } from "./auth-repository.js";
import {
  classifyBailianFileSupport,
  deleteBailianDocument,
  describeBailianFile,
  getBailianIndexJobStatus,
  loadKbRuntimeConfig,
  rerankAuthorizedCandidatesLocal,
  rerankTextsWithDashScope,
  retrieveFromBailianIndex,
  submitBailianIndexAddJob,
  uploadBufferToBailianDataCenter
} from "./bailian-kb-client.js";
import { getDbPool } from "./db.js";
import {
  extractKbPlainTextForAi,
  getKbPreviewKind,
  isStructuredPreviewKind,
  parseKbStructuredPreview
} from "./kb-office-preview.js";
import { listDepartments } from "./org-repository.js";

export const KB_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
export const KB_STORAGE_QUOTA_BYTES = Math.max(512, Number(process.env.KB_STORAGE_QUOTA_MB || 10240)) * 1024 * 1024; // default 10 GB
export const KB_REVIEW_STALE_DAYS = 365;
export const VALID_KB_SCOPES = new Set(["company", "department", "personal", "custom"]);
export const VALID_KB_FOLDER_SCOPES = new Set(["company", "department", "personal"]);

const DOC_EXTS = [".pdf", ".doc", ".docx", ".wps", ".txt", ".md", ".markdown", ".html", ".htm"];
const SHEET_EXTS = [".xls", ".xlsx", ".csv"];
const SLIDE_EXTS = [".ppt", ".pptx"];
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".bmp", ".gif", ".webp"];
const ALL_KNOWN_EXTS = [...DOC_EXTS, ...SHEET_EXTS, ...SLIDE_EXTS, ...IMAGE_EXTS];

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

const SORT_SQL_MAP = {
  updated_desc: "d.updated_at DESC, d.id DESC",
  created_desc: "d.created_at DESC, d.id DESC",
  size_desc: "d.file_size DESC, d.updated_at DESC, d.id DESC",
  title_asc: "d.title ASC, d.id DESC",
  popular_desc: "(d.ai_hit_count * 3 + d.view_count + d.download_count) DESC, d.updated_at DESC, d.id DESC"
};

export function resolveKbStorageDir() {
  const configured = String(process.env.KB_STORAGE_DIR || "").trim();
  if (configured) return path.resolve(configured);
  if (process.platform === "win32") {
    return path.resolve(process.cwd(), "data", "kb-files");
  }
  return "/var/lib/work-manager/kb-files";
}

export function resolveKbTempDir() {
  return path.join(resolveKbStorageDir(), ".tmp");
}

export function isPreviewableMime(mimeType, fileExt = "") {
  const baseMime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (INLINE_PREVIEW_MIMES.has(baseMime)) return true;
  return Boolean(getKbPreviewKind(mimeType, fileExt));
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

// ---- Strict Permission Matrix (Pure Helpers for Testing + SQL Parity) ----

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
  if (doc.scopeType === "department" || doc.scopeType === "company") {
    return Boolean(
      actor.deptRole === "manager" &&
      actorMajorDeptId &&
      doc.majorDepartmentId &&
      Number(actorMajorDeptId) === Number(doc.majorDepartmentId)
    );
  }
  return false;
}

export function canActorCreateKbFolder(actor, { scopeType, majorDepartmentId = null } = {}, { actorMajorDeptId = null } = {}) {
  if (!actor || !VALID_KB_FOLDER_SCOPES.has(scopeType)) return false;
  if (scopeType === "personal") return true;
  const targetDept = Number(majorDepartmentId || 0);
  if (!Number.isInteger(targetDept) || targetDept <= 0) return false;
  if (isSuperAdmin(actor)) return true;
  return Boolean(actorMajorDeptId && Number(actorMajorDeptId) === targetDept);
}

export function canActorManageKbFolder(actor, folder, { actorMajorDeptId = null } = {}) {
  if (!actor || !folder) return false;
  if (folder.scopeType === "personal") {
    return Number(folder.ownerUserId) === Number(actor.id);
  }
  if (isSuperAdmin(actor)) return true;
  if (Number(folder.createdBy) === Number(actor.id)) return true;
  return Boolean(
    actor.deptRole === "manager" &&
    actorMajorDeptId &&
    folder.majorDepartmentId &&
    Number(actorMajorDeptId) === Number(folder.majorDepartmentId)
  );
}

/**
 * Generates parameterized SQL WHERE predicate strictly matching canActorViewKbDoc().
 */
export function buildKbVisibilitySql(actor, actorMajorDeptId = null, alias = "d") {
  const actorId = Number(actor?.id || 0);
  const superAdmin = isSuperAdmin(actor);
  const hasMajorDept = Number.isInteger(Number(actorMajorDeptId)) && Number(actorMajorDeptId) > 0;
  const majorDept = hasMajorDept ? Number(actorMajorDeptId) : null;

  const clauses = [
    `${alias}.owner_user_id = ?`,
    `${alias}.scope_type = 'company'`
  ];
  const params = [actorId];

  if (superAdmin) {
    clauses.push(`${alias}.scope_type = 'department'`);
  } else if (hasMajorDept) {
    clauses.push(`(${alias}.scope_type = 'department' AND ${alias}.major_department_id = ?)`);
    params.push(majorDept);
  }

  if (hasMajorDept) {
    clauses.push(
      `(${alias}.scope_type = 'custom' AND (` +
      `EXISTS (SELECT 1 FROM kb_doc_acl a WHERE a.document_id = ${alias}.id AND a.target_type = 'user' AND a.target_id = ?) ` +
      `OR EXISTS (SELECT 1 FROM kb_doc_acl a WHERE a.document_id = ${alias}.id AND a.target_type = 'department' AND a.target_id = ?)` +
      `))`
    );
    params.push(actorId, majorDept);
  } else {
    clauses.push(
      `(${alias}.scope_type = 'custom' AND ` +
      `EXISTS (SELECT 1 FROM kb_doc_acl a WHERE a.document_id = ${alias}.id AND a.target_type = 'user' AND a.target_id = ?))`
    );
    params.push(actorId);
  }

  return { sql: `(${clauses.join(" OR ")})`, params };
}

// ---- Schema & Safe Idempotent Migrations ----

async function ensureColumnExists(pool, tableName, columnName, alterSql) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [tableName, columnName]
  );
  if (!rows.length) {
    await pool.query(alterSql);
  }
}

async function ensureIndexExists(pool, tableName, indexName, alterSql) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [tableName, indexName]
  );
  if (!rows.length) {
    await pool.query(alterSql);
  }
}

export async function ensureKbSchema() {
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kb_folders (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      scope_type VARCHAR(20) NOT NULL,
      major_department_id INT UNSIGNED NULL DEFAULT NULL,
      owner_user_id INT UNSIGNED NULL DEFAULT NULL,
      parent_id INT UNSIGNED NULL DEFAULT NULL,
      name VARCHAR(80) NOT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      created_by INT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_kb_folders_scope_dept (scope_type, major_department_id, parent_id, sort_order),
      INDEX idx_kb_folders_owner (scope_type, owner_user_id, parent_id, sort_order),
      CONSTRAINT fk_kb_folder_dept FOREIGN KEY (major_department_id) REFERENCES departments(id) ON DELETE CASCADE,
      CONSTRAINT fk_kb_folder_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_kb_folder_parent FOREIGN KEY (parent_id) REFERENCES kb_folders(id) ON DELETE SET NULL,
      CONSTRAINT fk_kb_folder_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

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
      folder_id INT UNSIGNED NULL DEFAULT NULL,
      owner_user_id INT UNSIGNED NOT NULL,
      updated_by_user_id INT UNSIGNED NULL DEFAULT NULL,
      version_no INT UNSIGNED NOT NULL DEFAULT 1,
      is_archived TINYINT(1) NOT NULL DEFAULT 0,
      archived_at TIMESTAMP NULL DEFAULT NULL,
      index_mode VARCHAR(20) NOT NULL DEFAULT 'native',
      bailian_file_id VARCHAR(128) NULL DEFAULT NULL,
      bailian_job_id VARCHAR(128) NULL DEFAULT NULL,
      index_status VARCHAR(24) NOT NULL DEFAULT 'pending',
      index_error VARCHAR(500) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_kb_scope_dept (scope_type, major_department_id, updated_at),
      INDEX idx_kb_archived_scope (is_archived, scope_type, major_department_id, updated_at),
      INDEX idx_kb_folder (folder_id, is_archived, updated_at),
      INDEX idx_kb_owner (owner_user_id, updated_at),
      INDEX idx_kb_bailian_file (bailian_file_id),
      INDEX idx_kb_status (index_status),
      CONSTRAINT fk_kb_doc_dept FOREIGN KEY (major_department_id) REFERENCES departments(id) ON DELETE SET NULL,
      CONSTRAINT fk_kb_doc_folder FOREIGN KEY (folder_id) REFERENCES kb_folders(id) ON DELETE SET NULL,
      CONSTRAINT fk_kb_doc_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  // Idempotent upgrades for existing live kb_documents tables
  await ensureColumnExists(pool, "kb_documents", "folder_id", "ALTER TABLE kb_documents ADD COLUMN folder_id INT UNSIGNED NULL DEFAULT NULL AFTER major_department_id");
  await ensureColumnExists(pool, "kb_documents", "updated_by_user_id", "ALTER TABLE kb_documents ADD COLUMN updated_by_user_id INT UNSIGNED NULL DEFAULT NULL AFTER owner_user_id");
  await ensureColumnExists(pool, "kb_documents", "version_no", "ALTER TABLE kb_documents ADD COLUMN version_no INT UNSIGNED NOT NULL DEFAULT 1 AFTER updated_by_user_id");
  await ensureColumnExists(pool, "kb_documents", "is_archived", "ALTER TABLE kb_documents ADD COLUMN is_archived TINYINT(1) NOT NULL DEFAULT 0 AFTER version_no");
  await ensureColumnExists(pool, "kb_documents", "archived_at", "ALTER TABLE kb_documents ADD COLUMN archived_at TIMESTAMP NULL DEFAULT NULL AFTER is_archived");
  await ensureColumnExists(pool, "kb_documents", "index_generation", "ALTER TABLE kb_documents ADD COLUMN index_generation INT UNSIGNED NOT NULL DEFAULT 1 AFTER index_error");
  await ensureColumnExists(pool, "kb_documents", "view_count", "ALTER TABLE kb_documents ADD COLUMN view_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER index_generation");
  await ensureColumnExists(pool, "kb_documents", "download_count", "ALTER TABLE kb_documents ADD COLUMN download_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER view_count");
  await ensureColumnExists(pool, "kb_documents", "ai_hit_count", "ALTER TABLE kb_documents ADD COLUMN ai_hit_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER download_count");
  await ensureColumnExists(pool, "kb_documents", "last_accessed_at", "ALTER TABLE kb_documents ADD COLUMN last_accessed_at TIMESTAMP NULL DEFAULT NULL AFTER ai_hit_count");
  await ensureColumnExists(pool, "kb_documents", "last_reviewed_at", "ALTER TABLE kb_documents ADD COLUMN last_reviewed_at TIMESTAMP NULL DEFAULT NULL AFTER last_accessed_at");
  await ensureIndexExists(pool, "kb_documents", "idx_kb_archived_scope", "ALTER TABLE kb_documents ADD INDEX idx_kb_archived_scope (is_archived, scope_type, major_department_id, updated_at)");
  await ensureIndexExists(pool, "kb_documents", "idx_kb_folder", "ALTER TABLE kb_documents ADD INDEX idx_kb_folder (folder_id, is_archived, updated_at)");
  await ensureIndexExists(pool, "kb_documents", "idx_kb_sha256", "ALTER TABLE kb_documents ADD INDEX idx_kb_sha256 (file_sha256)");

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

  await pool.query(`
    CREATE TABLE IF NOT EXISTS kb_index_cleanup_queue (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      bailian_file_id VARCHAR(128) NOT NULL,
      attempts INT UNSIGNED NOT NULL DEFAULT 0,
      next_retry_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_error VARCHAR(300) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_kb_cleanup_due (next_retry_at),
      INDEX idx_kb_cleanup_file (bailian_file_id)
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

async function assertStorageQuota(pool, incomingBytes = 0) {
  const [[row]] = await pool.query("SELECT COALESCE(SUM(file_size), 0) AS used_bytes FROM kb_documents");
  const usedBytes = Number(row?.used_bytes || 0);
  if (usedBytes + Number(incomingBytes || 0) > KB_STORAGE_QUOTA_BYTES) {
    const quotaGb = (KB_STORAGE_QUOTA_BYTES / (1024 * 1024 * 1024)).toFixed(1);
    throw Object.assign(
      new Error(`知识库存储空间已达到上限（${quotaGb} GB），请联系管理员清理过期原件或扩容`),
      { code: "STORAGE_QUOTA_EXCEEDED" }
    );
  }
}

async function commitUploadToStorage(fileName, { buffer = null, tempFilePath = null } = {}) {
  const now = new Date();
  const ym = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
  const rawExt = path.extname(String(fileName || "")).toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 16);
  const storageKey = `${ym}/${Date.now().toString(36)}-${crypto.randomBytes(8).toString("hex")}${rawExt}`;
  const fullPath = resolveSafeFilePath(storageKey);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  if (tempFilePath) {
    try {
      await fs.rename(tempFilePath, fullPath);
    } catch (err) {
      if (err?.code === "EXDEV") {
        await fs.copyFile(tempFilePath, fullPath);
        await fs.unlink(tempFilePath).catch(() => {});
      } else {
        throw err;
      }
    }
  } else {
    await fs.writeFile(fullPath, buffer);
  }
  return { storageKey, fullPath };
}

export async function removeFileFromStorage(storageKey) {
  if (!storageKey) return;
  try {
    const fullPath = resolveSafeFilePath(storageKey);
    await fs.unlink(fullPath);
  } catch {
    // Ignore missing file on disk
  }
}

// ---- Hydration Helpers ----

function scopeLabelForDoc(doc, deptNameById) {
  if (doc.scopeType === "company") {
    const dName = doc.majorDepartmentId ? (deptNameById.get(Number(doc.majorDepartmentId)) || "") : "";
    return dName ? `公司知识库 · ${dName}` : "公司知识库";
  }
  if (doc.scopeType === "department") {
    const dName = doc.majorDepartmentId ? (deptNameById.get(Number(doc.majorDepartmentId)) || "部门") : "部门";
    return `${dName}知识库`;
  }
  if (doc.scopeType === "custom") return "定向共享知识";
  return "个人知识库";
}

function hydrateDocRow(row, { actor, actorMajorDeptId, aclEntries = [], deptNameById }) {
  const docId = Number(row.id);
  const aclDeptIds = new Set();
  const aclUserIds = new Set();
  const sharedDepartments = [];
  const sharedUsers = [];

  for (const entry of aclEntries) {
    if (entry.targetType === "department") {
      aclDeptIds.add(entry.targetId);
      sharedDepartments.push({
        id: entry.targetId,
        name: deptNameById.get(entry.targetId) || entry.targetName || `部门#${entry.targetId}`
      });
    } else if (entry.targetType === "user") {
      aclUserIds.add(entry.targetId);
      sharedUsers.push({
        id: entry.targetId,
        displayName: entry.targetName || `成员#${entry.targetId}`
      });
    }
  }

  const createdAtIso = row.created_at ? new Date(row.created_at).toISOString() : null;
  const updatedAtIso = row.updated_at ? new Date(row.updated_at).toISOString() : null;
  const lastReviewedIso = row.last_reviewed_at ? new Date(row.last_reviewed_at).toISOString() : null;
  const reviewAnchorMs = lastReviewedIso
    ? new Date(lastReviewedIso).getTime()
    : (updatedAtIso ? new Date(updatedAtIso).getTime() : (createdAtIso ? new Date(createdAtIso).getTime() : Date.now()));
  const daysSinceReview = Math.max(0, Math.floor((Date.now() - reviewAnchorMs) / (24 * 60 * 60 * 1000)));
  const isArchived = Boolean(Number(row.is_archived || 0));
  const needsReview = !isArchived && (row.scope_type === "company" || row.scope_type === "department") && daysSinceReview >= KB_REVIEW_STALE_DAYS;
  const previewKind = getKbPreviewKind(row.mime_type || "application/octet-stream", row.file_ext || "");
  const canPreview = Boolean(previewKind);

  const base = {
    id: docId,
    title: row.title,
    description: row.description || "",
    tags: row.tags || "",
    fileName: row.file_name,
    fileExt: row.file_ext || "",
    mimeType: row.mime_type || "application/octet-stream",
    fileSize: Number(row.file_size || 0),
    fileSha256: row.file_sha256 || "",
    storageKey: row.storage_key,
    scopeType: row.scope_type,
    majorDepartmentId: row.major_department_id ? Number(row.major_department_id) : null,
    majorDepartmentName: row.major_department_id ? (deptNameById.get(Number(row.major_department_id)) || "") : "",
    folderId: row.folder_id ? Number(row.folder_id) : null,
    folderName: row.folder_name || "",
    ownerUserId: Number(row.owner_user_id),
    ownerName: row.owner_display_name || row.owner_username || "",
    ownerUsername: maskUsernameForActor(actor, row.owner_username || ""),
    updatedByUserId: row.updated_by_user_id ? Number(row.updated_by_user_id) : null,
    updatedByName: row.updater_display_name || row.updater_username || "",
    versionNo: Math.max(1, Number(row.version_no || 1)),
    isArchived,
    archivedAt: row.archived_at ? new Date(row.archived_at).toISOString() : null,
    indexMode: row.index_mode || "native",
    bailianFileId: row.bailian_file_id || null,
    bailianJobId: row.bailian_job_id || null,
    indexStatus: row.index_status || "pending",
    indexError: row.index_error || "",
    indexGeneration: Math.max(1, Number(row.index_generation || 1)),
    viewCount: Number(row.view_count || 0),
    downloadCount: Number(row.download_count || 0),
    aiHitCount: Number(row.ai_hit_count || 0),
    lastAccessedAt: row.last_accessed_at ? new Date(row.last_accessed_at).toISOString() : null,
    lastReviewedAt: lastReviewedIso,
    daysSinceReview,
    needsReview,
    createdAt: createdAtIso,
    updatedAt: updatedAtIso,
    sharedDepartments,
    sharedUsers,
    _aclDeptIds: aclDeptIds,
    _aclUserIds: aclUserIds
  };

  return {
    ...base,
    scopeLabel: scopeLabelForDoc(base, deptNameById),
    previewKind,
    canPreview,
    canManage: canActorManageKbDoc(actor, base, { actorMajorDeptId }),
    downloadUrl: `/api/kb/documents/${docId}/download`,
    previewUrl: canPreview
      ? (isStructuredPreviewKind(previewKind) ? `/api/kb/documents/${docId}/preview-data` : `/api/kb/documents/${docId}/preview`)
      : null
  };
}

function presentDocForClient(doc) {
  const {
    storageKey: _sk,
    fileSha256: _sha,
    bailianFileId: _bf,
    bailianJobId: _bj,
    indexGeneration: _ig,
    _aclDeptIds: _ad,
    _aclUserIds: _au,
    ...rest
  } = doc;
  return rest;
}

async function fetchAclMapForDocumentIds(pool, docIds = []) {
  const cleanIds = docIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
  const map = new Map();
  if (!cleanIds.length) return map;
  const [rows] = await pool.query(`
    SELECT a.document_id, a.target_type, a.target_id,
           u.display_name AS user_display_name, u.username AS user_username,
           dept.name AS dept_name
      FROM kb_doc_acl a
      LEFT JOIN users u ON a.target_type = 'user' AND u.id = a.target_id
      LEFT JOIN departments dept ON a.target_type = 'department' AND dept.id = a.target_id
     WHERE a.document_id IN (?)
  `, [cleanIds]);
  for (const r of rows) {
    const id = Number(r.document_id);
    if (!map.has(id)) map.set(id, []);
    map.get(id).push({
      targetType: r.target_type,
      targetId: Number(r.target_id),
      targetName: r.target_type === "user"
        ? (r.user_display_name || r.user_username || "")
        : (r.dept_name || "")
    });
  }
  return map;
}

function hydrateFolderRow(row, actor, actorMajorDeptId) {
  const folder = {
    id: Number(row.id),
    scopeType: row.scope_type,
    majorDepartmentId: row.major_department_id ? Number(row.major_department_id) : null,
    ownerUserId: row.owner_user_id ? Number(row.owner_user_id) : null,
    parentId: row.parent_id ? Number(row.parent_id) : null,
    name: row.name,
    sortOrder: Number(row.sort_order || 0),
    createdBy: Number(row.created_by),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  };
  return {
    ...folder,
    canManage: canActorManageKbFolder(actor, folder, { actorMajorDeptId })
  };
}

// ---- Folder Management (Company Dept Subfolders, Dept Custom Folders, Personal Folders) ----

export async function listKbFoldersForActor(actor, { scopeType = "department", majorDepartmentId = null } = {}) {
  const pool = getDbPool();
  const departments = await listDepartments();
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);

  if (scopeType === "company") {
    const [rows] = await pool.query(
      `SELECT * FROM kb_folders
        WHERE scope_type = 'company'
        ORDER BY major_department_id ASC, sort_order ASC, id ASC`
    );
    return rows.map((r) => hydrateFolderRow(r, actor, actorMajorDeptId));
  }

  if (scopeType === "department") {
    const targetDept = majorDepartmentId
      ? resolveMajorDepartmentId(majorDepartmentId, departments)
      : actorMajorDeptId;
    if (!targetDept) {
      if (isSuperAdmin(actor)) {
        const [rows] = await pool.query(
          `SELECT * FROM kb_folders
            WHERE scope_type = 'department'
            ORDER BY major_department_id ASC, parent_id IS NOT NULL ASC, sort_order ASC, id ASC`
        );
        return rows.map((r) => hydrateFolderRow(r, actor, actorMajorDeptId));
      }
      return [];
    }
    if (!isSuperAdmin(actor) && Number(targetDept) !== Number(actorMajorDeptId)) {
      return [];
    }
    const [rows] = await pool.query(
      `SELECT * FROM kb_folders
        WHERE scope_type = 'department' AND major_department_id = ?
        ORDER BY parent_id IS NOT NULL ASC, sort_order ASC, id ASC`,
      [targetDept]
    );
    return rows.map((r) => hydrateFolderRow(r, actor, actorMajorDeptId));
  }

  if (scopeType === "personal") {
    const [rows] = await pool.query(
      `SELECT * FROM kb_folders
        WHERE scope_type = 'personal' AND owner_user_id = ?
        ORDER BY parent_id IS NOT NULL ASC, sort_order ASC, id ASC`,
      [Number(actor.id)]
    );
    return rows.map((r) => hydrateFolderRow(r, actor, actorMajorDeptId));
  }

  return [];
}

export async function createKbFolder(actor, { scopeType = "department", majorDepartmentId = null, parentId = null, name = "" } = {}) {
  const cleanScope = String(scopeType || "").trim().toLowerCase();
  if (!VALID_KB_FOLDER_SCOPES.has(cleanScope)) {
    throw Object.assign(new Error("仅公司、部门、个人知识库支持新建目录"), { code: "INVALID_FOLDER" });
  }
  const cleanName = String(name || "").trim().replace(/[\r\n\t]/g, "").slice(0, 80);
  if (!cleanName) {
    throw Object.assign(new Error("目录名称不能为空"), { code: "INVALID_FOLDER" });
  }

  const departments = await listDepartments();
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const validMajorIds = new Set(departments.filter((d) => !d.parentId).map((d) => Number(d.id)));

  let resolvedDeptId = null;
  let resolvedOwnerId = null;
  if (cleanScope === "personal") {
    resolvedOwnerId = Number(actor.id);
  } else {
    const requested = majorDepartmentId ? resolveMajorDepartmentId(majorDepartmentId, departments) : actorMajorDeptId;
    if (!requested || !validMajorIds.has(requested)) {
      throw Object.assign(new Error("请选择有效的部门"), { code: "INVALID_FOLDER" });
    }
    resolvedDeptId = requested;
  }

  if (!canActorCreateKbFolder(actor, { scopeType: cleanScope, majorDepartmentId: resolvedDeptId }, { actorMajorDeptId })) {
    throw Object.assign(new Error("你没有权限在该范围下创建目录"), { code: "FORBIDDEN" });
  }

  const pool = getDbPool();
  let resolvedParentId = null;
  if (parentId !== null && parentId !== undefined && parentId !== "") {
    if (cleanScope === "company") {
      throw Object.assign(new Error("公司知识库部门下最多支持一层子目录"), { code: "INVALID_FOLDER" });
    }
    const pid = Number(parentId);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw Object.assign(new Error("无效的上级目录"), { code: "INVALID_FOLDER" });
    }
    const [pRows] = await pool.query("SELECT * FROM kb_folders WHERE id = ? LIMIT 1", [pid]);
    if (!pRows.length) {
      throw Object.assign(new Error("上级目录不存在"), { code: "INVALID_FOLDER" });
    }
    const p = pRows[0];
    if (p.parent_id) {
      throw Object.assign(new Error("最多支持两级目录结构"), { code: "INVALID_FOLDER" });
    }
    const sameBucket = p.scope_type === cleanScope && (
      cleanScope === "personal"
        ? Number(p.owner_user_id) === resolvedOwnerId
        : Number(p.major_department_id) === resolvedDeptId
    );
    if (!sameBucket) {
      throw Object.assign(new Error("上级目录不属于当前知识库范围"), { code: "INVALID_FOLDER" });
    }
    resolvedParentId = pid;
  }

  // Prevent duplicate sibling name
  const [dupRows] = await pool.query(
    `SELECT id FROM kb_folders
      WHERE scope_type = ?
        AND (major_department_id <=> ?)
        AND (owner_user_id <=> ?)
        AND (parent_id <=> ?)
        AND LOWER(name) = LOWER(?)
      LIMIT 1`,
    [cleanScope, resolvedDeptId, resolvedOwnerId, resolvedParentId, cleanName]
  );
  if (dupRows.length) {
    throw Object.assign(new Error(`同级已存在名为「${cleanName}」的目录`), { code: "FOLDER_EXISTS" });
  }

  const [res] = await pool.query(
    `INSERT INTO kb_folders (scope_type, major_department_id, owner_user_id, parent_id, name, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [cleanScope, resolvedDeptId, resolvedOwnerId, resolvedParentId, cleanName, Number(actor.id)]
  );
  const [createdRows] = await pool.query("SELECT * FROM kb_folders WHERE id = ? LIMIT 1", [res.insertId]);
  return hydrateFolderRow(createdRows[0], actor, actorMajorDeptId);
}

export async function renameKbFolder(actor, folderId, name = "") {
  const id = Number(folderId);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error("无效的目录 ID"), { code: "INVALID_FOLDER" });
  }
  const cleanName = String(name || "").trim().replace(/[\r\n\t]/g, "").slice(0, 80);
  if (!cleanName) {
    throw Object.assign(new Error("目录名称不能为空"), { code: "INVALID_FOLDER" });
  }

  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM kb_folders WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) {
    throw Object.assign(new Error("目录不存在或已被删除"), { code: "NOT_FOUND" });
  }
  const departments = await listDepartments();
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const folder = hydrateFolderRow(rows[0], actor, actorMajorDeptId);
  if (!folder.canManage) {
    throw Object.assign(new Error("你没有权限重命名该目录"), { code: "FORBIDDEN" });
  }

  const [dupRows] = await pool.query(
    `SELECT id FROM kb_folders
      WHERE id <> ?
        AND scope_type = ?
        AND (major_department_id <=> ?)
        AND (owner_user_id <=> ?)
        AND (parent_id <=> ?)
        AND LOWER(name) = LOWER(?)
      LIMIT 1`,
    [id, folder.scopeType, folder.majorDepartmentId, folder.ownerUserId, folder.parentId, cleanName]
  );
  if (dupRows.length) {
    throw Object.assign(new Error(`同级已存在名为「${cleanName}」的目录`), { code: "FOLDER_EXISTS" });
  }

  await pool.query("UPDATE kb_folders SET name = ? WHERE id = ?", [cleanName, id]);
  const [updatedRows] = await pool.query("SELECT * FROM kb_folders WHERE id = ? LIMIT 1", [id]);
  return hydrateFolderRow(updatedRows[0], actor, actorMajorDeptId);
}

export async function deleteKbFolder(actor, folderId) {
  const id = Number(folderId);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error("无效的目录 ID"), { code: "INVALID_FOLDER" });
  }
  const pool = getDbPool();
  const [rows] = await pool.query("SELECT * FROM kb_folders WHERE id = ? LIMIT 1", [id]);
  if (!rows.length) {
    throw Object.assign(new Error("目录不存在或已被删除"), { code: "NOT_FOUND" });
  }
  const departments = await listDepartments();
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const folder = hydrateFolderRow(rows[0], actor, actorMajorDeptId);
  if (!folder.canManage) {
    throw Object.assign(new Error("你没有权限删除该目录"), { code: "FORBIDDEN" });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // Move docs safely to parent folder (or unfiled) so deleting a folder NEVER deletes documents
    await conn.query("UPDATE kb_documents SET folder_id = ? WHERE folder_id = ?", [folder.parentId, id]);
    await conn.query("UPDATE kb_folders SET parent_id = ? WHERE parent_id = ?", [folder.parentId, id]);
    await conn.query("DELETE FROM kb_folders WHERE id = ?", [id]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return { deletedId: id };
}

async function validateFolderForScope(pool, folderId, { scopeType, majorDepartmentId, ownerUserId }) {
  if (folderId === null || folderId === undefined || folderId === "") return null;
  const fid = Number(folderId);
  if (!Number.isInteger(fid) || fid <= 0) return null;
  if (!VALID_KB_FOLDER_SCOPES.has(scopeType)) return null;

  const [rows] = await pool.query("SELECT * FROM kb_folders WHERE id = ? LIMIT 1", [fid]);
  if (!rows.length) return null;
  const f = rows[0];
  if (f.scope_type !== scopeType) return null;
  if (scopeType === "personal") {
    return Number(f.owner_user_id) === Number(ownerUserId) ? fid : null;
  }
  return majorDepartmentId && Number(f.major_department_id) === Number(majorDepartmentId) ? fid : null;
}

// ---- Single-Row Document Lookup (O(1) Indexed, Zero Table Scans) ----

async function loadRawHydratedKbDocumentById(actor, documentId) {
  const docId = Number(documentId);
  if (!Number.isInteger(docId) || docId <= 0) {
    throw Object.assign(new Error("无效的知识库文档 ID"), { code: "INVALID_DOCUMENT_ID" });
  }
  const pool = getDbPool();
  const [departments, [rows], aclMap] = await Promise.all([
    listDepartments(),
    pool.query(`
      SELECT d.*,
             u.display_name AS owner_display_name, u.username AS owner_username,
             uu.display_name AS updater_display_name, uu.username AS updater_username,
             f.name AS folder_name
        FROM kb_documents d
        JOIN users u ON u.id = d.owner_user_id
        LEFT JOIN users uu ON uu.id = d.updated_by_user_id
        LEFT JOIN kb_folders f ON f.id = d.folder_id
       WHERE d.id = ?
       LIMIT 1
    `, [docId]),
    fetchAclMapForDocumentIds(pool, [docId])
  ]);
  if (!rows.length) {
    throw Object.assign(new Error("该知识库文档不存在或已被删除"), { code: "NOT_FOUND" });
  }

  const deptNameById = new Map(departments.map((d) => [Number(d.id), d.name]));
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const doc = hydrateDocRow(rows[0], {
    actor,
    actorMajorDeptId,
    aclEntries: aclMap.get(docId) || [],
    deptNameById
  });
  return { doc, actorMajorDeptId };
}

export async function getKbDocumentForActor(actor, documentId, { requireManage = false } = {}) {
  const { doc, actorMajorDeptId } = await loadRawHydratedKbDocumentById(actor, documentId);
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

export function recordKbDocumentAccess(documentId, kind = "view") {
  const docId = Number(documentId);
  if (!Number.isInteger(docId) || docId <= 0) return;
  const col = kind === "download" ? "download_count" : "view_count";
  getDbPool()
    .query(`UPDATE kb_documents SET ${col} = ${col} + 1, last_accessed_at = CURRENT_TIMESTAMP WHERE id = ?`, [docId])
    .catch(() => {});
}

function recordKbAiHits(docIds = []) {
  const cleanIds = [...new Set(docIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (!cleanIds.length) return;
  getDbPool()
    .query("UPDATE kb_documents SET ai_hit_count = ai_hit_count + 1, last_accessed_at = CURRENT_TIMESTAMP WHERE id IN (?)", [cleanIds])
    .catch(() => {});
}

// Small in-memory LRU cache for parsed structured Office previews (keyed by id + version + sha256)
const STRUCTURED_PREVIEW_CACHE_MAX = 20;
const structuredPreviewCache = new Map();

export async function getKbDocumentStructuredPreviewForActor(actor, documentId) {
  const { doc, fullPath } = await readKbDocumentFileForActor(actor, documentId);
  if (!doc.canPreview || !isStructuredPreviewKind(doc.previewKind)) {
    throw Object.assign(new Error("该文件格式暂不支持在线结构化预览，请下载查看"), { code: "UNSUPPORTED_PREVIEW" });
  }
  recordKbDocumentAccess(doc.id, "view");
  const cacheKey = `${doc.id}:v${doc.versionNo}:${doc.fileSha256 || doc.fileSize}`;
  if (structuredPreviewCache.has(cacheKey)) {
    const cached = structuredPreviewCache.get(cacheKey);
    structuredPreviewCache.delete(cacheKey);
    structuredPreviewCache.set(cacheKey, cached);
    return { document: presentDocForClient(doc), preview: cached };
  }
  const preview = await parseKbStructuredPreview(fullPath, {
    fileExt: doc.fileExt,
    mimeType: doc.mimeType
  });
  if (structuredPreviewCache.size >= STRUCTURED_PREVIEW_CACHE_MAX) {
    const oldestKey = structuredPreviewCache.keys().next().value;
    structuredPreviewCache.delete(oldestKey);
  }
  structuredPreviewCache.set(cacheKey, preview);
  return { document: presentDocForClient(doc), preview };
}

export async function markKbDocumentReviewed(actor, documentId) {
  const existing = await getKbDocumentForActor(actor, documentId, { requireManage: true });
  const pool = getDbPool();
  await pool.query(
    "UPDATE kb_documents SET last_reviewed_at = CURRENT_TIMESTAMP, updated_by_user_id = ? WHERE id = ?",
    [Number(actor.id), existing.id]
  );
  const updated = await getKbDocumentForActor(actor, existing.id, { requireManage: false });
  return presentDocForClient(updated);
}

export async function checkDuplicateKbDocumentForActor(actor, { sha256 = "", fileName = "" } = {}) {
  const cleanHash = String(sha256 || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanHash)) {
    return { duplicates: [] };
  }
  const pool = getDbPool();
  const departments = await listDepartments();
  const deptNameById = new Map(departments.map((d) => [Number(d.id), d.name]));
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const vis = buildKbVisibilitySql(actor, actorMajorDeptId, "d");

  const [rows] = await pool.query(`
    SELECT d.*,
           u.display_name AS owner_display_name, u.username AS owner_username,
           uu.display_name AS updater_display_name, uu.username AS updater_username,
           f.name AS folder_name
      FROM kb_documents d
      JOIN users u ON u.id = d.owner_user_id
      LEFT JOIN users uu ON uu.id = d.updated_by_user_id
      LEFT JOIN kb_folders f ON f.id = d.folder_id
     WHERE ${vis.sql} AND d.is_archived = 0 AND d.file_sha256 = ?
     ORDER BY d.updated_at DESC
     LIMIT 5
  `, [...vis.params, cleanHash]);

  if (!rows.length) return { duplicates: [] };
  const aclMap = await fetchAclMapForDocumentIds(pool, rows.map((r) => Number(r.id)));
  const duplicates = rows.map((row) =>
    presentDocForClient(
      hydrateDocRow(row, {
        actor,
        actorMajorDeptId,
        aclEntries: aclMap.get(Number(row.id)) || [],
        deptNameById
      })
    )
  );
  return { duplicates, checkedFileName: String(fileName || "").slice(0, 200) };
}

export async function getKbAnalyticsForActor(actor) {
  const pool = getDbPool();
  const departments = await listDepartments();
  const deptNameById = new Map(departments.map((d) => [Number(d.id), d.name]));
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const vis = buildKbVisibilitySql(actor, actorMajorDeptId, "d");

  const [
    [[summaryRow]],
    [[globalStorageRow]],
    [topRows],
    [staleRows]
  ] = await Promise.all([
    pool.query(`
      SELECT
        SUM(CASE WHEN d.is_archived = 0 THEN 1 ELSE 0 END) AS active_docs,
        SUM(CASE WHEN d.is_archived = 1 THEN 1 ELSE 0 END) AS archived_docs,
        COALESCE(SUM(CASE WHEN d.is_archived = 0 THEN d.file_size ELSE 0 END), 0) AS active_bytes,
        COALESCE(SUM(d.view_count), 0) AS total_views,
        COALESCE(SUM(d.download_count), 0) AS total_downloads,
        COALESCE(SUM(d.ai_hit_count), 0) AS total_ai_hits,
        SUM(CASE WHEN d.is_archived = 0 AND d.scope_type IN ('company', 'department') AND COALESCE(d.last_reviewed_at, d.updated_at) < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL ${KB_REVIEW_STALE_DAYS} DAY) THEN 1 ELSE 0 END) AS needs_review_count
      FROM kb_documents d
      WHERE ${vis.sql}
    `, vis.params),
    pool.query("SELECT COALESCE(SUM(file_size), 0) AS total_bytes FROM kb_documents"),
    pool.query(`
      SELECT d.id, d.title, d.file_name, d.file_ext, d.mime_type, d.scope_type, d.major_department_id,
             d.version_no, d.view_count, d.download_count, d.ai_hit_count, d.updated_at,
             u.display_name AS owner_display_name, u.username AS owner_username
        FROM kb_documents d
        JOIN users u ON u.id = d.owner_user_id
       WHERE ${vis.sql} AND d.is_archived = 0 AND (d.ai_hit_count > 0 OR d.view_count > 0 OR d.download_count > 0)
       ORDER BY (d.ai_hit_count * 3 + d.view_count + d.download_count) DESC, d.updated_at DESC
       LIMIT 5
    `, vis.params),
    pool.query(`
      SELECT d.id, d.title, d.scope_type, d.major_department_id, d.updated_at, d.last_reviewed_at,
             u.display_name AS owner_display_name, u.username AS owner_username
        FROM kb_documents d
        JOIN users u ON u.id = d.owner_user_id
       WHERE ${vis.sql} AND d.is_archived = 0 AND d.scope_type IN ('company', 'department')
         AND COALESCE(d.last_reviewed_at, d.updated_at) < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL ${KB_REVIEW_STALE_DAYS} DAY)
       ORDER BY COALESCE(d.last_reviewed_at, d.updated_at) ASC
       LIMIT 5
    `, vis.params)
  ]);

  return {
    activeDocs: Number(summaryRow?.active_docs || 0),
    archivedDocs: Number(summaryRow?.archived_docs || 0),
    visibleBytes: Number(summaryRow?.active_bytes || 0),
    totalStorageBytes: Number(globalStorageRow?.total_bytes || 0),
    storageQuotaBytes: KB_STORAGE_QUOTA_BYTES,
    totalViews: Number(summaryRow?.total_views || 0),
    totalDownloads: Number(summaryRow?.total_downloads || 0),
    totalAiHits: Number(summaryRow?.total_ai_hits || 0),
    needsReviewCount: Number(summaryRow?.needs_review_count || 0),
    topDocs: topRows.map((r) => ({
      id: Number(r.id),
      title: r.title,
      fileName: r.file_name,
      fileExt: r.file_ext || "",
      versionNo: Math.max(1, Number(r.version_no || 1)),
      scopeLabel: scopeLabelForDoc({ scopeType: r.scope_type, majorDepartmentId: r.major_department_id }, deptNameById),
      viewCount: Number(r.view_count || 0),
      downloadCount: Number(r.download_count || 0),
      aiHitCount: Number(r.ai_hit_count || 0),
      canPreview: Boolean(getKbPreviewKind(r.mime_type, r.file_ext)),
      previewKind: getKbPreviewKind(r.mime_type, r.file_ext),
      downloadUrl: `/api/kb/documents/${Number(r.id)}/download`
    })),
    staleDocs: staleRows.map((r) => ({
      id: Number(r.id),
      title: r.title,
      scopeLabel: scopeLabelForDoc({ scopeType: r.scope_type, majorDepartmentId: r.major_department_id }, deptNameById),
      ownerName: r.owner_display_name || r.owner_username || "",
      lastReviewedAt: r.last_reviewed_at ? new Date(r.last_reviewed_at).toISOString() : (r.updated_at ? new Date(r.updated_at).toISOString() : null)
    }))
  };
}

export async function transferUserKbAssets(actor, fromUserId, toUserId, { includePersonal = false } = {}) {
  const fromId = Number(fromUserId);
  const toId = Number(toUserId);
  if (!Number.isInteger(fromId) || fromId <= 0 || !Number.isInteger(toId) || toId <= 0 || fromId === toId) {
    throw Object.assign(new Error("请选择有效的接收人（不能与原账号相同）"), { code: "INVALID_TRANSFER" });
  }
  const pool = getDbPool();
  const [targetRows] = await pool.query("SELECT id, display_name, username, is_active FROM users WHERE id = ? LIMIT 1", [toId]);
  if (!targetRows.length || !Number(targetRows[0].is_active)) {
    throw Object.assign(new Error("接收人账号不存在或已停用"), { code: "INVALID_TRANSFER" });
  }
  const [fromRows] = await pool.query("SELECT id, display_name, username FROM users WHERE id = ? LIMIT 1", [fromId]);
  if (!fromRows.length) {
    throw Object.assign(new Error("原账号不存在"), { code: "NOT_FOUND" });
  }

  const conn = await pool.getConnection();
  let transferredDocs = 0;
  let transferredFolders = 0;
  try {
    await conn.beginTransaction();
    const docSql = includePersonal
      ? "UPDATE kb_documents SET owner_user_id = ?, updated_by_user_id = ? WHERE owner_user_id = ?"
      : "UPDATE kb_documents SET owner_user_id = ?, updated_by_user_id = ? WHERE owner_user_id = ? AND scope_type <> 'personal'";
    const [docRes] = await conn.query(docSql, [toId, Number(actor.id), fromId]);
    transferredDocs = Number(docRes.affectedRows || 0);

    // Avoid duplicate ACL row where new owner was previously listed as an ACL recipient
    await conn.query(
      `DELETE a FROM kb_doc_acl a
         JOIN kb_documents d ON d.id = a.document_id
        WHERE d.owner_user_id = ? AND a.target_type = 'user' AND a.target_id = ?`,
      [toId, toId]
    );

    const folderSql = includePersonal
      ? "UPDATE kb_folders SET created_by = ?, owner_user_id = CASE WHEN scope_type = 'personal' THEN ? ELSE owner_user_id END WHERE created_by = ? OR owner_user_id = ?"
      : "UPDATE kb_folders SET created_by = ? WHERE created_by = ? AND scope_type <> 'personal'";
    const folderParams = includePersonal ? [toId, toId, fromId, fromId] : [toId, fromId];
    const [folderRes] = await conn.query(folderSql, folderParams);
    transferredFolders = Number(folderRes.affectedRows || 0);

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  return {
    fromUserId: fromId,
    toUserId: toId,
    toUserName: targetRows[0].display_name || targetRows[0].username,
    transferredDocs,
    transferredFolders
  };
}

export async function cleanupPersonalKbFilesAndVectors(rows = []) {
  for (const row of rows || []) {
    if (row?.storage_key) {
      await removeFileFromStorage(row.storage_key);
    }
    if (row?.bailian_file_id) {
      await enqueueBailianCleanup(row.bailian_file_id);
    }
  }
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

// ---- SQL-Pushdown Paginated Listing, Directory Counts & Filtering ----

export async function listKbOverviewAndDocs(actor, {
  scope = "all", // "company" | "department" | "personal" | "shared" | "all"
  majorDepartmentId = null, // number | "unassigned" | null
  folderId = null, // number | "unfiled" | null
  query = "",
  fileGroup = "all", // "all" | "doc" | "sheet" | "slide" | "image" | "other"
  onlyMine = false,
  onlyNeedsReview = false,
  archived = false,
  sortBy = "updated_desc",
  page = 1,
  pageSize = 20
} = {}) {
  const pool = getDbPool();
  const [departments, kbCfg] = await Promise.all([listDepartments(), loadKbRuntimeConfig()]);
  const deptNameById = new Map(departments.map((d) => [Number(d.id), d.name]));
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const majorDepartments = buildMajorDepartmentList(departments);
  const superAdmin = isSuperAdmin(actor);
  const actorId = Number(actor.id);
  const vis = buildKbVisibilitySql(actor, actorMajorDeptId, "d");

  const safeArchived = Boolean(archived);
  const safeOnlyMine = Boolean(onlyMine);
  const safeOnlyNeedsReview = Boolean(onlyNeedsReview);
  const safePageSize = Math.min(100, Math.max(5, Math.floor(Number(pageSize || 20))));
  const safePage = Math.max(1, Math.floor(Number(page || 1)));
  const orderSql = SORT_SQL_MAP[sortBy] || SORT_SQL_MAP.updated_desc;

  // 1. Aggregate tier counts + per-major-department counts in SQL (active docs, plus archived count)
  const recipientCond = actorMajorDeptId
    ? `(EXISTS (SELECT 1 FROM kb_doc_acl a WHERE a.document_id = d.id AND a.target_type = 'user' AND a.target_id = ?) OR EXISTS (SELECT 1 FROM kb_doc_acl a WHERE a.document_id = d.id AND a.target_type = 'department' AND a.target_id = ?))`
    : `EXISTS (SELECT 1 FROM kb_doc_acl a WHERE a.document_id = d.id AND a.target_type = 'user' AND a.target_id = ?)`;
  const recipientParams = actorMajorDeptId ? [actorId, actorMajorDeptId] : [actorId];

  const [
    [tierRows],
    [companyDeptRows],
    [deptScopeRows],
    [customDeptRows],
    [sharedSrcDeptRows]
  ] = await Promise.all([
    pool.query(`
      SELECT
        SUM(CASE WHEN d.is_archived = 0 AND d.scope_type = 'company' THEN 1 ELSE 0 END) AS company_cnt,
        SUM(CASE WHEN d.is_archived = 0 AND d.scope_type = 'department' THEN 1 ELSE 0 END) AS dept_cnt,
        SUM(CASE WHEN d.is_archived = 0 AND d.owner_user_id = ? AND d.scope_type IN ('personal', 'custom') THEN 1 ELSE 0 END) AS personal_cnt,
        SUM(CASE WHEN d.is_archived = 0 AND d.scope_type = 'custom' AND d.owner_user_id <> ? AND ${recipientCond} THEN 1 ELSE 0 END) AS shared_cnt,
        SUM(CASE WHEN d.is_archived = 0 AND d.owner_user_id = ? THEN 1 ELSE 0 END) AS my_uploads_cnt,
        SUM(CASE WHEN d.is_archived = 1 THEN 1 ELSE 0 END) AS archived_cnt,
        SUM(CASE WHEN d.is_archived = 0 AND d.scope_type IN ('company', 'department') AND COALESCE(d.last_reviewed_at, d.updated_at) < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL ${KB_REVIEW_STALE_DAYS} DAY) THEN 1 ELSE 0 END) AS needs_review_cnt
      FROM kb_documents d
      WHERE ${vis.sql}
    `, [actorId, actorId, ...recipientParams, actorId, ...vis.params]),

    pool.query(`
      SELECT d.major_department_id AS dept_id, COUNT(*) AS cnt
        FROM kb_documents d
       WHERE ${vis.sql} AND d.is_archived = 0 AND d.scope_type = 'company'
       GROUP BY d.major_department_id
    `, [...vis.params]),

    pool.query(`
      SELECT d.major_department_id AS dept_id, COUNT(*) AS cnt
        FROM kb_documents d
       WHERE ${vis.sql} AND d.is_archived = 0 AND d.scope_type = 'department'
       GROUP BY d.major_department_id
    `, [...vis.params]),

    pool.query(`
      SELECT a.target_id AS dept_id, COUNT(DISTINCT d.id) AS cnt
        FROM kb_documents d
        JOIN kb_doc_acl a ON a.document_id = d.id AND a.target_type = 'department'
       WHERE ${vis.sql} AND d.is_archived = 0 AND d.scope_type = 'custom'
       GROUP BY a.target_id
    `, [...vis.params]),

    pool.query(`
      SELECT d.major_department_id AS dept_id, COUNT(*) AS cnt
        FROM kb_documents d
       WHERE ${vis.sql} AND d.is_archived = 0 AND d.scope_type = 'custom' AND d.owner_user_id <> ? AND ${recipientCond}
       GROUP BY d.major_department_id
    `, [...vis.params, actorId, ...recipientParams])
  ]);

  const t = tierRows[0] || {};
  const companyByMajorDept = {};
  let companyUnassigned = 0;
  for (const r of companyDeptRows) {
    if (r.dept_id) companyByMajorDept[Number(r.dept_id)] = Number(r.cnt || 0);
    else companyUnassigned += Number(r.cnt || 0);
  }
  const byMajorDept = {};
  for (const r of deptScopeRows) {
    if (r.dept_id) byMajorDept[Number(r.dept_id)] = (byMajorDept[Number(r.dept_id)] || 0) + Number(r.cnt || 0);
  }
  for (const r of customDeptRows) {
    const did = Number(r.dept_id || 0);
    if (did && (superAdmin || (actorMajorDeptId && Number(actorMajorDeptId) === did))) {
      byMajorDept[did] = (byMajorDept[did] || 0) + Number(r.cnt || 0);
    }
  }
  const sharedByMajorDept = {};
  for (const r of sharedSrcDeptRows) {
    if (r.dept_id) sharedByMajorDept[Number(r.dept_id)] = Number(r.cnt || 0);
  }

  const counts = {
    company: Number(t.company_cnt || 0),
    department: Number(t.dept_cnt || 0),
    personal: Number(t.personal_cnt || 0),
    shared: Number(t.shared_cnt || 0),
    myUploads: Number(t.my_uploads_cnt || 0),
    archived: Number(t.archived_cnt || 0),
    needsReview: Number(t.needs_review_cnt || 0),
    companyByMajorDept,
    companyUnassigned,
    byMajorDept,
    sharedByMajorDept
  };

  // 2. Load folders for current tier/majorDept + folder doc counts
  const isUnassignedDept = majorDepartmentId === "unassigned";
  const targetDeptId = !isUnassignedDept && majorDepartmentId ? Number(majorDepartmentId) : null;
  const effectiveDeptForScope = scope === "department" ? (targetDeptId || actorMajorDeptId) : targetDeptId;

  const folders = VALID_KB_FOLDER_SCOPES.has(scope)
    ? await listKbFoldersForActor(actor, { scopeType: scope, majorDepartmentId: effectiveDeptForScope })
    : [];

  // Build scope-level base WHERE (for folder counts & filtered query)
  const scopeConds = [vis.sql, "d.is_archived = ?"];
  const scopeParams = [...vis.params, safeArchived ? 1 : 0];

  if (scope === "company") {
    scopeConds.push("d.scope_type = 'company'");
  } else if (scope === "department") {
    if (effectiveDeptForScope) {
      scopeConds.push(
        "((d.scope_type = 'department' AND d.major_department_id = ?) " +
        "OR (d.scope_type = 'custom' AND EXISTS (SELECT 1 FROM kb_doc_acl a2 WHERE a2.document_id = d.id AND a2.target_type = 'department' AND a2.target_id = ?)))"
      );
      scopeParams.push(effectiveDeptForScope, effectiveDeptForScope);
    } else {
      scopeConds.push("d.scope_type = 'department'");
    }
  } else if (scope === "personal") {
    scopeConds.push("d.owner_user_id = ? AND d.scope_type IN ('personal', 'custom')");
    scopeParams.push(actorId);
  } else if (scope === "shared") {
    scopeConds.push(`d.scope_type = 'custom' AND d.owner_user_id <> ? AND ${recipientCond}`);
    scopeParams.push(actorId, ...recipientParams);
  }

  // Folder counts (active docs within current tier/dept)
  const folderCounts = { unfiled: 0, byFolderId: {} };
  if (VALID_KB_FOLDER_SCOPES.has(scope) && !safeArchived) {
    const [fCntRows] = await pool.query(
      `SELECT d.folder_id, COUNT(*) AS cnt
         FROM kb_documents d
        WHERE ${scopeConds.join(" AND ")}
        GROUP BY d.folder_id`,
      scopeParams
    );
    const directByFolder = new Map();
    for (const r of fCntRows) {
      if (r.folder_id) directByFolder.set(Number(r.folder_id), Number(r.cnt || 0));
      else folderCounts.unfiled += Number(r.cnt || 0);
    }
    const childrenByParent = new Map();
    for (const f of folders) {
      if (f.parentId) {
        if (!childrenByParent.has(f.parentId)) childrenByParent.set(f.parentId, []);
        childrenByParent.get(f.parentId).push(f.id);
      }
    }
    for (const f of folders) {
      let totalInFolder = directByFolder.get(f.id) || 0;
      for (const childId of (childrenByParent.get(f.id) || [])) {
        totalInFolder += directByFolder.get(childId) || 0;
      }
      folderCounts.byFolderId[f.id] = totalInFolder;
    }
  }

  // 3. Apply additional drill-down filters (company dept folder, folderId, onlyMine, fileGroup, search query)
  const whereConds = [...scopeConds];
  const whereParams = [...scopeParams];

  if (scope === "company") {
    if (isUnassignedDept) {
      whereConds.push("d.major_department_id IS NULL");
    } else if (targetDeptId) {
      whereConds.push("d.major_department_id = ?");
      whereParams.push(targetDeptId);
    }
  } else if (scope === "shared" && targetDeptId) {
    whereConds.push("d.major_department_id = ?");
    whereParams.push(targetDeptId);
  }

  if (folderId === "unfiled") {
    whereConds.push("d.folder_id IS NULL");
  } else if (folderId !== null && folderId !== undefined && folderId !== "") {
    const fid = Number(folderId);
    if (Number.isInteger(fid) && fid > 0) {
      const childIds = folders.filter((f) => Number(f.parentId) === fid).map((f) => f.id);
      const matchIds = [fid, ...childIds];
      whereConds.push("d.folder_id IN (?)");
      whereParams.push(matchIds);
    }
  }

  if (safeOnlyMine) {
    whereConds.push("d.owner_user_id = ?");
    whereParams.push(actorId);
  }
  if (safeOnlyNeedsReview && !safeArchived) {
    whereConds.push(`d.scope_type IN ('company', 'department') AND COALESCE(d.last_reviewed_at, d.updated_at) < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL ${KB_REVIEW_STALE_DAYS} DAY)`);
  }

  if (fileGroup === "doc") {
    whereConds.push("LOWER(d.file_ext) IN (?)");
    whereParams.push(DOC_EXTS);
  } else if (fileGroup === "sheet") {
    whereConds.push("LOWER(d.file_ext) IN (?)");
    whereParams.push(SHEET_EXTS);
  } else if (fileGroup === "slide") {
    whereConds.push("LOWER(d.file_ext) IN (?)");
    whereParams.push(SLIDE_EXTS);
  } else if (fileGroup === "image") {
    whereConds.push("LOWER(d.file_ext) IN (?)");
    whereParams.push(IMAGE_EXTS);
  } else if (fileGroup === "other") {
    whereConds.push("LOWER(d.file_ext) NOT IN (?)");
    whereParams.push(ALL_KNOWN_EXTS);
  }

  const cleanQ = String(query || "").trim();
  if (cleanQ) {
    const like = `%${cleanQ.replace(/[%_\\]/g, "\\$&")}%`;
    whereConds.push(
      "(d.title LIKE ? ESCAPE '\\\\' OR d.file_name LIKE ? ESCAPE '\\\\' OR d.description LIKE ? ESCAPE '\\\\' " +
      "OR d.tags LIKE ? ESCAPE '\\\\' OR u.display_name LIKE ? ESCAPE '\\\\' OR dept.name LIKE ? ESCAPE '\\\\' OR f.name LIKE ? ESCAPE '\\\\')"
    );
    whereParams.push(like, like, like, like, like, like, like);
  }

  const whereSql = whereConds.join(" AND ");

  // Total count + current page rows (true SQL LIMIT/OFFSET)
  const [[countRow]] = await pool.query(`
    SELECT COUNT(*) AS total
      FROM kb_documents d
      JOIN users u ON u.id = d.owner_user_id
      LEFT JOIN departments dept ON dept.id = d.major_department_id
      LEFT JOIN kb_folders f ON f.id = d.folder_id
     WHERE ${whereSql}
  `, whereParams);

  const total = Number(countRow?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  const clampedPage = Math.min(safePage, totalPages);
  const offset = (clampedPage - 1) * safePageSize;

  const [docRows] = await pool.query(`
    SELECT d.*,
           u.display_name AS owner_display_name, u.username AS owner_username,
           uu.display_name AS updater_display_name, uu.username AS updater_username,
           f.name AS folder_name
      FROM kb_documents d
      JOIN users u ON u.id = d.owner_user_id
      LEFT JOIN users uu ON uu.id = d.updated_by_user_id
      LEFT JOIN departments dept ON dept.id = d.major_department_id
      LEFT JOIN kb_folders f ON f.id = d.folder_id
     WHERE ${whereSql}
     ORDER BY ${orderSql}
     LIMIT ? OFFSET ?
  `, [...whereParams, safePageSize, offset]);

  const pageDocIds = docRows.map((r) => Number(r.id));
  const aclMap = await fetchAclMapForDocumentIds(pool, pageDocIds);
  const hydrated = docRows.map((row) =>
    presentDocForClient(
      hydrateDocRow(row, {
        actor,
        actorMajorDeptId,
        aclEntries: aclMap.get(Number(row.id)) || [],
        deptNameById
      })
    )
  );

  return {
    ragReady: kbCfg.ready,
    actorMajorDeptId,
    majorDepartments,
    folders: folders.map((f) => ({ ...f, docCount: folderCounts.byFolderId[f.id] || 0 })),
    folderCounts,
    counts,
    pagination: {
      page: clampedPage,
      pageSize: safePageSize,
      total,
      totalPages
    },
    documents: hydrated
  };
}

// ---- Scope Normalization, Persistent Cleanup Queue & Concurrency-Capped Indexing ----

function normalizeScopeInput({ actor, ownerUserId = null, departments, scopeType, majorDepartmentId, sharedDepartmentIds, sharedUserIds }) {
  const cleanScope = String(scopeType || "personal").trim().toLowerCase();
  if (!VALID_KB_SCOPES.has(cleanScope)) {
    throw Object.assign(new Error("无效的可见范围类型"), { code: "INVALID_SCOPE" });
  }
  const effectiveOwnerId = Number(ownerUserId || actor?.id || 0);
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
      throw Object.assign(new Error("你尚未归属具体部门，请选择全员公开、个人私密或自定义共享"), { code: "NO_DEPARTMENT" });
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
      if (Number.isInteger(uid) && uid > 0 && uid !== effectiveOwnerId) userSet.add(uid);
    }
    if (!deptSet.size && !userSet.size) {
      throw Object.assign(new Error("自定义共享请至少选择一个部门或一位同事"), { code: "EMPTY_CUSTOM_ACL" });
    }
    aclDepts.push(...deptSet);
    aclUsers.push(...userSet);
    resolvedMajorDeptId = actorMajorDeptId || null;
  } else if (cleanScope === "company") {
    if (majorDepartmentId === null || majorDepartmentId === "" || majorDepartmentId === 0 || majorDepartmentId === "unassigned") {
      resolvedMajorDeptId = majorDepartmentId === undefined ? (actorMajorDeptId || null) : null;
    } else if (majorDepartmentId !== undefined) {
      const requested = resolveMajorDepartmentId(majorDepartmentId, departments);
      resolvedMajorDeptId = requested && validMajorIds.has(requested) ? requested : (actorMajorDeptId || null);
    } else {
      resolvedMajorDeptId = actorMajorDeptId || null;
    }
  } else {
    resolvedMajorDeptId = actorMajorDeptId || null;
  }

  return { scopeType: cleanScope, majorDepartmentId: resolvedMajorDeptId, aclDepts, aclUsers };
}

const KB_MAX_CONCURRENT_INDEX_UPLOADS = 2;
const KB_CLEANUP_MAX_ATTEMPTS = 8;
const inFlightIndexDocs = new Set();
let activeIndexUploads = 0;
const indexUploadWaiters = [];

async function runWithIndexUploadSlot(fn) {
  if (activeIndexUploads >= KB_MAX_CONCURRENT_INDEX_UPLOADS) {
    await new Promise((resolve) => indexUploadWaiters.push(resolve));
  }
  activeIndexUploads += 1;
  try {
    return await fn();
  } finally {
    activeIndexUploads -= 1;
    const next = indexUploadWaiters.shift();
    if (next) next();
  }
}

export async function enqueueBailianCleanup(bailianFileId) {
  const cleanId = String(bailianFileId || "").trim();
  if (!cleanId) return;
  const pool = getDbPool();
  let queueId = null;
  try {
    const [res] = await pool.query(
      "INSERT INTO kb_index_cleanup_queue (bailian_file_id, attempts, next_retry_at) VALUES (?, 0, CURRENT_TIMESTAMP)",
      [cleanId]
    );
    queueId = Number(res.insertId || 0);
  } catch (err) {
    console.warn("[kb-cleanup] enqueue error:", err?.message || err);
  }

  // Attempt immediate cleanup; if it succeeds remove queue item right away, else poller retries with backoff
  try {
    const config = await loadKbRuntimeConfig();
    if (!config.configured) return;
    await deleteBailianDocument(config, cleanId);
    if (queueId) {
      await pool.query("DELETE FROM kb_index_cleanup_queue WHERE id = ?", [queueId]).catch(() => {});
    }
  } catch (err) {
    if (queueId) {
      await pool.query(
        "UPDATE kb_index_cleanup_queue SET attempts = 1, next_retry_at = DATE_ADD(CURRENT_TIMESTAMP, INTERVAL 60 SECOND), last_error = ? WHERE id = ?",
        [String(err?.message || "清理重试中").slice(0, 280), queueId]
      ).catch(() => {});
    }
  }
}

async function processBailianCleanupQueueOnce() {
  const pool = getDbPool();
  const [rows] = await pool.query(
    `SELECT id, bailian_file_id, attempts
       FROM kb_index_cleanup_queue
      WHERE next_retry_at <= CURRENT_TIMESTAMP
      ORDER BY id ASC
      LIMIT 8`
  ).catch(() => [[]]);
  if (!rows.length) return;
  const config = await loadKbRuntimeConfig();
  if (!config.configured) return;

  for (const row of rows) {
    const id = Number(row.id);
    const attempts = Number(row.attempts || 0);
    if (attempts >= KB_CLEANUP_MAX_ATTEMPTS) {
      await pool.query("DELETE FROM kb_index_cleanup_queue WHERE id = ?", [id]).catch(() => {});
      continue;
    }
    try {
      await deleteBailianDocument(config, row.bailian_file_id);
      await pool.query("DELETE FROM kb_index_cleanup_queue WHERE id = ?", [id]).catch(() => {});
    } catch (err) {
      const nextAttempts = attempts + 1;
      const delaySec = Math.min(3600, 60 * (3 ** Math.min(4, attempts)));
      await pool.query(
        "UPDATE kb_index_cleanup_queue SET attempts = ?, next_retry_at = DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? SECOND), last_error = ? WHERE id = ?",
        [nextAttempts, delaySec, String(err?.message || "清理失败").slice(0, 280), id]
      ).catch(() => {});
    }
  }
}

let lastTempCleanupMs = 0;
async function cleanupStaleUploadTempFilesOnce() {
  const now = Date.now();
  if (now - lastTempCleanupMs < 10 * 60 * 1000) return;
  lastTempCleanupMs = now;
  try {
    const tmpDir = resolveKbTempDir();
    const entries = await fs.readdir(tmpDir).catch(() => []);
    for (const name of entries) {
      if (!name.startsWith("kb-up-")) continue;
      const full = path.join(tmpDir, name);
      const st = await fs.stat(full).catch(() => null);
      if (st && st.isFile() && now - st.mtimeMs > 60 * 60 * 1000) {
        await fs.unlink(full).catch(() => {});
      }
    }
  } catch {
    // ignore temp cleanup errors
  }
}

function buildMetaCardBuffer(doc) {
  const lines = [
    `文档标题：${doc.title}`,
    `原始文件名：${doc.fileName}`,
    `文件格式：${doc.fileExt || "未知"}`,
    `版本号：v${doc.versionNo || 1}`,
    `知识归属：${doc.scopeLabel || doc.scopeType}`,
    doc.majorDepartmentName ? `所属部门：${doc.majorDepartmentName}` : "",
    doc.folderName ? `所属目录：${doc.folderName}` : "",
    doc.ownerName ? `上传人：${doc.ownerName}` : "",
    doc.tags ? `关键词标签：${doc.tags}` : "",
    doc.description ? `内容说明：\n${doc.description}` : "",
    "说明：该条目为非文本/工程类附件原件的索引说明卡，可前往工作台知识库直接下载完整原文件。"
  ].filter(Boolean);
  return Buffer.from(lines.join("\n"), "utf8");
}

async function indexSingleDocumentToBailian(documentId, { replaceExisting = false, previousBailianFileId = null } = {}) {
  const docId = Number(documentId);
  if (!Number.isInteger(docId) || docId <= 0 || inFlightIndexDocs.has(docId)) return;
  inFlightIndexDocs.add(docId);

  try {
    const pool = getDbPool();
    const [rows] = await pool.query(`
      SELECT d.*, u.display_name AS owner_display_name, u.username AS owner_username,
             dept.name AS dept_name, f.name AS folder_name
        FROM kb_documents d
        JOIN users u ON u.id = d.owner_user_id
        LEFT JOIN departments dept ON dept.id = d.major_department_id
        LEFT JOIN kb_folders f ON f.id = d.folder_id
       WHERE d.id = ? LIMIT 1
    `, [docId]);
    if (!rows.length) return;
    const row = rows[0];
    if (Number(row.is_archived || 0) === 1) return;
    const expectedGeneration = Math.max(1, Number(row.index_generation || 1));

    const config = await loadKbRuntimeConfig();
    const oldFileId = previousBailianFileId || (replaceExisting ? row.bailian_file_id : null);
    if (oldFileId) {
      await enqueueBailianCleanup(oldFileId);
    }

    if (!config.ready) {
      await pool.query(
        "UPDATE kb_documents SET index_status = 'unconfigured', index_error = '' WHERE id = ? AND is_archived = 0 AND index_generation = ?",
        [docId, expectedGeneration]
      );
      return;
    }

    await runWithIndexUploadSlot(async () => {
      try {
        // Re-check row right before reading potentially large file from disk
        const [freshRows] = await pool.query(
          "SELECT is_archived, index_generation FROM kb_documents WHERE id = ? LIMIT 1",
          [docId]
        );
        if (!freshRows.length || Number(freshRows[0].is_archived || 0) === 1 || Number(freshRows[0].index_generation || 1) !== expectedGeneration) {
          return;
        }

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
            versionNo: row.version_no,
            scopeType: row.scope_type,
            scopeLabel: row.scope_type === "company" ? "公司知识库" : (row.dept_name ? `${row.dept_name}知识库` : "个人知识库"),
            majorDepartmentName: row.dept_name || "",
            folderName: row.folder_name || "",
            ownerName: row.owner_display_name || row.owner_username || "",
            tags: row.tags || "",
            description: row.description || ""
          });
          uploadName = `kb_meta_${docId}_v${row.version_no || 1}.txt`;
          indexMode = "meta_card";
        }

        const { fileId } = await uploadBufferToBailianDataCenter(config, {
          fileName: uploadName,
          buffer: uploadBuf
        });

        // Optimistic concurrency check: only commit fileId if doc wasn't archived/deleted/replaced mid-upload
        const [updateRes] = await pool.query(
          "UPDATE kb_documents SET index_mode = ?, bailian_file_id = ?, bailian_job_id = NULL, index_status = 'parsing', index_error = '' WHERE id = ? AND is_archived = 0 AND index_generation = ?",
          [indexMode, fileId, docId, expectedGeneration]
        );
        if (!updateRes.affectedRows && fileId) {
          // Document was deleted, archived, or replaced while uploading -> clean up freshly uploaded remote file!
          await enqueueBailianCleanup(fileId);
        }
      } catch (err) {
        console.error(`[kb] remote index upload failed for doc #${docId}:`, err?.message || err);
        await pool.query(
          "UPDATE kb_documents SET index_status = 'failed', index_error = ? WHERE id = ? AND is_archived = 0 AND index_generation = ?",
          [String(err?.message || "提交 AI 解析失败").slice(0, 480), docId, expectedGeneration]
        );
      }
    });
  } finally {
    inFlightIndexDocs.delete(docId);
  }
}

// ---- Document Create / Update / Version Replace / Archive / Restore / Delete ----

export async function createKbDocument(actor, {
  fileName,
  mimeType,
  buffer = null,
  tempFilePath = null,
  fileSize = 0,
  sha256: precomputedSha256 = "",
  title = "",
  description = "",
  tags = "",
  scopeType = "personal",
  majorDepartmentId = undefined,
  folderId = null,
  sharedDepartmentIds = [],
  sharedUserIds = []
}) {
  const isStreamed = Boolean(tempFilePath);
  const actualSize = isStreamed ? Number(fileSize || 0) : (Buffer.isBuffer(buffer) ? buffer.length : 0);
  if ((!isStreamed && !Buffer.isBuffer(buffer)) || actualSize <= 0) {
    throw Object.assign(new Error("请选择要上传的文件"), { code: "EMPTY_FILE" });
  }
  if (actualSize > KB_MAX_FILE_BYTES) {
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
  const sha256 = precomputedSha256 || crypto.createHash("sha256").update(buffer).digest("hex");

  const pool = getDbPool();
  await assertStorageQuota(pool, actualSize);

  const departments = await listDepartments();
  const normalizedScope = normalizeScopeInput({
    actor,
    ownerUserId: Number(actor.id),
    departments,
    scopeType,
    majorDepartmentId,
    sharedDepartmentIds,
    sharedUserIds
  });

  const validatedFolderId = await validateFolderForScope(pool, folderId, {
    scopeType: normalizedScope.scopeType,
    majorDepartmentId: normalizedScope.majorDepartmentId,
    ownerUserId: Number(actor.id)
  });

  const { storageKey } = await commitUploadToStorage(cleanFileName, { buffer, tempFilePath });
  const kbCfg = await loadKbRuntimeConfig();
  const support = classifyBailianFileSupport(cleanFileName, actualSize);
  const initialIndexMode = support.nativeSupported ? "native" : "meta_card";
  const initialStatus = kbCfg.ready ? "pending" : "unconfigured";

  const conn = await pool.getConnection();
  let insertedId;
  try {
    await conn.beginTransaction();
    const [result] = await conn.query(
      `INSERT INTO kb_documents
        (title, description, tags, file_name, file_ext, mime_type, file_size, file_sha256, storage_key,
         scope_type, major_department_id, folder_id, owner_user_id, updated_by_user_id, version_no, is_archived,
         index_mode, index_status, index_error, index_generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, '', 1)`,
      [
        cleanTitle,
        cleanDesc,
        cleanTags,
        cleanFileName,
        fileExt,
        safeMime,
        actualSize,
        sha256,
        storageKey,
        normalizedScope.scopeType,
        normalizedScope.majorDepartmentId,
        validatedFolderId,
        Number(actor.id),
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
      ownerUserId: existing.ownerUserId,
      departments,
      scopeType: patch.scopeType !== undefined ? patch.scopeType : existing.scopeType,
      majorDepartmentId: patch.majorDepartmentId !== undefined ? patch.majorDepartmentId : existing.majorDepartmentId,
      sharedDepartmentIds: patch.sharedDepartmentIds !== undefined ? patch.sharedDepartmentIds : [...existing._aclDeptIds],
      sharedUserIds: patch.sharedUserIds !== undefined ? patch.sharedUserIds : [...existing._aclUserIds]
    });
  }

  const pool = getDbPool();
  const rawNextFolderId = patch.folderId !== undefined ? patch.folderId : existing.folderId;
  const nextFolderId = await validateFolderForScope(pool, rawNextFolderId, {
    scopeType: nextScope.scopeType,
    majorDepartmentId: nextScope.majorDepartmentId,
    ownerUserId: existing.ownerUserId
  });

  const metaTextChanged = nextTitle !== existing.title || nextDesc !== existing.description || nextTags !== existing.tags;
  const shouldRefreshMetaCard = !existing.isArchived && existing.indexMode === "meta_card" && metaTextChanged;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `UPDATE kb_documents
          SET title = ?, description = ?, tags = ?, scope_type = ?, major_department_id = ?, folder_id = ?, updated_by_user_id = ?
              ${shouldRefreshMetaCard ? ", index_generation = index_generation + 1, index_status = 'pending', index_error = ''" : ""}
        WHERE id = ?`,
      [nextTitle, nextDesc, nextTags, nextScope.scopeType, nextScope.majorDepartmentId, nextFolderId, Number(actor.id), existing.id]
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

  // Refresh metadata card when descriptive text changes on an active meta_card doc
  if (shouldRefreshMetaCard) {
    const kbCfg = await loadKbRuntimeConfig();
    if (kbCfg.ready) {
      setImmediate(() => {
        indexSingleDocumentToBailian(existing.id, { replaceExisting: true }).catch(() => {});
      });
    }
  }

  // Safe post-update readback: if manager/admin changed scope so actor itself no longer sees the doc, never throw 403 after commit!
  const { doc: updated, actorMajorDeptId } = await loadRawHydratedKbDocumentById(actor, existing.id);
  const stillVisible = canActorViewKbDoc(actor, updated, {
    actorMajorDeptId,
    aclDeptIds: updated._aclDeptIds,
    aclUserIds: updated._aclUserIds
  });
  return {
    ...presentDocForClient(updated),
    ...(stillVisible ? {} : { visibilityRevokedForActor: true })
  };
}

/**
 * In-place version replacement: preserves document ID, permissions, folder, and share links,
 * increments version_no and index_generation, replaces file on disk, queues old index cleanup, and re-indexes new file.
 */
export async function replaceKbDocumentVersion(actor, documentId, {
  fileName,
  mimeType,
  buffer = null,
  tempFilePath = null,
  fileSize = 0,
  sha256: precomputedSha256 = "",
  title = undefined,
  description = undefined,
  tags = undefined
}) {
  const existing = await getKbDocumentForActor(actor, documentId, { requireManage: true });
  if (existing.isArchived) {
    throw Object.assign(new Error("已归档文档请先恢复后再上传新版本"), { code: "DOC_ARCHIVED" });
  }
  const isStreamed = Boolean(tempFilePath);
  const actualSize = isStreamed ? Number(fileSize || 0) : (Buffer.isBuffer(buffer) ? buffer.length : 0);
  if ((!isStreamed && !Buffer.isBuffer(buffer)) || actualSize <= 0) {
    throw Object.assign(new Error("请选择要上传的新版本文件"), { code: "EMPTY_FILE" });
  }
  if (actualSize > KB_MAX_FILE_BYTES) {
    throw Object.assign(new Error("单个文件不能超过 50 MB"), { code: "FILE_TOO_LARGE" });
  }

  const cleanFileName = path.basename(String(fileName || "").trim()).replace(/[\r\n\t]/g, "").slice(0, 240);
  if (!cleanFileName) {
    throw Object.assign(new Error("无效的文件名"), { code: "INVALID_FILE_NAME" });
  }
  const fileExt = path.extname(cleanFileName).toLowerCase().slice(0, 24);
  const nextTitle = title !== undefined && String(title).trim()
    ? String(title).trim().slice(0, 200)
    : existing.title;
  const nextDesc = description !== undefined ? String(description || "").trim().slice(0, 1000) : existing.description;
  const nextTags = tags !== undefined ? String(tags || "").trim().slice(0, 300) : existing.tags;
  const safeMime = inferSafeMimeType(cleanFileName, mimeType);
  const sha256 = precomputedSha256 || crypto.createHash("sha256").update(buffer).digest("hex");

  const pool = getDbPool();
  const netDelta = Math.max(0, actualSize - Number(existing.fileSize || 0));
  if (netDelta > 0) await assertStorageQuota(pool, netDelta);

  const { storageKey: newStorageKey } = await commitUploadToStorage(cleanFileName, { buffer, tempFilePath });
  const kbCfg = await loadKbRuntimeConfig();
  const support = classifyBailianFileSupport(cleanFileName, actualSize);
  const nextIndexMode = support.nativeSupported ? "native" : "meta_card";
  const nextStatus = kbCfg.ready ? "pending" : "unconfigured";

  const oldStorageKey = existing.storageKey;
  const oldBailianFileId = existing.bailianFileId;

  try {
    await pool.query(
      `UPDATE kb_documents
          SET title = ?, description = ?, tags = ?,
              file_name = ?, file_ext = ?, mime_type = ?, file_size = ?, file_sha256 = ?, storage_key = ?,
              version_no = version_no + 1, updated_by_user_id = ?, last_reviewed_at = CURRENT_TIMESTAMP,
              index_mode = ?, bailian_file_id = NULL, bailian_job_id = NULL, index_status = ?, index_error = '',
              index_generation = index_generation + 1
        WHERE id = ?`,
      [
        nextTitle,
        nextDesc,
        nextTags,
        cleanFileName,
        fileExt,
        safeMime,
        actualSize,
        sha256,
        newStorageKey,
        Number(actor.id),
        nextIndexMode,
        nextStatus,
        existing.id
      ]
    );
  } catch (err) {
    await removeFileFromStorage(newStorageKey);
    throw err;
  }

  // Clean up old disk file & enqueue old index cleanup + re-index asynchronously
  if (oldStorageKey && oldStorageKey !== newStorageKey) {
    removeFileFromStorage(oldStorageKey).catch(() => {});
  }
  if (oldBailianFileId) {
    enqueueBailianCleanup(oldBailianFileId).catch(() => {});
  }
  if (kbCfg.ready) {
    setImmediate(() => {
      indexSingleDocumentToBailian(existing.id, { replaceExisting: false }).catch((err) => {
        console.error("[kb] version re-index error:", err?.message || err);
      });
    });
  }

  const updated = await getKbDocumentForActor(actor, existing.id, { requireManage: false });
  return presentDocForClient(updated);
}

/**
 * Archives an outdated document: keeps original file for historical download,
 * removes it from remote AI index via persistent cleanup queue so AI never cites expired policies.
 */
export async function archiveKbDocument(actor, documentId) {
  const existing = await getKbDocumentForActor(actor, documentId, { requireManage: true });
  const oldBailianFileId = existing.bailianFileId;
  const pool = getDbPool();
  await pool.query(
    `UPDATE kb_documents
        SET is_archived = 1, archived_at = CURRENT_TIMESTAMP,
            bailian_file_id = NULL, bailian_job_id = NULL,
            index_status = 'archived', index_error = '',
            index_generation = index_generation + 1,
            updated_by_user_id = ?
      WHERE id = ?`,
    [Number(actor.id), existing.id]
  );

  if (oldBailianFileId) {
    enqueueBailianCleanup(oldBailianFileId).catch(() => {});
  }

  const updated = await getKbDocumentForActor(actor, existing.id, { requireManage: false });
  return presentDocForClient(updated);
}

/**
 * Restores an archived document back to active status and re-indexes it.
 */
export async function restoreKbDocument(actor, documentId) {
  const existing = await getKbDocumentForActor(actor, documentId, { requireManage: true });
  const kbCfg = await loadKbRuntimeConfig();
  const nextStatus = kbCfg.ready ? "pending" : "unconfigured";
  const pool = getDbPool();
  await pool.query(
    `UPDATE kb_documents
        SET is_archived = 0, archived_at = NULL,
            index_status = ?, index_error = '',
            index_generation = index_generation + 1,
            updated_by_user_id = ?
      WHERE id = ?`,
    [nextStatus, Number(actor.id), existing.id]
  );

  if (kbCfg.ready) {
    setImmediate(() => {
      indexSingleDocumentToBailian(existing.id, { replaceExisting: false }).catch((err) => {
        console.error("[kb] restore re-index error:", err?.message || err);
      });
    });
  }

  const updated = await getKbDocumentForActor(actor, existing.id, { requireManage: false });
  return presentDocForClient(updated);
}

export async function retryKbDocumentIndex(actor, documentId) {
  const existing = await getKbDocumentForActor(actor, documentId, { requireManage: true });
  if (existing.isArchived) {
    throw Object.assign(new Error("已归档文档不参与 AI 检索，如需启用请先恢复"), { code: "DOC_ARCHIVED" });
  }
  const kbCfg = await loadKbRuntimeConfig();
  if (!kbCfg.ready) {
    throw Object.assign(new Error("AI 知识库检索引擎尚未配置或未启用，请先在设置中心配置"), { code: "KB_NOT_CONFIGURED" });
  }
  const pool = getDbPool();
  const oldFileId = existing.bailianFileId;
  await pool.query(
    `UPDATE kb_documents
        SET bailian_file_id = NULL, bailian_job_id = NULL,
            index_status = 'pending', index_error = '',
            index_generation = index_generation + 1
      WHERE id = ?`,
    [existing.id]
  );
  if (oldFileId) {
    enqueueBailianCleanup(oldFileId).catch(() => {});
  }
  setImmediate(() => {
    indexSingleDocumentToBailian(existing.id, { replaceExisting: false }).catch(() => {});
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
    enqueueBailianCleanup(existing.bailianFileId).catch(() => {});
  }
  return { deletedId: existing.id };
}

// ---- Background Self-Healing Parse / Index / Cleanup Poller ----

let pollerTimer = null;
let pollingNow = false;

export async function advancePendingKbDocumentsOnce() {
  if (pollingNow) return;
  pollingNow = true;
  try {
    // 1. Drain failed remote vector deletions with backoff & clean stale upload temp files
    await processBailianCleanupQueueOnce();
    await cleanupStaleUploadTempFilesOnce();

    const pool = getDbPool();
    const config = await loadKbRuntimeConfig();
    if (!config.ready) return;

    // 2. Self-heal documents stranded in 'pending' (e.g. PM2 restart right after upload INSERT)
    const [pendingRows] = await pool.query(
      `SELECT id, updated_at
         FROM kb_documents
        WHERE is_archived = 0 AND index_status = 'pending'
        ORDER BY updated_at ASC
        LIMIT 8`
    );
    const nowMs = Date.now();
    for (const pRow of pendingRows) {
      const docId = Number(pRow.id);
      if (inFlightIndexDocs.has(docId)) continue;
      const ageMs = pRow.updated_at ? nowMs - new Date(pRow.updated_at).getTime() : 0;
      if (ageMs > 20 * 60 * 1000) {
        await pool.query(
          "UPDATE kb_documents SET index_status = 'failed', index_error = 'AI 索引排队超时，请点击重试' WHERE id = ? AND is_archived = 0 AND index_status = 'pending'",
          [docId]
        );
      } else if (ageMs >= 20 * 1000) {
        indexSingleDocumentToBailian(docId, { replaceExisting: false }).catch((err) => {
          console.warn(`[kb-poller] recovered pending doc #${docId} error:`, err?.message || err);
        });
      }
    }

    // 3. Advance documents currently in 'parsing' or 'indexing'
    const [rows] = await pool.query(
      `SELECT id, bailian_file_id, bailian_job_id, index_status, updated_at
         FROM kb_documents
        WHERE is_archived = 0 AND index_status IN ('parsing', 'indexing')
        ORDER BY updated_at ASC
        LIMIT 12`
    );
    if (!rows.length) return;

    for (const row of rows) {
      const docId = Number(row.id);
      const ageMs = row.updated_at ? nowMs - new Date(row.updated_at).getTime() : 0;
      if (ageMs > 20 * 60 * 1000) {
        await pool.query(
          "UPDATE kb_documents SET index_status = 'failed', index_error = 'AI 解析或建索引超时，请点击重试' WHERE id = ? AND is_archived = 0",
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
              "UPDATE kb_documents SET bailian_job_id = ?, index_status = 'indexing', index_error = '' WHERE id = ? AND is_archived = 0",
              [jobId, docId]
            );
          } else if (desc.status === "PARSE_FAILED" || desc.status === "FILE_IS_EXPIRED") {
            await pool.query(
              "UPDATE kb_documents SET index_status = 'failed', index_error = ? WHERE id = ? AND is_archived = 0",
              [`文档 AI 解析失败（${desc.status}）`, docId]
            );
          }
        } else if (row.index_status === "indexing" && row.bailian_job_id) {
          const st = await getBailianIndexJobStatus(config, row.bailian_job_id);
          if (st.status === "COMPLETED") {
            const docStatus = st.documents.find((d) => String(d.DocId || d.docId || "") === String(row.bailian_file_id));
            const failedDoc = docStatus && String(docStatus.Status || docStatus.status || "").toUpperCase() === "INSERT_ERROR";
            if (failedDoc) {
              await pool.query(
                "UPDATE kb_documents SET index_status = 'failed', index_error = ? WHERE id = ? AND is_archived = 0",
                [String(docStatus.Message || docStatus.message || "文档入库失败").slice(0, 480), docId]
              );
            } else {
              await pool.query(
                "UPDATE kb_documents SET index_status = 'ready', index_error = '' WHERE id = ? AND is_archived = 0",
                [docId]
              );
            }
          } else if (st.status === "FAILED") {
            await pool.query(
              "UPDATE kb_documents SET index_status = 'failed', index_error = '知识库建索引任务失败，请重试' WHERE id = ? AND is_archived = 0",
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

// ---- Permission-Strict Wide-Recall + Authorized-Only Rerank RAG ----

export async function searchKnowledgeBaseForActor(actor, {
  query = "",
  scope = "all", // "all" | "company" | "department" | "personal" | "shared"
  departmentId = null,
  documentId = null,
  topK = 6
} = {}) {
  const cleanQuery = String(query || "").trim();
  const pinnedDocId = documentId ? Number(documentId) : null;
  if (!cleanQuery && (!Number.isInteger(pinnedDocId) || pinnedDocId <= 0)) {
    return { ragEnabled: false, totalAccessibleDocs: 0, hits: [], matchedFiles: [] };
  }

  // ---- Pinned Single-Document Deep Search Mode (Strict ACL + Local Full-Text Supplement) ----
  if (Number.isInteger(pinnedDocId) && pinnedDocId > 0) {
    const doc = await getKbDocumentForActor(actor, pinnedDocId, { requireManage: false });
    const config = await loadKbRuntimeConfig();
    const limit = Math.min(10, Math.max(1, Number(topK || 6)));
    const sourceMeta = {
      documentId: doc.id,
      title: doc.title,
      fileName: doc.fileName,
      fileExt: doc.fileExt,
      versionNo: doc.versionNo,
      folderName: doc.folderName || "",
      scopeLabel: doc.scopeLabel,
      majorDepartmentName: doc.majorDepartmentName || "",
      ownerName: doc.ownerName || "",
      canPreview: doc.canPreview,
      previewKind: doc.previewKind,
      previewUrl: doc.previewUrl,
      downloadUrl: doc.downloadUrl
    };

    const hits = [];
    let ragError = "";
    let retrievalStrategy = "pinned_document";

    if (config.ready && !doc.isArchived && doc.indexStatus === "ready" && doc.bailianFileId && cleanQuery) {
      try {
        const rawNodes = await retrieveFromBailianIndex(config, {
          query: cleanQuery,
          denseTopK: 60,
          sparseTopK: 60,
          enableReranking: false
        });
        const seen = new Set();
        const docNodes = [];
        for (const node of rawNodes) {
          if (String(node.docId) !== String(doc.bailianFileId)) continue;
          const dedupeKey = node.text.slice(0, 140);
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          docNodes.push({ doc, score: Number(node.score || 0), text: node.text, title: doc.title, tags: doc.tags });
        }
        docNodes.sort((a, b) => b.score - a.score);
        const topNodes = rerankAuthorizedCandidatesLocal(cleanQuery, docNodes, limit);
        for (const picked of topNodes) {
          hits.push({
            ...sourceMeta,
            score: Number(picked.score.toFixed(4)),
            excerpt: picked.text.slice(0, 1400)
          });
        }
        if (hits.length) retrievalStrategy = "pinned_document_rag";
      } catch (err) {
        ragError = err?.message || "知识库智能检索暂时不可用";
      }
    }

    // Supplement with direct local text extraction for summaries, short/unindexed docs, or sparse RAG chunks
    const wantsFullDocSummary = !cleanQuery || /总结|概括|要点|全文|梳理|介绍|主要内容|核心|提炼|翻译|改写|大纲/.test(cleanQuery);
    let directText = "";
    if (wantsFullDocSummary || hits.length < 2) {
      try {
        const fullPath = resolveSafeFilePath(doc.storageKey);
        directText = await extractKbPlainTextForAi(fullPath, {
          fileExt: doc.fileExt,
          mimeType: doc.mimeType,
          maxChars: 10000
        });
      } catch {
        directText = "";
      }
    }
    if (directText) {
      retrievalStrategy = hits.length ? "pinned_document_rag_plus_text" : "pinned_document_direct_text";
      hits.unshift({
        ...sourceMeta,
        score: 1,
        excerpt: directText
      });
    }

    recordKbAiHits([doc.id]);
    return {
      ragEnabled: config.ready,
      ragError: ragError || undefined,
      retrievalStrategy,
      pinnedDocument: sourceMeta,
      totalAccessibleDocs: 1,
      indexedAccessibleDocs: doc.indexStatus === "ready" ? 1 : 0,
      hits: hits.slice(0, limit),
      matchedFiles: [{
        ...sourceMeta,
        description: String(doc.description || "").slice(0, 200),
        tags: doc.tags || "",
        indexStatus: doc.indexStatus
      }]
    };
  }

  const pool = getDbPool();
  const [departments, config] = await Promise.all([listDepartments(), loadKbRuntimeConfig()]);
  const deptNameById = new Map(departments.map((d) => [Number(d.id), d.name]));
  const actorMajorDeptId = resolveMajorDepartmentId(actor?.departmentId, departments);
  const targetDeptId = departmentId ? resolveMajorDepartmentId(departmentId, departments) : null;
  const actorId = Number(actor.id);
  const vis = buildKbVisibilitySql(actor, actorMajorDeptId, "d");

  const whereConds = [vis.sql, "d.is_archived = 0"];
  const whereParams = [...vis.params];

  if (scope === "company") {
    whereConds.push("d.scope_type = 'company'");
    if (targetDeptId) {
      whereConds.push("d.major_department_id = ?");
      whereParams.push(targetDeptId);
    }
  } else if (scope === "department") {
    const effDept = targetDeptId || actorMajorDeptId;
    if (effDept) {
      whereConds.push(
        "((d.scope_type = 'department' AND d.major_department_id = ?) " +
        "OR (d.scope_type = 'custom' AND EXISTS (SELECT 1 FROM kb_doc_acl a2 WHERE a2.document_id = d.id AND a2.target_type = 'department' AND a2.target_id = ?)))"
      );
      whereParams.push(effDept, effDept);
    } else {
      whereConds.push("d.scope_type = 'department'");
    }
  } else if (scope === "personal") {
    whereConds.push("d.owner_user_id = ? AND d.scope_type IN ('personal', 'custom')");
    whereParams.push(actorId);
  } else if (scope === "shared") {
    whereConds.push("d.scope_type = 'custom' AND d.owner_user_id <> ?");
    whereParams.push(actorId);
  } else if (targetDeptId) {
    whereConds.push(
      "(d.scope_type = 'company' OR (d.scope_type = 'department' AND d.major_department_id = ?) " +
      "OR (d.scope_type = 'custom' AND EXISTS (SELECT 1 FROM kb_doc_acl a2 WHERE a2.document_id = d.id AND a2.target_type = 'department' AND a2.target_id = ?)))"
    );
    whereParams.push(targetDeptId, targetDeptId);
  }

  const baseWhere = whereConds.join(" AND ");

  // 1. Lightweight SQL queries: accessible counts, total indexed docs in DB (for dilution detection),
  //    authorized bailian_file_id map, and SQL metadata matches!
  const terms = cleanQuery
    .toLowerCase()
    .split(/[\s,，。；;、/|?？!！()（）《》「」]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1)
    .slice(0, 8);

  const likeClauses = [];
  const likeParams = [];
  for (const term of [cleanQuery, ...terms]) {
    const pat = `%${term.replace(/[%_\\]/g, "\\$&")}%`;
    likeClauses.push("(d.title LIKE ? ESCAPE '\\\\' OR d.file_name LIKE ? ESCAPE '\\\\' OR d.tags LIKE ? ESCAPE '\\\\' OR d.description LIKE ? ESCAPE '\\\\')");
    likeParams.push(pat, pat, pat, pat);
  }

  const [
    [[accessibleCountRow]],
    [[totalReadyRow]],
    [readyAuthRows],
    [metaCandidateRows]
  ] = await Promise.all([
    pool.query(`SELECT COUNT(*) AS cnt FROM kb_documents d WHERE ${baseWhere}`, whereParams),
    pool.query("SELECT COUNT(*) AS cnt FROM kb_documents WHERE is_archived = 0 AND index_status = 'ready' AND bailian_file_id IS NOT NULL"),
    pool.query(`
      SELECT d.id, d.title, d.file_name, d.file_ext, d.mime_type, d.tags, d.scope_type, d.major_department_id, d.version_no,
             d.bailian_file_id, u.display_name AS owner_display_name, u.username AS owner_username,
             f.name AS folder_name
        FROM kb_documents d
        JOIN users u ON u.id = d.owner_user_id
        LEFT JOIN kb_folders f ON f.id = d.folder_id
       WHERE ${baseWhere} AND d.index_status = 'ready' AND d.bailian_file_id IS NOT NULL
    `, whereParams),
    likeClauses.length
      ? pool.query(`
          SELECT d.id, d.title, d.file_name, d.file_ext, d.mime_type, d.description, d.tags, d.scope_type, d.major_department_id,
                 d.version_no, d.index_status, u.display_name AS owner_display_name, u.username AS owner_username,
                 f.name AS folder_name
            FROM kb_documents d
            JOIN users u ON u.id = d.owner_user_id
            LEFT JOIN kb_folders f ON f.id = d.folder_id
           WHERE ${baseWhere} AND (${likeClauses.join(" OR ")})
           ORDER BY d.updated_at DESC
           LIMIT 40
        `, [...whereParams, ...likeParams])
      : Promise.resolve([[]])
  ]);

  const totalAccessibleDocs = Number(accessibleCountRow?.cnt || 0);
  if (totalAccessibleDocs === 0) {
    return { ragEnabled: config.ready, totalAccessibleDocs: 0, indexedAccessibleDocs: 0, hits: [], matchedFiles: [] };
  }

  const matchedFiles = metaCandidateRows
    .map((r) => {
      const majorDeptName = r.major_department_id ? (deptNameById.get(Number(r.major_department_id)) || "") : "";
      const ownerName = r.owner_display_name || r.owner_username || "";
      const hay = `${r.title} ${r.file_name} ${r.tags || ""} ${r.description || ""} ${majorDeptName} ${ownerName}`.toLowerCase();
      let score = 0;
      if (hay.includes(cleanQuery.toLowerCase())) score += 5;
      for (const term of terms) {
        if (String(r.title || "").toLowerCase().includes(term)) score += 3;
        else if (String(r.tags || "").toLowerCase().includes(term)) score += 2;
        else if (hay.includes(term)) score += 1;
      }
      return { r, majorDeptName, ownerName, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ r, majorDeptName, ownerName }) => {
      const docId = Number(r.id);
      const previewKind = getKbPreviewKind(r.mime_type, r.file_ext);
      return {
        documentId: docId,
        title: r.title,
        fileName: r.file_name,
        fileExt: r.file_ext || "",
        versionNo: Math.max(1, Number(r.version_no || 1)),
        folderName: r.folder_name || "",
        scopeLabel: scopeLabelForDoc({ scopeType: r.scope_type, majorDepartmentId: r.major_department_id }, deptNameById),
        majorDepartmentName: majorDeptName,
        ownerName,
        description: String(r.description || "").slice(0, 200),
        tags: r.tags || "",
        indexStatus: r.index_status,
        canPreview: Boolean(previewKind),
        previewKind,
        previewUrl: previewKind ? (isStructuredPreviewKind(previewKind) ? `/api/kb/documents/${docId}/preview-data` : `/api/kb/documents/${docId}/preview`) : null,
        downloadUrl: `/api/kb/documents/${docId}/download`
      };
    });

  // 2. Semantic RAG retrieval with anti-dilution Wide Recall + Authorized-Only Rerank!
  const allowedByFileId = new Map();
  for (const r of readyAuthRows) {
    const docId = Number(r.id);
    const majorDeptName = r.major_department_id ? (deptNameById.get(Number(r.major_department_id)) || "") : "";
    const previewKind = getKbPreviewKind(r.mime_type, r.file_ext);
    allowedByFileId.set(String(r.bailian_file_id), {
      id: docId,
      title: r.title,
      fileName: r.file_name,
      fileExt: r.file_ext || "",
      tags: r.tags || "",
      versionNo: Math.max(1, Number(r.version_no || 1)),
      folderName: r.folder_name || "",
      scopeLabel: scopeLabelForDoc({ scopeType: r.scope_type, majorDepartmentId: r.major_department_id }, deptNameById),
      majorDepartmentName: majorDeptName,
      ownerName: r.owner_display_name || r.owner_username || "",
      canPreview: Boolean(previewKind),
      previewKind,
      previewUrl: previewKind ? (isStructuredPreviewKind(previewKind) ? `/api/kb/documents/${docId}/preview-data` : `/api/kb/documents/${docId}/preview`) : null,
      downloadUrl: `/api/kb/documents/${docId}/download`
    });
  }

  const totalReadyDocs = Number(totalReadyRow?.cnt || 0);
  const needsWideRecall = allowedByFileId.size < totalReadyDocs;
  const limit = Math.min(10, Math.max(1, Number(topK || 6)));

  let hits = [];
  let ragError = "";
  let retrievalStrategy = "none";

  if (config.ready && allowedByFileId.size > 0) {
    try {
      if (!needsWideRecall) {
        retrievalStrategy = "bailian_native_rerank";
        const nodes = await retrieveFromBailianIndex(config, {
          query: cleanQuery,
          denseTopK: 50,
          sparseTopK: 50,
          enableReranking: true,
          rerankTopN: 20,
          rerankMinScore: 0.05
        });
        for (const node of nodes) {
          const authorizedDoc = allowedByFileId.get(String(node.docId));
          if (!authorizedDoc) continue;
          hits.push({
            documentId: authorizedDoc.id,
            title: authorizedDoc.title,
            fileName: authorizedDoc.fileName,
            fileExt: authorizedDoc.fileExt,
            versionNo: authorizedDoc.versionNo,
            folderName: authorizedDoc.folderName,
            scopeLabel: authorizedDoc.scopeLabel,
            majorDepartmentName: authorizedDoc.majorDepartmentName,
            ownerName: authorizedDoc.ownerName,
            score: Number(node.score.toFixed(4)),
            excerpt: node.text.slice(0, 1200),
            canPreview: authorizedDoc.canPreview,
            previewKind: authorizedDoc.previewKind,
            previewUrl: authorizedDoc.previewUrl,
            downloadUrl: authorizedDoc.downloadUrl
          });
          if (hits.length >= limit) break;
        }
      } else {
        const rawNodes = await retrieveFromBailianIndex(config, {
          query: cleanQuery,
          denseTopK: 60,
          sparseTopK: 60,
          enableReranking: false
        });

        const seen = new Set();
        const authorizedCandidates = [];
        for (const node of rawNodes) {
          const authorizedDoc = allowedByFileId.get(String(node.docId));
          if (!authorizedDoc) continue;
          const dedupeKey = `${authorizedDoc.id}:${node.text.slice(0, 140)}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          authorizedCandidates.push({
            doc: authorizedDoc,
            score: Number(node.score || 0),
            text: node.text,
            title: authorizedDoc.title,
            tags: authorizedDoc.tags
          });
        }

        authorizedCandidates.sort((a, b) => b.score - a.score);
        const poolForRerank = authorizedCandidates.slice(0, 35);

        if (poolForRerank.length > 0) {
          let reranked = null;
          try {
            const aiCfg = await loadAiRuntimeConfig();
            if (aiCfg.provider === "dashscope" && aiCfg.apiKey) {
              const rerankDocs = poolForRerank.map((c) => `【${c.doc.title}】\n${c.text.slice(0, 1800)}`);
              reranked = await rerankTextsWithDashScope({
                apiKey: aiCfg.apiKey,
                query: cleanQuery,
                documents: rerankDocs,
                topN: limit
              });
            }
          } catch (rerankErr) {
            console.warn("[kb] DashScope rerank fallback to local:", rerankErr?.message || rerankErr);
            reranked = null;
          }

          if (Array.isArray(reranked) && reranked.length > 0) {
            retrievalStrategy = "wide_recall_dashscope_rerank";
            hits = reranked.map((item) => {
              const picked = poolForRerank[item.index];
              return {
                documentId: picked.doc.id,
                title: picked.doc.title,
                fileName: picked.doc.fileName,
                fileExt: picked.doc.fileExt,
                versionNo: picked.doc.versionNo,
                folderName: picked.doc.folderName,
                scopeLabel: picked.doc.scopeLabel,
                majorDepartmentName: picked.doc.majorDepartmentName,
                ownerName: picked.doc.ownerName,
                score: Number(item.score.toFixed(4)),
                excerpt: picked.text.slice(0, 1200),
                canPreview: picked.doc.canPreview,
                previewKind: picked.doc.previewKind,
                previewUrl: picked.doc.previewUrl,
                downloadUrl: picked.doc.downloadUrl
              };
            });
          } else {
            retrievalStrategy = "wide_recall_local_rerank";
            const localTop = rerankAuthorizedCandidatesLocal(cleanQuery, poolForRerank, limit);
            hits = localTop.map((picked) => ({
              documentId: picked.doc.id,
              title: picked.doc.title,
              fileName: picked.doc.fileName,
              fileExt: picked.doc.fileExt,
              versionNo: picked.doc.versionNo,
              folderName: picked.doc.folderName,
              scopeLabel: picked.doc.scopeLabel,
              majorDepartmentName: picked.doc.majorDepartmentName,
              ownerName: picked.doc.ownerName,
              score: Number(picked.score.toFixed(4)),
              excerpt: picked.text.slice(0, 1200),
              canPreview: picked.doc.canPreview,
              previewKind: picked.doc.previewKind,
              previewUrl: picked.doc.previewUrl,
              downloadUrl: picked.doc.downloadUrl
            }));
          }
        } else {
          retrievalStrategy = "wide_recall_empty";
        }
      }
    } catch (err) {
      ragError = err?.message || "知识库智能检索暂时不可用";
      console.warn("[kb] retrieveFromBailianIndex error:", ragError);
    }
  }

  if (hits.length) {
    recordKbAiHits(hits.map((h) => h.documentId));
  }

  return {
    ragEnabled: config.ready,
    ragError: ragError || undefined,
    retrievalStrategy,
    totalAccessibleDocs,
    indexedAccessibleDocs: allowedByFileId.size,
    hits,
    matchedFiles
  };
}
