/**
 * Entry point of the bundled shared MCP server (bridge/mcp-shared.cjs):
 *   omc-mcp-shared connect <name>                       relay this session's stdio to the shared server <name>
 *   omc-mcp-shared serve --socket <path> --pid <path>   run a shared server; its definition is read from stdin
 *
 * Definitions live in shared-mcp.json in the global OMC config directory. Shared servers need Unix sockets, so both
 * commands refuse to run on Windows. Nothing here imports the CLI.
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import type { Readable, Writable } from 'node:stream';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCurrentProcessStartTime } from '../../tools/python-repl/session-lock.js';
import { getGlobalOmcConfigRoot, getGlobalOmcStatePath } from '../../utils/paths.js';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';
import { connect } from './bridge.js';
import { resolveSharedDefinition, type SharedDefinition } from './definition.js';
import {
  MCP_SHARED_PROTOCOL_VERSION,
  SHARED_STATUS_OP,
  WINDOWS_UNSUPPORTED_MESSAGE,
  loadSharedKey,
  openSharedSocket,
  type SharedServeInput,
  type SharedStatus,
  type SharedTarget,
} from './host.js';
import { SharedMcpServer, type SharedServerStatus, type SharedSessionStreams } from './server.js';

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

const REGISTRY_FILE = 'shared-mcp.json';
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const USAGE = 'Usage: omc-mcp-shared connect <name> | omc-mcp-shared serve --socket <path> --pid <path>';
const HANDSHAKE_TIMEOUT_MS = 5_000;
const MAX_HANDSHAKE_BYTES = 4096;

/** The path of this file: the bundle when built, the source when run through tsx. */
const ENTRY_PATH = fileURLToPath(import.meta.url);

export interface SharedMcpCliIo {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

type Command = { kind: 'connect'; name: string } | { kind: 'serve'; socketPath: string; pidPath: string };

interface RegistryEntry {
  original: Record<string, unknown>;
  places: string[];
  passEnv: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((item) => typeof item === 'string');
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** The value after a flag, or undefined when the flag is absent or has no value. */
function optionValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index === -1 ? undefined : args[index + 1];
  return value === undefined || value === '' || value.startsWith('--') ? undefined : value;
}

function parseCommand(argv: readonly string[]): Command | null {
  const [verb, ...rest] = argv;
  if (verb === 'connect') {
    const name = rest[0];
    if (rest.length !== 1 || name === undefined || !NAME_PATTERN.test(name)) return null;
    return { kind: 'connect', name };
  }
  if (verb === 'serve') {
    const socketPath = optionValue(rest, '--socket');
    const pidPath = optionValue(rest, '--pid');
    if (rest.length !== 4 || socketPath === undefined || pidPath === undefined) return null;
    if (!path.isAbsolute(socketPath) || !path.isAbsolute(pidPath) || socketPath === pidPath) return null;
    return { kind: 'serve', socketPath, pidPath };
  }
  return null;
}

function fail(io: SharedMcpCliIo, message: string): number {
  io.stderr.write(`${message}\n`);
  return EXIT_FAILURE;
}

/** Reads the registry entry of a server. Undefined when the registry or the entry does not exist. */
function readRegistryEntry(name: string): RegistryEntry | undefined {
  const file = path.join(getGlobalOmcConfigRoot(), REGISTRY_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  let registry: unknown;
  try {
    registry = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  if (!isObject(registry)) throw new Error(`${file} has no servers object.`);
  const servers = registry.servers;
  if (!isObject(servers)) throw new Error(`${file} has no servers object.`);
  if (!Object.hasOwn(servers, name)) return undefined;

  const value: unknown = servers[name];
  if (!isObject(value)) throw new Error(`Shared MCP server "${name}" has an invalid entry in ${REGISTRY_FILE}.`);
  const { original, places, pass_env: passEnv } = value;
  if (!isObject(original) || !isStringArray(places) || (passEnv !== undefined && !isStringArray(passEnv))) {
    throw new Error(`Shared MCP server "${name}" has an invalid entry in ${REGISTRY_FILE}.`);
  }
  return { original, places, passEnv: passEnv ?? [] };
}

/**
 * The definition the shared server runs: the first place whose original entry is still in its config. The message names
 * the server, never a value.
 */
function definitionOf(name: string, entry: RegistryEntry): SharedDefinition {
  const place = entry.places.find((candidate) => isObject(entry.original[candidate]));
  const definition: unknown = place === undefined ? undefined : entry.original[place];
  if (!isObject(definition)) throw new Error(`Shared MCP server "${name}" has no definition in ${REGISTRY_FILE}.`);
  const { command, args = [], env = {}, cwd } = definition;
  if (
    typeof command !== 'string' ||
    !isStringArray(args) ||
    !isStringRecord(env) ||
    (cwd !== undefined && typeof cwd !== 'string')
  ) {
    throw new Error(`Shared MCP server "${name}" has an invalid definition in ${REGISTRY_FILE}.`);
  }
  return { command, args, env, cwd, passEnv: entry.passEnv };
}

async function runConnect(name: string, io: SharedMcpCliIo): Promise<number> {
  const entry = readRegistryEntry(name);
  if (entry === undefined) return fail(io, `Unknown shared MCP server "${name}".`);
  const definition = resolveSharedDefinition(name, definitionOf(name, entry));
  const target: SharedTarget = { name, definition, key: loadSharedKey() };
  await connect({
    name,
    input: io.stdin,
    output: io.stdout,
    open: () => openSharedSocket(target, { entryPath: ENTRY_PATH }),
  });
  return EXIT_OK;
}

function isHandshake(line: string, name: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) && value.omc_shared === MCP_SHARED_PROTOCOL_VERSION && value.server === name;
  } catch {
    return false;
  }
}

/** A status query names no server: its socket path already does. */
function isStatusQuery(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) && value.omc_shared === MCP_SHARED_PROTOCOL_VERSION && value.op === SHARED_STATUS_OP;
  } catch {
    return false;
  }
}

