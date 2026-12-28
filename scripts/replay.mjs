// How often is the window right? Replays the stored drops: on every day of a
// period, works out the estimate from what was known that day, for each model
// and for orders 10 to 400 blocks ahead, then looks up when each one shipped.
//
//   node scripts/replay.mjs [first day] [last day]
//
// An order that has not shipped is late if its window is over, and undecided if
// not. With more than a few undecided the result means little: end sooner.
import { readFileSync } from 'node:fs';
import { DAY, allDates, computeEta, daysBetween, frontiers, seriesFor } from '../public/lib.js';

const [first = '2026-08-01', last = '2026-10-15'] = process.argv.slice(2);
const { drops, updated } = JSON.parse(readFileSync(new URL('../public/data.json', import.meta.url), 'utf8'));
const day = (time) => new Date(time).toISOString().slice(0, 10);
const median = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];

const count = { inside: 0, late: 0, early: 0, undecided: 0 };
const widths = [];
for (let noon = Date.parse(`${first}T12:00Z`); day(noon) <= last; noon += DAY) {
  const known = drops.filter((d) => d.date <= day(noon));
  for (const [sku, frontier] of frontiers(known)) {
    const future = seriesFor(drops, sku);
    for (let block = frontier + 10; block <= frontier + 400; block += 10) {
      const eta = computeEta(known, sku, block, noon);
      if (eta.kind !== 'eta') continue;
      const [from, to] = [day(eta.opt), day(eta.cons)]; // as the page shows them
      const shipped = future.find((p) => p.frontier >= block)?.date;
      widths.push(daysBetween(from, to));
      if (!shipped) count[to < day(updated) ? 'late' : 'undecided'] += 1;
      else count[shipped < from ? 'early' : shipped > to ? 'late' : 'inside'] += 1;
    }
  }
}

const decided = widths.length - count.undecided;
const percent = (n, of) => `${Math.round((100 * n) / of)}%`;
console.log(`orders seen ${first} to ${last}, drops known to ${allDates(drops).at(-1)}`);
for (const key of ['inside', 'late', 'early']) console.log(`${key.padEnd(10)}${percent(count[key], decided)}`);
console.log(`undecided ${percent(count.undecided, widths.length)}, so inside could be ${percent(count.inside, widths.length)} to ${percent(count.inside + count.undecided, widths.length)}`);
console.log(`typical width ${median(widths)} days`);
