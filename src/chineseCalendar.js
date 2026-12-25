// Pure zero-dependency Chinese calendar helper for the login daily card:
// 1. Party & national commemorative/memorial days (zero Western holidays)
// 2. Chinese traditional lunar festivals (via Intl Chinese calendar) & statutory solar holidays
// 3. Exact 24 Solar Terms in Beijing Time (Meeus apparent solar longitude, < 1 min precision)
// 4. Grounded weekday/weekend daily lines as default fallback

const CN_MONTHS = ["一月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"];
const CN_WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

const LUNAR_DAYS = [
  "", "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
  "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
  "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十"
];

const LUNAR_MONTH_NUM = {
  正月: 1, 一月: 1, 二月: 2, 三月: 3, 四月: 4, 五月: 5, 六月: 6,
  七月: 7, 八月: 8, 九月: 9, 十月: 10, 十一月: 11, 冬月: 11, 十二月: 12, 腊月: 12
};

const LUNAR_MONTH_DISPLAY = [
  "", "正月", "二月", "三月", "四月", "五月", "六月",
  "七月", "八月", "九月", "十月", "冬月", "腊月"
];

const SOLAR_TERM_NAMES = [
  "小寒", "大寒", "立春", "雨水", "惊蛰", "春分",
  "清明", "谷雨", "立夏", "小满", "芒种", "夏至",
  "小暑", "大暑", "立秋", "处暑", "白露", "秋分",
  "寒露", "霜降", "立冬", "小雪", "大雪", "冬至"
];

// Tier 1: Party & National Commemorative / Memorial Days (highest priority)
const MEMORIAL_SOLAR_DAYS = {
  "04-23": {
    label: "南京解放纪念日",
    shortLabel: "南京解放纪念日",
    tone: "commemorate",
    lines: ["钟山风雨起苍黄，", "走好眼下每一步。"]
  },
  "05-04": {
    label: "五四青年节",
    shortLabel: "五四青年节",
    tone: "commemorate",
    lines: ["保持热忱，", "永远有奔头。"]
  },
  "07-01": {
    label: "建党节",
    shortLabel: "建党节",
    tone: "festive",
    lines: ["不忘初心，", "把手头的事做扎实。"]
  },
  "07-07": {
    label: "全民族抗战爆发纪念日",
    shortLabel: "七七纪念日",
    tone: "solemn",
    lines: ["铭记七七，", "吾辈自强。"]
  },
  "08-01": {
    label: "建军节",
    shortLabel: "建军节",
    tone: "commemorate",
    lines: ["致敬最可爱的人，", "珍惜今日山河安稳。"]
  },
  "09-03": {
    label: "抗战胜利纪念日",
    shortLabel: "抗战胜利纪念日",
    tone: "commemorate",
    lines: ["铭记伟大胜利，", "珍惜当下和平。"]
  },
  "09-18": {
    label: "九一八事变纪念日",
    shortLabel: "九一八纪念日",
    tone: "solemn",
    lines: ["勿忘国耻，", "警钟长鸣。"]
  },
  "09-30": {
    label: "烈士纪念日",
    shortLabel: "烈士纪念日",
    tone: "solemn",
    lines: ["山河无恙，", "致敬先烈。"]
  },
  "10-01": {
    label: "国庆节",
    shortLabel: "国庆节",
    tone: "festive",
    lines: ["盛世华诞，", "假期好好歇一歇。"]
  },
  "10-25": {
    label: "抗美援朝纪念日",
    shortLabel: "抗美援朝纪念日",
    tone: "commemorate",
    lines: ["致敬志愿军，", "珍惜来之不易的安稳。"]
  },
  "12-13": {
    label: "国家公祭日",
    shortLabel: "国家公祭日",
    tone: "solemn",
    lines: ["铭记历史，珍爱和平，", "砥砺前行。"]
  },
  "12-24": {
    label: "长津湖战役胜利纪念日",
    shortLabel: "长津湖纪念日",
    tone: "commemorate",
    lines: ["铭记风雪长津湖，", "珍惜眼前的安稳时光。"]
  },
  "12-26": {
    label: "毛泽东同志诞辰纪念日",
    shortLabel: "毛泽东同志诞辰",
    tone: "commemorate",
    lines: ["实事求是，", "把工作落到实处。"]
  }
};

