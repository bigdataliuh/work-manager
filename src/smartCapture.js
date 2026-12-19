/**
 * Pure client-side intent detection for the TodayView smart capture bar.
 * Keeps plain short todos instant and silent (zero AI disturbance), and only
 * surfaces an inline "split into structured task(s)" suggestion when the input
 * contains dates, @mentions, priorities, multiple lines, or rich scheduling cues.
 */

const LIST_PREFIX_RE = /^\s*(?:[-*•·☐☑✓]|\[\s?[xX]?\s?\]|\d+[.、)）])\s*/;
const TIME_CUE_RE = /(明天|后天|(?:本|这|下)?周[一二三四五六日天]|\d{1,2}月\d{1,2}[日号]?|月底|下周|截止)/;
const MENTION_CUE_RE = /(^|[^A-Za-z0-9._+-])@[\u4e00-\u9fffA-Za-z0-9_]{1,20}/;
const PRIORITY_CUE_RE = /(高优|高优先级|紧急|加急|低优|低优先级|P0|P1)/i;
const MULTI_CLAUSE_RE = /[，,。；;、]/;

export function splitCaptureLines(text) {
  return String(text || "")
    .split(/\r?\n+/)
    .map((line) => line.replace(LIST_PREFIX_RE, "").trim())
    .filter(Boolean);
}

export function detectSmartCaptureIntent(text) {
  const raw = String(text || "").trim();
  if (!raw) {
    return { shouldSuggest: false, multilineCount: 0, signals: [] };
  }

  const lines = splitCaptureLines(raw);
  const signals = [];

  if (lines.length >= 2) {
    signals.push(`多条内容 (${lines.length}条)`);
  }
  if (TIME_CUE_RE.test(raw)) {
    signals.push("时间/截止日");
  }
  if (MENTION_CUE_RE.test(raw)) {
    signals.push("@同事");
  }
  if (PRIORITY_CUE_RE.test(raw)) {
    signals.push("优先级");
  }
  if (signals.length === 0 && raw.length >= 26 && MULTI_CLAUSE_RE.test(raw)) {
    signals.push("多步安排");
  }

  return {
    shouldSuggest: signals.length > 0,
    multilineCount: lines.length >= 2 ? lines.length : 0,
    signals
  };
}
