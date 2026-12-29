/**
 * ACP client: starts one adapter process, runs the JSON-RPC session methods over its stdio, and
 * stops the adapter's whole process group when the turn ends.
 *
 * Process-group handling follows graph/runtime/executors/command.ts (detached spawn, group kill).
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { quoteForCmd } from '../cli/tmux-utils.js';
import { PermissionGate } from './permissions.js';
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
const PROVIDER_KEY_NAME = /(?:_(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN)|^AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|BEARER_TOKEN_BEDROCK))$/i;
/**
 * Environment for an adapter: the base names, the prefixes and the alias's envAllow names only. Windows env names are not case-sensitive
 * (the process env may hold `Path`), so there the names are compared upper-cased; the original key is kept.
 */
export function adapterEnv(envAllow, env = process.env, platform = process.platform) {
    const fold = (name) => (platform === 'win32' ? name.toUpperCase() : name);
    const allowed = new Set(envAllow.map(fold).filter((name) => !PROVIDER_KEY_NAME.test(name)));
    const out = {};
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined)
            continue;
        const name = fold(key);
        const base = BASE_ENV_NAMES.includes(name) || BASE_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
        if (base || allowed.has(name))
            out[key] = value;
    }
    return out;
}
const WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const BATCH_FILE = /\.(cmd|bat)$/i;
// cmd.exe reads these even inside double quotes: % expands a variable, ! does when delayed expansion is on, and " ends the
// argument. A line break or NUL ends the command line. A Windows file name cannot hold a double quote.
const UNSAFE_FOR_CMD = /[\r\n\0"%!]/;
/** Windows environment names are not case-sensitive, and the process env may hold `Path` instead of `PATH`. */
function envValue(env, name) {
    if (env[name] !== undefined)
        return env[name];
    const upper = name.toUpperCase();
    for (const [key, value] of Object.entries(env)) {
        if (key.toUpperCase() === upper)
            return value;
    }
    return undefined;
}
/**
 * The directory the adapter process starts in. npx runs a built-in adapter from its working directory and reads that directory's
 * node_modules/.bin and .npmrc, so a built-in adapter starts in the home directory. A project command starts in the project. The
 * session directory goes over the protocol either way; with no project directory (doctor) the caller's default applies.
 */
export function adapterStartDir(spec, projectCwd, home) {
    return spec.origin === 'default' ? home : projectCwd;
}
/**
 * Whether `command` names a file the adapter can start: a path (relative to startDir), or a name on PATH. On win32 the PATHEXT
 * extensions count, and the extensionless name is the last candidate. `isFile` is injected for tests.
 */
export function programOnPath(command, startDir, env = process.env, platform = process.platform, isFile = isRegularFile) {
    const paths = platform === 'win32' ? win32 : posix;
    const candidates = (base) => {
        if (platform !== 'win32')
            return [base];
        const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
        const known = extensions.map((extension) => extension.toLowerCase());
        if (known.includes(paths.extname(base).toLowerCase()))
            return [base];
        return [...extensions.map((extension) => base + extension), base];
    };
    if (paths.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
        return candidates(paths.resolve(startDir, command)).some(isFile);
    }
    for (const entry of (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')) {
        // An empty POSIX entry means the start directory; an empty Windows entry is not a search directory.
        if (entry === '' && platform === 'win32')
            continue;
        const dir = entry === '' ? startDir : paths.resolve(startDir, entry);
        if (candidates(paths.join(dir, command)).some(isFile))
            return true;
    }
    return false;
}
function isRegularFile(file) {
    try {
        return statSync(file).isFile();
    }
    catch {
        return false;
    }
}
/**
 * Strips the old workaround's outer quotes from a Windows command or argument, so it is quoted exactly once. A value with an
 * embedded quote is left as it is, so the cmd.exe value check can refuse it instead of silently changing it.
 */
function unquoteForCmd(value) {
    if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"'))
        return value;
    const inner = value.slice(1, -1);
    return inner.includes('"') ? value : inner;
}
/**
 * The file cmd.exe would run for name: PATH directories in order, each tried with the PATHEXT extensions in order. The current
 * directory is not searched. A name that already ends in a PATHEXT extension is tried as it is.
 */
function windowsCommandFile(name, env, exists) {
    const extensions = (envValue(env, 'PATHEXT') ?? WINDOWS_PATHEXT).split(';').map((ext) => ext.trim()).filter(Boolean);
    const ext = win32.extname(name).toUpperCase();
    const suffixes = extensions.some((candidate) => candidate.toUpperCase() === ext) ? [''] : extensions;
    const dirs = /[\\/:]/.test(name)
        ? ['']
        : (envValue(env, 'PATH') ?? '').split(';').map((dir) => dir.replace(/"/g, '').trim()).filter(Boolean);
    for (const dir of dirs) {
        for (const suffix of suffixes) {
            const file = dir === '' ? `${name}${suffix}` : win32.join(dir, `${name}${suffix}`);
            if (exists(file))
                return file;
        }
    }
    return undefined;
}
/** One cmd.exe value: refused when cmd.exe would read a character in it, otherwise quoted with quoteForCmd. */
function quoteForCmdValue(value) {
    if (UNSAFE_FOR_CMD.test(value)) {
        throw new Error(`an ACP adapter value cannot pass through cmd.exe: ${JSON.stringify(value)}`);
    }
    const quoted = quoteForCmd(value);
    if (!quoted.startsWith('"'))
        return quoted;
    // The Windows argument parser reads a backslash before a closing quote as escaping that quote.
    const trailing = /\\+$/.exec(value);
    return trailing ? `"${value}${trailing[0]}"` : quoted;
}
/**
 * The process to spawn for an adapter. Off Windows the command and args go straight to spawn. On Windows a .cmd or .bat shim
 * (including a bare command such as npx, found through PATH and PATHEXT) runs through COMSPEC with every value quoted for it;
 * any other adapter is spawned directly with no shell (issue #6093).
 */
export function resolveAdapterInvocation(command, args, platform = process.platform, env = process.env, exists = existsSync, cwd) {
    if (platform !== 'win32')
        return { command, args: [...args] };
    const configured = unquoteForCmd(command);
    const values = args.map(unquoteForCmd);
    // A relative path is relative to the directory the adapter is spawned in, not the CLI's process directory.
    const target = cwd !== undefined && /[\\/:]/.test(configured) && !win32.isAbsolute(configured)
        ? win32.resolve(cwd, configured)
        : configured;
    const resolved = windowsCommandFile(target, env, exists);
    const file = resolved ?? target;
    // A bare extensionless command that PATH did not find may still be a PATHEXT shim such as npx, so keep cmd.exe for it.
    const unresolvedBare = resolved === undefined && !/[\\/:]/.test(file) && win32.extname(file) === '';
    if (!BATCH_FILE.test(file) && !unresolvedBare)
        return { command: file, args: values };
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
export function signalAdapter(child, signal, platform = process.platform, spawnTaskkill = killTreeWithTaskkill) {
    if (child.pid === undefined)
        return;
    if (platform === 'win32') {
        const killer = spawnTaskkill(child.pid);
        const fallback = () => {
            try {
                child.kill(signal);
            }
            catch {
                // The process is already gone.
            }
        };
        killer.on('error', fallback);
        killer.on('exit', (code) => {
            if (code !== 0)
                fallback();
        });
        return;
    }
    try {
        process.kill(-child.pid, signal);
    }
    catch {
        try {
            child.kill(signal);
        }
        catch {
            // The process is already gone.
        }
    }
}
/**
 * Kills a child that failed to start its session and waits for its exit, so the pid is gone when the error reaches the caller. A child
 * that never spawned has no pid and no exit to wait for.
 */
async function stopChild(child) {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
        return;
    const exited = once(child, 'exit');
    signalAdapter(child, 'SIGKILL');
    await exited;
}
function killTreeWithTaskkill(pid) {
    return spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}
/**
 * Rejects with ACP_TURN_TIMEOUT when the promise does not settle within ms. Undefined ms means no limit. The timer is cleared on settle.
 */
export function withDeadline(promise, ms, what) {
    if (ms === undefined)
        return promise;
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AcpError('ACP_TURN_TIMEOUT', `ACP_TURN_TIMEOUT: ACP turn exceeded ${ms} ms while waiting for ${what}`)), ms);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}
/** The error with the tail of the adapter's stderr appended, when the error came from the adapter stream and the tail is not empty. */
export function withAdapterStderr(error, stderr) {
    const tail = stderr.trim();
    if (!(error instanceof AcpError) || tail === '' || error.code === 'ACP_TURN_TIMEOUT')
        return error;
    if (error.message.includes('(adapter stderr:'))
        return error;
    return new AcpError(error.code, `${error.message} (adapter stderr: ${tail})`);
}
export class AcpConnection {
    child;
    peer;
    gate;
    protocolVersion;
    loadSession;
    stderrOf;
    /** The config options of the latest session result, read only when the agent has no session/set_model. */
    configOptions;
    constructor(child, peer, gate, protocolVersion, loadSession, stderrOf) {
        this.child = child;
        this.peer = peer;
        this.gate = gate;
        this.protocolVersion = protocolVersion;
        this.loadSession = loadSession;
        this.stderrOf = stderrOf;
    }
    static async open(options) {
        const env = options.env ?? process.env;
        // Read before the spawn: an invalid limit (ACP_CONFIG_INVALID) must not leave an adapter running.
        const limit = maxMessageBytes(env);
        const startDir = adapterStartDir(options.spec, options.cwd, env.HOME ?? homedir());
        // A missing program is reported here: on Windows the start through cmd.exe reports it only on stderr, not as an 'error' event.
        const program = process.platform === 'win32' ? unquoteForCmd(options.spec.command) : options.spec.command;
        if (!programOnPath(program, startDir ?? process.cwd(), env)) {
            throw new AcpError('ACP_ADAPTER_FAILED', `"${options.spec.command}" is not on PATH. Install it, or set another command for this alias under acp.agents in the user config.`);
        }
        let invocation;
        try {
            invocation = resolveAdapterInvocation(options.spec.command, options.spec.args, process.platform, env, existsSync, startDir);
        }
        catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new AcpError('ACP_ADAPTER_FAILED', `cannot start the adapter "${options.spec.command}": ${reason}`);
        }
        const child = spawn(invocation.command, invocation.args, {
            cwd: startDir,
            env: { ...adapterEnv(options.spec.envAllow, env), ...(options.credentials ?? {}) },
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
        const peer = new JsonRpcPeer(child.stdout, child.stdin, {
            onRequest: async (method, params) => {
                if (method === 'session/request_permission')
                    return gate.answer(params);
                throw new Error(`unsupported client method ${method}`);
            },
            onNotification: (method, params) => {
                if (method === 'session/update')
                    options.onUpdate(params);
            },
        }, limit);
        // A command that cannot start (ENOENT, EACCES) emits 'error' and never 'spawn'. Without a listener that 'error' is an uncaught
        // exception that ends the host process. The listener fails the peer; the spawn outcome below is awaited before initialize is sent.
        const failure = (error) => new AcpError('ACP_ADAPTER_FAILED', `cannot start the adapter "${options.spec.command}": ${error.message}`);
        child.on('error', (error) => peer.fail(failure(error)));
        let stderrTail = '';
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk) => {
            stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
        });
        try {
            // Waits for the outcome of the spawn: stdout can end before 'error' is emitted, and that must not be the reported reason.
            await withDeadline(new Promise((resolve, reject) => {
                child.once('spawn', () => resolve());
                child.once('error', (error) => reject(failure(error)));
            }), options.timeoutMs, 'the adapter to start');
            const init = (await withDeadline(peer.request('initialize', {
                protocolVersion: PROTOCOL_VERSION,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            }), options.timeoutMs, 'initialize'));
            return new AcpConnection(child, peer, gate, init.protocolVersion ?? PROTOCOL_VERSION, init.agentCapabilities?.loadSession === true, () => stderrTail);
        }
        catch (error) {
            await stopChild(child);
            if (error instanceof AcpError && error.code === 'ACP_TURN_TIMEOUT')
                throw error;
            const reason = error instanceof Error ? error.message : String(error);
            const tail = stderrTail.trim();
            throw new AcpError('ACP_ADAPTER_FAILED', tail ? `${reason} (adapter stderr: ${tail})` : reason);
        }
    }
    get pid() {
        return this.child.pid;
    }
    /** Stops the adapter's process group at once, without waiting: for a signal handler, which cannot await. */
    stopNow() {
        signalAdapter(this.child, 'SIGTERM');
    }
    async newSession(cwd) {
        const result = (await this.peer.request('session/new', { cwd, mcpServers: [] }));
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
    async resumeSession(sessionId, cwd) {
        const params = { sessionId, cwd, mcpServers: [] };
        let result;
        if (this.protocolVersion >= 2)
            result = await this.peer.request('session/resume', params);
        else if (this.loadSession)
            result = await this.peer.request('session/load', params);
        else {
            throw new AcpError('ACP_RESUME_UNSUPPORTED', `ACP_RESUME_UNSUPPORTED: the agent (protocol ${this.protocolVersion}) cannot resume session ${sessionId}: it does not advertise loadSession`);
        }
        this.configOptions = result?.configOptions;
        return sessionId;
    }
    /** Reply text of one prompt turn; resolves with the stop reason when the turn ends. */
    async prompt(sessionId, text) {
        const result = (await this.peer.request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text }],
        }));
        return result?.stopReason ?? 'end_turn';
    }
    /**
     * session/set_model. An agent without that method (OpenCode 2) gets the model as its model config option, when the session offered one.
     * A model the agent rejects is an error; it is not retried with the other method.
     */
    async setModel(sessionId, modelId) {
        try {
            await this.peer.request('session/set_model', { sessionId, modelId }).catch((error) => {
                const configId = this.configOptions?.find((option) => option.category === 'model' || option.id === 'model')?.id;
                if (!(error instanceof AcpError) || error.rpcCode !== METHOD_NOT_FOUND || configId === undefined)
                    throw error;
                return this.peer.request('session/set_config_option', { sessionId, configId, value: modelId });
            });
        }
        catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new AcpError('ACP_MODEL_UNSUPPORTED', `Model option "${modelId}" is not supported by this agent: ${reason}`);
        }
    }
    /** Notification: the adapter answers the turn with stopReason "cancelled". Held permission requests are cancelled too. */
    cancel(sessionId) {
        this.peer.notify('session/cancel', { sessionId });
        this.gate.cancelHeld();
    }
    /** Kills the adapter's process group and waits for the leader to exit. Safe to call twice. */
    async close() {
        if (this.child.exitCode !== null || this.child.signalCode !== null)
            return;
        const exited = once(this.child, 'exit');
        signalAdapter(this.child, 'SIGTERM');
        const escalation = setTimeout(() => signalAdapter(this.child, 'SIGKILL'), KILL_ESCALATION_MS);
        await exited;
        clearTimeout(escalation);
    }
    get stderr() {
        return this.stderrOf();
    }
}
