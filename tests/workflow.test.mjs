// Runs the real steps of update.yml and deploy.yml, in order and honouring each
// `if:`, in a temporary clone with a local remote. AYN's page is the saved fixture, and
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
const DEPLOY = readFileSync(join(REPO, '.github/workflows/deploy.yml'), 'utf8');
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

// The `concurrency:` of a whole workflow.
function readConcurrency(yaml) {
  const [, group, block] = /^concurrency:(?: (\S+))?\n((?: {2}.*\n)*)/m.exec(yaml) ?? [];
  return { group, ...Object.fromEntries([...(block ?? '').matchAll(/^ {2}([\w-]+): (\S+)/gm)].map((m) => [m[1], m[2]])) };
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
  const site = join(dir, 'site'); // what a deploy put on the site
  mkdirSync(bin);
  mkdirSync(site);
  for (const tool of ['git', 'bash', 'date', 'cat', 'cp']) {
    const found = process.env.PATH.split(delimiter).map((p) => join(p, tool)).find(existsSync);
    symlinkSync(found, join(bin, tool));
  }
  // The clone has no tests, unless a merge adds one: no need to start the runner.
  writeFileSync(join(bin, 'node'), `#!/bin/bash
[ "$*" = --test ] && [ ! -e broken.test.mjs ] && exit 0
exec "${process.execPath}" "$@"
`);
  chmodSync(join(bin, 'node'), 0o755);
  // Each fake logs its call, whether it could see the alert key, and what was
  // on the remote at that moment.
  for (const tool of ['npm', 'npx', 'curl']) {
    writeFileSync(join(bin, tool), `#!/bin/bash
echo "${tool} $* | key:\${HUBBUB_KEY:+seen} | $(git --git-dir=${remote} log -1 --format=%s main)" >> "${dir}/calls"
if [ ${tool} = curl ]; then
  for a; do
    case $a in @*) echo "$(<"\${a#@}")" >> "${dir}/alerts";; esac
    if [ "$last" = -o ]; then echo "$ANSWER" > "$a"; fi
    last=$a
  done
  printf %s "\${HTTP:-200}"
fi
[ "$FAIL" != ${tool} ] || exit 1
if [ ${tool} = npx ]; then cp -r public/. "${site}"; fi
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
  // Frozen data: a new drop from AYN must not be able to fail these tests.
  copyFileSync(join(REPO, 'tests/fixtures/data-2026-12-25.json'), join(seed, 'public/data.json'));
  writeFileSync(join(seed, 'scripts/refused-rows.json'), '{}\n');
  copyFileSync(join(REPO, 'public/lib.js'), join(seed, 'public/lib.js')); // used by parse.mjs
  copyFileSync(join(REPO, 'package.json'), join(seed, 'package.json'));
  git('init', '-q', '--bare', '-b', 'main', remote);
  git('init', '-q', '-b', 'main', seed);
  git('-C', seed, 'add', '.');
  git('-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed');
  git('-C', seed, 'push', '-q', remote, 'main');

  let runs = 0;
  const onRemote = (path) => git(`--git-dir=${remote}`, 'show', `main:${path}`);
  const head = () => git(`--git-dir=${remote}`, 'rev-parse', 'main');
  const onSite = (path) => readFileSync(join(site, path), 'utf8');
  // Somebody merges a change of this file.
  let merges = 0;
  function merge(path, change) {
    const clone = join(dir, `merge${++merges}`);
    git('clone', '-q', remote, clone);
    const file = join(clone, path);
    writeFileSync(file, change(existsSync(file) ? readFileSync(file, 'utf8') : ''));
    git('-C', clone, 'add', '.');
    git('-C', clone, '-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-qm', `merge ${merges}`);
    execFileSync('git', ['-C', clone, 'push', '-q'], { env: { ...env, MERGE: '1' }, stdio: 'pipe' });
  }
  // One run of a workflow, on a new machine. It stops before each step, with the
  // step's name. `fail` breaks one tool: 'push' every push of the data, and
  // 'push once' the first. `http` is hubbub's answer, `channels` what it says of
  // each channel, `sha` the commit the run was started for, `before` what
  // happens elsewhere just before a step.
  function* startJob(
    page,
    {
      fail = '', http = '200', channels = {}, sha = head(), vars = VARS, secrets = SECRETS, before = {},
      workflow = WORKFLOW, steps = readSteps(workflow),
    } = {},
  ) {
    const work = join(dir, `run${++runs}`);
    const temp = join(dir, `temp${runs}`);
    mkdirSync(temp);
    writeFileSync(join(dir, 'page.html'), page);
    for (const file of ['calls', 'alerts']) writeFileSync(join(dir, file), '');
    const hook = join(remote, 'hooks/pre-receive');
    rmSync(hook, { force: true });
    if (fail.startsWith('push')) {
      const tried = join(temp, 'push-tried');
      const refuse = fail === 'push' ? 'exit 1' : `[ -e "${tried}" ] || { : > "${tried}"; exit 1; }`;
      writeFileSync(hook, `#!/bin/bash\n[ -z "$MERGE" ] || exit 0\n${refuse}\n`);
      chmodSync(hook, 0o755);
    }

    let ok = true;
    const outcomes = {}; // by step id
    const ran = [];
    let failedStep;
    const evaluate = (expression) => {
      const steps = new Proxy(outcomes, { get: (all, id) => all[id] ?? { outputs: {} } });
      const f = new Function('steps', 'vars', 'secrets', 'failure', 'success', `return (${expression})`);
      const string = (o) => new Proxy(o, { get: (all, name) => all[name] ?? '' });
      return f(steps, string(vars), string(secrets), () => !ok, () => ok);
    };
    for (const step of steps) {
      yield step.name ?? step.uses;
      before[step.name]?.();
      if (step.uses?.startsWith('actions/checkout@')) {
        // Like the action: only the newest commit of a branch, or the run's own.
        git('clone', '-q', ...(step.with?.ref === 'main' ? ['--depth=1'] : []), `file://${remote}`, work);
        if (step.with?.ref !== 'main') git('-C', work, 'checkout', '-q', '-B', 'main', sha);
      }
      if (step.uses) continue; // node is there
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
          env: { ...env, FAIL: fail, HTTP: http, ANSWER: typeof channels === 'string' ? channels : JSON.stringify({ result: 'x', request_id: 'ok', channels }), RUNNER_TEMP: temp, GITHUB_OUTPUT: output, ...stepEnv },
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
      if (step.id === 'commit') rmSync(hook, { force: true }); // a later push must not slip through
    }
    const read = (file) => readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean);
    return { ok, failedStep, ran, calls: read('calls'), alerts: read('alerts').map((a) => JSON.parse(a)) };
  }
  function finish(job) {
    let next;
    do next = job.next(); while (!next.done);
    return next.value;
  }
  const runJob = (page, options) => finish(startJob(page, options));

  // Runs that overlap, by GitHub's documented rules for `concurrency`: the others
  // are triggered when the first is about to deploy. Those of its group wait, in
  // order; without `queue: max` a new one cancels the one that waits. Any other
  // runs from start to end meanwhile. Returns the results, undefined if cancelled.
  function overlap(page, first, ...others) {
    const start = (o) => startJob(page, o);
    const running = start(first);
    while (running.next().value !== 'Deploy to Cloudflare');
    const { group, queue } = readConcurrency(first.workflow);
    const results = [];
    let waiting = [];
    others.forEach((o, i) => {
      o.trigger?.();
      const mine = readConcurrency(o.workflow);
      if (!group || mine.group !== group) results[i + 1] = runJob(page, o);
      else waiting = [...(queue === 'max' && mine.queue === 'max' ? waiting : []), i];
    });
    results[0] = finish(running);
    for (const i of waiting) results[i + 1] = runJob(page, others[i]);
    return Array.from({ length: others.length + 1 }, (_, i) => results[i]);
  }
  return { runJob, onRemote, head, merge, onSite, overlap };
}

