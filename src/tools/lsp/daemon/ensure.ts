/**
 * Finds the shared LSP daemon for this user, starts it when it is not running, and attaches to it.
 */

import * as childProcess from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { getRuntimeDir } from '../../python-repl/paths.js';
import { SessionLock, isProcessAlive } from '../../python-repl/session-lock.js';
import { LspDaemonConnection, LspDaemonUnavailableError, isLspDaemonEnabled } from './client.js';
import { LSP_DAEMON_PROTOCOL_VERSION, type LspToolResult } from './protocol.js';

/** How long a client waits for another client's start to finish. */
const LOCK_TIMEOUT_MS = 10_000;
/** How long a freshly spawned daemon may take to accept an attach. */
const START_TIMEOUT_MS = 5_000;
const START_POLL_MS = 50;

export interface LspDaemonPaths {
  /** Private directory that holds the socket and the pid file. */
  dir: string;
  socketPath: string;
  pidPath: string;
}

export interface LspDaemonStatus {
  reachable: boolean;
  pid: number | null;
  pidAlive: boolean;
}

interface PidRecord {
  pid: number;
  startTime?: number;
}

export interface EnsureOptions {
  paths: LspDaemonPaths;
  /** The bundled daemon entry, bridge/lsp-daemon.cjs. */
  entryPath: string;
  /** Starts the daemon. Defaults to a detached node process that runs entryPath. */
  spawnDaemon?: () => void;
  /** Checks an existing socket before any attach to it. Defaults to assertSocketOwner. */
  checkSocketOwner?: (socketPath: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** This user: the uid on POSIX, the account name where there is no uid (Windows). */
function ownerOf(): string {
  const uid = process.getuid?.();
  return uid !== undefined ? String(uid) : os.userInfo().username;
}

/**
 * Socket and pid paths for this user. The daemon directory and the file name carry the user, the protocol version and a hash of
 * the OMC_LSP_* and OMC_DEVCONTAINER* settings, so users on one host do not share a daemon directory, and clients with
 * different settings use different daemons.
 */
export function resolveLspDaemonPaths(): LspDaemonPaths {
  const settings = Object.keys(process.env)
    .filter((key) => key.startsWith('OMC_LSP_') || key.startsWith('OMC_DEVCONTAINER'))
    .sort()
    .map((key) => `${key}=${process.env[key] ?? ''}`);
  const owner = ownerOf();
  const hash = createHash('sha256').update(JSON.stringify([owner, settings])).digest('hex').slice(0, 8);
  const dir = path.join(getRuntimeDir(), `lsp-daemon-${owner.replace(/[^A-Za-z0-9_.-]/g, '_')}`, `v${LSP_DAEMON_PROTOCOL_VERSION}`);
  const pidPath = path.join(dir, `${hash}.pid`);
  if (process.platform === 'win32') {
    return { dir, socketPath: `\\\\.\\pipe\\omc-lsp-daemon-${owner.replace(/[^A-Za-z0-9_.-]/g, '_')}-${hash}`, pidPath };
  }
  return { dir, socketPath: path.join(dir, `${hash}.sock`), pidPath };
}

/** Throws unless the socket belongs to the current uid. Only checked on POSIX systems. */
export function assertSocketOwner(
  socketPath: string,
  stat: (target: string) => { uid: number } = (target) => fs.lstatSync(target),
): void {
  if (process.platform === 'win32') return;
  const owner = stat(socketPath).uid;
  const uid = process.getuid?.();
  if (uid !== undefined && owner !== uid) {
    throw new Error(`LSP daemon socket ${socketPath} belongs to uid ${owner}, not ${uid}; refusing to connect`);
  }
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    throw new Error(`LSP daemon directory ${dir} is not a real directory owned by this user`);
  }
  fs.chmodSync(dir, 0o700);
}

function readPidRecord(pidPath: string): PidRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { pid, startTime } = value as { pid?: unknown; startTime?: unknown };
  if (typeof pid !== 'number') return null;
  return { pid, startTime: typeof startTime === 'number' ? startTime : undefined };
}

/** Attaches to the daemon at socketPath. Returns null when nothing answers there. */
async function tryAttach(
  socketPath: string,
  checkSocketOwner: (socketPath: string) => void,
): Promise<LspDaemonConnection | null> {
  if (process.platform !== 'win32' && fs.existsSync(socketPath)) checkSocketOwner(socketPath);
  try {
    return await LspDaemonConnection.attach(socketPath);
  } catch (error) {
    if (error instanceof LspDaemonUnavailableError) return null;
    throw error;
  }
}

