/**
 * Server side of the shared LSP daemon. It owns one listening socket, counts attached
 * connections as leases, and stops after LSP_DAEMON_IDLE_MS with no lease.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import type { OutputContext } from '../../grouped-file-output.js';
import { getCurrentProcessStartTime, isProcessAlive } from '../../python-repl/session-lock.js';
import { withProcessIdentityFileLock } from '../../../team/process-identity-lock.js';
import {
  LSP_DAEMON_MAX_LINE_LENGTH,
  LSP_DAEMON_PROTOCOL_VERSION,
  LineReader,
  encodeMessage,
  parseRequest,
  type LspDaemonResponse,
  type LspToolResult,
} from './protocol.js';

/** A daemon with no attached connection stops after this long. */
export const LSP_DAEMON_IDLE_MS = 30 * 60 * 1000;

/** Delay before an automatic stop whose teardown failed is retried. */
export const LSP_DAEMON_STOP_RETRY_MS = 1_000;

/** In-process shutdowns by socket path, so a replacement start waits for the cleanup instead of racing it for the lock. */
const pendingShutdowns = new Map<string, Set<Promise<void>>>();

async function waitForPendingShutdowns(socketPath: string): Promise<void> {
  const key = path.resolve(socketPath);
  for (;;) {
    const pending = pendingShutdowns.get(key);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled([...pending]);
  }
}

export interface LspDaemonTool {
  name: string;
  /** Runs one call. context is the output settings of that call, not of the daemon process. */
  handler: (args: Record<string, unknown>, context: OutputContext) => Promise<LspToolResult>;
}

export interface LspDaemonServerOptions {
  socketPath: string;
  pidPath: string;
  tools: LspDaemonTool[];
  /** Runs once when the daemon stops, after it has stopped listening and removed its socket and pid files. */
  onExit?: () => void | Promise<void>;
}

export interface LspDaemonServer {
  /** Number of attached connections that keep the daemon alive. */
  leaseCount(): number;
  /** Stops listening, drops every connection, removes the socket and pid files, then runs onExit once. A stop that could not
   * clean up, such as a directory-lock timeout, leaves close() retryable instead of caching the failure. */
  close(): Promise<void>;
}

function errorMessage(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message : error;
    return typeof message === 'string' ? message : String(message);
  } catch {
    return 'Unknown error';
  }
}

/** Whether something accepts connections on socketPath. A socket that refuses or is missing is stale. */
function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = net.createConnection({ path: socketPath });
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}

/**
 * Classifies a recorded staging socket whose inode is unknown. Only a refused connection proves the entry is stale; a probe that
 * cannot resolve the recorded path (for example an absolute path beyond the Unix limit) leaves the entry alone.
 */
function probeRecordedSocket(socketPath: string): Promise<'live' | 'stale' | 'unknown'> {
  return new Promise((resolve) => {
    const probe = net.createConnection({ path: socketPath });
    probe.once('connect', () => {
      probe.destroy();
      resolve('live');
    });
    probe.once('error', (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code;
      probe.destroy();
      resolve(code === 'ECONNREFUSED' ? 'stale' : 'unknown');
    });
  });
}

