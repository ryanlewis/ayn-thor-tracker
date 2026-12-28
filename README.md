# ayn-thor-tracker

Unofficial shipment tracker for the [AYN Thor](https://www.ayntec.com/products/ayn-thor) gaming handheld. AYN publishes shipped order-number ranges per model on their [shipment dashboard](https://www.ayntec.com/pages/shipment-dashboard); this scrapes that page, keeps an append-only history, and renders each model's shipping *frontier* on the shared order-number line — with a marker for your own order and an ETA estimate.

**Live:** https://thor.rlew.io

Enter your order number (only the first 4 digits are kept — one "block" = 100 orders, matching the `xx`-masked ranges AYN publishes) and pick your model. Your view is bookmarkable: `?block=2761&sku=rainbow-pro`.

Not affiliated with AYN. Estimates only — extrapolated from published ranges.

## How it works

- A scheduled GitHub Action (`update.yml`, twice daily) fetches the dashboard, parses the dated drops, merges them into `public/data.json`, commits, and deploys to Cloudflare Workers (static assets).
- **The repo is the canonical history.** The live page trims its own older entries (observed 2026-08: everything before 2026-07-03 disappeared), so history is merge-only — a fetch can add drops but never remove them. `public/data.json` ships with seed data that is no longer recoverable from the page.
- The site is dependency-free vanilla JS + hand-rolled SVG, styled after the shout.sh design system (monochrome terminal).

### Parsing

The page is a flat list of paragraphs: a `YYYY/M/D` date heading, then lines like `AYN Thor White Max（512）: 2580xx--2627xx`. Text is normalised first (full-width punctuation, `&nbsp;`, whitespace), then matched. AYN's known colours and models are recognised in any case, word order and spelling of 512 (`PRO black`, `Black Max (512GB)`); other names are treated as new SKUs, not errors. See `scripts/parse.mjs` and the quirks covered in `tests/parse.test.mjs`.

A wrong date would stay for good, so a Thor row that cannot be read or dated with certainty is left out: an impossible date, one in the future or before the stored history, or a row below a line that may be a date but is not a clear heading. Each one is a warning on the workflow run.

So is a row whose order numbers cannot be right: a range that runs backwards, a `to` too far above the line on the row's date, or a `from` more than 600 blocks below the lowest ever seen. The line is where the second-highest model stood in the stored history, so one wrong row cannot move it. Too far is 600 blocks or, once that model has stood there for over 30 days, 20 for each day of it. A row that is already stored is never refused. If AYN really does jump further, raise `HEADROOM`, or `HEADROOM_PER_DAY` for the growth, in `scripts/parse.mjs`.

The first time such a row turns up, the run also fails and sends an alert, after the good rows are committed and deployed. Once the alert is accepted, the row goes into `scripts/refused-rows.json` and does not alert again; an alert that is not accepted is sent again by the next run. The jobs keep that file up to date: do not add rows by hand, or they never alert.

### Metrics

- **Frontier** = running max `to` per SKU. Order numbers are one global sequence swept per-SKU, so frontier movement is the throughput — never sum range widths across SKUs.
- **Rates** = frontier gain per day, both overall and "active" (excluding whole-line gaps > 4 days — AYN paused entirely 2026-07-18 → 2026-08-06).
- **ETA** = remaining blocks / rate. The headline date is halfway between the active and overall rates, with a relative phrasing ("about 6 weeks away"). The window runs from the active-rate date to the overall-rate date, plus a long wait at each end: one longer than about four in five of the model's own waits between drops (a model with fewer than three takes at least the figure for all models). `node scripts/replay.mjs` replays the history to show how often the window was right.
- **Sweep pace** (the "latest drops" panel) = frontier movement per day summed across SKUs, trailing ~14 active days vs lifetime. Frontier gain, not slice widths — AYN republishes overlapping slices, which would double-count. Context only; ETAs use the viewer's own SKU rate.

## Development

```sh
npm test        # parser tests (node --test)
npm run fetch   # one live fetch+merge into public/data.json
npm run serve   # serve public/ on :8787
```

## Deploy setup (once)

Both workflows deploy through a `cloudflare` environment whose deployment branch policy is `main` only, so the token is never exposed to runs on other branches:

| Name | Kind | Purpose |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | environment secret | Workers deploy (edit permission) |
| `CLOUDFLARE_ACCOUNT_ID` | environment variable | Workers deploy (not sensitive) |
| `HUBBUB_ALERT_KEY` | environment secret | hubbub bearer key; `POST /v1/notify` when an update fails or AYN publishes a row that cannot be used (optional) |

`cloudflare.config.ts` binds the custom domain `thor.rlew.io` (zone must be on the same Cloudflare account); `wrangler.config.ts` points the Worker at `public/`. CI deploys with `npx cf deploy`. A merge and a data update take turns and always deploy the newest `main`, so neither can put older code or data back on the site. Without the CF token, the workflows still fetch and commit data — deploy steps are skipped.

## Politeness

One GET per scheduled run, identified User-Agent, no crawling. The page updates at most once a day; the cron runs twice daily only to tolerate a missed run.
