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
  /<\/?(?:br|p|div|h[1-6]|ul|ol|li|table|tr|section|article|header|footer|main|nav|form|hr|blockquote)\b[^>]*>/gi;

// Where one row ends and the next row or date follows on the same line.
const ROW_END_RE = /(?<=\d\s?xx) (?=AYN |\d{4}[/.\-年])/i;

export function htmlToLines(html) {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(BLOCK_TAG_RE, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .flatMap((l) =>
      decodeEntities(l)
        .replace(/[（）：－　]/g, (ch) => FULLWIDTH.get(ch))
        .replace(/\s+/g, ' ')
        .trim()
        .split(ROW_END_RE),
    )
    .filter(Boolean);
}

// Year first, then "/", ".", "-" or 年月日 between the numbers, then any text.
const HEADING_RE = /^(\d{4})\s*[/.\-年]\s*(\d{1,2})\s*[/.\-月]\s*(\d{1,2})(?!\d)\s*日?\s*(.*)$/;
const MONTH_RE =
  /(?<![a-z])(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])/gi;
const PRODUCT_RE = /\bAYN (?:Thor|Odin).*/i;

// Words left once a date is taken out: few in a heading, many in a sentence.
const otherWords = (s) =>
  s.replace(MONTH_RE, '').replace(/\d(?:st|nd|rd|th)\b|[年月日]/gi, '').match(/\p{L}+/gu)?.length ?? 0;

// Any other short text that may be meant as a date: a 20xx year, "12/8", "Dec 8".
function looksLikeDate(line) {
  const s = line.replace(PRODUCT_RE, '');
  const date = /(?<!\d)20\d\d|(?<!\d)\d{1,2}\s*[/.\-月]\s*\d{1,2}(?!\d)/.test(s);
  return (date || (/\d/.test(s) && s.search(MONTH_RE) >= 0)) && otherWords(s) <= 2;
}

const ENTRY_RE = /^AYN Thor ([^:]+?)\s*:\s*(\d{4})xx\s*-{1,2}\s*(\d{4})xx$/i;
// A line about the Thor with an order number in it, readable or not.
const THOR_ROW_RE = /^(?=.*\b(?:AYN)?Thor\b).*(?:\d{4}|\d\s*x)/i;

const CHINA_OFFSET_MS = 8 * 3600 * 1000;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// Read a line as a date heading. Returns null when it is not one, { date, rest }
// when it is good, and { problem } when its rows cannot be dated.
function readHeading(line, { now, since }) {
  const text = line.normalize('NFKC').replace(/[*]/g, '').trim();
  const m = HEADING_RE.exec(text);
  if (!m) return looksLikeDate(text) ? { problem: 'unreadable date' } : null;
  const [, y, mo, d, rest] = m;
  // Between the date and any row, one word is fine ("update"). More may be a
  // second date ("2026/12/8-12/10") or a sentence about some other day.
  const extra = rest.replace(PRODUCT_RE, '');
  if (/\d/.test(extra) || otherWords(extra) > 1) return { problem: 'unreadable date' };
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
// good. Thor rows we cannot read or date come back in `rejected`.
export function parseDrops(lines, { now, since }) {
  const drops = [];
  const rejected = [];
  let date;
  let problem = 'no date above it';
  for (const line of lines) {
    let row = line;
    const heading = readHeading(line, { now, since });
    if (heading) {
      date = heading.date;
      problem = heading.problem && `${heading.problem} "${line}"`;
      row = heading.rest ?? line;
    }
    const e = ENTRY_RE.exec(row);
    if (e && date) {
      drops.push({ date, sku: normaliseSku(e[1]), from: Number(e[2]), to: Number(e[3]) });
    } else if (THOR_ROW_RE.test(row)) {
      rejected.push({ row, reason: problem ?? 'unreadable row' });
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
