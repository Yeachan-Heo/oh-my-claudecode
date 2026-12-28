/**
 * State of one `omc operate` run, kept at `<omcRoot>/state/operate/<id>.json`. The loop writes it after every
 * observation, so a run that stops can be resumed with the same id and a stop request reaches a running loop.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export const OPERATE_DEFAULTS = {
    maxIterations: 10,
    maxRepairsPerClass: 3,
    maxRepairs: 8,
};
/** Statuses after which a run does not continue. Every other status can be resumed. */
export const TERMINAL_STATUSES = ['complete', 'completed_unverified', 'budget_exhausted', 'pane_dead'];
const OPERATE_ID_PATTERN = /^[a-f0-9]{8}$/;
export function newOperateId() {
    return randomBytes(4).toString('hex');
}
export function createOperateState(init, id = newOperateId()) {
    if (!OPERATE_ID_PATTERN.test(id))
        throw new Error(`invalid operate id: ${id}`);
    const now = new Date().toISOString();
    return {
        id,
        goal: init.goal,
        status: 'running',
        reason: null,
        paneId: init.paneId,
        panePid: init.panePid,
        tmuxSocket: init.tmuxSocket,
        sessionId: init.sessionId,
        transcriptPath: init.transcriptPath,
        promptSent: false,
        iteration: 0,
        maxIterations: init.maxIterations,
        maxRepairsPerClass: init.maxRepairsPerClass,
        maxRepairs: init.maxRepairs,
        repairs: { total: 0, byClass: {} },
        lastClass: null,
        lastSend: null,
        resumedBy: null,
        resumeSentAt: null,
        paneIdentity: null,
        noFinalize: init.noFinalize,
        restart: init.restart,
        loopPid: null,
        loopBootId: null,
        watch: { contentHash: null, contentSince: 0, transcriptKey: null, transcriptSince: 0 },
        createdAt: now,
        updatedAt: now,
    };
}
export function operateStateDir(omcRoot) {
    return join(omcRoot, 'state', 'operate');
}
export function readOperateState(omcRoot, id) {
    if (!OPERATE_ID_PATTERN.test(id))
        return null;
    try {
        return JSON.parse(readFileSync(join(operateStateDir(omcRoot), `${id}.json`), 'utf-8'));
    }
    catch {
        return null;
    }
}
/** Writes the state through a temporary file, so a reader never sees half of it. */
function writeOperateState(omcRoot, state) {
    if (!OPERATE_ID_PATTERN.test(state.id))
        throw new Error(`invalid operate id: ${state.id}`);
    const dir = operateStateDir(omcRoot);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${state.id}.json`);
    state.updatedAt = new Date().toISOString();
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
}
export function saveOperateState(omcRoot, state) {
    writeOperateState(omcRoot, state);
}
function stopRequestFile(omcRoot, id) {
    if (!OPERATE_ID_PATTERN.test(id))
        throw new Error(`invalid operate id: ${id}`);
    return join(operateStateDir(omcRoot), `${id}.stop`);
}
/**
 * Asks the loop of a run to end at its next observation. The request is a file of its own that only stop writes and
 * only the loop and resume read or remove, so a stop never rewrites the state a running loop is saving.
 */
export function requestOperateStop(omcRoot, id) {
    mkdirSync(operateStateDir(omcRoot), { recursive: true });
    writeFileSync(stopRequestFile(omcRoot, id), `${new Date().toISOString()}\n`, { mode: 0o600 });
}
export function isOperateStopRequested(omcRoot, id) {
    return existsSync(stopRequestFile(omcRoot, id));
}
/**
 * Stores a state for a new observation window: the stop request is cleared and the window counts from zero again, so a
 * run that closed its window gets a full window. Repairs and their budgets carry over. For `omc operate resume`.
 */
export function resumeOperateState(omcRoot, state) {
    rmSync(stopRequestFile(omcRoot, state.id), { force: true });
    state.iteration = 0;
    // The program in the pane may have changed since the run recorded it (claude restarted by hand). The next send records the one that runs now.
    state.paneIdentity = null;
    // A resume is an operator's decision to send the sequence again, even when it was delivered before.
    state.resumeSentAt = null;
    writeOperateState(omcRoot, state);
}
/** The boot id of this machine (Linux), or null where there is none. A pid is only meaningful within one boot. */
export function currentBootId() {
    try {
        const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
        return bootId === '' ? null : bootId;
    }
    catch {
        return null;
    }
}
/**
 * Whether the loop that a run records is still running: its pid exists and, where the machine has a boot id, it was
 * recorded in this boot. A pid recorded by another boot says nothing about the present.
 */
export function operateLoopLive(state) {
    if (state.loopPid === null || state.loopPid === process.pid)
        return false;
    if (state.loopBootId !== null && state.loopBootId !== currentBootId())
        return false;
    try {
        process.kill(state.loopPid, 0);
        return true;
    }
    catch (error) {
        // EPERM: the process exists but belongs to someone else, so it is still a live pid.
        return error.code === 'EPERM';
    }
}
/** Every saved run, the most recently updated first. */
export function listOperateStates(omcRoot) {
    let names;
    try {
        names = readdirSync(operateStateDir(omcRoot));
    }
    catch {
        return [];
    }
    const states = [];
    for (const name of names) {
        if (!name.endsWith('.json'))
            continue;
        const state = readOperateState(omcRoot, name.slice(0, -'.json'.length));
        if (state)
            states.push(state);
    }
    return states.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
