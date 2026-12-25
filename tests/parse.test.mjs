import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { COLORS } from '../public/lib.js';
import { htmlToLines, parseDrops, mergeDrops, normaliseSku } from '../scripts/parse.mjs';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const SINCE = '2026-06-15';
const parse = (html, opts) => parseDrops(htmlToLines(html), { now: NOW, since: SINCE, ...opts });
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

// Every format quirk observed in the wild: full-width parens/colon, ASCII
// parens with a leading space, &nbsp;, single-hyphen separator, duplicate
// lines, bold date headings, non-zero-padded dates.
const FIXTURE = `
<div>
<p><strong>2026/8/15</strong></p>
<p>AYN Thor Black Base: 2428xx--2431xx</p>
<p>AYN Thor White Max（512）: 2580xx--2627xx</p>
<p>AYN Thor Clear Purple Max (512): 2446xx--2490xx</p>
<p>&nbsp;</p>
<p><strong>2026/8/13</strong></p>
<p>AYN Thor Clear Purple Pro：2484xx-2498xx</p>
<p>AYN Thor Black Max（512）:&nbsp;2472xx--2490xx</p>
<p>AYN Thor Black Max（512）: 2472xx--2490xx</p>
<p>AYN Thor Solar Flare Ultra: 2100xx--2200xx</p>
</div>
`;

test('parses dated drops with all observed quirks', () => {
  const { drops } = parse(FIXTURE);
  assert.deepEqual(drops[0], { date: '2026-08-15', sku: 'Black Base', from: 2428, to: 2431 });
  assert.deepEqual(drops[1], { date: '2026-08-15', sku: 'White Max 512', from: 2580, to: 2627 });
  assert.deepEqual(drops[2], { date: '2026-08-15', sku: 'Clear Purple Max 512', from: 2446, to: 2490 });
  assert.deepEqual(drops[3], { date: '2026-08-13', sku: 'Clear Purple Pro', from: 2484, to: 2498 });
});

test('unknown SKU names pass through as new SKUs', () => {
  const { drops } = parse(FIXTURE);
  assert.ok(drops.some((d) => d.sku === 'Solar Flare Ultra'));
});

test('entries before any date heading are dropped', () => {
  const { drops, rejected } = parse('<p>AYN Thor Black Base: 2428xx--2431xx</p><p>2026/8/15</p>');
  assert.equal(drops.length, 0);
  assert.deepEqual(rejected, [
    { line: 'AYN Thor Black Base: 2428xx--2431xx', reason: 'no date above it' },
  ]);
});

test('merge dedupes on the full tuple, including within one fetch', () => {
  const { drops } = parse(FIXTURE);
  const dupes = drops.filter((d) => d.sku === 'Black Max 512');
  assert.equal(dupes.length, 2); // parser keeps both; merge collapses them
  const { merged, added } = mergeDrops([], drops);
  assert.equal(merged.filter((d) => d.sku === 'Black Max 512').length, 1);
  assert.equal(added, drops.length - 1);
});

test('merge never removes stored history the page has trimmed', () => {
  const old = [{ date: '2026-06-15', sku: 'Black Max', from: 2125, to: 2202 }];
  const { merged } = mergeDrops(old, parse(FIXTURE).drops);
  assert.ok(merged.some((d) => d.date === '2026-06-15'));
});

test('normaliseSku handles 512 variants and spacing', () => {
  assert.equal(normaliseSku('White Max(512)'), 'White Max 512');
  assert.equal(normaliseSku('Clear Purple Max (512)'), 'Clear Purple Max 512');
  assert.equal(normaliseSku('  Rainbow   Pro '), 'Rainbow Pro');
});

test('the saved dashboard page parses to the same 88 drops as before', () => {
  const { drops, rejected } = parse(fixture('dashboard-2026-12-25.html'));
  assert.equal(drops.length, 88);
  assert.deepEqual(drops, JSON.parse(fixture('dashboard-2026-12-25.json')));
  assert.deepEqual(rejected, []);
});

// Not public/data.json: a new drop must not be able to fail these.
const HISTORY = JSON.parse(fixture('data-2026-12-25.json')).drops;
const rowOf = ({ sku, from, to }) => `<p>AYN Thor ${sku}: ${String(from).padStart(4, '0')}xx--${String(to).padStart(4, '0')}xx</p>`;
const pageOf = (drops) => drops.map((d) => `<p>${d.date.replaceAll('-', '/')}</p>${rowOf(d)}`).join('');
const parseAfter = (history, drops) => parse(pageOf(drops), { history });

