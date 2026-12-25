import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('every stored drop passes the date checks', () => {
  const stored = JSON.parse(
    readFileSync(new URL('../public/data.json', import.meta.url), 'utf8'),
  );
  const html = stored.drops
    .map((d) => `<p>${d.date.replaceAll('-', '/')}</p><p>AYN Thor ${d.sku}: ${d.from}xx--${d.to}xx</p>`)
    .join('');
  const { drops, rejected } = parse(html, {
    now: Date.parse(stored.updated),
    since: stored.drops[0].date,
  });
  assert.ok(drops.length >= 276);
  assert.deepEqual(drops, stored.drops);
  assert.deepEqual(rejected, []);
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
    '2026/</strong><strong>12/8', '**2026/12/8**', '2026/12/8 update', '2026/12/8:',
    '2026/12/8 (Tue)', '2026/12/8 shipping update', '2026/12/8 AYN Thor', '2026/12/8th', '2026年12月8号',
    '2026年12月8日', '２０２６／１２／８',
  ]) {
    const { drops, rejected } = under(heading);
    assert.deepEqual(drops.map((d) => d.date), ['2026-12-04', '2026-12-08'], heading);
    assert.deepEqual(rejected, [], heading);
  }
});

test('a line with a date that is not a good heading ends the day', () => {
  for (const heading of [
    // a full numeric date, wherever it is on the line
    '12/8/2026', '2026 12 8', '20261208', '2026/12/123', '206/12/8', '26/12/8', '2026–12–8', '2026//12/8',
    '2026&ndash;12&ndash;8',
    '2026/12/8-12/10', '2026/12/8 to 2026/12/10', '2026/12/8 (Batch 2)', '2026/12/1 preorders are delayed',
    '2026/12/1 AYN orders are delayed', 'AYN Thor 2026/12/8', 'AYN Thor shipping 2026/12/8',
    'Shipping update for 2026/12/8', 'Orders placed in the week before 2026/12/8 are packed',
    'AYN Thor Black Max: 3284xx--3300 2026/12/9', 'AYN Thor Black Max: 3284xx--3300xx 2026/12/9',
    'AYN Odin3 Max: 2054--2099 2026/12/9',
    '2026/12/8 AYN Thor White Pro: 3284xx--3300 2026/12/9',
    'Orders placed before 12/8/2026', 'Orders placed before 26/12/8',
    // a month name next to a day number
    'Dec 8, 2026', '8 December', 'Shipment update for Dec 8', 'Shipped on the 8th of December', '2026/Dec/8',
    'Dec 8: AYN Thor White Pro: 3284xx--3300xx', '发货 12月8日',
    // a bare pair of numbers
    '12/8', '2026/12', '12.8 update', 'Shipped on Tuesday 12/8', 'AYN Thor 12/8th',
  ]) {
    const { drops, rejected } = under(heading);
    assert.deepEqual(drops.map((d) => d.date), ['2026-12-04'], heading);
    assert.deepEqual(rejected, [
      { line: heading, reason: 'unreadable date' },
      { line: 'AYN Thor Black Max: 3284xx--3300xx', reason: `under unreadable date "${heading}"` },
    ]);
  }
});

test('a line that ends the day is reported even with no Thor row below it', () => {
  const { rejected } = parse('<p>Dec 8</p><p>AYN Odin3 Max: 3284xx--3300xx</p>');
  assert.deepEqual(rejected, [{ line: 'Dec 8', reason: 'unreadable date' }]);
});

test('the next good heading ends a rejected day', () => {
  const { drops } = parse(
    '<p>Dec 8</p><p>AYN Thor Black Max: 3284xx--3300xx</p><p>2026/12/9</p><p>AYN Thor Black Max: 3300xx--3310xx</p>',
  );
  assert.deepEqual(drops, [{ date: '2026-12-09', sku: 'Black Max', from: 3300, to: 3310 }]);
});

test('notes and other products do not end a day', () => {
  for (const text of [
    'Batch 7', 'Batch 1-2', '3-5 days', '1-2 business days', 'Part 1/2', '24/7 support', 'Odin 3.5 Max',
    '© 2026 AYN', '2026', 'Updated 10:30', 'Please allow 3-5 days for tracking', 'Orders may ship in 2 parcels',
    'Dec orders 1', 'AYN Odin 3.5 Max Maroon: 2054xx--2099xx', 'AYN Odin 3 Max: 2054--2099',
  ]) {
    const { drops, rejected } = parse(
      `<p>2026/12/8</p><p>${text}</p><p>AYN Thor Black Max: 3284xx--3300xx</p>`,
    );
    assert.equal(drops.length, 1, text);
    assert.deepEqual(rejected, [], text);
  }
});

test('impossible dates are rejected', () => {
  for (const heading of ['2026/13/45', '2026/2/30', '2026/0/8', '2026/12/0', '2027/2/29']) {
    const { drops, rejected } = under(heading, { now: Date.parse('2028-01-01') });
    assert.equal(drops.length, 1, heading);
    assert.equal(rejected[0].reason, 'impossible date');
  }
  assert.equal(under('2028/2/29', { now: Date.parse('2028-03-01') }).drops.length, 2);
});

test('a date after today in China is rejected', () => {
  const lastMinute = { now: Date.parse('2026-12-08T15:59:59Z') }; // 23:59 on the 8th in China
  assert.equal(under('2026/12/8', lastMinute).drops.length, 2);
  assert.equal(under('2026/12/9', lastMinute).rejected[0].reason, 'date in the future');
  assert.equal(under('2026/12/9', { now: Date.parse('2026-12-08T16:00:00Z') }).drops.length, 2);
});

test('a date before the stored history is rejected', () => {
  const january = { now: Date.parse('2027-01-05T12:00:00Z') };
  assert.equal(under('2027/1/5', january).drops.length, 2);
  assert.equal(
    under('2026/1/5', january).rejected[0].reason,
    'date before our history starts (2026-06-15)',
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

test('invisible characters are dropped', () => {
  const { drops, rejected } = parse(
    '<p>&#8203;2026&#x200B;/12/8\u200b</p><p>\u2060AYN Thor Bl&#173;ack Max: 3284xx--3300xx&#xFEFF;</p>',
  );
  assert.deepEqual(drops, [{ date: '2026-12-08', sku: 'Black Max', from: 3284, to: 3300 }]);
  assert.deepEqual(rejected, []);
});

test('text run together never makes a false model name', () => {
  const { drops, rejected } = parse(
    '<p>2026/12/8</p><p>AYN Thor Black Pro: soon AYN Thor White Pro: 3300xx--3310xx</p>',
  );
  assert.deepEqual(drops, []);
  assert.equal(rejected[0].reason, 'unreadable row');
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
