import crypto from "node:crypto";
import path from "node:path";

import { decryptSecret, encryptSecret, maskSecret } from "./crypto-utils.js";
import { getDbPool } from "./db.js";

const DEFAULT_BAILIAN_ENDPOINT = "bailian.cn-beijing.aliyuncs.com";
const BAILIAN_API_VERSION = "2023-12-29";
const BAILIAN_TIMEOUT_MS = 45000;

// Bailian native document-search parser limits by extension
const BAILIAN_DOC_EXTS = new Set([".pdf", ".doc", ".docx", ".wps", ".ppt", ".pptx"]);
const BAILIAN_TEXT_EXTS = new Set([".txt", ".md", ".markdown", ".html", ".htm", ".xls", ".xlsx"]);
const BAILIAN_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".bmp", ".gif"]);

const MAX_DOC_BYTES = 150 * 1024 * 1024;
const MAX_TEXT_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export function classifyBailianFileSupport(fileName, sizeBytes = 0) {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  const size = Number(sizeBytes || 0);
  if (BAILIAN_DOC_EXTS.has(ext)) {
    return size <= MAX_DOC_BYTES
      ? { nativeSupported: true, ext, reason: "" }
      : { nativeSupported: false, ext, reason: "超过百炼 150MB 原生解析上限，已按元数据卡片入库" };
  }
  if (BAILIAN_TEXT_EXTS.has(ext)) {
    return size <= MAX_TEXT_BYTES
      ? { nativeSupported: true, ext, reason: "" }
      : { nativeSupported: false, ext, reason: "超过百炼 10MB 文本/表格解析上限，已按元数据卡片入库" };
  }
  if (BAILIAN_IMAGE_EXTS.has(ext)) {
    return size <= MAX_IMAGE_BYTES
      ? { nativeSupported: true, ext, reason: "" }
      : { nativeSupported: false, ext, reason: "超过百炼 20MB 图片解析上限，已按元数据卡片入库" };
  }
  return { nativeSupported: false, ext, reason: "非文档类源文件，原件可直接下载，元数据已入库支持 AI 检索" };
}

export function validateBailianEndpoint(rawEndpoint) {
  const clean = String(rawEndpoint || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (!clean) return DEFAULT_BAILIAN_ENDPOINT;
  if (!/^[a-z0-9.-]+\.aliyuncs\.com$/.test(clean) || clean.includes("..")) {
    throw Object.assign(new Error("百炼 Endpoint 必须为合法的 *.aliyuncs.com 官方域名"), { code: "INVALID_KB_CONFIG" });
  }
  return clean;
}

function percentEncode(str) {
  return encodeURIComponent(String(str ?? ""))
    .replace(/!/g, "%21")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/\*/g, "%2A");
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data, "utf8").digest("hex");
}

function encodeCanonicalPairs(params = {}) {
  const pairs = [];
  function flatten(prefix, value) {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((v, idx) => flatten(`${prefix}.${idx + 1}`, v));
    } else if (typeof value === "object") {
      Object.entries(value).forEach(([k, v]) => flatten(`${prefix}.${k}`, v));
    } else {
      pairs.push([prefix, String(value)]);
    }
  }
  Object.entries(params).forEach(([k, v]) => {
    if (v === undefined || v === null) return;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      pairs.push([k, String(v)]);
    } else {
      flatten(k, v);
    }
  });
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return pairs.map(([k, v]) => `${percentEncode(k)}=${percentEncode(v)}`).join("&");
}

