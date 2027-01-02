import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RUN_CJS = join(REPO, 'scripts', 'run.cjs');
const RELEASE = join(REPO, 'scripts', 'check-queue-release.mjs');
const CHILD_TIMEOUT_MS = 30000;
const SID = 'hook-process-budget-session';
const TIMING_FILE = 'hook-timing.jsonl';

// Requiring run.cjs starts no hook: its main runs only as the entry point.
const runner = createRequire(import.meta.url)(RUN_CJS) as {
  checkQueueReleasePreCheck(targetPath: string, env?: NodeJS.ProcessEnv, extraArgs?: string[]): number | null;
};

let dir: string;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'hook-process-budget-'));
  ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// A run with no host configuration: the home, the config directories and the state root all lie under the test directory.
function sandboxEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: join(dir, 'config'),
    APPDATA: join(dir, 'config'),
    OMC_HOME: join(dir, 'omc'),
    ...extra,
  };
}

// The hook names of the timing rows: run.cjs writes one row only when it starts a hook (OMC_HOOK_TIMING=1).
function startedHooks(): string[] {
  try {
    return readFileSync(join(dir, TIMING_FILE), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (JSON.parse(line) as { hook: string }).hook);
  } catch {
    return [];
  }
}

// check-queue-release.mjs through scripts/run.cjs, as hooks/hooks.json runs it for the event.
function runRelease(event: string, extraArgs: string[], env: Record<string, string> = {}): number | null {
  return spawnSync(process.execPath, [RUN_CJS, join('scripts', 'check-queue-release.mjs'), ...extraArgs], {
    cwd: REPO,
    encoding: 'utf8' as const,
    input: JSON.stringify({ cwd: ws, session_id: SID, hook_event_name: event, tool_name: 'Bash', tool_input: { command: 'echo x', run_in_background: true }, tool_use_id: 'tu-x', reason: 'denied' }),
    env: sandboxEnv({ OMC_HOOK_TIMING: '1', OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env }),
    timeout: CHILD_TIMEOUT_MS,
  }).status;
}

describe('check-queue-release gate (scripts/run.cjs)', () => {
  it('without the background limit, no event starts the release', () => {
    expect(runner.checkQueueReleasePreCheck(RELEASE, sandboxEnv(), ['PermissionDenied'])).toBe(0);
    expect(runner.checkQueueReleasePreCheck(RELEASE, sandboxEnv(), [])).toBe(0);
  });

  it('with the limit set in the environment, only PermissionDenied starts the release', () => {
    const env = sandboxEnv({ OMC_MAX_BACKGROUND_TASKS: '2' });
    expect(runner.checkQueueReleasePreCheck(RELEASE, env, ['PermissionDenied'])).toBeNull();
    expect(runner.checkQueueReleasePreCheck(RELEASE, env, [])).toBe(0);
  });

  it('a tool ticket starts the release for any event, as before', () => {
    const queue = join(dir, 'omc', 'state', 'check-queue');
    mkdirSync(queue, { recursive: true });
    writeFileSync(join(queue, 'tool-1.json'), '{}');
    expect(runner.checkQueueReleasePreCheck(RELEASE, sandboxEnv(), [])).toBeNull();
  });
});

describe('check-queue-release through scripts/run.cjs starts a hook only when it has work', () => {
  it('without the limit, a PermissionDenied starts no hook process', () => {
    expect(runRelease('PermissionDenied', ['PermissionDenied'])).toBe(0);
    expect(existsSync(join(dir, TIMING_FILE))).toBe(false);
  });

  it('with the limit set, a PermissionDenied starts the release', () => {
    expect(runRelease('PermissionDenied', ['PermissionDenied'], { OMC_MAX_BACKGROUND_TASKS: '1' })).toBe(0);
    expect(startedHooks()).toEqual(['check-queue-release.mjs PermissionDenied']);
  });

  it('with the limit set, Stop and PostToolBatch start no hook process', () => {
    expect(runRelease('Stop', [], { OMC_MAX_BACKGROUND_TASKS: '1' })).toBe(0);
    expect(runRelease('PostToolBatch', [], { OMC_MAX_BACKGROUND_TASKS: '1' })).toBe(0);
    expect(startedHooks()).toEqual([]);
  });
});
