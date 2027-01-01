/**
 * ACP client: starts one adapter process, runs the JSON-RPC session methods over its stdio, and
 * stops the adapter's whole process group when the turn ends.
 *
 * Process-group handling follows graph/runtime/executors/command.ts (detached spawn, group kill).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { quoteForCmd } from '../cli/tmux-utils.js';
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

export interface AdapterInvocation {
  command: string;
  args: string[];
  /** Passed to spawn on Windows so cmd.exe receives the already quoted command line unchanged. */
  windowsVerbatimArguments?: boolean;
}

const WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const BATCH_FILE = /\.(cmd|bat)$/i;
// cmd.exe reads these even inside double quotes: % expands a variable, ! does when delayed expansion is on, and " ends the
// argument. A line break or NUL ends the command line. A Windows file name cannot hold a double quote.
const UNSAFE_FOR_CMD = /[\r\n\0"%!]/;

/** Windows environment names are not case-sensitive, and the process env may hold `Path` instead of `PATH`. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

/**
 * The directory the adapter process starts in. npx runs an adapter from its working directory and reads that directory's
 * node_modules/.bin and .npmrc, so only a project command starts in the project, the one origin the repo's files can supply. A
 * built-in or user-config adapter starts in the home directory. The session directory goes over the protocol either way; with no
 * project directory (doctor) the caller's default applies.
 */
export function adapterStartDir(spec: AcpAgentSpec, projectCwd: string | undefined, home: string): string | undefined {
  return spec.origin === 'project' ? projectCwd : home;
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
 * Strips the old workaround's outer quotes from a Windows command or argument, so it is quoted exactly once. A value with an
 * embedded quote is left as it is, so the cmd.exe value check can refuse it instead of silently changing it.
 */
function unquoteForCmd(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  const inner = value.slice(1, -1);
  return inner.includes('"') ? value : inner;
}

/**
 * The file cmd.exe would run for name: PATH directories in order, each tried with the PATHEXT extensions in order. The current
 * directory is not searched. A name that already ends in a PATHEXT extension is tried as it is.
 */
function windowsCommandFile(
  name: string,
  env: NodeJS.ProcessEnv,
  exists: (file: string) => boolean,
): string | undefined {
  const extensions = (envValue(env, 'PATHEXT') ?? WINDOWS_PATHEXT).split(';').map((ext) => ext.trim()).filter(Boolean);
  const ext = win32.extname(name).toUpperCase();
  const suffixes = extensions.some((candidate) => candidate.toUpperCase() === ext) ? [''] : extensions;
  const dirs = /[\\/:]/.test(name)
    ? ['']
    : (envValue(env, 'PATH') ?? '').split(';').map((dir) => dir.replace(/"/g, '').trim()).filter(Boolean);
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const file = dir === '' ? `${name}${suffix}` : win32.join(dir, `${name}${suffix}`);
      if (exists(file)) return file;
    }
  }
  return undefined;
}

/** One cmd.exe value: refused when cmd.exe would read a character in it, otherwise quoted with quoteForCmd. */
function quoteForCmdValue(value: string): string {
  if (UNSAFE_FOR_CMD.test(value)) {
    throw new Error(`an ACP adapter value cannot pass through cmd.exe: ${JSON.stringify(value)}`);
  }
  const quoted = quoteForCmd(value);
  if (!quoted.startsWith('"')) return quoted;
  // The Windows argument parser reads a backslash before a closing quote as escaping that quote.
  const trailing = /\\+$/.exec(value);
  return trailing ? `"${value}${trailing[0]}"` : quoted;
}

/**
 * The process to spawn for an adapter. Off Windows the command and args go straight to spawn. On Windows a .cmd or .bat shim
 * (including a bare command such as npx, found through PATH and PATHEXT) runs through COMSPEC with every value quoted for it;
 * any other adapter is spawned directly with no shell (issue #6093).
 */
export function resolveAdapterInvocation(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync,
  cwd?: string,
): AdapterInvocation {
  if (platform !== 'win32') return { command, args: [...args] };
  const configured = unquoteForCmd(command);
  const values = args.map(unquoteForCmd);
  // A relative path is relative to the directory the adapter is spawned in, not the CLI's process directory.
  const target =
    cwd !== undefined && /[\\/:]/.test(configured) && !win32.isAbsolute(configured)
      ? win32.resolve(cwd, configured)
      : configured;
  const resolved = windowsCommandFile(target, env, exists);
  const file = resolved ?? target;
  // A bare extensionless command that PATH did not find may still be a PATHEXT shim such as npx, so keep cmd.exe for it.
  const unresolvedBare = resolved === undefined && !/[\\/:]/.test(file) && win32.extname(file) === '';
  if (!BATCH_FILE.test(file) && !unresolvedBare) return { command: file, args: values };
  const commandLine = [file, ...values].map(quoteForCmdValue).join(' ');
  // /d disables AutoRun, /v:off disables delayed expansion, and /s strips one outer pair of quotes from the whole line.
  return {
    command: envValue(env, 'COMSPEC') || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * Stops the adapter's whole process tree. On POSIX the adapter's process group is signalled. Windows has no process group, and a
 * batch shim is started through cmd.exe: a kill of that shell leaves the adapter and its children running. There taskkill /T /F ends
 * the tree, and the plain kill of the shell is only the fallback when taskkill cannot run or fails.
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
  /**
   * The adapter gets the helper's own environment unchanged, and no store credentials. Only for a built-in or user spec: a 'project' spec
   * is refused with ACP_CONFIG_INVALID.
   */
  inheritEnv?: true;
  onUpdate(params: unknown): void;
  permission: PermissionContext;
  /** Limit for the spawn and the initialize handshake: the turn's timeout, so a silent adapter cannot block the start. */
  timeoutMs?: number;
  /** Cancels a start still in progress: the adapter is stopped and open rejects. Has no effect once open has resolved. */
  signal?: AbortSignal;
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
  /** The config options of the latest session result; setModel selects the model through the model option when one is offered. */
  private configOptions: SessionResult['configOptions'];

  /** Resolves when the adapter process exits, whatever the reason. */
  readonly exited: Promise<void>;

  private constructor(
    private readonly child: ChildProcess,
    private readonly peer: JsonRpcPeer,
    private readonly gate: PermissionGate,
    readonly protocolVersion: number,
    readonly loadSession: boolean,
    private readonly stderrOf: () => string,
  ) {
    this.exited = new Promise((resolve) => child.once('exit', () => resolve()));
  }

  static async open(options: OpenOptions): Promise<AcpConnection> {
    const env = options.env ?? process.env;
    // Read before the spawn: an invalid limit (ACP_CONFIG_INVALID) must not leave an adapter running.
    const limit = maxMessageBytes(env);
    if (options.inheritEnv && options.spec.origin === 'project') {
      throw new AcpError('ACP_CONFIG_INVALID', `"${options.spec.command}" comes from the project config and cannot inherit the helper environment`);
    }
    const startDir = adapterStartDir(options.spec, options.cwd, env.HOME ?? homedir());
    // A missing program is reported here: on Windows the start through cmd.exe reports it only on stderr, not as an 'error' event.
    const program = process.platform === 'win32' ? unquoteForCmd(options.spec.command) : options.spec.command;
    if (!programOnPath(program, startDir ?? process.cwd(), env)) {
      throw new AcpError(
        'ACP_ADAPTER_FAILED',
        `"${options.spec.command}" is not on PATH. Install it, or set another command for this alias under acp.agents in the user config.`,
      );
    }
    let invocation: AdapterInvocation;
    try {
      invocation = resolveAdapterInvocation(options.spec.command, options.spec.args, process.platform, env, existsSync, startDir);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AcpError('ACP_ADAPTER_FAILED', `cannot start the adapter "${options.spec.command}": ${reason}`);
    }
    const child = spawn(invocation.command, invocation.args, {
      cwd: startDir,
      env: options.inheritEnv ? { ...env } : { ...adapterEnv(options.spec.envAllow, env), ...(options.credentials ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Windows starts a .cmd shim such as npx through cmd.exe; resolveAdapterInvocation quotes every value for it. Any other
      // command starts directly. The command and its args come from the local config, never from the task: the task travels over
      // the JSON-RPC stream.
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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
    // Settles the start when the signal aborts; the catch below stops the adapter. Handled here so a late abort is not unhandled.
    const cancelled = new Promise<never>((_, reject) => {
      const onAbort = (): void => reject(new AcpError('ACP_ADAPTER_FAILED', 'the adapter start was cancelled'));
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener('abort', onAbort, { once: true });
    });
    void cancelled.catch(() => undefined);
    let stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    try {
      // Waits for the outcome of the spawn: stdout can end before 'error' is emitted, and that must not be the reported reason.
      await withDeadline(
        Promise.race([
          new Promise<void>((resolve, reject) => {
            child.once('spawn', () => resolve());
            child.once('error', (error) => reject(failure(error)));
          }),
          cancelled,
        ]),
        options.timeoutMs,
        'the adapter to start',
      );
      const init = (await withDeadline(
        Promise.race([
          peer.request('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          }),
          cancelled,
        ]),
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
   * Selects the model. When the session offered a model config option, the plain model name goes through
   * session/set_config_option. session/set_model is used when there is no such option, or when the agent answers
   * METHOD_NOT_FOUND to the first method tried. A name ending in `]` (model[effort]) is a name only session/set_model
   * accepts, so it goes there first. A model the agent rejects is an error; it is not retried with the other method.
   */
  async setModel(sessionId: string, modelId: string): Promise<void> {
    try {
      const configId = this.configOptions?.find((option) => option.category === 'model' || option.id === 'model')?.id;
      if (configId === undefined) {
        await this.peer.request('session/set_model', { sessionId, modelId });
      } else {
        const viaOption = (): Promise<unknown> =>
          this.peer.request('session/set_config_option', { sessionId, configId, value: modelId });
        const viaModel = (): Promise<unknown> => this.peer.request('session/set_model', { sessionId, modelId });
        const effortFirst = modelId.endsWith(']');
        const first = effortFirst ? viaModel : viaOption;
        const second = effortFirst ? viaOption : viaModel;
        await first().catch((error: unknown) => {
          if (!(error instanceof AcpError) || error.rpcCode !== METHOD_NOT_FOUND) throw error;
          return second();
        });
      }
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
