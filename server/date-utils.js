const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidIsoDay(value) {
  if (typeof value !== "string") return false;
  const m = ISO_DAY_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function beijingTodayKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export function beijingDateKeyFromValue(value) {
  if (!value) return "";
  if (typeof value === "string" && isValidIsoDay(value.trim())) {
    return value.trim();
  }
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return "";
  return beijingTodayKey(dt);
}

export function shiftIsoDay(dayKey, deltaDays) {
  if (!isValidIsoDay(dayKey)) return "";
  const [y, m, d] = dayKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Math.trunc(Number(deltaDays) || 0)));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function diffIsoDays(fromDay, toDay) {
  if (!isValidIsoDay(fromDay) || !isValidIsoDay(toDay)) return 0;
  const [y1, m1, d1] = fromDay.split("-").map(Number);
  const [y2, m2, d2] = toDay.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

export function getWeekBoundsFromDay(dayKey) {
  const safe = isValidIsoDay(dayKey) ? dayKey : beijingTodayKey();
  const [y, m, d] = safe.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  const offsetToMon = dow === 0 ? -6 : 1 - dow;
  const weekStart = shiftIsoDay(safe, offsetToMon);
  const weekEnd = shiftIsoDay(weekStart, 6);
  return { weekStart, weekEnd };
}

export function getMonthBoundsFromDay(dayKey) {
  const safe = isValidIsoDay(dayKey) ? dayKey : beijingTodayKey();
  const [y, m] = safe.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, "0");
  return {
    monthStart: `${y}-${mm}-01`,
    monthEnd: `${y}-${mm}-${String(lastDay).padStart(2, "0")}`
  };
}

export function getBeijingClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    weekday: "short"
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const dowMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  const hhmm = `${map.hour === "24" ? "00" : map.hour}:${map.minute}`;
  const dow = dowMap[map.weekday] || 1;
  const { weekStart, weekEnd } = getWeekBoundsFromDay(dateStr);
  const { monthStart, monthEnd } = getMonthBoundsFromDay(dateStr);
  return { dateStr, hhmm, dow, weekStart, weekEnd, monthStart, monthEnd };
}

export function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.floor(n);
  return Math.max(min, Math.min(max, floored));
}

export function safeClipUnicode(text, max) {
  const s = String(text ?? "").trim();
  if (!s || s.length <= max) return s;
  return Array.from(s).slice(0, max).join("");
}
