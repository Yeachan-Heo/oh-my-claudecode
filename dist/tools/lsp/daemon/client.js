/**
 * Client side of the shared LSP daemon: one attached connection and its calls.
 */
import * as net from 'net';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { LSP_DAEMON_MAX_LINE_LENGTH, LSP_DAEMON_PROTOCOL_VERSION, LineReader, encodeMessage, parseResponse, } from './protocol.js';
/** Client-side limit for one tool call; the call is cancelled on the daemon when it expires. */
export const LSP_DAEMON_CALL_TIMEOUT_MS = 120_000;
/** How long an attach may take before the daemon counts as unavailable. */
export const ATTACH_TIMEOUT_MS = 5_000;
/** Whether LSP tools are routed through the shared daemon (OMC_LSP_DAEMON=1). */
export function isLspDaemonEnabled() {
    return process.env.OMC_LSP_DAEMON === '1';
}
/** Arguments that name a filesystem path. The client makes them absolute before sending, so the daemon's cwd is irrelevant. */
const PATH_ARGUMENTS = ['file', 'directory'];
const ATTACH_METADATA_SCHEMA = z.object({
    pid: z.number(),
    protocol: z.number(),
});
const TOOL_RESULT_SCHEMA = z.object({
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    isError: z.boolean().optional(),
});
/**
 * The daemon cannot be used: it is not running, its socket refuses connections, or the connection broke.
 * Callers may fall back to the local LSP tools only when `dispatched` is false; when it is true the call was already sent
 * to the daemon and may have completed, so retrying it locally could apply a write twice.
 */
