/**
 * Read-only scan for sessions a restart or a crash interrupted. A session is listed only with proof that it is not
 * running: its run ledger has a `start` edge with no `end` edge and its mode state for that run is still `active: true`, or its
 * turn was started and not ended (turn.json, written by the UserPromptSubmit and Stop hooks), and
 * its recover record names a claude host process (pid and start time) that is gone, or whose pid now belongs to another
 * process. A session without that proof is not listed: a live session is never reported as interrupted.
 *
 * The kind says what the transcript ends with. The scan never writes. The recovery records come from
 * scripts/lib/session-recover.mjs (written by the hooks).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BOOT_CHANGE_TOLERANCE_SECONDS, bootTimeNow, globalStateRoot, foreignHost, hostAlive, isSafeSessionId, processInfo, readJsonLinesFile, readRecoverRecord, readTurnState, recoverIndexPath, sessionDir, } from '../../../scripts/lib/session-recover.mjs';
function asObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}
/** Sessions whose latest start edge has no end edge, in ledger order, per run and session. */
function openStarts(omcRoot) {
    const open = new Map();
    for (const row of readJsonLinesFile(join(omcRoot, 'state', 'runs', 'ledger.jsonl'))) {
        const entry = asObject(row);
        if (!entry || typeof entry.sessionId !== 'string' || !isSafeSessionId(entry.sessionId))
            continue;
        if (typeof entry.run !== 'string' || !/^[a-z][a-z0-9-]*$/.test(entry.run))
            continue;
        const key = `${entry.run}\0${entry.sessionId}`;
        if (entry.event === 'start')
            open.set(key, { sessionId: entry.sessionId, run: entry.run });
        else if (entry.event === 'end')
            open.delete(key);
    }
    return [...open.values()];
}
/** The mode state of the session for this run is still active. A mode switched off by a direct write leaves no end edge. */
function modeStillActive(omcRoot, open) {
    try {
        const state = asObject(JSON.parse(readFileSync(join(sessionDir(omcRoot, open.sessionId), `${open.run}-state.json`), 'utf8')));
        return state?.active === true;
    }
    catch {
        return false;
    }
}
function lastTranscriptRow(path) {
    if (!path || !existsSync(path))
        return undefined;
    try {
        const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim().length > 0);
        if (lines.length === 0)
            return undefined;
        return asObject(JSON.parse(lines[lines.length - 1]));
    }
    catch {
        return undefined;
    }
}
/** A user row that carries no tool result: the prompt got no answer. */
function isUnansweredPrompt(row) {
    const message = asObject(row.message);
    if (row.type !== 'user' && message?.role !== 'user')
        return false;
    const content = message?.content;
    return !(Array.isArray(content) && content.some((part) => asObject(part)?.type === 'tool_result'));
}
function classify(transcriptPath) {
    const last = lastTranscriptRow(transcriptPath);
    if (!last)
        return 'degraded_history';
    return isUnansweredPrompt(last) ? 'interrupted_prompt' : 'interrupted_turn';
}
/** Names of the session directories of a state root; none when the root has no sessions. */
function sessionDirNames(omcRoot) {
    try {
        return readdirSync(join(omcRoot, 'state', 'sessions')).filter((name) => isSafeSessionId(name));
    }
    catch {
        return [];
    }
}
/**
 * The sessions of one state root that may be interrupted: an active mode with an open start edge, or a started turn that no Stop
 * ended. A session whose last turn ended and that has no active mode has neither, so it is never listed.
 */
