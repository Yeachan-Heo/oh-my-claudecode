/**
 * Starts the publish drain in a detached process, as the reply listener starts its daemon. Hook processes are short, so the drain cannot
 * live in them. One drain runs per project. The drain role is the lock file `drain.pid`, which names the pid and start identity of the
 * drain process; a lock whose process is dead, or whose pid now belongs to another process, is reaped. The detached process writes its
 * stderr to `drain.log` in the OMC state directory of the project.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../../platform/index.js';
import { childEnv } from '../../utils/windows-search.js';

const here = fileURLToPath(import.meta.url);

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

/** The drain lock: the pid of the drain process and its start identity. The identity is null when it could not be read. */
interface DrainLock {
  pid: number;
  identity: string | null;
}

function readDrainLock(project: string): DrainLock | null {
  try {
    const payload = JSON.parse(readFileSync(drainPidFile(project), 'utf8')) as { pid?: unknown; identity?: unknown };
    return { pid: Number(payload.pid), identity: typeof payload.identity === 'string' ? payload.identity : null };
  } catch {
    return null;
  }
}

/**
 * Whether the lock belongs to a live drain. A live pid whose start identity differs belongs to another process. When the identity cannot
 * be read, the pid is trusted: the lock holds the role rather than letting a second drain run.
 */
function lockHeld(lock: DrainLock): boolean {
  if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0 || !isProcessAlive(lock.pid)) return false;
  if (lock.identity === null) return true;
  const current = getProcessStartIdentitySync(lock.pid);
  return current === null || current === lock.identity;
}

/** Whether a live drain holds the role of a project. */
function drainRunning(project: string): boolean {
  const lock = readDrainLock(project);
  return lock !== null && lockHeld(lock);
}

/**
 * Takes the drain role of a project. Returns false when a live drain holds it. The lock is a hard link to a file that already holds the pid
 * and the identity, so no reader sees a lock without its owner. A lock that is not held is reaped.
 */
export function claimDrain(project: string): boolean {
  const path = drainPidFile(project);
  mkdirSync(dirname(path), { recursive: true });
  const staging = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(staging, `${JSON.stringify({ pid: process.pid, identity: getProcessStartIdentitySync(process.pid) })}\n`, { flag: 'wx', mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(staging, path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const lock = readDrainLock(project);
        if (lock !== null && lockHeld(lock)) return false;
        rmSync(path, { force: true });
      }
    }
    return false;
  } finally {
    rmSync(staging, { force: true });
  }
}

/** Gives the drain role back, unless the lock has passed to another process since. */
export function releaseDrain(project: string): void {
  const lock = readDrainLock(project);
  if (lock !== null && lock.pid === process.pid) rmSync(drainPidFile(project), { force: true });
}

/**
 * Projects whose detached drain this process started and that have not exited yet. The drain writes its lock only once it runs,
 * so the lock alone cannot tell a write made before that.
 */
const startedDrains = new Set<string>();

/**
 * Starts a detached drain of the project unless one is alive or this process has one running. Start failures are logged; the caller's write has already happened.
 */
export function startPublishDrain(project: string, env: NodeJS.ProcessEnv = process.env): void {
  if (startedDrains.has(project) || drainRunning(project)) return;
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
      const forget = (): void => {
        startedDrains.delete(project);
      };
      startedDrains.add(project);
      child.once('exit', forget);
      child.on('error', error => {
        forget();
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
