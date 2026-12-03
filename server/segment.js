'use strict';

/**
 * 计时片段分配（v0.3 引入）
 *
 * 旧实现只存「累计秒数 + 最近开始时间」，结束时间靠反推，导致：
 *   - 暂停过零点时，日历归属是近似的；
 *   - 后台超时会把闲置时间算进时长。
 *
 * 现在每段开始/暂停都落一条 timer_segments 记录，结束时按片段逐段拆天；
 * 倒计时与番茄钟再用 target 作为上限（cap），超出部分直接丢弃。
 */

const { splitByDay } = require('./time');

/**
 * @param {Array<{start:number,end:number}>} segments 片段（毫秒时间戳），可乱序
 * @param {number|null} cap 上限秒数，null 表示不封顶
 * @returns {Array<{day:string, seconds:number}>} 按日期升序、总秒数 ≤ cap
 */
function allocateByDay(segments, cap = null) {
  const list = (segments || [])
    .map((s) => ({
      start: Number(s.start ?? s.started_at),
      end: Number(s.end ?? s.ended_at)
    }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start);

  let budget = cap === null || cap === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(cap));
  const byDay = new Map();

  for (const seg of list) {
    if (budget <= 0) break;
    for (const part of splitByDay(seg.start, seg.end)) {
      if (budget <= 0) break;
      const take = Math.min(part.seconds, budget);
      byDay.set(part.day, (byDay.get(part.day) || 0) + take);
      budget -= take;
    }
  }

  return Array.from(byDay.entries())
    .map(([day, seconds]) => ({ day, seconds }))
    .filter((p) => p.seconds > 0)
    .sort((a, b) => a.day.localeCompare(b.day));
}

/** 计时状态里能落成记录的秒数：有 target 的模式不能超过 target */
function clampTimerSeconds(mode, target, seconds) {
  const raw = Math.max(0, Math.floor(Number(seconds) || 0));
  if (!target) return raw;
  if (mode === 'up') return raw;
  return Math.min(raw, Math.max(0, Math.floor(target)));
}

module.exports = { allocateByDay, clampTimerSeconds };