function openSessions(omcRoot) {
    const sessions = new Set();
    for (const open of openStarts(omcRoot))
        if (modeStillActive(omcRoot, open))
            sessions.add(open.sessionId);
    for (const sessionId of sessionDirNames(omcRoot))
        if (readTurnState(omcRoot, sessionId) === 'started')
            sessions.add(sessionId);
    return [...sessions];
}
/** Sessions with an open start or turn and a recovery record, in index order, that are not known to be running. */
function judgeSessions(options) {
    const globalRoot = options.globalRoot ?? globalStateRoot();
    const lookup = options.processInfo ?? processInfo;
    // A session whose host is gone is judged once. A session whose host cannot be read stays open: a later state root may still
    // show its host gone. A state root the index lists again is read once.
    const gone = new Set();
    const readRoots = new Set();
    const judged = [];
    for (const row of readJsonLinesFile(recoverIndexPath(globalRoot))) {
        const project = asObject(row);
        const projectRoot = project?.projectRoot;
        const omcRoot = project?.omcRoot;
        if (typeof projectRoot !== 'string' || typeof omcRoot !== 'string' || readRoots.has(omcRoot))
            continue;
        readRoots.add(omcRoot);
        for (const sessionId of openSessions(omcRoot)) {
            if (gone.has(sessionId))
                continue;
            const record = readRecoverRecord(omcRoot, sessionId);
            if (!record)
                continue;
            const alive = hostAlive(record, lookup);
            if (alive === true)
                continue;
            if (alive === false)
                gone.add(sessionId);
            judged.push({ sessionId, record, projectRoot, omcRoot, alive });
        }
    }
    return judged;
}
/**
 * A record whose host is unknown this time: it names a host pid and start (the read can fail now), or SessionStart could not read
 * the host when it wrote the record. Unknown is not absent: such a session is neither listed as interrupted nor resumed.
 */
function hostUnknown(record) {
    return (typeof record.hostPid === 'number' && typeof record.hostStart === 'string') || record.hostUnreadable === true;
}
/**
 * The record names a boot time that differs from this one by more than the tolerance: the machine restarted after the session started.
 * A clock step of that size reads the same way; docs/RECOVER.md states the limit.
 */
function restartedSince(record, bootTime) {
    return typeof record.bootTime === 'number' && Math.abs(bootTime - record.bootTime) > BOOT_CHANGE_TOLERANCE_SECONDS;
}
function candidateOf(session, bootTime) {
    const { record } = session;
    const transcriptPath = typeof record.transcript_path === 'string' ? record.transcript_path : undefined;
    const restarted = restartedSince(record, bootTime);
    return {
        sessionId: session.sessionId,
        kind: classify(transcriptPath),
        reason: restarted ? 'boot-changed' : 'host-exited',
        projectRoot: session.projectRoot,
        omcRoot: session.omcRoot,
        cwd: typeof record.cwd === 'string' ? record.cwd : session.projectRoot,
        transcriptPath,
        permissionMode: typeof record.permission_mode === 'string' ? record.permission_mode : null,
        pluginRoot: typeof record.pluginRoot === 'string' ? record.pluginRoot : null,
        configDir: typeof record.configDir === 'string' ? record.configDir : null,
    };
}
/**
 * Interrupted sessions (a gone host) and unknown ones (a host that cannot be read this time). A host of another machine or pid
 * namespace is not judged, so it is neither. A session that is unknown in one place and gone in another is only a candidate.
 */
export function scanSessions(options = {}) {
    const bootTime = options.bootTime ?? bootTimeNow();
    const candidates = [];
    const unknown = [];
    for (const session of judgeSessions(options)) {
        // A session is listed once, even when more than one state root holds it with a gone host.
        if (candidates.some((candidate) => candidate.sessionId === session.sessionId))
            continue;
        // A host that could not be read is unknown, unless the machine restarted since: the restart ended that host too.
        const lostAcrossRestart = session.record.hostUnreadable === true && restartedSince(session.record, bootTime) && !foreignHost(session.record);
        if (session.alive === false || lostAcrossRestart) {
            candidates.push(candidateOf(session, bootTime));
        }
        else if (hostUnknown(session.record) && !foreignHost(session.record) && !unknown.some((u) => u.sessionId === session.sessionId)) {
            unknown.push({
                sessionId: session.sessionId,
                projectRoot: session.projectRoot,
                cwd: typeof session.record.cwd === 'string' ? session.record.cwd : session.projectRoot,
            });
        }
    }
    return { candidates, unknown: unknown.filter((u) => !candidates.some((c) => c.sessionId === u.sessionId)) };
}
export function scanRecoverableSessions(options = {}) {
    return scanSessions(options).candidates;
}