export function signAliyunRoaV3Request({
  method = "GET",
  endpoint,
  pathname,
  action,
  version = BAILIAN_API_VERSION,
  query = {},
  formBody = null,
  accessKeyId,
  accessKeySecret,
  isoDate = null,
  nonce = null
}) {
  const alg = "ACS3-HMAC-SHA256";
  const safeMethod = String(method || "GET").toUpperCase();
  const safeDate = isoDate || new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const safeNonce = nonce || crypto.randomBytes(16).toString("hex");
  const bodyStr = formBody && Object.keys(formBody).length > 0 ? encodeCanonicalPairs(formBody) : "";
  const hashedPayload = sha256Hex(bodyStr);

  const headers = {
    host: endpoint,
    "x-acs-action": action,
    "x-acs-version": version,
    "x-acs-date": safeDate,
    "x-acs-signature-nonce": safeNonce,
    "x-acs-content-sha256": hashedPayload
  };
  if (bodyStr) {
    headers["content-type"] = "application/x-www-form-urlencoded";
  }

  const canonicalQuery = encodeCanonicalPairs(query);
  const signedKeys = Object.keys(headers)
    .filter((k) => k === "host" || k === "content-type" || k.startsWith("x-acs-"))
    .sort();
  const canonicalHeaders = signedKeys.map((k) => `${k}:${String(headers[k]).trim()}\n`).join("");
  const signedHeaders = signedKeys.join(";");
  const canonicalRequest = [
    safeMethod,
    pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    hashedPayload
  ].join("\n");

  const stringToSign = `${alg}\n${sha256Hex(canonicalRequest)}`;
  const signature = crypto.createHmac("sha256", accessKeySecret).update(stringToSign, "utf8").digest("hex");
  headers.Authorization = `${alg} Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;

  const url = `https://${endpoint}${pathname}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  return { url, method: safeMethod, headers, bodyStr };
}