const FAIL_STEP = "Fail on a new bad row in AYN's data";
const ALERT_STEP = 'Alert hubbub on failure';
const LIST_STEP = 'List the bad rows alerted about';
const RUN_URL = 'https://github.com/ryanlewis/ayn-thor-tracker/actions/runs/42';

test('a bad row: good rows are committed and deployed, then the job fails, once', (t) => {
  const { runJob, onRemote } = setup(t);
  const page = pageWith(GOOD, row('2026/1/5', BAD));
  const first = runJob(page);

  assert.match(onRemote('public/data.json'), /"date":"2026-12-05","sku":"Black Lite","from":3397,"to":3499/);
  assert.doesNotMatch(onRemote('public/data.json'), /3480/);
  // The deploy saw the data commit on the remote, and came before the failure.
  assert.equal(first.calls.length, 3);
  assert.match(first.calls[0], /^npm ci --ignore-scripts \| key: \| data: \S+ fetch$/);
  assert.match(first.calls[1], /^npx cf deploy \| key: \| data: \S+ fetch$/);
  // The row was not on the list yet when the alert went out.
  assert.match(first.calls[2], /^curl .*https:\/\/notify\.rlew\.io\/v1\/notify \| key:seen \| data: \S+ fetch$/);
  assert.deepEqual(first.ran.map((s) => `${s.name}: ${s.outcome}`), [
    'Fetch and merge: success', 'Commit if changed: success', 'Tests: success', 'Install: success',
    'Deploy to Cloudflare: success',
    `${FAIL_STEP}: failure`, `${ALERT_STEP}: success`, `${LIST_STEP}: success`,
  ]);
  assert.deepEqual(JSON.parse(onRemote('scripts/refused-rows.json')), { [BAD_ROW]: 1 });
  assert.deepEqual(first.alerts, [{
    title: "AYN's data has a bad Thor row",
    message: `The update worked: every good row is saved and on the site. This row on AYN's dashboard could not be used, so it was left out:

${BAD_ROW}
Why: after "2026/1/5", date before our history starts (2026-06-15)

Later runs stay quiet about it once it is listed in scripts/refused-rows.json.

AYN's page: https://www.ayntec.com/pages/shipment-dashboard
This run: ${RUN_URL}`,
    priority: 'high',
  }]);

  const second = runJob(page);
  assert.equal(second.ok, true);
  assert.deepEqual(second.alerts, []);
  assert.equal(second.calls.length, 2); // still installs and deploys
});

