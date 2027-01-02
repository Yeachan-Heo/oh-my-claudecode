/**
 * The local side of a shared MCP server: its socket and key, the lock that lets one process serve every bridge with the
 * same definition, and the handshake a bridge makes before it sends JSON-RPC. The process itself is started through its
 * `serve` entry, which is not part of this module.
 */
import * as childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { assertSocketOwner } from '../../tools/lsp/daemon/ensure.js';
import { readPidRecord } from '../../tools/lsp/daemon/server.js';
import { getRuntimeDir } from '../../tools/python-repl/paths.js';
import { SessionLock, isProcessAlive } from '../../tools/python-repl/session-lock.js';
import { getGlobalOmcConfigRoot } from '../../utils/paths.js';
import { sharedDefinitionHash, type ResolvedSharedDefinition } from './definition.js';

/** The protocol of a shared process and its bridge. Another version gets another directory, so the two never meet. */
export const MCP_SHARED_PROTOCOL_VERSION = 1;

/** The `op` of a handshake that asks a shared process for its status. Such a query opens no session. */
export const SHARED_STATUS_OP = 'status';

/**
 * The one-line answer of a shared process to a status query. `oldest_call_at` is epoch milliseconds or null.
 * `name` is the server's name when the process knows it.
 */
export interface SharedStatus {
  ok: true;
  pid: number;
  sessions: number;
  oldest_call_at: number | null;
  name?: string;
}

/** The message of every refusal on a platform without Unix sockets. */
export const WINDOWS_UNSUPPORTED_MESSAGE = 'Shared MCP servers are not available on Windows.';

const KEY_BYTES = 32;
const KEY_FILE = 'mcp-shared.key';
/** Keeps the socket pathname below the Unix-domain limit (104 bytes including the terminator on macOS). */
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const LOCK_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 120_000;
const START_POLL_MS = 50;
/** How long an empty key file is waited for: publishKey creates it empty before it fills it, where hard links are refused. */
const KEY_WAIT_MS = 1_000;
const KEY_POLL_MS = 20;
/** The cell that Atomics.wait sleeps on. The key is read in sync code, so the wait is sync too. */
const keyPollCell = new Int32Array(new SharedArrayBuffer(4));

/** A refusal that a retry does not fix: another user's socket, another protocol version, no Unix sockets. */
export class SharedMcpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SharedMcpError';
  }
}

/** The socket and pid file of one shared process. */
export interface SharedPaths {
  /** Private directory that holds the socket and the pid file. */
  dir: string;
  /** Directories above `dir` that must be private too, outermost first. */
  parents: string[];
  socketPath: string;
  pidPath: string;
}

/** What the `serve` process reads from its stdin. The definition goes there, never on the command line. */
export interface SharedServeInput {
  name: string;
  program: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/** The server a bridge connects to: its name, its resolved definition, and the user's key that names its process. */
export interface SharedTarget {
  name: string;
  definition: ResolvedSharedDefinition;
  key: Buffer;
}

export interface OpenSharedOptions {
  /** The bundled entry that runs `serve`. */
  entryPath: string;
  /** Starts the process for these paths. Defaults to a detached node process that runs entryPath. */
  spawn?: (paths: SharedPaths, input: SharedServeInput) => void;
  /** Reads a socket's owner. Defaults to lstat. */
  stat?: (target: string) => { uid: number };
  /** Called just before this call starts a process. Not called when a process already runs. */
  onStart?: () => void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codeOf(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

/** This user's uid. Shared servers need Unix sockets; the bridge refuses other platforms before it gets here. */
function uidOf(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new SharedMcpError(WINDOWS_UNSUPPORTED_MESSAGE);
  return uid;
}

/** Creates a directory only this user can use, or throws. An existing directory must be a real one owned by this user. */
function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entry = fs.lstatSync(dir);
  if (!entry.isDirectory() || entry.isSymbolicLink() || entry.uid !== uidOf()) {
    throw new SharedMcpError(`${dir} is not a real directory owned by this user`);
  }
  fs.chmodSync(dir, 0o700);
}

/** Reads the key at keyPath, or returns null when there is none. An empty file is still being written, so it is polled for KEY_WAIT_MS. */
function readKeyIfPresent(keyPath: string): Buffer | null {
  const deadline = Date.now() + KEY_WAIT_MS;
  for (;;) {
    let key: Buffer;
    try {
      key = fs.readFileSync(keyPath);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return null;
      throw error;
    }
    if (key.length === KEY_BYTES) return key;
    if (key.length !== 0 || Date.now() >= deadline) {
      throw new SharedMcpError(`${keyPath} does not hold a valid key; remove it to create a new one.`);
    }
    Atomics.wait(keyPollCell, 0, 0, KEY_POLL_MS);
  }
}

// Errno codes meaning the filesystem has no hard links (DrvFs, exFAT, some shares).
const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL']);

/**
 * Publishes the key at keyPath, which must not exist. The temp file is hard-linked into place when the filesystem supports
 * links. Where it refuses them, the key is written under an exclusive create. EEXIST always means another process published first.
 */
function publishKey(tempPath: string, keyPath: string, key: Buffer): void {
  try {
    fs.linkSync(tempPath, keyPath);
    return;
  } catch (error) {
    if (!LINK_UNSUPPORTED_CODES.has(String(codeOf(error)))) throw error;
  }
  const fd = fs.openSync(keyPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, key);
    fs.fsyncSync(fd);
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* best effort */ }
    fs.rmSync(keyPath, { force: true });
    throw error;
  }
  fs.closeSync(fd);
}

