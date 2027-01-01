/**
 * Starts the publish drain in a detached process, as the reply listener starts its daemon. Hook processes are short, so the drain cannot
 * live in them. One drain runs per project. The drain role is the lock file `drain.pid`, which names the pid and start identity of the
 * drain process; a lock whose process is dead, or whose pid now belongs to another process, is reaped. The detached process writes its
 * stderr to `drain.log` in the memory state directory of the project (see memoryStateRoot). The process that starts a drain writes the role for it into the lock, and the
 * drain takes it over when it starts, so the role is held from the start of the drain and not only from the moment the drain runs.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { memoryStateRoot } from '../../lib/memory-location.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../../platform/index.js';
import { childEnv } from '../../utils/windows-search.js';

const here = fileURLToPath(import.meta.url);

/** The drain state of a project: under its memory state root, as the queue is (see publishQueueDir). A refused location throws. */
function drainStateDir(project: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(memoryStateRoot(project, env), 'state', 'memory-publish');
}

/** The pid file of the drain of a project: the lock that holds the drain role. */
export function drainPidFile(project: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(drainStateDir(project, env), 'drain.pid');
}

/** The log of the detached drain process of a project. */
export function drainLogFile(project: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(drainStateDir(project, env), 'drain.log');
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

/**
 * The drain lock: the pid of the drain process and its start identity. The identity is null when it could not be read. A `pending` lock is written
 * by the process that started the drain, for the drain process it names; that process takes it over when it starts. `since` is when the lock was written.
 */
interface DrainLock {
  pid: number;
  identity: string | null;
  pending: boolean;
  since: number;
}

function readDrainLock(project: string, env: NodeJS.ProcessEnv = process.env): DrainLock | null {
  try {
    const payload = JSON.parse(readFileSync(drainPidFile(project, env), 'utf8')) as { pid?: unknown; identity?: unknown; pending?: unknown; since?: unknown };
    return {
      pid: Number(payload.pid),
      identity: typeof payload.identity === 'string' ? payload.identity : null,
      pending: payload.pending === true,
      since: typeof payload.since === 'number' ? payload.since : Number.NaN,
    };
  } catch {
    return null;
  }
}

/** A pid and identity read as a match, trusted without reading the identity again until `at` plus IDENTITY_TRUST_MS. */
let trustedIdentity: { pid: number; identity: string; at: number } | null = null;

/** How long a confirmed pid and identity pair is trusted, so repeated writes in one process check only that the pid is alive. */
const IDENTITY_TRUST_MS = 5_000;
/** A pending lock whose drain has not taken it over within this time is free, whatever process its pid names now. */
const PENDING_LOCK_MAX_AGE_MS = 60_000;

/**
 * Whether the lock belongs to a live drain. A live pid whose start identity differs belongs to another process. When the identity cannot
 * be read, the pid is trusted: the lock holds the role rather than letting a second drain run. A pending lock without an identity holds the role
 * only for PENDING_LOCK_MAX_AGE_MS after it was written.
 */
function lockHeld(lock: DrainLock): boolean {
  if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0 || !isProcessAlive(lock.pid)) return false;
  if (lock.identity === null) return !(lock.pending && Date.now() - lock.since > PENDING_LOCK_MAX_AGE_MS);
  const now = Date.now();
  if (trustedIdentity !== null && trustedIdentity.pid === lock.pid && trustedIdentity.identity === lock.identity && now - trustedIdentity.at < IDENTITY_TRUST_MS) {
    return true;
  }
  const current = getProcessStartIdentitySync(lock.pid);
  if (current === null) return true;
  if (current !== lock.identity) return false;
  trustedIdentity = { pid: lock.pid, identity: lock.identity, at: now };
  return true;
}

/** Whether a live drain holds the role of a project. */
function drainRunning(project: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const lock = readDrainLock(project, env);
  return lock !== null && lockHeld(lock);
}

/**
 * Writes the drain role of a project for `owner`. Returns false when a live drain holds it. The lock is a hard link to a file that already holds the
 * owner, so no reader sees a lock without its owner. A lock that is not held is reaped; a pending lock of this process is taken over.
 */
function takeDrainRole(project: string, owner: DrainLock, env: NodeJS.ProcessEnv = process.env): boolean {
  const path = drainPidFile(project, env);
  mkdirSync(dirname(path), { recursive: true });
  const staging = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(staging, `${JSON.stringify(owner)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(staging, path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const lock = readDrainLock(project, env);
        if (lock !== null && lock.pending && lock.pid === process.pid) {
          renameSync(staging, path);
          return true;
        }
        if (lock !== null && lockHeld(lock)) return false;
        rmSync(path, { force: true });
      }
    }
    return false;
  } finally {
    rmSync(staging, { force: true });
  }
}

/** Takes the drain role of a project for this process. Returns false when a live drain holds it. */
export function claimDrain(project: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return takeDrainRole(project, { pid: process.pid, identity: getProcessStartIdentitySync(process.pid), pending: false, since: Date.now() }, env);
}

/** Gives the drain role back, unless the lock has passed to another process since. */
export function releaseDrain(project: string, env: NodeJS.ProcessEnv = process.env): void {
  const lock = readDrainLock(project, env);
  if (lock !== null && lock.pid === process.pid) rmSync(drainPidFile(project, env), { force: true });
}

/**
 * Starts a detached drain of the project unless a live drain holds the role. The role passes to the drain at once: the lock names the drain process,
 * which takes it over when it starts. A write made before that finds the role held, so one synchronous series of writes starts one drain; a write made
 * after the drain has released the role starts a new one, even before the exit event of the old drain arrives. Start failures are logged; the
 * caller's write has already happened.
 */
export function startPublishDrain(project: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    if (drainRunning(project, env)) return;
    const modulePath = publishRunModulePath(here);
    const script = `import(${JSON.stringify(pathToFileURL(modulePath).href)})`
      + `.then(m => m.runMemoryPublishDrainProcess(${JSON.stringify(project)}))`
      + `.catch(error => { console.error('[memory-publish] drain failed:', error instanceof Error ? error.message : 'unknown error'); process.exit(1); });`;
    mkdirSync(drainStateDir(project, env), { recursive: true });
    const log = openSync(drainLogFile(project, env), 'a', 0o600);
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
      // A spawn that failed has no pid and holds no role. When another live drain took the role first, this drain exits at its claim.
      if (child.pid !== undefined) takeDrainRole(project, { pid: child.pid, identity: null, pending: true, since: Date.now() }, env);
      child.unref();
    } finally {
      closeSync(log);
    }
  } catch (error) {
    console.error(`[memory-publish] could not start the drain: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}