async function callBailianApi(config, { method = "GET", pathname, action, query = {}, formBody = null, timeoutMs = BAILIAN_TIMEOUT_MS }) {
  if (!config?.configured) {
    throw Object.assign(new Error("阿里云百炼知识库尚未完成配置"), { code: "KB_NOT_CONFIGURED" });
  }
  const signed = signAliyunRoaV3Request({
    method,
    endpoint: config.endpoint,
    pathname,
    action,
    query,
    formBody,
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(signed.url, {
      method: signed.method,
      headers: signed.headers,
      ...(signed.bodyStr && !["GET", "HEAD"].includes(signed.method) ? { body: signed.bodyStr } : {}),
      signal: controller.signal
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { Message: text };
    }
    if (!res.ok || parsed?.Success === false) {
      const msg = parsed?.Message || `百炼接口 ${action} 调用失败 (HTTP ${res.status})`;
      throw Object.assign(new Error(msg), {
        code: parsed?.Code || "BAILIAN_API_ERROR",
        status: res.status,
        requestId: parsed?.RequestId || ""
      });
    }
    return parsed;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw Object.assign(new Error(`百炼知识库请求超时（${action}）`), { code: "BAILIAN_TIMEOUT" });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---- Runtime Config Persistence (system_settings + .env fallback) ----

const KB_SETTING_KEYS = [
  "kb_enabled",
  "kb_endpoint",
  "kb_workspace_id",
  "kb_index_id",
  "kb_category_id",
  "kb_ak_id_enc",
  "kb_ak_secret_enc"
];

async function readKbSettingsMap() {
  const pool = getDbPool();
  const [rows] = await pool.query(
    "SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN (?)",
    [KB_SETTING_KEYS]
  );
  return new Map(rows.map((r) => [r.setting_key, r.setting_value]));
}

async function upsertSetting(key, value, userId) {
  const pool = getDbPool();
  await pool.query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_by)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
    [key, String(value ?? ""), userId || null]
  );
}

export async function loadKbRuntimeConfig() {
  const map = await readKbSettingsMap();

  const dbAkId = decryptSecret(map.get("kb_ak_id_enc") || "");
  const dbAkSecret = decryptSecret(map.get("kb_ak_secret_enc") || "");
  const envAkId = String(process.env.BAILIAN_ACCESS_KEY_ID || "").trim();
  const envAkSecret = String(process.env.BAILIAN_ACCESS_KEY_SECRET || "").trim();

  const accessKeyId = dbAkId || envAkId;
  const accessKeySecret = dbAkSecret || envAkSecret;
  const keySource = dbAkId && dbAkSecret ? "db" : (envAkId && envAkSecret ? "env" : "none");

  const endpoint = validateBailianEndpoint(map.get("kb_endpoint") || process.env.BAILIAN_ENDPOINT || DEFAULT_BAILIAN_ENDPOINT);
  const workspaceId = String(map.get("kb_workspace_id") || process.env.BAILIAN_WORKSPACE_ID || "").trim();
  const indexId = String(map.get("kb_index_id") || process.env.BAILIAN_INDEX_ID || "").trim();
  const categoryId = String(map.get("kb_category_id") || process.env.BAILIAN_CATEGORY_ID || "default").trim() || "default";

  const enabledRaw = map.get("kb_enabled");
  const enabled = enabledRaw === undefined ? true : enabledRaw !== "0" && enabledRaw !== "false";
  const configured = Boolean(accessKeyId && accessKeySecret && workspaceId && indexId);

  return {
    enabled,
    configured,
    ready: Boolean(enabled && configured),
    endpoint,
    workspaceId,
    indexId,
    categoryId,
    accessKeyId,
    accessKeySecret,
    keySource
  };
}

export async function getAdminKbConfigView() {
  const cfg = await loadKbRuntimeConfig();
  return {
    enabled: cfg.enabled,
    configured: cfg.configured,
    ready: cfg.ready,
    endpoint: cfg.endpoint,
    workspaceId: cfg.workspaceId,
    indexId: cfg.indexId,
    categoryId: cfg.categoryId,
    accessKeyIdMasked: cfg.accessKeyId ? maskSecret(cfg.accessKeyId, { prefix: 6, suffix: 4 }) : "",
    accessKeySecretMasked: cfg.accessKeySecret ? maskSecret(cfg.accessKeySecret, { prefix: 4, suffix: 4 }) : "",
    keySource: cfg.keySource
  };
}

export async function saveKbConfig(input = {}, actorUserId = null) {
  const endpoint = validateBailianEndpoint(input.endpoint || DEFAULT_BAILIAN_ENDPOINT);
  const workspaceId = String(input.workspaceId ?? "").trim().slice(0, 128);
  const indexId = String(input.indexId ?? "").trim().slice(0, 128);
  const categoryId = String(input.categoryId ?? "default").trim().slice(0, 128) || "default";
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);

  if (workspaceId && !/^[a-zA-Z0-9_-]{3,128}$/.test(workspaceId)) {
    throw Object.assign(new Error("WorkspaceId 格式不正确"), { code: "INVALID_KB_CONFIG" });
  }
  if (indexId && !/^[a-zA-Z0-9_-]{3,128}$/.test(indexId)) {
    throw Object.assign(new Error("IndexId 格式不正确"), { code: "INVALID_KB_CONFIG" });
  }
  if (categoryId && !/^[a-zA-Z0-9_-]{1,128}$/.test(categoryId)) {
    throw Object.assign(new Error("CategoryId 格式不正确"), { code: "INVALID_KB_CONFIG" });
  }

  await upsertSetting("kb_enabled", enabled ? "1" : "0", actorUserId);
  await upsertSetting("kb_endpoint", endpoint, actorUserId);
  await upsertSetting("kb_workspace_id", workspaceId, actorUserId);
  await upsertSetting("kb_index_id", indexId, actorUserId);
  await upsertSetting("kb_category_id", categoryId, actorUserId);

  if (input.clearAccessKey) {
    await upsertSetting("kb_ak_id_enc", "", actorUserId);
    await upsertSetting("kb_ak_secret_enc", "", actorUserId);
  } else {
    const newAkId = typeof input.accessKeyId === "string" ? input.accessKeyId.trim() : "";
    const newAkSecret = typeof input.accessKeySecret === "string" ? input.accessKeySecret.trim() : "";
    if (newAkId) {
      await upsertSetting("kb_ak_id_enc", encryptSecret(newAkId), actorUserId);
    }
    if (newAkSecret) {
      await upsertSetting("kb_ak_secret_enc", encryptSecret(newAkSecret), actorUserId);
    }
  }

  return getAdminKbConfigView();
}

// ---- Bailian Operations ----

export async function listBailianIndexDocuments(config, { pageNumber = 1, pageSize = 20 } = {}) {
  const res = await callBailianApi(config, {
    method: "GET",
    pathname: `/${encodeURIComponent(config.workspaceId)}/index/list_index_documents`,
    action: "ListIndexDocuments",
    query: {
      IndexId: config.indexId,
      PageNumber: pageNumber,
      PageSize: pageSize
    }
  });
  return {
    totalCount: Number(res?.Data?.TotalCount || 0),
    documents: Array.isArray(res?.Data?.Documents) ? res.Data.Documents : []
  };
}

export async function testKbConnection() {
  const config = await loadKbRuntimeConfig();
  if (!config.configured) {
    throw Object.assign(new Error("请先填写 WorkspaceId、IndexId 与 RAM 子账号 AccessKey 并保存"), { code: "KB_NOT_CONFIGURED" });
  }
  const started = Date.now();
  const info = await listBailianIndexDocuments(config, { pageNumber: 1, pageSize: 5 });
  return {
    ok: true,
    workspaceId: config.workspaceId,
    indexId: config.indexId,
    categoryId: config.categoryId,
    totalIndexedDocuments: info.totalCount,
    durationMs: Date.now() - started
  };
}

function sanitizeBailianUploadFilename(rawName) {
  const base = path.basename(String(rawName || "document.txt")).replace(/[\r\n\t/\\:*?"<>|]/g, "_").trim();
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length).slice(0, 80) || "document";
  return `${stem}${ext}`;
}

export async function uploadBufferToBailianDataCenter(config, { fileName, buffer }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw Object.assign(new Error("上传文件内容为空"), { code: "EMPTY_FILE" });
  }
  const safeFileName = sanitizeBailianUploadFilename(fileName);
  const md5 = crypto.createHash("md5").update(buffer).digest("hex");

  const leaseRes = await callBailianApi(config, {
    method: "POST",
    pathname: `/${encodeURIComponent(config.workspaceId)}/datacenter/category/${encodeURIComponent(config.categoryId)}`,
    action: "ApplyFileUploadLease",
    formBody: {
      FileName: safeFileName,
      Md5: md5,
      SizeInBytes: String(buffer.length),
      CategoryType: "UNSTRUCTURED"
    }
  });

  const leaseId = leaseRes?.Data?.FileUploadLeaseId;
  const uploadParam = leaseRes?.Data?.Param;
  if (!leaseId || !uploadParam?.Url) {
    throw Object.assign(new Error("百炼未返回有效的文件上传租约"), { code: "BAILIAN_LEASE_ERROR" });
  }

  const putController = new AbortController();
  const putTimer = setTimeout(() => putController.abort(), 90000);
  try {
    const putRes = await fetch(uploadParam.Url, {
      method: uploadParam.Method || "PUT",
      headers: uploadParam.Headers || {},
      body: buffer,
      signal: putController.signal
    });
    if (!putRes.ok) {
      throw Object.assign(new Error(`百炼临时存储上传失败 (HTTP ${putRes.status})`), { code: "BAILIAN_UPLOAD_ERROR" });
    }
  } finally {
    clearTimeout(putTimer);
  }

  const addRes = await callBailianApi(config, {
    method: "PUT",
    pathname: `/${encodeURIComponent(config.workspaceId)}/datacenter/file`,
    action: "AddFile",
    formBody: {
      LeaseId: leaseId,
      Parser: "DASHSCOPE_DOCMIND",
      CategoryId: config.categoryId,
      CategoryType: "UNSTRUCTURED"
    }
  });

  const fileId = addRes?.Data?.FileId;
  if (!fileId) {
    throw Object.assign(new Error("百炼未返回有效的文件 ID"), { code: "BAILIAN_ADD_FILE_ERROR" });
  }
  return { fileId, parser: addRes?.Data?.Parser || "DASHSCOPE_DOCMIND" };
}

export async function describeBailianFile(config, fileId) {
  const res = await callBailianApi(config, {
    method: "GET",
    pathname: `/${encodeURIComponent(config.workspaceId)}/datacenter/file/${encodeURIComponent(fileId)}/`,
    action: "DescribeFile"
  });
  return {
    fileId,
    status: String(res?.Data?.Status || ""),
    fileName: res?.Data?.FileName || "",
    raw: res?.Data || {}
  };
}

export async function submitBailianIndexAddJob(config, fileIds = []) {
  const cleanIds = (Array.isArray(fileIds) ? fileIds : [fileIds]).map((x) => String(x || "").trim()).filter(Boolean);
  if (!cleanIds.length) {
    throw Object.assign(new Error("缺少要导入知识库的文件 ID"), { code: "INVALID_FILE_IDS" });
  }
  const res = await callBailianApi(config, {
    method: "POST",
    pathname: `/${encodeURIComponent(config.workspaceId)}/index/add_documents_to_index`,
    action: "SubmitIndexAddDocumentsJob",
    query: {
      IndexId: config.indexId,
      SourceType: "DATA_CENTER_FILE",
      DocumentIds: JSON.stringify(cleanIds)
    }
  });
  const jobId = res?.Data?.Id;
  if (!jobId) {
    throw Object.assign(new Error("百炼未返回有效的索引任务 ID"), { code: "BAILIAN_INDEX_JOB_ERROR" });
  }
  return { jobId };
}

export async function getBailianIndexJobStatus(config, jobId) {
  const res = await callBailianApi(config, {
    method: "GET",
    pathname: `/${encodeURIComponent(config.workspaceId)}/index/job/status`,
    action: "GetIndexJobStatus",
    query: {
      IndexId: config.indexId,
      JobId: jobId
    }
  });
  return {
    jobId,
    status: String(res?.Data?.Status || ""),
    documents: Array.isArray(res?.Data?.Documents) ? res.Data.Documents : []
  };
}

export async function retrieveFromBailianIndex(config, {
  query,
  denseTopK = 40,
  sparseTopK = 40,
  enableReranking = true,
  rerankTopN = 20,
  rerankMinScore = 0.05
}) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return [];
  const safeDense = Math.min(200, Math.max(1, Number(denseTopK || 40)));
  const safeSparse = Math.min(200, Math.max(1, Number(sparseTopK || 40)));
  const res = await callBailianApi(config, {
    method: "POST",
    pathname: `/${encodeURIComponent(config.workspaceId)}/index/retrieve`,
    action: "Retrieve",
    query: {
      IndexId: config.indexId,
      Query: cleanQuery.slice(0, 500),
      DenseSimilarityTopK: safeDense,
      SparseSimilarityTopK: safeSparse,
      EnableReranking: Boolean(enableReranking),
      ...(enableReranking ? {
        RerankTopN: Math.min(20, Math.max(1, Number(rerankTopN || 20))),
        RerankMinScore: Number(rerankMinScore || 0.05)
      } : {})
    }
  });
  const nodes = Array.isArray(res?.Data?.Nodes) ? res.Data.Nodes : [];
  return nodes.map((node) => ({
    score: Number(node?.Score || 0),
    text: String(node?.Text || "").trim(),
    docId: String(node?.Metadata?.doc_id || "").trim(),
    docName: String(node?.Metadata?.doc_name || node?.Metadata?.title || "").trim()
  })).filter((n) => n.docId && n.text);
}