test('a row with an implausible order number is left out and named', (t) => {
  const { runJob, onRemote } = setup(t);
  const page = pageWith(GOOD, '<p>AYN Thor black MAX: 3284xx--8396xx</p>');
  const r = runJob(page);
  assert.equal(r.failedStep, FAIL_STEP);
  assert.match(
    r.alerts[0].message,
    /\nAYN Thor black MAX: 3284xx--8396xx\nWhy: order numbers too high: at most 4058xx was expected on 2026-12-05\n/,
  );
  assert.match(onRemote('public/data.json'), /"from":3397,"to":3499/);
  assert.doesNotMatch(onRemote('public/data.json'), /8396/);
  assert.equal(runJob(page).ok, true);
});

test('no step may fail quietly', () => {
  assert.doesNotMatch(WORKFLOW, /continue-on-error/);
});

test('a long line above a bad row is shortened, not the reason', (t) => {
  const { runJob } = setup(t);
  const { alerts: [alert] } = runJob(pageWith(row(`2026/1/5 ${'updated '.repeat(40)}`, BAD)));
  assert.match(alert.message, /\nWhy: after "2026\/1\/5 updated [^"\n]*…", date before our history starts \(2026-06-15\)\n/);
});

test('no bad row: green and silent', (t) => {
  const { runJob, onRemote } = setup(t);
  const r = runJob(pageWith(GOOD));
  assert.equal(r.ok, true);
  assert.deepEqual(r.alerts, []);
  assert.equal(onRemote('scripts/refused-rows.json'), '{}');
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
  assert.deepEqual(seen(), { [BAD_ROW]: 1, [other]: 1 });
  // corrected: published, and off the list
  assert.equal(runJob(pageWith(row('2026/12/05', BAD))).ok, true);
  assert.deepEqual(seen(), {});
  assert.match(onRemote('public/data.json'), /"sku":"White Max 512","from":3190,"to":3480/);
  // bad again later: that is news
  assert.equal(runJob(pageWith(row('2026/1/5', BAD))).alerts.length, 1);
});

