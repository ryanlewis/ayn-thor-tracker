// Runs the real steps of update.yml, in order and honouring each `if:`, in a
// temporary clone with a local remote. AYN's page is the saved fixture, and
// npm, npx and curl are fakes, the only ones on PATH: nothing leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const REPO = new URL('..', import.meta.url).pathname;
const WORKFLOW = readFileSync(join(REPO, '.github/workflows/update.yml'), 'utf8');
const FIXTURE = readFileSync(join(REPO, 'tests/fixtures/dashboard-2026-12-25.html'), 'utf8');

// Just enough YAML for this file's steps; anything else is an error.
function readSteps(yaml) {
  const lines = yaml.slice(yaml.indexOf('\n    steps:\n') + 12).split('\n');
  const steps = [];
  let map; // the env: or with: being filled
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(#.*)?$/.test(lines[i])) continue;
    const [, indent, dash, key, raw] = /^( +)(- )?([\w-]+):(?: (.*))?$/.exec(lines[i]) ?? assert.fail(lines[i]);
    const value = raw?.replace(/ #.*$/, '');
    if (dash) steps.push({ env: {} });
    const step = steps.at(-1);
    if (indent.length === 10) map[key] = value;
    else if (key === 'env' || key === 'with') map = step[key] = {};
    else if (value === '|') {
      const block = [];
      while (/^( {10}|\s*$)/.test(lines[i + 1] ?? '-')) block.push(lines[++i].slice(10));
      step.run = block.join('\n');
    } else step[key] = value;
  }
  return steps;
}

const SECRETS = { HUBBUB_ALERT_KEY: 'test-key', CLOUDFLARE_API_TOKEN: 'cf-token' };
const VARS = { CLOUDFLARE_ACCOUNT_ID: 'cf-account' };

const row = (date, text) => `<p><strong>${date}</strong></p>\n<p>${text}</p>\n`;
const BAD = 'AYN Thor White Max（512）: 3190xx--3480xx';
const BAD_ROW = 'AYN Thor White Max(512): 3190xx--3480xx';
const GOOD = row('2026/12/05', 'AYN Thor Black Lite: 3397xx--3499xx');
// New rows go at the bottom of AYN's page.
const pageWith = (...rows) => FIXTURE.replace(/(?=<p>\s*<\/p>\s*<p>\s*<\/p>\s*<p><br><\/p>)/, rows.join(''));

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'thor-update-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const bin = join(dir, 'bin');
  const remote = join(dir, 'remote.git');
  mkdirSync(bin);
  for (const tool of ['git', 'bash', 'date']) {
    const found = process.env.PATH.split(delimiter).map((p) => join(p, tool)).find(existsSync);
    symlinkSync(found, join(bin, tool));
  }
  symlinkSync(process.execPath, join(bin, 'node'));
  // Each fake logs its call, whether it could see the alert key, and what was
  // on the remote at that moment.
  for (const tool of ['npm', 'npx', 'curl']) {
    writeFileSync(join(bin, tool), `#!/bin/bash
echo "${tool} $* | key:\${HUBBUB_KEY:+seen} | $(git --git-dir=${remote} log -1 --format=%s main)" >> "${dir}/calls"
if [ ${tool} = curl ]; then for a; do case $a in @*) echo "$(<"\${a#@}")" >> "${dir}/alerts";; esac; done; fi
[ "$FAIL" != ${tool} ]
`);
    chmodSync(join(bin, tool), 0o755);
  }
  writeFileSync(join(dir, 'stub.mjs'), `import { readFileSync } from 'node:fs';
globalThis.fetch = async () => {
  if (process.env.FAIL === 'fetch') throw new Error('no network');
  return new Response(readFileSync(${JSON.stringify(join(dir, 'page.html'))}));
};\n`);
  const env = {
    PATH: bin, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    NODE_OPTIONS: `--import=${join(dir, 'stub.mjs')}`,
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'ryanlewis/ayn-thor-tracker', GITHUB_RUN_ID: '42',
  };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const seed = join(dir, 'seed');
  cpSync(join(REPO, 'scripts'), join(seed, 'scripts'), { recursive: true });
  mkdirSync(join(seed, 'public'));
  copyFileSync(join(REPO, 'public/data.json'), join(seed, 'public/data.json'));
  writeFileSync(join(seed, 'scripts/refused-rows.json'), '[]\n');
  copyFileSync(join(REPO, 'package.json'), join(seed, 'package.json'));
  git('init', '-q', '--bare', '-b', 'main', remote);
  git('init', '-q', '-b', 'main', seed);
  git('-C', seed, 'add', '.');
  git('-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed');
  git('-C', seed, 'push', '-q', remote, 'main');

  let runs = 0;
  const onRemote = (path) => git(`--git-dir=${remote}`, 'show', `main:${path}`);
  // One run of the job in a fresh checkout. `fail` breaks one tool.
  function runJob(page, { fail = '', vars = VARS, steps = readSteps(WORKFLOW) } = {}) {
    const work = join(dir, `run${++runs}`);
    const temp = join(dir, `temp${runs}`);
    mkdirSync(temp);
    git('clone', '-q', remote, work);
    writeFileSync(join(dir, 'page.html'), page);
    for (const file of ['calls', 'alerts']) writeFileSync(join(dir, file), '');
    if (fail === 'push') {
      writeFileSync(join(remote, 'hooks/pre-receive'), '#!/bin/bash\nexit 1\n');
      chmodSync(join(remote, 'hooks/pre-receive'), 0o755);
    } else rmSync(join(remote, 'hooks/pre-receive'), { force: true });

    let ok = true;
    const outcomes = {}; // by step id
    const ran = [];
    let failedStep;
    const evaluate = (expression) => {
      const steps = new Proxy(outcomes, { get: (all, id) => all[id] ?? { outputs: {} } });
      const f = new Function('steps', 'vars', 'secrets', 'failure', 'success', `return (${expression})`);
      const string = (o) => new Proxy(o, { get: (all, name) => all[name] ?? '' });
      return f(steps, string(vars), string(SECRETS), () => !ok, () => ok);
    };
    for (const step of steps) {
      if (step.uses) continue; // checkout and setup-node: done above
      const condition = step.if ?? 'success()';
      const run = evaluate(/\b(failure|success|always)\(\)/.test(condition) ? condition : `success() && (${condition})`);
      const outputs = {};
      let outcome = 'skipped';
      if (run) {
        const output = join(temp, `output${ran.length}`);
        writeFileSync(output, '');
        writeFileSync(join(temp, 'step.sh'), step.run);
        const stepEnv = Object.fromEntries(
          Object.entries(step.env).map(([k, v]) => [k, v.replace(/\$\{\{(.*?)\}\}/g, (_, e) => evaluate(e) ?? '')]),
        );
        const r = spawnSync(join(bin, 'bash'), ['-e', join(temp, 'step.sh')], {
          cwd: work, encoding: 'utf8',
          env: { ...env, FAIL: fail, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, ...stepEnv },
        });
        for (const l of readFileSync(output, 'utf8').split('\n').filter(Boolean)) {
          outputs[l.slice(0, l.indexOf('='))] = l.slice(l.indexOf('=') + 1);
        }
        outcome = r.status === 0 ? 'success' : 'failure';
        ran.push({ name: step.name, outcome, stdout: r.stdout, stderr: r.stderr });
        if (r.status !== 0) {
          ok = false;
          failedStep ??= step.name;
        }
      }
      if (step.id) outcomes[step.id] = { outputs, outcome };
    }
    const read = (file) => readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean);
    return { ok, failedStep, ran, calls: read('calls'), alerts: read('alerts').map((a) => JSON.parse(a)) };
  }
  return { runJob, onRemote };
}

