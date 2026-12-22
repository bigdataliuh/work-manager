import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

const MAX_ZIP_ENTRIES = 600;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 36 * 1024 * 1024;
const MAX_DOCX_BLOCKS = 800;
const MAX_EMBEDDED_IMAGES = 12;
const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
const MAX_XLSX_SHEETS = 12;
const MAX_XLSX_ROWS = 400;
const MAX_XLSX_COLS = 40;
const MAX_PPTX_SLIDES = 60;
const MAX_TEXT_PREVIEW_CHARS = 120_000;

const SAFE_IMAGE_EXT_TO_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp"
};

export function getKbPreviewKind(mimeType = "", fileExt = "") {
  const ext = String(fileExt || "").toLowerCase();
  const baseMime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (ext === ".pdf" || baseMime === "application/pdf") return "pdf";
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext) || ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(baseMime)) {
    return "image";
  }
  if (ext === ".docx") return "docx";
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".pptx") return "pptx";
  if (ext === ".csv") return "csv";
  if (ext === ".md" || ext === ".markdown" || baseMime === "text/markdown") return "markdown";
  if (ext === ".txt" || ext === ".json" || ext === ".log" || baseMime === "text/plain" || baseMime === "application/json") {
    return "text";
  }
  return null;
}

export function isStructuredPreviewKind(kind) {
  return kind === "docx" || kind === "xlsx" || kind === "pptx" || kind === "csv" || kind === "markdown" || kind === "text";
}

function decodeTextBuffer(buf) {
  if (!buf || !buf.length) return "";
  let slice = buf;
  // Strip UTF-8 BOM
  if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
    slice = slice.subarray(3);
  }
  const utf8 = slice.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gb18030", { fatal: false }).decode(slice);
  } catch {
    return utf8;
  }
}

export function decodeXmlEntities(str = "") {
  if (!str || !str.includes("&")) return String(str || "");
  return String(str).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return "\"";
    if (entity === "apos") return "'";
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function getAttr(tagStr, attrName) {
  if (!tagStr) return "";
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = tagStr.match(re);
  return m ? decodeXmlEntities(m[1] !== undefined ? m[1] : (m[2] || "")) : "";
}

/**
 * Safe ZIP reader built on Central Directory + Node native zlib.inflateRawSync.
 * Guards against zip bombs via entry count, per-entry byte limit, and total byte limit.
 */
export function readZipEntries(buffer, {
  maxEntries = MAX_ZIP_ENTRIES,
  maxEntryBytes = MAX_ENTRY_UNCOMPRESSED_BYTES,
  maxTotalBytes = MAX_TOTAL_UNCOMPRESSED_BYTES,
  filter = null
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw Object.assign(new Error("文件不是有效的 Office 压缩文档格式"), { code: "INVALID_ZIP" });
  }
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw Object.assign(new Error("旧版二进制格式（.doc/.xls/.ppt）暂不支持在线预览，请下载查看"), { code: "LEGACY_OFFICE_FORMAT" });
  }

  // Locate End of Central Directory record (EOCD: PK\x05\x06)
  const minEocdPos = Math.max(0, buffer.length - 65557);
  let eocdPos = -1;
  for (let i = buffer.length - 22; i >= minEocdPos; i -= 1) {
    if (buffer[i] === 0x50 && buffer[i + 1] === 0x4b && buffer[i + 2] === 0x05 && buffer[i + 3] === 0x06) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw Object.assign(new Error("Office 文件结构损坏，无法在线预览"), { code: "INVALID_ZIP" });
  }

  const totalEntries = buffer.readUInt16LE(eocdPos + 10);
  const cdSize = buffer.readUInt32LE(eocdPos + 12);
  const cdOffset = buffer.readUInt32LE(eocdPos + 16);
  if (totalEntries > maxEntries) {
    throw Object.assign(new Error("文档内部资源过多，请下载原件查看"), { code: "ZIP_TOO_COMPLEX" });
  }
  if (cdOffset + cdSize > buffer.length) {
    throw Object.assign(new Error("Office 文件索引越界，请下载原件查看"), { code: "INVALID_ZIP" });
  }

  const entries = new Map();
  let totalDecompressed = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries && pos + 46 <= cdEnd; i += 1) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
    const compMethod = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const uncompSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);

    const rawName = buffer.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const entryName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    pos += 46 + nameLen + extraLen + commentLen;

    if (!entryName || entryName.endsWith("/") || entryName.includes("..")) continue;
    if (filter && !filter(entryName)) continue;
    if (uncompSize > maxEntryBytes) continue;
    if (totalDecompressed + uncompSize > maxTotalBytes) continue;
    if (localHeaderOffset + 30 > buffer.length) continue;
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buffer.length) continue;

    const compressed = buffer.subarray(dataStart, dataStart + compSize);
    let data;
    if (compMethod === 0) {
      data = Buffer.from(compressed);
    } else if (compMethod === 8) {
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
      } catch {
        continue;
      }
    } else {
      continue;
    }

    if (totalDecompressed + data.length > maxTotalBytes) continue;
    totalDecompressed += data.length;
    entries.set(entryName, data);
  }

  return entries;
}

