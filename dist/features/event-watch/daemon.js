import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { createWatcher } from './loop.js';
import { eventWatchDaemonFile, subscriptionStateFile } from './paths.js';
import { FatalWatchError } from './types.js';
const FOREGROUND_POLL_MS = 1000;
/** The detached daemon's stdout and stderr. */
export function eventWatchLogFile() {
    return getGlobalOmcStatePath('event-watch', 'event-watch.log');
}
function readDaemonRecord() {
    const file = eventWatchDaemonFile();
    if (!existsSync(file))
        return null;
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (typeof parsed.pid !== 'number' || typeof parsed.startedAt !== 'string')
            return null;
        const record = { pid: parsed.pid, startedAt: parsed.startedAt };
        if (typeof parsed.processStartIdentity === 'string')
            record.processStartIdentity = parsed.processStartIdentity;
        return record;
    }
    catch {
        return null;
    }
}
function writeDaemonRecord(record) {
    mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
    atomicWriteFileSync(eventWatchDaemonFile(), `${JSON.stringify(record, null, 2)}\n`);
    // A new run starts with no subscription states; the states of an earlier run are dropped.
    rmSync(subscriptionStateFile(), { force: true });
}
/** The websocket subscription states recorded by the running daemon, keyed by subscription name. */
export function subscriptionStates() {
    const file = subscriptionStateFile();
    if (!existsSync(file))
        return {};
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object')
            return {};
        return parsed;
    }
    catch {
        return {};
    }
}
/** The record for a pid, with its start identity so a reused pid is never taken for the daemon. */
function recordFor(pid) {
    const identity = getProcessStartIdentitySync(pid);
    return {
        pid,
        startedAt: new Date().toISOString(),
        ...(identity === null ? {} : { processStartIdentity: identity }),
    };
}
export function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code === 'EPERM';
    }
}
/** A record names the daemon only while its pid is alive and still has the recorded start identity. */
function isDaemonAlive(record) {
    if (!isProcessAlive(record.pid))
        return false;
    return record.processStartIdentity === undefined || getProcessStartIdentitySync(record.pid) === record.processStartIdentity;
}
/** The record of a live daemon, or null. A record whose process is gone or was replaced by another one is ignored. */
export function runningDaemon() {
    const record = readDaemonRecord();
    return record !== null && isDaemonAlive(record) ? record : null;
}
const defaultSpawn = (argv) => {
    mkdirSync(dirname(eventWatchLogFile()), { recursive: true });
    const log = openSync(eventWatchLogFile(), 'a');
    try {
        const child = spawn(process.execPath, argv, {
            detached: true,
            stdio: ['ignore', log, log],
            env: process.env,
            windowsHide: true,
        });
        child.unref();
        if (child.pid === undefined)
            throw new Error('could not start the event-watch process');
        return child.pid;
    }
    finally {
        closeSync(log);
    }
};
/** Starts the watcher in the background unless a live daemon exists. */
export function startBackground(argv, spawnFn = defaultSpawn) {
    const running = runningDaemon();
    if (running !== null)
        return { status: 'already-running', pid: running.pid };
    const pid = spawnFn(argv);
    writeDaemonRecord(recordFor(pid));
    return { status: 'started', pid };
}
/** SIGTERM to the live daemon and removal of its record. */
export function stopBackground() {
    const record = readDaemonRecord();
    if (record === null)
        return 'not-running';
    const alive = isDaemonAlive(record);
    if (alive)
        process.kill(record.pid, 'SIGTERM');
    rmSync(eventWatchDaemonFile(), { force: true });
    return alive ? 'stopped' : 'not-running';
}
/**
 * Runs the watcher in this process until SIGINT or SIGTERM. A fatal collector
 * error (for example gh not logged in) ends the run with exit code 1.
 */
export async function runForeground(options, deps = {}) {
    const existing = runningDaemon();
    if (existing !== null && existing.pid !== process.pid) {
        console.error('event-watch is already running');
        return 1;
    }
    writeDaemonRecord(recordFor(process.pid));
    const watcher = createWatcher(options, deps);
    try {
        await watcher.tick();
        let failure = null;
        await new Promise((resolve) => {
            let busy = false;
            const finish = () => {
                clearInterval(timer);
                process.off('SIGINT', finish);
                process.off('SIGTERM', finish);
                resolve();
            };
            const timer = setInterval(() => {
                if (busy)
                    return;
                busy = true;
                watcher
                    .tick()
                    .catch((error) => {
                    failure = error;
                    finish();
                })
                    .finally(() => {
                    busy = false;
                });
            }, FOREGROUND_POLL_MS);
            process.once('SIGINT', finish);
            process.once('SIGTERM', finish);
        });
        if (failure !== null)
            throw failure;
        return 0;
    }
    catch (error) {
        if (error instanceof FatalWatchError) {
            console.error(error.message);
            return 1;
        }
        throw error;
    }
    finally {
        await watcher.close();
        if (readDaemonRecord()?.pid === process.pid)
            rmSync(eventWatchDaemonFile(), { force: true });
    }
}
