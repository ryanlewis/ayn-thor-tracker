// Browser tests: public/ in a real Chromium, pinning what a visitor sees.
//
//   npm run test:page                          Chromium from Playwright's cache
//   BROWSER_CHANNEL=chrome npm run test:page   the installed Chrome (CI)
//
// The file name must stay outside node's default test globs: deploy.yml runs a
// bare `node --test` before anything is installed.
//
// Data, clock and network are all fixed: see DROPS, NOW and browse().
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const PUBLIC = new URL('../../public/', import.meta.url);
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
const HOUR = 3600000;
const NOW = Date.parse('2026-03-01T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * HOUR).toISOString();

const drop = (date, sku, from, to) => ({ date, sku, from, to });
// Rates come out whole: from 02-01 to the last drop is 20 days, 12 of them
// active (02-05 to 02-13 is a pause). Rainbow Pro gains 60 blocks (5/day
// active, 3 overall) and Black Max 120 (10 and 6). A long wait is 10 days
// for both, which is what the window adds at each end.
const DROPS = [
  drop('2026-01-28', 'Black Lite', 2850, 2950),
  drop('2026-01-30', 'Black Lite', 2950, 2960),
  drop('2026-02-01', 'Black Max', 3070, 3080),
  drop('2026-02-01', 'Rainbow Pro', 2930, 2940),
  drop('2026-02-03', 'Rainbow Pro', 2940, 2950),
  drop('2026-02-05', 'Black Max', 3080, 3110),
  drop('2026-02-13', 'Rainbow Pro', 2950, 2970),
  drop('2026-02-15', 'Black Max', 3110, 3140),
  drop('2026-02-15', 'White Max', 3040, 3050), // its only drop: no rate
  drop('2026-02-17', 'Clear Purple Max 512', 3020, 3030),
  drop('2026-02-19', 'Jade Pro', 2990, 2995), // not a colour the page knows
  drop('2026-02-19', 'Rainbow Pro', 2970, 3000),
  drop('2026-02-21', 'Black Max', 3140, 3200),
  drop('2026-02-21', 'Jade Pro', 2995, 3015),
];

// The same, plus two models that tie every colour to every other: Rainbow and
// Clear Purple each come in one model above, which cuts them off from the rest.
const LINKED = [
  ...DROPS,
  drop('2026-02-17', 'Black Max 512', 2950, 2960),
  drop('2026-02-17', 'Black Pro', 2950, 2960),
];

let server;
let origin;
let browser;

before(async () => {
  server = createServer(async (req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
    try {
      const body = await readFile(new URL(name, PUBLIC));
      res.writeHead(200, { 'content-type': TYPES[name.split('.').pop()] }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening'); // throws if the server cannot start
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL,
    timeout: 30000, // the default is three minutes
    // A preconnect goes past the request routing in browse(), so names don't resolve.
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
});

after(async () => {
  await browser?.close();
  server?.close();
});

// One test in a fresh browser profile. `open(query)` loads the page and waits
// for app.js to finish. `answer(route)` replies to the request for data.json.
// Any page or console error fails the test, unless it matches `ignore`.
function browse(name, fn, {
  updated = hoursAgo(4),
  drops = DROPS,
  answer = (route) => route.fulfill({ json: { updated, drops } }),
  font = (route) => route.fulfill({ contentType: 'text/css', body: '' }),
  ignore,
  ...contextOptions
} = {}) {
  test(name, async () => {
    const context = await browser.newContext({
      timezoneId: 'Pacific/Kiritimati', // UTC+14: a date formatted in local time shows up
      ...contextOptions,
    });
    try {
      context.setDefaultTimeout(10000);
      await context.clock.setFixedTime(NOW);
      const requests = [];
      await context.route('**', (route) => {
        const url = route.request().url();
        // Without our own origin: its random port can hold any four digits.
        requests.push(url.replace(origin, '') + (route.request().postData() ?? ''));
        if (url === `${origin}/data.json`) return answer(route);
        if (url.startsWith(`${origin}/`)) return route.continue();
        // The web font gets an empty answer unless `font` says otherwise. Anything
        // else is refused, and the console error that causes fails the test.
        if (url.startsWith('https://fonts.googleapis.com/')) return font(route);
        return route.abort();
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(`page: ${e.message}`));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
      const open = async (query = '') => {
        await page.goto(`${origin}/${query}`);
        await page.locator('#meta-line:not(:empty), #stale:not(:empty)').first().waitFor();
        // What `font` answers is in use from here on.
        await page.locator('link[media=all]').waitFor({ state: 'attached' });
      };
      await fn({ page, open, requests });
      assert.deepEqual(errors.filter((e) => !ignore?.test(e)), []);
    } finally {
      await context.close();
    }
  });
}

const text = (page, sel) => page.locator(sel).textContent();
const visible = (page, sel) => page.locator(sel).isVisible();
const chip = (page, name) => page.getByRole('radio', { name, exact: true });
const track = (page) => page.getByRole('button', { name: 'track' }).click();
const names = (radios) => radios.evaluateAll((els) => els.map((el) => el.labels[0].textContent));
const checked = (page) => names(page.getByRole('radio', { checked: true }));
const disabled = (page) => names(page.getByRole('radio', { disabled: true }));
const query = (page) => new URL(page.url()).search;
const storage = (page) => page.evaluate(() => ({ ...localStorage }));
const unspaced = (s) => s.replace(/\s/g, '');
const chartText = (page) => page.locator('#chart-wrap text').allTextContents();

// What the eta box says, or null when it is hidden.
async function eta(page) {
  if (!await visible(page, '#eta')) return null;
  const headline = page.locator('#eta-headline');
  return {
    headline: (await headline.evaluate((el) => el.firstChild.textContent)).trim(),
    rel: (await headline.locator('.rel').allTextContents()).join(),
    window: (await headline.locator('.range').allTextContents()).join(),
    detail: (await text(page, '#eta-detail')).split('\n'),
    caveat: await visible(page, '#eta-caveat') ? await text(page, '#eta-caveat') : null,
  };
}

const QUIET = 'last drop for any model: 2026-02-21 — this estimate moves back a day for each quiet day';
const RAINBOW_PRO_3030 = {
  headline: '~2026-03-09',
  rel: '8 days away',
  window: 'window: 2026-03-01 → 2026-03-21',
  detail: [
    'rainbow pro frontier: 3000xx · you: 3030xx · 30 blocks to go',
    'rate: ~5.0 blocks/day active · ~3.0 overall',
    'last rainbow pro drop: 2026-02-19 (+30) · 10 days ago',
    QUIET,
  ],
  caveat: 'the pack leader (3200xx) is already past your number — waiting on the rainbow pro sweep',
};

browse('first visit: the pack and the drops, but no order', async ({ page, open }) => {
  await open();
  assert.equal(await eta(page), null);
  assert.equal(await visible(page, '#spark-section'), false);
  assert.equal(await visible(page, '#form-error'), false);
  assert.equal(await visible(page, '#stale'), false);
  assert.equal(await visible(page, '#log-section'), true);
  assert.equal(await page.inputValue('#order-input'), '');
  assert.deepEqual(await checked(page), []);
  assert.deepEqual(await disabled(page), []);
  assert.equal(query(page), '');
  assert.deepEqual(await storage(page), {});
  assert.equal(await text(page, '#meta-line'), 'last drop: 2026-02-21 · last fetched: 2026-03-01 08:00 utc');
  assert.deepEqual(await chartText(page), [
    '2900xx', '3000xx', '3100xx', '3200xx',
    'black max', '3200', 'white max', '3050', 'cp max 512', '3030',
    'jade pro', '3015', 'rainbow pro', '3000', 'black lite', '2960',
  ]);
});

browse('tracking an order: estimate, marker, URL and storage', async ({ page, open }) => {
  await open();
  await page.fill('#order-input', '3030');
  await chip(page, 'pro 12+256gb').click();
  await chip(page, 'rainbow').click();
  assert.deepEqual(await checked(page), ['pro 12+256gb', 'rainbow']);
  assert.equal(await eta(page), null, 'nothing is tracked before the button');
  await track(page);

  assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
  assert.equal(query(page), '?block=3030&sku=rainbow-pro');
  assert.deepEqual(await storage(page), {
    'ayn-thor-tracker': '{"block":3030,"sku":"rainbow-pro"}',
  });
  const chart = await chartText(page);
  assert.ok(chart.includes('you: 3030xx'));
  assert.ok(chart.includes('rainbow pro *'));
  assert.equal(await visible(page, '#spark-section'), true);
  assert.equal(await text(page, '#spark-title'), 'rainbow pro over time');
  assert.deepEqual(await page.locator('#spark-wrap text').allTextContents(), ['3000', '2026-02-01', '2026-02-21']);
});

browse('reload: the order comes back from the URL alone', async ({ page, open }) => {
  await open('?block=3030&sku=rainbow-pro');
  assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
  assert.equal(await page.inputValue('#order-input'), '3030');
  assert.deepEqual(await checked(page), ['pro 12+256gb', 'rainbow']);
  assert.deepEqual(await storage(page), {}, 'opening a link does not store its order');
});

browse('reload: the order comes back from storage, and a URL beats it', async ({ page, open }) => {
  await open();
  await page.fill('#order-input', '3030');
  await chip(page, 'pro 12+256gb').click();
  await chip(page, 'rainbow').click();
  await track(page);

  await open();
  assert.equal(query(page), '');
  assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
  assert.equal(await page.inputValue('#order-input'), '3030');
  assert.deepEqual(await checked(page), ['pro 12+256gb', 'rainbow']);

  await open('?block=3230&sku=black-max');
  assert.equal(await page.inputValue('#order-input'), '3230');
  assert.deepEqual(await checked(page), ['max 16+1tb', 'black']);
});

browse('privacy: a pasted full order number is cut to its block', async ({ page, open, requests }) => {
  await open();
  await page.focus('#order-input');
  await page.keyboard.insertText('OD2761058'); // one input event, as a paste gives
  assert.equal(await page.inputValue('#order-input'), '2761');
  await chip(page, 'rainbow').click();
  await chip(page, 'pro 12+256gb').click();
  await track(page);
  assert.equal(query(page), '?block=2761&sku=rainbow-pro');
  assert.deepEqual(await storage(page), {
    'ayn-thor-tracker': '{"block":2761,"sku":"rainbow-pro"}',
  });
  for (const request of requests) assert.doesNotMatch(request, /2761/);
});

browse('form errors: each one in turn, and nothing is tracked', async ({ page, open }) => {
  const digits = 'enter the first 4 digits of your order number (e.g. OD2761058 → 2761)';
  await open();
  const failsWith = async (message) => {
    await page.press('#order-input', 'Enter');
    assert.equal(await visible(page, '#form-error'), true);
    assert.equal(await text(page, '#form-error'), message);
    assert.equal(await eta(page), null);
    assert.equal(query(page), '');
    assert.deepEqual(await storage(page), {});
  };
  await failsWith(digits);
  await page.fill('#order-input', '303');
  await failsWith(digits);
  await page.fill('#order-input', '0999');
  await failsWith(digits);
  await page.fill('#order-input', '3030');
  await failsWith('choose your model');
  await chip(page, 'pro 12+256gb').click();
  await failsWith('choose your color');
  await chip(page, 'rainbow').click();
  await page.press('#order-input', 'Enter');
  assert.equal(await visible(page, '#form-error'), false);
  assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
});

const BLACK_MAX_LAST = 'last black max drop: 2026-02-21 (+60) · 8 days ago';
const BLACK_MAX_RATE = 'rate: ~10.0 blocks/day active · ~6.0 overall';
const OUTCOMES = {
  'estimate, ahead of the pack': ['3230', 'black-max', {
    headline: '~2026-03-05',
    rel: '4 days away',
    window: 'window: 2026-03-01 → 2026-03-16',
    detail: ['black max frontier: 3200xx · you: 3230xx · 30 blocks to go', BLACK_MAX_RATE, BLACK_MAX_LAST, QUIET],
    caveat: null,
  }],
  'estimate, due within the day': ['3201', 'black-max', {
    headline: '~2026-03-01',
    rel: 'any day now',
    window: 'window: 2026-03-01 → 2026-03-11',
    detail: ['black max frontier: 3200xx · you: 3201xx · 1 blocks to go', BLACK_MAX_RATE, BLACK_MAX_LAST, QUIET],
    caveat: null,
  }],
  'already passed, from the frontier block itself': ['3000', 'rainbow-pro', {
    headline: 'shipped (or imminent)',
    rel: '',
    window: '',
    detail: ['the rainbow pro frontier (3000xx) has passed your block 3000xx. if nothing has arrived, check your order status with ayn.'],
    caveat: null,
  }],
  'no data, for a model with a single drop': ['3100', 'white-max', {
    headline: 'not enough data',
    rel: '',
    window: '',
    detail: ['white max has not moved past its first drop (3050xx) yet, and one drop isn\'t enough to work out a pace — check back after the next one.'],
    caveat: null,
  }],
  '250 blocks past the leader is not a long extrapolation': ['3450', 'black-max', {
    headline: '~2026-04-03',
    rel: 'about 5 weeks away',
    window: 'window: 2026-03-16 → 2026-04-22',
    detail: ['black max frontier: 3200xx · you: 3450xx · 250 blocks to go', BLACK_MAX_RATE, BLACK_MAX_LAST, QUIET],
    caveat: null,
  }],
  '251 blocks past the leader is': ['3451', 'black-max', {
    headline: '~2026-04-03',
    rel: 'about 5 weeks away',
    window: 'window: 2026-03-16 → 2026-04-22',
    detail: ['black max frontier: 3200xx · you: 3451xx · 251 blocks to go', BLACK_MAX_RATE, BLACK_MAX_LAST, QUIET],
    caveat: 'long extrapolation — the further out, the rougher the guess',
  }],
};
for (const [name, [block, sku, expected]] of Object.entries(OUTCOMES)) {
  browse(`eta: ${name}`, async ({ page, open }) => {
    await open(`?block=${block}&sku=${sku}`);
    assert.deepEqual(await eta(page), expected);
  });
}

browse('stale banner: hidden at 60 hours', async ({ page, open }) => {
  await open();
  assert.equal(await visible(page, '#stale'), false);
}, { updated: hoursAgo(60) });

browse('stale banner: shown a minute past 60 hours', async ({ page, open }) => {
  await open();
  assert.equal(await visible(page, '#stale'), true);
  assert.equal(await text(page, '#stale'), '# data last fetched 2d ago — the updater may be stuck; frontiers may have moved since.');
}, { updated: hoursAgo(60 + 1 / 60) });

browse('latest drops: four newest dates, biggest first, your model starred', async ({ page, open }) => {
  await open('?block=3030&sku=rainbow-pro');
  const rows = await page.locator('#log-wrap tbody tr').evaluateAll((trs) => trs.map((tr) => [
    ...[...tr.cells].map((td) => td.textContent),
    tr.classList.contains('log__mine'),
  ]));
  assert.deepEqual(rows, [
    ['2026-02-21', 'black max', '3140xx → 3200xx', '+60', false],
    ['', 'jade pro', '2995xx → 3015xx', '+20', false],
    ['2026-02-19', 'rainbow pro *', '2970xx → 3000xx', '+30', true],
    ['', 'jade pro', '2990xx → 2995xx', '+5', false],
    ['2026-02-17', 'cp max 512', '3020xx → 3030xx', '+10', false],
    ['2026-02-15', 'black max', '3110xx → 3140xx', '+30', false],
    ['', 'white max', '3040xx → 3050xx', '+10', false],
  ]);
});

browse('sweep pace: the pace before a pause is not called current', async ({ page, open }) => {
  await open();
  assert.equal(await text(page, '#pace-line'), 'sweep pace, all models: ~18 blocks/day up to 2026-02-21, nothing since · ~22 long-run');
});

browse('sweep pace: a pause is not blamed on ayn when it is our updater that stopped', async ({ page, open }) => {
  await open();
  assert.equal(await text(page, '#pace-line'), 'sweep pace, all models: ~18 blocks/day lately · ~22 long-run');
}, { updated: '2026-02-25T23:59:00.000Z' });

browse('a model with no known colour needs none, and drops the one picked', async ({ page, open }) => {
  await open();
  await page.fill('#order-input', '3115');
  await chip(page, 'rainbow').click();
  await chip(page, 'jade pro').click();
  assert.deepEqual(await checked(page), ['jade pro']);
  assert.deepEqual(await disabled(page), ['black', 'white', 'rainbow', 'clear purple']);
  await track(page);
  assert.equal(query(page), '?block=3115&sku=jade-pro');
  const { headline, rel, window } = await eta(page);
  // Two drops make one wait, too few to go by: this one borrows from every model.
  assert.deepEqual([headline, rel, window], ['~2026-03-11', '10 days away', 'window: 2026-03-01 → 2026-03-21']);
});

browse('impossible combinations are disabled, from either side', async ({ page, open }) => {
  await open();
  assert.deepEqual(await names(page.getByRole('radio')), [
    'lite 8+128gb', 'pro 12+256gb', 'max 16+1tb', 'max 16+512gb', 'jade pro',
    'black', 'white', 'rainbow', 'clear purple',
  ]);
  await chip(page, 'max 16+1tb').click();
  assert.deepEqual(await disabled(page), ['rainbow', 'clear purple']);
  await chip(page, 'white').click();
  assert.deepEqual(await disabled(page), ['lite 8+128gb', 'pro 12+256gb', 'max 16+512gb', 'rainbow', 'clear purple']);
}, { drops: LINKED });

browse('a pair cut off from the rest does not trap anyone', async ({ page, open }) => {
  await open('?block=3030&sku=rainbow-pro');
  assert.deepEqual(await disabled(page), ['black', 'white', 'clear purple'], 'every model is still open');
  await chip(page, 'lite 8+128gb').click();
  assert.deepEqual(await checked(page), ['lite 8+128gb'], 'rainbow is dropped: lite does not come in it');
  assert.deepEqual(await disabled(page), ['white', 'rainbow', 'clear purple']);
});

const theme = (page) => page.evaluate(() => ({
  button: document.querySelector('#theme-toggle').textContent,
  name: document.querySelector('#theme-toggle').ariaLabel,
  background: getComputedStyle(document.body).backgroundColor,
  stored: localStorage.getItem('theme'),
}));
const LIGHT = { button: 'dark', name: 'switch to dark theme', background: 'rgb(255, 255, 255)' };
const DARK = { button: 'light', name: 'switch to light theme', background: 'rgb(10, 10, 10)' };

browse('theme: follows the browser until the button is used, then is remembered', async ({ page, open }) => {
  await open();
  assert.deepEqual(await theme(page), { ...LIGHT, stored: null });
  await page.emulateMedia({ colorScheme: 'dark' });
  // The page hears about the change on its next frame.
  await page.locator('#theme-toggle', { hasText: 'light' }).waitFor();
  assert.deepEqual(await theme(page), { ...DARK, stored: null });

  await page.click('#theme-toggle');
  assert.deepEqual(await theme(page), { ...LIGHT, stored: 'light' });
  await open();
  assert.deepEqual(await theme(page), { ...LIGHT, stored: 'light' });
  await page.click('#theme-toggle');
  assert.deepEqual(await theme(page), { ...DARK, stored: 'dark' });
});

browse('a quiet line: the estimate does move back a day each day', async ({ page, open }) => {
  for (const [day, headline] of [['2026-03-01', '~2026-03-05'], ['2026-03-02', '~2026-03-06']]) {
    await page.clock.setFixedTime(new Date(`${day}T12:00Z`));
    await open('?block=3230&sku=black-max');
    const said = await eta(page);
    assert.deepEqual([said.headline, said.detail[3]], [headline, QUIET]);
  }
});

const STUCK = '2026-02-25T23:59:00.000Z'; // too soon after the last drop to call the line quiet
browse('a quiet line: not blamed on ayn when it is our updater that stopped', async ({ page, open }) => {
  await open('?block=3230&sku=black-max');
  assert.equal(await visible(page, '#stale'), true);
  assert.deepEqual((await eta(page)).detail.slice(2), [BLACK_MAX_LAST]);
}, { updated: STUCK });

browse('the age of the last drop counts whole days, in UTC', async ({ page, open }) => {
  const ages = {
    '2026-02-20T20:00Z': 'today', // dated tomorrow: China is ahead of UTC
    '2026-02-21T00:00Z': 'today',
    '2026-02-21T23:59Z': 'today',
    '2026-02-22T00:00Z': '1 day ago',
    '2026-02-22T23:59Z': '1 day ago',
    '2026-02-23T00:00Z': '2 days ago',
    '2026-03-06T23:59Z': '13 days ago',
    '2026-03-07T00:00Z': 'about 2 weeks ago',
  };
  for (const [now, age] of Object.entries(ages)) {
    await page.clock.setFixedTime(new Date(now));
    await open('?block=3230&sku=black-max');
    assert.equal((await eta(page)).detail[2], `last black max drop: 2026-02-21 (+60) · ${age}`, now);
  }
});

// ---------- nothing fails in silence ----------

const BROKEN_STORAGE = {
  blocked: () => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } }),
  full: () => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; },
};
for (const [state, breakStorage] of Object.entries(BROKEN_STORAGE)) {
  browse(`storage ${state}: tracking still works`, async ({ page, open }) => {
    await page.addInitScript(breakStorage);
    await open();
    await page.fill('#order-input', '3030');
    await chip(page, 'pro 12+256gb').click();
    await chip(page, 'rainbow').click();
    await track(page);
    assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
    assert.equal(query(page), '?block=3030&sku=rainbow-pro');
  });
}

browse('storage full: an older order does not come back', async ({ page, open }) => {
  await open();
  await page.evaluate(() => localStorage.setItem('ayn-thor-tracker', '{"block":2761,"sku":"rainbow-pro"}'));
  await open();
  await page.evaluate(BROKEN_STORAGE.full);
  await page.fill('#order-input', '3030');
  await track(page);
  assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
  await open();
  assert.equal(await eta(page), null);
  assert.deepEqual(await storage(page), {});
});

// Lets a test ask later whether the page it is looking at was reloaded.
const mark = (page) => page.evaluate(() => { window.marked = true; });
const reloaded = (page) => page.evaluate(() => !window.marked);

const good = { updated: hoursAgo(4), drops: DROPS };
const UNUSABLE_DROPS = [
  null,
  drop('2026-02-22', undefined, 3000, 3300),
  drop('2026-13-01', 'Black Max', 3200, 3300), // a mistyped heading on AYN's page
  drop('2026-02-31', 'Black Max', 3200, 3300), // Chrome reads this as 3 March
  drop('2026-02-22', 'Black Max', 'x', 3300),
  drop('2026-02-22', 'Black Max', 3200, 'x'),
];
const BAD_DATA = {
  'a server error': { status: 500, json: good },
  'a page that is not JSON': { body: '<!doctype html>' },
  null: { json: null },
  'no updated': { json: { drops: DROPS } },
  'an updated that is not a date': { json: { ...good, updated: 'soon' } },
  'no drops': { json: { updated: good.updated } },
  'an empty list of drops': { json: { ...good, drops: [] } },
  'drops that are not a list': { json: { ...good, drops: { 0: DROPS[0] } } },
  'only drops that cannot be used': { json: { ...good, drops: UNUSABLE_DROPS } },
};
const failures = Object.entries(BAD_DATA).map(([name, response]) => [name, (route) => route.fulfill(response)]);
failures.push(['no connection', (route) => route.abort()]);
async function showsFailure({ page, open }) {
  const message = "couldn't load the shipping data — please try again later.";
  await open('?block=3030&sku=rainbow-pro');
  assert.equal(await visible(page, '#stale'), true);
  assert.equal(await text(page, '#stale'), `# ${message}`);
  assert.equal(await eta(page), null);

  await mark(page);
  await page.fill('#order-input', '3030');
  await track(page);
  assert.equal(await visible(page, '#form-error'), true);
  assert.equal(await text(page, '#form-error'), message);
  assert.equal(await reloaded(page), false);
  assert.equal(query(page), '?block=3030&sku=rainbow-pro', 'a reload can still find the order');
}
for (const [name, answer] of failures) {
  browse(`data.json fails: ${name}`, showsFailure, { answer, ignore: /Failed to load resource/ });
}

browse('data.json fails: no answer within 20 seconds', async ({ page, open }) => {
  await page.addInitScript(() => { // a hundred times faster
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => { window.waited = ms; return timeout(ms / 100); };
  });
  await showsFailure({ page, open });
  assert.equal(await page.evaluate(() => window.waited), 20000);
}, { answer: () => {} });

browse('drops that cannot be used are left out, and the rest still show', async ({ page, open }) => {
  await open('?block=3230&sku=black-max');
  assert.deepEqual(await eta(page), OUTCOMES['estimate, ahead of the pack'][2]);
  assert.match(await text(page, '#meta-line'), /^last drop: 2026-02-21 /);
  assert.equal(await page.locator('#log-wrap tbody tr').count(), 7);
  assert.equal(await visible(page, '#stale'), false);
}, { drops: [...DROPS, ...UNUSABLE_DROPS] });

// Types an order and presses Track while data.json is still on its way, then
// does `meanwhile` before it arrives.
function browseEarly(name, { stored = null, updated = good.updated, meanwhile = () => {} }, fn) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  browse(`before the data arrives: ${name}`, async ({ page, open }) => {
    await page.addInitScript((order) => {
      if (order) localStorage.setItem('ayn-thor-tracker', order);
    }, stored);
    await page.addInitScript(LISTEN);
    const asked = page.waitForRequest('**/data.json');
    const opened = open();
    await asked;
    await page.focus('#order-input');
    await page.keyboard.insertText('OD3030058');
    assert.equal(await page.inputValue('#order-input'), '3030');
    await mark(page);
    await track(page);
    await meanwhile(page);
    release();
    await opened;
    assert.equal(await reloaded(page), false);
    assert.equal(await page.inputValue('#order-input'), '3030');
    await fn(page);
  }, {
    answer: async (route) => {
      await held;
      await route.fulfill({ json: { ...good, updated } });
    },
  });
}
browseEarly('Track asks for the model once there is one to choose', {}, async (page) => {
  assert.equal(await visible(page, '#form-error'), true);
  assert.equal(await text(page, '#form-error'), 'choose your model');
  assert.equal(await focused(page), 'lite 8+128gb');
  assert.equal(query(page), '');
});
for (const id of ['order-input', 'theme-toggle']) {
  browseEarly(`a late error leaves the focus on ${id}`, { meanwhile: (page) => page.focus(`#${id}`) }, async (page) => {
    assert.equal(await text(page, '#form-error'), 'choose your model');
    assert.equal(await page.evaluate(() => document.activeElement.id), id);
  });
}
browseEarly('an error after Track in a browser that does not focus buttons', {
  meanwhile: (page) => page.evaluate(() => document.activeElement.blur()),
}, async (page) => {
  assert.equal(await focused(page), 'lite 8+128gb');
});
const STORED = '{"block":2761,"sku":"rainbow-pro"}';
browseEarly('Track uses the new number with the stored model', { stored: STORED }, async (page) => {
  assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
  assert.equal(query(page), '?block=3030&sku=rainbow-pro');
});

browseEarly('old data is announced along with the estimate', { stored: STORED, updated: hoursAgo(100) }, async (page) => {
  const spoken = await said(page);
  assert.equal(spoken.length, 1);
  assert.match(spoken[0], /^data last fetched 4d ago — .*\n~2026-03-09 8 days away\n/);
});

browse('an order number typed before app.js runs is trimmed too', async ({ page, open }) => {
  await page.addInitScript(() => document.addEventListener('readystatechange', () => {
    if (document.readyState === 'interactive') document.querySelector('#order-input').value = 'OD2761058';
  }));
  await open();
  assert.equal(await page.inputValue('#order-input'), '2761');
});

// ---------- AYN's text is data, never markup ----------

// Every element that the page's own code never makes, and every inline
// handler, plus whether a hostile value managed to run.
const injected = (page) => page.evaluate(() => ({
  ran: window.ran,
  markup: [...document.querySelectorAll('body *')]
    .filter((el) => el.matches('img, b[id]') || [...el.attributes].some((a) => /^on/i.test(a.name)))
    .map((el) => el.outerHTML),
}));
const CLEAN = { ran: undefined, markup: [] };

const HOSTILE_NAMES = [
  'Foo" onclick="ran=1" a="',
  "Foo' onclick='ran=1' a='",
  '<img src=x onerror=ran=1>',
  '&quot; onclick=&quot;ran=1',
  'Black 7" & 6\' <b id=x>Max</b>', // a known colour, so only the model is odd
];
for (const sku of HOSTILE_NAMES) {
  const name = sku.toLowerCase();
  browse(`hostile model name reads as plain text: ${sku}`, async ({ page, open }) => {
    await open();
    await page.fill('#order-input', '3115');
    await chip(page, name.replace('black ', '')).click();
    if (name.startsWith('black ')) await chip(page, 'black').click();
    await track(page);

    assert.ok(unspaced((await chartText(page)).join('')).includes(unspaced(`${name} *`))); // over several lines
    assert.ok((await page.locator('#log-wrap td').allTextContents()).includes(`${name} *`));
    assert.ok((await page.getAttribute('#spark-wrap svg', 'aria-label')).startsWith(`${name} went from `));
    assert.equal(await text(page, '#spark-title'), `${name} over time`);
    const estimate = await eta(page);
    assert.equal(estimate.detail[0], `${name} frontier: 3015xx · you: 3115xx · 100 blocks to go`);
    await page.click('#spark-wrap svg');
    assert.deepEqual(await injected(page), CLEAN);

    await page.reload(); // the name also makes the round trip through the URL
    await page.locator('#meta-line:not(:empty)').waitFor();
    assert.deepEqual(await eta(page), estimate);
    assert.deepEqual(await injected(page), CLEAN);
  }, { drops: [...DROPS, drop('2026-02-19', sku, 2990, 2995), drop('2026-02-21', sku, 2995, 3015)] });
}

const IMG = '<img src=x onerror=ran=1>';
const HOSTILE_ROWS = {
  // Chrome's date parser skips text in brackets, so it takes this for a date.
  'a hostile date': drop(`2026-02-22 (${IMG})`, 'Foo', 3300, 3310),
  'hostile order numbers': drop('2026-02-22', 'Foo', IMG, IMG),
};
for (const [name, row] of Object.entries(HOSTILE_ROWS)) {
  browse(`a drop with ${name} is left out`, async ({ page, open }) => {
    await open();
    assert.match(await text(page, '#meta-line'), /^last drop: 2026-02-21 /);
    assert.equal(await page.getByRole('radio', { name: 'foo' }).count(), 0);
    assert.equal(await page.locator('.log__range').first().textContent(), '3140xx → 3200xx');
    assert.deepEqual(await injected(page), CLEAN);
  }, { drops: [...DROPS, row] });
}

for (const [how, again] of Object.entries({
  click: (page) => chip(page, 'jade pro').click(),
  Space: (page) => page.locator('#model-chips input:checked').press('Space'),
})) {
  browse(`a model sold plain and in a colour: ${how} on it again drops the colour`, async ({ page, open }) => {
    await open('?block=3115&sku=black-jade-pro');
    assert.deepEqual(await checked(page), ['jade pro', 'black']);
    await again(page);
    assert.deepEqual(await checked(page), ['jade pro']);
    await track(page);
    assert.equal(query(page), '?block=3115&sku=jade-pro');
    await chip(page, 'black').click();
    await track(page);
    assert.equal(query(page), '?block=3115&sku=black-jade-pro', 'and it can be chosen again');
  }, { drops: [...LINKED, drop('2026-02-19', 'Black Jade Pro', 2990, 2995), drop('2026-02-21', 'Black Jade Pro', 2995, 3015)] });
}

// ---------- keyboard and screen reader ----------

const focused = (page) => page.evaluate(() => {
  const el = document.activeElement;
  return (el.labels?.[0] ?? el).textContent;
});
async function press(page, ...keys) {
  for (const key of keys) await page.keyboard.press(key);
  return focused(page);
}

browse('keyboard: an order can be tracked without a mouse', async ({ page, open }) => {
  await open();
  await page.focus('#order-input');
  await page.keyboard.type('3030');
  assert.equal(await press(page, 'Tab'), 'lite 8+128gb');
  assert.deepEqual(await checked(page), [], 'arriving chooses nothing');
  assert.equal(await press(page, 'ArrowRight'), 'pro 12+256gb');
  assert.equal(await press(page, 'Tab'), 'black', 'the models are one tab stop');
  assert.equal(await press(page, 'Space'), 'black');
  assert.deepEqual(await checked(page), ['pro 12+256gb', 'black']);
  assert.equal(await press(page, 'ArrowRight'), 'rainbow', 'white does not come in pro');
  assert.deepEqual(await checked(page), ['pro 12+256gb', 'rainbow']);
  assert.equal(await press(page, 'Tab'), 'track', 'the colours are one tab stop');
  await press(page, 'Enter');
  assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
  assert.equal(await press(page, 'Shift+Tab'), 'rainbow', 'back to the one that is chosen');
  assert.equal(await press(page, 'Shift+Tab'), 'pro 12+256gb');
}, { drops: LINKED });

browse('keyboard: arrows wrap round, skip what is disabled and keep the focus', async ({ page, open }) => {
  await open('?block=3230&sku=black-max');
  await page.focus('#color-chips input:checked');
  for (const [key, name] of [['ArrowRight', 'white'], ['ArrowRight', 'black'], ['ArrowLeft', 'white']]) {
    assert.equal(await press(page, key), name);
    assert.deepEqual(await checked(page), ['max 16+1tb', name]);
  }
  await press(page, 'Shift+Tab');
  // White comes in this one model. Jade pro needs no colour, so it drops white,
  // and that opens up every model.
  assert.equal(await press(page, 'ArrowDown'), 'jade pro');
  assert.deepEqual(await checked(page), ['jade pro']);
  assert.equal(await press(page, 'ArrowDown'), 'lite 8+128gb');
  assert.deepEqual(await checked(page), ['lite 8+128gb']);
}, { drops: LINKED });

browse('form errors: announced, tied to the field, focused, and cleared once fixed', async ({ page, open }) => {
  await open();
  const alert = page.getByRole('alert');
  const failsAt = async (field, message, focus) => {
    await page.getByRole('button', { name: 'track' }).press('Enter');
    assert.equal(await alert.textContent(), message);
    assert.match(await page.locator('#order-form').ariaSnapshot(), new RegExp(`${field} \\[invalid\\]`));
    const [role, name] = field.split(' "');
    await page.getByRole(role, { name: name.slice(0, -1), description: message }).waitFor();
    assert.equal(await page.locator('[aria-describedby~=form-error]').count(), 1, 'no other field keeps the message');
    assert.equal(await focused(page), focus);
  };
  const cleared = async () => {
    assert.equal(await alert.count(), 0);
    assert.doesNotMatch(await page.locator('#order-form').ariaSnapshot(), /invalid|enter the first|choose your/);
  };
  await failsAt('textbox "order number"', 'enter the first 4 digits of your order number (e.g. OD2761058 → 2761)', 'order number');
  await page.keyboard.type('303');
  assert.equal(await alert.count(), 1, 'three digits are not enough');
  await page.keyboard.type('0');
  await cleared();
  await failsAt('radiogroup "model"', 'choose your model', 'lite 8+128gb');
  await press(page, 'ArrowRight');
  await cleared();
  await failsAt('radiogroup "color"', 'choose your color', 'rainbow');
  await press(page, 'Space');
  await cleared();
});

// Notes what a screen reader would speak: each change to a live region that was
// already there to be watched, and each alert as it appears.
const LISTEN = () => document.addEventListener('DOMContentLoaded', () => {
  window.said = [];
  for (const el of document.querySelectorAll('[aria-live], [role=status], [role=alert]')) {
    let there = el.checkVisibility();
    new MutationObserver(() => {
      const now = el.checkVisibility();
      if (now && el.textContent && (there || el.matches('[role=alert]'))) window.said.push(el.textContent);
      there = now;
    }).observe(el, { attributes: true, childList: true, characterData: true, subtree: true });
  }
});
const said = (page) => page.evaluate(() => window.said.splice(0));

browse('announcements: a tracked order once, and nothing as the page loads', async ({ page, open }) => {
  await page.addInitScript(LISTEN);
  const rainbow = [
    '~2026-03-09 8 days away', 'window: 2026-03-01 → 2026-03-21', ...RAINBOW_PRO_3030.detail, RAINBOW_PRO_3030.caveat,
  ].join('\n');
  await open();
  assert.deepEqual(await said(page), []);
  await page.fill('#order-input', '3030');
  await chip(page, 'pro 12+256gb').click();
  await chip(page, 'rainbow').click();
  await track(page);
  assert.deepEqual(await said(page), [rainbow]);
  await page.fill('#order-input', '3000');
  await track(page);
  assert.deepEqual(await said(page), [`shipped (or imminent)\n${OUTCOMES['already passed, from the frontier block itself'][2].detail}`]);
  await page.fill('#order-input', '');
  await track(page);
  assert.deepEqual(await said(page), ['enter the first 4 digits of your order number (e.g. OD2761058 → 2761)']);

  await open('?block=3030&sku=rainbow-pro');
  assert.deepEqual(await said(page), []);
});

browse('announcements: old data', async ({ page, open }) => {
  await page.addInitScript(LISTEN);
  await open('?block=3030&sku=rainbow-pro');
  assert.deepEqual(await said(page), ['data last fetched 4d ago — the updater may be stuck; frontiers may have moved since.']);
}, { updated: hoursAgo(100) });

browse('announcements: no data', async ({ page, open }) => {
  await page.addInitScript(LISTEN);
  await open();
  assert.deepEqual(await said(page), ["couldn't load the shipping data — please try again later."]);
}, { answer: (route) => route.fulfill({ body: '' }) });

browse('charts: a screen reader hears what they show', async ({ page, open }) => {
  const pack = 'how far each model has shipped, furthest first: black max 3200xx, white max 3050xx, '
    + 'clear purple max 512 3030xx, jade pro 3015xx, rainbow pro 3000xx, black lite 2960xx.';
  const hears = (name) => page.getByRole('img', { name, exact: true }).waitFor();
  await open();
  await hears(pack);
  await open('?block=3030&sku=rainbow-pro');
  await hears(`${pack} your order is 3030xx.`);
  await hears('rainbow pro went from 2940xx on 2026-02-01 to 3000xx on 2026-02-19. latest drop for any model: 2026-02-21.');
});

browse('charts: old orders published again do not change when a model got there', async ({ page, open }) => {
  await open('?block=3030&sku=rainbow-pro');
  assert.match(await page.getAttribute('#spark-wrap svg', 'aria-label'), /to 3000xx on 2026-02-19\. latest drop for any model: 2026-02-23\.$/);
}, { drops: [...DROPS, drop('2026-02-23', 'Rainbow Pro', 2930, 2950)] });

browse('latest drops: a table with column headers', async ({ page, open }) => {
  await open();
  const table = page.getByRole('table', { name: 'latest drops' });
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['date', 'model', 'order numbers', 'gain']);
  assert.equal((await table.locator('thead').boundingBox()).height, 0, 'and nothing to see');
});

