/**
 * Control socket of a running turn: one JSON line per request, one JSON line back.
 *
 *   {"op":"steer","text":"..."}  queue an instruction for the next prompt of the same session
 *   {"op":"cancel"}              cancel the turn (session/cancel)
 */
import { unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { AcpError } from './jsonrpc.js';
import { socketIsFile } from './registry.js';
/**
 * Connect errors of a live named pipe that is only busy: every instance is in use (EBUSY), or no instance frees up within the wait
 * (ETIMEDOUT). Both mean a server exists.
 */
const BUSY_PIPE_ERRORS = new Set(['EBUSY', 'ETIMEDOUT']);
/**
 * A socket that a live server answers on: a turn of this session is running. A busy named pipe (see BUSY_PIPE_ERRORS) has a live server
 * too; a missing socket or pipe (ENOENT) or a socket file nobody listens on (ECONNREFUSED) does not.
 */
function isLive(path) {
    return new Promise((resolve) => {
        const probe = createConnection(path);
        probe.once('connect', () => {
            probe.destroy();
            resolve(true);
        });
        probe.once('error', (error) => resolve(BUSY_PIPE_ERRORS.has(error.code ?? '')));
    });
}
/**
 * Listens on the socket path for one turn; the path is removed when the server closes. A socket file that a live server still answers
 * on is not taken over: the session has a running turn (ACP_SESSION_BUSY). Close destroys the connections still open, so a client that
 * sends nothing cannot hold the close.
 */
export async function listenControl(path, handlers) {
    if (await isLive(path))
        throw new AcpError('ACP_SESSION_BUSY', `ACP_SESSION_BUSY: a turn is already listening on ${path}`);
    if (socketIsFile(path))
        unlinkSync(path);
    const sockets = new Set();
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        let buffered = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
            buffered += chunk;
            const end = buffered.indexOf('\n');
            if (end === -1)
                return;
            const reply = handle(buffered.slice(0, end), handlers);
            socket.end(`${JSON.stringify(reply)}\n`);
        });
        socket.on('error', () => socket.destroy());
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, () => resolve());
    });
    return {
        close: () => new Promise((resolve) => {
            server.close(() => {
                if (socketIsFile(path))
                    unlinkSync(path);
                resolve();
            });
            for (const socket of sockets)
                socket.destroy();
        }),
    };
}
function handle(line, handlers) {
    let request;
    try {
        request = JSON.parse(line);
    }
    catch {
        return { ok: false, error: 'control request is not JSON' };
    }
    if (request.op === 'steer' && typeof request.text === 'string' && request.text.trim() !== '') {
        return handlers.steer(request.text);
    }
    if (request.op === 'cancel')
        return handlers.cancel();
    return { ok: false, error: `unknown control request ${JSON.stringify(request).slice(0, 80)}` };
}
/**
 * Sends one request to the control endpoint that a session turn saved in its record. A record without an endpoint has no running turn,
 * and neither does an endpoint nobody listens on.
 */
export function sendControl(endpoint, request, sessionId) {
    if (endpoint === undefined) {
        return Promise.reject(new AcpError('ACP_SESSION_IDLE', `session ${sessionId} has no running turn`));
    }
    return new Promise((resolve, reject) => {
        const socket = createConnection(endpoint);
        let buffered = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
        socket.on('data', (chunk) => {
            buffered += chunk;
            const end = buffered.indexOf('\n');
            if (end === -1)
                return;
            socket.end();
            const reply = JSON.parse(buffered.slice(0, end));
            if (reply.ok)
                resolve();
            else
                reject(new AcpError('ACP_CONTROL_REJECTED', reply.error ?? 'control request rejected'));
        });
        socket.on('error', () => {
            reject(new AcpError('ACP_SESSION_IDLE', `session ${sessionId} has no running turn`));
        });
        socket.on('close', () => {
            if (!buffered.includes('\n'))
                reject(new AcpError('ACP_SESSION_IDLE', `session ${sessionId} has no running turn`));
        });
    });
}
