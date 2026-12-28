// Shared pure logic: derived series, rates, ETA, sku decomposition, chart
// scale. Imported by the browser app (app.js) and the node test suite —
// keep this file DOM-free.

export const DAY = 86400000;
export const GAP_DAYS = 4; // whole-line silence longer than this = pause, not slowdown

export function frontiers(drops) {
  const m = new Map();
  for (const d of drops) m.set(d.sku, Math.max(m.get(d.sku) ?? -Infinity, d.to));
  return m;
}

export function seriesFor(drops, sku) {
  const pts = [];
  let max = -Infinity;
  for (const d of drops) {
    if (d.sku !== sku) continue;
    max = Math.max(max, d.to);
    const last = pts[pts.length - 1];
    if (last && last.date === d.date) last.frontier = max;
    else pts.push({ date: d.date, frontier: max });
  }
  return pts;
}

export function allDates(drops) {
  return [...new Set(drops.map((d) => d.date))].sort();
}

export const daysBetween = (a, b) => (new Date(b) - new Date(a)) / DAY;

// Days elapsed between two dates, excluding whole-line pauses (gaps with no
// drops for any SKU longer than GAP_DAYS — e.g. the July factory holiday).
export function activeDays(dates, from, to) {
  let sum = 0;
  for (let i = 1; i < dates.length; i++) {
    const a = dates[i - 1];
    const b = dates[i];
    if (b <= from || a >= to) continue;
    const gap = daysBetween(a < from ? from : a, b > to ? to : b);
    if (daysBetween(a, b) <= GAP_DAYS) sum += gap;
  }
  return sum;
}

// The date of the last drop for any model, if the whole line was then quiet for
// longer than GAP_DAYS, and otherwise null. Counted up to when the data was
// fetched: if our updater is stuck, that says nothing about AYN.
export function quietSince(drops, updated) {
  const dates = allDates(drops);
  const last = dates[dates.length - 1];
  return Math.floor(daysBetween(last, updated)) > GAP_DAYS ? last : null;
}

// Models ship in lumps, so an order may just miss one drop and wait for the next.
// This is a long wait of that kind, in days: longer than about four in five of
// those the model has had. Under three waits say little, so then it is at least
// what the same sum over every model gives. Only drops that move the frontier
// count, as AYN republishes old orders.
export function dropWait(drops, sku) {
  const waits = (s) => {
    const moves = seriesFor(drops, s).filter((p, i, all) => i === 0 || p.frontier > all[i - 1].frontier);
    return moves.slice(1).map((p, i) => daysBetween(moves[i].date, p.date));
  };
  const long = (days) => days.sort((a, b) => a - b)[Math.floor(days.length * 0.8)];
  const own = waits(sku);
  if (own.length >= 3) return long(own);
  return Math.max(...own, long([...frontiers(drops).keys()].flatMap(waits)));
}

// `mid` is the headline date. `opt` and `cons` are the window: the date at the
// pace without pauses and at the pace with them, each a drop's wait further out.
export function computeEta(drops, sku, block, now = Date.now()) {
  const series = seriesFor(drops, sku);
  if (!series.length) return { kind: 'no-data' };
  const frontier = series[series.length - 1].frontier;
  const packMax = Math.max(...frontiers(drops).values());
  const remaining = block - frontier;
  if (remaining <= 0) return { kind: 'passed', frontier };

  const dates = allDates(drops);
  const lastAll = dates[dates.length - 1];
  const gain = frontier - series[0].frontier;
  if (gain <= 0) return { kind: 'no-data', frontier, remaining };
  const rOverall = gain / Math.max(1, daysBetween(series[0].date, lastAll));
  const rActive = gain / Math.max(1, activeDays(dates, series[0].date, lastAll));

  const early = remaining / rActive;
  const late = remaining / rOverall;
  const wait = dropWait(drops, sku);
  const inDays = (days) => new Date(now + days * DAY);
  const opt = inDays(Math.max(0, early - wait));
  const cons = inDays(late + wait);
  const mid = inDays((early + late) / 2);
  return { kind: 'eta', frontier, remaining, packMax, rActive, rOverall, opt, cons, mid };
}