browse('the order box shows focus as clearly as a button does', async ({ page, open }) => {
  await open();
  const outline = (selector) => page.locator(selector).evaluate((el) => {
    const { outlineStyle, outlineWidth, outlineColor, outlineOffset } = getComputedStyle(el);
    return [outlineStyle, outlineWidth, outlineColor, outlineOffset].join(' ');
  });
  assert.match(await outline('.field'), /^none/);
  await page.focus('#theme-toggle');
  await press(page, 'Tab', 'Shift+Tab');
  const button = await outline('#theme-toggle');
  assert.match(button, /^dashed 1px/);
  await press(page, 'Tab', 'Tab');
  assert.equal(await outline('.field'), button);
  await press(page, 'Tab');
  assert.equal(await outline('.field').then((o) => o.split(' ')[0]), 'none');
  assert.equal(await outline('#model-chips label:first-child span'), button);
});

// WCAG AA: 4.5 for text, 3 for the edge of a control.
const lowContrast = () => {
  const rgb = (color) => color.match(/[\d.]+/g).map(Number);
  const luminance = (color) => rgb(color).slice(0, 3)
    .map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const behind = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const color = getComputedStyle(e).backgroundColor;
      if (rgb(color)[3] !== 0) return color;
    }
    return 'rgb(255, 255, 255)';
  };
  const low = [];
  const check = (what, color, el, least) => {
    const [a, b] = [color, behind(el)].map(luminance).sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    if (ratio < least) low.push(`${what}: ${ratio.toFixed(2)}`);
  };
  for (const el of document.querySelectorAll('body *')) {
    const words = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data.trim()).join('');
    if (!words || !el.checkVisibility() || el.closest('script, .sr-only, [aria-hidden=true], input:disabled + *')) continue;
    check(words, getComputedStyle(el)[el.closest('svg') ? 'fill' : 'color'], el, 4.5);
  }
  const input = document.querySelector('#order-input');
  check('placeholder', getComputedStyle(input, '::placeholder').color, input, 4.5);
  for (const el of document.querySelectorAll('.field, .theme-toggle, input:enabled:not(:checked) + span')) {
    check(`edge of ${el.textContent}`, getComputedStyle(el).borderTopColor, el.parentElement, 3);
  }
  return low;
};
for (const colorScheme of ['light', 'dark']) {
  browse(`contrast: ${colorScheme} theme`, async ({ page, open }) => {
    await open('?block=3030&sku=rainbow-pro');
    await page.fill('#order-input', '');
    await track(page); // so that the error is on show too
    await page.hover('.chip input:checked');
    assert.deepEqual(await page.evaluate(lowContrast), []);
  }, { colorScheme, updated: hoursAgo(100) });
}

