/**
 * Registry of ACP runs and sessions: one JSON record per run or session under .omc/state/acp/sessions/.
 *
 * A session has no daemon. Its record says whether a turn is running (status running, with the adapter and owner
 * pids and the control socket); between turns it is idle and the next turn resumes the agent session.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { EMPTY_LOCK_GRACE_MS } from '../lib/mode-state-io.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../platform/process-utils.js';
import { AcpError } from './jsonrpc.js';

export type SessionStatus = 'running' | 'idle' | 'closed';

export interface SessionRecord {
  id: string;
  label?: string;
  alias: string;
  /** Set for a record a team worker writes (`<team>/<worker>`). Without a target, resolveSessionTarget never picks such a record. */
  team_worker?: string;
  /** Absolute project directory the run or session was started in. */
  cwd: string;
  mode: 'run' | 'session';
  status: SessionStatus;
  /** The agent's own session id, reused by session/load or session/resume. */
  agentSessionId?: string;
  /** The agent's protocol version and whether it supports session/load (v1 only). */
  protocolVersion?: number;
  loadSession?: boolean;
  /** Pid of the omc process that runs the turn, and of the adapter it started. */
  ownerPid?: number;
  adapterPid?: number;
  /** Start time of the adapter process (see process-identity.ts); the reap signals adapterPid only while it still matches. */
  adapterStartedAt?: string;
  /** Control endpoint of the running session turn: a socket file on POSIX, a named pipe on Windows. Set while the turn runs, cleared when it ends. */
  controlEndpoint?: string;
  createdAt: string;
  updatedAt: string;
  lastStopReason?: string;
}

/** Unix socket path limit on common platforms (sun_path) is about 104 bytes. */
const SOCKET_PATH_MAX = 100;

function acpDir(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'acp');
}

