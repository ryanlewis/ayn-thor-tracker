// Parsing for AYN's shipment dashboard (https://www.ayntec.com/pages/shipment-dashboard).
// The page body is a flat sequence of paragraphs: a bold date heading (YYYY/M/D,
// zero-padded or not) followed by entry lines like
//   "AYN Thor White Max（512）: 2580xx--2627xx"
// Full-width punctuation, &nbsp; and duplicate lines appear inconsistently in
// the wild, so everything is normalised to plain ASCII text before matching.

const FULLWIDTH = new Map([
  ['（', '('],
  ['）', ')'],
  ['：', ':'],
  ['－', '-'],
  ['　', ' '],
]);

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
  /<\/?(?:br|p|div|h[1-6]|ul|ol|li|dl|dt|dd|table|tr|section|article|header|footer|main|nav|form|hr|blockquote)\b[^>]*>/gi;

// Where one row ends and the next one follows on the same line.
const ROW_END_RE = /(?<=\d\s?xx) (?=AYN )/i;

export function htmlToLines(html) {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(BLOCK_TAG_RE, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .flatMap((l) =>
      decodeEntities(l)
        .replace(/\p{Cf}/gu, '') // zero-width characters
        .replace(/[（）：－　]/g, (ch) => FULLWIDTH.get(ch))
        .replace(/\s+/g, ' ')
        .trim()
        .split(ROW_END_RE),
    )
    .filter(Boolean);
}

// A good heading: year first, then "/", ".", "-" or 年月日 between the numbers.
const HEADING_RE =
  /^(\d{4})\s*[/.\-年]\s*(\d{1,2})\s*[/.\-月]\s*(\d{1,2})(?!\d)[日号]?[^\p{L}\d]*(.*)$/u;
// Words that may stand next to the date in a heading.
const HEADING_WORDS_RE =
  /\b(?:AYN|Thor|latest|updated?|ship(?:ped|ping|ments?)|dates?|on|for|(?:mon|tue|tues|wed|wednes|thu|thurs|fri|sat|satur|sun)(?:day)?)\b|(?<=\d|^)(?:st|nd|rd|th)\b/gi;
const PRODUCT_ROW_RE = /^AYN [^:]+: *\d/i;

// A full numeric date in any order, however it is punctuated: "2026 12 8".
const FULL_DATE_RE =
  /(?<!\d)(?:\d{4}(?:[^\p{L}\d]{1,5}|年)\d{1,2}(?:[^\p{L}\d]{1,5}|月)\d{1,2}|\d{2,3}[/.-]\d{1,2}[/.-]\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|20\d{6})(?!\d)/u;
const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
// A month next to a day number: "Dec 8", "8th of December", "12月8日".
const MONTH_DAY_RE = new RegExp(
  `(?<!\\p{L})${MONTH}[^\\p{L}\\d]{0,3}(?:the )?\\d{1,2}(?!\\d)` +
    `|(?<!\\d)\\d{1,2}(?:st|nd|rd|th)?[^\\p{L}\\d]{0,3}(?:of )?${MONTH}(?!\\p{L})` +
    '|\\d\\s*月\\s*\\d',
  'iu',
);
const NUMBER_PAIR_RE = /(?<!\d)\d{1,4}\s*[/.-]\s*\d{1,2}(?!\d)/;

const hasDate = (s) => FULL_DATE_RE.test(s) || MONTH_DAY_RE.test(s);
const withoutHeadingWords = (s) => s.replace(HEADING_WORDS_RE, '');
// "12/8" is a date only with nothing else on the line: "Batch 1-2" is a note.
const isBarePair = (s) => NUMBER_PAIR_RE.test(s) && !/\p{L}/u.test(withoutHeadingWords(s));

const ENTRY_RE = /^AYN Thor ([^:]+?)\s*:\s*(\d{4})xx\s*-{1,2}\s*(\d{4})xx$/i;
// A line about the Thor with an order number in it, readable or not.
const THOR_ROW_RE = /^(?=.*\b(?:AYN)?Thor\b).*(?:\d{4}|\d\s*x)/i;

const CHINA_OFFSET_MS = 8 * 3600 * 1000;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// Read a line as a date heading: { date, rest } when it is good, null when it
// has no date in it. Any other line with a date is a { problem } and ends the
// day: a row left out can still be added later, a wrongly dated one stays.
function readHeading(line, { now, since }) {
  // Any named entity still here ("&ndash;") counts as punctuation.
  const text = line.normalize('NFKC').replace(/&[a-z]+;|[*]/gi, ' ').trim();
  const [, y, mo, d, rest] = HEADING_RE.exec(text) ?? [];
  if (!y) return hasDate(text) || isBarePair(text) ? { problem: 'unreadable date' } : null;
  const isRow = PRODUCT_ROW_RE.test(rest) && !hasDate(rest);
  if (!isRow && /[\p{L}\d]/u.test(withoutHeadingWords(rest))) return { problem: 'unreadable date' };
  const date = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  if (isoDay(Date.UTC(y, mo - 1, d)) !== date) return { problem: 'impossible date' };
  if (date > isoDay(now + CHINA_OFFSET_MS)) return { problem: 'date in the future' };
  if (date < since) return { problem: `date before our history starts (${since})` };
  return { date, rest };
}

// "White Max (512)" / "White Max(512)" -> "White Max 512"; unknown names pass
// through untouched — new SKUs are data, not errors.
export function normaliseSku(raw) {
  return raw.replace(/\(\s*512\s*\)/, ' 512').replace(/\s+/g, ' ').trim();
}

// `now` (ms) and `since` (YYYY-MM-DD, the first stored date) bound the dates we
// believe: merged drops are never removed, so a mistyped year would stay for
// good. Dates we refuse, and Thor rows we cannot read or date, come back in
// `rejected`.
export function parseDrops(lines, { now, since }) {
  const drops = [];
  const rejected = [];
  let date;
  let undated = 'no date above it'; // why there is no date
  for (const line of lines) {
    const heading = readHeading(line, { now, since });
    if (heading) {
      date = heading.date;
      if (heading.problem) {
        undated = `under ${heading.problem} "${line}"`;
        rejected.push({ line, reason: heading.problem });
        continue;
      }
    }
    const row = heading?.rest ?? line;
    const e = ENTRY_RE.exec(row);
    if (e && date) {
      drops.push({ date, sku: normaliseSku(e[1]), from: Number(e[2]), to: Number(e[3]) });
    } else if (THOR_ROW_RE.test(row)) {
      rejected.push({ line: row, reason: date ? 'unreadable row' : undated });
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
