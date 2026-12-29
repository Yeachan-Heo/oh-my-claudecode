export const ACP_MESSAGE_TOO_LARGE = 'ACP_MESSAGE_TOO_LARGE';
const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
export class AcpError extends Error {
    code;
    rpcCode;
    constructor(code, message, 
    /** The agent's JSON-RPC error code, for ACP_RPC_ERROR. */
    rpcCode) {
        super(message);
        this.code = code;
        this.rpcCode = rpcCode;
        this.name = 'AcpError';
    }
}
/** A handler failure that answers the request with this JSON-RPC error code (for example -32601). */
export class JsonRpcError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'JsonRpcError';
    }
}
/**
 * Limit for one incoming message, from OMC_ACP_MAX_MESSAGE_BYTES (default 64 MiB). 0 disables the limit.
 */
export function maxMessageBytes(env = process.env) {
    const raw = env.OMC_ACP_MAX_MESSAGE_BYTES;
    if (raw === undefined || raw.trim() === '')
        return DEFAULT_MAX_MESSAGE_BYTES;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
        throw new AcpError('ACP_CONFIG_INVALID', `OMC_ACP_MAX_MESSAGE_BYTES must be a non-negative integer, got "${raw}"`);
    }
    return value;
}
export class JsonRpcPeer {
    output;
    handlers;
    limit;
    nextId = 1;
    pending = new Map();
    chunks = [];
    chunkBytes = 0;
    failed;
    constructor(input, output, handlers, limit) {
        this.output = output;
        this.handlers = handlers;
        this.limit = limit;
        input.on('data', (chunk) => this.onData(chunk));
        input.on('end', () => this.fail(new AcpError('ACP_CLOSED', 'the agent closed its output')));
        input.on('error', (error) => this.fail(new AcpError('ACP_CLOSED', error.message)));
        output.on('error', (error) => this.fail(new AcpError('ACP_CLOSED', error.message)));
    }
    request(method, params) {
        if (this.failed)
            return Promise.reject(this.failed);
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { method, resolve, reject });
            this.write({ jsonrpc: '2.0', id, method, params });
        });
    }
    notify(method, params) {
        if (this.failed)
            return;
        this.write({ jsonrpc: '2.0', method, params });
    }
    respond(id, result) {
        if (this.failed)
            return;
        this.write({ jsonrpc: '2.0', id, result });
    }
    respondError(id, code, message) {
        if (this.failed)
            return;
        this.write({ jsonrpc: '2.0', id, error: { code, message } });
    }
    /** Rejects every pending request and ignores further input (message too large, a failed handler, or the stream ended). Safe to call more than once. */
    fail(error) {
        if (this.failed)
            return;
        this.failed = error;
        this.chunks = [];
        this.chunkBytes = 0;
        for (const entry of this.pending.values())
            entry.reject(error);
        this.pending.clear();
        this.handlers.onFatal?.(error);
    }
    write(message) {
        this.output.write(`${JSON.stringify(message)}\n`);
    }
    onData(chunk) {
        if (this.failed)
            return;
        let start = 0;
        for (;;) {
            const newline = chunk.indexOf(0x0a, start);
            const piece = chunk.subarray(start, newline === -1 ? chunk.length : newline);
            this.chunkBytes += piece.length;
            if (this.limit > 0 && this.chunkBytes > this.limit) {
                this.fail(tooLarge(this.limit));
                return;
            }
            if (newline === -1) {
                if (piece.length > 0)
                    this.chunks.push(piece);
                return;
            }
            const line = this.chunks.length > 0 ? Buffer.concat([...this.chunks, piece]) : piece;
            this.chunks = [];
            this.chunkBytes = 0;
            if (line.length > 0) {
                // A handler that throws must not escape the stream listener: the peer fails and the host process stays alive.
                try {
                    this.handleLine(line.toString('utf8'));
                }
                catch (error) {
                    this.fail(new AcpError('ACP_PROTOCOL', `a handler of the agent message failed: ${error instanceof Error ? error.message : String(error)}`));
                    return;
                }
            }
            if (this.failed)
                return;
            start = newline + 1;
        }
    }
    handleLine(text) {
        if (text.trim() === '')
            return;
        let message;
        try {
            message = JSON.parse(text);
        }
        catch {
            this.fail(new AcpError('ACP_PROTOCOL', 'the agent sent a line that is not JSON'));
            return;
        }
        const { id, method, params } = message;
        if (typeof method === 'string' && (typeof id === 'number' || typeof id === 'string')) {
            Promise.resolve().then(() => this.handlers.onRequest(method, params, id)).then((result) => this.respond(id, result), (error) => this.respondError(id, error instanceof JsonRpcError ? error.code : -32603, error instanceof Error ? error.message : String(error)));
            return;
        }
        if (typeof method === 'string') {
            this.handlers.onNotification(method, params);
            return;
        }
        if (typeof id === 'number') {
            const entry = this.pending.get(id);
            if (!entry)
                return;
            this.pending.delete(id);
            const error = message.error;
            if (error) {
                entry.reject(new AcpError('ACP_RPC_ERROR', `${entry.method} failed: ${error.message ?? `code ${error.code}`}`, error.code));
            }
            else {
                entry.resolve(message.result);
            }
        }
    }
}
function tooLarge(limit) {
    return new AcpError(ACP_MESSAGE_TOO_LARGE, `${ACP_MESSAGE_TOO_LARGE}: an incoming message exceeds ${limit} bytes (OMC_ACP_MAX_MESSAGE_BYTES)`);
}