function sessionsDir(cwd: string): string {
  const dir = join(acpDir(cwd), 'sessions');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The owner of a turn's claim: its pid and start identity (see process-utils.ts), null where the identity could not be read. */
interface ClaimOwner {
  pid: number;
  startedAt: string | null;
}

/** Errno codes of a file system without hard links (exFAT, network shares; libuv reports FAT and exFAT as EISDIR): the claim is created with flag wx there instead. */
const NO_HARD_LINK_CODES = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL', 'EISDIR'];

/**
 * Publishes the staged owner at the claim path, failing with EEXIST when the claim is held: a hard link, which makes the claim appear
 * complete at once. On a file system without hard links the claim is created with flag wx and the owner is written into it.
 */
function publishClaim(staging: string, path: string, owner: ClaimOwner): void {
  try {
    linkSync(staging, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === undefined || !NO_HARD_LINK_CODES.includes(code)) throw error;
    writeFileSync(path, JSON.stringify(owner), { flag: 'wx' });
  }
}

/**
 * Claim of a session's turn: .omc/state/acp/<id>.claim, holding the owner (JSON). The owner is written to a private file first and then
 * hard linked to the claim path, so the claim appears complete or not at all, and two turns of one session cannot both hold it. Where
 * the file system has no hard links, the claim is created with flag wx, so an empty claim there is a writer that has not written yet or
 * one that died first. A claim is taken over only when its owner is certainly gone (see isClaimStale).
 */
export function claimSessionTurn(cwd: string, id: string): () => void {
  const path = join(acpDir(cwd), `${id}.claim`);
  mkdirSync(dirname(path), { recursive: true });
  const busy = () => new AcpError('ACP_SESSION_BUSY', `ACP_SESSION_BUSY: session ${id} has a running turn`);
  // The identity is read before anything is linked: a slow read (PowerShell on Windows) never sits between the claim and its owner.
  const owner: ClaimOwner = { pid: process.pid, startedAt: getProcessStartIdentitySync(process.pid) };
  const staging = `${path}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(owner), { flag: 'wx' });
    // null when the claim is gone. A claim that cannot be read is held by a live owner.
    const readClaim = (): string | null => {
      try {
        return readFileSync(path, 'utf8');
      } catch (readError) {
        // Released between the failed publish and this read: the next attempt decides. Any other failure leaves the owner live.
        if ((readError as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw busy();
      }
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        publishClaim(staging, path, owner);
        return () => {
          try {
            unlinkSync(path);
          } catch {
            // Already removed.
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let content = readClaim();
        if (content === '') {
          // A claim still empty after the grace has no live writer. On a file system without hard links a writer can take a
          // while to write its owner.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, EMPTY_LOCK_GRACE_MS);
          content = readClaim();
        }
        if (content === null) continue;
        if (!isClaimStale(content)) throw busy();
        try {
          unlinkSync(path);
        } catch {
          // Taken over by another claimant: the next attempt decides.
        }
      }
    }
    throw busy();
  } finally {
    // A linked claim keeps its content in the claim path; the private file is removed either way.
    try {
      unlinkSync(staging);
    } catch {
      // Never written, or already removed.
    }
  }
}

/**
 * Whether a claim names an owner that is certainly gone: its pid does not run, or it runs with another start identity (the pid was
 * handed to another process). An empty claim names no owner: its writer died before it wrote the owner (claimSessionTurn reads an empty
 * claim again after a pause first). A bare number is the claim of v5.27.0 to v5.29.1, which held only the pid. A claim that cannot be
 * parsed, a pid that cannot be read, or an identity that cannot be read now, all leave the owner live.
 */
function isClaimStale(content: string): boolean {
  if (content.trim() === '') return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return false;
  }
  const owner: Partial<ClaimOwner> = typeof parsed === 'number' ? { pid: parsed } : ((parsed ?? {}) as Partial<ClaimOwner>);
  const { pid, startedAt } = owner;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return true;
  if (typeof startedAt !== 'string') return false;
  const current = getProcessStartIdentitySync(pid);
  return current !== null && current !== startedAt;
}

/**
 * Whether the process that runs the turn of a record still runs. The claim of the turn tells it from another process that got the same pid;
 * without a claim that names the pid (a turn of an older omc) the pid alone decides.
 */
export function isTurnOwnerAlive(cwd: string, record: SessionRecord): boolean {
  if (record.ownerPid === undefined || !isPidAlive(record.ownerPid)) return false;
  try {
    const claim = readFileSync(join(acpDir(cwd), `${record.id}.claim`), 'utf8');
    return (JSON.parse(claim) as Partial<ClaimOwner> | null)?.pid !== record.ownerPid || !isClaimStale(claim);
  } catch {
    return true;
  }
}

/** A pid that is running, or that belongs to another user (EPERM). */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Control endpoint of a session turn, chosen when the turn starts and saved in its record: .omc/state/acp/<id>.sock on POSIX. On Windows
 * it is a named pipe, which is not a file: its name carries random bytes drawn for this turn, so a pipe name is never reused and is never
 * computed again from the --cwd of a later command.
 */
export function newControlEndpoint(cwd: string, id: string): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\omc-acp-${id}-${randomBytes(8).toString('hex')}`;
  const path = join(acpDir(cwd), `${id}.sock`);
  if (path.length > SOCKET_PATH_MAX) {
    throw new AcpError('ACP_SOCKET_PATH_TOO_LONG', `control socket path is ${path.length} bytes, over ${SOCKET_PATH_MAX}: ${path}`);
  }
  return path;
}

/** A POSIX control socket is a file that can be checked and removed. A Windows named pipe is not on disk. */
export function socketIsFile(path: string): boolean {
  return process.platform !== 'win32' && existsSync(path);
}

/**
 * Removes the POSIX control socket of a turn that ended, if the record names the socket this project gives the record. A record can be
 * edited by hand and point at any path, so only a socket at that exact path is removed.
 */
export function removeControlSocket(cwd: string, record: SessionRecord): void {
  if (process.platform === 'win32' || record.controlEndpoint === undefined) return;
  const expected = join(acpDir(cwd), `${record.id}.sock`);
  if (record.controlEndpoint !== expected || !existsSync(expected)) return;
  if (lstatSync(expected).isSocket()) unlinkSync(expected);
}

/** Writes the record atomically: a concurrent reader (the heartbeat, another omc acp command) never sees a truncated file. */
export function saveSession(record: SessionRecord): void {
  saveSessionIn(record.cwd, record);
}

/**
 * Writes the record into the sessions directory of `cwd`, the project it was listed from. saveSession takes that directory from
 * record.cwd, which a hand-edited record can name anywhere.
 */
export function saveSessionIn(cwd: string, record: SessionRecord): void {
  atomicWriteJsonSync(join(sessionsDir(cwd), `${record.id}.json`), record);
}

export function readSession(cwd: string, id: string): SessionRecord | undefined {
  const file = join(sessionsDir(cwd), `${id}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as SessionRecord;
}

/**
 * Every record of the project, the most recently updated first. A file whose record names another id (a hand-edited id with `../`, say)
 * is skipped: the record is written under its id, so that id must be the file's name.
 */
export function listSessions(cwd: string): SessionRecord[] {
  const dir = sessionsDir(cwd);
  const records: SessionRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const record = JSON.parse(readFileSync(join(dir, name), 'utf8')) as SessionRecord;
    if (record.id === basename(name, '.json')) records.push(record);
  }
  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * The record a target names: its id or label, or, without a target, the project's most recent record that no team worker owns.
 * Anything else is an error, never a new session.
 */
export function resolveSessionTarget(cwd: string, target?: string): SessionRecord {
  const records = listSessions(cwd);
  const found = target === undefined
    ? records.find((record) => record.cwd === resolve(cwd) && record.team_worker === undefined)
    : records.find((record) => record.id === target || record.label === target);
  if (!found) {
    const named = target === undefined ? '' : ` "${target}"`;
    throw new AcpError('ACP_TARGET_UNRESOLVED', `Unable to resolve session target${named} in ${resolve(cwd)}`);
  }
  return found;
}

export function touch(record: SessionRecord): SessionRecord {
  return { ...record, updatedAt: new Date().toISOString() };
}