test('no stored row would have been refused on the day it was published', () => {
  for (const date of new Set(HISTORY.map((d) => d.date))) {
    const day = HISTORY.filter((d) => d.date === date);
    const { drops, rejected } = parseAfter(HISTORY.filter((d) => d.date < date), day);
    assert.deepEqual(rejected, [], date);
    assert.deepEqual(drops, day);
  }
  // nor now, against the whole history
  assert.deepEqual(parseAfter(HISTORY, HISTORY), { drops: HISTORY, rejected: [] });
});

test('every row with a mistyped thousands digit would have been refused', () => {
  const dates = [...new Set(HISTORY.map((d) => d.date))];
  for (const d of HISTORY.filter((x) => x.date > dates[1])) {
    const typo = { ...d, to: d.to + 1000 };
    assert.equal(parseAfter(HISTORY.filter((x) => x.date < d.date), [typo]).drops.length, 0, pageOf([typo]));
  }
});

// The two models furthest along on 2026-12-08 are at 3469 and 3458.
const on8 = (from, to, sku = 'Black Max', date = '2026-12-08') => ({ date, sku, from, to });
const verdict = (d, history = HISTORY) => parseAfter(history, [d]).rejected[0]?.reason;

test('rows with implausible order numbers are refused, with the reason', () => {
  const high = 'order numbers too high: at most 4058xx was expected on 2026-12-08';
  assert.equal(verdict(on8(3284, 8396)), high);
  assert.equal(verdict(on8(8284, 8396)), high);
  assert.equal(verdict(on8(3284, 4059)), high);
  assert.equal(verdict(on8(3284, 4058)), undefined);
  assert.equal(verdict(on8(3284, 3283)), 'order numbers run backwards');
  assert.equal(verdict(on8(3284, 3284)), undefined);
  assert.equal(verdict(on8(1399, 3300)), 'order numbers too low: at least 1400xx was expected');
  assert.equal(verdict(on8(1400, 3300)), undefined);
  // a new model is held to the same limits
  assert.equal(verdict(on8(3469, 3700, 'Solar Flare Ultra')), undefined);
  assert.equal(verdict(on8(8469, 8700, 'Solar Flare Ultra')), high);
});

test('implausible rows do not vouch for each other, in any order', () => {
  const good = on8(3284, 3400);
  const page = [on8(3400, 4100), good, on8(3400, 4700, 'White Pro'), on8(4100, 4400, 'Rainbow Pro', '2026-12-09')];
  for (const drops of [page, page.toReversed()]) {
    const r = parseAfter(HISTORY, drops);
    assert.deepEqual(r.drops, [good]);
    assert.equal(r.rejected.length, 3);
  }
  // nor does one that got in make room for the next one
  const got = [...HISTORY, on8(3400, 4050)];
  assert.match(verdict(on8(4050, 4600, 'White Pro'), got), /at most 4069xx/);
});

test('a refused row stays refused when the line has moved on', () => {
  const later = [on8(3400, 4300, 'White Pro', '2027-02-01'), on8(3400, 4300, 'Black Pro', '2027-02-01')];
  assert.match(verdict(on8(3284, 4396), [...HISTORY, ...later]), /at most 4058xx/);
});

test('no true row would have been refused after a gap in fetching, however long', () => {
  const dates = [...new Set(HISTORY.map((d) => d.date))];
  for (const last of dates.slice(1)) {
    const later = HISTORY.filter((d) => d.date > last);
    assert.deepEqual(parseAfter(HISTORY.filter((d) => d.date <= last), later).rejected, [], last);
  }
  // the saved page, four months after the saved data
  const old = JSON.parse(fixture('data-2026-08-15.json')).drops;
  const { drops, rejected } = parse(fixture('dashboard-2026-12-25.html'), { history: old });
  assert.equal(drops.length, 88);
  assert.deepEqual(rejected, []);
});

const DAY = 86400000;
const plus = (date, days) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);
// Fetch a page of these rows after the given history.
const fetchOn = (date, history, drops) => {
  const { drops: got, rejected } = parse(pageOf(drops), { history, now: Date.parse(date) + DAY / 2 });
  return { rejected, history: mergeDrops(history, got).merged };
};