function parseRelsMap(xml = "", baseDir = "") {
  const map = new Map();
  if (!xml) return map;
  const relRe = /<Relationship\b([^>]*?)\/?>/gi;
  let m;
  while ((m = relRe.exec(xml)) !== null) {
    const attrs = m[1];
    const id = getAttr(attrs, "Id");
    const target = getAttr(attrs, "Target");
    const targetMode = getAttr(attrs, "TargetMode");
    if (!id || !target) continue;
    if (/^external$/i.test(targetMode) || /^https?:\/\//i.test(target)) {
      map.set(id, { external: true, target });
    } else {
      const normalized = target.startsWith("/")
        ? target.replace(/^\/+/, "")
        : path.posix.normalize(path.posix.join(baseDir, target)).replace(/^\/+/, "");
      map.set(id, { external: false, target: normalized });
    }
  }
  return map;
}

/**
 * Extracts balanced top-level blocks matching `<tag ...>...</tag>` (handles nested same-name tags cleanly, e.g. nested Word tables).
 */
function extractBalancedElements(xml, tagName) {
  const results = [];
  if (!xml) return results;
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let cursor = 0;

  while (cursor < xml.length) {
    const start = xml.indexOf(openToken, cursor);
    if (start < 0) break;
    const nextChar = xml[start + openToken.length];
    if (nextChar !== ">" && nextChar !== " " && nextChar !== "/" && nextChar !== "\t" && nextChar !== "\r" && nextChar !== "\n") {
      cursor = start + openToken.length;
      continue;
    }
    const openEnd = xml.indexOf(">", start);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === "/") {
      results.push({ start, end: openEnd + 1, xml: xml.slice(start, openEnd + 1) });
      cursor = openEnd + 1;
      continue;
    }

    let depth = 1;
    let scan = openEnd + 1;
    while (depth > 0 && scan < xml.length) {
      const nextOpen = xml.indexOf(openToken, scan);
      const nextClose = xml.indexOf(closeToken, scan);
      if (nextClose < 0) {
        scan = xml.length;
        break;
      }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const ch = xml[nextOpen + openToken.length];
        if (ch === ">" || ch === " " || ch === "/" || ch === "\t" || ch === "\r" || ch === "\n") {
          const innerEnd = xml.indexOf(">", nextOpen);
          if (innerEnd < 0) {
            scan = xml.length;
            break;
          }
          if (xml[innerEnd - 1] !== "/") depth += 1;
          scan = innerEnd + 1;
          continue;
        }
        scan = nextOpen + openToken.length;
        continue;
      }
      depth -= 1;
      scan = nextClose + closeToken.length;
    }

    results.push({ start, end: scan, xml: xml.slice(start, scan) });
    cursor = scan;
  }
  return results;
}

function buildImageDataUrl(entries, entryPath, imageCounter) {
  if (imageCounter.count >= MAX_EMBEDDED_IMAGES) return null;
  const ext = path.posix.extname(entryPath).toLowerCase();
  const mime = SAFE_IMAGE_EXT_TO_MIME[ext];
  if (!mime) return null;
  const raw = entries.get(entryPath);
  if (!raw || !raw.length || raw.length > MAX_IMAGE_BYTES) return null;
  imageCounter.count += 1;
  return `data:${mime};base64,${raw.toString("base64")}`;
}

// ---- DOCX Parser ----

function parseDocxStyleMap(stylesXml = "") {
  const map = new Map();
  if (!stylesXml) return map;
  for (const st of extractBalancedElements(stylesXml, "w:style")) {
    const openTagEnd = st.xml.indexOf(">");
    const openTag = st.xml.slice(0, openTagEnd + 1);
    const styleId = getAttr(openTag, "w:styleId");
    const nameMatch = st.xml.match(/<w:name\b[^>]*w:val="([^"]+)"/i);
    if (styleId && nameMatch?.[1]) {
      map.set(styleId, decodeXmlEntities(nameMatch[1]));
    }
  }
  return map;
}

function detectHeadingLevel(styleId, styleMap) {
  const candidates = [styleId, styleMap.get(styleId) || ""].filter(Boolean);
  for (const s of candidates) {
    const low = String(s).trim().toLowerCase();
    if (low === "title" || low === "标题") return 1;
    if (low === "subtitle" || low === "副标题") return 2;
    const m = low.match(/^(?:heading|标题|toc)\s*([1-4])$/);
    if (m) return Number(m[1]);
  }
  return 0;
}