const FAIL_STEP = 'Fail on a new bad row in AYN\'s data';
const RUN_URL = 'https://github.com/ryanlewis/ayn-thor-tracker/actions/runs/42';

test('a bad row: good rows are committed and deployed, then the job fails, once', (t) => {
  const { runJob, onRemote } = setup(t);
  const page = pageWith(GOOD, row('2026/1/5', BAD));
  const first = runJob(page);

  assert.match(onRemote('public/data.json'), /"date":"2026-12-05","sku":"Black Lite","from":3397,"to":3499/);
  assert.doesNotMatch(onRemote('public/data.json'), /3480/);
  assert.deepEqual(JSON.parse(onRemote('scripts/refused-rows.json')), [BAD_ROW]);
  // The deploy saw the data commit on the remote, and came before the failure.
  assert.equal(first.calls.length, 3);
  assert.match(first.calls[0], /^npm ci --ignore-scripts \| key: \| data: /);
  assert.match(first.calls[1], /^npx cf deploy \| key: \| data: /);
  assert.match(first.calls[2], /^curl .*https:\/\/notify\.rlew\.io\/v1\/notify \| key:seen \| data: /);
  assert.deepEqual(first.ran.map((s) => `${s.name}: ${s.outcome}`), [
    'Fetch and merge: success', 'Commit if changed: success', 'Install: success', 'Deploy to Cloudflare: success',
    `${FAIL_STEP}: failure`, 'Alert hubbub on failure: success',
  ]);
  assert.deepEqual(first.alerts, [{
    title: "AYN's data has a bad Thor row",
    message: `The update worked: every good row is saved and on the site. This row on AYN's dashboard could not be used, so it was left out:

${BAD_ROW}
Why: after "2026/1/5", date before our history starts (2026-06-15)

You will not be told about it again while it stays on the page.

AYN's page: https://www.ayntec.com/pages/shipment-dashboard
This run: ${RUN_URL}`,
    priority: 'high',
  }]);

  const second = runJob(page);
  assert.equal(second.ok, true);
  assert.deepEqual(second.alerts, []);
  assert.equal(second.calls.length, 2); // still installs and deploys
});