test('the limit grows with the days since the line was reached, by the date of the row', () => {
  // White Pro, the second model, reached 3458 on 2026-12-02; the clock is 70 days on
  const at = (date, to, history = HISTORY) => fetchOn('2027-02-10', history, [on8(3284, to, 'Black Max', date)]).rejected[0]?.reason;
  const high = (n, date) => `order numbers too high: at most ${n}xx was expected on ${date}`;
  assert.equal(at('2027-01-01', 4058), undefined); // 30 days: still 600
  assert.equal(at('2027-01-01', 4059), high(4058, '2027-01-01'));
  assert.equal(at('2027-02-10', 4858), undefined); // 70 days: 1400
  assert.equal(at('2027-02-10', 4859), high(4858, '2027-02-10'));
  assert.equal(at('2026-12-08', 4059), high(4058, '2026-12-08')); // an old row gains nothing from a late fetch
  // a wrong later date gains no more than the real gap: past today it is refused for the date
  assert.match(at('2027-02-11', 4059), /date in the future/);
  // rows that leave the line where it was do not start the days again
  const lite = on8(3397, 3440, 'Black Lite', '2027-02-08');
  assert.equal(at('2027-02-10', 4858, [...HISTORY, lite]), undefined);
  // nor does a row that is published again
  assert.equal(at('2027-02-10', 4858, [...HISTORY, on8(3400, 3458, 'White Pro', '2027-02-08')]), undefined);
  // nor does a model that only draws level with one that has long been there
  const level = [on8(3458, 3469, 'White Pro', '2027-02-08')];
  assert.equal(at('2027-02-10', 4800, [...HISTORY, ...level]), undefined);
  // once two models have moved on, they do
  const moved = [on8(3458, 3600, 'White Pro', '2027-02-08'), on8(3469, 3620, 'Clear Purple Pro', '2027-02-09')];
  assert.equal(at('2027-02-10', 4300, [...HISTORY, ...moved]), high(4200, '2027-02-10'));
});

test('no true row is refused when AYN starts again, one model a day, after a long silence', () => {
  const tops = new Map(HISTORY.map((d) => [d.sku, d.to]));
  const skus = [...tops.keys()];
  for (const silence of [30, 60, 90, 180]) {
    for (let first = 0; first < skus.length; first++) {
      let history = HISTORY;
      const page = [];
      const at = new Map(tops);
      for (let i = 0; i < 2 * skus.length; i++) {
        const date = plus('2026-12-04', silence + i);
        const sku = skus[(first + 5 * i) % skus.length];
        // The line climbs 20 a day all through the silence, and a model is up
        // to 290 behind it: as far as any has been.
        const to = Math.max(at.get(sku) + 1, 3458 + 20 * (silence + i) - ((i * 97) % 291));
        page.push({ date, sku, from: at.get(sku), to });
        at.set(sku, to);
        const r = fetchOn(date, history, page);
        assert.deepEqual(r.rejected, [], `${silence} days, ${date}`);
        history = r.history;
      }
    }
  }
});

test('a stored row is never judged again', () => {
  // After a long silence one fetch brings them all; from then on the line is
  // where the second one stands, and the third would be too far above it.
  const date = '2027-03-04';
  const page = [on8(3458, 4100, 'White Pro', date), on8(3469, 4150, 'Clear Purple Pro', date), on8(3284, 4900, 'Black Max', date)];
  const first = fetchOn(date, HISTORY, page);
  assert.deepEqual(first.rejected, []);
  assert.deepEqual(fetchOn(date, first.history, page), first);
  assert.equal(fetchOn(date, first.history, [on8(3284, 4901, 'Black Max', date)]).rejected.length, 1);
});

test('with too little history to judge, only backwards rows are refused', () => {
  const one = [{ date: '2026-12-04', sku: 'Black Max', from: 1200, to: 3284 }];
  assert.equal(verdict(on8(3284, 9000), one), undefined);
  assert.equal(verdict(on8(100, 3300), one), undefined);
  assert.equal(verdict(on8(3284, 9000), []), undefined);
  assert.equal(verdict(on8(3284, 3000), []), 'order numbers run backwards');
});

test('a known model is recognised in any case, word order and 512 spelling', () => {
  for (const [sku, names] of Object.entries({
    'Black Pro': ['black pro', 'Black PRO', 'Pro Black', 'PRO  black', 'Black-Pro', 'Pro (Black)'],
    'Clear Purple Max': ['Max Clear Purple', 'clear purple MAX', 'Clear-Purple Max'],
    'Black Max 512': [
      'Black Max (512GB)', 'Black Max（512GB）', 'Black Max 512GB', 'Black Max 512 gb', 'Black Max (512 GB)', 'Black Max（512G）',
      'Black Max512', 'Max 512 Black', 'Max (512) Black', 'black max[512]', '512GB Max Black', 'Black 512 Max',
    ],
    'White Lite': ['Lite White'], // not seen yet, but both words are known
  })) {
    for (const name of names) {
      const { drops } = parse(`<p>2026/12/8</p><p>AYN Thor ${name}: 3284xx--3300xx</p>`);
      assert.deepEqual(drops.map((d) => d.sku), [sku], name);
    }
  }
});

