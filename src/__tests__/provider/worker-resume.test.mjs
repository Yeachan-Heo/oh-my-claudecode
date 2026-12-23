/* global process */
// Claude workers of the account pool resume after the StopFailure hook reports a limit or a rejected login: the wrapper ends the child
// (when it still runs), leases another account and starts the session again with --resume <session id>. Rows of the start go to
// workers.jsonl (resumed_on, pool_exhausted, resume_limit). The fake `claude` runs the real hook script (scripts/accounts-notice.mjs)
// with the environment it was given, so the worker id and the state directory are checked end to end. Keys are fixtures.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, fakeKeyFile, writeProfile } from './_helpers.mjs';

const WORKER_SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-worker.cjs', import.meta.url));
const NOTICE_SCRIPT = fileURLToPath(new URL('../../../scripts/accounts-notice.mjs', import.meta.url));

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
// that a failing test cannot leave it behind) or exits with code 1. Later runs succeed. A run that receives SIGTERM leaves the marker
// <home>/sigterm-<n> before it exits (the wrapper stops a limited run this way).
// FAKE_REPLACE=<n> makes run n replace accounts/failures.jsonl by
// a larger file (a new inode): one row of this start and five rows of another start, or with FAKE_REPLACE_KEEP=1 the file as it is plus the five rows.
// Then run n exits 0. FAKE_EMPTY=<n> makes run n truncate accounts/failures.jsonl to nothing in place, waits 3 s (the wrapper reads every 2 s),
// appends the first row of the file again (the same text) and exits 1.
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
  "fs.writeFileSync(home + '/runs/' + n + '.json', JSON.stringify({ argv, token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, workerId: process.env.OMC_ACCOUNTS_WORKER_ID ?? null, stateDir: process.env.OMC_ACCOUNTS_STATE_DIR ?? null }));",
  "if (process.env.FAKE_ALIEN === '1') { fs.appendFileSync(process.env.OMC_ACCOUNTS_STATE_DIR + '/failures.jsonl', JSON.stringify({ session_id: sessionId, error: 'rate_limit', worker_id: 'another-start' }) + '\\n'); process.exit(1); }",
  // FAKE_SHRINK=1: the second run cuts failures.jsonl down to the rows of this start (as the writer does when it keeps the newest half) and ends.
  "if (process.env.FAKE_SHRINK === '1' && n === 2) { const file = process.env.OMC_ACCOUNTS_STATE_DIR + '/failures.jsonl'; const mine = fs.readFileSync(file, 'utf8').split('\\n').filter((line) => line.includes(JSON.stringify(process.env.OMC_ACCOUNTS_WORKER_ID))); fs.writeFileSync(file, mine.map((line) => line + '\\n').join('')); process.exit(0); }",
  "if (process.env.FAKE_SECOND_ROW === '1' && n === 2) setTimeout(() => fs.appendFileSync(process.env.OMC_ACCOUNTS_STATE_DIR + '/failures.jsonl', JSON.stringify({ t: new Date().toISOString(), session_id: sessionId, error: 'rate_limit', worker_id: process.env.OMC_ACCOUNTS_WORKER_ID }) + '\\n'), 3000);",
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
  'if (n <= Number(process.env.FAKE_FAIL_RUNS || 0)) {',
  "  spawnSync(process.execPath, [process.env.FAKE_NOTICE], { input: JSON.stringify({ hook_event_name: 'StopFailure', session_id: sessionId, error: process.env.FAKE_ERROR }), env: process.env, encoding: 'utf8' });",
  "  if (process.env.FAKE_ALIVE === '1') setTimeout(() => process.exit(1), 15000);",
  '  else process.exit(1);',
  '} else {',
  '  process.exit(0);',
  '}',
  '',
].join('\n');

const account = (id, key) => ({ id, label: `label of ${id}`, type: 'oauth-token', key });
const tokenOf = (id) => `oauth-fixture-${id}-TOKEN-0123456789`;