test('no bad row: green and silent', (t) => {
  const { runJob, onRemote } = setup(t);
  const r = runJob(pageWith(GOOD));
  assert.equal(r.ok, true);
  assert.deepEqual(r.alerts, []);
  assert.equal(onRemote('scripts/refused-rows.json'), '[]');
});

test('a row alerts once, whatever happens around it', (t) => {
  const { runJob, onRemote } = setup(t);
  const seen = () => JSON.parse(onRemote('scripts/refused-rows.json'));
  assert.equal(runJob(pageWith(row('2026/1/5', BAD))).alerts.length, 1);
  // another line ends the day, then another reason
  assert.equal(runJob(pageWith(row('2026/1/5 Batch 3', BAD))).ok, true);
  assert.equal(runJob(pageWith(row('2026/2/30', BAD))).ok, true);
  // a second bad row: only the new one is named
  const other = 'AYN Thor Black Pro: 3410xx--3500xx';
  const two = runJob(pageWith(row('2026/1/5', BAD), `<p>${other}</p>`));
  assert.equal(two.failedStep, FAIL_STEP);
  assert.match(two.alerts[0].message, /3410xx--3500xx/);
  assert.doesNotMatch(two.alerts[0].message, /3190xx/);
  assert.deepEqual(seen(), [BAD_ROW, other]);
  // corrected: published, and off the list
  assert.equal(runJob(pageWith(row('2026/12/05', BAD))).ok, true);
  assert.deepEqual(seen(), []);
  assert.match(onRemote('public/data.json'), /"sku":"White Max 512","from":3190,"to":3480/);
  // bad again later: that is news
  assert.equal(runJob(pageWith(row('2026/1/5', BAD))).alerts.length, 1);
});

test('several new rows: the first three and the count', (t) => {
  const { runJob } = setup(t);
  const rows = [1, 2, 3, 4, 5].map((n) => `<p>AYN Thor Black Max: 35${n}0xx--35${n}5xx</p>`).join('');
  const { alerts: [alert] } = runJob(pageWith('<p>2026/1/5</p>', rows, rows));
  assert.equal(alert.title, "AYN's data has 5 bad Thor rows");
  assert.match(alert.message, /3510xx[^]*3520xx[^]*3530xx[^]*and 2 more/);
  assert.doesNotMatch(alert.message, /3540xx/);
});

test('a failed deploy has its own alert, which still names the bad row', (t) => {
  const { runJob } = setup(t);
  const page = pageWith(row('2026/1/5', BAD));
  for (const [fail, step] of [['npx', 'Deploy to Cloudflare'], ['npm', 'Install']]) {
    const r = setup(t).runJob(page, { fail });
    assert.equal(r.failedStep, step);
    assert.equal(r.alerts.length, 1);
    assert.equal(r.alerts[0].title, 'ayn-thor-tracker update failed');
    assert.match(r.alerts[0].message, /^The new data is saved in the repo, but it could not be deployed/);
    assert.ok(r.alerts[0].message.includes(BAD_ROW));
  }
  runJob(page, { fail: 'npx' });
  const next = runJob(page);
  assert.equal(next.ok, true);
  assert.match(next.calls.at(-1), /^npx cf deploy/);
});

test('a failed push alerts, and the bad row alerts again next time', (t) => {
  const { runJob, onRemote } = setup(t);
  const page = pageWith(row('2026/1/5', BAD));
  const r = runJob(page, { fail: 'push' });
  assert.equal(r.failedStep, 'Commit if changed');
  assert.match(r.alerts[0].message, /^The new data could not be committed and pushed/);
  assert.ok(r.alerts[0].message.includes(BAD_ROW));
  assert.equal(r.calls.length, 1); // the alert, no deploy
  assert.equal(onRemote('scripts/refused-rows.json'), '[]');
  assert.equal(runJob(page).failedStep, FAIL_STEP);
});

