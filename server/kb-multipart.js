import crypto from "crypto";
import fs from "fs";
import fsPromises from "fs/promises";
import os from "os";
import path from "path";

const MAX_META_BYTES = 64 * 1024;
const MAX_PART_HEADER_BYTES = 8 * 1024;
const HEADER_DELIM = Buffer.from("\r\n\r\n");

/**
 * Extracts boundary string from a `Content-Type: multipart/form-data; boundary=...` header.
 */
export function extractMultipartBoundary(contentType = "") {
  const raw = String(contentType || "");
  if (!/^multipart\/form-data\b/i.test(raw)) return "";
  const match = raw.match(/;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i);
  const boundary = (match?.[1] || match?.[2] || "").trim();
  if (!boundary || boundary.length > 200) return "";
  return boundary;
}

function parseContentDisposition(headerLine = "") {
  const nameMatch = headerLine.match(/\bname="([^"]*)"/i);
  const fileMatch = headerLine.match(/\bfilename="([^"]*)"/i);
  const extFileMatch = headerLine.match(/\bfilename\*=UTF-8''([^\s;]+)/i);
  let fileName = fileMatch ? fileMatch[1] : "";
  if (extFileMatch) {
    try {
      fileName = decodeURIComponent(extFileMatch[1]);
    } catch {
      // fallback to plain filename
    }
  }
  return {
    name: nameMatch ? nameMatch[1] : "",
    fileName
  };
}

function parsePartHeaders(headerBuf) {
  const text = headerBuf.toString("utf8");
  const lines = text.split("\r\n");
  let name = "";
  let fileName = "";
  let contentType = "application/octet-stream";

  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (key === "content-disposition") {
      const parsed = parseContentDisposition(val);
      name = parsed.name;
      fileName = parsed.fileName;
    } else if (key === "content-type") {
      contentType = val || "application/octet-stream";
    }
  }
  return { name, fileName, contentType };
}

/**
 * Zero-dependency streaming `multipart/form-data` parser for KB uploads.
 * Streams the binary `file` part directly to a temporary file on disk while
 * computing SHA-256 and enforcing `maxFileBytes` on the fly — avoiding full
 * 50 MB RAM buffering and avoiding HTTP header length limits for `meta`.
 *
 * Caller MUST unlink `tempFilePath` (or move it via rename) in a finally block!
 */
