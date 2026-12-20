/**
 * Registry of ACP runs and sessions: one JSON record per run or session under .omc/state/acp/sessions/.
 *
 * A session has no daemon. Its record says whether a turn is running (status running, with the adapter and owner
 * pids and the control socket); between turns it is idle and the next turn resumes the agent session.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { AcpError } from './jsonrpc.js';
/** Unix socket path limit on common platforms (sun_path) is about 104 bytes. */
const SOCKET_PATH_MAX = 100;
function acpDir(cwd) {
    return join(getOmcRoot(cwd), 'state', 'acp');
}
function sessionsDir(cwd) {
    const dir = join(acpDir(cwd), 'sessions');
    mkdirSync(dir, { recursive: true });
    return dir;
}
/**
 * Claim of a session's turn: .omc/state/acp/<id>.claim, created exclusively (O_EXCL) and holding the owner's pid. Two turns of one session
 * cannot both hold it; a claim whose owner process is gone is stale and is taken over.
 */
export function claimSessionTurn(cwd, id) {
    const path = join(acpDir(cwd), `${id}.claim`);
    mkdirSync(dirname(path), { recursive: true });
    const busy = () => new AcpError('ACP_SESSION_BUSY', `ACP_SESSION_BUSY: session ${id} has a running turn`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const fd = openSync(path, 'wx');
            try {
                writeSync(fd, String(process.pid));
            }
            finally {
                closeSync(fd);
            }
            return () => {
                try {
                    unlinkSync(path);
                }
                catch {
                    // Already removed.
                }
            };
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
            const owner = Number(readFileSync(path, 'utf8'));
            if (Number.isInteger(owner) && owner > 0 && isPidAlive(owner))
                throw busy();
            try {
                unlinkSync(path);
            }
            catch {
                // Taken over by another claimant: the next attempt decides.
            }
        }
    }
    throw busy();
}
/** A pid that is running, or that belongs to another user (EPERM). */
export function isPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code === 'EPERM';
    }
}
/** Control socket of a running turn: .omc/state/acp/<id>.sock. */
export function socketPathFor(cwd, id) {
    const path = join(acpDir(cwd), `${id}.sock`);
    if (path.length > SOCKET_PATH_MAX) {
        throw new AcpError('ACP_SOCKET_PATH_TOO_LONG', `control socket path is ${path.length} bytes, over ${SOCKET_PATH_MAX}: ${path}`);
    }
    return path;
}
/** Writes the record atomically: a concurrent reader (the heartbeat, another omc acp command) never sees a truncated file. */
export function saveSession(record) {
    atomicWriteJsonSync(join(sessionsDir(record.cwd), `${record.id}.json`), record);
}
export function readSession(cwd, id) {
    const file = join(sessionsDir(cwd), `${id}.json`);
    if (!existsSync(file))
        return undefined;
    return JSON.parse(readFileSync(file, 'utf8'));
}
/** Every record of the project, the most recently updated first. */
export function listSessions(cwd) {
    const dir = sessionsDir(cwd);
    const records = readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')));
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
/**
 * The record a target names: its id or label, or, without a target, the project's most recent record.
 * Anything else is an error, never a new session.
 */
export function resolveSessionTarget(cwd, target) {
    const records = listSessions(cwd);
    const found = target === undefined
        ? records.find((record) => record.cwd === resolve(cwd))
        : records.find((record) => record.id === target || record.label === target);
    if (!found) {
        const named = target === undefined ? '' : ` "${target}"`;
        throw new AcpError('ACP_TARGET_UNRESOLVED', `Unable to resolve session target${named} in ${resolve(cwd)}`);
    }
    return found;
}
export function touch(record) {
    return { ...record, updatedAt: new Date().toISOString() };
}
