// Print the hubbub alert for a failed update.yml run, as JSON. It reads what
// fetch.mjs reported and the outcome of the later steps. Rows are text from
// AYN's page: they only ever pass through files and JSON.stringify.
import { readFileSync } from 'node:fs';

const ROWS_SHOWN = 3;
const { FETCH, COMMIT, TESTS, INSTALL, DEPLOY, RUNNER_TEMP } = process.env;
const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;

// hubbub refuses a message over 4096 bytes, and a character can take four.
const clip = (s, max) => ([...s].length > max ? `${[...s].slice(0, max - 1).join('')}…` : s);

let report = {};
try {
  report = JSON.parse(readFileSync(`${RUNNER_TEMP}/update-report.json`, 'utf8'));
} catch {
  // nothing to report, or the fetch step crashed
}
const rows = report.rows ?? [];

let problem;
if (FETCH === 'failure') {
  problem = clip(report.problem ?? 'The fetch step crashed, so nothing was updated.', 200);
} else if (COMMIT === 'failure') {
  problem = 'The new data could not be committed and pushed, so the site still shows the old data.';
} else if (TESTS === 'failure') {
  problem = 'The new data is saved in the repo, but the tests failed, so it was not deployed and the site still shows the old data.';
} else if (INSTALL === 'failure' || DEPLOY === 'failure') {
  problem = 'The new data is saved in the repo, but it could not be deployed, so the site still shows the old data.';
} else if (rows.length === 0) {
  problem = 'The job failed before it could fetch anything.';
}

const parts = [];
if (problem) {
  parts.push(problem);
  if (rows.length) parts.push("AYN's dashboard has rows that could not be used and were left out:");
} else {
  const where = DEPLOY === 'success' ? 'saved and on the site' : 'saved';
  const what = rows.length === 1 ? 'This row' : 'These rows';
  const were = rows.length === 1 ? 'it was' : 'they were';
  parts.push(
    `The update worked: every good row is ${where}. ${what} on AYN's dashboard could not be used, so ${were} left out:`,
  );
}
for (const { line, reason } of rows.slice(0, ROWS_SHOWN)) {
  parts.push(`${clip(line, 120)}\nWhy: ${clip(reason, 120)}`);
}
if (rows.length > ROWS_SHOWN) parts.push(`and ${rows.length - ROWS_SHOWN} more`);
if (!problem) {
  const listed = rows.length === 1 ? 'it once it is' : 'them once they are';
  parts.push(`Later runs stay quiet about ${listed} listed in scripts/refused-rows.json.`);
}
parts.push(
  "AYN's page: https://www.ayntec.com/pages/shipment-dashboard\n" +
    `This run: ${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
);

let title = 'ayn-thor-tracker update failed';
if (!problem) title = `AYN's data has ${rows.length === 1 ? 'a bad Thor row' : `${rows.length} bad Thor rows`}`;
console.log(JSON.stringify({ title, message: parts.join('\n\n'), priority: 'high' }));
