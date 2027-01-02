/* global process */
// Provider-failure reports of a team worker: the hook process, the persistent-mode stop, and the library. The team names
// and paths are invented; every run has its own directory tree under the system temp dir.
// The leader message goes through dist/team/api-interop.js: run `npm run build` first, or the message tests fail.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearProviderFailure, markProviderFailureNotified, recordProviderFailure, teamWorkerContext } from '../../scripts/lib/team-worker-reports.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = join(REPO_ROOT, 'scripts', 'stop-failure-record.mjs');
const PERSISTENT = join(REPO_ROOT, 'scripts', 'persistent-mode.mjs');
const TEAM = 'team-alpha';
const WORKER = 'worker-1';
const ATTEMPT = 'attempt-7f3';
const ELEVEN_MINUTES_MS = 11 * 60 * 1000;

let lane;
beforeAll(() => {
  lane = mkdtempSync(join(tmpdir(), 'omc-worker-reports-'));
});
afterAll(() => rmSync(lane, { recursive: true, force: true }));

// A leader cwd and its team state root, <cwd>/.omc/state/team/<team>, with mailbox and (by default) the worker directory.
function teamFixture(name, { worker = true } = {}) {
  const cwd = join(lane, name);
  const root = join(cwd, '.omc', 'state', 'team', TEAM);
  mkdirSync(join(root, 'mailbox'), { recursive: true });
  if (worker) mkdirSync(workerDirOf(root), { recursive: true });
  // The team config the send-message operation reads before it writes the leader's mailbox.
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: TEAM,
    task: 'test',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    tmux_session: 'team-alpha-session',
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-01-01T00:00:00.000Z',
    next_task_id: 1,
  }));
  return { cwd, root };
}

const workerDirOf = (root) => join(root, 'workers', WORKER);
const failureFileOf = (root) => join(workerDirOf(root), 'provider-failure.json');
const readFailure = (root) => JSON.parse(readFileSync(failureFileOf(root), 'utf8'));
const noticeFileOf = (root) => join(workerDirOf(root), 'provider-notice.json');

// Dates the window's notice back, as if the last leader message had been sent that long ago.
function ageNotice(root, ms) {
  const notice = JSON.parse(readFileSync(noticeFileOf(root), 'utf8'));
  writeFileSync(noticeFileOf(root), JSON.stringify({ ...notice, notified_at: new Date(Date.now() - ms).toISOString() }));
}

// The environment of a worker process: the given variables only (undefined values are dropped), plus PATH. HOME and USERPROFILE
// are the leader's cwd: outside git the team state root is <home>/.omc (getOmcRoot), so the leader's API reads the fixture's
// <cwd>/.omc. Any other home makes the API look in <home>/.omc, where the fixture's team does not exist.
function workerEnv(root, cwd, extra = {}) {
  const base = {
    PATH: process.env.PATH ?? '',
    HOME: cwd,
    USERPROFILE: cwd,
    OMC_TEAM_WORKER_REPORTS: '1',
    OMC_TEAM_WORKER: `${TEAM}/${WORKER}`,
    OMC_TEAM_STATE_ROOT: root,
    OMC_TEAM_LEADER_CWD: cwd,
    OMC_WORKER_LAUNCH_ATTEMPT_ID: ATTEMPT,
    ...extra,
  };
  return Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined));
}

const stopFailurePayload = (overrides = {}) => JSON.stringify({
  session_id: 'sess-team-worker',
  transcript_path: '/never/opened/transcript.jsonl',
  hook_event_name: 'StopFailure',
  error: 'rate_limit',
  error_details: 'secret-text',
  last_assistant_message: 'secret-reply',
  ...overrides,
});

const runHook = (env, input = stopFailurePayload()) => spawnSync(process.execPath, [HOOK], {
  cwd: lane,
  env,
  input,
  encoding: 'utf8',
  timeout: 30_000,
});

const leaderMailbox = (root) => JSON.parse(readFileSync(join(root, 'mailbox', 'leader-fixed.json'), 'utf8'));