function extractWordRunsFromFragment(fragmentXml, relsMap, hrefOverride = "") {
  const runs = [];
  const runElements = extractBalancedElements(fragmentXml, "w:r");
  for (const r of runElements) {
    const rPrMatch = r.xml.match(/<w:rPr\b[^>]*>([\s\S]*?)<\/w:rPr>/i);
    const rPr = rPrMatch ? rPrMatch[1] : "";
    const bold = /<w:b(?:\s|\/|>)/i.test(rPr) && !/<w:b\b[^>]*w:val="(?:0|false)"/i.test(rPr);
    const italic = /<w:i(?:\s|\/|>)/i.test(rPr) && !/<w:i\b[^>]*w:val="(?:0|false)"/i.test(rPr);
    const underline = /<w:u(?:\s|\/|>)/i.test(rPr) && !/<w:u\b[^>]*w:val="none"/i.test(rPr);

    const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>/gi;
    let text = "";
    let tm;
    while ((tm = tokenRe.exec(r.xml)) !== null) {
      if (tm[1] !== undefined) text += decodeXmlEntities(tm[1]);
      else if (tm[0].startsWith("<w:tab")) text += "\t";
      else text += "\n";
    }
    if (!text) continue;

    const prev = runs[runs.length - 1];
    if (
      prev &&
      Boolean(prev.bold) === bold &&
      Boolean(prev.italic) === italic &&
      Boolean(prev.underline) === underline &&
      (prev.href || "") === (hrefOverride || "")
    ) {
      prev.text += text;
    } else {
      runs.push({
        text,
        ...(bold ? { bold: true } : {}),
        ...(italic ? { italic: true } : {}),
        ...(underline ? { underline: true } : {}),
        ...(hrefOverride ? { href: hrefOverride } : {})
      });
    }
  }
  return runs;
}

function parseDocxParagraph(pXml, { styleMap, relsMap, entries, imageCounter, includeImages = true }) {
  const pPrMatch = pXml.match(/<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/i);
  const pPr = pPrMatch ? pPrMatch[1] : "";
  const styleId = (pPr.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i) || [])[1] || "";
  const headingLevel = detectHeadingLevel(styleId, styleMap);
  const hasNumPr = /<w:numPr\b/i.test(pPr);
  const ilvlMatch = pPr.match(/<w:ilvl\b[^>]*w:val="(\d+)"/i);
  const listLevel = hasNumPr ? Math.min(4, Number(ilvlMatch?.[1] || 0)) : 0;

  // Walk direct w:r and w:hyperlink children inside w:p preserving reading order
  const runs = [];
  const innerStart = pXml.indexOf(">") + 1;
  const innerEnd = pXml.lastIndexOf("</w:p>");
  const inner = innerEnd > innerStart ? pXml.slice(innerStart, innerEnd) : "";

  const hlBlocks = extractBalancedElements(inner, "w:hyperlink");
  let cursor = 0;
  for (const hl of hlBlocks) {
    if (hl.start > cursor) {
      runs.push(...extractWordRunsFromFragment(inner.slice(cursor, hl.start), relsMap, ""));
    }
    const openEnd = hl.xml.indexOf(">");
    const rId = getAttr(hl.xml.slice(0, openEnd + 1), "r:id");
    const rel = rId ? relsMap.get(rId) : null;
    const href = rel?.external && /^https?:\/\//i.test(rel.target) ? rel.target : "";
    runs.push(...extractWordRunsFromFragment(hl.xml, relsMap, href));
    cursor = hl.end;
  }
  if (cursor < inner.length) {
    runs.push(...extractWordRunsFromFragment(inner.slice(cursor), relsMap, ""));
  }

  const images = [];
  if (includeImages) {
    const imgRe = /(?:r:embed|r:id)="(rId[^"]+)"/gi;
    let im;
    while ((im = imgRe.exec(pXml)) !== null) {
      const rel = relsMap.get(im[1]);
      if (rel && !rel.external && rel.target.startsWith("word/media/")) {
        const dataUrl = buildImageDataUrl(entries, rel.target, imageCounter);
        if (dataUrl) images.push(dataUrl);
      }
    }
  }

  const blocks = [];
  const plainText = runs.map((r) => r.text).join("").trim();
  if (plainText) {
    if (headingLevel > 0) {
      blocks.push({ type: "heading", level: headingLevel, runs });
    } else if (hasNumPr) {
      blocks.push({ type: "list_item", level: listLevel, runs });
    } else {
      blocks.push({ type: "paragraph", runs });
    }
  }
  for (const dataUrl of images) {
    blocks.push({ type: "image", dataUrl });
  }
  return blocks;
}

