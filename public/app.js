// ayn-thor-tracker frontend. No framework, hand-rolled SVG.
// Reads data.json ({updated, drops:[{date,sku,from,to}]}) and renders the
// pack chart, the viewer's marker + ETA, and a frontier sparkline.
// All derived-data math lives in lib.js, shared with the node test suite.

import {
  frontiers, seriesFor, allDates, computeEta, chartScale, COLORS, splitSku,
  humanizeDays, lastMove, dropLog, packPace, quietSince, DAY,
} from './lib.js';

const STALE_HOURS = 60; // tolerates one missed twice-daily cron run
const LS_KEY = 'ayn-thor-tracker';
const NO_DATA = "couldn't load the shipping data — please try again later.";

const $ = (sel) => document.querySelector(sel);
// Everything from data.json goes through esc() on its way into innerHTML, dates
// and numbers too: safe as text and inside a quoted attribute.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const slug = (s) => s.toLowerCase().replace(/\s+/g, '-');
const fmtDate = (d) => d.toISOString().slice(0, 10);
const shortSku = (s) => s.replace('Clear Purple', 'CP');

// ---------- rendering ----------

// Charts are drawn at the width they have on a phone, so that text keeps its
// size, and at 460 and scaled up on anything wider.
const chartWidth = () => Math.max(240, Math.min(460, $('#chart-wrap').clientWidth));

// There is room for 17 characters beside a bar. A longer name runs on over more
// lines rather than being cut: what sets two models apart can be anywhere in it.
const labelLines = (label) => label.match(/\S.{0,16}(?!\S)|\S{1,17}/gu) ?? [];

