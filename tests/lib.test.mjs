// Unit tests for the human-framing helpers in lib.js (humanizeDays,
// lastMove, dropLog, packPace). Fixture-based, plus a smoke pass over the
// frozen snapshot of real data. Not public/data.json: a new drop from AYN must
// not be able to fail a test and so block the deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeEta, dropWait, humanizeDays, lastMove, dropLog, packPace, quietSince } from '../public/lib.js';

const seed = JSON.parse(
  readFileSync(new URL('./fixtures/data-2026-08-15.json', import.meta.url), 'utf8'),
).drops;

// Two SKUs, one whole-line pause (01-03 → 01-10 is a 7-day gap > GAP_DAYS).
const fixture = [
  { date: '2026-01-01', sku: 'A', from: 100, to: 110 },
  { date: '2026-01-03', sku: 'A', from: 110, to: 130 },
  { date: '2026-01-03', sku: 'B', from: 195, to: 200 },
  { date: '2026-01-10', sku: 'A', from: 130, to: 160 },
  { date: '2026-01-12', sku: 'B', from: 200, to: 220 },
];

test('humanizeDays: rough human buckets', () => {
  assert.equal(humanizeDays(0.3), 'today');
  assert.equal(humanizeDays(-2), 'today');
  assert.equal(humanizeDays(1.2), '1 day');
  assert.equal(humanizeDays(9), '9 days');
  assert.equal(humanizeDays(13.7), 'about 2 weeks'); // rounds to 14
  assert.equal(humanizeDays(45), 'about 6 weeks');
  assert.equal(humanizeDays(70), 'about 2 months');
});

test('lastMove: latest date and that day\'s total gain', () => {
  assert.deepEqual(lastMove(fixture, 'A'), { date: '2026-01-10', gain: 30 });
  assert.deepEqual(lastMove(fixture, 'B'), { date: '2026-01-12', gain: 20 });
  assert.equal(lastMove(fixture, 'Nope'), null);
  // same-day split slices sum
  const split = [...fixture, { date: '2026-01-12', sku: 'B', from: 220, to: 225 }];
  assert.deepEqual(lastMove(split, 'B'), { date: '2026-01-12', gain: 25 });
});

test('dropLog: newest dates first, biggest slice first within a day', () => {
  const log = dropLog(fixture, 2);
  assert.deepEqual(log.map((d) => d.date), ['2026-01-12', '2026-01-10']);
  const jan3 = dropLog(fixture, 4).find((d) => d.date === '2026-01-03');
  assert.deepEqual(jan3.items.map((i) => i.sku), ['A', 'B']); // +20 before +5
  assert.deepEqual(jan3.items[0], { sku: 'A', from: 110, to: 130, gain: 20 });
});

test('quietSince: the last drop for any model, if none came in the next four days', () => {
  const at = (updated) => quietSince(fixture, updated);
  assert.equal(at('2026-01-11T00:00Z'), null, 'the last drop may be dated tomorrow');
  assert.equal(at('2026-01-16T23:59Z'), null);
  assert.equal(at('2026-01-17T00:00Z'), '2026-01-12');
});

test('packPace: pause-aware, falls back to lifetime on short history', () => {
  // active days: 2 (01→03) + 0 (pause) + 2 (10→12) = 4; total width 85
  const p = packPace(fixture); // 14-day window unreachable → recent === overall
  assert.equal(p.overall, 85 / 4);
  assert.equal(p.recent, p.overall);
  // 2-active-day window reaches back to 01-10: only B's +20 slice, over 2 days
  const p2 = packPace(fixture, 2);
  assert.equal(p2.recent, 10);
  assert.equal(packPace([fixture[0]]), null);
});

test('packPace: republished overlapping slices do not double-count', () => {
  const over = [
    { date: '2026-01-01', sku: 'A', from: 100, to: 150 },
    { date: '2026-01-03', sku: 'A', from: 100, to: 170 }, // republished wider
  ];
  assert.equal(packPace(over).overall, (170 - 100) / 2); // frontier gain, not 50+70
});

// One model, a block further with each drop, with these waits in between.
const dropsWithWaits = (sku, waits) => {
  let day = Date.parse('2026-01-01');
  return [0, ...waits].map((wait, i) => {
    day += wait * 86400000;
    return { date: new Date(day).toISOString().slice(0, 10), sku, from: 100 + i, to: 101 + i };
  });
};

test('dropWait: longer than about four in five of the waits between a model\'s drops', () => {
  assert.equal(dropWait(dropsWithWaits('A', [1, 9, 2, 8, 3, 7, 4, 6, 5, 30]), 'A'), 9);
  assert.equal(dropWait(dropsWithWaits('A', [5, 1, 3]), 'A'), 5);
});

test('dropWait: only a drop that moves the frontier ends a wait', () => {
  const drops = dropsWithWaits('A', [5, 1, 3]); // the last on 01-10, up to 104
  const slice = (date, from, to) => ({ date, sku: 'A', from, to });
  assert.equal(dropWait([...drops, slice('2026-01-10', 104, 105)], 'A'), 5, 'two slices on one day are one drop');
  const repeats = [slice('2026-01-12', 100, 104), slice('2026-01-14', 90, 95), slice('2026-01-22', 104, 105)];
  assert.equal(dropWait([...drops, ...repeats], 'A'), 12, 'old orders published again do not split it');
});

test('dropWait: fewer than three waits borrow from every model, but never shorten', () => {
  const others = dropsWithWaits('B', Array(10).fill(10));
  assert.equal(dropWait([...others, ...dropsWithWaits('A', [1, 2])], 'A'), 10);
  assert.equal(dropWait([...others, ...dropsWithWaits('A', [1, 2, 1])], 'A'), 2, 'three are enough');
  assert.equal(dropWait([...others, ...dropsWithWaits('A', [25])], 'A'), 25);
  assert.equal(dropWait(dropsWithWaits('A', [4]), 'A'), 4, 'nobody to borrow from');
});

test('computeEta: the window is wider by one wait at each end, and starts today at the earliest', () => {
  // 20 blocks in 20 days, no pause: 1 a day either way, so all the width is the wait.
  const drops = dropsWithWaits('A', Array(10).fill(2)).map((d, i) => ({ ...d, from: 100 + 2 * i, to: 102 + 2 * i }));
  const now = Date.parse('2026-02-01T12:00Z');
  const days = (date) => (date - now) / 86400000;
  const far = computeEta(drops, 'A', 132, now);
  assert.deepEqual([far.opt, far.mid, far.cons].map(days), [8, 10, 12]);
  const near = computeEta(drops, 'A', 123, now);
  assert.deepEqual([near.opt, near.mid, near.cons].map(days), [0, 1, 3]);
});

test('smoke: real data shapes', () => {
  const pace = packPace(seed);
  assert.ok(pace.recent > 0 && Number.isFinite(pace.recent));
  assert.ok(pace.overall > 0 && Number.isFinite(pace.overall));
  const log = dropLog(seed);
  assert.ok(log.length === 4 && log[0].date > log[3].date);
  for (const day of log) {
    for (const it of day.items) assert.ok(it.gain > 0, `${day.date} ${it.sku} gain > 0`);
  }
  const mv = lastMove(seed, day0sku(log));
  assert.ok(mv.date >= '2026-06-15' && mv.gain > 0);
  function day0sku(l) { return l[0].items[0].sku; }
});