function parseDocxTable(tblXml, ctx) {
  const rows = [];
  const trElements = extractBalancedElements(tblXml, "w:tr");
  for (const tr of trElements.slice(0, 150)) {
    const cells = [];
    const tcElements = extractBalancedElements(tr.xml, "w:tc");
    for (const tc of tcElements.slice(0, 30)) {
      const tcPrMatch = tc.xml.match(/<w:tcPr\b[^>]*>([\s\S]*?)<\/w:tcPr>/i);
      const tcPr = tcPrMatch ? tcPrMatch[1] : "";
      const spanMatch = tcPr.match(/<w:gridSpan\b[^>]*w:val="(\d+)"/i);
      const colspan = Math.max(1, Math.min(20, Number(spanMatch?.[1] || 1)));
      const vMergeTag = tcPr.match(/<w:vMerge\b([^>]*)\/?>/i);
      let vMerge = null;
      if (vMergeTag) {
        const val = getAttr(vMergeTag[1], "w:val");
        vMerge = val === "restart" ? "restart" : "continue";
      }

      const paras = extractBalancedElements(tc.xml, "w:p");
      const lines = [];
      for (const p of paras) {
        const pBlocks = parseDocxParagraph(p.xml, { ...ctx, includeImages: false });
        for (const b of pBlocks) {
          if (b.runs) {
            const txt = b.runs.map((r) => r.text).join("").trim();
            if (txt) lines.push(txt);
          }
        }
      }
      cells.push({ text: lines.join("\n"), colspan, rowspan: 1, _vMerge: vMerge });
    }
    if (cells.length) rows.push(cells);
  }

  // Collapse vertical merges (vMerge) into rowspan cleanly
  for (let r = 0; r < rows.length; r += 1) {
    let colCursor = 0;
    for (let c = 0; c < rows[r].length; c += 1) {
      const cell = rows[r][c];
      cell._colStart = colCursor;
      colCursor += cell.colspan;
    }
  }
  for (let r = 1; r < rows.length; r += 1) {
    for (let c = 0; c < rows[r].length; c += 1) {
      const cell = rows[r][c];
      if (cell._vMerge === "continue") {
        // Find nearest non-continue cell above with matching colStart
        for (let up = r - 1; up >= 0; up -= 1) {
          const anchor = rows[up].find((x) => !x._skip && x._colStart === cell._colStart);
          if (anchor) {
            anchor.rowspan += 1;
            cell._skip = true;
            break;
          }
        }
      }
    }
  }

  const cleanedRows = rows
    .map((row) => row.filter((c) => !c._skip).map(({ text, colspan, rowspan }) => ({
      text,
      ...(colspan > 1 ? { colspan } : {}),
      ...(rowspan > 1 ? { rowspan } : {})
    })))
    .filter((r) => r.length > 0);

  return cleanedRows.length ? { type: "table", rows: cleanedRows } : null;
}

export function parseDocxBuffer(buffer, { includeImages = true } = {}) {
  const entries = readZipEntries(buffer, {
    filter: (name) => name === "word/document.xml" || name === "word/styles.xml" || name === "word/_rels/document.xml.rels" || name.startsWith("word/media/")
  });
  const docBuf = entries.get("word/document.xml");
  if (!docBuf) {
    throw Object.assign(new Error("Word 文档缺少正文数据，无法预览"), { code: "INVALID_DOCX" });
  }
  const docXml = docBuf.toString("utf8");
  const stylesXml = entries.get("word/styles.xml")?.toString("utf8") || "";
  const relsXml = entries.get("word/_rels/document.xml.rels")?.toString("utf8") || "";
  const styleMap = parseDocxStyleMap(stylesXml);
  const relsMap = parseRelsMap(relsXml, "word");

  const bodyMatch = docXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  // Walk top-level w:p and w:tbl in exact document order
  const tbls = extractBalancedElements(bodyXml, "w:tbl");
  const blocks = [];
  const imageCounter = { count: 0 };
  const ctx = { styleMap, relsMap, entries, imageCounter, includeImages };
  let truncated = false;

  const processNonTableSegment = (segment) => {
    if (!segment || truncated) return;
    const paras = extractBalancedElements(segment, "w:p");
    for (const p of paras) {
      if (blocks.length >= MAX_DOCX_BLOCKS) {
        truncated = true;
        return;
      }
      blocks.push(...parseDocxParagraph(p.xml, ctx));
    }
  };

  let cursor = 0;
  for (const tbl of tbls) {
    if (tbl.start > cursor) {
      processNonTableSegment(bodyXml.slice(cursor, tbl.start));
    }
    if (blocks.length >= MAX_DOCX_BLOCKS) {
      truncated = true;
      break;
    }
    const tableBlock = parseDocxTable(tbl.xml, ctx);
    if (tableBlock) blocks.push(tableBlock);
    cursor = tbl.end;
  }
  if (!truncated && cursor < bodyXml.length) {
    processNonTableSegment(bodyXml.slice(cursor));
  }

  return { kind: "docx", blocks, truncated };
}

