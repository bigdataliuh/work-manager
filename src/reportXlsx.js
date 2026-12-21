/**
 * Zero-dependency, standards-compliant OOXML (.xlsx) workbook generator + WPS/Excel clipboard builder.
 * Produces real .xlsx archives with borders, wrapText, header fills, merged cells, frozen panes,
 * explicit column widths, and dynamic row heights that open cleanly in WPS Office and Microsoft Excel.
 */

const TEXT_ENCODER = new TextEncoder();

// Precompute IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(raw) {
  return String(raw ?? "")
    // Strip illegal XML 1.0 control characters while keeping \t, \n, \r
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function colIndexToLetter(colIndex) {
  let n = colIndex + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function cellRef(rowIndex, colIndex) {
  return `${colIndexToLetter(colIndex)}${rowIndex + 1}`;
}

function sanitizeSheetName(name) {
  const clean = String(name || "工作汇报")
    .replace(/[\\/*?:[\]]/g, " ")
    .trim()
    .slice(0, 31);
  return clean || "工作汇报";
}

/**
 * Estimate comfortable Excel row height (in pt) based on column widths and CJK character width.
 */
function estimateRowHeight(cells, colWidths) {
  let maxLines = 1;
  cells.forEach((cell, colIdx) => {
    const text = String(cell?.value ?? "");
    if (!text) return;
    const width = Math.max(8, Number(colWidths[colIdx] || 16) - 2);
    let lines = 0;
    for (const para of text.split("\n")) {
      let visualUnits = 0;
      for (const ch of para) {
        visualUnits += ch.charCodeAt(0) > 255 ? 2 : 1.05;
      }
      lines += Math.max(1, Math.ceil(visualUnits / width));
    }
    if (lines > maxLines) maxLines = lines;
  });
  return Math.min(260, Math.max(22, maxLines * 16 + 8));
}

/**
 * Resolve cell display value respecting inline user edits and AI overlays.
 */
export function resolveReportCellValue(row, colKey, { editedCells = {}, aiRows = null, fallback = "" } = {}) {
  const editKey = `${row.id}::${colKey}`;
  if (Object.prototype.hasOwnProperty.call(editedCells, editKey)) {
    return editedCells[editKey];
  }
  const aiRow = aiRows && aiRows[row.id];
  if (aiRow) {
    if (colKey === "progress" && typeof aiRow.progress === "string" && aiRow.progress.trim()) return aiRow.progress;
    if (colKey === "next" && typeof aiRow.next === "string" && aiRow.next.trim()) return aiRow.next;
    const weekMatch = /^w(\d+)(p|d)$/.exec(colKey);
    if (weekMatch && Array.isArray(aiRow.weeks)) {
      const wi = Number(weekMatch[1]);
      const field = weekMatch[2] === "p" ? "plan" : "done";
      if (typeof aiRow.weeks[wi]?.[field] === "string") return aiRow.weeks[wi][field];
    }
  }
  return fallback;
}

/**
 * Build unified workbook matrix for both .xlsx export and WPS/Excel clipboard copy.
 */
export function buildReportWorkbookData({
  title = "工作汇报",
  mode = "weekly",
  excelLayout = "assessment",
  weekBuckets = [],
  rows = [],
  editedCells = {},
  aiRows = null
}) {
  const isMonthlyAssessment = mode === "monthly" && excelLayout === "assessment" && weekBuckets.length > 0;
  const val = (row, colKey, fallback) => resolveReportCellValue(row, colKey, { editedCells, aiRows, fallback });

  if (isMonthlyAssessment) {
    const colWidths = [6, 36, 11, 11, 11, 14, 7];
    weekBuckets.forEach(() => {
      colWidths.push(20, 20);
    });
    colWidths.push(14);
    const totalCols = colWidths.length;

    const headerRow1 = [
      { value: "序号", style: "hdr" },
      { value: "工作内容及结果要求", style: "hdr" },
      { value: "开始时间", style: "hdr" },
      { value: "完成时间", style: "hdr" },
      { value: "责任人", style: "hdr" },
      { value: "组员", style: "hdr" },
      { value: "分值", style: "hdr" }
    ];
    const headerRow2 = [
      { value: "", style: "hdr" },
      { value: "", style: "hdr" },
      { value: "", style: "hdr" },
      { value: "", style: "hdr" },
      { value: "", style: "hdr" },
      { value: "", style: "hdr" },
      { value: "", style: "hdr" }
    ];

    const merges = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: totalCols - 1 } }, // Title row
      // Rowspan=2 for fixed left 7 columns (rows 1..2 in 0-based index)
      ...[0, 1, 2, 3, 4, 5, 6].map((c) => ({ s: { r: 1, c }, e: { r: 2, c } }))
    ];

    weekBuckets.forEach((b, idx) => {
      const startCol = 7 + idx * 2;
      headerRow1.push(
        { value: `${b.label}（${b.shortRange}）`, style: "hdrWeek" },
        { value: "", style: "hdrWeek" }
      );
      headerRow2.push(
        { value: "工作计划", style: "hdr" },
        { value: "完成情况", style: "hdr" }
      );
      merges.push({ s: { r: 1, c: startCol }, e: { r: 1, c: startCol + 1 } });
    });

    const remarkCol = totalCols - 1;
    headerRow1.push({ value: "自评 / 备注", style: "hdrScore" });
    headerRow2.push({ value: "", style: "hdrScore" });
    merges.push({ s: { r: 1, c: remarkCol }, e: { r: 2, c: remarkCol } });

    let totalScore = 0;
    let hasScore = false;

    const bodyRows = rows.map((row, idx) => {
      const deliv = val(row, "deliverables", row.deliverables);
      const fullContent = deliv && deliv !== row.name ? `${row.name}\n${deliv}` : row.name;
      const rawScore = val(row, "score", row.score || "");
      const numScore = rawScore !== "" && !Number.isNaN(Number(rawScore)) ? Number(rawScore) : null;
      if (numScore !== null) {
        totalScore += numScore;
        hasScore = true;
      }

      const cells = [
        { value: idx + 1, type: "n", style: "cellCenter" },
        { value: fullContent, style: "cellWrap" },
        { value: row.startLabel, style: "cellCenter" },
        { value: row.endLabel, style: "cellCenter" },
        { value: row.owner, style: "cellCenter" },
        { value: row.members, style: "cellCenterWrap" },
        numScore !== null ? { value: numScore, type: "n", style: "cellCenter" } : { value: String(rawScore || ""), style: "cellCenter" }
      ];

      weekBuckets.forEach((_, wi) => {
        cells.push(
          { value: val(row, `w${wi}p`, row.weeks?.[wi]?.plan || ""), style: "cellWrap" },
          { value: val(row, `w${wi}d`, row.weeks?.[wi]?.done || ""), style: "cellWrap" }
        );
      });

      cells.push({ value: val(row, "risk", row.risk || ""), style: "cellWrap" });
      return cells;
    });

    const footerRowIdx = 3 + bodyRows.length;
    const footerCells = Array.from({ length: totalCols }, () => ({ value: "", style: "footer" }));
    footerCells[0] = { value: "合计", style: "footerCenter" };
    footerCells[6] = hasScore
      ? { value: totalScore, type: "n", style: "footerCenter" }
      : { value: "", style: "footerCenter" };
    footerCells[7] = { value: `共 ${rows.length} 项工作（已按项目自动归并）`, style: "footer" };
    merges.push({ s: { r: footerRowIdx, c: 0 }, e: { r: footerRowIdx, c: 5 } });
    merges.push({ s: { r: footerRowIdx, c: 7 }, e: { r: footerRowIdx, c: totalCols - 1 } });

    return {
      sheetName: sanitizeSheetName(title),
      title,
      colWidths,
      freezeRows: 3,
      headerRows: [headerRow1, headerRow2],
      bodyRows,
      footerRow: footerCells,
      merges,
      flatHeaders: [
        "序号", "工作内容及结果要求", "开始时间", "完成时间", "责任人", "组员", "分值",
        ...weekBuckets.flatMap((b) => [`${b.label}(${b.shortRange})-工作计划`, `${b.label}(${b.shortRange})-完成情况`]),
        "自评/备注"
      ]
    };
  }

  // Standard Weekly / Daily / Compact Monthly summary table
  const pLabel = mode === "daily" ? "今日进展与完成情况" : mode === "monthly" ? "本月进展与完成情况" : "本周进展与完成情况";
  const nLabel = mode === "daily" ? "明日计划" : mode === "monthly" ? "下月计划" : "下周计划";
  const colWidths = [6, 28, 12, 14, 15, 42, 30, 12, 20];
  const totalCols = colWidths.length;

  const headerRow = [
    { value: "序号", style: "hdr" },
    { value: "项目 / 工作事项", style: "hdr" },
    { value: "责任人", style: "hdr" },
    { value: "组员", style: "hdr" },
    { value: "起止时间", style: "hdr" },
    { value: pLabel, style: "hdrWeek" },
    { value: nLabel, style: "hdr" },
    { value: "当前状态", style: "hdr" },
    { value: "风险 / 备注", style: "hdrScore" }
  ];

  const merges = [{ s: { r: 0, c: 0 }, e: { r: 0, c: totalCols - 1 } }];

  const bodyRows = rows.map((row, idx) => {
    const titleVal = val(row, "name", row.name);
    const deliv = row.isProjectGroup ? val(row, "deliverables", row.deliverables) : "";
    const itemText = deliv ? `${titleVal}\n${deliv}` : titleVal;
    const rangeStr = row.startLabel === row.endLabel ? row.startLabel : `${row.startLabel} ~ ${row.endLabel}`;

    return [
      { value: idx + 1, type: "n", style: "cellCenter" },
      { value: itemText, style: "cellWrap" },
      { value: row.owner, style: "cellCenter" },
      { value: row.members, style: "cellCenterWrap" },
      { value: rangeStr, style: "cellCenter" },
      { value: val(row, "progress", row.progressText), style: "cellWrap" },
      { value: val(row, "next", row.nextText), style: "cellWrap" },
      { value: row.status, style: "cellCenter" },
      { value: val(row, "risk", row.risk || ""), style: "cellWrap" }
    ];
  });

  return {
    sheetName: sanitizeSheetName(title),
    title,
    colWidths,
    freezeRows: 2,
    headerRows: [headerRow],
    bodyRows,
    footerRow: null,
    merges,
    flatHeaders: headerRow.map((h) => h.value)
  };
}

// Style indices matching xl/styles.xml below
const STYLE_MAP = {
  default: 0,
  title: 1,
  hdr: 2,
  hdrWeek: 3,
  hdrScore: 4,
  cellWrap: 5,
  cellCenter: 6,
  cellCenterWrap: 7,
  footer: 8,
  footerCenter: 9
};

function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="4">
    <font><sz val="10"/><color rgb="FF1F2937"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="13"/><color rgb="FF0F172A"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF1D4ED8"/><name val="Microsoft YaHei"/></font>
  </fonts>
  <fills count="6">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDBEAFE"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="10">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;
}

