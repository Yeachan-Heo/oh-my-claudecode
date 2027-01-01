/* global process */
// Claude workers of the account pool resume after the StopFailure hook reports a limit or a rejected login: the wrapper ends the child
// (when it still runs), leases another account and starts the session again with --resume <session id>. Rows of the start go to
// workers.jsonl (resumed_on, pool_exhausted, resume_limit). The fake `claude` runs the real hook script (scripts/accounts-notice.mjs)
// with the environment it was given, so the worker id and the state directory are checked end to end. The failed-turn alert is a copy of
// scripts/turn-failed-notify.mjs that only records its input, so no chat is reached. Keys are fixtures.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, fakeKeyFile, writeProfile } from './_helpers.mjs';

const SCRIPTS = fileURLToPath(new URL('../../../scripts', import.meta.url));
const require = createRequire(import.meta.url);
const ACCOUNTS = require('../../../scripts/provider/lib/accounts.cjs');
const { loadProfile } = require('../../../scripts/provider/lib/profile.cjs');

const GATEWAY_PORT = 41008;
// The gateway keys the lead of an account session carries (see worker-accounts.test.mjs).
const LEAD_GATEWAY = {
  OMC_ACCOUNT_POOL: 'anthropic',
  OMC_ALLOW_LOOPBACK_PROXY_PORT: String(GATEWAY_PORT),
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`,
  ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123',
  OMC_ACCOUNTS_PROFILE: 'acme',
  OMC_ACCOUNTS_GUARD: '{}',
};

// Fake `claude`. It records each run (argv, token, worker id, state directory) in <home>/runs/<n>.json. The first FAKE_FAIL_RUNS runs
// report FAKE_ERROR through the real hook. A failing run then stays alive (FAKE_ALIVE=1, until killed; it ends by itself after 15 s so
// that a failing test cannot leave it behind) or exits with code 1. Later runs succeed. FAKE_REPLACE=<n> makes run n replace accounts/failures.jsonl by
// a larger file (a new inode): one row of this start and five rows of another start, or with FAKE_REPLACE_KEEP=1 the file as it is plus the five rows.
// Then run n exits 0. FAKE_EMPTY=<n> makes run n truncate accounts/failures.jsonl to nothing in place, waits 3 s (the wrapper reads every 2 s),
// appends the first row of the file again (the same text) and exits 1.
// A run that receives SIGTERM leaves the marker <home>/sigterm-<n> before it exits (the wrapper stops a limited run this way).
// With FAKE_UNBENCH=<account> the last failing run clears that account's
// bench once the worker has written aborted-no-account to workers.jsonl, and only then sends its row again (no timer decides the test).
const FAKE_CLAUDE = [
  `#!${process.execPath}`,
  "const fs = require('node:fs');",
  "const { spawnSync } = require('node:child_process');",
  'const home = process.env.HOME;',
  "fs.mkdirSync(home + '/runs', { recursive: true });",
  "const n = fs.readdirSync(home + '/runs').length + 1;",
  "process.on('SIGTERM', () => { fs.writeFileSync(home + '/sigterm-' + n, ''); process.exit(1); });",
  'const argv = process.argv.slice(2);',
  "const at = (name) => { const k = argv.indexOf(name); return k < 0 ? null : argv[k + 1]; };",
  "const sessionId = at('--session-id') || at('--resume');",
  "fs.writeFileSync(home + '/runs/' + n + '.json', JSON.stringify({ argv, token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, workerId: process.env.OMC_ACCOUNTS_WORKER_ID ?? null, stateDir: process.env.OMC_ACCOUNTS_STATE_DIR ?? null, alert: process.env.OMC_WORKER_ALERT_ENV ?? null, gateway: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'OMC_ACCOUNT_POOL', 'OMC_ALLOW_LOOPBACK_PROXY_PORT'].filter((name) => name in process.env) }));",
  "if (process.env.FAKE_ALIEN === '1') { fs.appendFileSync(process.env.OMC_ACCOUNTS_STATE_DIR + '/failures.jsonl', JSON.stringify({ session_id: sessionId, error: 'rate_limit', worker_id: 'another-start' }) + '\\n'); process.exit(1); }",
  "const empty = Number(process.env.FAKE_EMPTY || 0);",
  'if (n === empty) {',
  "  const file = process.env.OMC_ACCOUNTS_STATE_DIR + '/failures.jsonl';",
  "  const prev = fs.readFileSync(file, 'utf8').split('\\n')[0] + '\\n';",
  '  fs.truncateSync(file, 0);',
  '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);',
  '  fs.appendFileSync(file, prev);',
  '  process.exit(1);',
  '}',
  "const replace = Number(process.env.FAKE_REPLACE || 0);",
  'if (n === replace) {',
  "  const file = process.env.OMC_ACCOUNTS_STATE_DIR + '/failures.jsonl';",
  "  const own = JSON.stringify({ session_id: sessionId, error: 'rate_limit', worker_id: process.env.OMC_ACCOUNTS_WORKER_ID }) + '\\n';",
  "  const other = JSON.stringify({ session_id: sessionId, error: 'billing_error', worker_id: 'another-start' }) + '\\n';",
  "  const head = process.env.FAKE_REPLACE_KEEP === '1' ? fs.readFileSync(file, 'utf8') : own;",
  "  fs.writeFileSync(file + '.tmp', head + other.repeat(5), { mode: 0o600 });",
  "  fs.renameSync(file + '.tmp', file);",
  '  process.exit(0);',
  '}',
  "const notice = (error) => spawnSync(process.execPath, [process.env.FAKE_NOTICE], { input: JSON.stringify({ hook_event_name: 'StopFailure', session_id: sessionId, error, error_details: process.env.FAKE_DETAILS }), env: process.env, encoding: 'utf8' });",
  'if (n <= Number(process.env.FAKE_FAIL_RUNS || 0)) {',
  '  notice(process.env.FAKE_ERROR);',
  "  if (process.env.FAKE_SECOND_ERROR) notice(process.env.FAKE_SECOND_ERROR);",
  "  if (process.env.FAKE_UNBENCH && n === Number(process.env.FAKE_FAIL_RUNS)) {",
  "    // The last failing run waits until the worker has refused its resume (aborted-no-account in workers.jsonl), clears the bench of the account",
  "    // FAKE_UNBENCH in the state file and only then sends the row again.",
  "    const refused = () => fs.existsSync(process.env.FAKE_WORKERS_FILE) && fs.readFileSync(process.env.FAKE_WORKERS_FILE, 'utf8').includes('aborted-no-account');",
  "    const freeAndRetry = () => {",
  "      if (!refused()) { setTimeout(freeAndRetry, 50); return; }",
  "      const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE_FILE, 'utf8'));",
  "      delete state.bench.accounts[process.env.FAKE_UNBENCH];",
  "      fs.writeFileSync(process.env.FAKE_STATE_FILE, JSON.stringify(state));",
  '      notice(process.env.FAKE_ERROR);',
  '    };',
  '    setTimeout(freeAndRetry, 50);',
  '  }',
  "  if (process.env.FAKE_ALIVE === '1') setTimeout(() => process.exit(1), 15000);",
  '  else process.exit(1);',
  '} else {',
  '  process.exit(0);',
  '}',
  '',
].join('\n');

