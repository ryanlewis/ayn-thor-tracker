// Parsing for AYN's shipment dashboard (https://www.ayntec.com/pages/shipment-dashboard).
// The page body is a flat sequence of paragraphs: a bold date heading (YYYY/M/D,
// zero-padded or not) followed by entry lines like
//   "AYN Thor White Max（512）: 2580xx--2627xx"
// Full-width punctuation, &nbsp; and duplicate lines appear inconsistently in
// the wild, so everything is normalised to plain ASCII text before matching.
import { COLORS, DAY } from '../public/lib.js';

const NAMED = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"' };

// One pass, so "&amp;lt;" is the text "&lt;" and is not decoded again. A number
// that is no character becomes U+FFFD, as in a browser.
function decodeEntities(s) {
  return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(nbsp|amp|lt|gt|quot));/gi, (_, dec, hex, name) => {
    if (name) return NAMED[name.toLowerCase()];
    const n = dec ? Number(dec) : parseInt(hex, 16);
    return n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? '\ufffd' : String.fromCodePoint(n);
  });
}

// Tags that start a new line on the page. A raw newline does not: in HTML it
// is only a space.
const BLOCK_TAG_RE =
  /<\/?(?:br|p|div|h[1-6]|ul|ol|li|dl|dt|dd|table|tr|section|article|header|footer|main|nav|form|hr|blockquote)\b[^<>]*>/gi;

const HIDDEN_RE =
  /<!--(?:-?>|[\s\S]*?(?:-->|$))|<(script|style|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi;
// A row, then a source line that starts with a date: there is no telling a
// heading from a remark about the row without that line break. In a table there
// is no telling at all, so not across cells.
const NEXT_DAY_RE = /(?<=\dxx)(?:\s|<\/?(?!t[dh]\b)[a-z][^<>]*>)+(?=\d{4}[/.\-年])/gi;
// Every row starts with "AYN", but the first one after a date stays with it.
const NEXT_ROW_RE = / (?=AYN )(?<!^\W*\d{4}(?:(?!\bAYN\b).)*)/i;

export function htmlToLines(html) {
  return html
    .replace(HIDDEN_RE, ' ')
    .replace(NEXT_DAY_RE, (gap) => (gap.includes('\n') ? '<br>' : gap))
    .replace(/\s+/g, ' ')
    .replace(BLOCK_TAG_RE, '\n')
    .replace(/<\/?[a-z!][^<>]*>/gi, ' ')
    .split('\n')
    .flatMap((l) =>
      decodeEntities(l)
        .replace(/\p{No}/gu, ' $& ') // "1²" must not become "12"
        .normalize('NFKC') // full-width punctuation and digits
        .replace(/\p{Cf}/gu, '') // zero-width characters
        .replace(/\s+/g, ' ')
        .trim()
        .split(NEXT_ROW_RE),
    )
    .filter(Boolean);
}

// A date heading: year, month, day with "/", ".", "-" or 年月日, then the rest.
const HEADING_RE =
  /^(\d{4})\s*[/.\-年]\s*(\d{1,2})\s*[/.\-月]\s*(\d{1,2})(?!\d)[日号]?[^\p{L}\p{N}]*(.*)$/u;
// The only words that may follow the date: any other may make it a sentence.
const HEADING_WORDS_RE =
  /^(?:(?:updated?|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?)[^\p{L}\p{N}]*)*$/iu;
// Digits that are no date: order numbers, "3284xx" or "3284xx--3300", and the
// 512 of a model name. Any digit left over may be one.
const NO_DATE_RE = /\d{2,5}xx(?: *[-–—~]+ *\d{4})?|512/gi;
const ROW_RE = /^AYN [^:/]+: *\d{4}xx *-{1,2} *\d{4}xx/i;
// The name of another product may hold any number.
const OTHER_NAME_RE = /^AYN (?!Thor)[a-z][^:]*/i;
const mayHoldDate = (s) =>
  /\p{N}/u.test((ROW_RE.test(s) ? s.replace(OTHER_NAME_RE, '') : s).replace(NO_DATE_RE, ''));
const ENTRY_RE =
  /^AYN Thor ((?:(?!\b(?:AYN|Thor)\b)[a-z ()[\]-]|512)+?) ?: *(\d{4})xx *-{1,2} *(\d{4})xx$/i;
// A line that seems to give Thor order numbers: reported when it is not read.
const THOR_ROW_RE = /^(?:(?!\b(?:AYN)?Thor\b).)*\b(?:AYN)?Thor\b.*?(?:: *\d|\d *x|\d{4} *-+ *\d{4})/i;

const CHINA_OFFSET_MS = 8 * 3600 * 1000;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
// Short enough that the words after a quoted line still fit in the alert.
const quote = (s) => `"${[...s].length > 60 ? `${[...s].slice(0, 59).join('')}…` : s}"`;

// What a line does to the current day: { date, rest } sets it, { problem } ends
// it, null leaves it. We accept only the headings we know, and any other line
// that may hold a date ends the day. A row refused for that can still be added
// later, but a wrongly dated one stays.
function readDay(line, { now, since }) {
  if (!mayHoldDate(line)) return null;
  const [, y, mo, d, rest] = HEADING_RE.exec(line.replace(/^[* ]+|[* ]+$/g, '')) ?? [];
  if (!y || !(HEADING_WORDS_RE.test(rest) || (ROW_RE.test(rest) && !mayHoldDate(rest)))) {
    return { problem: 'not a date heading we can read' };
  }
  const date = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  if (isoDay(Date.UTC(y, mo - 1, d)) !== date) return { problem: 'impossible date' };
  if (date > isoDay(now + CHINA_OFFSET_MS)) return { problem: 'date in the future' };
  if (date < since) return { problem: `date before our history starts (${since})` };
  return { date, rest };
}

// AYN's own names, found by their words: "Pro black" is "Black Pro".
const MODELS = ['Lite', 'Base', 'Pro', 'Max'];
const nameKey = (name) => name.toLowerCase().match(/512|[a-z]+/g)?.sort().join(' ');
const KNOWN_NAMES = new Map(
  COLORS.flatMap((c) => MODELS.flatMap((m) => [`${c} ${m}`, `${c} ${m} 512`])).map((n) => [nameKey(n), n]),
);

// "White Max (512)" / "white max 512GB" -> "White Max 512"; unknown names pass
// through — new SKUs are data, not errors. Doing it twice changes nothing more:
// a stored name must read back as itself. Hence nested brackets stay.
export function normaliseSku(raw) {
  const name = raw
    .replace(/\s+/g, ' ')
    .replace(/512(?: ?GB?(?![a-z]))*( ?[)\]])?(?: ?GB?(?![a-z]))*/gi, '512$1')
    .replace(/(?:\( ?512 ?\)|\[ ?512 ?\])(?! ?[)\]])/g, ' 512 ')
    .replace(/\s+/g, ' ')
    .trim();
  return KNOWN_NAMES.get(nameKey(name)) ?? name;
}

