/**
 * Scheduler of the offline tuners, without a daemon: a session start with the tuner on starts one detached child that runs
 * all tuners, when the last run is at least a day old and no OMC session was active in the last 30 minutes.
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import { readdirSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { childEnv } from '../../utils/windows-search.js';
import { DAY_MS, readTunerState, tunerProjectRoot, writeTunerState, type TunerState } from './state.js';

export const IDLE_MS = 30 * 60 * 1000;

export interface TunerSpawnChild {
  on(event: 'error', listener: () => void): unknown;
  unref(): unknown;
}

export type TunerSpawn = (command: string, args: string[], options: SpawnOptions) => TunerSpawnChild;

/**
 * Whether a scheduled run starts now. `sessionsMtimeMs` is the newest activity of the other OMC sessions (undefined when none).
 */
export function isTunerDue({ state, now, sessionsMtimeMs }: { state: TunerState; now: number; sessionsMtimeMs?: number }): boolean {
  if (state.mode !== 'on') return false;
  if (state.pausedUntil !== undefined && state.pausedUntil > now) return false;
  if (state.lastRunAt !== undefined && now - state.lastRunAt < DAY_MS) return false;
  if (sessionsMtimeMs !== undefined && now - sessionsMtimeMs < IDLE_MS) return false;
  return true;
}

function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// The newest mtime among the session folders of <omcRoot>/state/sessions and the files in them, except the session that
// starts the run. A session writes inside its own folder, so the folder itself does not show when it was last active.
function sessionsMtimeOf(projectRoot: string, currentSession?: string): number | undefined {
  const sessions = join(getOmcRoot(projectRoot), 'state', 'sessions');
  let entries: Dirent[];
  try {
    entries = readdirSync(sessions, { withFileTypes: true });
  } catch {
    return undefined;
  }
  let newest: number | undefined;
  const consider = (path: string): void => {
    try {
      const mtime = statSync(path).mtimeMs;
      newest = newest === undefined ? mtime : Math.max(newest, mtime);
    } catch {
      // A file that vanished is not activity.
    }
  };
  for (const entry of entries) {
    if (entry.name === currentSession) continue;
    const path = join(sessions, entry.name);
    consider(path);
    for (const file of entry.isDirectory() ? namesIn(path) : []) consider(join(path, file));
  }
  return newest;
}

// The child loads the built runner and runs every tuner of the session's directory, so the memory location is counted from the directory
// the session started in (a subdirectory is not replaced by its project root); it takes the tuner lock for each model call itself.
function runnerSource(directory: string): string {
  const runner = pathToFileURL(fileURLToPath(new URL('./run.js', import.meta.url))).href;
  return `import(${JSON.stringify(runner)})`
    + `.then(({ runScheduledTuner }) => runScheduledTuner(${JSON.stringify(directory)}))`
    + '.catch(() => {});';
}

/**
 * Starts the scheduled run in the background when it is due. Returns true when a child was started.
 */
export function scheduleTunerRun({
  directory,
  sessionId,
  now = Date.now(),
  env = process.env,
  spawnFn = spawn,
}: {
  directory: string;
  /** The session that starts the run; its own activity does not keep the run back. */
  sessionId?: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
  spawnFn?: TunerSpawn;
}): boolean {
  const projectRoot = tunerProjectRoot(directory);
  const state = readTunerState(projectRoot);
  if (!isTunerDue({ state, now, sessionsMtimeMs: sessionsMtimeOf(projectRoot, sessionId) })) return false;
  // The start is recorded here, so a session start that comes before the child runs does not start a second one.
  writeTunerState(projectRoot, { ...state, lastRunAt: now });
  try {
    const child = spawnFn(process.execPath, ['--input-type=module', '-e', runnerSource(directory)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      // Keeps the search for executables in the current directory off in the child on Windows (no-op elsewhere).
      env: childEnv({ ...env, OMC_HOOK_BACKGROUND_CHILD: '1' }),
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // A start that fails at once restores the last run, so the next session start tries again. A child that starts and
    // then fails (for example a runner file that cannot be imported) still counts as the run of that day.
    writeTunerState(projectRoot, state);
    return false;
  }
  return true;
}