function renderChart(drops, sel) {
  const packs = [...frontiers(drops)].sort((a, b) => b[1] - a[1]);

  const W = chartWidth();
  const labelW = 128;
  const labelGap = W < 460 ? 7 : 10; // "rainbow max 512 *" only just fits on a phone
  const rightPad = 48;
  const barH = 12;
  const lineH = 13;
  let y = sel ? 30 : 14;
  const bars = packs.map(([sku, f], i) => {
    const mine = sel && sku === sel.sku;
    const lines = labelLines(shortSku(sku).toLowerCase() + (mine ? ' *' : ''));
    const extra = Math.max(0, lines.length - 2) * lineH; // two lines fit in the usual 26
    const bar = { f, lines, mine, first: i === 0, y: y + extra / 2 };
    y += 26 + extra;
    return bar;
  });
  const axisY = y + 6;
  const H = axisY + 26;

  const { lo, hi, step, x } = chartScale(packs.map(([, f]) => f), sel?.block, { W, labelW, rightPad });
  let ticks = '';
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
    ticks += `<line x1="${x(v)}" y1="${axisY}" x2="${x(v)}" y2="${axisY + 4}" stroke="var(--rule-strong)"/>
      <text x="${x(v)}" y="${axisY + 17}" text-anchor="middle" font-size="10" fill="var(--fg-2)">${v}xx</text>`;
  }

  let rows = '';
  for (const { f, lines, mine, first, y } of bars) {
    const fill = mine ? 'var(--fg)' : first ? 'var(--fg-2)' : 'var(--fg-3)';
    const labelFill = mine ? 'var(--fg)' : 'var(--fg-2)';
    const label = lines.map((line, i) => `<text x="${labelW - labelGap}" y="${y + barH - 2 + (i - (lines.length - 1) / 2) * lineH}" text-anchor="end" font-size="11" fill="${labelFill}">${esc(line)}</text>`);
    rows += `${label.join('')}
      <rect x="${x(lo)}" y="${y}" width="${Math.max(1, x(f) - x(lo))}" height="${barH}" fill="${fill}"/>
      <text x="${x(f) + 6}" y="${y + barH - 2}" font-size="11" fill="var(--fg-1)">${esc(f)}</text>`;
  }

  let marker = '';
  if (sel) {
    const mx = x(sel.block);
    const anchor = mx > W - 90 ? 'end' : 'middle';
    const line = (y1, y2) => `<line x1="${mx}" y1="${y1}" x2="${mx}" y2="${y2}" stroke="var(--fg)" stroke-width="1" stroke-dasharray="5 4"/>`;
    // The line stops short of any frontier number in its way.
    let from = 16;
    for (const { f, y } of bars) {
      const left = x(f) + 6;
      if (mx < left - 3 || mx > left + String(f).length * 7 + 3) continue;
      if (y - 3 > from) marker += line(from, y - 3);
      from = y + barH + 3;
    }
    marker += `${line(from, axisY)}
      <text x="${anchor === 'end' ? mx - 6 : mx}" y="11" text-anchor="${anchor}" font-size="11" fill="var(--fg)">you: ${sel.block}xx</text>`;
  }

  const said = `how far each model has shipped, furthest first: ${packs.map(([sku, f]) => `${sku.toLowerCase()} ${f}xx`).join(', ')}.`
    + (sel ? ` your order is ${sel.block}xx.` : '');
  $('#chart-wrap').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(said)}">
    <line x1="${labelW}" y1="${axisY}" x2="${W - rightPad + 20}" y2="${axisY}" stroke="var(--rule)"/>
    ${ticks}${rows}${marker}</svg>`;
}

function renderSpark(drops, sku) {
  const series = seriesFor(drops, sku);
  if (series.length < 2) {
    $('#spark-section').hidden = true;
    return;
  }
  const dates = allDates(drops);
  const t0 = new Date(series[0].date).getTime();
  const t1 = new Date(dates[dates.length - 1]).getTime();
  const f0 = series[0].frontier;
  const f1 = series[series.length - 1].frontier;

  const W = chartWidth();
  const H = 96;
  const padL = 4;
  const padR = 52;
  const top = 10;
  const base = H - 22;
  const x = (t) => padL + ((t - t0) / Math.max(1, t1 - t0)) * (W - padL - padR);
  const y = (f) => base - ((f - f0) / Math.max(1, f1 - f0)) * (base - top);

  let path = `M ${x(t0)} ${y(f0)}`;
  for (let i = 1; i < series.length; i++) {
    const t = new Date(series[i].date).getTime();
    path += ` H ${x(t)} V ${y(series[i].frontier)}`;
  }
  path += ` H ${x(t1)}`;

  $('#spark-title').textContent = `${sku.toLowerCase()} over time`;
  const reached = series.slice(1).find((p) => p.frontier === f1).date;
  const said = `${sku.toLowerCase()} went from ${f0}xx on ${series[0].date} to ${f1}xx on ${reached}. latest drop for any model: ${dates[dates.length - 1]}.`;
  $('#spark-wrap').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(said)}">
    <line x1="${padL}" y1="${base}" x2="${W - padR + 40}" y2="${base}" stroke="var(--rule)"/>
    <path d="${path}" fill="none" stroke="var(--fg)" stroke-width="1.5"/>
    <text x="${x(t1) + 6}" y="${y(f1) + 4}" font-size="11" fill="var(--fg-1)">${esc(f1)}</text>
    <text x="${padL}" y="${base + 15}" font-size="10" fill="var(--fg-2)">${esc(series[0].date)}</text>
    <text x="${W - padR + 40}" y="${base + 15}" text-anchor="end" font-size="10" fill="var(--fg-2)">${esc(dates[dates.length - 1])}</text>
  </svg>`;
  $('#spark-section').hidden = false;
}

function renderEta(drops, sel) {
  const box = $('#eta');
  if (!sel) {
    box.hidden = true;
    return;
  }
  const r = computeEta(drops, sel.sku, sel.block);
  const name = sel.sku.toLowerCase();
  const caveat = $('#eta-caveat');
  caveat.hidden = true;

  if (r.kind === 'no-data') {
    $('#eta-headline').textContent = 'not enough data';
    $('#eta-detail').textContent = `${name} has not moved past its first drop (${r.frontier}xx) yet, and one drop isn't enough to work out a pace — check back after the next one.`;
  } else if (r.kind === 'passed') {
    $('#eta-headline').textContent = 'shipped (or imminent)';
    $('#eta-detail').textContent = `the ${name} frontier (${r.frontier}xx) has passed your block ${sel.block}xx. if nothing has arrived, check your order status with ayn.`;
  } else {
    const rel = humanizeDays((r.mid.getTime() - Date.now()) / DAY);
    $('#eta-headline').innerHTML =
      `~${fmtDate(r.mid)} <span class="rel">${rel === 'today' ? 'any day now' : `${esc(rel)} away`}</span>` +
      `<span class="range">window: ${fmtDate(r.opt)} → ${fmtDate(r.cons)}</span>`;
    const mv = lastMove(drops, sel.sku);
    const quiet = quietSince(drops, data.updated);
    const since = Math.floor((Date.now() - new Date(mv.date).getTime()) / DAY);
    $('#eta-detail').textContent =
      `${name} frontier: ${r.frontier}xx · you: ${sel.block}xx · ${r.remaining} blocks to go\n` +
      `rate: ~${r.rActive.toFixed(1)} blocks/day active · ~${r.rOverall.toFixed(1)} overall\n` +
      `last ${name} drop: ${mv.date} (+${mv.gain}) · ${since < 1 ? 'today' : `${humanizeDays(since)} ago`}` +
      (quiet ? `\nlast drop for any model: ${quiet} — this estimate moves back a day for each quiet day` : '');
    if (r.packMax >= sel.block) {
      caveat.textContent = `the pack leader (${r.packMax}xx) is already past your number — waiting on the ${name} sweep`;
      caveat.hidden = false;
    } else if (sel.block > r.packMax + 250) {
      caveat.textContent = 'long extrapolation — the further out, the rougher the guess';
      caveat.hidden = false;
    }
  }
  box.hidden = false;
}

