/**
 * ACP client: starts one adapter process, runs the JSON-RPC session methods over its stdio, and
 * stops the adapter's whole process group when the turn ends.
 *
 * Process-group handling follows graph/runtime/executors/command.ts (detached spawn, group kill).
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PermissionGate } from './permissions.js';
import { AcpError, JsonRpcPeer, maxMessageBytes } from './jsonrpc.js';
const PROTOCOL_VERSION = 1;
const STDERR_TAIL_CHARS = 2000;
const KILL_ESCALATION_MS = 2000;
/** Base environment names passed to an adapter; LC_* and XDG_* prefixes pass too. The Windows names are needed to start a command there. */
const BASE_ENV_NAMES = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TMP', 'TEMP',
    'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
];
const BASE_ENV_PREFIXES = ['LC_', 'XDG_'];
/**
 * Environment for an adapter: the base names, the prefixes and the alias's envAllow names only. Windows env names are not case-sensitive
 * (the process env may hold `Path`), so there the names are compared upper-cased; the original key is kept.
 */
export function adapterEnv(envAllow, env = process.env, platform = process.platform) {
    const fold = (name) => (platform === 'win32' ? name.toUpperCase() : name);
    const allowed = new Set(envAllow.map(fold));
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
/**
 * Stops the adapter's whole process tree. On POSIX the adapter's process group is signalled. Windows has no process group, and the adapter
 * is started through cmd.exe (shell: true): a kill of that shell leaves the adapter and its children running. There taskkill /T /F ends the
 * tree, and the plain kill of the shell is only the fallback when taskkill cannot run or fails.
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
        const child = spawn(options.spec.command, options.spec.args, {
            cwd: options.cwd,
            env: adapterEnv(options.spec.envAllow, env),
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
        return result.sessionId;
    }
    /**
     * Continues an agent session from an earlier turn: session/resume on protocol v2, session/load on v1 when the
     * agent advertises loadSession. Any other agent cannot continue it, and the error says so.
     */
    async resumeSession(sessionId, cwd) {
        const params = { sessionId, cwd, mcpServers: [] };
        if (this.protocolVersion >= 2)
            await this.peer.request('session/resume', params);
        else if (this.loadSession)
            await this.peer.request('session/load', params);
        else {
            throw new AcpError('ACP_RESUME_UNSUPPORTED', `ACP_RESUME_UNSUPPORTED: the agent (protocol ${this.protocolVersion}) cannot resume session ${sessionId}: it does not advertise loadSession`);
        }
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
    async setModel(sessionId, modelId) {
        try {
            await this.peer.request('session/set_model', { sessionId, modelId });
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