test('nothing usable on the page: every run says so and names a refused row', (t) => {
  const { runJob, onRemote } = setup(t);
  const before = onRemote('public/data.json');
  for (let i = 0; i < 2; i++) {
    const r = runJob(row('2026/1/5', BAD));
    assert.equal(r.failedStep, 'Fetch and merge');
    assert.equal(r.alerts[0].title, 'ayn-thor-tracker update failed');
    assert.match(r.alerts[0].message, /^No Thor row on AYN's dashboard could be used, so nothing was updated/);
    assert.ok(r.alerts[0].message.includes(BAD_ROW));
  }
  assert.doesNotMatch(runJob('<p>Sold out</p>').alerts[0].message, /left out/);
  assert.equal(onRemote('public/data.json'), before);
});

test('a failed fetch, or a script that dies, has an alert that fits', (t) => {
  const { runJob } = setup(t);
  assert.match(
    runJob('', { fail: 'fetch' }).alerts[0].message,
    /^AYN's dashboard could not be fetched \(no network\), so nothing was updated\./,
  );
  const broken = (name, run) => readSteps(WORKFLOW).map((s) => (s.name === name ? { ...s, run } : s));
  assert.match(
    runJob('', { steps: broken('Fetch and merge', 'exit 1') }).alerts[0].message,
    /^The fetch step crashed/,
  );
  // setup-node failed: nothing of ours ran
  const early = [{ name: 'Set up', run: 'exit 1', env: {} }, ...readSteps(WORKFLOW)];
  assert.match(runJob('', { steps: early }).alerts[0].message, /^The job failed before it could fetch anything\./);
  // no script at all, as when the checkout fails
  const [alert] = runJob('', { steps: broken('Fetch and merge', 'git rm -rqf scripts; exit 1') }).alerts;
  assert.equal(alert.title, 'ayn-thor-tracker update failed');
  assert.match(alert.message, /^The job failed and could not say why\. /);
});

test('an alert that cannot be sent leaves the job red for the same reason', (t) => {
  const r = setup(t).runJob(pageWith(row('2026/1/5', BAD)), { fail: 'curl' });
  assert.equal(r.failedStep, FAIL_STEP);
  assert.equal(r.ran.at(-1).outcome, 'success');
});

test('without a Cloudflare account the alert does not claim a deploy', (t) => {
  const r = setup(t).runJob(pageWith(row('2026/1/5', BAD)), { vars: {} });
  assert.equal(r.failedStep, FAIL_STEP);
  assert.match(r.alerts[0].message, /^The update worked: every good row is saved\. /);
});

test('hostile row text stays text, within what hubbub accepts', (t) => {
  const { runJob, onRemote } = setup(t);
  const evil = `$(touch pwned) \`touch pwned\` "; exit; ' \\ \${{ secrets.HUBBUB_ALERT_KEY }}`;
  const rows = [1, 2, 3, 4].map((n) => `<p>AYN Thor ${evil}: 35${n}0xx ${'\u{1F600}'.repeat(5000)}</p>`);
  const r = runJob(pageWith(`<p>9 ${'\u{1F600}'.repeat(5000)}</p>`, ...rows), { fail: 'npx' });
  const [{ title, message }] = r.alerts;
  assert.ok(message.includes(evil));
  assert.match(message, /Why: after "9 \u{1F600}/u);
  assert.ok(Buffer.byteLength(title) <= 256 && Buffer.byteLength(message) <= 4096, `${Buffer.byteLength(message)} bytes`);
  assert.ok(!r.calls.some((c) => c.includes('AYN Thor')));
  assert.ok(onRemote('scripts/refused-rows.json').length < 5000);
  assert.throws(() => onRemote('pwned'));
});

test('no script in the workflow holds an expression, and only the alert has the key', () => {
  for (const step of readSteps(WORKFLOW).filter((s) => s.run)) {
    assert.doesNotMatch(step.run, /\$\{\{/, step.name);
    assert.equal(JSON.stringify(step.env).includes('HUBBUB'), step.name === 'Alert hubbub on failure', step.name);
  }
  assert.equal(WORKFLOW.match(/secrets\.HUBBUB_ALERT_KEY/g).length, 1);
});