// ---------- human framing ----------

// Rough relative durations for people, not machines: "today", "9 days",
// "about 3 weeks", "about 2 months". Callers append "away"/"ago".
export function humanizeDays(days) {
  const d = Math.round(days);
  if (d < 1) return 'today';
  if (d === 1) return '1 day';
  if (d < 14) return `${d} days`;
  if (d < 60) return `about ${Math.round(d / 7)} weeks`;
  return `about ${Math.round(d / 30.4)} months`;
}

// A SKU's most recent movement: the date and that day's total gain.
export function lastMove(drops, sku) {
  let date = null;
  for (const d of drops) if (d.sku === sku && (!date || d.date > date)) date = d.date;
  if (!date) return null;
  const gain = drops
    .filter((d) => d.sku === sku && d.date === date)
    .reduce((s, d) => s + (d.to - d.from), 0);
  return { date, gain };
}

// The "what just happened" feed: newest drop dates, each day's slices
// biggest first.
export function dropLog(drops, maxDates = 4) {
  return allDates(drops).slice(-maxDates).reverse().map((date) => ({
    date,
    items: drops
      .filter((d) => d.date === date)
      .map((d) => ({ sku: d.sku, from: d.from, to: d.to, gain: d.to - d.from }))
      .sort((a, b) => b.gain - a.gain),
  }));
}

// Whole-line sweep activity: frontier movement per day summed across SKUs,
// over the trailing ~windowDays active days vs lifetime. Frontier gain, not
// slice widths — AYN republishes overlapping slices, which would double-count.
export function packPace(drops, windowDays = 14) {
  const dates = allDates(drops);
  if (dates.length < 2) return null;
  const last = dates[dates.length - 1];
  const gainSince = (lo) => {
    let sum = 0;
    for (const sku of new Set(drops.map((d) => d.sku))) {
      const mine = drops.filter((d) => d.sku === sku);
      const top = Math.max(...mine.map((d) => d.to));
      const before = mine.filter((d) => d.date <= lo).map((d) => d.to);
      const base = before.length ? Math.max(...before) : Math.min(...mine.map((d) => d.from));
      sum += Math.max(0, top - base);
    }
    return sum;
  };
  const overall = gainSince('') / Math.max(1, activeDays(dates, dates[0], last));
  let lo = null;
  for (let i = dates.length - 1; i >= 0; i--) {
    if (activeDays(dates, dates[i], last) >= windowDays) { lo = dates[i]; break; }
  }
  if (lo === null) return { recent: overall, overall };
  const recent = gainSince(lo) / Math.max(1, activeDays(dates, lo, last));
  return { recent, overall };
}

// ---------- sku decomposition (mirrors AYN's order page: model × color) ----------

export const COLORS = ['Black', 'White', 'Rainbow', 'Clear Purple'];

// "Clear Purple Max 512" -> {color:"Clear Purple", model:"Max 512"}. SKUs that
// don't start with a known color (future surprises) become colorless models.
export function splitSku(sku) {
  const color = COLORS.find((c) => sku.startsWith(c + ' '));
  return color ? { color, model: sku.slice(color.length + 1) } : { color: null, model: sku };
}

// ---------- chart scale ----------

// Domain is truncated to where the action is, stretched to include the
// viewer's block however far out order numbers have climbed.
export function chartScale(values, block, geom = {}) {
  const { W = 460, labelW = 128, rightPad = 48 } = geom;
  let lo = Math.min(...values) - 80;
  let hi = Math.max(...values) + 40;
  if (block != null) {
    lo = Math.min(lo, block - 40);
    hi = Math.max(hi, block + 40);
  }
  const perBlock = (W - labelW - rightPad) / (hi - lo);
  let step = [50, 100, 200, 500, 1000].find((s) => (hi - lo) / s <= 4.5) ?? 1000;
  while (W < 460 && step * perBlock < 40) step *= 2; // on a phone, room for a "3400xx" per tick
  const x = (v) => labelW + (v - lo) * perBlock;
  return { lo, hi, step, x };
}