describe('stop-failure-record.mjs as a team worker hook', () => {
  it('writes the error code and class to the worker file, never the details, and stays silent', () => {
    const { cwd, root } = teamFixture('write');
    const result = runHook(workerEnv(root, cwd));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    const text = readFileSync(failureFileOf(root), 'utf8');
    expect(JSON.parse(text)).toEqual({
      schema_version: 1,
      error: 'rate_limit',
      error_class: 'transient',
      launch_attempt_id: ATTEMPT,
      at: expect.any(String),
    });
    expect(text).not.toContain('secret-text');
    expect(text).not.toContain('secret-reply');
  });

  // Old code: the hook returns before any write when OMC_JEV_STOP_FAILURE is unset, so no file exists. Passes on old code too: a guard.
  it.each([
    ['unset', undefined],
    ['0', '0'],
    ['empty', ''],
    ['yes', 'yes'],
    ['1 with spaces', ' 1 '],
  ])('writes nothing when OMC_TEAM_WORKER_REPORTS is %s', (label, value) => {
    const { cwd, root } = teamFixture(`switch-${label.replace(/\W+/g, '-')}`);
    const result = runHook(workerEnv(root, cwd, { OMC_TEAM_WORKER_REPORTS: value }));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(existsSync(failureFileOf(root))).toBe(false);
  });

  // Old code: no file is written. Passes on old code too: a guard.
  it('writes nothing for a missing worker directory and does not create it', () => {
    const { cwd, root } = teamFixture('no-worker-dir', { worker: false });
    const result = runHook(workerEnv(root, cwd));
    expect(result.status).toBe(0);
    expect(existsSync(workerDirOf(root))).toBe(false);
    expect(existsSync(failureFileOf(root))).toBe(false);
  });

  // Old code: no file is written. Passes on old code too: a guard.
  it.each([
    ['worker with a parent segment', { OMC_TEAM_WORKER: `${TEAM}/..` }],
    ['worker with three segments', { OMC_TEAM_WORKER: `${TEAM}/${WORKER}/extra` }],
    ['relative state root', { OMC_TEAM_STATE_ROOT: 'relative-root' }],
  ])('writes nothing for a %s', (label, extra) => {
    const { cwd, root } = teamFixture(`bad-${label.replace(/\W+/g, '-')}`);
    mkdirSync(join(lane, 'relative-root', 'workers', WORKER), { recursive: true });
    const result = runHook(workerEnv(root, cwd, extra));
    expect(result.status).toBe(0);
    expect(existsSync(failureFileOf(root))).toBe(false);
    expect(existsSync(join(lane, 'relative-root', 'workers', WORKER, 'provider-failure.json'))).toBe(false);
  });

  // Old code: no file is written. Passes on old code too: a guard.
  it('exits with code 0 and no output on invalid JSON', () => {
    const { cwd, root } = teamFixture('bad-json');
    const result = runHook(workerEnv(root, cwd), 'not json');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(existsSync(failureFileOf(root))).toBe(false);
  });

  // Old code: no mailbox file is written. Needs dist/: a missing build fails these tests, it does not skip them.
  it('messages the leader once for a repeated error within ten minutes, and never with the details', () => {
    const { cwd, root } = teamFixture('mail-once');
    const env = workerEnv(root, cwd);
    expect(runHook(env).status).toBe(0);
    expect(runHook(env).status).toBe(0);
    const mailbox = leaderMailbox(root);
    expect(mailbox.messages).toHaveLength(1);
    expect(mailbox.messages[0]).toMatchObject({ from_worker: WORKER, to_worker: 'leader-fixed' });
    expect(mailbox.messages[0].body).toContain('rate_limit');
    expect(JSON.stringify(mailbox)).not.toContain('secret-text');
    expect(JSON.stringify(mailbox)).not.toContain('secret-reply');
  });

  // Old code: no mailbox file is written. Needs dist/, as above.
  it('messages the leader again once the earlier report is older than ten minutes', () => {
    const { cwd, root } = teamFixture('mail-window');
    const env = workerEnv(root, cwd);
    expect(runHook(env).status).toBe(0);
    ageNotice(root, ELEVEN_MINUTES_MS);
    expect(runHook(env).status).toBe(0);
    expect(leaderMailbox(root).messages).toHaveLength(2);
  });
});

