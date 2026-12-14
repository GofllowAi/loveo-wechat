// 时间工具：所有"本地时间"都按配置的时区计算，不依赖运行机器的时区。

const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map();

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

function formatter(tz) {
  const key = tz || "";
  if (!formatters.has(key)) {
    formatters.set(
      key,
      new Intl.DateTimeFormat("en-US", {
        timeZone: tz || undefined,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        weekday: "short",
        hourCycle: "h23",
      }),
    );
  }
  return formatters.get(key);
}

export function isValidTimeZone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 把时间戳拆成指定时区的年月日时分。 */
export function localParts(ts, tz) {
  const p = {};
  for (const part of formatter(tz).formatToParts(new Date(ts))) p[part.type] = part.value;
  const hh = Number(p.hour) % 24;
  const mm = Number(p.minute);
  const weekday = WD[p.weekday];
  return {
    y: Number(p.year),
    m: Number(p.month),
    d: Number(p.day),
    hh,
    mm,
    minutes: hh * 60 + mm,
    weekday,
    weekdayLabel: WEEK[weekday],
    date: `${p.year}-${p.month}-${p.day}`,
    md: `${p.month}-${p.day}`,
    hm: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`,
  };
}

/** 指定时区的本地年月日时分 → 时间戳。 */
export function zonedToTs({ y, m, d, hh = 0, mm = 0 }, tz) {
  const target = Date.UTC(y, m - 1, d, hh, mm);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const lp = localParts(guess, tz);
    guess -= Date.UTC(lp.y, lp.m - 1, lp.d, lp.hh, lp.mm) - target;
  }
  return guess;
}

/** 解析 "YYYY-MM-DD" / "YYYY-MM-DDTHH:MM" / "YYYY-MM-DD HH:MM"；失败返回 null。 */
export function parseLocalDateTime(str, tz, defaultHM = "12:00") {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2}))?/.exec(String(str ?? "").trim());
  if (!m) return null;
  const [dh, dm] = defaultHM.split(":").map(Number);
  const parts = {
    y: Number(m[1]),
    m: Number(m[2]),
    d: Number(m[3]),
    hh: m[4] === undefined ? dh : Number(m[4]),
    mm: m[5] === undefined ? dm : Number(m[5]),
  };
  if (parts.m < 1 || parts.m > 12 || parts.d < 1 || parts.d > 31 || parts.hh > 23 || parts.mm > 59) return null;
  return zonedToTs(parts, tz);
}

export function dayStartTs(date, tz) {
  return parseLocalDateTime(date, tz, "00:00");
}

/** "08:30" → 510；不合法返回 fallback。 */
export function parseHM(str, fallback = 0) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str ?? "").trim());
  if (!m) return fallback;
  return (Number(m[1]) % 24) * 60 + Number(m[2]);
}

/** 当天分钟数 min 是否落在 [from, to) 内，支持跨零点。 */
export function inSpan(min, from, to) {
  if (from === to) return false;
  return from < to ? min >= from && min < to : min >= from || min < to;
}

/** "23:30-08:00" 形式的区间判断。 */
export function inRange(min, range) {
  const [a, b] = String(range ?? "").split("-");
  if (!a || !b) return false;
  return inSpan(min, parseHM(a), parseHM(b));
}

/** 从 from 走到 to 需要多少分钟（跨零点取正向）。 */
export function minutesBetween(from, to) {
  return (((to - from) % 1440) + 1440) % 1440;
}

export function partOfDay(hh) {
  if (hh < 5) return "凌晨";
  if (hh < 8) return "清晨";
  if (hh < 11) return "上午";
  if (hh < 13) return "中午";
  if (hh < 17) return "下午";
  if (hh < 19) return "傍晚";
  if (hh < 23) return "晚上";
  return "深夜";
}

export function humanGap(ms) {
  if (ms < MINUTE) return "不到一分钟";
  if (ms < HOUR) return `${Math.round(ms / MINUTE)} 分钟`;
  if (ms < DAY) return `${Math.round(ms / HOUR)} 小时`;
  return `${Math.round(ms / DAY)} 天`;
}

/** 记忆/日记用的相对日期标签。 */
export function agoLabel(ts, now, tz) {
  const days = Math.round((dayStartTs(localParts(now, tz).date, tz) - dayStartTs(localParts(ts, tz).date, tz)) / DAY);
  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  if (days === 2) return "前天";
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.round(days / 30)} 个月前`;
  return `${Math.round(days / 365)} 年前`;
}

// 只收固定公历日期的节日；农历节日留给社区补（需要农历表）。
const FESTIVALS = {
  "01-01": "元旦",
  "02-14": "情人节",
  "03-08": "妇女节",
  "05-01": "劳动节",
  "05-20": "520",
  "06-01": "儿童节",
  "10-01": "国庆节",
  "12-24": "平安夜",
  "12-25": "圣诞节",
  "12-31": "跨年夜",
};

export function festivalOf(md) {
  return FESTIVALS[md] ?? null;
}
