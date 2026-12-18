/**
 * Scheduler of the offline tuners, without a daemon: a session start with the tuner on starts one detached child that runs
 * all tuners, when the last run is at least a day old and no OMC session was active in the last 30 minutes.
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { resolveProjectMemoryRoot } from '../../hooks/project-memory/root.js';
import { DAY_MS, readTunerState, writeTunerState, type TunerState } from './state.js';

export const IDLE_MS = 30 * 60 * 1000;

export interface TunerSpawnChild {
  on(event: 'error', listener: () => void): unknown;
  unref(): unknown;
}

export type TunerSpawn = (command: string, args: string[], options: SpawnOptions) => TunerSpawnChild;

/**
 * Whether a scheduled run starts now. `sessionsMtimeMs` is the mtime of <omcRoot>/state/sessions (undefined when absent).
 */
export function isTunerDue({ state, now, sessionsMtimeMs }: { state: TunerState; now: number; sessionsMtimeMs?: number }): boolean {
  if (state.mode !== 'on') return false;
  if (state.pausedUntil !== undefined && state.pausedUntil > now) return false;
  if (state.lastRunAt !== undefined && now - state.lastRunAt < DAY_MS) return false;
  if (sessionsMtimeMs !== undefined && now - sessionsMtimeMs < IDLE_MS) return false;
  return true;
}

function sessionsMtimeOf(projectRoot: string): number | undefined {
  try {
    return statSync(join(getOmcRoot(projectRoot), 'state', 'sessions')).mtimeMs;
  } catch {
    return undefined;
  }
}

// The child loads the built runner and runs every tuner of the project; it takes the tuner lock for each model call itself.
function runnerSource(projectRoot: string): string {
  const runner = pathToFileURL(fileURLToPath(new URL('./run.js', import.meta.url))).href;
  return `import(${JSON.stringify(runner)})`
    + `.then(({ runScheduledTuner }) => runScheduledTuner(${JSON.stringify(projectRoot)}))`
    + '.catch(() => {});';
}

/**
 * Starts the scheduled run in the background when it is due. Returns true when a child was started.
 */
export function scheduleTunerRun({
  directory,
  now = Date.now(),
  env = process.env,
  spawnFn = spawn,
}: {
  directory: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
  spawnFn?: TunerSpawn;
}): boolean {
  const projectRoot = resolveProjectMemoryRoot(directory);
  const state = readTunerState(projectRoot);
  if (!isTunerDue({ state, now, sessionsMtimeMs: sessionsMtimeOf(projectRoot) })) return false;
  // The start is recorded here, so a session start that comes before the child runs does not start a second one.
  writeTunerState(projectRoot, { ...state, lastRunAt: now });
  try {
    const child = spawnFn(process.execPath, ['--input-type=module', '-e', runnerSource(projectRoot)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Best-effort: a failed start leaves the tuners for the next session start.
    return false;
  }
  return true;
}