function renderLog(drops, sel) {
  const log = dropLog(drops, 4);
  if (!log.length) {
    $('#log-section').hidden = true;
    return;
  }
  let rows = '';
  for (const day of log) {
    day.items.forEach((it, i) => {
      const mine = sel && it.sku === sel.sku;
      rows += `<tr class="${i === 0 ? 'log__day' : ''}${mine ? ' log__mine' : ''}">
        <td class="log__date">${i === 0 ? esc(day.date) : ''}</td>
        <td class="log__model">${esc(shortSku(it.sku)).toLowerCase()}${mine ? ' *' : ''}</td>
        <td class="log__range">${esc(it.from)}xx → ${esc(it.to)}xx</td>
        <td class="log__gain">+${esc(it.gain)}</td></tr>`;
    });
  }
  const pace = packPace(drops);
  const quiet = quietSince(drops, data.updated);
  $('#pace-line').textContent = pace
    ? `sweep pace, all models: ~${Math.round(pace.recent)} blocks/day ${quiet ? `up to ${quiet}, nothing since` : 'lately'} · ~${Math.round(pace.overall)} long-run`
    : '';
  const head = ['date', 'model', 'order numbers', 'gain'].map((h) => `<th scope="col"><span class="sr-only">${h}</span></th>`);
  $('#log-wrap').innerHTML = `<table class="log" aria-label="latest drops"><thead><tr>${head.join('')}</tr></thead><tbody>${rows}</tbody></table>`;
  $('#log-section').hidden = false;
}

function renderMeta(data) {
  const dates = allDates(data.drops);
  const fetched = new Date(data.updated);
  $('#meta-line').textContent =
    `last drop: ${dates[dates.length - 1]} · last fetched: ${fetched.toISOString().slice(0, 16).replace('T', ' ')} utc`;
  const staleHours = (Date.now() - fetched.getTime()) / 3600000;
  if (staleHours > STALE_HOURS) {
    showBanner(`data last fetched ${Math.floor(staleHours / 24)}d ago — the updater may be stuck; frontiers may have moved since.`);
  }
}

function showBanner(msg) {
  $('#stale').textContent = `# ${msg}`;
  $('#stale').hidden = false;
  announce(msg);
}

// Has a screen reader say something. The element is on the page from the start:
// text that arrives together with its live region is often not spoken. Messages
// from one go are said together, as a second would cut off the first.
let saying = [];
function announce(msg) {
  saying.push(msg);
  $('#announce').textContent = saying.join('\n');
  setTimeout(() => { saying = []; });
}

// ---------- state + form ----------

function readState(skus) {
  const bySlug = new Map(skus.map((s) => [slug(s), s]));
  const q = new URLSearchParams(location.search);
  const stored = (() => {
    try { return JSON.parse(localStorage.getItem(LS_KEY)) ?? {}; } catch { return {}; }
  })();
  const block = Number(q.get('block') ?? stored.block);
  const sku = bySlug.get(q.get('sku') ?? stored.sku);
  return Number.isInteger(block) && block >= 1000 && block <= 9999 && sku ? { block, sku } : null;
}

