/**
 * Starts the publish drain in a detached process, as the reply listener starts its daemon. Hook processes are short, so the drain cannot
 * live in them. One drain runs per project. The drain role is the lock file `drain.pid`, created exclusively; a lock whose process is dead
 * is reaped. The detached process writes its stderr to `drain.log` in the OMC state directory of the project.
 */
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireFileLockSync, releaseFileLockSync, type FileLockHandle } from '../../lib/file-lock.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { isProcessAlive } from '../../platform/index.js';
import { childEnv } from '../../utils/windows-search.js';

const here = fileURLToPath(import.meta.url);

/** A drain lock whose process is dead is reaped once it is this old. Short, so a crashed drain does not hold the queue back. */
const DRAIN_STALE_LOCK_MS = 1_000;

function drainStateDir(project: string): string {
  return join(getOmcRoot(project), 'state', 'memory-publish');
}

/** The pid file of the drain of a project: the lock that holds the drain role. */
export function drainPidFile(project: string): string {
  return join(drainStateDir(project), 'drain.pid');
}

/** The log of the detached drain process of a project. */
export function drainLogFile(project: string): string {
  return join(drainStateDir(project), 'drain.log');
}

/**
 * The module that exports `runMemoryPublishDrainProcess`, as seen from the file that starts the drain. From dist/ and from source it is
 * `run` next to that file. From a bundle (bridge/cli.cjs, bridge/mcp-server.cjs) it is the dist/ module beside bridge/.
 */
export function publishRunModulePath(from: string): string {
  const dir = dirname(from);
  if (basename(dir) === 'bridge') return join(dir, '..', 'dist', 'features', 'memory-publish', 'run.js');
  return join(dir, extname(from) === '.ts' ? 'run.ts' : 'run.js');
}

/** Whether the drain lock names a live process. */
function drainRunning(project: string): boolean {
  try {
    const pid = Number((JSON.parse(readFileSync(drainPidFile(project), 'utf8')) as { pid?: unknown }).pid);
    return Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid);
  } catch {
    return false;
  }
}

/** Takes the drain role of a project. Null when a live drain holds it. */
export function claimDrain(project: string): FileLockHandle | null {
  return acquireFileLockSync(drainPidFile(project), { staleLockMs: DRAIN_STALE_LOCK_MS });
}

/** Gives the drain role back. */
export function releaseDrain(handle: FileLockHandle): void {
  releaseFileLockSync(handle);
}

/** Starts a detached drain of the project unless one is alive. Start failures are logged; the caller's write has already happened. */
export function startPublishDrain(project: string, env: NodeJS.ProcessEnv = process.env): void {
  if (drainRunning(project)) return;
  try {
    const modulePath = publishRunModulePath(here);
    const script = `import(${JSON.stringify(pathToFileURL(modulePath).href)})`
      + `.then(m => m.runMemoryPublishDrainProcess(${JSON.stringify(project)}))`
      + `.catch(error => { console.error('[memory-publish] drain failed:', error instanceof Error ? error.message : 'unknown error'); process.exit(1); });`;
    mkdirSync(drainStateDir(project), { recursive: true });
    const log = openSync(drainLogFile(project), 'a', 0o600);
    try {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        detached: true,
        stdio: ['ignore', log, log],
        cwd: project,
        env: childEnv(env),
        windowsHide: true,
      });
      child.on('error', error => {
        console.error(`[memory-publish] could not start the drain: ${error.message}`);
      });
      child.unref();
    } finally {
      closeSync(log);
    }
  } catch (error) {
    console.error(`[memory-publish] could not start the drain: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}