function renderCellXml(rowIndex, colIndex, cell) {
  const ref = cellRef(rowIndex, colIndex);
  const styleId = STYLE_MAP[cell?.style] ?? STYLE_MAP.default;
  if (cell?.type === "n" && typeof cell.value === "number" && Number.isFinite(cell.value)) {
    return `<c r="${ref}" s="${styleId}" t="n"><v>${cell.value}</v></c>`;
  }
  const text = String(cell?.value ?? "");
  if (!text) {
    return `<c r="${ref}" s="${styleId}"/>`;
  }
  return `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

function buildWorksheetXml(wb) {
  const totalCols = wb.colWidths.length;
  const allRows = [
    {
      height: 30,
      cells: Array.from({ length: totalCols }, (_, c) => ({ value: c === 0 ? wb.title : "", style: "title" }))
    },
    ...wb.headerRows.map((cells) => ({ height: 26, cells })),
    ...wb.bodyRows.map((cells) => ({ height: estimateRowHeight(cells, wb.colWidths), cells })),
    ...(wb.footerRow ? [{ height: 26, cells: wb.footerRow }] : [])
  ];

  const lastRef = cellRef(Math.max(0, allRows.length - 1), Math.max(0, totalCols - 1));
  const colsXml = wb.colWidths
    .map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`)
    .join("");

  const freezeXml = wb.freezeRows > 0
    ? `<pane ySplit="${wb.freezeRows}" topLeftCell="A${wb.freezeRows + 1}" activePane="bottomLeft" state="frozen"/>`
    : "";

  const rowsXml = allRows
    .map((row, rIdx) => {
      const cellsXml = row.cells.map((c, cIdx) => renderCellXml(rIdx, cIdx, c)).join("");
      return `<row r="${rIdx + 1}" ht="${row.height}" customHeight="1">${cellsXml}</row>`;
    })
    .join("");

  const mergesXml = wb.merges?.length
    ? `<mergeCells count="${wb.merges.length}">${wb.merges
        .map((m) => `<mergeCell ref="${cellRef(m.s.r, m.s.c)}:${cellRef(m.e.r, m.e.c)}"/>`)
        .join("")}</mergeCells>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:${lastRef}"/>
  <sheetViews><sheetView workbookViewId="0">${freezeXml}</sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="22"/>
  <cols>${colsXml}</cols>
  <sheetData>${rowsXml}</sheetData>
  ${mergesXml}
</worksheet>`;
}

