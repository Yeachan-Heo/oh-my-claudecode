import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { subscriptionStateFile } from './paths.js';
const MAX_ADAPTER_OUTPUT_BYTES = 8 * 1024;
const ADAPTER_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
/** Identical frames without an adapter id are reported once within this window. */
const FRAME_DEDUP_WINDOW_MS = 60_000;
/** The value at a JSON pointer (RFC 6901), or undefined when the path does not exist. */
export function pointerGet(value, pointer) {
    let current = value;
    for (const raw of pointer.split('/').slice(1)) {
        const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
        if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, key)) {
            return undefined;
        }
        current = current[key];
    }
    return current;
}
/** The values at the projection pointers, keyed by pointer. Missing pointers are left out. */
export function projectFrame(frame, projection) {
    const out = {};
    for (const pointer of projection) {
        const value = pointerGet(frame, pointer);
        if (value !== undefined)
            out[pointer] = value;
    }
    return out;
}
export function passesFilter(frame, filter) {
    return JSON.stringify(pointerGet(frame, filter.pointer)) === JSON.stringify(filter.value);
}
function parseAdapterOutput(text) {
    try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
            return null;
        const record = parsed;
        if (typeof record.type !== 'string' || !('payload' in record))
            return null;
        return {
            type: record.type,
            payload: record.payload,
            ...(typeof record.id === 'string' ? { id: record.id } : {}),
        };
    }
    catch {
        return null;
    }
}
/**
 * Runs an adapter with the projection on stdin. Its environment is empty; the
 * program `node` means the running Node binary. Output over 8 KB, a timeout, a
 * failure (exit code or signal) or a malformed object gives a result with the reason.
 */
export function runAdapter(argv, input) {
    return new Promise((resolve) => {
        const [program = '', ...args] = argv;
        const child = spawn(program === 'node' ? process.execPath : program, args, {
            env: {},
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
        });
        const chunks = [];
        let size = 0;
        let overflow = false;
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, ADAPTER_TIMEOUT_MS);
        child.stdin.on('error', () => undefined);
        child.stdout.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_ADAPTER_OUTPUT_BYTES) {
                overflow = true;
                child.kill('SIGKILL');
                return;
            }
            chunks.push(chunk);
        });
        child.on('error', (error) => {
            clearTimeout(timer);
            resolve({ ok: false, reason: `could not start: ${error.message}` });
        });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            if (overflow) {
                resolve({ ok: false, reason: `printed more than ${MAX_ADAPTER_OUTPUT_BYTES} bytes` });
                return;
            }
            if (timedOut) {
                resolve({ ok: false, reason: `did not finish within ${ADAPTER_TIMEOUT_MS / 1000} s` });
                return;
            }
            if (code !== 0) {
                resolve({ ok: false, reason: signal !== null ? `ended by ${signal}` : `exited with code ${code}` });
                return;
            }
            const output = parseAdapterOutput(Buffer.concat(chunks).toString('utf8'));
            resolve(output === null ? { ok: false, reason: 'printed no object with a type and a payload' } : { ok: true, output });
        });
        child.stdin.end(JSON.stringify(input));
    });
}
/** The recorded states; a missing or damaged file counts as empty, so the next write repairs it. */
function recordedStates(file) {
    if (!existsSync(file))
        return {};
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    }
    catch {
        return {};
    }
}
/**
 * Writes one subscription's state into the file that `status` reads. A failed write is logged and does not stop
 * the subscription: the file is for display only.
 */
function publishState(name, state, log) {
    try {
        const file = subscriptionStateFile();
        const states = recordedStates(file);
        states[name] = state;
        mkdirSync(dirname(file), { recursive: true });
        atomicWriteFileSync(file, `${JSON.stringify(states)}\n`);
    }
    catch (error) {
        log(`[event-watch] subscription ${name}: could not record its state: ${error instanceof Error ? error.message : String(error)}`);
    }
}
/**
 * Keeps one websocket subscription open. Each frame that passes the filter goes
 * through the adapter; its object becomes a ws-event. A dropped connection is
 * retried with a delay that doubles up to one minute.
 */