// Tier 2A: Chinese Traditional Lunar Festivals (strictly non-leap month; 除夕 handled dynamically)
const LUNAR_FESTIVALS = {
  "1-1": {
    label: "春节",
    tone: "festive",
    lines: ["新春大吉，", "阖家安康，万事顺遂。"]
  },
  "1-15": {
    label: "元宵节",
    tone: "festive",
    lines: ["正月十五元宵节，", "吃碗汤圆，今年顺顺当当。"]
  },
  "5-5": {
    label: "端午节",
    tone: "holiday",
    lines: ["端午安康，", "记得吃个粽子歇一歇。"]
  },
  "7-7": {
    label: "七夕节",
    tone: "holiday",
    lines: ["今日七夕，", "愿日子温柔顺意。"]
  },
  "8-15": {
    label: "中秋节",
    tone: "festive",
    lines: ["中秋团圆，", "今晚早点回家看月亮。"]
  },
  "9-9": {
    label: "重阳节",
    tone: "holiday",
    lines: ["重阳安康，", "有空给家里打个电话。"]
  },
  "12-8": {
    label: "腊八节",
    tone: "holiday",
    lines: ["过了腊八就是年，", "天冷喝碗热粥。"]
  },
  "12-24": {
    label: "小年",
    tone: "holiday",
    lines: ["小年一到，", "年味越来越近了。"]
  }
};

const CHUXI_ENTRY = {
  label: "除夕",
  tone: "festive",
  lines: ["除夕平安，今年辛苦了，", "回家吃顿团圆饭。"]
};

// Tier 2B: Solar Statutory & Public Days (strictly zero Western holidays)
const PUBLIC_SOLAR_DAYS = {
  "01-01": {
    label: "元旦",
    tone: "festive",
    lines: ["新的一年，", "顺顺当当开个好头。"]
  },
  "03-08": {
    label: "妇女节",
    tone: "holiday",
    lines: ["祝女同事们节日快乐，", "今天少操心。"]
  },
  "03-12": {
    label: "植树节",
    tone: "holiday",
    lines: ["春天来了，", "适合种下一点新计划。"]
  },
  "05-01": {
    label: "劳动节",
    tone: "holiday",
    lines: ["辛苦大半年，", "五一好好歇两天。"]
  },
  "06-01": {
    label: "儿童节",
    tone: "holiday",
    lines: ["忙归忙，", "别弄丢心里的那点开心。"]
  },
  "09-10": {
    label: "教师节",
    tone: "holiday",
    lines: ["今日教师节，", "向传道授业的人道一声谢。"]
  },
  "12-31": {
    label: "岁末收官",
    tone: "holiday",
    lines: ["今年最后一天，", "收个好尾，明年再战。"]
  }
};

// Tier 3: All 24 Solar Terms
const SOLAR_TERM_LINES = {
  小寒: ["今日小寒，", "天冷注意保暖，稳步推进。"],
  大寒: ["大寒将尽，", "天再冷，春天也不远了。"],
  立春: ["立春了，", "天慢慢暖起来。"],
  雨水: ["今日雨水，", "出门记得看眼天气带把伞。"],
  惊蛰: ["春雷惊蛰，", "万物复苏，打起精神开工。"],
  春分: ["今日春分，", "昼夜平分，正是好春光。"],
  清明: ["清明时节，", "寄托追思，也莫负春光。"],
  谷雨: ["春末谷雨，", "把四月的事收个尾。"],
  立夏: ["今日立夏，", "白天渐长，精神提起来。"],
  小满: ["小得盈满，", "把眼下的事踏实做好就很好。"],
  芒种: ["今日芒种，", "上半年快过半，抓紧推进。"],
  夏至: ["今天白天一年最长，", "天热注意防暑降温。"],
  小暑: ["今日小暑，", "天气渐热，多喝水少熬夜。"],
  大暑: ["大暑正热，", "空调房里也别忘起身走走。"],
  立秋: ["今日立秋，", "暑气渐消，喝杯热茶。"],
  处暑: ["处暑出伏，", "早晚开始有点秋风了。"],
  白露: ["今日白露，", "早晚起凉，注意别着凉。"],
  秋分: ["今日秋分，", "金秋时节，稳步推进。"],
  寒露: ["寒露露冷，", "天渐凉，记得添件长袖。"],
  霜降: ["霜降天凉，", "早晚记得加件外套。"],
  立冬: ["今日立冬，", "天冷了，下班吃顿热的。"],
  小雪: ["今日小雪，", "寒意渐浓，早点收工回家。"],
  大雪: ["今日大雪，", "年底将近，手头的活稳住节奏。"],
  冬至: ["今日冬至，", "记得吃饺子，下班早点回。"]
};