function writeState(sel) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify({ block: sel.block, sku: slug(sel.sku) }));
  } catch {
    // Storage blocked or full. The URL still carries the order; an older one
    // left in storage would come back on the next visit.
    try { localStorage.removeItem(LS_KEY); } catch { /* blocked */ }
  }
  const q = new URLSearchParams();
  q.set('block', sel.block);
  q.set('sku', slug(sel.sku));
  history.replaceState(null, '', `?${q}`);
}

// ---------- picker (mirrors AYN's order page: model × color) ----------

const SWATCH = new Map([
  ['Black', 'swatch--black'],
  ['White', 'swatch--white'],
  ['Rainbow', 'swatch--rainbow'],
  ['Clear Purple', 'swatch--clear-purple'],
]);
const MODEL_ORDER = ['Lite', 'Base', 'Pro', 'Max', 'Max 512'];
const MODEL_LABELS = new Map([
  ['Lite', 'lite 8+128gb'],
  ['Base', 'base 8+128gb'],
  ['Pro', 'pro 12+256gb'],
  ['Max', 'max 16+1tb'],
  ['Max 512', 'max 16+512gb'],
]);

// ---------- before the data: the form must behave while it loads ----------

const orderInput = $('#order-input');
// Privacy: the field only ever holds the 4-digit block — pasting a full
// "OD2761058" is trimmed to "2761" immediately and the rest is discarded.
function trimOrder() {
  const digits = orderInput.value.replace(/\D/g, '').slice(0, 4);
  if (orderInput.value !== digits) orderInput.value = digits;
}
orderInput.addEventListener('input', trimOrder);
trimOrder(); // whatever was typed before this script ran
// Track pressed too early is kept, and answered once the data settles.
let trackPressed = false;
$('#order-form').addEventListener('submit', (e) => {
  e.preventDefault();
  trackPressed = true;
});

// ---------- data ----------

// Date.parse alone is too kind: Chrome reads 2026-09-31 as 1 October.
const isDay = (s) => Number.isFinite(Date.parse(s)) && fmtDate(new Date(s)) === s;
const usableDrop = (d) => typeof d?.sku === 'string' && isDay(d.date)
  && Number.isInteger(d.from) && Number.isInteger(d.to);

// The contents of data.json, or null if there is nothing to show. A drop that
// cannot be used is left out, as the parser leaves out a line it cannot read.
async function loadData() {
  try {
    const res = await fetch('data.json', {
      cache: 'no-store',
      signal: AbortSignal.timeout?.(20000), // older browsers just wait
    });
    const { updated, drops } = await res.json();
    const usable = drops.filter(usableDrop);
    return res.ok && Number.isFinite(Date.parse(updated)) && usable.length > 0
      ? { updated, drops: usable }
      : null;
  } catch {
    return null;
  }
}

const loaded = await loadData();
const data = loaded ?? { drops: [] };
const skuList = [...frontiers(data.drops).keys()];
const combos = new Set(skuList.map((s) => {
  const { color, model } = splitSku(s);
  return `${color}|${model}`;
}));
const colorlessModel = (m) => combos.has(`null|${m}`);
const models = [...new Set(skuList.map((s) => splitSku(s).model))].sort((a, b) => {
  const ia = MODEL_ORDER.indexOf(a);
  const ib = MODEL_ORDER.indexOf(b);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
});
const colors = COLORS.filter((c) => skuList.some((s) => splitSku(s).color === c));

let sel = readState(skuList);
let pick = sel ? splitSku(sel.sku) : { color: null, model: null };

// Chips that don't go together are disabled, but only if every model can still be
// reached by changing one thing at a time. If a pair is cut off from the rest,
// the models stay open and choosing one drops a colour it doesn't come in.
const pairs = skuList.map(splitSku).filter(({ color }) => color);
const reached = new Set(pairs.slice(0, 1).map(({ color }) => `${color}|`));
for (const _ of pairs) {
  for (const { color, model } of pairs) {
    if (reached.has(`${color}|`) || reached.has(`|${model}`)) reached.add(`${color}|`).add(`|${model}`);
  }
}
const allLinked = pairs.every(({ color }) => reached.has(`${color}|`));

function updateChips() {
  for (const radio of document.querySelectorAll('#model-chips input')) {
    const m = radio.value;
    radio.checked = pick.model === m;
    radio.disabled = allLinked && pick.color ? !combos.has(`${pick.color}|${m}`) && !colorlessModel(m) : false;
  }
  for (const radio of document.querySelectorAll('#color-chips input')) {
    const c = radio.value;
    radio.checked = pick.color === c;
    radio.disabled = pick.model ? !combos.has(`${c}|${pick.model}`) : false;
  }
}

