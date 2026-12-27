/**
 * Finds the shared LSP daemon for this user, starts it when it is not running, and attaches to it.
 */

import * as childProcess from 'child_process';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { OutputContext } from '../../grouped-file-output.js';
import { getRuntimeDir } from '../../python-repl/paths.js';
import { SessionLock, isProcessAlive } from '../../python-repl/session-lock.js';
import { LspDaemonConnection, LspDaemonUnavailableError, isLspDaemonEnabled } from './client.js';
import { LSP_DAEMON_PROTOCOL_VERSION, type LspToolResult } from './protocol.js';
import { readPidRecord, withPidClaimLock } from './server.js';

/** How long a client waits for another client's start to finish. */
const LOCK_TIMEOUT_MS = 10_000;
/** How long a freshly spawned daemon may take to accept an attach. */
const START_TIMEOUT_MS = 5_000;
const START_POLL_MS = 50;

export interface LspDaemonPaths {
  /** Private directory that holds the socket and the pid file. */
  dir: string;
  /** The socket on POSIX. Windows listens on a named pipe whose name the pid file records, so this path is not used there. */
  socketPath: string;
  pidPath: string;
}

export interface LspDaemonStatus {
  reachable: boolean;
  pid: number | null;
  pidAlive: boolean;
}

export interface EnsureOptions {
  paths: LspDaemonPaths;
  /** The bundled daemon entry, bridge/lsp-daemon.cjs. */
  entryPath: string;
  /** Starts the daemon listening at endpoint. Defaults to a detached node process that runs entryPath. */
  spawnDaemon?: (endpoint: string) => void;
  /** Checks an existing socket before any attach to it. Defaults to assertSocketOwner. */
  checkSocketOwner?: (socketPath: string) => void;
  /**
   * Names the pipe of each daemon start. Set when the endpoint is a named pipe, so clients read the name from the pid file before
   * they attach. Defaults to newPipeName on Windows and to the socket path elsewhere.
   */
  nextPipeName?: () => string;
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
 * POSIX resolves relative and empty PATH entries against the process working directory. Resolve them before hashing the
 * daemon identity or launching the daemon so clients started in different directories cannot share a daemon whose
 * executable search path differs from theirs.
 */
function normalizeLspDaemonPathEnv(pathEnv: string): string {
  if (process.platform === 'win32') return pathEnv;
  const cwd = process.cwd();
  return pathEnv
    .split(path.delimiter)
    .map((entry) => {
      if (entry === '') return cwd;
      return path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
    })
    .join(path.delimiter);
}

/**
 * Socket and pid paths for this user. The daemon directory and the file name carry the user, the protocol version and a hash of
 * the settings read by the LSP tools (OMC_LSP_*, OMC_DEVCONTAINER* and OMC_PYTHON_LSP) plus the executable-search environment,
 * with PATH resolved against the working directory. Users on one host do not share a daemon directory, and clients with
 * different settings or search paths use different daemons.
 */
export function resolveLspDaemonPaths(): LspDaemonPaths {
  const executableEnvKeys = new Set(['PATH', 'PATHEXT', 'COMSPEC']);
  const settings = Object.keys(process.env)
    .filter((key) =>
      key.startsWith('OMC_LSP_') ||
      key.startsWith('OMC_DEVCONTAINER') ||
      key === 'OMC_PYTHON_LSP' ||
      executableEnvKeys.has(key.toUpperCase()))
    .sort()
    .map((key) => {
      const value = process.env[key] ?? '';
      return `${key}=${key.toUpperCase() === 'PATH' ? normalizeLspDaemonPathEnv(value) : value}`;
    });
  const owner = ownerOf();
  const safeOwner = owner.replace(/[^A-Za-z0-9_.-]/g, '_');
  const runtimeDir = getRuntimeDir();
  // Include the runtime root so long-XDG fallback paths stay distinct for clients whose locks live under different roots.
  const hash = createHash('sha256').update(JSON.stringify([owner, runtimeDir, settings])).digest('hex').slice(0, 8);
  let dir = path.join(runtimeDir, `lsp-daemon-${safeOwner}`, `v${LSP_DAEMON_PROTOCOL_VERSION}`);
  const socketPath = () => path.join(dir, `${hash}.sock`);
  if (process.platform !== 'win32' && Buffer.byteLength(socketPath(), 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
    // A valid XDG_RUNTIME_DIR can be long enough to push the socket path past sockaddr_un. Use a short per-user location.
    dir = path.join('/tmp', `omc-${safeOwner}`, 'lsp', `v${LSP_DAEMON_PROTOCOL_VERSION}`);
  }
  return { dir, socketPath: socketPath(), pidPath: path.join(dir, `${hash}.pid`) };
}

/** Keep the socket pathname below the Unix-domain limit (104 bytes including the terminator on macOS). */
const MAX_UNIX_SOCKET_PATH_BYTES = 100;

/** A named pipe for one daemon start. The random name keeps another local user from creating the pipe before the daemon does. */
export function newPipeName(): string {
  return `\\\\.\\pipe\\omc-lsp-daemon-${randomBytes(16).toString('hex')}`;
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

/** Attaches to the daemon at endpoint. Returns null when nothing answers there. A socket path is checked for its owner first. */
async function tryAttach(
  endpoint: string,
  checkSocketOwner: (socketPath: string) => void,
  pipe: boolean,
): Promise<LspDaemonConnection | null> {
  if (!pipe && fs.existsSync(endpoint)) checkSocketOwner(endpoint);
  try {
    return await LspDaemonConnection.attach(endpoint);
  } catch (error) {
    if (error instanceof LspDaemonUnavailableError) return null;
    throw error;
  }
}

/**
 * Removes the files of a daemon that is gone. A live pid that does not answer on its socket is left alone:
 * starting a second daemon next to it would split the language servers again. A record marked failed is taken over even while
 * its process lives: the daemon keeps that mark when its start failed.
 */
async function removeStaleDaemon(paths: LspDaemonPaths, pipe: boolean): Promise<void> {
  // Hold the same gate a direct daemon start uses to claim the pid file, so a live daemon cannot publish its pid file and
  // start listening between this snapshot and the unlinks below.
  await withPidClaimLock(paths.pidPath, async () => {
    const record = readPidRecord(paths.pidPath);
    if (record && !record.failed && (await isProcessAlive(record.pid, record.startTime))) {
      throw new LspDaemonUnavailableError(`LSP daemon pid ${record.pid} is alive but its socket does not answer`);
    }
    if (!pipe) fs.rmSync(paths.socketPath, { force: true });
    // A record that names staging sockets stays: the next start reads it to remove them.
    if (!record?.staging && !record?.retained) fs.rmSync(paths.pidPath, { force: true });
  });
}

function spawnDetachedDaemon(entryPath: string, endpoint: string, pidPath: string): void {
  const env = { ...process.env, PATH: normalizeLspDaemonPathEnv(process.env.PATH ?? '') };
  const child = childProcess.spawn(
    process.execPath,
    [entryPath, '--socket', endpoint, '--pid', pidPath],
    { detached: true, stdio: 'ignore', windowsHide: true, env },
  );
  // A failed spawn shows up as the start timeout in waitForDaemon; the listener keeps the error from crashing this process.
  child.on('error', () => undefined);
  child.unref();
}

async function waitForDaemon(
  endpoint: string,
  pidPath: string,
  checkSocketOwner: (socketPath: string) => void,
  pipe: boolean,
): Promise<LspDaemonConnection> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    // On a pipe, a direct start can win the pid file with its own endpoint while the spawned daemon loses. Follow the
    // endpoint recorded by the winner so this caller still attaches to the reachable daemon.
    const endpoints = pipe ? [readPidRecord(pidPath)?.socketPath, endpoint] : [endpoint];
    for (const candidate of new Set(endpoints)) {
      if (!candidate) continue;
      const connection = await tryAttach(candidate, checkSocketOwner, pipe);
      if (connection) return connection;
    }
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
  const nextPipeName = options.nextPipeName ?? (process.platform === 'win32' ? newPipeName : undefined);
  const pipe = nextPipeName !== undefined;
  const checkSocketOwner = options.checkSocketOwner ?? ((socketPath: string) => assertSocketOwner(socketPath));
  if (!fs.existsSync(options.entryPath)) {
    throw new LspDaemonUnavailableError(`LSP daemon bundle not found at ${options.entryPath}; run npm run build`);
  }
  // With a pipe, the running daemon's endpoint is in its pid file. A missing or stale file means there is nothing to attach to.
  const attachRunning = async (): Promise<LspDaemonConnection | null> => {
    const endpoint = pipe ? readPidRecord(paths.pidPath)?.socketPath : paths.socketPath;
    return endpoint ? tryAttach(endpoint, checkSocketOwner, pipe) : null;
  };
  const attached = await attachRunning();
  if (attached) return attached;

  const lock = new SessionLock(`lsp-daemon-${path.basename(paths.socketPath)}`);
  try {
    await lock.acquire(LOCK_TIMEOUT_MS);
  } catch (error) {
    throw new LspDaemonUnavailableError(`cannot take the LSP daemon start lock: ${messageOf(error)}`);
  }
  try {
    // Another client may have started the daemon while this one waited for the lock.
    const raced = await attachRunning();
    if (raced) return raced;
    await removeStaleDaemon(paths, pipe);
    ensurePrivateDir(paths.dir);
    const endpoint = nextPipeName ? nextPipeName() : paths.socketPath;
    (options.spawnDaemon ?? ((started: string) => spawnDetachedDaemon(options.entryPath, started, paths.pidPath)))(endpoint);
    return await waitForDaemon(endpoint, paths.pidPath, checkSocketOwner, pipe);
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
  // Bumped whenever close() supersedes in-flight starts, so an old start cannot publish a connection over a newer one.
  private generation = 0;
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
    const generation = this.generation;
    const attempt = this.open(generation);
    this.connecting = attempt;
    // Clears only its own attempt: close() or a newer connect() may have replaced it while it ran.
    const clear = (): void => {
      if (this.connecting === attempt) this.connecting = null;
    };
    void attempt.then(clear, clear);
    return attempt;
  }

  private async open(generation: number): Promise<LspDaemonConnection> {
    try {
      const connection = await ensureLspDaemonConnection(this.options());
      if (generation !== this.generation) {
        connection.close();
        throw new LspDaemonUnavailableError('LSP daemon start was superseded by close');
      }
      this.sharedConnection = connection;
      this.failure = null;
      return connection;
    } catch (error) {
      const unavailable = error instanceof LspDaemonUnavailableError ? error : new LspDaemonUnavailableError(messageOf(error));
      if (generation === this.generation) {
        this.failure = unavailable;
        this.retryAt = this.now() + RETRY_AFTER_FAILURE_MS;
      }
      throw unavailable;
    }
  }

  /** Runs one LSP tool on the daemon. Throws LspDaemonUnavailableError when the daemon cannot be used. */
  async call(
    tool: string,
    args: Record<string, unknown>,
    context: OutputContext,
    timeoutMs?: number,
  ): Promise<LspToolResult> {
    const connection = await this.connect();
    return connection.call(tool, args, { context, timeoutMs });
  }

  /** Detaches this process from the daemon. The daemon stops once its last lease is gone. */
  async close(): Promise<void> {
    this.generation += 1;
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
  context: OutputContext,
  timeoutMs?: number,
): Promise<LspToolResult> {
  if (!isLspDaemonEnabled()) {
    return Promise.reject(new LspDaemonUnavailableError('the shared LSP daemon is off: OMC_LSP_DAEMON is not 1'));
  }
  return sharedDaemon.call(tool, args, context, timeoutMs);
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
  const record = readPidRecord(paths.pidPath);
  let connection: LspDaemonConnection | null = null;
  try {
    connection = await tryAttach(
      record?.socketPath ?? paths.socketPath,
      (socketPath) => assertSocketOwner(socketPath),
      process.platform === 'win32',
    );
  } catch {
    // The socket exists but is not usable, for example because another user owns it.
    connection = null;
  }
  const pidAlive = record ? await isProcessAlive(record.pid, record.startTime) : false;
  const status: LspDaemonStatus = {
    reachable: connection !== null,
    pid: connection?.pid ?? record?.pid ?? null,
    pidAlive,
  };
  connection?.close();
  return status;
}
