import React, { useEffect, useMemo, useState } from "react";
import { getKbDocumentStructuredPreview, getKbDocumentUrl } from "../sync.js";
import { Icon } from "./Icons.jsx";
import { Modal } from "./UI.jsx";

function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function inferPreviewKind(doc) {
  if (!doc) return null;
  if (doc.previewKind) return doc.previewKind;
  const name = String(doc.fileName || doc.fileExt || "").toLowerCase();
  if (name.endsWith(".pdf")) return "pdf";
  if (/\.(png|jpe?g|gif|webp)$/.test(name)) return "image";
  if (name.endsWith(".docx")) return "docx";
  if (name.endsWith(".xlsx")) return "xlsx";
  if (name.endsWith(".pptx")) return "pptx";
  if (name.endsWith(".csv")) return "csv";
  if (/\.(md|markdown)$/.test(name)) return "markdown";
  if (/\.(txt|json|log)$/.test(name)) return "text";
  return null;
}

function isStructuredKind(kind) {
  return kind === "docx" || kind === "xlsx" || kind === "pptx" || kind === "csv" || kind === "markdown" || kind === "text";
}

function renderRuns(runs = [], keyPrefix = "r") {
  return runs.map((run, idx) => {
    const key = `${keyPrefix}-${idx}`;
    let node = run.text;
    if (run.underline) node = <u key={`${key}-u`}>{node}</u>;
    if (run.italic) node = <em key={`${key}-i`}>{node}</em>;
    if (run.bold) node = <strong key={`${key}-b`}>{node}</strong>;
    if (run.href && /^https?:\/\//i.test(run.href)) {
      return (
        <a key={key} href={run.href} target="_blank" rel="noopener noreferrer" className="kb-reader-link">
          {node}
        </a>
      );
    }
    return <React.Fragment key={key}>{node}</React.Fragment>;
  });
}

