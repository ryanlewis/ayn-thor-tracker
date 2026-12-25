#!/usr/bin/env node
// Fetch AYN's shipment dashboard, parse the drops, merge into public/data.json.
// Exit codes: 0 ok, 1 fetch/network error, 2 parsed zero drops (page shape
// changed?). data.json is left untouched on any non-zero exit so the site
// keeps serving the last good history. Thor rows we cannot read or date are
// left out, each with a GitHub Actions warning. refused-rows.json lists the ones
// now on the page, so that update.yml alerts about each only once.
import { readFileSync, writeFileSync } from 'node:fs';
import { htmlToLines, parseDrops, mergeDrops, serialiseData } from './parse.mjs';

const PAGE_URL = 'https://www.ayntec.com/pages/shipment-dashboard';
const DATA_PATH = new URL('../public/data.json', import.meta.url);
const REFUSED_PATH = new URL('./refused-rows.json', import.meta.url);
const UA = 'ayn-thor-tracker (+https://github.com/ryanlewis/ayn-thor-tracker; once-daily shipment check)';
const TIMEOUT_MS = 30_000; // whole request, body included
const WARNING_MAX = 300;
const ROW_KEY_MAX = 300;

// The message holds text from AYN's page: escaped as the Actions docs say, so
// it cannot start another workflow command.
export function warningLine(message) {
  const text = [...message].slice(0, WARNING_MAX).join('');
  return `::warning::${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`;
}

// The refused rows, each once. A row is known by its own text, not by the reason:
// that quotes the line above it, which can change.
function uniqueRows(rejected) {
  const rows = new Map();
  for (const { line, reason } of rejected) {
    const key = [...line].slice(0, ROW_KEY_MAX).join('');
    if (!rows.has(key)) rows.set(key, { line: key, reason });
  }
  return [...rows.values()];
}

// The rows already alerted about. A broken list must not hold back good rows.
function readSeen(path) {
  try {
    return new Set(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return new Set();
  }
}

// One whole update. Returns the exit code; the options are for the tests.
export async function update({
  fetchPage = fetch,
  dataPath = DATA_PATH,
  refusedPath = REFUSED_PATH,
  reportPath, // where to leave what alert.mjs should say, if anything
  now = Date.now(),
  timeoutMs = TIMEOUT_MS,
} = {}) {
  const report = (problem, rows) => {
    if (reportPath) writeFileSync(reportPath, JSON.stringify({ problem, rows }));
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
  const { drops, rejected } = parseDrops(htmlToLines(html), { now, since });
  for (const { line, reason } of rejected) {
    console.log(warningLine(`Thor row not published: ${line} (${reason})`));
  }
  const refused = uniqueRows(rejected);
  if (drops.length === 0) {
    console.error('parsed zero drops — page format may have changed; keeping last good data.json');
    report("No Thor row on AYN's dashboard could be used, so nothing was updated. The page may have changed.", refused);
    return 2;
  }

  const { merged, added } = mergeDrops(stored.drops, drops);
  console.log(
    `parsed ${drops.length} drops across ${new Set(drops.map((d) => d.sku)).size} SKUs; ${added} new`,
  );
  writeFileSync(dataPath, serialiseData(new Date(now).toISOString(), merged));

  const seen = readSeen(refusedPath);
  const unseen = refused.filter((r) => !seen.has(r.line));
  if (unseen.length > 0) report(undefined, unseen);
  writeFileSync(refusedPath, `${JSON.stringify(refused.map((r) => r.line), null, 2)}\n`);
  return 0;
}

if (import.meta.main) {
  const temp = process.env.RUNNER_TEMP; // set by GitHub Actions
  process.exit(await update({ reportPath: temp && `${temp}/update-report.json` }));
}