const account = (id, key) => ({ id, label: `label of ${id}`, type: 'oauth-token', key });
const tokenOf = (id) => `oauth-fixture-${id}-TOKEN-0123456789`;
// The chat token of the lead's alert settings: only the alert hook may receive it, never a pool child.
const ALERT_TOKEN = 'telegram-fixture-TOKEN-0123456789';
const ALERT_ENV = JSON.stringify({ OMC_TELEGRAM: '1', OMC_TELEGRAM_BOT_TOKEN: ALERT_TOKEN });

// The alert script of the copy of scripts/: it records the payload and the alert settings it was handed, and sends nothing.
const ALERT_STUB = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "const payload = JSON.parse(readFileSync(0, 'utf8'));",
  "appendFileSync(process.env.FAKE_ALERT_FILE, JSON.stringify({ payload, workerId: process.env.OMC_ACCOUNTS_WORKER_ID ?? null, alertEnv: process.env.OMC_WORKER_ALERT_ENV ?? null }) + '\\n');",
  '',
].join('\n');

describe.skipIf(process.platform === 'win32')('provider worker resumes a Claude pool worker after a failure row', () => {
  const tmp = makeTmp('provider-worker-resume-');
  const fake = join(tmp.dir, 'fake-claude');
  writeFileSync(fake, FAKE_CLAUDE, { mode: 0o755 });
  chmodSync(fake, 0o755);
  // The copy runs the real hook and provider scripts, except the alert script, which only records its input.
  const scripts = join(tmp.dir, 'scripts');
  cpSync(SCRIPTS, scripts, { recursive: true });
  writeFileSync(join(scripts, 'turn-failed-notify.mjs'), ALERT_STUB);
  let counter = 0;

  // A fresh profile with process transport (or gateway), keys outside the directories the tests read.
  const fixture = (accountList, transport) => {
    const n = ++counter;
    const dir = join(tmp.dir, `f${n}`);
    const { env } = writeProfile(join(dir, 'cfg'), { apiKey: undefined, accounts: accountList, accountPool: { enabled: true, transport } }, { tuned: false });
    mkdirSync(join(dir, 'work'), { recursive: true });
    const home = env.HOME;
    mkdirSync(home, { recursive: true });
    const state = join(dir, 'cfg', 'state', 'accounts');
    const stateFile = (name) => join(dir, 'cfg', 'state', name);
    const rowsOf = (name) => (existsSync(stateFile(name)) ? readFileSync(stateFile(name), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
    const runs = () => {
      const dir = join(home, 'runs');
      return existsSync(dir) ? readdirSync(dir).map((_, i) => JSON.parse(readFileSync(join(dir, `${i + 1}.json`), 'utf8'))) : [];
    };
    const alertFile = join(dir, 'alerts.jsonl');
    const alerts = () => (existsSync(alertFile) ? readFileSync(alertFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
    const run = (extraEnv = {}) => {
      rmSync(join(home, 'runs'), { recursive: true, force: true });
      rmSync(alertFile, { force: true });
      return spawnSync(process.execPath, [join(scripts, 'provider', 'provider-worker.cjs'), '--model', 'opus'], {
        encoding: 'utf8',
        cwd: join(dir, 'work'),
        timeout: 60_000,
        env: {
          ...env,
          OMC_PROVIDER_CLAUDE_BIN: fake,
          FAKE_NOTICE: join(scripts, 'accounts-notice.mjs'),
          FAKE_ALERT_FILE: alertFile,
          OMC_WORKER_ALERT_ENV: ALERT_ENV,
          OMC_TEAM_WORKER: 'team-a/executor-1',
          OMC_TEAM_NAME: 'team-a',
          OMC_TEAM_ROLE: 'critic',
          ...extraEnv,
        },
      });
    };
    return { dir, home, env, state, rowsOf, runs, run, alerts };
  };
  const keyFile = (value) => fakeKeyFile(join(tmp.dir, `keys-${++counter}`), value);
  const pool = (ids) => ids.map((id) => account(id, { file: keyFile(tokenOf(id)) }));

  it.each([
    ['no free account (the only account is benched by the limit)', () => pool(['a']), 'aborted-no-account'],
    ['no key (the account the resume takes has no key file)', () => [...pool(['a']), account('b', { file: '/nonexistent/provider-worker-b.token' })], 'aborted-no-key'],
  ])('a resume with %s does not stop the child: the wrapper ends with the exit code of the child, not with a signal of its own', (_, accounts, result) => {
    const f = fixture(accounts(), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit', FAKE_ALIVE: '1' });
    expect(r.status, r.stderr).toBe(1);
    expect(existsSync(join(f.home, 'sigterm-1'))).toBe(false);
    expect(f.runs()).toHaveLength(1);
    expect(f.rowsOf('workers.jsonl').filter((row) => row.result === result)).toHaveLength(1);
    expect(r.stderr).toContain('the session is not resumed');
  });

  it('a failures file that cannot be read is reported on stderr once, and the start goes on: the child runs and its exit code is passed on', () => {
    const f = fixture(pool(['a']), 'process');
    // A directory in place of the file: it opens, but reading it fails (EISDIR) at every check.
    mkdirSync(join(f.state, 'failures.jsonl'), { recursive: true });
    const r = f.run();
    expect(r.status, r.stderr).toBe(0);
    expect(f.runs()).toHaveLength(1);
    expect(r.stderr.split('cannot be read or decided').length - 1).toBe(1);
  });

  it('rate_limit on account a stops the live child, starts the session again with --resume on account b, and writes resumed_on', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit', FAKE_ALIVE: '1' });
    expect(r.status, r.stderr).toBe(0);
    const runs = f.runs();
    expect(runs).toHaveLength(2);
    const sessionId = runs[0].argv[runs[0].argv.indexOf('--session-id') + 1];
    expect(sessionId).toBeTruthy();
    expect(runs[0].token).toBe(tokenOf('a'));
    expect(runs[1].token).toBe(tokenOf('b'));
    expect(runs[1].argv).toEqual(expect.arrayContaining(['--resume', sessionId]));
    expect(runs[1].argv).not.toContain('--session-id');
    // The hook row carries the worker id of this start and the child gets the pool's state directory.
    expect(runs[0].workerId).toBeTruthy();
    expect(runs[1].workerId).toBe(runs[0].workerId);
    expect(runs[0].stateDir).toBe(f.state);
    const resumed = f.rowsOf('workers.jsonl').filter((row) => row.result === 'resumed_on');
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ session_id: sessionId, error: 'rate_limit', account: 'b' });
    // The account of the failed run is benched for the first rung of the ladder (5 minutes).
    const bench = f.rowsOf(join('accounts', 'journal.jsonl')).find((row) => row.reason === 'rate_limit' && row.from === 'a');
    expect(bench).toBeDefined();
    const left = bench.reset - Date.now();
    expect(left).toBeGreaterThan(4 * 60_000);
    expect(left).toBeLessThanOrEqual(5 * 60_000);
    expect(r.stderr).toContain('resumed');
    // The live child of the limited run was stopped by the wrapper (the marker is written by its SIGTERM handler).
    expect(existsSync(join(f.home, 'sigterm-1'))).toBe(true);
  }, 60_000);

  it('a limit with no free account to resume on leaves the live child running: no SIGTERM for it, no resume, the child ends by itself', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    // a is benched by the first limit, b by the second: no account is free for the third run, so the second child is not stopped.
    const r = f.run({ FAKE_FAIL_RUNS: '2', FAKE_ERROR: 'rate_limit', FAKE_ALIVE: '1' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.runs().map((run) => run.token)).toEqual([tokenOf('a'), tokenOf('b')]);
    expect(existsSync(join(f.home, 'sigterm-1'))).toBe(true);
    expect(existsSync(join(f.home, 'sigterm-2'))).toBe(false);
    const rows = f.rowsOf('workers.jsonl');
    expect(rows.some((row) => row.result === 'aborted-no-account' && row.error === 'rate_limit')).toBe(true);
    expect(rows.some((row) => row.result === 'resumed_on' && row.resume === 2)).toBe(false);
  }, 60_000);

  it('a limit row of a child that found no free account is decided again once an account frees up: the child is stopped and resumed on that account', () => {
    const f = fixture(pool(['a', 'b', 'c']), 'process');
    // c is benched for an hour, so no timer decides anything. The first limit (a) resumes on b; the second (b) finds no free account and the worker
    // writes aborted-no-account while the child goes on. Only then the fake child clears the bench of c and sends its row again: that row is decided
    // now, the child is stopped and the session resumes on c.
    const { profile } = loadProfile(f.env);
    ACCOUNTS.markFailure(profile, f.env, { account: 'c', reason: 'retry_after', resetAt: Date.now() + 3600_000 });
    const r = f.run({
      FAKE_FAIL_RUNS: '2',
      FAKE_ERROR: 'rate_limit',
      FAKE_ALIVE: '1',
      FAKE_UNBENCH: 'c',
      FAKE_WORKERS_FILE: join(f.dir, 'cfg', 'state', 'workers.jsonl'),
      FAKE_STATE_FILE: join(f.state, 'state.json'),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(f.runs().map((run) => run.token)).toEqual([tokenOf('a'), tokenOf('b'), tokenOf('c')]);
    expect(existsSync(join(f.home, 'sigterm-2'))).toBe(true);
    const rows = f.rowsOf('workers.jsonl');
    expect(rows.some((row) => row.result === 'aborted-no-account')).toBe(true);
    expect(rows.some((row) => row.result === 'resumed_on' && row.account === 'c')).toBe(true);
  }, 60_000);

  it('a child that exits by itself after a failure row is resumed the same way', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'billing_error' });
    expect(r.status, r.stderr).toBe(0);
    const runs = f.runs();
    expect(runs).toHaveLength(2);
    expect(runs[1].token).toBe(tokenOf('b'));
    expect(f.rowsOf('workers.jsonl').filter((row) => row.result === 'resumed_on')).toHaveLength(1);
    expect(f.rowsOf(join('accounts', 'journal.jsonl')).some((row) => row.reason === 'billing' && row.from === 'a')).toBe(true);
  }, 60_000);

  it('authentication_failed benches the account with reason auth_rejected and never resumes', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'authentication_failed' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.runs()).toHaveLength(1);
    expect(f.rowsOf('workers.jsonl').some((row) => row.result === 'resumed_on')).toBe(false);
    expect(f.rowsOf(join('accounts', 'journal.jsonl')).some((row) => row.reason === 'auth_rejected' && row.from === 'a')).toBe(true);
  }, 60_000);

  it('a third limit in one task writes resume_limit and starts no fourth run (two resumes per task)', () => {
    const f = fixture(pool(['a', 'b', 'c']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '3', FAKE_ERROR: 'rate_limit' });
    expect(r.status, r.stderr).toBe(1);
    const runs = f.runs();
    expect(runs.map((run) => run.token)).toEqual([tokenOf('a'), tokenOf('b'), tokenOf('c')]);
    const rows = f.rowsOf('workers.jsonl');
    expect(rows.filter((row) => row.result === 'resumed_on')).toHaveLength(2);
    expect(rows.filter((row) => row.result === 'resume_limit')).toHaveLength(1);
    expect(rows.find((row) => row.result === 'resume_limit')).toMatchObject({ error: 'rate_limit' });
  }, 60_000);

  it('gateway transport: a limit row writes pool_exhausted and does not resume (the gateway already rotated every account)', () => {
    const f = fixture(pool(['a', 'b']), 'gateway');
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.runs()).toHaveLength(1);
    const rows = f.rowsOf('workers.jsonl');
    expect(rows.some((row) => row.result === 'pool_exhausted' && row.error === 'rate_limit')).toBe(true);
    expect(rows.some((row) => row.result === 'resumed_on')).toBe(false);
  }, 60_000);

  it('process transport with an account-session lead: the worker starts without any gateway variable and a limit resumes it on another account', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit' });
    expect(r.status, r.stderr).toBe(0);
    const runs = f.runs();
    expect(runs.map((run) => run.token)).toEqual([tokenOf('a'), tokenOf('b')]);
    expect(runs.map((run) => run.gateway)).toEqual([[], []]);
  }, 60_000);

  it('process transport: an ANTHROPIC_API_KEY in the env block of the worker settings wins over the account token, so the start is refused', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'FAKE-SETTINGS-KEY' } }));
    const r = f.run();
    expect(r.status, r.stderr).toBe(2);
    expect(f.runs()).toHaveLength(0);
  }, 60_000);

  it('process transport: an apiKeyHelper in the project settings of the worker directory is refused, as in the user settings', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    mkdirSync(join(f.dir, 'work', '.claude'), { recursive: true });
    writeFileSync(join(f.dir, 'work', '.claude', 'settings.local.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }));
    const r = f.run();
    expect(r.status, r.stderr).toBe(2);
    expect(f.runs()).toHaveLength(0);
  }, 60_000);

  it('process transport in a linked work tree: an apiKeyHelper in settings.local.json of the main checkout is refused, as in the work tree', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const main = join(f.dir, 'main');
    const tree = join(f.dir, 'tree');
    mkdirSync(main, { recursive: true });
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: main });
    writeFileSync(join(main, 'file.txt'), 'x\n');
    spawnSync('git', ['add', '.'], { cwd: main });
    spawnSync('git', ['-c', 'user.email=a@example.com', '-c', 'user.name=a', 'commit', '-q', '-m', 'base'], { cwd: main });
    const add = spawnSync('git', ['worktree', 'add', '-q', tree, 'HEAD'], { cwd: main, encoding: 'utf8' });
    expect(add.status, add.stderr).toBe(0);
    mkdirSync(join(main, '.claude'), { recursive: true });
    writeFileSync(join(main, '.claude', 'settings.local.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }));
    const r = f.run({ OMC_TEAM_WORKER_CWD: tree });
    expect(r.status, r.stderr).toBe(2);
    expect(f.runs()).toHaveLength(0);
  }, 60_000);

  it('a child that ends without a failure row is not resumed', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '0' });
    expect(r.status, r.stderr).toBe(0);
    expect(f.runs()).toHaveLength(1);
    expect(f.rowsOf('workers.jsonl').some((row) => row.result === 'resumed_on')).toBe(false);
  }, 60_000);

  it('a failure file replaced by a larger one (new inode) is read from the top: a new row of this start resumes the session', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    mkdirSync(f.state, { recursive: true, mode: 0o700 });
    // Rows of another start before the run: the read position of the worker is past the first bytes of the file it will see replaced.
    const other = JSON.stringify({ session_id: 'f-other', error: 'billing_error', worker_id: 'another-start' }) + '\n';
    writeFileSync(join(f.state, 'failures.jsonl'), other.repeat(3), { mode: 0o600 });
    const r = f.run({ FAKE_REPLACE: '1' });
    expect(r.status, r.stderr).toBe(0);
    const runs = f.runs();
    expect(runs).toHaveLength(2);
    const sessionId = runs[0].argv[runs[0].argv.indexOf('--session-id') + 1];
    expect(runs[1].token).toBe(tokenOf('b'));
    expect(runs[1].argv).toEqual(expect.arrayContaining(['--resume', sessionId]));
    expect(f.rowsOf('workers.jsonl').filter((row) => row.result === 'resumed_on')).toHaveLength(1);
  }, 60_000);

  it('a replaced file that still holds a row already decided does not resume the session a second time', () => {
    const f = fixture(pool(['a', 'b', 'c']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit', FAKE_REPLACE: '2', FAKE_REPLACE_KEEP: '1' });
    expect(r.status, r.stderr).toBe(0);
    expect(f.runs()).toHaveLength(2);
    expect(f.rowsOf('workers.jsonl').filter((row) => row.result === 'resumed_on')).toHaveLength(1);
  }, 60_000);

  it('a failure file truncated in place, then given its first row again, resumes the session again: the emptied file is read, nothing is skipped', () => {
    const f = fixture(pool(['a', 'b', 'c']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit', FAKE_EMPTY: '2' });
    expect(r.status, r.stderr).toBe(0);
    const runs = f.runs();
    expect(runs).toHaveLength(3);
    expect(runs[2].token).toBe(tokenOf('c'));
    const resumed = f.rowsOf('workers.jsonl').filter((row) => row.result === 'resumed_on');
    expect(resumed.map((row) => row.account)).toEqual(['b', 'c']);
  }, 60_000);

  it('a failure row of another start (another worker id) does not resume this child', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ALIEN: '1' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.runs()).toHaveLength(1);
    expect(f.rowsOf('workers.jsonl').some((row) => row.result === 'resumed_on')).toBe(false);
  }, 60_000);

  it('alerts nothing when a limit resumes on another account, and the resumed child gets no alert settings', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit' });
    expect(r.status, r.stderr).toBe(0);
    expect(f.alerts()).toEqual([]);
    expect(f.runs().map((run) => run.alert)).toEqual([null, null]);
    expect(JSON.stringify(f.runs())).not.toContain(ALERT_TOKEN);
  }, 60_000);

  it('alerts once when a limit leaves no free account, with the reset time the message names', () => {
    const f = fixture(pool(['a']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit', FAKE_DETAILS: "You've hit your session limit · resets 3:45pm" });
    expect(r.status, r.stderr).toBe(1);
    const alerts = f.alerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].payload).toMatchObject({ hook_event_name: 'StopFailure', error: 'rate_limit', reset: '3:45pm', stream_deferred: true });
    expect(alerts[0].alertEnv).toBe(ALERT_ENV);
    expect(alerts[0].workerId).toBeNull();
    expect(JSON.stringify(f.runs())).not.toContain(ALERT_TOKEN);
  }, 60_000);

  it('alerts once for a server_error in the process transport, which is not resumed', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'server_error' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.runs()).toHaveLength(1);
    expect(f.alerts().map((alert) => alert.payload.error)).toEqual(['server_error']);
  }, 60_000);

  it('alerts once for a server_error in the gateway transport', () => {
    const f = fixture(pool(['a', 'b']), 'gateway');
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'server_error' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.alerts().map((alert) => alert.payload.error)).toEqual(['server_error']);
  }, 60_000);

  it('alerts once for an authentication_failed in the gateway transport', () => {
    const f = fixture(pool(['a', 'b']), 'gateway');
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'authentication_failed' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.alerts().map((alert) => alert.payload.error)).toEqual(['authentication_failed']);
  }, 60_000);

  it('alerts for a limit and then a server_error of the same child: two alerts in the gateway transport', () => {
    const f = fixture(pool(['a', 'b']), 'gateway');
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit', FAKE_SECOND_ERROR: 'server_error' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.runs()).toHaveLength(1);
    expect(f.rowsOf('workers.jsonl').some((row) => row.result === 'pool_exhausted')).toBe(true);
    expect(f.alerts().map((alert) => alert.payload.error)).toEqual(['rate_limit', 'server_error']);
  }, 60_000);
});