test('several new rows: the first three and the count', (t) => {
  const { runJob } = setup(t);
  const rows = [1, 2, 3, 4, 5].map((n) => `<p>AYN Thor Black Max: 35${n}0xx--35${n}5xx</p>`).join('');
  const { alerts: [alert] } = runJob(pageWith('<p>2026/1/5</p>', rows));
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
  const before = onRemote('public/data.json');
  const r = runJob(page, { fail: 'push' });
  assert.equal(r.failedStep, 'Commit if changed');
  assert.match(r.alerts[0].message, /^The new data could not be committed and pushed/);
  assert.ok(r.alerts[0].message.includes(BAD_ROW));
  assert.equal(r.calls.length, 1); // the alert, no deploy
  assert.equal(onRemote('public/data.json'), before);
  assert.equal(onRemote('scripts/refused-rows.json'), '{}');
  assert.equal(runJob(page).failedStep, FAIL_STEP);
});

const NEW_CODE = ['public/new.js', () => 'new\n'];
const NEW_DATA = /"date":"2026-12-05","sku":"Black Lite","from":3397,"to":3499/;

test('a deploy and an update that overlap leave the newest code and data on the site', (t) => {
  const update = { workflow: WORKFLOW };
  const deploy = { workflow: DEPLOY };
  const both = ({ onSite, onRemote }, results, name) => {
    assert.ok(results.every((r) => r?.ok), name);
    assert.match(onSite('data.json'), NEW_DATA, name);
    assert.equal(onSite('new.js'), 'new\n', name);
    assert.match(onRemote('public/data.json'), NEW_DATA, name);
    assert.equal(onRemote('public/new.js'), 'new', name);
  };

  let world = setup(t);
  world.merge(...NEW_CODE);
  both(world, world.overlap(pageWith(GOOD), deploy, update), 'the deploy first');

  world = setup(t);
  const trigger = () => world.merge(...NEW_CODE);
  both(world, world.overlap(pageWith(GOOD), update, { ...deploy, trigger }), 'the update first');

  // the merge lands while the update is fetching
  world = setup(t);
  both(world, world.overlap(pageWith(GOOD), { ...update, before: { 'Commit if changed': trigger } }, deploy), 'in the middle');
});

test('two quick merges do not cancel an update that waits', (t) => {
  const { merge, overlap, onSite } = setup(t);
  const deploy = { workflow: DEPLOY };
  const results = overlap(
    pageWith(GOOD), deploy, { workflow: WORKFLOW },
    { ...deploy, trigger: () => merge(...NEW_CODE) }, { ...deploy, trigger: () => merge('public/newer.js', () => 'newer') },
  );
  assert.deepEqual(results.map((r) => r?.ok), [true, true, true, true]);
  assert.match(onSite('data.json'), NEW_DATA);
  assert.equal(onSite('newer.js'), 'newer');
  for (const workflow of [WORKFLOW, DEPLOY]) {
    assert.deepEqual(readConcurrency(workflow), { group: 'site', queue: 'max' }); // so nothing running is cancelled either
  }
});

test('re-running an old deploy puts the newest data on the site', (t) => {
  const { runJob, head, onSite } = setup(t);
  const sha = head();
  assert.equal(runJob(pageWith(GOOD)).ok, true);
  assert.equal(runJob('', { workflow: DEPLOY, sha }).ok, true);
  assert.match(onSite('data.json'), NEW_DATA);
});

test('a push refused because of a merge is tried again on top of it', (t) => {
  for (const fail of ['', 'push once']) {
    const { runJob, merge, onRemote, onSite } = setup(t);
    const r = runJob(pageWith(GOOD), { fail, before: { 'Commit if changed': () => merge(...NEW_CODE) } });
    assert.equal(r.ok, true);
    assert.deepEqual(r.alerts, []);
    assert.match(onRemote('public/data.json'), NEW_DATA);
    assert.equal(onRemote('public/new.js'), 'new');
    assert.match(onSite('data.json'), NEW_DATA);
    assert.equal(onSite('new.js'), 'new\n');
  }
  // the list of bad rows, likewise
  const { runJob, merge, onRemote } = setup(t);
  runJob(pageWith(row('2026/1/5', BAD)), { before: { [LIST_STEP]: () => merge(...NEW_CODE) } });
  assert.deepEqual(JSON.parse(onRemote('scripts/refused-rows.json')), { [BAD_ROW]: 1 });
  assert.equal(onRemote('public/new.js'), 'new');
});

