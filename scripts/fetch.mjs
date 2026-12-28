#!/usr/bin/env node
// Fetch AYN's shipment dashboard, parse the drops, merge into public/data.json.
// Exit codes: 0 ok, 1 fetch/network error, 2 parsed zero drops (page shape
// changed?). data.json is left untouched on any non-zero exit so the site
// keeps serving the last good history. Thor rows we cannot read, date or
// believe are left out, each with a GitHub Actions warning. refused-rows.json
// lists the ones update.yml has alerted about, so that each alerts only once.
import { readFileSync, writeFileSync } from 'node:fs';
import { htmlToLines, parseDrops, mergeDrops, serialiseData } from './parse.mjs';

const PAGE_URL = 'https://www.ayntec.com/pages/shipment-dashboard';
const DATA_PATH = new URL('../public/data.json', import.meta.url);
const REFUSED_PATH = new URL('./refused-rows.json', import.meta.url);
const UA = 'ayn-thor-tracker (+https://github.com/ryanlewis/ayn-thor-tracker; twice-daily shipment check)';
const TIMEOUT_MS = 30_000; // whole request, body included
const WARNING_MAX = 300;
const ROW_KEY_MAX = 300;

// The message holds text from AYN's page: escaped as the Actions docs say, so
// it cannot start another workflow command.
export function warningLine(message) {
  const text = [...message].slice(0, WARNING_MAX).join('');
  return `::warning::${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`;
}

// A refused row is known by its own text, not by the reason: that quotes the
// line above it, which can change. Capped, as the list is stored.
const rowKey = (line) => [...line].slice(0, ROW_KEY_MAX).join('');

// How often each row was already alerted about. A broken list must not hold back
// good rows.
function readSeen(path) {
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(path, 'utf8'))));
  } catch {
    return new Map();
  }
}

// Sort the refused rows out against the list. The same text can be a row of two
// days, so rows are counted. New ones are at the end: AYN adds to the bottom.
function compareWithSeen(rejected, seen) {
  const now = Map.groupBy(rejected, ({ line }) => rowKey(line));
  const still = new Map(); // the list, without what left the page
  const unseen = [];
  for (const [key, rows] of now) {
    const known = Math.min(seen.get(key), rows.length) || 0;
    if (known > 0) still.set(key, known);
    unseen.push(...rows.slice(known).map(({ reason }) => ({ line: key, reason })));
  }
  return { still, unseen, now: new Map([...now].map(([key, rows]) => [key, rows.length])) };
}

const writeList = (path, counts) =>
  writeFileSync(path, `${JSON.stringify(Object.fromEntries(counts), null, 2)}\n`);

// One whole update. Returns the exit code; the options are for the tests.
export async function update({
  fetchPage = fetch,
  dataPath = DATA_PATH,
  refusedPath = REFUSED_PATH,
  tempDir, // where to leave files for the later steps of update.yml, if any
  now = Date.now(),
  timeoutMs = TIMEOUT_MS,
} = {}) {
  const report = (problem, rows) => {
    if (tempDir) writeFileSync(`${tempDir}/update-report.json`, JSON.stringify({ problem, rows }));
  };
  let html;
  try {
    const res = await fetchPage(PAGE_URL, {
      headers: { 'User-Agent': UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    html = await res.text();
  } catch (err) {
    console.error(`fetch failed: ${err.message}`);
    report(`AYN's dashboard could not be fetched (${err.message}), so nothing was updated.`, []);
    return 1;
  }

  const stored = JSON.parse(readFileSync(dataPath, 'utf8'));
  const since = stored.drops.map((d) => d.date).sort()[0];
  const { drops, rejected } = parseDrops(htmlToLines(html), { now, since, history: stored.drops });
  for (const { line, reason } of rejected) {
    console.log(warningLine(`Thor row not published: ${line} (${reason})`));
  }
  if (drops.length === 0) {
    console.error('parsed zero drops — page format may have changed; keeping last good data.json');
    report("No Thor row on AYN's dashboard could be used, so nothing was updated. The page may have changed.", rejected);
    return 2;
  }

  const { merged, added } = mergeDrops(stored.drops, drops);
  console.log(
    `parsed ${drops.length} drops across ${new Set(drops.map((d) => d.sku)).size} SKUs; ${added} new`,
  );
  writeFileSync(dataPath, serialiseData(new Date(now).toISOString(), merged));

  // New rows go on the list only once the alert is out, so none is missed.
  const { still, unseen, now: onPage } = compareWithSeen(rejected, readSeen(refusedPath));
  writeList(refusedPath, still);
  if (unseen.length > 0) {
    report(undefined, unseen);
    if (tempDir) writeList(`${tempDir}/refused-rows.new.json`, onPage);
  }
  return 0;
}

// GitHub Actions sets RUNNER_TEMP.
if (import.meta.main) process.exit(await update({ tempDir: process.env.RUNNER_TEMP }));