// How many blocks a row may lie beyond what the history shows. The line has
// never risen by more than 235 in a day, or 409 in 30 days. A mistyped thousands
// digit adds 1000 to a number that has been up to 290 behind the line.
const HEADROOM = 600;
// Once the line is over 30 days old, this many for each day of its age. Over a
// month or more it has risen by up to 13 a day.
const HEADROOM_PER_DAY = 20;

// Why a row's order numbers cannot be right, if so. A `to` that is too high
// would stay as the model's frontier for good. The line is where the second
// model stood on the row's date: one wrong row cannot move that, and a refused
// row does not become plausible while it stays on the page. Its age counts from
// the day that model got there, not from the newest row: when AYN starts again
// after a long silence, the first row must not lock out the other models. Only
// stored rows count, so rows of one fetch cannot vouch for each other.
function implausible({ date, sku, from, to }, history) {
  // A stored row is on the site: refusing it now would only raise a false alert.
  if (history.some((d) => d.date === date && d.sku === sku && d.from === from && d.to === to)) return undefined;
  if (to < from) return 'order numbers run backwards';
  const tops = new Map(); // the row that took each model furthest
  for (const d of history) {
    if (d.date <= date && !(tops.get(d.sku)?.to >= d.to)) tops.set(d.sku, d);
  }
  // Of two models level with each other, the one that got there first is the line.
  const line = [...tops.values()].sort((a, b) => b.to - a.to || b.date.localeCompare(a.date))[1];
  if (!line) return undefined; // too little to judge by
  const age = (Date.parse(date) - Date.parse(line.date)) / DAY;
  const highest = line.to + Math.max(HEADROOM, HEADROOM_PER_DAY * age);
  if (to > highest) return `order numbers too high: at most ${highest}xx was expected on ${date}`;
  const lowest = Math.min(...history.map((d) => d.from)) - HEADROOM;
  if (from < lowest) return `order numbers too low: at least ${lowest}xx was expected`;
  return undefined;
}

// `now` (ms) and `since` (YYYY-MM-DD, the first stored date) bound the dates we
// believe: merged drops are never removed, so a mistyped year would stay for
// good. `history`, the stored drops, bounds the order numbers likewise. Thor rows
// we cannot read, date or believe come back in `rejected`.
export function parseDrops(lines, { now, since, history = [] }) {
  const drops = [];
  const rejected = [];
  let date;
  let undated = 'no date above it'; // why there is no date
  for (const line of lines) {
    const day = readDay(line, { now, since });
    if (day) {
      date = day.date;
      undated = day.problem && `after ${quote(line)}, ${day.problem}`;
    }
    const row = day?.rest ?? line;
    const e = ENTRY_RE.exec(row);
    if (e && date) {
      const drop = { date, sku: normaliseSku(e[1]), from: Number(e[2]), to: Number(e[3]) };
      const reason = implausible(drop, history);
      if (reason) rejected.push({ line: row, reason });
      else drops.push(drop);
    } else if (THOR_ROW_RE.test(row)) {
      rejected.push({ line: row, reason: date || day ? 'unreadable row' : undated });
    }
  }
  return { drops, rejected };
}

// Union incoming drops into the stored history, deduped on the full tuple.
// The live page trims its own history, so stored drops are never removed.
export function mergeDrops(existing, incoming) {
  const key = (d) => `${d.date}|${d.sku}|${d.from}|${d.to}`;
  const map = new Map(existing.map((d) => [key(d), d]));
  let added = 0;
  for (const d of incoming) {
    if (!map.has(key(d))) {
      map.set(key(d), d);
      added += 1;
    }
  }
  const merged = [...map.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || a.sku.localeCompare(b.sku) || a.from - b.from,
  );
  return { merged, added };
}

// Serialise with one drop per line so data.json diffs read as a changelog.
export function serialiseData(updated, drops) {
  const body = drops.map((d) => '  ' + JSON.stringify(d)).join(',\n');
  return `{\n"updated": ${JSON.stringify(updated)},\n"drops": [\n${body}\n]\n}\n`;
}