test('an update never deploys code whose tests fail', (t) => {
  const breakIt = ['broken.test.mjs', () => 'throw new Error();\n'];
  const page = pageWith(GOOD, row('2026/1/5', BAD));
  // merged while the update runs, or before it
  for (const early of [false, true]) {
    const { runJob, merge, onRemote, onSite } = setup(t);
    if (early) merge(...breakIt);
    const r = runJob(page, { before: early ? {} : { 'Commit if changed': () => merge(...breakIt) } });
    assert.equal(r.failedStep, 'Tests');
    assert.throws(() => onSite('data.json')); // no deploy
    assert.match(onRemote('public/data.json'), NEW_DATA);
    assert.equal(r.alerts.length, 1);
    assert.equal(r.alerts[0].title, 'ayn-thor-tracker update failed');
    assert.match(r.alerts[0].message, /^The new data is saved in the repo, but the tests failed, so it was not deployed and the site still shows the old data\./);
    assert.ok(r.alerts[0].message.includes(BAD_ROW));
    merge('broken.test.mjs', () => '\n');
    assert.equal(runJob(page).ok, true);
    assert.match(onSite('data.json'), NEW_DATA);
  }
});

test('a merge that conflicts with the new data wins, and an alert goes out', (t) => {
  const { runJob, merge, onRemote, onSite } = setup(t);
  const page = pageWith(GOOD, row('2026/1/5', BAD));
  const edit = (json) => json.replace(/"updated": ".*?"/, '"updated": "2026-12-25T12:00:00.000Z"');
  const r = runJob(page, { before: { 'Commit if changed': () => merge('public/data.json', edit) } });
  assert.equal(r.failedStep, 'Commit if changed');
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0].message, /^The new data could not be committed and pushed/);
  assert.ok(r.alerts[0].message.includes(BAD_ROW));
  assert.match(onRemote('public/data.json'), /2026-12-25T12:00:00\.000Z/);
  assert.doesNotMatch(onRemote('public/data.json'), NEW_DATA);
  assert.equal(onRemote('scripts/refused-rows.json'), '{}');
  assert.throws(() => onSite('data.json')); // no deploy
  // the next run has it all
  assert.equal(runJob(page).failedStep, FAIL_STEP);
  assert.match(onSite('data.json'), NEW_DATA);
});

// GitHub cancels a job at its time limit, and then no failure() step runs. A
// step at its limit fails, so the alert goes out.
test('every job has a time limit, and each step of the update its own', () => {
  const limit = (yaml) => Number(/^ {4}timeout-minutes: (\d+)$/m.exec(yaml)?.[1]);
  assert.ok(limit(DEPLOY) <= 15 && limit(WORKFLOW) <= 30);
  const steps = readSteps(WORKFLOW);
  const early = steps.slice(0, steps.findIndex((s) => s.name === FAIL_STEP));
  const total = early.reduce((sum, s) => sum + Number(s['timeout-minutes']), 0);
  assert.ok(total < limit(WORKFLOW), `${total} minutes`);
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
  assert.equal(onRemote('scripts/refused-rows.json'), '{}');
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
  // that fixed text names no row, so the row stays new
  const page = pageWith(row('2026/1/5', BAD));
  const mute = readSteps(WORKFLOW).map((s) => (s.name === FAIL_STEP ? { ...s, run: `git rm -qf scripts/alert.mjs\n${s.run}` } : s));
  assert.match(runJob(page, { steps: mute }).alerts[0].message, /^The job failed and could not say why/);
  assert.ok(runJob(page).alerts[0].message.includes(BAD_ROW));
});

test('an alert hubbub did not take is sent again next time', (t) => {
  const page = pageWith(row('2026/1/5', BAD));
  for (const down of [{ fail: 'curl', http: '000' }, { http: '502' }, { http: '401' }, { http: '302' },
    { http: '207', channels: { ok: 'failed: ok', queued: 'disabled' } }, { http: '207', channels: 'ok' }]) {
    const { runJob, onRemote } = setup(t);
    const r = runJob(page, down);
    assert.equal(r.failedStep, FAIL_STEP); // red for the reason it had
    assert.equal(r.ran.at(-1).name, ALERT_STEP);
    assert.equal(r.ran.at(-1).outcome, 'success');
    assert.equal(r.calls.filter((c) => c.startsWith('curl')).length, 1);
    assert.equal(onRemote('scripts/refused-rows.json'), '{}');
    const second = runJob(page, { http: '202' });
    assert.equal(second.failedStep, FAIL_STEP);
    assert.ok(second.alerts[0].message.includes(BAD_ROW));
    const third = runJob(page);
    assert.equal(third.ok, true);
    assert.deepEqual(third.alerts, []);
  }
});