// Tier 4: Grounded weekday/weekend fallback lines
export const WEEKDAY_LINES = {
  1: ["新的一周，", "先喝口水慢慢开工。"],
  2: ["稳步推进，", "离周五又近了一天。"],
  3: ["过完今天，", "这周就过半了。"],
  4: ["周四了，", "手头的活慢慢收口。"],
  5: ["今天周五，", "给这周的工作收收尾吧。"],
  0: ["周末还在忙，", "弄完就休息吧。"],
  6: ["周末还在忙，", "弄完就休息吧。"]
};

let cachedLunarFormatter = null;
function getLunarFormatter() {
  if (cachedLunarFormatter !== null) return cachedLunarFormatter;
  try {
    cachedLunarFormatter = new Intl.DateTimeFormat("zh-CN-u-ca-chinese", {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "Asia/Shanghai"
    });
  } catch {
    cachedLunarFormatter = false;
  }
  return cachedLunarFormatter;
}

function parseChineseDayNumber(rawDay) {
  const str = String(rawDay || "").trim();
  const num = Number.parseInt(str, 10);
  if (Number.isInteger(num) && num >= 1 && num <= 30) return num;
  const idx = LUNAR_DAYS.indexOf(str);
  return idx > 0 ? idx : 0;
}

/**
 * Compute exact Chinese lunar month/day for a given solar YYYY/M/D (Asia/Shanghai noon).
 * Returns null safely if the runtime lacks ICU chinese calendar support.
 */
export function getLunarInfo(year, month, day) {
  const formatter = getLunarFormatter();
  if (!formatter) return null;
  try {
    const dt = new Date(Date.UTC(year, month - 1, day, 4, 0, 0)); // 12:00 Asia/Shanghai
    const parts = formatter.formatToParts(dt);
    const yearNamePart = parts.find((p) => p.type === "yearName")?.value || "";
    const monthPart = parts.find((p) => p.type === "month")?.value || "";
    const dayPart = parts.find((p) => p.type === "day")?.value || "";
    const isLeap = monthPart.startsWith("闰");
    const cleanMonth = isLeap ? monthPart.slice(1) : monthPart;
    const lunarMonth = LUNAR_MONTH_NUM[cleanMonth] || Number.parseInt(cleanMonth, 10) || 0;
    const lunarDay = parseChineseDayNumber(dayPart);
    if (!lunarMonth || !lunarDay) return null;
    const monthLabel = `${isLeap ? "闰" : ""}${LUNAR_MONTH_DISPLAY[lunarMonth] || `${lunarMonth}月`}`;
    const dayLabel = LUNAR_DAYS[lunarDay] || `${lunarDay}日`;
    const yearLabel = yearNamePart ? `${yearNamePart}年` : "";
    return {
      month: lunarMonth,
      day: lunarDay,
      isLeap,
      yearLabel,
      monthLabel,
      dayLabel,
      label: `农历${monthLabel}${dayLabel}`
    };
  } catch {
    return null;
  }
}

// Meeus apparent solar ecliptic longitude (degrees 0..360) for Julian Ephemeris Day
function sunApparentLongitude(jde) {
  const T = (jde - 2451545.0) / 36525.0;
  const L0 = (280.46646 + T * (36000.76983 + 0.0003032 * T)) % 360;
  const M = ((357.52911 + T * (35999.05029 - 0.0001537 * T)) * Math.PI) / 180;
  const C =
    (1.914602 - T * (0.004817 + 0.000014 * T)) * Math.sin(M) +
    (0.019993 - 0.000101 * T) * Math.sin(2 * M) +
    0.000289 * Math.sin(3 * M);
  const trueLong = L0 + C;
  const omega = ((125.04 - 1934.136 * T) * Math.PI) / 180;
  const lambda = trueLong - 0.00569 - 0.00478 * Math.sin(omega);
  return ((lambda % 360) + 360) % 360;
}

const solarTermCacheByYear = new Map();

/**
 * Returns a Map<"MM-DD", termName> of all 24 Solar Terms in Beijing Time (UTC+8) for `year`.
 */