// ---- XLSX Parser ----

function excelColLettersToIndex(letters = "") {
  let idx = 0;
  const up = String(letters || "").toUpperCase();
  for (let i = 0; i < up.length; i += 1) {
    const code = up.charCodeAt(i) - 64;
    if (code < 1 || code > 26) return -1;
    idx = idx * 26 + code;
  }
  return idx - 1;
}

function parseCellRef(ref = "") {
  const m = String(ref || "").match(/^([A-Za-z]+)(\d+)$/);
  if (!m) return null;
  const col = excelColLettersToIndex(m[1]);
  const row = Number(m[2]) - 1;
  if (col < 0 || row < 0) return null;
  return { row, col };
}

function formatExcelDateSerial(serial) {
  const num = Number(serial);
  if (!Number.isFinite(num) || num < 1 || num > 2958465) return String(serial);
  // Excel epoch: 1899-12-30 UTC (accounts for Lotus 1900 leap-year bug)
  const utcMs = Date.UTC(1899, 11, 30) + Math.round(num * 86400 * 1000);
  const d = new Date(utcMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const frac = num - Math.floor(num);
  if (frac > 0.0001) {
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mm = String(d.getUTCMinutes()).padStart(2, "0");
    return `${y}-${m}-${day} ${hh}:${mm}`;
  }
  return `${y}-${m}-${day}`;
}

function parseXlsxDateStyleIndices(stylesXml = "") {
  const dateStyleIndices = new Set();
  if (!stylesXml) return dateStyleIndices;
  const BUILTIN_DATE_FMTS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
  const customDateFmts = new Set();

  const numFmtRe = /<numFmt\b([^>]*?)\/?>/gi;
  let nm;
  while ((nm = numFmtRe.exec(stylesXml)) !== null) {
    const id = Number(getAttr(nm[1], "numFmtId"));
    const code = getAttr(nm[1], "formatCode").replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
    if (Number.isInteger(id) && /[ymd年]/i.test(code) && !/^[#0.,%\s+-]+$/.test(code)) {
      customDateFmts.add(id);
    }
  }

  const xfsMatch = stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/i);
  if (!xfsMatch) return dateStyleIndices;
  const xfRe = /<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/gi;
  let xm;
  let idx = 0;
  while ((xm = xfRe.exec(xfsMatch[1])) !== null) {
    const numFmtId = Number(getAttr(xm[1], "numFmtId"));
    if (BUILTIN_DATE_FMTS.has(numFmtId) || customDateFmts.has(numFmtId)) {
      dateStyleIndices.add(idx);
    }
    idx += 1;
  }
  return dateStyleIndices;
}

function parseXlsxSharedStrings(xml = "") {
  const strings = [];
  if (!xml) return strings;
  for (const si of extractBalancedElements(xml, "si")) {
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
    let combined = "";
    let tm;
    while ((tm = tRe.exec(si.xml)) !== null) {
      combined += decodeXmlEntities(tm[1]);
    }
    strings.push(combined);
  }
  return strings;
}

export function parseXlsxBuffer(buffer) {
  const entries = readZipEntries(buffer, {
    filter: (name) => name.startsWith("xl/") && name.endsWith(".xml") || name.endsWith(".rels")
  });
  const sharedStrings = parseXlsxSharedStrings(entries.get("xl/sharedStrings.xml")?.toString("utf8") || "");
  const dateStyleIndices = parseXlsxDateStyleIndices(entries.get("xl/styles.xml")?.toString("utf8") || "");

  const workbookXml = entries.get("xl/workbook.xml")?.toString("utf8") || "";
  const relsMap = parseRelsMap(entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8") || "", "xl");

  const sheetSpecs = [];
  const sheetRe = /<sheet\b([^>]*?)\/?>/gi;
  let sm;
  while ((sm = sheetRe.exec(workbookXml)) !== null) {
    const name = getAttr(sm[1], "name") || `Sheet${sheetSpecs.length + 1}`;
    const rId = getAttr(sm[1], "r:id");
    const rel = rId ? relsMap.get(rId) : null;
    if (rel && !rel.external && entries.has(rel.target)) {
      sheetSpecs.push({ name, path: rel.target });
    }
  }
  if (!sheetSpecs.length) {
    for (const key of [...entries.keys()].sort()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(key)) {
        sheetSpecs.push({ name: `工作表 ${sheetSpecs.length + 1}`, path: key });
      }
    }
  }

  const sheets = [];
  for (const spec of sheetSpecs.slice(0, MAX_XLSX_SHEETS)) {
    const xml = entries.get(spec.path)?.toString("utf8") || "";
    const grid = new Map();
    let maxRow = -1;
    let maxCol = -1;
    let truncated = false;

    const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/gi;
    let rm;
    let seqRow = 0;
    while ((rm = rowRe.exec(xml)) !== null) {
      const rAttr = Number(getAttr(rm[1], "r"));
      const rowIdx = Number.isInteger(rAttr) && rAttr > 0 ? rAttr - 1 : seqRow;
      seqRow = rowIdx + 1;
      if (rowIdx >= MAX_XLSX_ROWS) {
        truncated = true;
        break;
      }

      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
      let cm;
      let seqCol = 0;
      while ((cm = cellRe.exec(rm[2])) !== null) {
        const ref = getAttr(cm[1], "r");
        const parsedRef = ref ? parseCellRef(ref) : null;
        const colIdx = parsedRef ? parsedRef.col : seqCol;
        seqCol = colIdx + 1;
        if (colIdx >= MAX_XLSX_COLS) {
          truncated = true;
          continue;
        }
        const cellType = getAttr(cm[1], "t");
        const styleIdx = Number(getAttr(cm[1], "s"));
        const inner = cm[2] || "";

        let val = "";
        if (cellType === "inlineStr") {
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
          let tm;
          while ((tm = tRe.exec(inner)) !== null) val += decodeXmlEntities(tm[1]);
        } else {
          const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : "";
          if (cellType === "s") {
            val = sharedStrings[Number(rawV)] ?? "";
          } else if (cellType === "b") {
            val = rawV === "1" ? "TRUE" : "FALSE";
          } else if (cellType === "str" || cellType === "e") {
            val = rawV;
          } else if (rawV !== "" && Number.isInteger(styleIdx) && dateStyleIndices.has(styleIdx)) {
            val = formatExcelDateSerial(rawV);
          } else {
            val = rawV;
          }
        }

        if (val !== "") {
          if (!grid.has(rowIdx)) grid.set(rowIdx, new Map());
          grid.get(rowIdx).set(colIdx, val);
          if (rowIdx > maxRow) maxRow = rowIdx;
          if (colIdx > maxCol) maxCol = colIdx;
        }
      }
    }

    const merges = [];
    const mergeRe = /<mergeCell\b[^>]*ref="([A-Za-z]+\d+):([A-Za-z]+\d+)"/gi;
    let mm;
    while ((mm = mergeRe.exec(xml)) !== null) {
      const p1 = parseCellRef(mm[1]);
      const p2 = parseCellRef(mm[2]);
      if (p1 && p2 && p1.row < MAX_XLSX_ROWS && p1.col < MAX_XLSX_COLS) {
        const r2 = Math.min(p2.row, MAX_XLSX_ROWS - 1);
        const c2 = Math.min(p2.col, MAX_XLSX_COLS - 1);
        merges.push({ r1: p1.row, c1: p1.col, r2, c2 });
        if (r2 > maxRow) maxRow = r2;
        if (c2 > maxCol) maxCol = c2;
      }
    }

    const rowCount = Math.max(0, maxRow + 1);
    const colCount = Math.max(0, maxCol + 1);
    const rows = [];
    for (let r = 0; r < rowCount; r += 1) {
      const rowMap = grid.get(r);
      const arr = new Array(colCount).fill("");
      if (rowMap) {
        for (const [c, v] of rowMap.entries()) {
          if (c < colCount) arr[c] = v;
        }
      }
      rows.push(arr);
    }

    sheets.push({ name: spec.name, rows, merges, rowCount, colCount, truncated });
  }

  return { kind: "xlsx", sheets, truncated: sheetSpecs.length > MAX_XLSX_SHEETS };
}

// ---- PPTX Parser ----

function extractDrawingParagraphs(xml = "") {
  const items = [];
  for (const p of extractBalancedElements(xml, "a:p")) {
    const pPrMatch = p.xml.match(/<a:pPr\b([^>]*)/i);
    const lvl = pPrMatch ? Math.min(4, Number(getAttr(pPrMatch[1], "lvl") || 0)) : 0;
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi;
    let line = "";
    let tm;
    while ((tm = tRe.exec(p.xml)) !== null) {
      line += decodeXmlEntities(tm[1]);
    }
    const clean = line.trim();
    if (clean) items.push({ text: clean, level: lvl });
  }
  return items;
}

export function parsePptxBuffer(buffer, { includeImages = true } = {}) {
  const entries = readZipEntries(buffer, {
    filter: (name) =>
      name === "ppt/presentation.xml" ||
      name === "ppt/_rels/presentation.xml.rels" ||
      /^ppt\/slides\/slide\d+\.xml$/i.test(name) ||
      /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(name) ||
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name) ||
      name.startsWith("ppt/media/")
  });

  const presXml = entries.get("ppt/presentation.xml")?.toString("utf8") || "";
  const presRels = parseRelsMap(entries.get("ppt/_rels/presentation.xml.rels")?.toString("utf8") || "", "ppt");

  const slidePaths = [];
  const sldIdRe = /<p:sldId\b([^>]*?)\/?>/gi;
  let sm;
  while ((sm = sldIdRe.exec(presXml)) !== null) {
    const rId = getAttr(sm[1], "r:id");
    const rel = rId ? presRels.get(rId) : null;
    if (rel && !rel.external && entries.has(rel.target)) {
      slidePaths.push(rel.target);
    }
  }
  if (!slidePaths.length) {
    const fallback = [...entries.keys()]
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => Number(a.match(/(\d+)/)?.[1] || 0) - Number(b.match(/(\d+)/)?.[1] || 0));
    slidePaths.push(...fallback);
  }

  const slides = [];
  const imageCounter = { count: 0 };

  for (let idx = 0; idx < Math.min(slidePaths.length, MAX_PPTX_SLIDES); idx += 1) {
    const slidePath = slidePaths[idx];
    const xml = entries.get(slidePath)?.toString("utf8") || "";
    const slideBase = path.posix.basename(slidePath);
    const relsPath = `ppt/slides/_rels/${slideBase}.rels`;
    const slideRels = parseRelsMap(entries.get(relsPath)?.toString("utf8") || "", "ppt/slides");

    let title = "";
    const items = [];

    // Shapes (titles & bullet text)
    for (const sp of extractBalancedElements(xml, "p:sp")) {
      const phMatch = sp.xml.match(/<p:ph\b([^>]*?)\/?>/i);
      const phType = phMatch ? getAttr(phMatch[1], "type").toLowerCase() : "";
      const paras = extractDrawingParagraphs(sp.xml);
      if (!paras.length) continue;
      if (!title && (phType === "title" || phType === "ctrtitle")) {
        title = paras.map((p) => p.text).join(" ");
      } else {
        for (const p of paras) {
          items.push({ type: "paragraph", text: p.text, level: p.level });
        }
      }
    }

    // Tables inside slides
    for (const tbl of extractBalancedElements(xml, "a:tbl")) {
      const rows = [];
      for (const tr of extractBalancedElements(tbl.xml, "a:tr").slice(0, 40)) {
        const cells = [];
        for (const tc of extractBalancedElements(tr.xml, "a:tc").slice(0, 20)) {
          const paras = extractDrawingParagraphs(tc.xml);
          cells.push(paras.map((p) => p.text).join("\n"));
        }
        if (cells.length) rows.push(cells);
      }
      if (rows.length) items.push({ type: "table", rows });
    }

    // Embedded slide images
    if (includeImages) {
      const imgRe = /<a:blip\b[^>]*r:embed="(rId[^"]+)"/gi;
      const seenTargets = new Set();
      let im;
      while ((im = imgRe.exec(xml)) !== null) {
        const rel = slideRels.get(im[1]);
        if (rel && !rel.external && rel.target.startsWith("ppt/media/") && !seenTargets.has(rel.target)) {
          seenTargets.add(rel.target);
          const dataUrl = buildImageDataUrl(entries, rel.target, imageCounter);
          if (dataUrl) items.push({ type: "image", dataUrl });
        }
      }
    }

    // Speaker notes
    let notes = "";
    for (const rel of slideRels.values()) {
      if (!rel.external && /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(rel.target)) {
        const noteXml = entries.get(rel.target)?.toString("utf8") || "";
        const noteParas = extractDrawingParagraphs(noteXml).filter((p) => !/^\d+$/.test(p.text));
        notes = noteParas.map((p) => p.text).join("\n");
        break;
      }
    }

    slides.push({
      index: idx + 1,
      title: title || `第 ${idx + 1} 页`,
      items,
      ...(notes ? { notes } : {})
    });
  }

  return {
    kind: "pptx",
    slides,
    totalSlides: slidePaths.length,
    truncated: slidePaths.length > MAX_PPTX_SLIDES
  };
}