describe('scripts/lib/team-worker-reports.mjs', () => {
  // Old code: the module does not exist, so every test in this file fails at import.
  it('teamWorkerContext returns the worker paths when the switch, names, root and directory are valid', () => {
    const { cwd, root } = teamFixture('ctx');
    expect(teamWorkerContext(workerEnv(root, cwd))).toEqual({ team: TEAM, worker: WORKER, root, workerDir: workerDirOf(root) });
  });

  it.each([
    ['switch unset', { OMC_TEAM_WORKER_REPORTS: undefined }],
    ['switch 0', { OMC_TEAM_WORKER_REPORTS: '0' }],
    ['name with a space', { OMC_TEAM_WORKER: `${TEAM}/worker 1` }],
    ['name starting with a dash', { OMC_TEAM_WORKER: `${TEAM}/-worker` }],
    ['no separator', { OMC_TEAM_WORKER: TEAM }],
    ['relative root', { OMC_TEAM_STATE_ROOT: 'relative-root' }],
    ['no root', { OMC_TEAM_STATE_ROOT: undefined }],
  ])('teamWorkerContext returns null for %s', (label, extra) => {
    const { cwd, root } = teamFixture(`ctx-${label.replace(/\W+/g, '-')}`);
    expect(teamWorkerContext(workerEnv(root, cwd, extra))).toBeNull();
  });

  it('teamWorkerContext returns null for a missing worker directory and does not create it', () => {
    const { cwd, root } = teamFixture('ctx-missing', { worker: false });
    expect(teamWorkerContext(workerEnv(root, cwd))).toBeNull();
    expect(existsSync(workerDirOf(root))).toBe(false);
  });

  it('recordProviderFailure messages once per error and attempt within the window, and again after it', () => {
    const { cwd, root } = teamFixture('unit-notify');
    const env = workerEnv(root, cwd);
    expect(recordProviderFailure({ error: 'rate_limit' }, 'transient', env))
      .toEqual({ team: TEAM, worker: WORKER, error: 'rate_limit', notify: true });
    markProviderFailureNotified('rate_limit', env);
    expect(recordProviderFailure({ error: 'rate_limit' }, 'transient', env)).toMatchObject({ notify: false });
    expect(recordProviderFailure({ error: 'rate_limit' }, 'transient', workerEnv(root, cwd, { OMC_WORKER_LAUNCH_ATTEMPT_ID: 'attempt-2' })))
      .toMatchObject({ notify: true });
    expect(recordProviderFailure({ error: 'overloaded' }, 'transient', env)).toMatchObject({ notify: true });
    markProviderFailureNotified('overloaded', env);
    expect(recordProviderFailure({ error: 'overloaded' }, 'transient', env)).toMatchObject({ notify: false });
    ageNotice(root, ELEVEN_MINUTES_MS);
    expect(recordProviderFailure({ error: 'overloaded' }, 'transient', env)).toMatchObject({ notify: true });
  });

  it('recordProviderFailure records an error code outside [a-z_] as unknown and writes no details', () => {
    const { cwd, root } = teamFixture('unit-code');
    const env = workerEnv(root, cwd);
    recordProviderFailure({ error: 'Rate-Limit!', error_details: 'secret-text' }, 'unknown', env);
    expect(readFailure(root)).toMatchObject({ error: 'unknown', error_class: 'unknown' });
    expect(readFileSync(failureFileOf(root), 'utf8')).not.toContain('secret-text');
  });

  it('clearProviderFailure removes the file only with the switch on', () => {
    const { cwd, root } = teamFixture('unit-clear');
    const env = workerEnv(root, cwd);
    recordProviderFailure({ error: 'rate_limit' }, 'transient', env);
    clearProviderFailure(workerEnv(root, cwd, { OMC_TEAM_WORKER_REPORTS: '0' }));
    expect(existsSync(failureFileOf(root))).toBe(true);
    clearProviderFailure(env);
    expect(existsSync(failureFileOf(root))).toBe(false);
  });
});

describe('scripts/persistent-mode.mjs as a team worker stop', () => {
  const stopInput = (cwd) => JSON.stringify({ session_id: 'sess-team-stop', cwd, hook_event_name: 'Stop' });

  // Old code: the Stop leaves the file in place. Passes on old code too when the switch is off: a guard.
  it('removes the provider-failure file on a normal Stop of a team worker', () => {
    const { cwd, root } = teamFixture('stop-clear');
    writeFileSync(failureFileOf(root), JSON.stringify({ schema_version: 1, error: 'rate_limit' }));
    const result = spawnSync(process.execPath, [PERSISTENT], {
      cwd, env: workerEnv(root, cwd), input: stopInput(cwd), encoding: 'utf8', timeout: 60_000,
    });
    expect(result.status).toBe(0);
    expect(existsSync(failureFileOf(root))).toBe(false);
  });

  it('keeps the provider-failure file on a Stop when OMC_TEAM_WORKER_REPORTS is not 1', () => {
    const { cwd, root } = teamFixture('stop-keep');
    writeFileSync(failureFileOf(root), JSON.stringify({ schema_version: 1, error: 'rate_limit' }));
    const result = spawnSync(process.execPath, [PERSISTENT], {
      cwd, env: workerEnv(root, cwd, { OMC_TEAM_WORKER_REPORTS: undefined }), input: stopInput(cwd), encoding: 'utf8', timeout: 60_000,
    });
    expect(result.status).toBe(0);
    expect(existsSync(failureFileOf(root))).toBe(true);
  });
});
