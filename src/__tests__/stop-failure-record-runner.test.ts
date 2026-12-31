import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

interface HookCommand {
  command: string;
  timeout: number;
  args: string[];
}

interface HooksJson {
  hooks: Record<string, Array<{ matcher?: string; hooks: HookCommand[] }>>;
}

interface RunnerExports {
  stopFailureRecordPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
}

const runner: RunnerExports = require('../../scripts/run.cjs');

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUN_CJS = join(REPO_ROOT, 'scripts', 'run.cjs');
const HOOK = join(REPO_ROOT, 'scripts', 'stop-failure-record.mjs');
const PLUGIN_ROOT_VAR = '${CLAUDE_PLUGIN_ROOT}';
const SESSION = 'sess-sfr-runner';

let lane: string;
beforeAll(() => {
  lane = mkdtempSync(join(tmpdir(), 'omc-sfr-runner-'));
});
afterAll(() => rmSync(lane, { recursive: true, force: true }));

const freshDir = (name: string): string => {
  const dir = join(lane, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

// Runs the real scripts/run.cjs on the hook script with a StopFailure payload on stdin. The environment is the caller's
// minus every OMC_JEV_STOP_FAILURE* variable; the state dir is always given, so no run writes under the real home.
const runHook = (env: Record<string, string>, payload: Record<string, unknown> = {}) => {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !entry[0].startsWith('OMC_JEV_STOP_FAILURE')),
  );
  return spawnSync(process.execPath, [RUN_CJS, HOOK], {
    cwd: lane,
    env: { ...inherited, CLAUDE_PLUGIN_ROOT: REPO_ROOT, ...env },
    input: JSON.stringify({
      session_id: SESSION,
      transcript_path: '/never/opened/transcript.jsonl',
      cwd: lane,
      hook_event_name: 'StopFailure',
      error: 'rate_limit',
      error_details: 'quota exceeded',
      last_assistant_message: 'Working on it.',
      ...payload,
    }),
    encoding: 'utf-8',
    timeout: 30_000,
  });
};