/** Validates the definition the host writes to stdin. Returns null for anything else, and never echoes a value. */
function parseServeInput(text: string): SharedServeInput | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const { name, program, args, cwd, env } = value;
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) return null;
  if (typeof program !== 'string' || program === '' || program.includes('\0')) return null;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  if (!isStringArray(args) || !isStringRecord(env)) return null;
  return { name, program, args, cwd, env };
}

async function readAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/** Sessions that have passed the handshake. The shared server takes them one at a time through the async iterator. */
class SessionQueue implements AsyncIterable<SharedSessionStreams> {
  private readonly ready: SharedSessionStreams[] = [];
  private wake: (() => void) | undefined;

  push(session: SharedSessionStreams): void {
    this.ready.push(session);
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SharedSessionStreams> {
    for (;;) {
      const next = this.ready.shift();
      if (next !== undefined) {
        yield next;
      } else {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
    }
  }
}

/** Reads the first newline-terminated line. Bytes after it are handed back so the session does not lose them. */
function readHandshake(socket: net.Socket): Promise<{ line: string; rest: Buffer } | null> {
  return new Promise((resolve) => {
    let received = Buffer.alloc(0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { line: string; rest: Buffer } | null): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onClose);
      resolve(result);
    };
    const onClose = (): void => finish(null);
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(0x0a);
      if (newline !== -1) {
        finish({ line: received.toString('utf8', 0, newline), rest: received.subarray(newline + 1) });
      } else if (received.length > MAX_HANDSHAKE_BYTES) {
        finish(null);
      }
    };
    timer = setTimeout(() => finish(null), HANDSHAKE_TIMEOUT_MS);
    socket.on('data', onData);
    socket.on('close', onClose);
  });
}

/**
 * Answers a handshake. A status query gets one line of status and no session. A bridge of another protocol or server gets
 * `{"ok":false}` and no session.
 */
function acceptSession(
  socket: net.Socket,
  name: string,
  sessions: SessionQueue,
  status: () => SharedServerStatus,
): void {
  socket.on('error', () => socket.destroy());
  void readHandshake(socket).then((handshake) => {
    if (handshake !== null && isStatusQuery(handshake.line)) {
      const current = status();
      const reply: SharedStatus = {
        ok: true,
        pid: process.pid,
        sessions: current.sessions,
        oldest_call_at: current.oldestCallAt,
        name,
      };
      socket.end(`${JSON.stringify(reply)}\n`);
      return;
    }
    if (handshake === null || !isHandshake(handshake.line, name)) {
      socket.end(`${JSON.stringify({ ok: false })}\n`);
      return;
    }
    socket.write(`${JSON.stringify({ ok: true })}\n`);
    if (handshake.rest.length > 0) socket.unshift(handshake.rest);
    sessions.push({ input: socket, output: socket });
  });
}

function listen(server: net.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(socketPath, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

async function runServe(command: { socketPath: string; pidPath: string }, io: SharedMcpCliIo): Promise<number> {
  const input = parseServeInput(await readAll(io.stdin));
  if (input === null) return fail(io, 'Invalid shared MCP definition on stdin.');

  // Read before the socket accepts anything: from listen to server.run() there must be no await, or a bridge that
  // connects in that window sends its requests while no session is read and they are lost.
  const startTime = await getCurrentProcessStartTime();
  const sessions = new SessionQueue();
  const listener = net.createServer((socket) => acceptSession(socket, input.name, sessions, () => server.status()));
  // A failed listen means another process owns these paths; it is left untouched.
  await listen(listener, command.socketPath);

  // Stops new bridges at once: the listener closes and the socket file goes, while the child exits.
  const release = (): void => {
    listener.close();
    fs.rmSync(command.socketPath, { force: true });
  };
  const server = new SharedMcpServer({
    name: input.name,
    sessions,
    spawnChild: () =>
      childProcess.spawn(input.program, input.args, {
        cwd: input.cwd,
        env: input.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    logPath: getGlobalOmcStatePath('mcp-shared', `${input.name}.log`),
    onStop: release,
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => server.stop());
  }
  try {
    fs.writeFileSync(
      command.pidPath,
      JSON.stringify({ pid: process.pid, startTime, protocol: MCP_SHARED_PROTOCOL_VERSION, socketPath: command.socketPath }),
      { mode: 0o600 },
    );
    await server.run();
    return EXIT_OK;
  } finally {
    release();
    fs.rmSync(command.pidPath, { force: true });
  }
}

/** Runs one command and returns its exit code. Output goes to io only; stdout of `connect` carries JSON-RPC and nothing else. */
export async function runSharedMcpCli(argv: readonly string[], io: SharedMcpCliIo): Promise<number> {
  if (process.platform === 'win32') return fail(io, WINDOWS_UNSUPPORTED_MESSAGE);
  const command = parseCommand(argv);
  if (command === null) {
    io.stderr.write(`${USAGE}\n`);
    return EXIT_USAGE;
  }
  try {
    return command.kind === 'connect' ? await runConnect(command.name, io) : await runServe(command, io);
  } catch (error) {
    return fail(io, error instanceof Error ? error.message : String(error));
  }
}

/** True when this file is the program that was started, not a module that something imported. */
function isEntryPoint(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(ENTRY_PATH);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  hardenWindowsExeSearch();
  void runSharedMcpCli(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  }).then((code) => process.exit(code));
}