export function startSubscription(config, deps) {
    const ctor = deps.WebSocketCtor === undefined
        ? globalThis.WebSocket ?? null
        : deps.WebSocketCtor;
    const log = deps.log ?? ((line) => console.error(line));
    if (ctor === null) {
        log(`[event-watch] subscription ${config.name}: this runtime has no global WebSocket (Node 22 or later); it stays unsupported`);
        publishState(config.name, 'unsupported', log);
        return { state: () => 'unsupported', close: () => undefined };
    }
    const url = deps.env[config.endpointEnv];
    if (url === undefined || url === '') {
        log(`[event-watch] subscription ${config.name}: ${config.endpointEnv} is not set`);
        publishState(config.name, 'missing-endpoint', log);
        return { state: () => 'missing-endpoint', close: () => undefined };
    }
    // Bound once here: the reconnect path is a function declaration, which does not keep these narrowings.
    const WebSocketImpl = ctor;
    const endpoint = url;
    let state = 'connecting';
    const setState = (next) => {
        state = next;
        publishState(config.name, next, log);
    };
    let socket = null;
    let timer = null;
    let attempts = 0;
    let closed = false;
    /** Hash of each recent frame without an adapter id, with the time it was reported. */
    const recentFrames = new Map();
    const report = (text, output) => {
        let eventId;
        let frameKey = null;
        if (output.id !== undefined) {
            eventId = `ws:${config.name}:${output.id}`;
        }
        else {
            const now = Date.now();
            const hash = createHash('sha256').update(text).digest('hex');
            for (const [key, seen] of recentFrames) {
                if (now - seen >= FRAME_DEDUP_WINDOW_MS)
                    recentFrames.delete(key);
            }
            if (recentFrames.has(hash))
                return;
            recentFrames.set(hash, now);
            frameKey = hash;
            eventId = `ws:${config.name}:${hash}:${now}`;
        }
        void deps.emit({
            event: 'ws-event',
            eventId,
            projectName: config.name,
            detail: `${output.type}: ${JSON.stringify(output.payload)}`,
        })
            .then((outcome) => {
            // A frame that nothing delivered is forgotten, so the same frame inside the window is reported again.
            if (outcome === 'undelivered' && frameKey !== null)
                recentFrames.delete(frameKey);
        })
            .catch((error) => {
            log(`[event-watch] subscription ${config.name}: ${error instanceof Error ? error.message : String(error)}`);
        });
    };
    const handleFrame = (text) => {
        let frame;
        try {
            frame = JSON.parse(text);
        }
        catch {
            return;
        }
        if (!passesFilter(frame, config.filter))
            return;
        runAdapter(config.adapter, projectFrame(frame, config.projection))
            .then((result) => {
            if (!result.ok) {
                log(`[event-watch] subscription ${config.name}: adapter ${result.reason}; the frame gives no event`);
                return;
            }
            report(text, result.output);
        })
            .catch((error) => {
            log(`[event-watch] subscription ${config.name}: ${error instanceof Error ? error.message : String(error)}`);
        });
    };
    const scheduleReconnect = () => {
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempts, RECONNECT_MAX_MS);
        attempts += 1;
        timer = setTimeout(connect, delay);
        timer.unref();
    };
    function connect() {
        timer = null;
        if (closed)
            return;
        setState('connecting');
        let ws;
        try {
            ws = new WebSocketImpl(endpoint);
        }
        catch {
            log(`[event-watch] subscription ${config.name}: the endpoint could not be opened`);
            scheduleReconnect();
            return;
        }
        socket = ws;
        ws.onopen = () => {
            setState('open');
            attempts = 0;
        };
        ws.onmessage = (event) => {
            handleFrame(typeof event.data === 'string' ? event.data : String(event.data));
        };
        ws.onerror = () => undefined;
        ws.onclose = () => {
            socket = null;
            if (closed) {
                setState('closed');
                return;
            }
            scheduleReconnect();
        };
    }
    connect();
    return {
        state: () => state,
        close: () => {
            closed = true;
            if (timer !== null)
                clearTimeout(timer);
            socket?.close();
            setState('closed');
        },
    };
}
