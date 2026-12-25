// Parsing for AYN's shipment dashboard (https://www.ayntec.com/pages/shipment-dashboard).
// The page body is a flat sequence of paragraphs: a bold date heading (YYYY/M/D,
// zero-padded or not) followed by entry lines like
//   "AYN Thor White Max（512）: 2580xx--2627xx"
// Full-width punctuation, &nbsp; and duplicate lines appear inconsistently in
// the wild, so everything is normalised to plain ASCII text before matching.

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

const HIDDEN_RE =
  /<!--(?:-?>|[\s\S]*?(?:-->|$))|<(script|style|template)\b[\s\S]*?<\/\1>/gi;
// A row, then a source line that starts with a date: there is no telling a
// heading from a remark about the row without that line break.
const NEXT_DAY_RE = /(?<=\dxx)(?:\s|<\/?[a-z][^>]*>)+(?=\d{4}[/.\-年])/gi;
// Every row starts with "AYN", but one after a date stays with the date.
const NEXT_ROW_RE = / (?=AYN )(?<!^\W*\d{4}[^a-z]*)/i;

export function htmlToLines(html) {
  return html
    .replace(HIDDEN_RE, ' ')
    .replace(NEXT_DAY_RE, (gap) => (gap.includes('\n') ? '<br>' : gap))
    .replace(/\s+/g, ' ')
    .replace(BLOCK_TAG_RE, '\n')
    .replace(/<\/?[a-z!][^>]*>/gi, ' ')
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
const HEADING_RE = /^(\d{4})\s*[/.\-年]\s*(\d{1,2})\s*[/.\-月]\s*(\d{1,2})(?!\d)\s*日?\s*(.*)$/;
// A row for a product on the page: a name, then one or two order numbers, well
// typed or not. A Thor name may hold no number but 512, as "Dec 8" is no model:
// add a new one here. Other names take up to three digits.
const PRODUCT_ROW_RE =
  /^AYN (?:Thor|Odin)(?:(?!\b(?:AYN|Thor)\b)[a-z ()[\]-]|(?<!\d)(?:512|(?<!^AYN Thor[^:]*)\d{1,3})(?!\d))*: *(?:\d{3,5}x*|\d+x+)(?:[ \-–—]+(?:\d{3,5}x*|\d+x+))?[ \-–—]*$/i;
const ENTRY_RE = /^AYN Thor (.+?)\s*:\s*(\d{4})xx\s*-{1,2}\s*(\d{4})xx$/i;
// A line that seems to give Thor order numbers: reported when it is not read.
const THOR_ROW_RE = /\b(?:AYN)?Thor\b.*(?:: *\d|\d\s*x|\d{4} *-+ *\d{4})/i;

const CHINA_OFFSET_MS = 8 * 3600 * 1000;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// What a line does to the current day: { date, rest } sets it, { problem } ends
// it, null leaves it. We accept only the headings and rows we know; any other
// line with a digit may be a date. A row refused for that can still be added
// later, but a wrongly dated one stays.
function readDay(line, { now, since }) {
  if (PRODUCT_ROW_RE.test(line) || !/\p{N}/u.test(line)) return null;
  const [, y, mo, d, rest] = HEADING_RE.exec(line.replace(/^[* ]+|[* ]+$/g, '')) ?? [];
  // After the date: nothing, one word ("update") or a row.
  if (!y || !(/^(?:\(?\p{L}+\)?)?[.:]?$/u.test(rest) || PRODUCT_ROW_RE.test(rest))) {
    return { problem: 'not a date heading we can read' };
  }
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
  let undated = 'no date above it'; // why there is no date
  for (const line of lines) {
    const day = readDay(line, { now, since });
    if (day) {
      date = day.date;
      undated = day.problem && `after "${line}", ${day.problem}`;
    }
    const row = day?.rest ?? line;
    const e = ENTRY_RE.exec(row);
    if (e && date) {
      drops.push({ date, sku: normaliseSku(e[1]), from: Number(e[2]), to: Number(e[3]) });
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