// A native radio, for its keyboard and screen reader behaviour, under a label
// that looks like a button.
function addChip(name, value, content, onPick) {
  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = name;
  radio.value = value;
  const choose = () => {
    onPick();
    updateChips();
  };
  radio.addEventListener('change', choose);
  // Choosing the same model again drops the colour of one that is sold plain as
  // well, but a radio that is already on sends no `change`, nor a click for Space.
  radio.addEventListener('click', choose);
  radio.addEventListener('keydown', (e) => { if (e.key === ' ' && radio.checked) choose(); });
  const face = document.createElement('span');
  face.className = 'chip__face';
  face.append(...content);
  const label = document.createElement('label');
  label.className = 'chip';
  label.append(radio, face);
  $(`#${name}-chips`).append(label);
}

function buildChips() {
  for (const m of models) {
    addChip('model', m, [MODEL_LABELS.get(m) ?? m.toLowerCase()], () => {
      pick.model = m;
      if (colorlessModel(m) || (pick.color && !combos.has(`${pick.color}|${m}`))) pick.color = null;
    });
  }
  for (const c of colors) {
    const sw = document.createElement('span');
    sw.className = `swatch ${SWATCH.get(c) ?? ''}`;
    addChip('color', c, [sw, c.toLowerCase()], () => { pick.color = c; });
  }
  updateChips();
}

let drawnWidth;
function drawCharts() {
  drawnWidth = chartWidth();
  renderChart(data.drops, sel);
  if (sel) renderSpark(data.drops, sel.sku);
  else $('#spark-section').hidden = true;
}
// `resize` comes before the next paint, so there is no flicker, and drawing a
// chart does not cause another.
window.addEventListener('resize', () => {
  if (chartWidth() !== drawnWidth) drawCharts();
});

function renderAll() {
  drawCharts();
  renderEta(data.drops, sel);
  renderLog(data.drops, sel);
}

if (sel && !orderInput.value) orderInput.value = String(sel.block);
buildChips();
if (loaded) renderMeta(data);
else showBanner(NO_DATA);
renderAll();

const orderDigits = () => orderInput.value.replace(/\D/g, '');

// What stops the order being tracked, and the field to put it right in.
function findProblem() {
  if (!loaded) return { msg: NO_DATA };
  const digits = orderDigits();
  if (digits.length !== 4 || Number(digits) < 1000) {
    return { msg: 'enter the first 4 digits of your order number (e.g. OD2761058 → 2761)', field: orderInput };
  }
  if (!pick.model) return { msg: 'choose your model', field: $('#model-chips') };
  if (!colorlessModel(pick.model) && !pick.color) return { msg: 'choose your color', field: $('#color-chips') };
  return null;
}

let problem = null;
function showProblem(next, moveFocus = false) {
  if (problem?.field) {
    problem.field.removeAttribute('aria-invalid');
    problem.field.setAttribute('aria-describedby', problem.note);
  }
  problem = next;
  $('#form-error').textContent = next?.msg ?? '';
  $('#form-error').hidden = !next;
  if (next?.field) {
    next.note = next.field.getAttribute('aria-describedby') ?? '';
    next.field.setAttribute('aria-invalid', 'true');
    next.field.setAttribute('aria-describedby', `form-error ${next.note}`);
    if (moveFocus) (next.field.querySelector('input:enabled') ?? next.field).focus();
  }
}

// An error goes as soon as it is put right. The next one waits for Track.
for (const type of ['input', 'change']) {
  $('#order-form').addEventListener(type, () => {
    if (problem && findProblem()?.msg !== problem.msg) showProblem(null);
  });
}

function track(moveFocus) {
  showProblem(findProblem(), moveFocus);
  if (problem) return;
  sel = { block: Number(orderDigits()), sku: pick.color ? `${pick.color} ${pick.model}` : pick.model };
  writeState(sel);
  renderAll();
  announce(['#eta-headline', '#eta-detail', '#eta-caveat'].map($).filter((el) => !el.hidden)
    .map((el) => el.innerText).join('\n'));
}
$('#order-form').addEventListener('submit', () => track(true));
// An early press may be answered many seconds late: whoever has moved on from
// Track, to type or to read, keeps their place.
if (trackPressed) track([$('.btn-primary'), document.body].includes(document.activeElement));
