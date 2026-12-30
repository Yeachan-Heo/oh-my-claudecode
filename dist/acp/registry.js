/**
 * Registry of ACP runs and sessions: one JSON record per run or session under .omc/state/acp/sessions/.
 *
 * A session has no daemon. Its record says whether a turn is running (status running, with the adapter and owner
 * pids and the control socket); between turns it is idle and the next turn resumes the agent session.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../platform/process-utils.js';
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
 * Claim of a session's turn: .omc/state/acp/<id>.claim, holding the owner (JSON). The owner is written to a private file first and then
 * hard linked to the claim path, so the claim appears complete or not at all (a crash cannot leave an empty claim), and two turns of one
 * session cannot both hold it. A claim is taken over only when its owner is certainly gone (see isClaimStale).
 */
export function claimSessionTurn(cwd, id) {
    const path = join(acpDir(cwd), `${id}.claim`);
    mkdirSync(dirname(path), { recursive: true });
    const busy = () => new AcpError('ACP_SESSION_BUSY', `ACP_SESSION_BUSY: session ${id} has a running turn`);
    // The identity is read before anything is linked: a slow read (PowerShell on Windows) never sits between the claim and its owner.
    const owner = { pid: process.pid, startedAt: getProcessStartIdentitySync(process.pid) };
    const staging = `${path}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
    try {
        writeFileSync(staging, JSON.stringify(owner), { flag: 'wx' });
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                linkSync(staging, path);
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
                let content;
                try {
                    content = readFileSync(path, 'utf8');
                }
                catch (readError) {
                    // Released between the failed link and this read: the next attempt decides. Any other failure leaves the owner live.
                    if (readError.code === 'ENOENT')
                        continue;
                    throw busy();
                }
                if (!isClaimStale(content))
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
    finally {
        // A linked claim keeps its content in the claim path; the private file is removed either way.
        try {
            unlinkSync(staging);
        }
        catch {
            // Never written, or already removed.
        }
    }
}
/**
 * Whether a claim names an owner that is certainly gone: its pid does not run, or it runs with another start identity (the pid was
 * handed to another process). An empty claim names no owner: a claim is linked into place only once it holds its owner, so its writer
 * died first. A bare number is the claim of v5.27.0 to v5.29.1, which held only the pid. A claim that cannot be parsed, a pid that cannot
 * be read, or an identity that cannot be read now, all leave the owner live.
 */
function isClaimStale(content) {
    if (content.trim() === '')
        return true;
    let parsed;
    try {
        parsed = JSON.parse(content);
    }
    catch {
        return false;
    }
    const owner = typeof parsed === 'number' ? { pid: parsed } : (parsed ?? {});
    const { pid, startedAt } = owner;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)
        return false;
    if (!isPidAlive(pid))
        return true;
    if (typeof startedAt !== 'string')
        return false;
    const current = getProcessStartIdentitySync(pid);
    return current !== null && current !== startedAt;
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
/**
 * Control endpoint of a session turn, chosen when the turn starts and saved in its record: .omc/state/acp/<id>.sock on POSIX. On Windows
 * it is a named pipe, which is not a file: its name carries random bytes drawn for this turn, so a pipe name is never reused and is never
 * computed again from the --cwd of a later command.
 */
export function newControlEndpoint(cwd, id) {
    if (process.platform === 'win32')
        return `\\\\.\\pipe\\omc-acp-${id}-${randomBytes(8).toString('hex')}`;
    const path = join(acpDir(cwd), `${id}.sock`);
    if (path.length > SOCKET_PATH_MAX) {
        throw new AcpError('ACP_SOCKET_PATH_TOO_LONG', `control socket path is ${path.length} bytes, over ${SOCKET_PATH_MAX}: ${path}`);
    }
    return path;
}
/** A POSIX control socket is a file that can be checked and removed. A Windows named pipe is not on disk. */
export function socketIsFile(path) {
    return process.platform !== 'win32' && existsSync(path);
}
/**
 * Removes the POSIX control socket of a turn that ended, if the record names the socket this project gives the record. A record can be
 * edited by hand and point at any path, so only a socket at that exact path is removed.
 */
export function removeControlSocket(cwd, record) {
    if (process.platform === 'win32' || record.controlEndpoint === undefined)
        return;
    const expected = join(acpDir(cwd), `${record.id}.sock`);
    if (record.controlEndpoint !== expected || !existsSync(expected))
        return;
    if (lstatSync(expected).isSocket())
        unlinkSync(expected);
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