// ---------- small phones ----------

const LONG_NAME = 'Limited Edition Forest Green Max 512';
const LONG_NAMES = [
  ...LINKED,
  drop('2026-02-19', LONG_NAME, 2990, 2995),
  drop('2026-02-21', LONG_NAME, 2995, 3015),
  drop('2026-02-21', 'Superlongunbrokenmodelnamethatneverends', 2995, 3014), // three lines, next to three
  drop('2026-02-19', 'Superlongunbrokenmodelnamethatneverends', 2990, 2995),
  drop('2026-02-21', 'Midnight Max 512', 2995, 3021), // 16 characters: just fits
  drop('2026-02-21', 'Jade Green Max 512', 2995, 3022), // too long, and hard to tell
  drop('2026-02-21', 'Jade Grey Max Pro 512', 2995, 3023), // from this one
];
const PHONES = [320, 390];
const WIDTHS = [...PHONES, 1280];
const atWidth = (page, width) => page.setViewportSize({ width, height: 800 });
const chartSvg = (page) => page.locator('#chart-wrap svg');

// Everything wrong with how the charts' text is laid out on the screen.
const badChartText = () => {
  const bad = [];
  // Boxes are a little taller than the letters in them.
  const letters = ({ left, right, top, bottom }) => ({ left, right, top: top + 1, bottom: bottom - 1 });
  const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  for (const svg of document.querySelectorAll('#chart-wrap svg, #spark-wrap svg')) {
    const box = svg.getBoundingClientRect();
    const scale = svg.getScreenCTM().a;
    const texts = [...svg.querySelectorAll('text')].map((el) => ({ el, text: el.textContent, box: el.getBoundingClientRect() }));
    for (const { el, text, box: b } of texts) {
      const size = parseFloat(getComputedStyle(el).fontSize) * scale;
      if (size < 9.99) bad.push(`${text} is ${size.toFixed(1)}px`);
      if (b.left < box.left || b.right > box.right || b.top < box.top - 1 || b.bottom > box.bottom) bad.push(`${text} is cut off`);
      for (const line of svg.querySelectorAll('line[stroke-dasharray]')) {
        if (hit(line.getBoundingClientRect(), b)) bad.push(`the line runs through ${text}`);
      }
    }
    texts.forEach((a, i) => texts.slice(i + 1).forEach((b) => {
      if (hit(letters(a.box), letters(b.box))) bad.push(`${a.text} overlaps ${b.text}`);
    }));
  }
  return bad;
};

