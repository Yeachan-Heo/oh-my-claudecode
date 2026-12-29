/**
 * Server side of the shared LSP daemon. It owns one listening socket, counts attached
 * connections as leases, and stops after LSP_DAEMON_IDLE_MS with no lease.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { getCurrentProcessStartTime, isProcessAlive } from '../../python-repl/session-lock.js';
import { withProcessIdentityFileLock } from '../../../team/process-identity-lock.js';
import { LSP_DAEMON_MAX_LINE_LENGTH, LSP_DAEMON_PROTOCOL_VERSION, LineReader, encodeMessage, parseRequest, } from './protocol.js';
/** A daemon with no attached connection stops after this long. */
export const LSP_DAEMON_IDLE_MS = 30 * 60 * 1000;
/** Delay before an automatic stop whose teardown failed is retried. */
export const LSP_DAEMON_STOP_RETRY_MS = 1_000;
/** In-process shutdowns by socket path, so a replacement start waits for the cleanup instead of racing it for the lock. */
const pendingShutdowns = new Map();
async function waitForPendingShutdowns(socketPath) {
    const key = path.resolve(socketPath);
    for (;;) {
        const pending = pendingShutdowns.get(key);
        if (!pending || pending.size === 0)
            return;
        await Promise.allSettled([...pending]);
    }
}
function errorMessage(error) {
    try {
        const message = error instanceof Error ? error.message : error;
        return typeof message === 'string' ? message : String(message);
    }
    catch {
        return 'Unknown error';
    }
}
/** Whether something accepts connections on socketPath. A socket that refuses or is missing is stale. */
function socketAnswers(socketPath) {
    return new Promise((resolve, reject) => {
        const probe = net.createConnection({ path: socketPath });
        probe.once('connect', () => {
            probe.destroy();
            resolve(true);
        });
        probe.once('error', (error) => {
            const code = error.code;
            if (code === 'ENOENT' || code === 'ECONNREFUSED')
                resolve(false);
            else
                reject(error);
        });
    });
}
/**
 * Classifies a recorded staging socket whose inode is unknown. Only a refused connection proves the entry is stale; a probe that
 * cannot resolve the recorded path (for example an absolute path beyond the Unix limit) leaves the entry alone.
 */