test('a new name keeps its brackets in pairs, and normalising it again changes nothing', () => {
  for (const [raw, sku] of [
    ['Titanium Max (512GB )', 'Titanium Max 512'],
    ['Titanium Max ( 512 GB )', 'Titanium Max 512'],
    ['Titanium Max [512]', 'Titanium Max 512'],
    ['Titanium Max (512GB version)', 'Titanium Max (512 version)'],
    ['Titanium Max (new) 512GB', 'Titanium Max (new) 512'],
    ['Titanium Max (512', 'Titanium Max (512'],
    ['Black Max (512GB )', 'Black Max 512'],
    ['Titanium Max ((512GB))', 'Titanium Max ((512))'],
  ]) {
    assert.equal(normaliseSku(raw), sku, raw);
    assert.equal(normaliseSku(sku), sku);
  }

  // Random names: what the page gives, stored, reads back as the same model.
  let seed = 20261225;
  const pick = (list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  const bits = ['512', '512', 'GB', 'gb', 'G', ' ', ' ', '(', ')', '[', ']', '-', 'Black', 'purple', 'Clear', 'Max', 'pro', 'Titanium', 'x', 'Thor', 'AYN'];
  let read = 0;
  for (let i = 0; i < 20000; i++) {
    const raw = Array.from({ length: 1 + (i % 9) }, () => pick(bits)).join('');
    const once = normaliseSku(raw);
    assert.equal(normaliseSku(once), once, raw);
    const [drop] = parse(`<p>2026/12/8</p><p>AYN Thor ${raw}: 3284xx--3300xx</p>`).drops;
    if (!drop) continue;
    read++;
    assert.deepEqual(parse(pageOf([drop])).drops, [drop], raw);
  }
  assert.ok(read > 5000, `${read} names read`);
});

test('a really new name stays a new model, and no stored name changes', () => {
  for (const name of ['Solar Flare Ultra', 'Black Ultra', 'Titanium Pro', 'Max', 'Purple Max', 'Black White Pro', 'Black Pro Pro']) {
    assert.equal(normaliseSku(name), name);
  }
  assert.equal(normaliseSku('Titanium Max (512GB)'), 'Titanium Max 512');
  for (const { sku } of HISTORY) assert.equal(normaliseSku(sku), sku);
  for (const color of COLORS) {
    for (const model of ['Lite', 'Base', 'Pro', 'Max', 'Max 512']) assert.equal(normaliseSku(`${color} ${model}`), `${color} ${model}`);
  }
});

// A good day, then the heading under test with one row below it.
const under = (heading, opts) =>
  parse(
    `<p>2026/12/4</p><p>AYN Thor Black Max: 3195xx--3284xx</p>
     <p><strong>${heading}</strong></p><p>AYN Thor Black Max: 3284xx--3300xx</p>`,
    opts,
  );

test('reads the usual ways to write a year-month-day heading', () => {
  for (const heading of [
    '2026/12/8', '2026/12/08', '2026.12.8', '2026-12-8', '2026. 12. 8.', '2026 / 12 / 8',
    '2026/</strong><strong>12/8', '**2026/12/8**', '2026/12/8 update', '2026/12/8 Updated.', '2026/12/8:', '2026/12/8,',
    '2026/12/8 (Tue)', '2026/12/8, Tuesday', '2026/12/8 - Wed - updated',
    '2026年12月8日', '２０２６／１２／８', '&#8203;2026&#x200B;/12/8\u200b', 'Read\nme</p><p>2026/12/8',
  ]) {
    const { drops, rejected } = under(heading);
    assert.deepEqual(drops.map((d) => d.date), ['2026-12-04', '2026-12-08'], heading);
    assert.deepEqual(rejected, [], heading);
  }
});

// Whatever the line means, the rows below it must not get the day before.
// Losing good rows below a harmless note is intended: a refused row is reported
// and can still be added, a wrong date stays for good.
test('any other line with a digit in it ends the day', () => {
  for (const line of [
    // dates with something else on the line
    'AYN Thor 2026/12/8', 'AYN Thor shipping 2026/12/8', 'Shipping update for 2026/12/8', 'Shipment update for Dec 8',
    'Update 2026/12/8', 'Orders placed in the week before 2026/12/8', '2026/12/1 preorders are delayed',
    '2026/12/8 AYN orders are paused until 10:30', '2026/12/8 AYN Thor orders are paused until 10:30',
    '2026/12/8-12/10', '2026/12/8 to 2026/12/10', '2026/12/8 (Batch 2)', '2026/12/8 AYN Thor and Odin 3 2026/12/10',
    '2026/12/8 shipped', '2026/12/8 shipping update', '2026/12/1 delayed', '2026/12/8th',
    '2026/12/1 preorders AYN Thor units ship soon', '2026/12/1 delayed: AYN orders', '2026/12/1 preorders AYN Thor',
    '2026/12/1 update: AYN orders are paused', '2026/12/1 orders\nAYN Thor will follow',
    // other ways to write a date
    '12–8–2026', 'Shipment list 9/1/26', '8<sup>th</sup> December', '更新Dec 8', 'Shipping Updates 12/8', '12/2026',
    '2026&#8203;12&#8203;8', 'Dec&shy;ember 8', 'Dec 8, 2026', '8 December', 'Déc 8', 'Tuesday 8th', '12/8', '12/8/2026',
    '12月8日', '2026 12 8', '20261208', '2026/12', '206/12/8', '26/12/8', '2O26/12/8', '2026/12/123', '2026//12/8',
    '2026/1 2/8', '2026_12_8', '2026&ndash;12&ndash;8', '2026/Dec/8',
    // a date on the same line as a row
    '12/8: AYN Thor White Pro: 3284xx--3300xx', 'Dec 8: AYN Thor White Pro: 3284xx--3300xx',
    'AYN Thor Black Max: 3284xx--3300\n2026/12/9', 'AYN Thor Black Max: 3284xx--3300xx (done)\n2026/12/9',
    'AYN Odin3 Max: 2054--2099\n2026/12/9', 'AYN Thor Black Max: 3284xx--3300xx\nDec 9',
    '2026/12/8 AYN Thor White Pro: 3284xx--3300 2026/12/9', 'AYN Thor 2026/12/8: 3284xx--3300xx',
    'AYN Thor shipping Dec 8: 3 models', 'AYN Thor shipping: 12/8', 'AYN Thor update: 20261208', 'AYN Odin shipping: 2026/12',
    'AYN Odin shipping: 2026-12', 'AYN Thor 2026 12 8: 3284xx--3300xx',
    'AYN Thor Dec 8: 3284xx--3300xx', 'AYN Thor 12-8: 3284xx--3300xx', 'AYN Thor Max 1TB: 3284xx--3300xx',
    'AYN Odin 12/8: 3284xx--3300xx', 'AYN Odin 3 Max: 3284xx--3300xx Dec 9', 'AYN Thor shipping: 1208',
    'AYN Thor2026: 3284xx--3300xx', 'AYN 2026.12.9: 3284xx--3300xx',
    'AYN orders are paused since Dec 8', '2026/12/8 <12/9>', '2026/12/8 updates', 'AYN Thor Max 5120: 3284xx--3300xx',
    'AYN Thor shipping: 2026-1208', 'AYN Odin Dec 8: 2026', 'AYN Odin3 Max: 2054--2099', 'AYN Thor Black Max: 3284xx--2026/12/9',
    'AYN Thor 12/8/2026: 3284xx--3300xx', 'AYN Thor Dec 8, 2026: 3284xx--3300xx', 'AYN Thor 12月8日: 3284xx--3300xx',
    'AYN Thor Black Max: 3284xx--3300xx 2026/12/9', '2026/12/1 AYN preorders are delayed',
    // characters that become digits, or hide some
    '2026/12/1²', '2026/12/1①', '2026/12/1*2', 'Dec ⑧',
    // notes that are no date at all
    'Batch 7', 'Batch 1-2', '3-5 days', '1-2 business days', 'Part 1/2', '24/7 support', 'Odin 3.5 Max',
    '© 2026 AYN', '2026', 'Batch ②',
  ]) {
    const { drops, rejected } = under(line);
    assert.deepEqual(drops.map((d) => d.date), ['2026-12-04'], line);
    const last = rejected.at(-1);
    assert.equal(last.line, 'AYN Thor Black Max: 3284xx--3300xx', line);
    assert.match(last.reason, /^after ".*", not a date heading we can read$/, line);
  }
});

test('lines without a digit, other products and mistyped rows do not end a day', () => {
  for (const [line, warnings] of [
    ['Shipping daily', 0], ['AYN Thor', 0], ['AYN Thor Max 512', 0],
    // other products, whatever their name
    ['AYN Odin 3 Portal Max 512 Black: 3211xx--3216xx', 0], ['AYN Pocket Max 1024: 3210xx--3252xx', 0],
    ['AYN Odin 3.5 Max [1TB]: 3210xx-- 3252xx', 0], ['AYN Loki (16+512): 3210xx--3252xx (restock)', 0],
    // Thor rows we can't read, refused alone
    ['AYN Thor White Pro: 3284xx--33xx', 1], ['AYN Thor White Pro: 3284xx--3300', 1],
    ['AYN Thor White Pro: 3284xx—3300xx', 1], ['AYN Thor White Pro: 3284xx~3300xx', 1],
    ['AYN Thor White Pro: 3284xx--3300xx.', 1], ['AYN Thor White Pro (512): 3284xx--3300xx (restock)', 1],
    ['AYN Thor White Pro 3284xx--3300xx', 1], ['Thor White Pro: 3284xx--3300xx', 1],
    ['AYN Thor White Pro: 3284xx--3300xx, 3310xx--3320xx', 1], ['AYN Thor White Pro: 3284xx--3300xx <- new', 1],
    ['AYN Thor Black/White Pro: 3284xx--3300xx', 1],
  ]) {
    const { drops, rejected } = parse(
      `<p>2026/12/8</p><p>${line}</p><p>AYN Thor Black Max: 3284xx--3300xx</p>`,
    );
    assert.equal(drops.length, 1, line);
    assert.deepEqual(rejected, warnings ? [{ line, reason: 'unreadable row' }] : [], line);
  }
});

test('a refused row names the line that ended the day; with no Thor row there is no warning', () => {
  const row = 'AYN Thor Black Max: 3284xx--3300xx';
  const { rejected } = parse(`<p>2026/12/8</p><p>Batch 1</p><p>Dec 9</p><p>${row}</p><p>© 2026 AYN Thor</p>`);
  assert.deepEqual(rejected, [
    { line: row, reason: 'after "Dec 9", not a date heading we can read' },
  ]);
  assert.deepEqual(parse('<p>Dec 8</p><p>AYN Odin3 Max: 3284xx--3300xx</p>').rejected, []);
});

test('random junk never moves a row to another day', () => {
  let seed = 20261208;
  const random = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  const pick = (list) => list[random(list.length)];
  const bits = [
    'Dec', 'th', '更新', '月', 'AYN Thor', 'AYN', 'Batch', 'xx', '8', '12', '26', '2026', '3284', '/', '-', '.', ':',
    '–', ' ', ' ', '\n', '&#8203;', '&shy;', '&ndash;', '<sup>', '<b>', '１２',
  ];
  // With a digit, and not starting with a year or like a row.
  const junk = () => {
    const s = Array.from({ length: 1 + random(8) }, () => pick(bits)).join('') + pick([' 8', '12/8', ' 26']);
    return /AYN|^\D*\d{4}/.test(s.replace(/<[^>]+>|&#8203;|&\w+;|\s/g, '')) ? `on 8 ${s}` : s;
  };
  let read = 0;
  for (let i = 0; i < 4000; i++) {
    let html = '';
    let date;
    const expected = [];
    for (let n = 0; n < 12; n++) {
      const kind = random(5);
      if (kind === 0) {
        const day = 1 + random(24);
        date = `2026-12-${String(day).padStart(2, '0')}`;
        html += `<p>2026${pick(['/', '.', '-'])}12${pick(['/', '.', '-'])}${day}${pick(['', ' update'])}</p>`;
      } else if (kind === 1) {
        date = undefined;
        html += `<p>${junk()}</p>`;
      } else if (kind === 2) {
        html += pick(['<p>&nbsp;</p>', '<p>Shipped</p>', '<p>AYN Odin3 Max: 3284xx--3300xx</p>']);
      } else {
        const from = 1000 + n;
        html += `<p>AYN Thor Black Max: ${from}xx--9000xx</p>`;
        if (date) expected.push({ date, sku: 'Black Max', from, to: 9000 });
      }
    }
    assert.deepEqual(parse(html).drops, expected, html);
    read += expected.length;
  }
  assert.ok(read > 1000);
});

test('impossible dates are rejected', () => {
  for (const heading of ['2026/13/45', '2026/2/30', '2026/0/8', '2026/12/0', '2027/2/29']) {
    const { drops, rejected } = under(heading, { now: Date.parse('2028-01-01') });
    assert.equal(drops.length, 1, heading);
    assert.equal(rejected[0].reason, `after "${heading}", impossible date`);
  }
  assert.equal(under('2028/2/29', { now: Date.parse('2028-03-01') }).drops.length, 2);
});

test('a date after today in China is rejected', () => {
  const lastMinute = { now: Date.parse('2026-12-08T15:59:59Z') }; // 23:59 on the 8th in China
  assert.equal(under('2026/12/8', lastMinute).drops.length, 2);
  assert.equal(under('2026/12/9', lastMinute).rejected[0].reason, 'after "2026/12/9", date in the future');
  assert.equal(under('2026/12/9', { now: Date.parse('2026-12-08T16:00:00Z') }).drops.length, 2);
});

test('a date before the stored history is rejected', () => {
  const january = { now: Date.parse('2027-01-05T12:00:00Z') };
  assert.equal(under('2027/1/5', january).drops.length, 2);
  assert.equal(
    under('2026/1/5', january).rejected[0].reason,
    'after "2026/1/5", date before our history starts (2026-06-15)',
  );
  assert.equal(under('2026/6/14').drops.length, 1);
  assert.equal(under('2026/6/15').rejected.length, 0);
  assert.equal(under('2026/6/14', { since: undefined }).drops.length, 2); // nothing stored yet
});

test('entities: out-of-range numbers do not throw, nothing is decoded twice', () => {
  assert.deepEqual(htmlToLines('a&#1114112;b&#x110000;c&#xD800;d&#99999999999999999999;'), [
    'a\ufffdb\ufffdc\ufffdd\ufffd',
  ]);
  assert.deepEqual(htmlToLines('&amp;lt; &#38;gt; &amp;#65;'), ['&lt; &gt; &#65;']);
  assert.deepEqual(htmlToLines('&lt;&GT;&quot;&amp;&#65;&#x1F600;&nbsp;z'), ['<>"&A\u{1F600} z']);
});

test('a raw newline inside a paragraph is only a space', () => {
  const { drops } = parse('<p>2026/12/8</p>\n<p>AYN Thor\nBlack Max:\r\n3284xx--&#10;3300xx</p>');
  assert.deepEqual(drops, [{ date: '2026-12-08', sku: 'Black Max', from: 3284, to: 3300 }]);
});

test('block tags start a new line, closed or not', () => {
  const rows = 'AYN Thor Black Max: 3284xx--3300xx<br/>AYN Thor White Pro: 3284xx--3300xx';
  for (const html of [`<p>2026/12/8<p>${rows}`, `<h2>2026/12/8</h2>${rows}`, `<div>2026/12/8<ul><li>${rows}</ul></div>`, `<dl><dt>2026/12/8<dd>${rows}</dl>`]) {
    assert.equal(parse(html).drops.length, 2, html);
  }
});

test('a day and its rows on one line are still told apart', () => {
  const day = [
    '2026/12/8',
    'AYN Thor Black Max: 3284xx--3300xx',
    'AYN Odin3 Black Max: 3284xx--3300xx',
    'AYN Thor White Pro: 3300xx--3310xx',
  ];
  for (const html of [
    `<p>${day.join('\n')}</p>`,
    `<pre>${day.join('\n')}</pre>`,
    `<table><tr>\n<td>${day.join('</td>\n<td>')}</td>\n</tr></table>`,
  ]) {
    const { drops, rejected } = parse(html);
    assert.deepEqual(drops, [
      { date: '2026-12-08', sku: 'Black Max', from: 3284, to: 3300 },
      { date: '2026-12-08', sku: 'White Pro', from: 3300, to: 3310 },
    ]);
    assert.deepEqual(rejected, []);
  }
});

test('text run together never makes a false model name', () => {
  const { drops } = parse(
    `<p>2026/12/8</p><p>AYN Thor White Pro sold out
     AYN Thor Black Max: 3284xx--3300xx</p><p>AYN Thor Black Pro and Thor Lite: 3300xx--3310xx</p>`,
  );
  assert.deepEqual(drops, [{ date: '2026-12-08', sku: 'Black Max', from: 3284, to: 3300 }]);
});

test('several days in one block are told apart by their line breaks, but not across cells', () => {
  const lines = [
    '2026/12/4', 'AYN Thor Black Max: 3284xx--3300xx', '2026/12/8', 'AYN Thor White Pro: 3300xx--3310xx',
  ];
  for (const html of [
    `<pre>${lines.join('\n')}</pre>`,
    `<div><span>${lines.join('</span>\r\n  <span>')}</span></div>`,
  ]) {
    assert.deepEqual(parse(html).drops.map((d) => `${d.date} ${d.sku}`), [
      '2026-12-04 Black Max', '2026-12-08 White Pro',
    ]);
  }
  // In a table the date may belong to the row before it.
  for (const cell of ['td', 'th']) {
    const cells = `<tr>\n<${cell}>${lines.join(`</${cell}>\n<${cell}>`)}</${cell}>\n</tr>`;
    const { drops, rejected } = parse(`<table>${cells}</table>`);
    assert.deepEqual(drops, []);
    assert.equal(rejected.length, 2);
  }
});

test('no input makes the parser hang', () => {
  const n = 50_000;
  for (const [name, html] of Object.entries({
    'numbers in a name': `<p>AYN Odin ${'512 '.repeat(n)}</p>`,
    'numbers in a Thor name': `<p>AYN Thor ${'512 '.repeat(n)}</p>`,
    'order numbers': `<p>AYN Odin: ${'3284xx - '.repeat(n)}</p>`,
    'words after a date': `<p>2026/12/8 ${'update '.repeat(n)}8</p>`,
    'weekdays after a date': `<p>2026/12/8 ${'mon'.repeat(n)}8</p>`,
    'spaces after a date': `<p>2026/12/8 ${'- '.repeat(n)}8</p>`,
    'product names': `<p>2026/12/8 ${'AYN Thor '.repeat(n)}8</p>`,
    'Thor on one line': `<p>${'Thor '.repeat(n)}</p>`,
    'stars': `<p>${'* '.repeat(n)}8</p>`,
    'line breaks after a row': `3284xx${'<b>\n'.repeat(n)}`,
    'open tags': '<a'.repeat(n),
    'open comments': '<!--'.repeat(n),
    'open scripts': '<script>'.repeat(n),
    'brackets in a Thor name': `<p>2026/12/8</p><p>AYN Thor ${'('.repeat(n)}512${')'.repeat(n)}: 3284xx--3300xx</p>`,
  })) {
    // vm can stop a regex that runs away.
    assert.doesNotThrow(() => runInNewContext('go()', { go: () => parse(html) }, { timeout: 5000 }), name);
  }
});

test('hidden text is not read', () => {
  const row = '<p>AYN Thor White Pro: 3300xx--3310xx</p>';
  for (const hidden of [
    '<!-- <strong>2026/12/8</strong> -->', '<template><p>2026/12/8</p></template>',
    '<!-- <script> --><!-- 2026/12/8 </script> -->', '<!--><!-- <p>2026/12/8</p> -->',
  ]) {
    assert.deepEqual(parse(`<p>2026/12/4</p>${hidden}${row}`).drops.map((d) => d.date), ['2026-12-04'], hidden);
  }
  assert.deepEqual(parse(`<p>2026/12/4</p><!--><p>2026/12/8</p><!-- x -->${row}`).drops.map((d) => d.date), ['2026-12-08']);
  assert.deepEqual(parse(`<p>2026/12/4</p><!-- <p>2026/12/8</p>${row}`).drops, []);
});

test('a "<" that starts no tag swallows nothing', () => {
  const { drops } = parse(
    `<p>2026/12/4</p><p>AYN Thor Black Max: 3284xx--3300xx <- new</p>
     <p>2026/12/8</p><p>AYN Thor White Pro: 3300xx--3310xx</p>`,
  );
  assert.deepEqual(drops, [{ date: '2026-12-08', sku: 'White Pro', from: 3300, to: 3310 }]);
});

test('Thor rows that cannot be read are reported', () => {
  for (const row of [
    'AYN Thor Black Max: 328xx--3300xx', 'AYN Thor Black Max 3284xx--3300xx',
    'AYN Thor Black Max: 3284--3300', 'Thor Black Max: 3284xx--3300xx',
  ]) {
    const { drops, rejected } = parse(`<p>2026/12/8</p><p>${row}</p>`);
    assert.deepEqual(drops, [], row);
    assert.deepEqual(rejected, [{ line: row, reason: 'unreadable row' }]);
  }
  assert.deepEqual(parse('<p>AYN Thor</p><p>AYN Thor Max 512</p>').rejected, []);
});