// Chrome on Linux rounds each letter of JetBrains Mono up to a whole pixel, 7 at
// this size. That is as wide as it gets, so the fallback font is spaced to match.
const wideFont = (route) => route.fulfill({ contentType: 'text/css', body: 'svg text { letter-spacing: 0.4px; }' });

for (const width of WIDTHS) {
  browse(`charts: readable at ${width} px, wherever the order is`, async ({ page, open }) => {
    await atWidth(page, width);
    let gaps = 0;
    for (const block of [1000, 2965, 3030, 3215, 3225, 9999]) {
      await open(`?block=${block}&sku=rainbow-max-512`); // the longest name there is today
      assert.deepEqual(await page.evaluate(badChartText), [], `block ${block}`);
      const lines = page.locator('#chart-wrap line[stroke-dasharray]');
      assert.ok(await lines.count() > 0, 'the marker is there');
      if (await lines.count() > 1) gaps += 1;
    }
    assert.ok(gaps > 0, 'at least one order had numbers in its way');
    if (width < 1280) return;
    assert.match(await chartSvg(page).getAttribute('viewBox'), /^0 0 460 /, 'a desktop keeps its drawing');
    assert.equal((await chartSvg(page).boundingBox()).width, 608);
  }, { drops: [...LINKED, drop('2026-02-17', 'Rainbow Max 512', 2990, 3000), drop('2026-02-21', 'Rainbow Max 512', 3000, 3010)], font: width < 1280 ? wideFont : undefined });

  browse(`long model names fit at ${width} px`, async ({ page, open }) => {
    await atWidth(page, width);
    await open('?block=3115&sku=limited-edition-forest-green-max-512');
    assert.deepEqual(await page.evaluate(badChartText), []);
    const chart = await chartText(page);
    assert.ok(chart.includes('midnight max 512'), 'on one line where there is room');
    for (const lines of [
      ['jade green max', '512'],
      ['jade grey max pro', '512'],
      ['superlongunbroken', 'modelnamethatneve', 'rends'],
      ['limited edition', 'forest green max', '512 *'],
    ]) {
      const i = chart.indexOf(lines[0]);
      assert.deepEqual(chart.slice(i, i + lines.length), lines, 'nothing of a name is lost');
    }
    const scrollWidth = () => page.evaluate(() => document.documentElement.scrollWidth);
    assert.equal(await scrollWidth(), width, 'no sideways scrolling');
    await open('?block=3115&sku=superlongunbrokenmodelnamethatneverends');
    assert.equal(await scrollWidth(), width);
    assert.deepEqual(await page.evaluate(badChartText), []);
  }, { drops: LONG_NAMES });

  browse(`header and latest drops at ${width} px`, async ({ page, open }) => {
    await atWidth(page, width);
    await open('?block=3030&sku=rainbow-pro');
    for (const colorScheme of ['light', 'dark']) { // the button's word changes, and its width
      await page.emulateMedia({ colorScheme });
      await page.locator('#theme-toggle', { hasText: colorScheme === 'dark' ? 'light' : 'dark' }).waitFor();
      const [title, button] = await page.evaluate(() => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector('h1'));
        return [range, document.querySelector('#theme-toggle')].map((x) => x.getBoundingClientRect().toJSON());
      });
      assert.ok(title.right + 4 <= button.left, `the title ends at ${title.right}, the button starts at ${button.left}`);
    }
    const broken = await page.locator('.log__range, .log__model').evaluateAll((cells) => cells.flatMap((td) => {
      const node = td.firstChild;
      const parts = td.matches('.log__range') ? [node.data] : node.data.split(' ');
      return parts.filter((part) => {
        const range = document.createRange();
        range.setStart(node, node.data.indexOf(part));
        range.setEnd(node, node.data.indexOf(part) + part.length);
        return new Set([...range.getClientRects()].map((r) => r.top)).size > 1;
      });
    }));
    assert.deepEqual(broken, [], 'no order-number range and no word is split over two lines');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }, { drops: [...LINKED, drop('2026-02-21', 'Rainbow Max 512', 3000, 3010)] });
}