// ---- CSV Parser ----

export function parseCsvBuffer(buffer) {
  const text = decodeTextBuffer(buffer);
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  let truncated = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          cell += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === "\"") {
      inQuotes = true;
    } else if (ch === ",") {
      if (row.length < MAX_XLSX_COLS) row.push(cell);
      else truncated = true;
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      if (row.length < MAX_XLSX_COLS) row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= MAX_XLSX_ROWS) {
        truncated = true;
        break;
      }
    } else {
      cell += ch;
    }
  }
  if ((cell || row.length) && rows.length < MAX_XLSX_ROWS) {
    if (row.length < MAX_XLSX_COLS) row.push(cell);
    rows.push(row);
  }

  const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const normalizedRows = rows.map((r) => (r.length < colCount ? [...r, ...new Array(colCount - r.length).fill("")] : r));
  return {
    kind: "csv",
    sheets: [{ name: "表格内容", rows: normalizedRows, merges: [], rowCount: normalizedRows.length, colCount, truncated }],
    truncated
  };
}

// ---- High-Level File Preview & AI Plain-Text Extraction ----

export async function parseKbStructuredPreview(filePath, { fileExt = "", mimeType = "" } = {}) {
  const kind = getKbPreviewKind(mimeType, fileExt);
  if (!kind || !isStructuredPreviewKind(kind)) {
    throw Object.assign(new Error("该文件格式暂不支持结构化在线预览，请下载原件查看"), { code: "UNSUPPORTED_PREVIEW" });
  }
  const buffer = await fs.readFile(filePath);
  if (kind === "docx") return parseDocxBuffer(buffer, { includeImages: true });
  if (kind === "xlsx") return parseXlsxBuffer(buffer);
  if (kind === "pptx") return parsePptxBuffer(buffer, { includeImages: true });
  if (kind === "csv") return parseCsvBuffer(buffer);
  const rawText = decodeTextBuffer(buffer);
  const truncated = rawText.length > MAX_TEXT_PREVIEW_CHARS;
  return {
    kind,
    text: truncated ? rawText.slice(0, MAX_TEXT_PREVIEW_CHARS) : rawText,
    truncated
  };
}