const DASHSCOPE_RERANK_URL = "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank";
const DASHSCOPE_RERANK_TIMEOUT_MS = 12000;

export async function rerankTextsWithDashScope({
  apiKey,
  query,
  documents = [],
  topN = 10,
  model = "gte-rerank-v2",
  timeoutMs = DASHSCOPE_RERANK_TIMEOUT_MS
}) {
  const cleanKey = String(apiKey || "").trim();
  const cleanQuery = String(query || "").trim();
  if (!cleanKey || !cleanQuery || !Array.isArray(documents) || !documents.length) {
    return null;
  }
  const clippedDocs = documents.slice(0, 60).map((d) => String(d || "").slice(0, 2200));
  const safeTopN = Math.min(clippedDocs.length, Math.max(1, Number(topN || 10)));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(DASHSCOPE_RERANK_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cleanKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        input: {
          query: cleanQuery.slice(0, 1000),
          documents: clippedDocs
        },
        parameters: {
          top_n: safeTopN,
          return_documents: false
        }
      }),
      signal: controller.signal
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = null;
    }
    if (!res.ok || !Array.isArray(parsed?.output?.results)) {
      throw new Error(parsed?.message || `DashScope rerank failed (HTTP ${res.status})`);
    }
    return parsed.output.results
      .map((item) => ({
        index: Number(item?.index),
        score: Number(item?.relevance_score ?? 0)
      }))
      .filter((item) => Number.isInteger(item.index) && item.index >= 0 && item.index < clippedDocs.length);
  } finally {
    clearTimeout(timer);
  }
}