export function getSolarTermsForYear(year) {
  if (solarTermCacheByYear.has(year)) return solarTermCacheByYear.get(year);
  const map = new Map();
  const jan1Jd = Date.UTC(year, 0, 1, 0, 0, 0) / 86400000 + 2440587.5;
  const pad = (n) => String(n).padStart(2, "0");

  for (let idx = 0; idx < 24; idx += 1) {
    const targetDeg = (285 + idx * 15) % 360;
    let jde = jan1Jd + 5.5 + idx * 15.2184;
    for (let iter = 0; iter < 6; iter += 1) {
      let diff = sunApparentLongitude(jde) - targetDeg;
      if (diff > 180) diff -= 360;
      if (diff < -180) diff += 360;
      jde -= diff * (365.2422 / 360);
    }
    // Convert JDE to UTC ms (~69s deltaT) then +8h for Beijing Time
    const utcMs = (jde - 2440587.5) * 86400000 - 69000;
    const bj = new Date(utcMs + 8 * 3600000);
    if (bj.getUTCFullYear() === year) {
      const mmdd = `${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}`;
      map.set(mmdd, SOLAR_TERM_NAMES[idx]);
    }
  }

  solarTermCacheByYear.set(year, map);
  return map;
}

export function getSolarTermName(year, month, day) {
  const pad = (n) => String(n).padStart(2, "0");
  return getSolarTermsForYear(year).get(`${pad(month)}-${pad(day)}`) || "";
}

function getTimeGreeting(hour) {
  if (hour >= 5 && hour < 11) return "早上好";
  if (hour >= 11 && hour < 14) return "中午好";
  if (hour >= 14 && hour < 19) return "下午好";
  return "晚上好";
}

function resolveSpecialDay(year, month, day, lunar, solarTerm) {
  const pad = (n) => String(n).padStart(2, "0");
  const mmdd = `${pad(month)}-${pad(day)}`;

  // Tier 1: Party & National Commemorative / Memorial Days
  if (MEMORIAL_SOLAR_DAYS[mmdd]) {
    return { ...MEMORIAL_SOLAR_DAYS[mmdd], kind: "memorial" };
  }

  // Tier 2A: Chinese Traditional Lunar Festivals (detect 除夕 via tomorrow === 正月初一)
  if (lunar && !lunar.isLeap) {
    if (lunar.month === 12 && lunar.day >= 29) {
      const tomorrow = new Date(Date.UTC(year, month - 1, day + 1, 4, 0, 0));
      const nextLunar = getLunarInfo(
        tomorrow.getUTCFullYear(),
        tomorrow.getUTCMonth() + 1,
        tomorrow.getUTCDate()
      );
      if (nextLunar && !nextLunar.isLeap && nextLunar.month === 1 && nextLunar.day === 1) {
        return { ...CHUXI_ENTRY, kind: "lunar" };
      }
    }
    const lunarKey = `${lunar.month}-${lunar.day}`;
    if (LUNAR_FESTIVALS[lunarKey]) {
      return { ...LUNAR_FESTIVALS[lunarKey], kind: "lunar" };
    }
  }

  // Tier 2B: Solar Statutory & Public Chinese Days
  if (PUBLIC_SOLAR_DAYS[mmdd]) {
    return { ...PUBLIC_SOLAR_DAYS[mmdd], kind: "solar" };
  }

  // Tier 3: 24 Solar Terms
  if (solarTerm && SOLAR_TERM_LINES[solarTerm]) {
    return {
      label: `节气 · ${solarTerm}`,
      shortLabel: solarTerm,
      tone: solarTerm === "清明" ? "commemorate" : "solar_term",
      lines: SOLAR_TERM_LINES[solarTerm],
      kind: "solar_term"
    };
  }

  return null;
}

/**
 * Compute exact Mon–Sun mini month calendar with marked special days (memorials, holidays, solar terms).
 */
