'use strict';

/**
 * 时间与日期口径
 * - 站点固定使用东八区（可通过环境变量 SHOUSHI_TZ_OFFSET 调整，单位分钟）。
 * - 所有「天」的边界以本地零点为准，跨零点会话按日拆分。
 */

const TZ_OFFSET_MIN = Number(process.env.SHOUSHI_TZ_OFFSET || 480);
const DAY_MS = 86400000;

function now() {
  return Date.now();
}

/** 时间戳 -> 本地日历日（YYYY-MM-DD） */
function dayKey(ts = Date.now()) {
  return new Date(ts + TZ_OFFSET_MIN * 60000).toISOString().slice(0, 10);
}

/** 本地日历日 -> 该日零点的 UTC 毫秒 */
function dayStart(day) {
  const [y, m, d] = String(day).split('-').map(Number);
  return Date.UTC(y, m - 1, d) - TZ_OFFSET_MIN * 60000;
}

function addDays(day, n) {
  return dayKey(dayStart(day) + n * DAY_MS);
}

/**
 * 是否是真实存在的日历日。
 * 先用正则可挡住 `2026-1-1`、`2026/01/01` 这类格式，再靠一次「原样往返」确认
 * 日期本身不矛盾：`2026-02-30` 会被 Date 进位成 3 月 2 日，回来就不等于自己。
 * 注意 Date.UTC 把 0–99 年映射到 1900+year，所以三位以下年份一律判否。
 */
function isDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [y, m, d] = day.split('-').map(Number);
  if (y < 1000 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  return addDays(day, 0) === day;
}

/** 以 endDay 结尾的连续 n 天（含） */
function rangeDays(n, endDay = dayKey()) {
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) out.push(addDays(endDay, -i));
  return out;
}

/**
 * 把一次学习会话按本地零点拆分到多天。
 * 总秒数取四舍五入，余数落在最后一段，避免拆分后总和漂移。
 */
function splitByDay(startMs, endMs) {
  const from = Math.max(0, startMs);
  const to = Math.max(from, endMs);
  const segments = [];
  let cursor = from;
  while (cursor < to) {
    const day = dayKey(cursor);
    const boundary = dayStart(day) + DAY_MS;
    const segEnd = Math.min(to, boundary);
    segments.push({ day, ms: segEnd - cursor });
    cursor = segEnd;
  }
  const total = Math.round((to - from) / 1000);
  let handedOut = 0;
  return segments
    .map((seg, i) => {
      const seconds = i === segments.length - 1 ? total - handedOut : Math.round(seg.ms / 1000);
      handedOut += seconds;
      return { day: seg.day, seconds };
    })
    .filter((s) => s.seconds > 0);
}

module.exports = { TZ_OFFSET_MIN, DAY_MS, now, dayKey, dayStart, addDays, isDay, rangeDays, splitByDay };