/**
 * Package files into a standard uncompressed (STORE, method 0) ZIP archive.
 */
function buildZipArchive(entries) {
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = TEXT_ENCODER.encode(entry.name);
    const dataBytes = typeof entry.content === "string" ? TEXT_ENCODER.encode(entry.content) : entry.content;
    const sum = crc32(dataBytes);

    // Local File Header (30 bytes + name)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    // Central Directory Header (46 bytes + name)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

/**
 * Generate binary OOXML .xlsx file bytes.
 */
export function generateXlsxBytes(workbookData) {
  const sheetName = sanitizeSheetName(workbookData.sheetName || workbookData.title);

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return buildZipArchive([
    { name: "[Content_Types].xml", content: contentTypesXml },
    { name: "_rels/.rels", content: rootRelsXml },
    { name: "xl/workbook.xml", content: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", content: workbookRelsXml },
    { name: "xl/styles.xml", content: buildStylesXml() },
    { name: "xl/worksheets/sheet1.xml", content: buildWorksheetXml(workbookData) }
  ]);
}

/**
 * Trigger browser download of a real .xlsx file.
 */
export function downloadReportXlsx(filenameBase, workbookData) {
  const bytes = generateXlsxBytes(workbookData);
  const blob = new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  });
  const url = URL.createObjectURL(blob);
  const safeName = String(filenameBase || "工作汇报").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80);
  const link = document.createElement("a");
  link.href = url;
  link.download = safeName.endsWith(".xlsx") ? safeName : `${safeName}.xlsx`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Build both TSV (plain text) and styled HTML table so pasting into WPS Office or Excel
 * preserves columns, line breaks inside cells, and header shading.
 */
