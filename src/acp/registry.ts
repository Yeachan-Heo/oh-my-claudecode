/**
 * Registry of ACP runs and sessions: one JSON record per run or session under .omc/state/acp/sessions/.
 *
 * A session has no daemon. Its record says whether a turn is running (status running, with the adapter and owner
 * pids and the control socket); between turns it is idle and the next turn resumes the agent session.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { AcpError } from './jsonrpc.js';

export type SessionStatus = 'running' | 'idle' | 'closed';

export interface SessionRecord {
  id: string;
  label?: string;
  alias: string;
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

/**
 * Claim of a session's turn: .omc/state/acp/<id>.claim, created exclusively (O_EXCL) and holding the owner's pid. Two turns of one session
 * cannot both hold it; a claim whose owner process is gone is stale and is taken over.
 */
export function claimSessionTurn(cwd: string, id: string): () => void {
  const path = join(acpDir(cwd), `${id}.claim`);
  mkdirSync(dirname(path), { recursive: true });
  const busy = () => new AcpError('ACP_SESSION_BUSY', `ACP_SESSION_BUSY: session ${id} has a running turn`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, 'wx');
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(path);
        } catch {
          // Already removed.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = Number(readFileSync(path, 'utf8'));
      if (Number.isInteger(owner) && owner > 0 && isPidAlive(owner)) throw busy();
      try {
        unlinkSync(path);
      } catch {
        // Taken over by another claimant: the next attempt decides.
      }
    }
  }
  throw busy();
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
 * Control endpoint of a running turn: .omc/state/acp/<id>.sock on POSIX. On Windows it is a named pipe, which is not a file: its name
 * carries a hash of the project's acp directory, so two projects never share a pipe, and the session id.
 */
export function socketPathFor(cwd: string, id: string): string {
  if (process.platform === 'win32') {
    const dirHash = createHash('sha256').update(acpDir(cwd)).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\omc-acp-${dirHash}-${id}`;
  }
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

/** Writes the record atomically: a concurrent reader (the heartbeat, another omc acp command) never sees a truncated file. */
export function saveSession(record: SessionRecord): void {
  atomicWriteJsonSync(join(sessionsDir(record.cwd), `${record.id}.json`), record);
}

export function readSession(cwd: string, id: string): SessionRecord | undefined {
  const file = join(sessionsDir(cwd), `${id}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as SessionRecord;
}

/** Every record of the project, the most recently updated first. */
export function listSessions(cwd: string): SessionRecord[] {
  const dir = sessionsDir(cwd);
  const records = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as SessionRecord);
  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * The record a target names: its id or label, or, without a target, the project's most recent record.
 * Anything else is an error, never a new session.
 */
export function resolveSessionTarget(cwd: string, target?: string): SessionRecord {
  const records = listSessions(cwd);
  const found = target === undefined
    ? records.find((record) => record.cwd === resolve(cwd))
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