function DocxReader({ preview }) {
  const blocks = preview?.blocks || [];
  if (!blocks.length) {
    return <div className="kb-preview-empty">文档正文为空，或仅包含特殊矢量排版元素，可点击下方按钮下载原件查看。</div>;
  }
  return (
    <div className="kb-doc-reader">
      {blocks.map((block, idx) => {
        if (block.type === "heading") {
          const lvl = Math.min(4, Math.max(1, Number(block.level || 1)));
          const Tag = `h${lvl}`;
          return <Tag key={idx} className={`kb-reader-h${lvl}`}>{renderRuns(block.runs, `h${idx}`)}</Tag>;
        }
        if (block.type === "list_item") {
          const pad = Math.min(4, Number(block.level || 0)) * 18;
          return (
            <div key={idx} className="kb-reader-li" style={{ paddingLeft: 16 + pad }}>
              <span className="kb-reader-bullet" aria-hidden="true">•</span>
              <span>{renderRuns(block.runs, `li${idx}`)}</span>
            </div>
          );
        }
        if (block.type === "table") {
          return (
            <div key={idx} className="kb-reader-table-wrap">
              <table className="kb-reader-table">
                <tbody>
                  {(block.rows || []).map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => {
                        const CellTag = rIdx === 0 ? "th" : "td";
                        return (
                          <CellTag
                            key={cIdx}
                            colSpan={cell.colspan || undefined}
                            rowSpan={cell.rowspan || undefined}
                          >
                            {cell.text}
                          </CellTag>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.type === "image" && block.dataUrl) {
          return (
            <div key={idx} className="kb-reader-img-wrap">
              <img src={block.dataUrl} alt="文档插图" className="kb-reader-img" />
            </div>
          );
        }
        return (
          <p key={idx} className="kb-reader-p">
            {renderRuns(block.runs, `p${idx}`)}
          </p>
        );
      })}
      {preview?.truncated ? (
        <div className="kb-preview-trunc-note">文档内容较长，在线预览已展示前 800 个段落/表格块，完整内容请下载原件查看。</div>
      ) : null}
    </div>
  );
}

function SheetReader({ preview }) {
  const sheets = preview?.sheets || [];
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    setActiveIdx(0);
  }, [preview]);

  const sheet = sheets[activeIdx] || sheets[0];
  const mergeMeta = useMemo(() => {
    const anchors = new Map();
    const covered = new Set();
    if (!sheet?.merges?.length) return { anchors, covered };
    for (const m of sheet.merges) {
      anchors.set(`${m.r1}:${m.c1}`, {
        rowSpan: m.r2 - m.r1 + 1,
        colSpan: m.c2 - m.c1 + 1
      });
      for (let r = m.r1; r <= m.r2; r += 1) {
        for (let c = m.c1; c <= m.c2; c += 1) {
          if (r === m.r1 && c === m.c1) continue;
          covered.add(`${r}:${c}`);
        }
      }
    }
    return { anchors, covered };
  }, [sheet]);

  if (!sheets.length || !sheet) {
    return <div className="kb-preview-empty">工作簿中没有可展示的数据表，可下载原件查看。</div>;
  }

  return (
    <div className="kb-sheet-reader">
      {sheets.length > 1 ? (
        <div className="kb-sheet-tabs" role="tablist">
          {sheets.map((sh, i) => (
            <button
              key={`${sh.name}-${i}`}
              type="button"
              role="tab"
              aria-selected={i === activeIdx}
              className={`kb-sheet-tab ${i === activeIdx ? "active" : ""}`}
              onClick={() => setActiveIdx(i)}
            >
              {sh.name}
              <span className="kb-sheet-tab-cnt tabular">{sh.rowCount}行</span>
            </button>
          ))}
        </div>
      ) : null}

      {sheet.rows.length === 0 ? (
        <div className="kb-preview-empty">该工作表暂无数据。</div>
      ) : (
        <div className="kb-sheet-scroll">
          <table className="kb-sheet-table">
            <tbody>
              {sheet.rows.map((row, rIdx) => (
                <tr key={rIdx} className={rIdx === 0 ? "is-header-row" : ""}>
                  <td className="kb-sheet-rownum tabular">{rIdx + 1}</td>
                  {row.map((val, cIdx) => {
                    const key = `${rIdx}:${cIdx}`;
                    if (mergeMeta.covered.has(key)) return null;
                    const span = mergeMeta.anchors.get(key);
                    return (
                      <td
                        key={cIdx}
                        rowSpan={span?.rowSpan > 1 ? span.rowSpan : undefined}
                        colSpan={span?.colSpan > 1 ? span.colSpan : undefined}
                      >
                        {val}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(sheet.truncated || preview?.truncated) ? (
        <div className="kb-preview-trunc-note">表格较大，在线预览最多展示前 400 行 × 40 列（最多 12 个工作表），完整数据请下载原件查看。</div>
      ) : null}
    </div>
  );
}

function PptxReader({ preview }) {
  const slides = preview?.slides || [];
  if (!slides.length) {
    return <div className="kb-preview-empty">演示文稿中未提取到可展示的文本或图片内容，请下载原件查看。</div>;
  }
  return (
    <div className="kb-pptx-reader">
      {slides.map((slide) => (
        <section key={slide.index} className="kb-slide-card">
          <div className="kb-slide-head">
            <span className="kb-slide-num tabular">第 {slide.index} / {preview.totalSlides || slides.length} 页</span>
            <h4 className="kb-slide-title">{slide.title}</h4>
          </div>
          <div className="kb-slide-body">
            {slide.items.length === 0 ? (
              <div className="kb-slide-empty">（本页无文本内容，可能为纯版式图形页）</div>
            ) : (
              slide.items.map((item, iIdx) => {
                if (item.type === "paragraph") {
                  return (
                    <div key={iIdx} className="kb-slide-para" style={{ paddingLeft: 14 + Math.min(4, Number(item.level || 0)) * 16 }}>
                      <span className="kb-reader-bullet" aria-hidden="true">•</span>
                      <span>{item.text}</span>
                    </div>
                  );
                }
                if (item.type === "table") {
                  return (
                    <div key={iIdx} className="kb-reader-table-wrap">
                      <table className="kb-reader-table">
                        <tbody>
                          {(item.rows || []).map((row, rIdx) => (
                            <tr key={rIdx}>
                              {row.map((cell, cIdx) => {
                                const CellTag = rIdx === 0 ? "th" : "td";
                                return <CellTag key={cIdx}>{cell}</CellTag>;
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  );
                }
                if (item.type === "image" && item.dataUrl) {
                  return (
                    <div key={iIdx} className="kb-reader-img-wrap">
                      <img src={item.dataUrl} alt={`第 ${slide.index} 页插图`} className="kb-reader-img" />
                    </div>
                  );
                }
                return null;
              })
            )}
          </div>
          {slide.notes ? (
            <div className="kb-slide-notes">
              <span className="kb-slide-notes-label">备注：</span>
              <span>{slide.notes}</span>
            </div>
          ) : null}
        </section>
      ))}
      {preview?.truncated ? (
        <div className="kb-preview-trunc-note">演示文稿页数较多，在线预览最多展示前 60 页，完整内容请下载原件查看。</div>
      ) : null}
    </div>
  );
}

function TextReader({ preview }) {
  const text = preview?.text || "";
  if (!text) {
    return <div className="kb-preview-empty">文件内容为空。</div>;
  }
  return (
    <div className="kb-text-reader">
      <pre className="kb-text-pre">{text}</pre>
      {preview?.truncated ? (
        <div className="kb-preview-trunc-note">文本内容较长，在线预览已截断展示前 12 万字，完整内容请下载原件查看。</div>
      ) : null}
    </div>
  );
}

export function KbPreviewModal({ doc, onClose, onAskAi }) {
  const docId = Number(doc?.id || doc?.documentId || 0);
  const kind = inferPreviewKind(doc);
  const structured = isStructuredKind(kind);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [previewData, setPreviewData] = useState(null);
  const [resolvedDoc, setResolvedDoc] = useState(null);

  useEffect(() => {
    if (!doc || !docId || !structured) {
      setLoading(false);
      setError("");
      setPreviewData(null);
      setResolvedDoc(null);
      return undefined;
    }
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setPreviewData(null);
    getKbDocumentStructuredPreview(docId, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setPreviewData(res?.preview || null);
        if (res?.document) setResolvedDoc(res.document);
      })
      .catch((err) => {
        if (controller.signal.aborted || err?.code === "ABORTED") return;
        setError(err?.message || "加载在线预览失败，请下载原件查看");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [doc, docId, structured]);

  const activeDoc = resolvedDoc || doc;
  const sizeStr = formatFileSize(activeDoc?.fileSize);
  const subtitleParts = [
    activeDoc?.fileName,
    activeDoc?.versionNo ? `v${activeDoc.versionNo}` : "",
    sizeStr,
    activeDoc?.scopeLabel
  ].filter(Boolean);

  return (
    <Modal
      open={Boolean(doc && docId)}
      onClose={onClose}
      title={activeDoc?.title || "文档在线预览"}
      subtitle={subtitleParts.join(" · ")}
      width={kind === "xlsx" || kind === "csv" ? 1040 : 900}
      footer={doc && docId ? (
        <>
          <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            {activeDoc?.ownerName ? `上传人：${activeDoc.ownerName}` : "在线安全预览（只读）"}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            {!activeDoc?.isArchived && onAskAi ? (
              <button
                type="button"
                className="btn btn-kb-ai btn-sm"
                onClick={() => {
                  const target = {
                    id: docId,
                    title: activeDoc?.title || activeDoc?.fileName || "文档",
                    fileName: activeDoc?.fileName || "",
                    scopeLabel: activeDoc?.scopeLabel || "",
                    versionNo: activeDoc?.versionNo || 1
                  };
                  onClose?.();
                  onAskAi("", { newChat: true, autoSend: false, kbDoc: target });
                }}
              >
                <Icon.Sparkles size={13} /> 锁定这篇问AI
              </button>
            ) : null}
            <a
              className="btn btn-secondary btn-sm"
              href={getKbDocumentUrl(docId, "download")}
              download={activeDoc?.fileName || undefined}
            >
              <Icon.Download size={13} /> 下载原件
            </a>
            <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>关闭</button>
          </div>
        </>
      ) : null}
    >
      {doc && docId ? (
        <div className="kb-preview-body">
          {kind === "image" ? (
            <img
              className="kb-preview-img"
              src={getKbDocumentUrl(docId, "preview")}
              alt={activeDoc?.title || "图片预览"}
            />
          ) : kind === "pdf" ? (
            <iframe
              className="kb-preview-frame"
              src={getKbDocumentUrl(docId, "preview")}
              title={activeDoc?.title || "PDF 预览"}
            />
          ) : structured ? (
            loading ? (
              <div className="kb-preview-loading">
                <span className="kb-dot-pulse" />
                <span>正在解析文档内容…</span>
              </div>
            ) : error ? (
              <div className="kb-preview-empty error">
                <Icon.Alert size={18} />
                <div>{error}</div>
              </div>
            ) : previewData?.kind === "docx" ? (
              <DocxReader preview={previewData} />
            ) : (previewData?.kind === "xlsx" || previewData?.kind === "csv") ? (
              <SheetReader preview={previewData} />
            ) : previewData?.kind === "pptx" ? (
              <PptxReader preview={previewData} />
            ) : (
              <TextReader preview={previewData} />
            )
          ) : (
            <div className="kb-preview-empty">
              该文件格式暂不支持在线预览，请点击下方「下载原件」查看。
            </div>
          )}
        </div>
      ) : null}
    </Modal>
  );
}