export async function parseMultipartKbUpload(stream, contentType, {
  maxFileBytes = 50 * 1024 * 1024,
  tempDir = os.tmpdir()
} = {}) {
  const boundary = extractMultipartBoundary(contentType);
  if (!boundary) {
    throw Object.assign(new Error("无效的 multipart/form-data 请求头"), { code: "INVALID_MULTIPART" });
  }

  await fsPromises.mkdir(tempDir, { recursive: true });
  const firstBoundary = Buffer.from(`--${boundary}`);
  const nextBoundary = Buffer.from(`\r\n--${boundary}`);
  const keepTailLen = nextBoundary.length + 4;

  const fields = Object.create(null);
  let fileInfo = null;
  let activeTempPath = "";
  let activeWriteStream = null;
  let activeHash = null;
  let activeFileBytes = 0;
  let activeFileName = "";
  let activeFileMime = "application/octet-stream";
  let activeFieldName = "";
  let activeFieldChunks = [];
  let activeFieldBytes = 0;

  let state = "preamble"; // preamble | headers | body_field | body_file | done
  let buf = Buffer.alloc(0);

  const writeChunkToFile = async (chunk) => {
    if (!chunk.length) return;
    activeFileBytes += chunk.length;
    if (activeFileBytes > maxFileBytes) {
      throw Object.assign(new Error(`单个文件不能超过 ${Math.round(maxFileBytes / (1024 * 1024))} MB`), { code: "FILE_TOO_LARGE" });
    }
    activeHash.update(chunk);
    if (!activeWriteStream.write(chunk)) {
      await new Promise((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          activeWriteStream.off("drain", onDrain);
          activeWriteStream.off("error", onError);
        };
        activeWriteStream.once("drain", onDrain);
        activeWriteStream.once("error", onError);
      });
    }
  };

  const closeActiveFileStream = async () => {
    if (!activeWriteStream) return;
    const ws = activeWriteStream;
    activeWriteStream = null;
    await new Promise((resolve, reject) => {
      ws.once("finish", resolve);
      ws.once("error", reject);
      ws.end();
    });
  };

  const abortAndCleanup = async () => {
    if (activeWriteStream) {
      const ws = activeWriteStream;
      activeWriteStream = null;
      await new Promise((resolve) => {
        if (ws.closed || ws.destroyed) {
          resolve();
          return;
        }
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 1500);
        ws.once("close", done);
        ws.once("error", done);
        try { ws.destroy(); } catch { done(); }
      });
    }
    if (activeTempPath) {
      await fsPromises.unlink(activeTempPath).catch(() => {});
      activeTempPath = "";
    }
    if (fileInfo?.tempFilePath) {
      await fsPromises.unlink(fileInfo.tempFilePath).catch(() => {});
      fileInfo = null;
    }
  };

  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;

      let progress = true;
      while (progress && state !== "done") {
        progress = false;

        if (state === "preamble") {
          const idx = buf.indexOf(firstBoundary);
          if (idx === -1) {
            if (buf.length > firstBoundary.length + 1024) {
              buf = buf.subarray(buf.length - firstBoundary.length);
            }
            break;
          }
          const after = idx + firstBoundary.length;
          if (buf.length < after + 2) break;
          const marker = buf.subarray(after, after + 2).toString("latin1");
          if (marker === "--") {
            state = "done";
            buf = Buffer.alloc(0);
            break;
          }
          if (marker !== "\r\n") {
            throw Object.assign(new Error("无效的 multipart 边界格式"), { code: "INVALID_MULTIPART" });
          }
          buf = buf.subarray(after + 2);
          state = "headers";
          progress = true;
          continue;
        }

        if (state === "headers") {
          const idx = buf.indexOf(HEADER_DELIM);
          if (idx === -1) {
            if (buf.length > MAX_PART_HEADER_BYTES) {
              throw Object.assign(new Error("上传分片头过大"), { code: "INVALID_MULTIPART" });
            }
            break;
          }
          const headers = parsePartHeaders(buf.subarray(0, idx));
          buf = buf.subarray(idx + HEADER_DELIM.length);

          if (headers.name === "file" || headers.fileName) {
            if (fileInfo) {
              throw Object.assign(new Error("单次上传请求仅支持一个文件分片"), { code: "INVALID_MULTIPART" });
            }
            activeTempPath = path.join(tempDir, `kb-up-${Date.now().toString(36)}-${crypto.randomBytes(8).toString("hex")}.tmp`);
            activeWriteStream = fs.createWriteStream(activeTempPath, { flags: "wx" });
            activeHash = crypto.createHash("sha256");
            activeFileBytes = 0;
            activeFileName = headers.fileName || "";
            activeFileMime = headers.contentType || "application/octet-stream";
            state = "body_file";
          } else {
            activeFieldName = headers.name || "";
            activeFieldChunks = [];
            activeFieldBytes = 0;
            state = "body_field";
          }
          progress = true;
          continue;
        }

        if (state === "body_field" || state === "body_file") {
          const bIdx = buf.indexOf(nextBoundary);
          if (bIdx === -1) {
            // Safe to flush bytes strictly before potential boundary prefix at tail
            if (buf.length > keepTailLen) {
              const safeLen = buf.length - keepTailLen;
              const slice = buf.subarray(0, safeLen);
              buf = buf.subarray(safeLen);
              if (state === "body_file") {
                await writeChunkToFile(slice);
              } else {
                activeFieldBytes += slice.length;
                if (activeFieldBytes > MAX_META_BYTES) {
                  throw Object.assign(new Error("文件元数据过大（超出 64 KB）"), { code: "INVALID_META" });
                }
                activeFieldChunks.push(Buffer.from(slice));
              }
            }
            break;
          }

          const afterBoundary = bIdx + nextBoundary.length;
          if (buf.length < afterBoundary + 2) {
            break;
          }

          const tailData = buf.subarray(0, bIdx);
          const marker = buf.subarray(afterBoundary, afterBoundary + 2).toString("latin1");
          if (marker !== "\r\n" && marker !== "--") {
            throw Object.assign(new Error("无效的 multipart 结束标记"), { code: "INVALID_MULTIPART" });
          }

          if (state === "body_file") {
            await writeChunkToFile(tailData);
            await closeActiveFileStream();
            fileInfo = {
              tempFilePath: activeTempPath,
              fileName: activeFileName,
              mimeType: activeFileMime,
              size: activeFileBytes,
              sha256: activeHash.digest("hex")
            };
            activeTempPath = "";
            activeHash = null;
          } else {
            activeFieldBytes += tailData.length;
            if (activeFieldBytes > MAX_META_BYTES) {
              throw Object.assign(new Error("文件元数据过大（超出 64 KB）"), { code: "INVALID_META" });
            }
            if (tailData.length) activeFieldChunks.push(Buffer.from(tailData));
            if (activeFieldName) {
              fields[activeFieldName] = Buffer.concat(activeFieldChunks).toString("utf8");
            }
            activeFieldChunks = [];
            activeFieldBytes = 0;
          }

          buf = buf.subarray(afterBoundary + 2);
          state = marker === "--" ? "done" : "headers";
          progress = true;
        }
      }
    }

    if (state !== "done") {
      throw Object.assign(new Error("上传连接提前中断，请重试"), { code: "INVALID_MULTIPART" });
    }

    return { fields, file: fileInfo };
  } catch (err) {
    await abortAndCleanup();
    throw err;
  }
}
