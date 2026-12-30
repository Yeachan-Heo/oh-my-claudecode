/**
 * Per-session state of the recall hook: the items injected in the last turns (dedupe, reminders, summary),
 * the last seen candidates (hints), and the judge breaker and hint budget. One JSON file per session.
 */
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
/** Items injected in the last this many turns are not injected again. */
export const DEDUPE_TURNS = 8;
export function emptyState() {
    return { turn: 0, injected: {}, freeInjected: {}, seen: {}, seenReady: false, judgeTimeouts: 0, judgeOffUntil: 0, hintTimes: [] };
}
/** The state file of a session, resolved through the canonical session-state path helper. */
function statePaths(root, sessionId) {
    return resolveSessionStatePaths('memory-recall', sessionId, root, { fileName: 'memory-recall.json' });
}
/** The stored state, or an empty one when the file is missing or unreadable. */
export function readState(root, sessionId) {
    const path = statePaths(root, sessionId).effectiveRead;
    if (!existsSync(path))
        return emptyState();
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf-8'));
        return { ...emptyState(), ...parsed };
    }
    catch {
        return emptyState();
    }
}
export function writeState(root, sessionId, state) {
    const path = statePaths(root, sessionId).effectiveWrite;
    mkdirSync(dirname(path), { recursive: true });
    atomicWriteFileSync(path, JSON.stringify(state));
}
/**
 * Lets the items injected so far be injected again after a compaction removed them: the records leave the dedupe
 * window. They stay, so a later change or removal of such an item is still reported, and the summary still lists it.
 */
export function expireDedupe(root, sessionId) {
    if (!existsSync(statePaths(root, sessionId).effectiveRead))
        return;
    const state = readState(root, sessionId);
    const expire = (records) => Object.fromEntries(Object.entries(records).map(([id, record]) => [id, { ...record, turn: Math.min(record.turn, state.turn - DEDUPE_TURNS) }]));
    writeState(root, sessionId, { ...state, injected: expire(state.injected), freeInjected: expire(state.freeInjected) });
}