/**
 * Removes the files of a daemon that is gone. A live pid that does not answer on its socket is left alone:
 * starting a second daemon next to it would split the language servers again.
 */
async function removeStaleDaemon(paths: LspDaemonPaths): Promise<void> {
  const record = readPidRecord(paths.pidPath);
  if (record && (await isProcessAlive(record.pid, record.startTime))) {
    throw new LspDaemonUnavailableError(`LSP daemon pid ${record.pid} is alive but its socket does not answer`);
  }
  if (process.platform !== 'win32') fs.rmSync(paths.socketPath, { force: true });
  fs.rmSync(paths.pidPath, { force: true });
}

function spawnDetachedDaemon(entryPath: string, paths: LspDaemonPaths): void {
  const child = childProcess.spawn(
    process.execPath,
    [entryPath, '--socket', paths.socketPath, '--pid', paths.pidPath],
    { detached: true, stdio: 'ignore', windowsHide: true },
  );
  // A failed spawn shows up as the start timeout in waitForDaemon; the listener keeps the error from crashing this process.
  child.on('error', () => undefined);
  child.unref();
}

async function waitForDaemon(
  socketPath: string,
  checkSocketOwner: (socketPath: string) => void,
): Promise<LspDaemonConnection> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const connection = await tryAttach(socketPath, checkSocketOwner);
    if (connection) return connection;
    if (Date.now() >= deadline) {
      throw new LspDaemonUnavailableError(`LSP daemon did not accept connections within ${START_TIMEOUT_MS} ms`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, START_POLL_MS));
  }
}

/**
 * Attaches to the running daemon, or starts one under a lock shared by all clients of this user.
 * Throws LspDaemonUnavailableError when the daemon cannot be reached or started. Every other failure on the way (a foreign
 * socket, a directory this user cannot use, a broken attach) is reported as LspDaemonUnavailableError too, so the caller falls
 * back to the local tools. The OMC_LSP_DAEMON switch is not read here: the caller checks it before it calls this.
 */
export async function ensureLspDaemonConnection(options: EnsureOptions): Promise<LspDaemonConnection> {
  try {
    return await attachOrStart(options);
  } catch (error) {
    if (error instanceof LspDaemonUnavailableError) throw error;
    throw new LspDaemonUnavailableError(messageOf(error));
  }
}

async function attachOrStart(options: EnsureOptions): Promise<LspDaemonConnection> {
  const { paths } = options;
  const checkSocketOwner = options.checkSocketOwner ?? ((socketPath: string) => assertSocketOwner(socketPath));
  if (!fs.existsSync(options.entryPath)) {
    throw new LspDaemonUnavailableError(`LSP daemon bundle not found at ${options.entryPath}; run npm run build`);
  }
  const attached = await tryAttach(paths.socketPath, checkSocketOwner);
  if (attached) return attached;

  const lock = new SessionLock(`lsp-daemon-${path.basename(paths.socketPath)}`);
  try {
    await lock.acquire(LOCK_TIMEOUT_MS);
  } catch (error) {
    throw new LspDaemonUnavailableError(`cannot take the LSP daemon start lock: ${messageOf(error)}`);
  }
  try {
    // Another client may have started the daemon while this one waited for the lock.
    const raced = await tryAttach(paths.socketPath, checkSocketOwner);
    if (raced) return raced;
    await removeStaleDaemon(paths);
    ensurePrivateDir(paths.dir);
    (options.spawnDaemon ?? (() => spawnDetachedDaemon(options.entryPath, paths)))();
    return await waitForDaemon(paths.socketPath, checkSocketOwner);
  } finally {
    await lock.release();
  }
}