/**
 * Extracts clean plain text directly from a stored local KB file for pinned single-doc AI Q&A
 * (complements semantic chunks when summarizing full documents or before indexing finishes).
 */
export async function extractKbPlainTextForAi(filePath, { fileExt = "", mimeType = "", maxChars = 10000 } = {}) {
  const kind = getKbPreviewKind(mimeType, fileExt);
  if (!kind || !isStructuredPreviewKind(kind)) return "";
  try {
    const buffer = await fs.readFile(filePath);
    let text = "";
    if (kind === "docx") {
      const parsed = parseDocxBuffer(buffer, { includeImages: false });
      const lines = [];
      for (const b of parsed.blocks) {
        if (b.type === "heading") {
          lines.push(`${"#".repeat(b.level || 1)} ${b.runs.map((r) => r.text).join("")}`);
        } else if (b.type === "list_item") {
          lines.push(`- ${b.runs.map((r) => r.text).join("")}`);
        } else if (b.type === "paragraph") {
          lines.push(b.runs.map((r) => r.text).join(""));
        } else if (b.type === "table") {
          for (const row of b.rows) {
            lines.push(row.map((c) => c.text.replace(/\s+/g, " ")).join(" | "));
          }
        }
      }
      text = lines.join("\n");
    } else if (kind === "xlsx" || kind === "csv") {
      const parsed = kind === "xlsx" ? parseXlsxBuffer(buffer) : parseCsvBuffer(buffer);
      const parts = [];
      for (const sh of parsed.sheets) {
        parts.push(`【工作表：${sh.name}】`);
        for (const r of sh.rows.slice(0, 120)) {
          const line = r.map((v) => String(v || "").replace(/\s+/g, " ").trim()).join(" | ").replace(/(\s\|\s)+$/, "");
          if (line.replace(/\|/g, "").trim()) parts.push(line);
        }
      }
      text = parts.join("\n");
    } else if (kind === "pptx") {
      const parsed = parsePptxBuffer(buffer, { includeImages: false });
      const parts = [];
      for (const sl of parsed.slides) {
        parts.push(`【第 ${sl.index} 页：${sl.title}】`);
        for (const it of sl.items) {
          if (it.type === "paragraph") parts.push(`- ${it.text}`);
          else if (it.type === "table") {
            for (const row of it.rows) parts.push(row.map((c) => c.replace(/\s+/g, " ")).join(" | "));
          }
        }
        if (sl.notes) parts.push(`（演讲备注：${sl.notes}）`);
      }
      text = parts.join("\n");
    } else {
      text = decodeTextBuffer(buffer);
    }
    const clean = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return clean.length > maxChars ? `${clean.slice(0, maxChars)}\n…（后续内容已截断）` : clean;
  } catch {
    return "";
  }
}