describe.skipIf(process.platform === 'win32')('provider worker resumes a Claude pool worker after a failure row', () => {
  const tmp = makeTmp('provider-worker-resume-');
  const fake = join(tmp.dir, 'fake-claude');
  writeFileSync(fake, FAKE_CLAUDE, { mode: 0o755 });
  chmodSync(fake, 0o755);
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
    const run = (extraEnv = {}) => {
      rmSync(join(home, 'runs'), { recursive: true, force: true });
      return spawnSync(process.execPath, [WORKER_SCRIPT, '--model', 'opus'], {
        encoding: 'utf8',
        cwd: join(dir, 'work'),
        timeout: 60_000,
        env: {
          ...env,
          OMC_PROVIDER_CLAUDE_BIN: fake,
          FAKE_NOTICE: NOTICE_SCRIPT,
          OMC_TEAM_WORKER: 'team-a/executor-1',
          OMC_TEAM_NAME: 'team-a',
          OMC_TEAM_ROLE: 'critic',
          ...extraEnv,
        },
      });
    };
    return { dir, home, env, state, rowsOf, runs, run };
  };
  const keyFile = (value) => fakeKeyFile(join(tmp.dir, `keys-${++counter}`), value);
  const pool = (ids) => ids.map((id) => account(id, { file: keyFile(tokenOf(id)) }));

  it.each([
    ['no free account (the only account is benched by the limit)', () => pool(['a']), 'aborted-no-account'],
    ['no key (the account the resume takes has no key file)', () => [...pool(['a']), account('b', { file: '/nonexistent/provider-worker-b.token' })], 'aborted-no-key'],
  ])('a resume with %s leaves the live child running: the wrapper ends with the exit code of the child', (_, accounts, result) => {
    const f = fixture(accounts(), 'process');
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit', FAKE_ALIVE: '1' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.runs()).toHaveLength(1);
    expect(existsSync(join(f.home, 'sigterm-1'))).toBe(false);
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

  it('a later limit row of a child that was not resumed (no free account) is decided again, not held by the refused row', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    // Run 1 is limited on a and resumed on b. Run 2 is limited on b with no account free: it stays alive, and 3 s later writes one more limit row.
    // The refused row must not stop the decision of that row: it is recorded as a second aborted-no-account.
    const r = f.run({ FAKE_FAIL_RUNS: '2', FAKE_ERROR: 'rate_limit', FAKE_ALIVE: '1', FAKE_SECOND_ROW: '1' });
    expect(r.status, r.stderr).toBe(1);
    expect(f.runs().map((run) => run.token)).toEqual([tokenOf('a'), tokenOf('b')]);
    const rows = f.rowsOf('workers.jsonl');
    expect(rows.filter((row) => row.result === 'aborted-no-account' && row.error === 'rate_limit')).toHaveLength(2);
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

  it('process transport with an account-session lead (gateway keys in the environment): refused with exit 2, no claude runs', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state });
    expect(r.status, r.stderr).toBe(2);
    expect(f.runs()).toHaveLength(0);
    expect(r.stderr).toMatch(/gateway/);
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

  it('process transport: a foreign ANTHROPIC_BASE_URL in the env block of the user settings is refused, the account token does not go there', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://llm.acme.example/anthropic' } }));
    const r = f.run();
    expect(r.status, r.stderr).toBe(2);
    expect(f.runs()).toHaveLength(0);
  }, 60_000);

  it('process transport: a foreign ANTHROPIC_BASE_URL in the env block of the project settings of the worker directory is refused', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    mkdirSync(join(f.dir, 'work', '.claude'), { recursive: true });
    writeFileSync(join(f.dir, 'work', '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://llm.acme.example/anthropic' } }));
    const r = f.run();
    expect(r.status, r.stderr).toBe(2);
    expect(f.runs()).toHaveLength(0);
  }, 60_000);

  it('process transport: a foreign ANTHROPIC_BASE_URL in a managed settings drop-in (managed-settings.d) is refused, as in the base file', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const managed = join(f.dir, 'managed-settings.json');
    writeFileSync(managed, JSON.stringify({}));
    mkdirSync(join(f.dir, 'managed-settings.d'), { recursive: true });
    writeFileSync(join(f.dir, 'managed-settings.d', '10-gateway.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://llm.acme.example/anthropic' } }));
    const r = f.run({ OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
    expect(r.status, r.stderr).toBe(2);
    expect(f.runs()).toHaveLength(0);
  }, 60_000);

  it('process transport: a foreign ANTHROPIC_BASE_URL in the env block of the managed settings file is refused', () => {
    const f = fixture(pool(['a', 'b']), 'process');
    const managed = join(f.dir, 'managed-settings.json');
    writeFileSync(managed, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://llm.acme.example/anthropic' } }));
    const r = f.run({ OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
    expect(r.status, r.stderr).toBe(2);
    expect(f.runs()).toHaveLength(0);
  }, 60_000);

  it('a failures.jsonl that gets smaller after a resume does not replay the row already decided against the resumed account', () => {
    const f = fixture(pool(['a', 'b', 'c']), 'process');
    mkdirSync(f.state, { recursive: true });
    // Rows of other starts make the file larger than the one row that is kept when it is cut down.
    const other = (i) => `${JSON.stringify({ session_id: `other-${i}`, error: 'rate_limit', worker_id: `another-start-${i}` })}\n`;
    writeFileSync(join(f.state, 'failures.jsonl'), Array.from({ length: 40 }, (_, i) => other(i)).join(''));
    const r = f.run({ FAKE_FAIL_RUNS: '1', FAKE_ERROR: 'rate_limit', FAKE_ALIVE: '1', FAKE_SHRINK: '1' });
    expect(r.status, r.stderr).toBe(0);
    // The resumed run on b is not stopped and not moved to c: two runs, one resume, one bench.
    expect(f.runs().map((run) => run.token)).toEqual([tokenOf('a'), tokenOf('b')]);
    expect(existsSync(join(f.home, 'sigterm-2'))).toBe(false);
    expect(f.rowsOf('workers.jsonl').filter((row) => row.result === 'resumed_on')).toHaveLength(1);
    expect(f.rowsOf(join('accounts', 'journal.jsonl')).filter((row) => row.reason === 'rate_limit')).toHaveLength(1);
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
});