export function getMonthCalendarGrid(year, month, activeDay = 0) {
  const firstDow = (new Date(Date.UTC(year, month - 1, 1, 4, 0, 0)).getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const daysInMonth = new Date(Date.UTC(year, month, 0, 4, 0, 0)).getUTCDate();
  const days = [];
  let markCount = 0;

  for (let d = 1; d <= daysInMonth; d += 1) {
    const dow = (firstDow + d - 1) % 7;
    const lunar = getLunarInfo(year, month, d);
    const solarTerm = getSolarTermName(year, month, d);
    const special = resolveSpecialDay(year, month, d, lunar, solarTerm);
    let mark = null;
    if (special) {
      markCount += 1;
      mark = {
        label: special.kind === "solar_term" ? (special.shortLabel || solarTerm) : special.label,
        tone: special.tone
      };
    }
    days.push({
      day: d,
      isToday: d === activeDay,
      isWeekend: dow >= 5,
      mark
    });
  }

  return { leadingEmpty: firstDow, days, markCount };
}

/**
 * Scan forward up to `lookaheadDays` to find the next upcoming Chinese holidays, memorials, or solar terms.
 */
export function getUpcomingSpecialDays(year, month, day, { maxCount = 3, lookaheadDays = 60 } = {}) {
  const out = [];
  for (let delta = 1; delta <= lookaheadDays && out.length < maxCount; delta += 1) {
    const dt = new Date(Date.UTC(year, month - 1, day + delta, 4, 0, 0));
    const y = dt.getUTCFullYear();
    const m = dt.getUTCMonth() + 1;
    const d = dt.getUTCDate();
    const lunar = getLunarInfo(y, m, d);
    const solarTerm = getSolarTermName(y, m, d);
    const special = resolveSpecialDay(y, m, d, lunar, solarTerm);
    if (!special) continue;
    out.push({
      daysAway: delta,
      daysLabel: delta === 1 ? "明天" : `${delta} 天后`,
      label: special.shortLabel || special.label,
      fullLabel: special.kind === "solar_term" ? (special.shortLabel || solarTerm) : special.label,
      tone: special.tone,
      month: m,
      day: d
    });
  }
  return out;
}

/**
 * Percentage of the current solar year elapsed (1..100).
 */
export function getYearProgressPct(year, month, day) {
  const start = Date.UTC(year, 0, 1);
  const curr = Date.UTC(year, month - 1, day);
  const next = Date.UTC(year + 1, 0, 1);
  const totalDays = Math.round((next - start) / 86400000) || 365;
  const elapsedDays = Math.round((curr - start) / 86400000) + 1;
  return Math.max(1, Math.min(100, Math.round((elapsedDays / totalDays) * 100)));
}

/**
 * Build complete daily card + editorial quote + mini month calendar + upcoming countdown data for LoginView.
 */
export function buildDailyCardInfo(date = new Date(), { isoWeek = null } = {}) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const dayOfWeek = date.getDay();
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
  const pad = (n) => String(n).padStart(2, "0");

  const lunar = getLunarInfo(year, month, day);
  const solarTerm = getSolarTermName(year, month, day);
  const special = resolveSpecialDay(year, month, day, lunar, solarTerm);

  const dayTypeBase = isWeekend ? "周末" : "工作日";
  const lunarPart = lunar ? lunar.label : "";
  // Show lunar date + solar term (when not already the main badge) or weekday type cleanly
  const cardMetaSub = lunarPart
    ? (solarTerm && special?.kind !== "solar_term"
      ? `${lunarPart} · ${solarTerm}`
      : `${lunarPart} · ${dayTypeBase}`)
    : (solarTerm ? `${solarTerm} · ${dayTypeBase}` : dayTypeBase);

  const weekLabel = isoWeek ? `第 ${isoWeek.week} 周` : "";
  const lunarYearLabel = lunar?.yearLabel || "";
  const topMeta = [lunarYearLabel, weekLabel].filter(Boolean).join(" · ");

  return {
    yearNum: year,
    monthNum: month,
    monthCn: CN_MONTHS[month - 1],
    yearMonth: `${year} 年 ${CN_MONTHS[month - 1]}`,
    weekLabel,
    lunarYearLabel,
    topMeta,
    dayNum: pad(day),
    weekdayLabel: CN_WEEKDAYS[dayOfWeek],
    dayTypeLabel: dayTypeBase,
    lunarLabel: lunarPart,
    solarTerm,
    cardMetaSub,
    specialLabel: special?.label || "",
    tone: special?.tone || "default", // default | solemn | commemorate | festive | holiday | solar_term
    isSolemn: special?.tone === "solemn",
    greeting: getTimeGreeting(date.getHours()),
    clock: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    lines: special?.lines || WEEKDAY_LINES[dayOfWeek] || WEEKDAY_LINES[1],
    calendar: getMonthCalendarGrid(year, month, day),
    upcoming: getUpcomingSpecialDays(year, month, day, { maxCount: 3, lookaheadDays: 60 }),
    yearProgressPct: getYearProgressPct(year, month, day)
  };
}