function probeRecordedSocket(socketPath) {
    return new Promise((resolve) => {
        const probe = net.createConnection({ path: socketPath });
        probe.once('connect', () => {
            probe.destroy();
            resolve('live');
        });
        probe.once('error', (error) => {
            const code = error.code;
            probe.destroy();
            resolve(code === 'ECONNREFUSED' ? 'stale' : 'unknown');
        });
    });
}
/** Whether an entry exists, including a dangling symlink. */
function entryExists(entryPath) {
    try {
        fs.lstatSync(entryPath);
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
/** A staging socket pathname in the same directory that fits whenever the target path fits. */
function stagingSocketPath(socketPath) {
    const dir = path.dirname(socketPath);
    const base = path.basename(socketPath);
    const length = Math.max(1, Math.min(13, base.length));
    for (let attempt = 0; attempt < 8; attempt++) {
        let name;
        if (length === 1) {
            const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
            name = alphabet[randomBytes(1)[0] % alphabet.length];
        }
        else {
            name = `.${randomBytes(8).toString('hex').slice(0, length - 1)}`;
        }
        if (name === base)
            continue;
        const candidate = path.join(dir, name);
        if (!entryExists(candidate))
            return candidate;
    }
    throw new Error(`cannot choose a staging socket path for ${socketPath}`);
}
/** The address to bind: listen() reads any numeric string as a port, so give a bare numeric name a path prefix. */
function stagingBindPath(stagingPath) {
    if (path.isAbsolute(stagingPath) || path.dirname(stagingPath) !== '.')
        return stagingPath;
    if (!Number.isFinite(Number(stagingPath)))
        return stagingPath;
    return `.${path.sep}${stagingPath}`;
}
function lstatIfExists(entryPath) {
    try {
        return fs.lstatSync(entryPath);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return undefined;
        throw error;
    }
}
function lstatIdentity(entryPath) {
    const stat = fs.lstatSync(entryPath);
    return { dev: stat.dev, ino: stat.ino };
}
/** Removes entryPath only if it still names the inode this daemon created. */
function removeOwnedEntry(entryPath, identity) {
    if (!entryPath || !identity)
        return;
    let stat;
    try {
        stat = fs.lstatSync(entryPath);
    }
    catch (error) {
        // A missing entry is already clean; any other lookup failure must not be mistaken for a completed removal.
        if (error.code === 'ENOENT')
            return;
        throw error;
    }
    if (stat.dev === identity.dev && stat.ino === identity.ino)
        fs.rmSync(entryPath, { force: true });
}
/** Serializes Unix startup in the socket directory itself, independent of TMPDIR and pid-file paths. */
function startupLockPath(socketPath) {
    let canonicalDirectory;
    try {
        canonicalDirectory = fs.realpathSync(path.resolve(path.dirname(socketPath)));
    }
    catch {
        return undefined;
    }
    const digest = createHash('sha256').update(canonicalDirectory).digest('hex');
    return path.join(canonicalDirectory, `.omc-lsp-start-${digest}`);
}
/** Whether the pid file names this process, so this daemon may remove the files of its paths. */
function ownsPidFile(pidPath) {
    try {
        return JSON.parse(fs.readFileSync(pidPath, 'utf8')).pid === process.pid;
    }
    catch {
        return false;
    }
}
function readStagingRecord(value) {
    if (typeof value !== 'object' || value === null)
        return undefined;
    const record = value;
    if (typeof record.path !== 'string')
        return undefined;
    if (typeof record.dev === 'number' && typeof record.ino === 'number') {
        return { path: record.path, dev: record.dev, ino: record.ino };
    }
    return { path: record.path };
}
export function readPidRecord(pidPath) {
    try {
        const value = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
        if (typeof value.pid !== 'number')
            return null;
        return {
            pid: value.pid,
            startTime: typeof value.startTime === 'number' ? value.startTime : undefined,
            protocol: typeof value.protocol === 'number' ? value.protocol : undefined,
            socketPath: typeof value.socketPath === 'string' ? value.socketPath : undefined,
            staging: readStagingRecord(value.staging),
            retained: Array.isArray(value.retained)
                ? value.retained
                    .map(readStagingRecord)
                    .filter((entry) => entry !== undefined)
                : undefined,
            failed: value.failed === true ? true : undefined,
        };
    }
    catch {
        return null;
    }
}
function writePidRecord(pidPath, record) {
    const tempPath = `${pidPath}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tempPath, JSON.stringify(record), { mode: 0o600 });
        fs.renameSync(tempPath, pidPath);
    }
    catch (error) {
        fs.rmSync(tempPath, { force: true });
        throw error;
    }
}
/** Removes a dead daemon's retained staging sockets that are provably stale, and returns the records it could not resolve. */
async function reclaimStaleStaging(stale) {
    const candidates = [stale?.staging, ...(stale?.retained ?? [])].filter((entry) => entry !== undefined);
    const unresolved = [];
    for (const candidate of candidates) {
        try {
            const stat = fs.lstatSync(candidate.path);
            if (!stat.isSocket())
                continue;
            if (typeof candidate.dev === 'number' && typeof candidate.ino === 'number') {
                if (stat.dev === candidate.dev && stat.ino === candidate.ino)
                    fs.rmSync(candidate.path, { force: true });
                continue;
            }
            const outcome = await probeRecordedSocket(candidate.path);
            if (outcome === 'stale')
                fs.rmSync(candidate.path, { force: true });
            else if (outcome === 'unknown')
                unresolved.push(candidate);
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
    }
    return unresolved;
}
/** Serializes every claim and every cleanup of one pid file, across processes. */
export function withPidClaimLock(pidPath, run) {
    return withProcessIdentityFileLock(`${pidPath}.claim`, run);
}
/**
 * Creates the pid file exclusively. A file left by a daemon that is no longer running (after a crash or SIGKILL) is stale: it is
 * replaced once. A file that names a live daemon fails the start. A short-lived process-identity lock serializes stale takeover,
 * so two processes recovering the same stale pid file cannot remove each other's claim.
 */
async function claimPidFile(pidPath, record) {
    const content = JSON.stringify(record);
    return withPidClaimLock(pidPath, async () => {
        try {
            fs.writeFileSync(pidPath, content, { mode: 0o600, flag: 'wx' });
            return null;
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
        }
        const stale = readPidRecord(pidPath);
        if (stale && !stale.failed && (await isProcessAlive(stale.pid, stale.startTime))) {
            throw new Error(`an LSP daemon is already running as pid ${stale.pid}`);
        }
        // Carry the dead daemon's staging sockets into this claim. If this process dies before they are reclaimed, the record still
        // names them, so the next recovery can remove them instead of leaking a staging entry forever.
        const inherited = stale && (stale.staging || stale.retained)
            ? { ...record, staging: stale.staging, retained: stale.retained }
            : record;
        writePidRecord(pidPath, inherited);
        return stale;
    });
}
/** Encodes an error reply, replacing an oversized diagnostic with a bounded message. */
function encodeErrorReply(id, error) {
    const line = encodeMessage({ id, error });
    if (line.length - 1 <= LSP_DAEMON_MAX_LINE_LENGTH)
        return line;
    return encodeMessage({ id, error: `LSP tool reply exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters` });
}
/**
 * The reply to one tool call. A result that is undefined, or that JSON cannot encode (circular, BigInt), becomes an error reply,
 * so the caller always gets exactly one answer.
 */
function encodeCallReply(id, outcome) {
    if ('result' in outcome && outcome.result === undefined) {
        return encodeErrorReply(id, 'LSP tool returned no result');
    }
    try {
        const line = JSON.stringify({ id, ...outcome });
        if (line.length > LSP_DAEMON_MAX_LINE_LENGTH) {
            return encodeErrorReply(id, `LSP tool reply exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`);
        }
        // JSON.stringify drops function and symbol values (and objects whose toJSON returns one), leaving a reply without a result.
        if ('result' in outcome && !('result' in JSON.parse(line))) {
            throw new Error('the result is not JSON-serializable');
        }
        return line + '\n';
    }
    catch (error) {
        return encodeErrorReply(id, `LSP tool result cannot be encoded: ${errorMessage(error)}`);
    }
}
export async function startLspDaemonServer(options) {
    await waitForPendingShutdowns(options.socketPath);
    const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
    const sockets = new Set();
    const leases = new Set();
    let idleTimer;
    let stopRetryTimer;
    let stopped = false;
    let closePromise;
    let exitNotified = false;
    let filesRemoved = false;
    const clearIdle = () => {
        if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
    };
    const scheduleIdle = () => {
        clearIdle();
        if (stopped)
            return;
        idleTimer = setTimeout(() => {
            idleTimer = undefined;
            stop();
        }, LSP_DAEMON_IDLE_MS);
    };
    const serveConnection = (socket) => {
        // A stop may still be waiting for the directory lock; a client accepted in that window must not keep the listener open.
        if (stopped) {
            socket.destroy();
            return;
        }
        sockets.add(socket);
        const reader = new LineReader();
        // A cancelled invocation can leave its handler running, and a peer may reuse that id for a new call before it ends.
        // The token keeps an older invocation from completing or deleting the replacement call.
        const inFlight = new Map();
        const reply = (response) => {
            if (!socket.destroyed)
                socket.write(encodeMessage(response));
        };
        const finish = (id, token, outcome) => {
            if (inFlight.get(id) !== token)
                return;
            inFlight.delete(id);
            if (!socket.destroyed)
                socket.write(encodeCallReply(id, outcome));
        };
        const handle = (line) => {
            const request = parseRequest(line);
            if (!request) {
                socket.destroy();
                return;
            }
            if (request.method === 'attach') {
                leases.add(socket);
                clearIdle();
                reply({ id: request.id, result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION } });
                return;
            }
            if (request.method === 'cancel') {
                // The tool keeps running inside the daemon; its result is dropped because the id is no longer in flight.
                inFlight.delete(request.id);
                return;
            }
            if (!leases.has(socket)) {
                reply({ id: request.id, error: 'attach before calling a tool' });
                return;
            }
            const tool = tools.get(request.tool);
            if (!tool) {
                reply({ id: request.id, error: `Unknown LSP tool: ${request.tool}` });
                return;
            }
            const token = Symbol(request.id);
            inFlight.set(request.id, token);
            Promise.resolve()
                .then(() => tool.handler(request.args, request.context))
                .then((result) => finish(request.id, token, { result }), (error) => finish(request.id, token, { error: errorMessage(error) }));
        };
        socket.on('data', (chunk) => {
            let lines;
            try {
                lines = reader.push(chunk);
            }
            catch {
                socket.destroy();
                return;
            }
            for (const line of lines) {
                if (socket.destroyed)
                    break;
                handle(line);
            }
        });
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
            sockets.delete(socket);
            inFlight.clear();
            if (leases.delete(socket) && leases.size === 0)
                scheduleIdle();
        });
    };
    fs.mkdirSync(path.dirname(options.pidPath), { recursive: true, mode: 0o700 });
    // The pid file is the start gate: it is claimed before anything listens. A second daemon for these paths fails here while the
    // first one runs, and never touches its socket or pid file. Clients see the pid as alive and do not start another daemon.
    const startTime = await getCurrentProcessStartTime();
    const pidRecord = { pid: process.pid, startTime, protocol: LSP_DAEMON_PROTOCOL_VERSION, socketPath: options.socketPath };
    const stalePid = await claimPidFile(options.pidPath, pidRecord);
    const server = net.createServer(serveConnection);
    const listen = (listenPath) => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPath, () => {
            server.removeListener('error', reject);
            resolve();
        });
    });
    let stagedRecordPath;
    let listenerIdentity;
    let reclaimedStale = false;
    const startUnix = async () => {
        const unresolvedStaging = await reclaimStaleStaging(stalePid);
        reclaimedStale = true;
        if (await socketAnswers(options.socketPath)) {
            throw new Error(`an LSP daemon already answers at ${options.socketPath}`);
        }
        const endpoint = lstatIfExists(options.socketPath);
        if (endpoint && !endpoint.isSocket()) {
            // A refused connect also happens for a regular file, which must never be deleted as if it were a stale socket.
            throw new Error(`refusing to replace a non-socket entry at ${options.socketPath}`);
        }
        fs.rmSync(options.socketPath, { force: true });
        // Node unlinks the pathname passed to listen() when the server closes. Bind a private staging name and publish it only
        // after setup, so closing this listener can never remove a replacement socket that another daemon published. Bind the
        // address the caller chose, so a relative endpoint keeps its own pathname budget, but record it absolute: recovery may
        // run from another cwd and must resolve the retained socket in this directory.
        const stagingPath = stagingSocketPath(options.socketPath);
        const stagingRecordPath = path.resolve(stagingPath);
        stagedRecordPath = stagingRecordPath;
        pidRecord.retained = unresolvedStaging.length > 0 ? unresolvedStaging : undefined;
        pidRecord.staging = { path: stagingRecordPath };
        writePidRecord(options.pidPath, pidRecord);
        await listen(stagingBindPath(stagingPath));
        const identity = lstatIdentity(stagingPath);
        listenerIdentity = identity;
        pidRecord.staging = { path: stagingRecordPath, dev: identity.dev, ino: identity.ino };
        writePidRecord(options.pidPath, pidRecord);
        server.on('error', (error) => console.error(`LSP daemon server error: ${error.message}`));
        fs.chmodSync(stagingPath, 0o600);
        // Keep the bound staging pathname reserved for the listener lifetime; Node unlinks this path when the server closes.
        // A hard link publishes the live listener atomically without replacing a socket another start published concurrently.
        fs.linkSync(stagingPath, options.socketPath);
    };
    try {
        if (process.platform === 'win32') {
            await listen(options.socketPath);
            server.on('error', (error) => console.error(`LSP daemon server error: ${error.message}`));
        }
        else {
            const lockPath = startupLockPath(options.socketPath);
            if (lockPath)
                await withProcessIdentityFileLock(lockPath, startUnix);
            else
                await startUnix();
        }
    }
    catch (error) {
        const wasListening = server.listening;
        let rollbackCleanupFailed = false;
        if (wasListening) {
            await new Promise((resolve) => server.close(() => resolve()));
            try {
                removeOwnedEntry(stagedRecordPath, listenerIdentity);
            }
            catch {
                rollbackCleanupFailed = true;
            }
        }
        // A claim that names a staging entry this rollback could not remove is the only record of it, so it is kept in a failed
        // state that the next start can take over even while this process lives.
        if (ownsPidFile(options.pidPath)) {
            if (rollbackCleanupFailed)
                writePidRecord(options.pidPath, { ...pidRecord, failed: true });
            else if (!reclaimedStale && stalePid?.staging)
                writePidRecord(options.pidPath, stalePid);
            else
                fs.rmSync(options.pidPath, { force: true });
        }
        throw error;
    }
    const clearStopRetry = () => {
        if (stopRetryTimer !== undefined) {
            clearTimeout(stopRetryTimer);
            stopRetryTimer = undefined;
        }
    };
    const scheduleStopRetry = () => {
        if (stopRetryTimer === undefined) {
            stopRetryTimer = setTimeout(() => {
                stopRetryTimer = undefined;
                stop();
            }, LSP_DAEMON_STOP_RETRY_MS);
        }
    };
    const teardown = async () => {
        clearIdle();
        for (const socket of sockets)
            socket.destroy();
        const closeAndRemove = async () => {
            await new Promise((resolve) => server.close(() => resolve()));
            if (!filesRemoved) {
                // Only the files that this daemon wrote are removed: a daemon that replaced this one's pid file is left alone.
                if (ownsPidFile(options.pidPath)) {
                    if (process.platform !== 'win32') {
                        // A failed unlink when the listener closed can leave the staging pathname behind, and only its inode proves it is ours.
                        removeOwnedEntry(stagedRecordPath, listenerIdentity);
                        removeOwnedEntry(options.socketPath, listenerIdentity);
                    }
                    fs.rmSync(options.pidPath, { force: true });
                }
                // Cleanup is final before onExit runs, so a later retry cannot remove a replacement daemon's files.
                filesRemoved = true;
            }
        };
        if (process.platform === 'win32') {
            await closeAndRemove();
        }
        else {
            const lockPath = startupLockPath(options.socketPath);
            // The lock is taken before the listener closes so a replacement cannot rebind the freed staging inode before cleanup.
            if (lockPath)
                await withProcessIdentityFileLock(lockPath, closeAndRemove);
            else
                await closeAndRemove();
        }
        clearStopRetry();
        if (!exitNotified) {
            exitNotified = true;
            await options.onExit?.();
        }
    };
    const close = () => {
        if (!closePromise) {
            stopped = true;
            const key = path.resolve(options.socketPath);
            const attempt = teardown();
            let pending = pendingShutdowns.get(key);
            if (!pending) {
                pending = new Set();
                pendingShutdowns.set(key, pending);
            }
            pending.add(attempt);
            const remove = () => {
                pending.delete(attempt);
                if (pending.size === 0)
                    pendingShutdowns.delete(key);
            };
            attempt.then(remove, remove);
            closePromise = attempt.catch((error) => {
                // A stop that could not clean up, such as a directory-lock timeout, stays retryable instead of failing forever, and
                // every failed close keeps the automatic retry, including one that a caller started while a retry was pending.
                closePromise = undefined;
                scheduleStopRetry();
                throw error;
            });
        }
        return closePromise;
    };
    /** Stops the daemon from the idle timer, reporting a failed teardown while the scheduled retry keeps trying. */
    const stop = () => {
        close().catch((error) => console.error(`LSP daemon stop failed: ${errorMessage(error)}`));
    };
    scheduleIdle();
    return { leaseCount: () => leases.size, close };
}