browse('charts: redrawn when the width changes, and only then', async ({ page, open }) => {
  await atWidth(page, 320);
  await open('?block=3030&sku=rainbow-pro');
  const mark = () => chartSvg(page).evaluate((svg) => { svg.dataset.seen = 'yes'; });
  const redrawn = async () => {
    await page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); }));
    return await chartSvg(page).getAttribute('data-seen') === null;
  };
  await mark();
  await page.setViewportSize({ width: 320, height: 600 }); // an address bar coming or going
  assert.equal(await redrawn(), false);
  await atWidth(page, 420);
  assert.equal(await redrawn(), true);
  assert.deepEqual(await page.evaluate(badChartText), []);
  for (const svg of ['#chart-wrap svg', '#spark-wrap svg']) {
    assert.match(await page.getAttribute(svg, 'viewBox'), /^0 0 388 /);
  }
  await atWidth(page, 900);
  assert.equal(await redrawn(), true);
  await mark();
  await atWidth(page, 1280);
  assert.equal(await redrawn(), false, 'the desktop drawing scales by itself');
  await atWidth(page, 320);
  assert.equal(await redrawn(), true);
  assert.deepEqual(await page.evaluate(badChartText), []);
});

let sendFont;
const fontHeld = new Promise((resolve) => { sendFont = resolve; });
browse('web font: the page paints without it, then takes it up', async ({ page, requests }) => {
  await page.addInitScript(() => {
    new PerformanceObserver(() => { window.painted = true; }).observe({ type: 'paint', buffered: true });
  });
  await page.goto(`${origin}/?block=3030&sku=rainbow-pro`, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.painted);
  await page.locator('#meta-line:not(:empty)').waitFor();
  assert.deepEqual(await eta(page), RAINBOW_PRO_3030);
  const arrived = () => page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--font-arrived'));
  assert.equal(await arrived(), '');
  sendFont();
  await page.waitForFunction(() => getComputedStyle(document.body).getPropertyValue('--font-arrived') === 'yes');

  const asked = requests.filter((url) => url.startsWith('https:'));
  assert.equal(asked.length, 1);
  const font = new URL(asked[0]).searchParams;
  assert.equal(font.get('display'), 'swap');
  const used = await page.evaluate(() => [...new Set([...document.querySelectorAll('body, body *')]
    .filter((el) => el.checkVisibility()).map((el) => getComputedStyle(el).fontWeight))].sort());
  assert.equal(font.get('family'), `JetBrains Mono:wght@${used.join(';')}`);
}, {
  font: async (route) => {
    await fontHeld;
    await route.fulfill({ contentType: 'text/css', body: 'body { --font-arrived: yes; }' });
  },
});