export class LspDaemonUnavailableError extends Error {
    /** Whether the call had already been sent to the daemon when the connection failed. */
    dispatched;
    constructor(message, dispatched = false) {
        super(message);
        this.name = 'LspDaemonUnavailableError';
        this.dispatched = dispatched;
    }
}
function resolvePathArguments(args, cwd) {
    const resolved = { ...args };
    for (const key of PATH_ARGUMENTS) {
        const value = resolved[key];
        if (typeof value === 'string')
            resolved[key] = path.resolve(cwd, value);
    }
    return resolved;
}
function toError(error) {
    try {
        return error instanceof Error ? error : new Error(String(error));
    }
    catch {
        return new Error('Unknown error');
    }
}
export class LspDaemonConnection {
    pid;
    socket;
    reader;
    pending = new Map();
    closed = false;
    constructor(socket, reader, pid) {
        this.socket = socket;
        this.reader = reader;
        this.pid = pid;
        socket.on('data', (chunk) => this.onData(chunk));
        socket.on('error', (error) => this.failAll(new LspDaemonUnavailableError(`LSP daemon connection error: ${error.message}`)));
        socket.on('end', () => {
            this.failAll(new LspDaemonUnavailableError('LSP daemon connection ended'));
            socket.destroy();
        });
        socket.on('close', () => this.failAll(new LspDaemonUnavailableError('LSP daemon connection closed')));
        // An idle connection must not keep an SDK process alive; call() refs it while a call is pending.
        socket.unref();
    }
    get isClosed() {
        return this.closed;
    }
    /** Connects to the daemon and attaches; the attached connection keeps the daemon alive until closed. */
    static attach(socketPath) {
        return new Promise((resolve, reject) => {
            const socket = net.createConnection({ path: socketPath });
            const reader = new LineReader();
            const id = randomUUID();
            // Set once the attach has settled, so the listeners that stay on the socket after a successful attach do nothing.
            let settled = false;
            let deadline;
            const fail = (error) => {
                if (settled)
                    return;
                settled = true;
                if (deadline !== undefined)
                    clearTimeout(deadline);
                socket.destroy();
                reject(error);
            };
            const lost = (reason) => fail(new LspDaemonUnavailableError(`${reason} at ${socketPath}`));
            // A daemon that accepts the connection and never answers, or that closes it, must not hang the caller.
            deadline = setTimeout(() => lost(`LSP daemon did not answer the attach within ${ATTACH_TIMEOUT_MS} ms`), ATTACH_TIMEOUT_MS);
            socket.once('error', (error) => lost(`cannot reach LSP daemon: ${error.message}`));
            socket.once('close', () => lost('LSP daemon closed the connection during the attach'));
            socket.once('end', () => lost('LSP daemon ended the connection during the attach'));
            socket.once('connect', () => socket.write(encodeMessage({ id, method: 'attach' })));
            const onHandshake = (chunk) => {
                if (settled)
                    return;
                let lines;
                try {
                    lines = reader.push(chunk);
                }
                catch (error) {
                    fail(new LspDaemonUnavailableError(`LSP daemon sent a malformed attach response: ${toError(error).message}`));
                    return;
                }
                const line = lines.shift();
                if (line === undefined)
                    return;
                socket.removeListener('data', onHandshake);
                const response = parseResponse(line);
                if (!response || response.id !== id) {
                    fail(new LspDaemonUnavailableError('LSP daemon sent an invalid attach response'));
                    return;
                }
                if ('error' in response) {
                    fail(new LspDaemonUnavailableError(`LSP daemon refused the attach: ${response.error}`));
                    return;
                }
                const metadata = ATTACH_METADATA_SCHEMA.safeParse(response.result);
                if (!metadata.success) {
                    fail(new LspDaemonUnavailableError('LSP daemon sent an invalid attach response'));
                    return;
                }
                if (metadata.data.protocol !== LSP_DAEMON_PROTOCOL_VERSION) {
                    fail(new LspDaemonUnavailableError(`LSP daemon speaks protocol version ${metadata.data.protocol}; expected ${LSP_DAEMON_PROTOCOL_VERSION}`));
                    return;
                }
                settled = true;
                if (deadline !== undefined)
                    clearTimeout(deadline);
                const connection = new LspDaemonConnection(socket, reader, metadata.data.pid);
                resolve(connection);
                connection.handleLines(lines);
            };
            socket.on('data', onHandshake);
        });
    }
    /** Runs one LSP tool on the daemon. Rejects on a tool error, on cancel, on timeout, or when the connection is lost. */
    call(tool, args, options) {
        if (this.closed) {
            return Promise.reject(new LspDaemonUnavailableError('LSP daemon connection is closed'));
        }
        if (options.signal?.aborted) {
            return Promise.reject(new Error(`LSP call ${tool} cancelled`));
        }
        const id = randomUUID();
        const timeoutMs = options.timeoutMs ?? LSP_DAEMON_CALL_TIMEOUT_MS;
        return new Promise((resolve, reject) => {
            const { context } = options;
            let payload;
            try {
                const envelope = JSON.stringify({ id, method: 'call', tool, args: resolvePathArguments(args, context.cwd), context });
                if (envelope.length > LSP_DAEMON_MAX_LINE_LENGTH) {
                    reject(new Error(`LSP call ${tool} exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`));
                    return;
                }
                const serializedArgs = JSON.parse(envelope).args;
                if (typeof serializedArgs !== 'object' || serializedArgs === null || Array.isArray(serializedArgs)) {
                    reject(new Error(`LSP call ${tool} arguments must serialize to an object`));
                    return;
                }
                payload = JSON.stringify({
                    id,
                    method: 'call',
                    tool,
                    args: resolvePathArguments(serializedArgs, context.cwd),
                    context,
                });
                if (payload.length > LSP_DAEMON_MAX_LINE_LENGTH) {
                    reject(new Error(`LSP call ${tool} exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`));
                    return;
                }
            }
            catch (error) {
                reject(new Error(`LSP call ${tool} cannot be encoded: ${toError(error).message}`));
                return;
            }
            if (options.signal?.aborted) {
                reject(new Error(`LSP call ${tool} cancelled`));
                return;
            }
            const settle = (outcome) => {
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', onAbort);
                this.pending.delete(id);
                this.updateSocketRef();
                if (outcome instanceof Error) {
                    reject(outcome);
                    return;
                }
                if ('error' in outcome) {
                    reject(new Error(outcome.error));
                    return;
                }
                const result = TOOL_RESULT_SCHEMA.safeParse(outcome.result);
                if (!result.success) {
                    reject(new Error(`LSP daemon returned an invalid result for ${tool}`));
                    return;
                }
                resolve(result.data);
            };
            // Abandons the call locally and tells the daemon to stop answering it.
            const abandon = (error) => {
                if (!this.pending.has(id))
                    return;
                this.send({ id, method: 'cancel' });
                settle(error);
            };
            const onAbort = () => abandon(new Error(`LSP call ${tool} cancelled`));
            const timer = setTimeout(() => abandon(new Error(`LSP call ${tool} timed out after ${timeoutMs} ms`)), timeoutMs);
            this.pending.set(id, settle);
            options.signal?.addEventListener('abort', onAbort, { once: true });
            this.updateSocketRef();
            try {
                this.writeLine(payload);
            }
            catch (error) {
                settle(new LspDaemonUnavailableError(`cannot send LSP call: ${toError(error).message}`, true));
            }
        });
    }
    close() {
        if (this.closed)
            return;
        this.failAll(new LspDaemonUnavailableError('LSP daemon connection closed'));
        this.socket.destroy();
    }
    onData(chunk) {
        let lines;
        try {
            lines = this.reader.push(chunk);
        }
        catch (error) {
            this.socket.destroy();
            this.failAll(new LspDaemonUnavailableError(`LSP daemon sent a malformed message: ${toError(error).message}`));
            return;
        }
        this.handleLines(lines);
    }
    handleLines(lines) {
        for (const line of lines) {
            const response = parseResponse(line);
            if (!response) {
                this.socket.destroy();
                this.failAll(new LspDaemonUnavailableError('LSP daemon sent a malformed message'));
                return;
            }
            // A response for a call that was already abandoned has no pending entry and is dropped.
            this.pending.get(response.id)?.(response);
        }
    }
    send(message) {
        this.writeLine(JSON.stringify(message));
    }
    writeLine(payload) {
        this.socket.write(payload + '\n');
    }
    updateSocketRef() {
        if (this.closed)
            return;
        if (this.pending.size > 0)
            this.socket.ref();
        else
            this.socket.unref();
    }
    failAll(error) {
        this.closed = true;
        const settles = [...this.pending.values()];
        this.pending.clear();
        const dispatchedError = error instanceof LspDaemonUnavailableError
            ? new LspDaemonUnavailableError(error.message, true)
            : error;
        for (const settle of settles)
            settle(dispatchedError);
    }
}
