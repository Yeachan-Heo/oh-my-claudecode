/**
 * ACP client: starts one adapter process, runs the JSON-RPC session methods over its stdio, and
 * stops the adapter's whole process group when the turn ends.
 *
 * Process-group handling follows graph/runtime/executors/command.ts (detached spawn, group kill).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import type { AcpAgentSpec } from './config.js';
import { PermissionGate, type PermissionContext, type PermissionParams } from './permissions.js';
import { AcpError, JsonRpcPeer, maxMessageBytes } from './jsonrpc.js';

const PROTOCOL_VERSION = 1;
const STDERR_TAIL_CHARS = 2000;
const KILL_ESCALATION_MS = 2000;
const METHOD_NOT_FOUND = -32601;

/** Base environment names passed to an adapter; LC_* and XDG_* prefixes pass too. The Windows names are needed to start a command there. */
const BASE_ENV_NAMES = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TMP', 'TEMP',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
];
const BASE_ENV_PREFIXES = ['LC_', 'XDG_'];
/**
 * Credential names (provider keys such as ANTHROPIC_API_KEY, OAuth tokens such as CLAUDE_CODE_OAUTH_TOKEN, and the AWS secrets). An adapter
 * gets them only from the secrets store, never through envAllow.
 */
const PROVIDER_KEY_NAME =
  /(?:_(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN)|^AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|BEARER_TOKEN_BEDROCK))$/i;

/**
 * Environment for an adapter: the base names, the prefixes and the alias's envAllow names only. Windows env names are not case-sensitive
 * (the process env may hold `Path`), so there the names are compared upper-cased; the original key is kept.
 */
export function adapterEnv(
  envAllow: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const fold = (name: string) => (platform === 'win32' ? name.toUpperCase() : name);
  const allowed = new Set(envAllow.map(fold).filter((name) => !PROVIDER_KEY_NAME.test(name)));
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const name = fold(key);
    const base = BASE_ENV_NAMES.includes(name) || BASE_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
    if (base || allowed.has(name)) out[key] = value;
  }
  return out;
}

/**
 * The directory the adapter process starts in. npx runs a built-in adapter from its working directory and reads that directory's
 * node_modules/.bin and .npmrc, so a built-in adapter starts in the home directory. A project command starts in the project. The
 * session directory goes over the protocol either way; with no project directory (doctor) the caller's default applies.
 */
export function adapterStartDir(spec: AcpAgentSpec, projectCwd: string | undefined, home: string): string | undefined {
  return spec.origin === 'default' ? home : projectCwd;
}

/**
 * Whether `command` names a file the adapter can start: a path (relative to startDir), or a name on PATH. On win32 the PATHEXT
 * extensions count, and the extensionless name is the last candidate. `isFile` is injected for tests.
 */