/** The per-user key that names shared processes. It is created once: 32 random bytes in a file only this user can read. */
export function loadSharedKey(): Buffer {
  const keyPath = path.join(getGlobalOmcConfigRoot(), KEY_FILE);
  const existing = readKeyIfPresent(keyPath);
  if (existing) return existing;
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  // The key is written in full under a temporary name and published with link, so no reader sees a partial key where
  // links work. When another process published its key first, EEXIST leaves that key in place.
  const key = randomBytes(KEY_BYTES);
  const tempPath = `${keyPath}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, key, { flag: 'wx', mode: 0o600 });
    publishKey(tempPath, keyPath, key);
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error;
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  const published = readKeyIfPresent(keyPath);
  if (!published) throw new SharedMcpError(`${keyPath} disappeared while it was created`);
  return published;
}

function sharedPathsIn(dir: string, parents: string[], hash: string): SharedPaths {
  return { dir, parents, socketPath: path.join(dir, `${hash}.sock`), pidPath: path.join(dir, `${hash}.pid`) };
}

/** Socket and pid paths of the shared process with this hash. The directory carries the user and the protocol version. */
export function resolveSharedPaths(hash: string): SharedPaths {
  const uid = uidOf();
  const version = `v${MCP_SHARED_PROTOCOL_VERSION}`;
  const runtime = getRuntimeDir();
  const sharedRoot = path.join(runtime, `mcp-shared-${uid}`);
  const dir = path.join(sharedRoot, version);
  if (Buffer.byteLength(path.join(dir, `${hash}.sock`), 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return sharedPathsIn(dir, [runtime, sharedRoot], hash);
  }
  // A long XDG_RUNTIME_DIR or home directory would push the socket past sockaddr_un; use a short per-user location.
  const tmpRoot = path.join('/tmp', `omc-${uid}`);
  const tmpShared = path.join(tmpRoot, 'mcp-shared');
  return sharedPathsIn(path.join(tmpShared, version), [tmpRoot, tmpShared], hash);
}

/** Opens the socket. Resolves null when nothing listens there. */
function connectSocket(socketPath: string): Promise<net.Socket | null> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    // The listener stays attached for the life of the socket, so a later error cannot crash the process.
    socket.on('error', (error: Error) => {
      socket.destroy();
      // A leftover regular file answers ENOTSOCK on macOS and ECONNREFUSED on Linux: both mean nothing listens there.
      const code = codeOf(error);
      if (code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ENOTSOCK') resolve(null);
      else reject(error);
    });
    socket.once('connect', () => resolve(socket));
  });
}

/** Reads the first newline-terminated line. Bytes after it are handed back so the bridge does not lose them. */
function readFirstLine(socket: net.Socket): Promise<{ line: string; rest: Buffer } | null> {
  return new Promise((resolve) => {
    let received = Buffer.alloc(0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { line: string; rest: Buffer } | null): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(0x0a);
      if (newline !== -1) {
        finish({ line: received.toString('utf8', 0, newline), rest: received.subarray(newline + 1) });
      }
    };
    timer = setTimeout(() => {
      socket.destroy();
      finish(null);
    }, HANDSHAKE_TIMEOUT_MS);
    socket.on('data', onData);
    socket.on('close', () => finish(null));
  });
}

function isOkReply(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) && value.ok === true;
  } catch {
    return false;
  }
}

function parseSharedStatus(line: string): SharedStatus | null {
  try {
    const value: unknown = JSON.parse(line);
    if (!isObject(value) || value.ok !== true) return null;
    const { pid, sessions, oldest_call_at: oldest, name } = value;
    if (typeof pid !== 'number' || typeof sessions !== 'number') return null;
    if (oldest !== null && typeof oldest !== 'number') return null;
    if (name !== undefined && typeof name !== 'string') return null;
    return { ok: true, pid, sessions, oldest_call_at: oldest, ...(name === undefined ? {} : { name }) };
  } catch {
    return null;
  }
}

/**
 * Connects to the shared process at these paths and makes the handshake. Resolves null when nothing answers there.
 * @throws SharedMcpError when the socket belongs to another user or the process speaks another protocol version.
 */
async function attachShared(
  name: string,
  paths: SharedPaths,
  stat: OpenSharedOptions['stat'],
): Promise<net.Socket | null> {
  if (!fs.existsSync(paths.socketPath)) return null;
  try {
    assertSocketOwner(paths.socketPath, stat);
  } catch {
    throw new SharedMcpError(`The socket of the shared MCP server "${name}" belongs to another user; refusing to connect.`);
  }
  const socket = await connectSocket(paths.socketPath);
  if (!socket) return null;
  socket.write(`${JSON.stringify({ omc_shared: MCP_SHARED_PROTOCOL_VERSION, server: name })}\n`);
  const reply = await readFirstLine(socket);
  if (reply === null) {
    socket.destroy();
    return null;
  }
  if (!isOkReply(reply.line)) {
    socket.destroy();
    throw new SharedMcpError(`The shared MCP process speaks another version. Run omc mcp shared restart ${name}.`);
  }
  if (reply.rest.length > 0) socket.unshift(reply.rest);
  return socket;
}

/**
 * Asks the shared process at these paths for its status. The query opens no session and starts no process. Resolves null
 * when nothing answers there in time, or when the answer is not a status.
 * @throws SharedMcpError when the socket belongs to another user.
 */
export async function readSharedStatus(paths: SharedPaths): Promise<SharedStatus | null> {
  if (!fs.existsSync(paths.socketPath)) return null;
  try {
    assertSocketOwner(paths.socketPath);
  } catch {
    throw new SharedMcpError('The socket of the shared MCP server belongs to another user; refusing to connect.');
  }
  const socket = await connectSocket(paths.socketPath);
  if (!socket) return null;
  socket.write(`${JSON.stringify({ omc_shared: MCP_SHARED_PROTOCOL_VERSION, op: SHARED_STATUS_OP })}\n`);
  const reply = await readFirstLine(socket);
  socket.destroy();
  return reply === null ? null : parseSharedStatus(reply.line);
}

/** Removes the files of a process that is gone. A live process that does not answer is left alone: a second one would split the server. */
async function removeStaleShared(paths: SharedPaths): Promise<void> {
  const record = readPidRecord(paths.pidPath);
  if (record && (await isProcessAlive(record.pid, record.startTime))) {
    throw new Error(`The shared MCP process ${record.pid} is alive but its socket does not answer.`);
  }
  fs.rmSync(paths.socketPath, { force: true });
  fs.rmSync(paths.pidPath, { force: true });
}

function spawnServe(entryPath: string): (paths: SharedPaths, input: SharedServeInput) => void {
  return (paths, input) => {
    const child = childProcess.spawn(
      process.execPath,
      [entryPath, 'serve', '--socket', paths.socketPath, '--pid', paths.pidPath],
      { detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true },
    );
    // A failed start shows up as the start timeout in waitForShared; the listeners keep the error from crashing this process.
    child.on('error', () => undefined);
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(JSON.stringify(input));
    child.unref();
  };
}

async function waitForShared(name: string, paths: SharedPaths, stat: OpenSharedOptions['stat']): Promise<net.Socket> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const socket = await attachShared(name, paths, stat);
    if (socket) return socket;
    if (Date.now() >= deadline) {
      throw new Error(`The shared MCP server "${name}" did not accept connections within ${START_TIMEOUT_MS / 1000} s.`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, START_POLL_MS));
  }
}

function serveInputOf(target: SharedTarget): SharedServeInput {
  const { program, args, cwd, env } = target.definition;
  return { name: target.name, program, args, cwd, env };
}

/**
 * Connects to the shared process of this target. When none runs, starts one under a lock that every bridge of this user
 * shares, and resolves once it accepts the handshake.
 * @throws SharedMcpError when the socket belongs to another user or the process speaks another protocol version. Any
 * other failure is a plain Error, which a bridge may retry.
 */
export async function openSharedSocket(target: SharedTarget, options: OpenSharedOptions): Promise<net.Socket> {
  const hash = sharedDefinitionHash(target.key, target.name, target.definition);
  const paths = resolveSharedPaths(hash);
  // Checked before any file under these directories is read or removed: a link planted at one of them is refused here.
  for (const dir of [...paths.parents, paths.dir]) ensurePrivateDir(dir);
  const attached = await attachShared(target.name, paths, options.stat);
  if (attached) return attached;
  const lock = new SessionLock(`mcp-shared-${hash}`);
  await lock.acquire(LOCK_TIMEOUT_MS);
  try {
    // Another bridge may have started the process while this one waited for the lock.
    const raced = await attachShared(target.name, paths, options.stat);
    if (raced) return raced;
    await removeStaleShared(paths);
    options.onStart?.();
    (options.spawn ?? spawnServe(options.entryPath))(paths, serveInputOf(target));
    return await waitForShared(target.name, paths, options.stat);
  } finally {
    await lock.release();
  }
}
