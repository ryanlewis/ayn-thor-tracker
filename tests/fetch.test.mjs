// The update script end to end, with a stubbed fetch and a temporary data file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { update, warningLine } from '../scripts/fetch.mjs';
import { serialiseData } from '../scripts/parse.mjs';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const STORED = [
  { date: '2026-06-15', sku: 'Black Max', from: 2125, to: 2202 },
  { date: '2026-12-04', sku: 'Black Max', from: 3195, to: 3284 },
];
const GOOD = '<p>2026/12/8</p><p>AYN Thor Black Max: 3284xx--3300xx</p>';
const BAD = '<p>2026/1/5</p><p>AYN Thor Black Max: 3300xx--3310xx</p>';

// Run one update against a page body or a fetch stub.
async function run(t, page, { data = serialiseData('2026-12-24T07:23:00.000Z', STORED), seen = '{}\n', ...opts } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'thor-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const dataPath = join(dir, 'data.json');
  writeFileSync(dataPath, data);
  const refusedPath = join(dir, 'refused-rows.json');
  writeFileSync(refusedPath, seen);
  const out = [];
  const err = [];
  const log = t.mock.method(console, 'log', (s) => out.push(s));
  const error = t.mock.method(console, 'error', (s) => err.push(s));
  try {
    const fetchPage = typeof page === 'string' ? async () => new Response(page) : page;
    const code = await update({ fetchPage, dataPath, refusedPath, tempDir: dir, now: NOW, ...opts });
    const list = readFileSync(refusedPath, 'utf8');
    // The list of refused rows changes only along with the data.
    if (code !== 0) assert.equal(list, seen);
    return { code, out, err, dir, list, before: data, after: readFileSync(dataPath, 'utf8') };
  } catch (thrown) {
    return { thrown, before: data, after: readFileSync(dataPath, 'utf8') };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

test('good rows are merged and written, bad ones only warned about', async (t) => {
  const r = await run(t, BAD + GOOD);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, [
    '::warning::Thor row not published: AYN Thor Black Max: 3300xx--3310xx (after "2026/1/5", date before our history starts (2026-06-15))',
    'parsed 1 drops across 1 SKUs; 1 new',
  ]);
  assert.equal(
    r.after,
    serialiseData('2026-12-25T12:00:00.000Z', [
      ...STORED,
      { date: '2026-12-08', sku: 'Black Max', from: 3284, to: 3300 },
    ]),
  );
});

test('the list loses rows that left the page, gains none, and heals itself', async (t) => {
  const line = 'AYN Thor Black Max: 3300xx--3310xx';
  const list = (n) => `{\n  "${line}": ${n}\n}\n`;
  assert.equal((await run(t, GOOD, { seen: list(1) })).list, '{}\n');
  assert.equal((await run(t, BAD + BAD + GOOD, { seen: list(3) })).list, list(2));
  assert.equal((await run(t, BAD + BAD + GOOD, { seen: list(1) })).list, list(1));
  // new rows are left for update.yml to add once the alert is out
  for (const seen of ['{}', '', '{"a":', '5', 'null', `["${line}"]`, list('"x"')]) {
    const r = await run(t, BAD + GOOD, { seen });
    assert.equal(r.code, 0);
    assert.equal(r.list, '{}\n');
    assert.deepEqual(JSON.parse(readFileSync(join(r.dir, 'refused-rows.new.json'), 'utf8')), { [line]: 1 });
  }
});

test('no good rows: exit 2, warnings printed, data.json untouched', async (t) => {
  for (const [page, warnings] of [['<p>Sold out</p>', 0], ['', 0], [BAD, 1]]) {
    const r = await run(t, page);
    assert.equal(r.code, 2);
    assert.equal(r.out.length, warnings);
    assert.match(r.err[0], /^parsed zero drops/);
    assert.equal(r.after, r.before);
  }
});

test('fetch errors: exit 1, data.json untouched', async (t) => {
  const cutOff = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(GOOD));
      c.error(new Error('cut off'));
    },
  });
  for (const [page, message] of [
    [async () => { throw new Error('no network'); }, 'fetch failed: no network'],
    [async () => new Response(GOOD, { status: 503 }), 'fetch failed: HTTP 503'],
    [async () => new Response(cutOff), 'fetch failed: cut off'],
  ]) {
    const r = await run(t, page);
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, [message]);
    assert.equal(r.after, r.before);
  }
});

test('a server that stops answering, before or during the body, times out', { timeout: 10_000 }, async (t) => {
  for (const start of [() => {}, (res) => res.write(GOOD)]) {
    const server = createServer((_, res) => start(res));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const local = `http://127.0.0.1:${server.address().port}/`;
    const r = await run(t, (_url, init) => fetch(local, init), { timeoutMs: 200 });
    assert.equal(r.code, 1);
    assert.match(r.err[0], /^fetch failed: .*timeout/);
    assert.equal(r.after, r.before);
  }
});

test('by default the request gives up within a minute', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  await run(t, GOOD);
  const [ms] = timeout.mock.calls[0].arguments;
  assert.ok(ms >= 10_000 && ms <= 60_000, `${ms} ms`);
});

test('a broken data.json is an error and is left as it is', async (t) => {
  const r = await run(t, GOOD, { data: '{"drops": [' });
  assert.ok(r.thrown instanceof SyntaxError);
  assert.equal(r.after, r.before);
});

test('text from the page cannot start a workflow command', async (t) => {
  assert.equal(warningLine('50%\r\n::error::x%0A'), '::warning::50%25%0D%0A::error::x%250A');
  assert.equal(warningLine('\u{1F600}'.repeat(400)), `::warning::${'\u{1F600}'.repeat(300)}`);

  const r = await run(t, `${GOOD}<p>AYN Thor 1234xx&#10;::error::x&#13;%0A::set-env::${'y'.repeat(9999)}</p>`);
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 2);
  assert.match(r.out[0], /^::warning::Thor row not published: AYN Thor 1234xx ::error::x %250A::set-env::y+$/);
  assert.ok(r.out[0].length < 400);

  // The line that ended the day may be long: the row still shows.
  const long = await run(t, `${GOOD}<p>Dec 9 ${'y'.repeat(999)}</p><p>AYN Thor White Pro: 3300xx--3310xx</p>`);
  assert.match(long.out[0], /AYN Thor White Pro: 3300xx--3310xx/);
});

test('run as a script, the exit code reaches the shell', () => {
  // The stub always fails, so this can neither reach AYN nor write data.json.
  const stub = 'data:text/javascript,globalThis.fetch=async()=>{throw new Error("stubbed")}';
  const script = new URL('../scripts/fetch.mjs', import.meta.url).pathname;
  assert.throws(
    () => execFileSync(process.execPath, ['--import', stub, script], {
      encoding: 'utf8', stdio: 'pipe', env: { ...process.env, RUNNER_TEMP: '' },
    }),
    (e) => e.status === 1 && e.stderr === 'fetch failed: stubbed\n',
  );
});
