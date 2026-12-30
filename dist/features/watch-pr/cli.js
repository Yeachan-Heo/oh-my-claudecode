#!/usr/bin/env node
import { openSync, closeSync, constants, fstatSync, readSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { isSameEntryRealpath } from '../../utils/entry-realpath.js';
import { MAX_OBSERVATION_BYTES, parseWatchObservation } from './snapshots.js';
import { observeWatchStatus } from './stack-policy.js';
const MAX_INPUT_BYTES = MAX_OBSERVATION_BYTES;
function inputPath(args) {
    if (args.length === 1 && args[0] === '--status-only')
        return '-';
    if (args.length === 3 && args[0] === '--status-only' && args[1] === '--input' && args[2])
        return args[2];
    throw new Error('usage: watch-pr --status-only [--input <file|->]; stdin is the default');
}
function notRegular() {
    return new Error('input must be a regular JSON file');
}
function namesNonRegular(path) {
    try {
        return !statSync(path).isFile();
    }
    catch {
        return false;
    }
}
function openInput(path) {
    if (path === '-')
        return 0;
    // O_NONBLOCK prevents a FIFO with no writer from blocking before fstat can reject it.
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
    let fd;
    try {
        fd = openSync(path, flags);
    }
    catch (error) {
        if (error.code !== 'ENOENT' && namesNonRegular(path))
            throw notRegular();
        throw error;
    }
    try {
        if (!fstatSync(fd).isFile())
            throw notRegular();
        return fd;
    }
    catch (error) {
        closeSync(fd);
        throw error;
    }
}
function readInput(path) {
    const fd = openInput(path);
    try {
        if (path !== '-' && !fstatSync(fd).isFile())
            throw notRegular();
        const bytes = Buffer.alloc(MAX_INPUT_BYTES + 1);
        let size = 0;
        // A byte-bounded read, not a watch or retry loop. The stdin producer must close its stream.
        while (size < bytes.length) {
            const count = readSync(fd, bytes, size, bytes.length - size, null);
            if (!count)
                break;
            size += count;
        }
        if (size > MAX_INPUT_BYTES)
            throw new Error(`input exceeds ${MAX_INPUT_BYTES} bytes`);
        return bytes.subarray(0, size).toString('utf8');
    }
    finally {
        if (path !== '-')
            closeSync(fd);
    }
}
export function runWatchStatusCli(args) {
    try {
        const observation = parseWatchObservation(JSON.parse(readInput(inputPath(args))));
        const status = observeWatchStatus(observation);
        process.stdout.write(`${JSON.stringify(status)}\n`);
        return status.exitCode;
    }
    catch (error) {
        process.stdout.write(`${JSON.stringify({
            schemaVersion: 1, kind: 'ERROR', reason: 'invalid-input', terminal: true, exitCode: 1,
            mergeAuthorized: false, queueComplete: false,
            detail: (error instanceof Error ? error.message : String(error)).slice(0, 4096),
        })}\n`);
        return 1;
    }
}
if (process.argv[1] && isSameEntryRealpath(pathToFileURL(resolve(process.argv[1])).href, import.meta.url))
    process.exitCode = runWatchStatusCli(process.argv.slice(2));
