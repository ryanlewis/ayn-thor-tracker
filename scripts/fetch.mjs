#!/usr/bin/env node
// Fetch AYN's shipment dashboard, parse the drops, merge into public/data.json.
// Exit codes: 0 ok, 1 fetch/network error, 2 parsed zero drops (page shape
// changed?). data.json is left untouched on any non-zero exit so the site
// keeps serving the last good history. Dates we refuse, and Thor rows we
// cannot read or date, are left out, each with a GitHub Actions warning.
import { readFileSync, writeFileSync } from 'node:fs';
import { htmlToLines, parseDrops, mergeDrops, serialiseData } from './parse.mjs';

const PAGE_URL = 'https://www.ayntec.com/pages/shipment-dashboard';
const DATA_PATH = new URL('../public/data.json', import.meta.url);
const UA = 'ayn-thor-tracker (+https://github.com/ryanlewis/ayn-thor-tracker; once-daily shipment check)';
const TIMEOUT_MS = 30_000; // whole request, body included
const WARNING_MAX = 300;

// The message holds text from AYN's page: escaped as the Actions docs say, so
// it cannot start another workflow command.
export function warningLine(message) {
  const text = [...message].slice(0, WARNING_MAX).join('');
  return `::warning::${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`;
}

// One whole update. Returns the exit code; the options are for the tests.
export async function update({
  fetchPage = fetch,
  dataPath = DATA_PATH,
  now = Date.now(),
  timeoutMs = TIMEOUT_MS,
} = {}) {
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
    return 1;
  }

  const stored = JSON.parse(readFileSync(dataPath, 'utf8'));
  const since = stored.drops.map((d) => d.date).sort()[0];
  const { drops, rejected } = parseDrops(htmlToLines(html), { now, since });
  for (const { line, reason } of rejected) {
    console.log(warningLine(`Not published, ${reason}: ${line}`));
  }
  if (drops.length === 0) {
    console.error('parsed zero drops — page format may have changed; keeping last good data.json');
    return 2;
  }

  const { merged, added } = mergeDrops(stored.drops, drops);
  console.log(
    `parsed ${drops.length} drops across ${new Set(drops.map((d) => d.sku)).size} SKUs; ${added} new`,
  );
  writeFileSync(dataPath, serialiseData(new Date(now).toISOString(), merged));
  return 0;
}

if (import.meta.main) process.exit(await update());