export function rerankAuthorizedCandidatesLocal(query, candidates = [], topN = 10) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const cleanQuery = String(query || "").trim().toLowerCase();
  const terms = cleanQuery
    .split(/[\s,，。；;、/|?？!！()（）《》「」]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1)
    .slice(0, 10);

  const maxBase = Math.max(0.0001, ...candidates.map((c) => Number(c.score || 0)));
  const scored = candidates.map((cand, idx) => {
    const baseNorm = Number(cand.score || 0) / maxBase;
    const textLower = String(cand.text || "").toLowerCase();
    const titleLower = String(cand.title || "").toLowerCase();
    const tagsLower = String(cand.tags || "").toLowerCase();
    let lexicalHits = 0;
    for (const term of terms) {
      if (titleLower.includes(term)) lexicalHits += 1.6;
      else if (tagsLower.includes(term)) lexicalHits += 1.2;
      else if (textLower.includes(term)) lexicalHits += 1.0;
    }
    const exactBonus = cleanQuery.length >= 2 && (titleLower.includes(cleanQuery) || textLower.includes(cleanQuery)) ? 0.35 : 0;
    const lexicalNorm = terms.length ? Math.min(1, lexicalHits / (terms.length * 1.4)) : 0;
    const combined = Number((baseNorm * 0.65 + lexicalNorm * 0.35 + exactBonus).toFixed(4));
    return { ...cand, score: combined, _origIdx: idx };
  });

  scored.sort((a, b) => (b.score - a.score) || (a._origIdx - b._origIdx));
  return scored.slice(0, Math.max(1, Number(topN || 10))).map(({ _origIdx: _unused, ...rest }) => rest);
}

export async function deleteBailianDocument(config, fileId) {
  const cleanId = String(fileId || "").trim();
  if (!cleanId || !config?.configured) return;
  try {
    await callBailianApi(config, {
      method: "POST",
      pathname: `/${encodeURIComponent(config.workspaceId)}/index/delete_index_document`,
      action: "DeleteIndexDocument",
      query: {
        IndexId: config.indexId,
        DocumentIds: JSON.stringify([cleanId])
      }
    });
  } catch (err) {
    // Document may not have reached index yet; continue deleting from data center
    console.warn("[kb] DeleteIndexDocument warning:", err?.message || err);
  }
  try {
    await callBailianApi(config, {
      method: "DELETE",
      pathname: `/${encodeURIComponent(config.workspaceId)}/datacenter/file/${encodeURIComponent(cleanId)}/`,
      action: "DeleteFile"
    });
  } catch (err) {
    console.warn("[kb] DeleteFile warning:", err?.message || err);
  }
}
