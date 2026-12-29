/**
 * A small WebSocket (RFC 6455) for the voice media streams: the server side that Twilio connects to, and the client that
 * the realtime voice session is reached through. Text and binary messages, no extensions, fragments are joined, control
 * frames are answered. Client frames are masked and server frames are not; a frame of the wrong kind closes the connection.
 */
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 1024 * 1024;
const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const CLOSE_PROTOCOL = 1002;
const CLOSE_TOO_BIG = 1009;
export function websocketAccept(key) {
    return createHash('sha1').update(key + GUID).digest('base64');
}
/**
 * One open connection. Emits `message` with the text of each complete message, and `close` once when it ends. A binary
 * message goes to `binary` as bytes when a `binary` listener is attached; otherwise it is emitted as `message` text.
 */
export class WsConnection extends EventEmitter {
    socket;
    masking;
    buffer = Buffer.alloc(0);
    fragments = [];
    fragmentBytes = 0;
    fragmentOpcode = OP_TEXT;
    // Set once the socket has ended, from either side. Frames already received are still delivered after that.
    closed = false;
    closeAnnounced = false;
    // Set when no more frames may be read: a close frame, a protocol error, or a close by this side.
    halted = false;
    started = false;
    /** `masking` is true on the client side, where every frame sent is masked. */
    constructor(socket, masking) {
        super();
        this.socket = socket;
        this.masking = masking;
        socket.on('data', (chunk) => this.push(chunk));
        socket.on('close', () => this.finish());
        socket.on('error', () => this.finish());
        // A FIN from the peer is the end of the connection even when no close frame came first. The server socket is half-open,
        // so it would otherwise stay open with no close event.
        socket.on('end', () => {
            socket.end();
            this.finish();
        });
    }
    get isOpen() {
        return !this.closed;
    }
    /** Bytes that arrived with the handshake, or any bytes handed over by the caller. They are parsed once `start` has run. */
    push(chunk) {
        if (this.closed)
            return;
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
        if (this.started)
            this.parse();
    }
    /**
     * Starts delivering messages. Until then nothing is emitted, so a caller that attaches its listeners in the same turn sees
     * every message in order, including the ones that came with the handshake. A close that happened before start is announced
     * after those messages.
     */
    start() {
        if (this.started)
            return;
        this.started = true;
        this.parse();
        this.announceClose();
    }
    send(text) {
        if (this.closed)
            return;
        this.write(OP_TEXT, Buffer.from(text, 'utf8'));
    }
    sendBinary(bytes) {
        if (this.closed)
            return;
        this.write(OP_BINARY, Buffer.from(bytes));
    }
    /** Sends a close frame and ends the socket. */
    close(code = 1000) {
        this.halted = true;
        if (this.closed)
            return;
        this.write(OP_CLOSE, closePayload(code));
        this.socket.end();
        this.finish();
    }
    parse() {
        while (!this.halted) {
            if (this.buffer.length < 2)
                return;
            const first = this.buffer[0];
            const second = this.buffer[1];
            const fin = (first & 0x80) !== 0;
            const opcode = first & 0x0f;
            const masked = (second & 0x80) !== 0;
            let length = second & 0x7f;
            let offset = 2;
            if (length === 126) {
                if (this.buffer.length < 4)
                    return;
                length = this.buffer.readUInt16BE(2);
                offset = 4;
            }
            else if (length === 127) {
                if (this.buffer.length < 10)
                    return;
                const wide = this.buffer.readBigUInt64BE(2);
                if (wide > BigInt(MAX_MESSAGE_BYTES))
                    return this.fail(CLOSE_TOO_BIG);
                length = Number(wide);
                offset = 10;
            }
            if (length > MAX_MESSAGE_BYTES)
                return this.fail(CLOSE_TOO_BIG);
            // A server receives masked frames and a client receives unmasked ones; any other frame is a protocol error.
            if (masked !== !this.masking)
                return this.fail(CLOSE_PROTOCOL);
            const keyLength = masked ? 4 : 0;
            if (this.buffer.length < offset + keyLength + length)
                return;
            const payload = Buffer.from(this.buffer.subarray(offset + keyLength, offset + keyLength + length));
            if (masked) {
                const key = this.buffer.subarray(offset, offset + 4);
                for (let i = 0; i < payload.length; i += 1)
                    payload[i] ^= key[i % 4];
            }
            this.buffer = this.buffer.subarray(offset + keyLength + length);
            this.frame(fin, opcode, payload);
        }
    }
    frame(fin, opcode, payload) {
        if (opcode === OP_CLOSE) {
            this.halted = true;
            this.write(OP_CLOSE, payload.subarray(0, 2));
            this.socket.end();
            this.finish();
            return;
        }
        if (opcode === OP_PING)
            return void this.write(OP_PONG, payload);
        if (opcode === OP_PONG)
            return;
        if (opcode !== OP_TEXT && opcode !== OP_BINARY && opcode !== OP_CONTINUATION)
            return this.fail(CLOSE_PROTOCOL);
        if (this.fragments.length === 0 && opcode !== OP_CONTINUATION)
            this.fragmentOpcode = opcode;
        this.fragments.push(payload);
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_MESSAGE_BYTES)
            return this.fail(CLOSE_TOO_BIG);
        if (!fin)
            return;
        const message = Buffer.concat(this.fragments);
        const binary = this.fragmentOpcode === OP_BINARY;
        this.fragments = [];
        this.fragmentBytes = 0;
        this.fragmentOpcode = OP_TEXT;
        if (binary && this.listenerCount('binary') > 0)
            this.emit('binary', message);
        else
            this.emit('message', message.toString('utf8'));
    }
    write(opcode, payload) {
        // After the peer's end the socket takes no more writes; a reply to a frame read after that is dropped.
        if (this.socket.writableEnded || this.socket.destroyed)
            return;
        const header = frameHeader(opcode, payload.length, this.masking);
        if (!this.masking) {
            this.socket.write(Buffer.concat([header, payload]));
            return;
        }
        const key = randomBytes(4);
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i += 1)
            masked[i] ^= key[i % 4];
        this.socket.write(Buffer.concat([header, key, masked]));
    }
    fail(code) {
        this.halted = true;
        if (this.closed)
            return;
        this.write(OP_CLOSE, closePayload(code));
        this.socket.destroy();
        this.finish();
    }
    finish() {
        if (this.closed)
            return;
        this.closed = true;
        this.announceClose();
    }
    /** Emits close once, after the socket ended and start() ran. Before start() it waits, so the caller hears it. */
    announceClose() {
        if (!this.closed || !this.started || this.closeAnnounced)
            return;
        this.closeAnnounced = true;
        this.emit('close');
    }
}
function frameHeader(opcode, length, masked) {
    const mask = masked ? 0x80 : 0;
    if (length < 126)
        return Buffer.from([0x80 | opcode, mask | length]);
    if (length < 65536) {
        const header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = mask | 126;
        header.writeUInt16BE(length, 2);
        return header;
    }
    const header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = mask | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
    return header;
}
function closePayload(code) {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    return payload;
}
/**
 * Answers an upgrade request with the handshake and returns the connection, or refuses the request with 400 and returns
 * undefined. `head` holds any bytes that came in right after the request.
 */