/** Finds bridge/lsp-daemon.cjs next to the running bundle, or at the package root for src/ and dist/. */
export function resolveDaemonEntry(moduleDir: string = path.dirname(fileURLToPath(import.meta.url))): string {
  const candidates = [
    path.join(moduleDir, 'lsp-daemon.cjs'),
    path.resolve(moduleDir, '..', '..', '..', '..', 'bridge', 'lsp-daemon.cjs'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[1];
}

/** After a failed start the daemon is not tried again for this long; every call in the meantime fails at once. */
const RETRY_AFTER_FAILURE_MS = 60_000;

/**
 * The daemon connection of this process: one attached connection, re-established after the daemon closes it. `options` is read
 * at each connect; `now` is the clock of the failure memo.
 */
export class SharedLspDaemon {
  private sharedConnection: LspDaemonConnection | null = null;
  private connecting: Promise<LspDaemonConnection> | null = null;
  // The last failed start, and the time before which the daemon is not tried again.
  private failure: LspDaemonUnavailableError | null = null;
  private retryAt = 0;

  constructor(
    private readonly options: () => EnsureOptions,
    private readonly now: () => number = Date.now,
  ) {}

  private connect(): Promise<LspDaemonConnection> {
    if (this.sharedConnection && !this.sharedConnection.isClosed) return Promise.resolve(this.sharedConnection);
    if (this.failure && this.now() < this.retryAt) return Promise.reject(this.failure);
    if (this.connecting) return this.connecting;
    const attempt = this.open();
    this.connecting = attempt;
    // Clears only its own attempt: close() or a newer connect() may have replaced it while it ran.
    const clear = (): void => {
      if (this.connecting === attempt) this.connecting = null;
    };
    void attempt.then(clear, clear);
    return attempt;
  }

  private async open(): Promise<LspDaemonConnection> {
    try {
      const connection = await ensureLspDaemonConnection(this.options());
      this.sharedConnection = connection;
      this.failure = null;
      return connection;
    } catch (error) {
      const unavailable = error instanceof LspDaemonUnavailableError ? error : new LspDaemonUnavailableError(messageOf(error));
      this.failure = unavailable;
      this.retryAt = this.now() + RETRY_AFTER_FAILURE_MS;
      throw unavailable;
    }
  }

  /** Runs one LSP tool on the daemon. Throws LspDaemonUnavailableError when the daemon cannot be used. */
  async call(tool: string, args: Record<string, unknown>, cwd: string, timeoutMs?: number): Promise<LspToolResult> {
    const connection = await this.connect();
    return connection.call(tool, args, { cwd, timeoutMs });
  }

  /** Detaches this process from the daemon. The daemon stops once its last lease is gone. */
  async close(): Promise<void> {
    const pending = this.connecting;
    this.connecting = null;
    const connection = this.sharedConnection;
    this.sharedConnection = null;
    connection?.close();
    if (pending) {
      const late = await pending.catch(() => null);
      late?.close();
    }
  }
}

const sharedDaemon = new SharedLspDaemon(() => ({ paths: resolveLspDaemonPaths(), entryPath: resolveDaemonEntry() }));

/**
 * Runs one LSP tool on the shared daemon. Throws LspDaemonUnavailableError when OMC_LSP_DAEMON is not 1 or the daemon cannot be
 * used. timeoutMs bounds the call on this side; without it the client default applies.
 */
export function callLspDaemon(
  tool: string,
  args: Record<string, unknown>,
  cwd: string,
  timeoutMs?: number,
): Promise<LspToolResult> {
  if (!isLspDaemonEnabled()) {
    return Promise.reject(new LspDaemonUnavailableError('the shared LSP daemon is off: OMC_LSP_DAEMON is not 1'));
  }
  return sharedDaemon.call(tool, args, cwd, timeoutMs);
}

/** Detaches this process from the daemon. The daemon stops once its last lease is gone. */
export function closeLspDaemonConnection(): Promise<void> {
  return sharedDaemon.close();
}

/**
 * Reports whether the daemon at these paths answers, and which pid it runs as. No caller in this PR: the bundled daemon's
 * --status command uses it, and that command arrives with the daemon wiring.
 */
export async function readLspDaemonStatus(paths: LspDaemonPaths): Promise<LspDaemonStatus> {
  let connection: LspDaemonConnection | null = null;
  try {
    connection = await tryAttach(paths.socketPath, (socketPath) => assertSocketOwner(socketPath));
  } catch {
    // The socket exists but is not usable, for example because another user owns it.
    connection = null;
  }
  const record = readPidRecord(paths.pidPath);
  const pidAlive = record ? await isProcessAlive(record.pid, record.startTime) : false;
  const status: LspDaemonStatus = {
    reachable: connection !== null,
    pid: connection?.pid ?? record?.pid ?? null,
    pidAlive,
  };
  connection?.close();
  return status;
}
