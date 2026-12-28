import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../lib/file-lock.js';
import { CoordinatorError } from './envelope.js';
import { coordinatorStateDir, registryLockPath, registryPath } from './paths.js';
export function readRegistry() {
    const path = registryPath();
    if (!existsSync(path))
        return [];
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(path, 'utf8'));
    }
    catch {
        throw new CoordinatorError('registry_unreadable', 'the session registry is not valid JSON');
    }
    const sessions = parsed?.sessions;
    if (!Array.isArray(sessions))
        throw new CoordinatorError('registry_unreadable', 'the session registry has no sessions list');
    return sessions;
}
/** How long a writer waits for the registry lock held by another coordinator process before it gives up as registry_busy. */
const REGISTRY_LOCK_WAIT_MS = 10_000;
/**
 * Runs fn on the registry under the registry lock and writes the result back atomically. fn returns the new list and a value.
 * A writer waits up to REGISTRY_LOCK_WAIT_MS for the lock; a lock still held after that is registry_busy.
 */
export function updateRegistry(fn) {
    mkdirSync(coordinatorStateDir(), { recursive: true });
    const handle = acquireFileLockSync(registryLockPath(), { timeoutMs: REGISTRY_LOCK_WAIT_MS, retryDelayMs: 25 });
    if (!handle)
        throw new CoordinatorError('registry_busy', 'the session registry is held by another coordinator process; try again');
    try {
        const next = fn(readRegistry());
        mkdirSync(dirname(registryPath()), { recursive: true });
        const file = { version: 1, sessions: next.entries };
        atomicWriteFileSync(registryPath(), JSON.stringify(file, null, 2) + '\n');
        return next.value;
    }
    finally {
        releaseFileLockSync(handle);
    }
}
export function findEntry(entries, session) {
    return entries.find((entry) => entry.key === session || entry.id === session || entry.sessionId === session);
}
