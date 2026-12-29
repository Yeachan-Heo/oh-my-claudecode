/**
 * Switch, limits and pause of the offline tuners. The state is one file per project, next to the other OMC state:
 * <omcRoot>/state/tuner.json. The tuners are off until `omc tune on` writes mode "on".
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../lib/file-lock.js';
import { getOmcRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { resolveProjectMemoryRoot } from '../../hooks/project-memory/root.js';
export const DAY_MS = 24 * 60 * 60 * 1000;
export const PAUSE_MS = 5 * 60 * 60 * 1000;
export const DEFAULT_DAILY_CALLS = 10;
export function emptyTunerState() {
    return { mode: 'off', calls: { skills: [], preferences: [] }, skillTunedAt: {} };
}
/**
 * The project root of the tuners: the anchor the session hooks use (the git worktree root, or the literal git top-level under
 * OMC_STATE_DIR), then the project memory root. Every directory of one repository gives the same root, so a run from a
 * subdirectory reads and writes the state and the project memory of the repository root.
 */
export function tunerProjectRoot(directory) {
    return resolveProjectMemoryRoot(resolveSessionStateAnchor(directory));
}
function tunerRoot(directory) {
    const projectRoot = tunerProjectRoot(directory);
    return getOmcRoot(projectRoot);
}
export function tunerStatePath(directory) {
    return join(tunerRoot(directory), 'state', 'tuner.json');
}
// The lock of the model calls: one call of any tuner at a time.
export function tunerLockPath(directory) {
    return join(tunerRoot(directory), 'state', 'tuner.lock');
}
const isNumberList = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'number') : []);
function readActivations(value) {
    if (!value || typeof value !== 'object')
        return {};
    return Object.fromEntries(Object.entries(value).map(([name, sessions]) => [
        name,
        Object.fromEntries(Object.entries(sessions && typeof sessions === 'object' ? sessions : {}).filter((entry) => typeof entry[1] === 'number')),
    ]));
}
export function readTunerState(directory) {
    let value;
    try {
        value = JSON.parse(readFileSync(tunerStatePath(directory), 'utf8'));
    }
    catch {
        return emptyTunerState();
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return emptyTunerState();
    const calls = (value.calls && typeof value.calls === 'object' ? value.calls : {});
    const tuned = value.skillTunedAt && typeof value.skillTunedAt === 'object' ? value.skillTunedAt : {};
    return {
        mode: value.mode === 'on' ? 'on' : 'off',
        pausedUntil: typeof value.pausedUntil === 'number' ? value.pausedUntil : undefined,
        calls: { skills: isNumberList(calls.skills), preferences: isNumberList(calls.preferences) },
        lastRunAt: typeof value.lastRunAt === 'number' ? value.lastRunAt : undefined,
        skillTunedAt: Object.fromEntries(Object.entries(tuned).filter((entry) => typeof entry[1] === 'number')),
        skillActivations: readActivations(value.skillActivations),
    };
}
export function writeTunerState(directory, state) {
    const file = tunerStatePath(directory);
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteJsonSync(file, state);
}
export function setTunerMode(directory, mode) {
    writeTunerState(directory, { ...readTunerState(directory), mode });
}
export function isTunerOn(directory) {
    return readTunerState(directory).mode === 'on';
}
// OMC_TUNER_DAILY_CALLS: model calls per tuner in 24 hours. A value that is not a positive integer means the default.
export function dailyCallLimit() {
    const raw = process.env.OMC_TUNER_DAILY_CALLS?.trim();
    if (!raw)
        return DEFAULT_DAILY_CALLS;
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : DEFAULT_DAILY_CALLS;
}
export function callsInDay(state, tuner, now) {
    return state.calls[tuner].filter((at) => now - at < DAY_MS);
}
// One call of any tuner at a time. Returns null while another call holds the lock.
export function acquireTunerLock(directory) {
    const lock = tunerLockPath(directory);
    mkdirSync(dirname(lock), { recursive: true });
    return acquireFileLockSync(lock);
}
export function releaseTunerLock(handle) {
    releaseFileLockSync(handle);
}
export function formatTunerStatus(directory, now = Date.now()) {
    const state = readTunerState(directory);
    const lines = [
        `tuner: ${state.mode}`,
        `daily limit: ${dailyCallLimit()} calls per tuner (OMC_TUNER_DAILY_CALLS)`,
    ];
    if (state.pausedUntil !== undefined && state.pausedUntil > now) {
        lines.push(`paused until ${new Date(state.pausedUntil).toISOString()} after a provider limit error`);
    }
    if (state.lastRunAt !== undefined)
        lines.push(`last run: ${new Date(state.lastRunAt).toISOString()}`);
    return lines;
}