const jsonlRows = (dir: string): Array<Record<string, unknown>> =>
  readFileSync(join(dir, 'errors.jsonl'), 'utf-8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe('stop-failure-record.mjs through scripts/run.cjs', () => {
  it('is registered under StopFailure behind run.cjs with a 5 s limit', () => {
    const hooks = (JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as HooksJson).hooks;
    const commands = (hooks.StopFailure ?? []).flatMap((entry) => entry.hooks);
    const record = commands.find((hook) => hook.args.at(-1) === `${PLUGIN_ROOT_VAR}/scripts/stop-failure-record.mjs`);
    expect(record).toEqual({
      type: 'command',
      command: 'node',
      timeout: 5,
      args: [`${PLUGIN_ROOT_VAR}/scripts/run.cjs`, `${PLUGIN_ROOT_VAR}/scripts/stop-failure-record.mjs`],
    });
  });

  it('run.cjs stops before the script only when OMC_JEV_STOP_FAILURE is not exactly 1 (after trimming)', () => {
    expect(runner.stopFailureRecordPreCheck(HOOK, {})).toBe(0);
    expect(runner.stopFailureRecordPreCheck(HOOK, { OMC_JEV_STOP_FAILURE: '' })).toBe(0);
    expect(runner.stopFailureRecordPreCheck(HOOK, { OMC_JEV_STOP_FAILURE: '0' })).toBe(0);
    expect(runner.stopFailureRecordPreCheck(HOOK, { OMC_JEV_STOP_FAILURE: 'yes' })).toBe(0);
    expect(runner.stopFailureRecordPreCheck(HOOK, { OMC_JEV_STOP_FAILURE: '1' })).toBeNull();
    expect(runner.stopFailureRecordPreCheck(HOOK, { OMC_JEV_STOP_FAILURE: ' 1 ' })).toBeNull();
    expect(runner.stopFailureRecordPreCheck(join(REPO_ROOT, 'scripts', 'session-start.mjs'), {})).toBeNull();
  });

  it('run.cjs starts the record for a team worker only when OMC_TEAM_WORKER_REPORTS is exactly 1', () => {
    const worker = { OMC_TEAM_WORKER: 't/worker-1' };
    expect(runner.stopFailureRecordPreCheck(HOOK, worker)).toBe(0);
    expect(runner.stopFailureRecordPreCheck(HOOK, { ...worker, OMC_TEAM_WORKER_REPORTS: '1' })).toBeNull();
    expect(runner.stopFailureRecordPreCheck(HOOK, { ...worker, OMC_TEAM_WORKER_REPORTS: '0' })).toBe(0);
    expect(runner.stopFailureRecordPreCheck(HOOK, { ...worker, OMC_TEAM_WORKER_REPORTS: 'true' })).toBe(0);
    expect(runner.stopFailureRecordPreCheck(HOOK, { OMC_TEAM_WORKER_REPORTS: '1' })).toBe(0);
    expect(runner.stopFailureRecordPreCheck(HOOK, {})).toBe(0);
  });

  it.each(['', '0', 'yes'])('writes nothing and prints nothing with OMC_JEV_STOP_FAILURE=%j', (value) => {
    const dir = freshDir(`off-${value || 'unset'}`);
    const env: Record<string, string> = value === '' ? {} : { OMC_JEV_STOP_FAILURE: value };
    const result = runHook({ ...env, OMC_JEV_STOP_FAILURE_DIR: dir });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('with OMC_JEV_STOP_FAILURE=1 writes the session error.json and one errors.jsonl row', () => {
    const dir = freshDir('on');
    const result = runHook({ OMC_JEV_STOP_FAILURE: '1', OMC_JEV_STOP_FAILURE_DIR: dir });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');

    const error = JSON.parse(readFileSync(join(dir, `${SESSION}.error.json`), 'utf-8')) as Record<string, unknown>;
    expect(error).toMatchObject({
      session_id: SESSION,
      error: 'rate_limit',
      errorClass: 'transient',
      details: 'quota exceeded',
      tail: 'Working on it.',
    });

    const rows = jsonlRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: SESSION, error: 'rate_limit', errorClass: 'transient' });
    expect(typeof rows[0]?.ts).toBe('string');
  });

  it('OMC_JEV_STOP_FAILURE_DIR is the directory of the error file, named by the cleaned session id', () => {
    const dir = freshDir('dir');
    const result = runHook({ OMC_JEV_STOP_FAILURE: '1', OMC_JEV_STOP_FAILURE_DIR: dir }, { session_id: 'a/b c' });
    expect(result.status).toBe(0);
    // The lock store of the errors.jsonl lock (scripts/lib/state-lock.mjs) sits beside the lock when no state directory is above it;
    // only that store is left out of the list, the error files are compared exactly.
    expect(readdirSync(dir).filter((name) => !name.startsWith('.state-mutation-locks.db')).sort()).toEqual(['a_b_c.error.json', 'errors.jsonl']);
  });

  it('OMC_JEV_STOP_FAILURE_MAX_B moves a larger errors.jsonl to errors.jsonl.1 before the new row', () => {
    const dir = freshDir('rotate');
    const previous = `${'x'.repeat(200)}\n`;
    writeFileSync(join(dir, 'errors.jsonl'), previous);
    const result = runHook({ OMC_JEV_STOP_FAILURE: '1', OMC_JEV_STOP_FAILURE_DIR: dir, OMC_JEV_STOP_FAILURE_MAX_B: '100' });
    expect(result.status).toBe(0);
    expect(readFileSync(join(dir, 'errors.jsonl.1'), 'utf-8')).toBe(previous);
    expect(jsonlRows(dir)).toHaveLength(1);
  });

  it('OMC_JEV_STOP_FAILURE_MAX_B above the file size keeps the file and appends to it', () => {
    const dir = freshDir('no-rotate');
    const previous = `${'x'.repeat(200)}\n`;
    writeFileSync(join(dir, 'errors.jsonl'), previous);
    const result = runHook({ OMC_JEV_STOP_FAILURE: '1', OMC_JEV_STOP_FAILURE_DIR: dir, OMC_JEV_STOP_FAILURE_MAX_B: '1000000' });
    expect(result.status).toBe(0);
    expect(readdirSync(dir)).not.toContain('errors.jsonl.1');
    const lines = readFileSync(join(dir, 'errors.jsonl'), 'utf-8').split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(previous.trimEnd());
    expect(JSON.parse(lines[1] as string)).toMatchObject({ session_id: SESSION, error: 'rate_limit' });
  });
});