export function acceptWebSocket(request, socket, head) {
    const key = request.headers['sec-websocket-key'];
    const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
    if (upgrade !== 'websocket' || typeof key !== 'string' || key === '' || request.headers['sec-websocket-version'] !== '13') {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        return undefined;
    }
    socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${websocketAccept(key)}`,
        '',
        '',
    ].join('\r\n'));
    const connection = new WsConnection(socket, false);
    if (head.length > 0)
        connection.push(head);
    // The caller takes the connection in this turn and attaches its listeners; messages are delivered after that turn.
    setImmediate(() => connection.start());
    return connection;
}
/**
 * Opens a client connection. Only https and wss are used, except for loopback addresses, which the tests use. Headers
 * may carry credentials; they are sent and never logged.
 */
export function connectWebSocket(url, headers = {}, timeoutMs = 15_000) {
    const target = new URL(url);
    const loopback = target.hostname === '127.0.0.1' || target.hostname === 'localhost';
    const secure = target.protocol === 'wss:';
    if (!secure && !(target.protocol === 'ws:' && loopback)) {
        return Promise.reject(new Error('a websocket connection needs wss, or ws on loopback'));
    }
    const port = target.port === '' ? (secure ? 443 : 80) : Number(target.port);
    const key = randomBytes(16).toString('base64');
    return new Promise((resolve, reject) => {
        const options = {
            hostname: target.hostname,
            port,
            path: target.pathname + target.search,
            headers: {
                ...headers,
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Key': key,
            },
        };
        const request = secure ? httpsRequest(options) : httpRequest(options);
        const timer = setTimeout(() => {
            request.destroy(new Error('websocket handshake timed out'));
        }, timeoutMs);
        request.on('upgrade', (response, socket, head) => {
            clearTimeout(timer);
            if (response.headers['sec-websocket-accept'] !== websocketAccept(key)) {
                socket.destroy();
                reject(new Error('websocket handshake has a wrong accept key'));
                return;
            }
            const connection = new WsConnection(socket, true);
            if (head.length > 0)
                connection.push(head);
            resolve(connection);
            // The caller attaches its listeners in the turn that the promise resolves in; messages are delivered after that turn.
            setImmediate(() => connection.start());
        });
        request.on('response', (response) => {
            clearTimeout(timer);
            response.resume();
            reject(new Error(`websocket refused with HTTP ${response.statusCode ?? 0}`));
        });
        request.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        request.end();
    });
}