export function programOnPath(
  command: string,
  startDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isFile: (file: string) => boolean = isRegularFile,
): boolean {
  const paths = platform === 'win32' ? win32 : posix;
  const candidates = (base: string): string[] => {
    if (platform !== 'win32') return [base];
    const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    const known = extensions.map((extension) => extension.toLowerCase());
    if (known.includes(paths.extname(base).toLowerCase())) return [base];
    return [...extensions.map((extension) => base + extension), base];
  };
  if (paths.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return candidates(paths.resolve(startDir, command)).some(isFile);
  }
  for (const entry of (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')) {
    // An empty POSIX entry means the start directory; an empty Windows entry is not a search directory.
    if (entry === '' && platform === 'win32') continue;
    const dir = entry === '' ? startDir : paths.resolve(startDir, entry);
    if (candidates(paths.join(dir, command)).some(isFile)) return true;
  }
  return false;
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Stops the adapter's whole process tree. On POSIX the adapter's process group is signalled. Windows has no process group, and the adapter
 * is started through cmd.exe (shell: true): a kill of that shell leaves the adapter and its children running. There taskkill /T /F ends the
 * tree, and the plain kill of the shell is only the fallback when taskkill cannot run or fails.
 */
export function signalAdapter(
  child: ChildProcess,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform = process.platform,
  spawnTaskkill: (pid: number) => ChildProcess = killTreeWithTaskkill,
): void {
  if (child.pid === undefined) return;
  if (platform === 'win32') {
    const killer = spawnTaskkill(child.pid);
    const fallback = () => {
      try {
        child.kill(signal);
      } catch {
        // The process is already gone.
      }
    };
    killer.on('error', fallback);
    killer.on('exit', (code) => {
      if (code !== 0) fallback();
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process is already gone.
    }
  }
}

/**
 * Kills a child that failed to start its session and waits for its exit, so the pid is gone when the error reaches the caller. A child
 * that never spawned has no pid and no exit to wait for.
 */
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  signalAdapter(child, 'SIGKILL');
  await exited;
}

function killTreeWithTaskkill(pid: number): ChildProcess {
  return spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}

export interface OpenOptions {
  spec: AcpAgentSpec;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Provider credentials of this adapter only (see credentials.ts); added after the base allowlist. */
  credentials?: Record<string, string>;
  onUpdate(params: unknown): void;
  permission: PermissionContext;
  /** Limit for the spawn and the initialize handshake: the turn's timeout, so a silent adapter cannot block the start. */
  timeoutMs?: number;
}

/**
 * Rejects with ACP_TURN_TIMEOUT when the promise does not settle within ms. Undefined ms means no limit. The timer is cleared on settle.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number | undefined, what: string): Promise<T> {
  if (ms === undefined) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AcpError('ACP_TURN_TIMEOUT', `ACP_TURN_TIMEOUT: ACP turn exceeded ${ms} ms while waiting for ${what}`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** The error with the tail of the adapter's stderr appended, when the error came from the adapter stream and the tail is not empty. */
export function withAdapterStderr(error: unknown, stderr: string): unknown {
  const tail = stderr.trim();
  if (!(error instanceof AcpError) || tail === '' || error.code === 'ACP_TURN_TIMEOUT') return error;
  if (error.message.includes('(adapter stderr:')) return error;
  return new AcpError(error.code, `${error.message} (adapter stderr: ${tail})`);
}

/** The parts of a session/new, session/load or session/resume result that the client reads. */
interface SessionResult {
  sessionId?: string;
  configOptions?: Array<{ id: string; category?: string }> | null;
}

interface InitializeResult {
  protocolVersion?: number;
  agentCapabilities?: { loadSession?: boolean };
}

export class AcpConnection {
  /** The config options of the latest session result, read only when the agent has no session/set_model. */
  private configOptions: SessionResult['configOptions'];

  private constructor(
    private readonly child: ChildProcess,
    private readonly peer: JsonRpcPeer,
    private readonly gate: PermissionGate,
    readonly protocolVersion: number,
    readonly loadSession: boolean,
    private readonly stderrOf: () => string,
  ) {}

  static async open(options: OpenOptions): Promise<AcpConnection> {
    const env = options.env ?? process.env;
    // Read before the spawn: an invalid limit (ACP_CONFIG_INVALID) must not leave an adapter running.
    const limit = maxMessageBytes(env);
    const startDir = adapterStartDir(options.spec, options.cwd, env.HOME ?? homedir());
    // A missing program is reported here: on Windows the shell start reports it only on stderr, not as an 'error' event.
    if (!programOnPath(options.spec.command, startDir ?? process.cwd(), env)) {
      throw new AcpError(
        'ACP_ADAPTER_FAILED',
        `cannot start the adapter "${options.spec.command}": the program is not on PATH. Install it, or set another command for this alias under acp.agents in the user config.`,
      );
    }
    const child = spawn(options.spec.command, options.spec.args, {
      cwd: startDir,
      env: { ...adapterEnv(options.spec.envAllow, env), ...(options.credentials ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Windows starts a command such as npx through its .cmd shim, which needs a shell (as in hooks/plugin-patterns). The command and
      // its args come from the local config, never from the task: the task travels over the JSON-RPC stream.
      ...(process.platform === 'win32' ? { shell: true } : {}),
      // Own process group, so close() can reach the adapter's children too.
      ...(process.platform === 'win32' ? {} : { detached: true }),
    });
    // A policy the run cannot answer ends the turn: the gate fails the peer with its error.
    const gate = new PermissionGate(options.permission, (error) => peer.fail(error));
    const peer = new JsonRpcPeer(
      child.stdout!,
      child.stdin!,
      {
        onRequest: async (method, params) => {
          if (method === 'session/request_permission') return gate.answer(params as PermissionParams);
          throw new Error(`unsupported client method ${method}`);
        },
        onNotification: (method, params) => {
          if (method === 'session/update') options.onUpdate(params);
        },
      },
      limit,
    );
    // A command that cannot start (ENOENT, EACCES) emits 'error' and never 'spawn'. Without a listener that 'error' is an uncaught
    // exception that ends the host process. The listener fails the peer; the spawn outcome below is awaited before initialize is sent.
    const failure = (error: Error) => new AcpError('ACP_ADAPTER_FAILED', `cannot start the adapter "${options.spec.command}": ${error.message}`);
    child.on('error', (error) => peer.fail(failure(error)));
    let stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    try {
      // Waits for the outcome of the spawn: stdout can end before 'error' is emitted, and that must not be the reported reason.
      await withDeadline(
        new Promise<void>((resolve, reject) => {
          child.once('spawn', () => resolve());
          child.once('error', (error) => reject(failure(error)));
        }),
        options.timeoutMs,
        'the adapter to start',
      );
      const init = (await withDeadline(
        peer.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        }),
        options.timeoutMs,
        'initialize',
      )) as InitializeResult;
      return new AcpConnection(
        child,
        peer,
        gate,
        init.protocolVersion ?? PROTOCOL_VERSION,
        init.agentCapabilities?.loadSession === true,
        () => stderrTail,
      );
    } catch (error) {
      await stopChild(child);
      if (error instanceof AcpError && error.code === 'ACP_TURN_TIMEOUT') throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const tail = stderrTail.trim();
      throw new AcpError('ACP_ADAPTER_FAILED', tail ? `${reason} (adapter stderr: ${tail})` : reason);
    }
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Stops the adapter's process group at once, without waiting: for a signal handler, which cannot await. */
  stopNow(): void {
    signalAdapter(this.child, 'SIGTERM');
  }

  async newSession(cwd: string): Promise<string> {
    const result = (await this.peer.request('session/new', { cwd, mcpServers: [] })) as SessionResult;
    if (typeof result?.sessionId !== 'string') {
      throw new AcpError('ACP_PROTOCOL', 'session/new returned no sessionId');
    }
    this.configOptions = result.configOptions;
    return result.sessionId;
  }

  /**
   * Continues an agent session from an earlier turn: session/resume on protocol v2, session/load on v1 when the
   * agent advertises loadSession. Any other agent cannot continue it, and the error says so.
   */
  async resumeSession(sessionId: string, cwd: string): Promise<string> {
    const params = { sessionId, cwd, mcpServers: [] };
    let result: unknown;
    if (this.protocolVersion >= 2) result = await this.peer.request('session/resume', params);
    else if (this.loadSession) result = await this.peer.request('session/load', params);
    else {
      throw new AcpError(
        'ACP_RESUME_UNSUPPORTED',
        `ACP_RESUME_UNSUPPORTED: the agent (protocol ${this.protocolVersion}) cannot resume session ${sessionId}: it does not advertise loadSession`,
      );
    }
    this.configOptions = (result as SessionResult | null)?.configOptions;
    return sessionId;
  }

  /** Reply text of one prompt turn; resolves with the stop reason when the turn ends. */
  async prompt(sessionId: string, text: string): Promise<string> {
    const result = (await this.peer.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    })) as { stopReason?: string };
    return result?.stopReason ?? 'end_turn';
  }

  /**
   * session/set_model. An agent without that method (OpenCode 2) gets the model as its model config option, when the session offered one.
   * A model the agent rejects is an error; it is not retried with the other method.
   */
  async setModel(sessionId: string, modelId: string): Promise<void> {
    try {
      await this.peer.request('session/set_model', { sessionId, modelId }).catch((error: unknown) => {
        const configId = this.configOptions?.find((option) => option.category === 'model' || option.id === 'model')?.id;
        if (!(error instanceof AcpError) || error.rpcCode !== METHOD_NOT_FOUND || configId === undefined) throw error;
        return this.peer.request('session/set_config_option', { sessionId, configId, value: modelId });
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AcpError('ACP_MODEL_UNSUPPORTED', `Model option "${modelId}" is not supported by this agent: ${reason}`);
    }
  }

  /** Notification: the adapter answers the turn with stopReason "cancelled". Held permission requests are cancelled too. */
  cancel(sessionId: string): void {
    this.peer.notify('session/cancel', { sessionId });
    this.gate.cancelHeld();
  }

  /** Kills the adapter's process group and waits for the leader to exit. Safe to call twice. */
  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, 'exit');
    signalAdapter(this.child, 'SIGTERM');
    const escalation = setTimeout(() => signalAdapter(this.child, 'SIGKILL'), KILL_ESCALATION_MS);
    await exited;
    clearTimeout(escalation);
  }

  get stderr(): string {
    return this.stderrOf();
  }
}