export function buildReportClipboardPayload(workbookData) {
  const escTsvCell = (v) => {
    const s = String(v ?? "");
    return /[\t\n\r"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const tsvLines = [
    workbookData.flatHeaders.map(escTsvCell).join("\t"),
    ...workbookData.bodyRows.map((row) => row.map((c) => escTsvCell(c.value)).join("\t"))
  ];
  const tsv = tsvLines.join("\n");

  const headerMergeMap = new Map();
  const skipHeaderCells = new Set();
  for (const m of workbookData.merges || []) {
    // Header rows in workbookData.merges are offset by +1 because row 0 is the title row
    if (m.s.r >= 1 && m.e.r <= workbookData.headerRows.length) {
      const hr = m.s.r - 1;
      const hc = m.s.c;
      headerMergeMap.set(`${hr}:${hc}`, {
        rowspan: m.e.r - m.s.r + 1,
        colspan: m.e.c - m.s.c + 1
      });
      for (let r = m.s.r; r <= m.e.r; r += 1) {
        for (let c = m.s.c; c <= m.e.c; c += 1) {
          if (r === m.s.r && c === m.s.c) continue;
          skipHeaderCells.add(`${r - 1}:${c}`);
        }
      }
    }
  }

  const theadRows = workbookData.headerRows.map((row, rIdx) => {
    const cells = [];
    row.forEach((c, cIdx) => {
      const key = `${rIdx}:${cIdx}`;
      if (skipHeaderCells.has(key)) return;
      const span = headerMergeMap.get(key);
      const rs = span && span.rowspan > 1 ? ` rowspan="${span.rowspan}"` : "";
      const cs = span && span.colspan > 1 ? ` colspan="${span.colspan}"` : "";
      const bg = c.style === "hdrWeek" ? "#dbeafe" : c.style === "hdrScore" ? "#fef3c7" : "#f1f5f9";
      cells.push(`<th${rs}${cs} style="border:1px solid #cbd5e1;background:${bg};padding:6px 8px;font-weight:bold;text-align:center;">${escapeHtml(c.value)}</th>`);
    });
    return `<tr>${cells.join("")}</tr>`;
  }).join("");
  const tbodyRows = workbookData.bodyRows.map((row) => (
    `<tr>${row.map((c) => `<td style="border:1px solid #cbd5e1;padding:6px 8px;vertical-align:top;white-space:pre-wrap;">${escapeHtml(c.value).replace(/\n/g, "<br/>")}</td>`).join("")}</tr>`
  )).join("");
  const html = `<meta charset="utf-8"><table style="border-collapse:collapse;font-family:'Microsoft YaHei',sans-serif;font-size:13px;"><thead>${theadRows}</thead><tbody>${tbodyRows}</tbody></table>`;

  return { tsv, html };
}