/** Whether an entry exists, including a dangling symlink. */
function entryExists(entryPath: string): boolean {
  try {
    fs.lstatSync(entryPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** A staging socket pathname in the same directory that fits whenever the target path fits. */
function stagingSocketPath(socketPath: string): string {
  const dir = path.dirname(socketPath);
  const base = path.basename(socketPath);
  const length = Math.max(1, Math.min(13, base.length));
  for (let attempt = 0; attempt < 8; attempt++) {
    let name: string;
    if (length === 1) {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
      name = alphabet[randomBytes(1)[0] % alphabet.length];
    } else {
      name = `.${randomBytes(8).toString('hex').slice(0, length - 1)}`;
    }
    if (name === base) continue;
    const candidate = path.join(dir, name);
    if (!entryExists(candidate)) return candidate;
  }
  throw new Error(`cannot choose a staging socket path for ${socketPath}`);
}

interface SocketIdentity {
  dev: number;
  ino: number;
}

/** The address to bind: listen() reads any numeric string as a port, so give a bare numeric name a path prefix. */
function stagingBindPath(stagingPath: string): string {
  if (path.isAbsolute(stagingPath) || path.dirname(stagingPath) !== '.') return stagingPath;
  if (!Number.isFinite(Number(stagingPath))) return stagingPath;
  return `.${path.sep}${stagingPath}`;
}

function lstatIfExists(entryPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(entryPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function lstatIdentity(entryPath: string): SocketIdentity {
  const stat = fs.lstatSync(entryPath);
  return { dev: stat.dev, ino: stat.ino };
}

/** Removes entryPath only if it still names the inode this daemon created. */
function removeOwnedEntry(entryPath: string | undefined, identity: SocketIdentity | undefined): void {
  if (!entryPath || !identity) return;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(entryPath);
  } catch (error) {
    // A missing entry is already clean; any other lookup failure must not be mistaken for a completed removal.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.dev === identity.dev && stat.ino === identity.ino) fs.rmSync(entryPath, { force: true });
}

/** Serializes Unix startup in the socket directory itself, independent of TMPDIR and pid-file paths. */
function startupLockPath(socketPath: string): string | undefined {
  let canonicalDirectory: string;
  try {
    canonicalDirectory = fs.realpathSync(path.resolve(path.dirname(socketPath)));
  } catch {
    return undefined;
  }
  const digest = createHash('sha256').update(canonicalDirectory).digest('hex');
  return path.join(canonicalDirectory, `.omc-lsp-start-${digest}`);
}

/** Whether the pid file names this process, so this daemon may remove the files of its paths. */
function ownsPidFile(pidPath: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(pidPath, 'utf8')) as { pid?: unknown }).pid === process.pid;
  } catch {
    return false;
  }
}

interface StagingRecord {
  path: string;
  dev?: number;
  ino?: number;
}

export interface PidRecord {
  pid: number;
  startTime?: number;
  protocol?: number;
  /** The endpoint the daemon listens on, as the daemon recorded it when it started. */
  socketPath?: string;
  staging?: StagingRecord;
  retained?: StagingRecord[];
  /** Set when a failed start kept this record so a later start can reclaim the staging entry it could not remove. */
  failed?: boolean;
}

function readStagingRecord(value: unknown): StagingRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as { path?: unknown; dev?: unknown; ino?: unknown };
  if (typeof record.path !== 'string') return undefined;
  if (typeof record.dev === 'number' && typeof record.ino === 'number') {
    return { path: record.path, dev: record.dev, ino: record.ino };
  }
  return { path: record.path };
}

export function readPidRecord(pidPath: string): PidRecord | null {
  try {
    const value = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as {
      pid?: unknown;
      startTime?: unknown;
      protocol?: unknown;
      socketPath?: unknown;
      staging?: unknown;
      retained?: unknown;
      failed?: unknown;
    };
    if (typeof value.pid !== 'number') return null;
    return {
      pid: value.pid,
      startTime: typeof value.startTime === 'number' ? value.startTime : undefined,
      protocol: typeof value.protocol === 'number' ? value.protocol : undefined,
      socketPath: typeof value.socketPath === 'string' ? value.socketPath : undefined,
      staging: readStagingRecord(value.staging),
      retained: Array.isArray(value.retained)
        ? value.retained
            .map(readStagingRecord)
            .filter((entry): entry is StagingRecord => entry !== undefined)
        : undefined,
      failed: value.failed === true ? true : undefined,
    };
  } catch {
    return null;
  }
}

function writePidRecord(pidPath: string, record: PidRecord): void {
  const tempPath = `${pidPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tempPath, pidPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

/** Removes a dead daemon's retained staging sockets that are provably stale, and returns the records it could not resolve. */
async function reclaimStaleStaging(stale: PidRecord | null): Promise<StagingRecord[]> {
  const candidates = [stale?.staging, ...(stale?.retained ?? [])].filter(
    (entry): entry is StagingRecord => entry !== undefined,
  );
  const unresolved: StagingRecord[] = [];
  for (const candidate of candidates) {
    try {
      const stat = fs.lstatSync(candidate.path);
      if (!stat.isSocket()) continue;
      if (typeof candidate.dev === 'number' && typeof candidate.ino === 'number') {
        if (stat.dev === candidate.dev && stat.ino === candidate.ino) fs.rmSync(candidate.path, { force: true });
        continue;
      }
      const outcome = await probeRecordedSocket(candidate.path);
      if (outcome === 'stale') fs.rmSync(candidate.path, { force: true });
      else if (outcome === 'unknown') unresolved.push(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return unresolved;
}

/** Serializes every claim and every cleanup of one pid file, across processes. */
export function withPidClaimLock<T>(pidPath: string, run: () => Promise<T>): Promise<T> {
  return withProcessIdentityFileLock(`${pidPath}.claim`, run);
}

/**
 * Creates the pid file exclusively. A file left by a daemon that is no longer running (after a crash or SIGKILL) is stale: it is
 * replaced once. A file that names a live daemon fails the start. A short-lived process-identity lock serializes stale takeover,
 * so two processes recovering the same stale pid file cannot remove each other's claim.
 */
async function claimPidFile(pidPath: string, record: PidRecord): Promise<PidRecord | null> {
  const content = JSON.stringify(record);
  return withPidClaimLock(pidPath, async () => {
    try {
      fs.writeFileSync(pidPath, content, { mode: 0o600, flag: 'wx' });
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stale = readPidRecord(pidPath);
    if (stale && !stale.failed && (await isProcessAlive(stale.pid, stale.startTime))) {
      throw new Error(`an LSP daemon is already running as pid ${stale.pid}`);
    }
    // Carry the dead daemon's staging sockets into this claim. If this process dies before they are reclaimed, the record still
    // names them, so the next recovery can remove them instead of leaking a staging entry forever.
    const inherited = stale && (stale.staging || stale.retained)
      ? { ...record, staging: stale.staging, retained: stale.retained }
      : record;
    writePidRecord(pidPath, inherited);
    return stale;
  });
}

/** Encodes an error reply, replacing an oversized diagnostic with a bounded message. */
function encodeErrorReply(id: string, error: string): string {
  const line = encodeMessage({ id, error });
  if (line.length - 1 <= LSP_DAEMON_MAX_LINE_LENGTH) return line;
  return encodeMessage({ id, error: `LSP tool reply exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters` });
}

/**
 * The reply to one tool call. A result that is undefined, or that JSON cannot encode (circular, BigInt), becomes an error reply,
 * so the caller always gets exactly one answer.
 */
function encodeCallReply(id: string, outcome: { result: unknown } | { error: string }): string {
  if ('result' in outcome && outcome.result === undefined) {
    return encodeErrorReply(id, 'LSP tool returned no result');
  }
  try {
    const line = JSON.stringify({ id, ...outcome });
    if (line.length > LSP_DAEMON_MAX_LINE_LENGTH) {
      return encodeErrorReply(id, `LSP tool reply exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`);
    }
    // JSON.stringify drops function and symbol values (and objects whose toJSON returns one), leaving a reply without a result.
    if ('result' in outcome && !('result' in (JSON.parse(line) as Record<string, unknown>))) {
      throw new Error('the result is not JSON-serializable');
    }
    return line + '\n';
  } catch (error) {
    return encodeErrorReply(id, `LSP tool result cannot be encoded: ${errorMessage(error)}`);
  }
}

export async function startLspDaemonServer(options: LspDaemonServerOptions): Promise<LspDaemonServer> {
  await waitForPendingShutdowns(options.socketPath);
  const tools = new Map(options.tools.map((tool): [string, LspDaemonTool] => [tool.name, tool]));
  const sockets = new Set<net.Socket>();
  const leases = new Set<net.Socket>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let closePromise: Promise<void> | undefined;
  let exitNotified = false;
  let filesRemoved = false;

  const clearIdle = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const scheduleIdle = (): void => {
    clearIdle();
    if (stopped) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      stop();
    }, LSP_DAEMON_IDLE_MS);
  };

  const serveConnection = (socket: net.Socket): void => {
    // A stop may still be waiting for the directory lock; a client accepted in that window must not keep the listener open.
    if (stopped) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const reader = new LineReader();
    // A cancelled invocation can leave its handler running, and a peer may reuse that id for a new call before it ends.
    // The token keeps an older invocation from completing or deleting the replacement call.
    const inFlight = new Map<string, symbol>();

    const reply = (response: LspDaemonResponse): void => {
      if (!socket.destroyed) socket.write(encodeMessage(response));
    };

    const finish = (id: string, token: symbol, outcome: { result: unknown } | { error: string }): void => {
      if (inFlight.get(id) !== token) return;
      inFlight.delete(id);
      if (!socket.destroyed) socket.write(encodeCallReply(id, outcome));
    };

    const handle = (line: string): void => {
      const request = parseRequest(line);
      if (!request) {
        socket.destroy();
        return;
      }
      if (request.method === 'attach') {
        leases.add(socket);
        clearIdle();
        reply({ id: request.id, result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION } });
        return;
      }
      if (request.method === 'cancel') {
        // The tool keeps running inside the daemon; its result is dropped because the id is no longer in flight.
        inFlight.delete(request.id);
        return;
      }
      if (!leases.has(socket)) {
        reply({ id: request.id, error: 'attach before calling a tool' });
        return;
      }
      const tool = tools.get(request.tool);
      if (!tool) {
        reply({ id: request.id, error: `Unknown LSP tool: ${request.tool}` });
        return;
      }
      const token = Symbol(request.id);
      inFlight.set(request.id, token);
      Promise.resolve()
        .then(() => tool.handler(request.args, request.context))
        .then(
          (result) => finish(request.id, token, { result }),
          (error: unknown) => finish(request.id, token, { error: errorMessage(error) }),
        );
    };

    socket.on('data', (chunk: Buffer) => {
      let lines: string[];
      try {
        lines = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const line of lines) {
        if (socket.destroyed) break;
        handle(line);
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      inFlight.clear();
      if (leases.delete(socket) && leases.size === 0) scheduleIdle();
    });
  };

  fs.mkdirSync(path.dirname(options.pidPath), { recursive: true, mode: 0o700 });
  // The pid file is the start gate: it is claimed before anything listens. A second daemon for these paths fails here while the
  // first one runs, and never touches its socket or pid file. Clients see the pid as alive and do not start another daemon.
  const startTime = await getCurrentProcessStartTime();
  const pidRecord: PidRecord = { pid: process.pid, startTime, protocol: LSP_DAEMON_PROTOCOL_VERSION, socketPath: options.socketPath };
  const stalePid = await claimPidFile(options.pidPath, pidRecord);

  const server = net.createServer(serveConnection);
  const listen = (listenPath: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  let stagedRecordPath: string | undefined;
  let listenerIdentity: SocketIdentity | undefined;
  let reclaimedStale = false;
  const startUnix = async (): Promise<void> => {
    const unresolvedStaging = await reclaimStaleStaging(stalePid);
    reclaimedStale = true;
    if (await socketAnswers(options.socketPath)) {
      throw new Error(`an LSP daemon already answers at ${options.socketPath}`);
    }
    const endpoint = lstatIfExists(options.socketPath);
    if (endpoint && !endpoint.isSocket()) {
      // A refused connect also happens for a regular file, which must never be deleted as if it were a stale socket.
      throw new Error(`refusing to replace a non-socket entry at ${options.socketPath}`);
    }
    fs.rmSync(options.socketPath, { force: true });
    // Node unlinks the pathname passed to listen() when the server closes. Bind a private staging name and publish it only
    // after setup, so closing this listener can never remove a replacement socket that another daemon published. Bind the
    // address the caller chose, so a relative endpoint keeps its own pathname budget, but record it absolute: recovery may
    // run from another cwd and must resolve the retained socket in this directory.
    const stagingPath = stagingSocketPath(options.socketPath);
    const stagingRecordPath = path.resolve(stagingPath);
    stagedRecordPath = stagingRecordPath;
    pidRecord.retained = unresolvedStaging.length > 0 ? unresolvedStaging : undefined;
    pidRecord.staging = { path: stagingRecordPath };
    writePidRecord(options.pidPath, pidRecord);
    await listen(stagingBindPath(stagingPath));
    const identity = lstatIdentity(stagingPath);
    listenerIdentity = identity;
    pidRecord.staging = { path: stagingRecordPath, dev: identity.dev, ino: identity.ino };
    writePidRecord(options.pidPath, pidRecord);
    server.on('error', (error: Error) => console.error(`LSP daemon server error: ${error.message}`));
    fs.chmodSync(stagingPath, 0o600);
    // Keep the bound staging pathname reserved for the listener lifetime; Node unlinks this path when the server closes.
    // A hard link publishes the live listener atomically without replacing a socket another start published concurrently.
    fs.linkSync(stagingPath, options.socketPath);
  };
  try {
    if (process.platform === 'win32') {
      await listen(options.socketPath);
      server.on('error', (error: Error) => console.error(`LSP daemon server error: ${error.message}`));
    } else {
      const lockPath = startupLockPath(options.socketPath);
      if (lockPath) await withProcessIdentityFileLock(lockPath, startUnix);
      else await startUnix();
    }
  } catch (error) {
    const wasListening = server.listening;
    let rollbackCleanupFailed = false;
    if (wasListening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        removeOwnedEntry(stagedRecordPath, listenerIdentity);
      } catch {
        rollbackCleanupFailed = true;
      }
    }
    // A claim that names a staging entry this rollback could not remove is the only record of it, so it is kept in a failed
    // state that the next start can take over even while this process lives.
    if (ownsPidFile(options.pidPath)) {
      if (rollbackCleanupFailed) writePidRecord(options.pidPath, { ...pidRecord, failed: true });
      else if (!reclaimedStale && stalePid?.staging) writePidRecord(options.pidPath, stalePid);
      else fs.rmSync(options.pidPath, { force: true });
    }
    throw error;
  }

  const clearStopRetry = (): void => {
    if (stopRetryTimer !== undefined) {
      clearTimeout(stopRetryTimer);
      stopRetryTimer = undefined;
    }
  };

  const scheduleStopRetry = (): void => {
    if (stopRetryTimer === undefined) {
      stopRetryTimer = setTimeout(() => {
        stopRetryTimer = undefined;
        stop();
      }, LSP_DAEMON_STOP_RETRY_MS);
    }
  };

  const teardown = async (): Promise<void> => {
    clearIdle();
    for (const socket of sockets) socket.destroy();
    const closeAndRemove = async (): Promise<void> => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (!filesRemoved) {
        // Only the files that this daemon wrote are removed: a daemon that replaced this one's pid file is left alone.
        if (ownsPidFile(options.pidPath)) {
          if (process.platform !== 'win32') {
            // A failed unlink when the listener closed can leave the staging pathname behind, and only its inode proves it is ours.
            removeOwnedEntry(stagedRecordPath, listenerIdentity);
            removeOwnedEntry(options.socketPath, listenerIdentity);
          }
          fs.rmSync(options.pidPath, { force: true });
        }
        // Cleanup is final before onExit runs, so a later retry cannot remove a replacement daemon's files.
        filesRemoved = true;
      }
    };
    if (process.platform === 'win32') {
      await closeAndRemove();
    } else {
      const lockPath = startupLockPath(options.socketPath);
      // The lock is taken before the listener closes so a replacement cannot rebind the freed staging inode before cleanup.
      if (lockPath) await withProcessIdentityFileLock(lockPath, closeAndRemove);
      else await closeAndRemove();
    }
    clearStopRetry();
    if (!exitNotified) {
      exitNotified = true;
      await options.onExit?.();
    }
  };

  const close = (): Promise<void> => {
    if (!closePromise) {
      stopped = true;
      const key = path.resolve(options.socketPath);
      const attempt = teardown();
      let pending = pendingShutdowns.get(key);
      if (!pending) {
        pending = new Set();
        pendingShutdowns.set(key, pending);
      }
      pending.add(attempt);
      const remove = (): void => {
        pending!.delete(attempt);
        if (pending!.size === 0) pendingShutdowns.delete(key);
      };
      attempt.then(remove, remove);
      closePromise = attempt.catch((error: unknown) => {
        // A stop that could not clean up, such as a directory-lock timeout, stays retryable instead of failing forever, and
        // every failed close keeps the automatic retry, including one that a caller started while a retry was pending.
        closePromise = undefined;
        scheduleStopRetry();
        throw error;
      });
    }
    return closePromise;
  };

  /** Stops the daemon from the idle timer, reporting a failed teardown while the scheduled retry keeps trying. */
  const stop = (): void => {
    close().catch((error: unknown) => console.error(`LSP daemon stop failed: ${errorMessage(error)}`));
  };

  scheduleIdle();
  return { leaseCount: () => leases.size, close };
}