test('a mixed answer counts when a channel has the alert', (t) => {
  const page = pageWith(row('2026/1/5', BAD));
  for (const status of ['ok', 'queued']) {
    const { runJob } = setup(t);
    assert.equal(runJob(page, { http: '207', channels: { mail: 'disabled', phone: status } }).failedStep, FAIL_STEP);
    assert.equal(runJob(page).ok, true);
  }
});

test('a list that cannot be saved means one more alert, never a lost one', (t) => {
  const { runJob } = setup(t);
  const page = pageWith(row('2026/1/5', BAD));
  // as when somebody pushes to main while the job runs
  const steps = readSteps(WORKFLOW).map((s) => (s.name === LIST_STEP ? { ...s, run: `git remote remove origin\n${s.run}` } : s));
  const r = runJob(page, { steps });
  assert.equal(r.failedStep, FAIL_STEP);
  assert.equal(r.ran.at(-1).outcome, 'failure');
  assert.equal(runJob(page).alerts.length, 1);
  assert.equal(runJob(page).ok, true);
});

test('with no key the alert is in the log and the row stays new', (t) => {
  const { runJob } = setup(t);
  const page = pageWith(row('2026/1/5', `${BAD} ##[error]`));
  for (let i = 0; i < 2; i++) {
    const r = runJob(page, { secrets: {} });
    assert.equal(r.failedStep, FAIL_STEP);
    assert.equal(r.ran.at(-1).name, ALERT_STEP);
    assert.ok(!r.calls.some((c) => c.startsWith('curl')));
    // one line, which GitHub reads as this warning and nothing else
    assert.match(r.ran.at(-1).stdout, /^::warning::Not sent, no HUBBUB_ALERT_KEY: \{.*3190xx--3480xx.*\}\n$/);
  }
  assert.equal(runJob(page).alerts.length, 1);
});

test('the same row text on a second day is another bad row', (t) => {
  const { runJob, onRemote } = setup(t);
  const typo = 'AYN Thor White Max: 3284xx--33xx';
  const one = pageWith(row('2026/12/05', typo));
  const two = pageWith(row('2026/12/05', typo), row('2026/12/06', typo));
  assert.equal(runJob(one).alerts.length, 1);
  assert.equal(runJob(two).alerts[0].title, "AYN's data has a bad Thor row");
  assert.equal(runJob(two).ok, true);
  assert.deepEqual(JSON.parse(onRemote('scripts/refused-rows.json')), { [typo]: 2 });
  // one leaves the page, and a later one is news again
  assert.equal(runJob(one).ok, true);
  assert.deepEqual(JSON.parse(onRemote('scripts/refused-rows.json')), { [typo]: 1 });
  assert.equal(runJob(two).alerts.length, 1);
  assert.equal(setup(t).runJob(two).alerts[0].title, "AYN's data has 2 bad Thor rows");
});

test('re-running a failed job works on main as it is now', (t) => {
  const { runJob, head } = setup(t);
  const page = pageWith(row('2026/1/5', BAD));
  const sha = head();
  assert.equal(runJob(page, { sha }).failedStep, FAIL_STEP);
  const again = runJob(page, { sha });
  assert.equal(again.ok, true);
  assert.deepEqual(again.alerts, []);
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
    assert.equal(JSON.stringify(step.env).includes('HUBBUB'), step.name === ALERT_STEP, step.name);
  }
  for (const [workflow, contents] of [[WORKFLOW, 'write'], [DEPLOY, 'read']]) {
    assert.equal(workflow.match(/CLOUDFLARE_API_TOKEN\b.*secrets/g).length, 1);
    assert.deepEqual(
      readSteps(workflow).filter((s) => 'CLOUDFLARE_API_TOKEN' in s.env).map((s) => s.name), ['Deploy to Cloudflare'],
    );
    assert.equal(/^permissions:\n((?: .*\n)*)/m.exec(workflow)[1], `  contents: ${contents}\n`);
  }
  assert.equal(WORKFLOW.match(/secrets\.HUBBUB_ALERT_KEY/g).length, 1);
});
