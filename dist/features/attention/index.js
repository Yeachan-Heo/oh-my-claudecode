/**
 * Attention queue: the sessions that wait for a person, as the host lists them (`claude agents --json --all`), plus the
 * OMC items that wait for one (ultragoal goals to review, blocked mission workers) and the sessions a restart or a crash
 * interrupted (recovery records, see src/features/session-recovery). The HUD checks OMC_ATTENTION=1; the command does not.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { claudeInvocation } from '../../platform/claude-invocation.js';
import { DEFAULT_MISSION_BOARD_CONFIG, listMissionBoardSessionIds, mergeMissionBoardStates, readMissionBoardState, } from '../../hud/mission-board.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';
import { openAsks, openWishes, sharedProjectDir } from '../../../scripts/lib/wishlist.mjs';
import { globalStateRoot } from '../../../scripts/lib/session-recover.mjs';
import { scanRecoverableSessions } from '../session-recovery/scan.js';
import { listUltragoalPlanIds, readUltragoalPlan, ultragoalGoalsPath, } from '../../ultragoal/artifacts.js';
/** The host read gets this long; a host that takes longer is reported as `timeout`. */
export const HOST_READ_TIMEOUT_MS = 2000;
const HOST_MAX_BUFFER = 8 * 1024 * 1024;
/** The HUD starts at most one refresh of a directory's cache in this window. */
const ATTENTION_REFRESH_MS = 10_000;
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };
/** The host's `waitingFor` values and the item each one makes. */
const WAITING_FOR = new Map([
    ['permission prompt', { kind: 'permission', severity: 'high' }],
    ['sandbox request', { kind: 'permission', severity: 'high' }],
    ['input needed', { kind: 'question', severity: 'high' }],
    ['worker request', { kind: 'worker', severity: 'medium' }],
    ['dialog open', { kind: 'dialog', severity: 'low' }],
]);
/** A waiting or blocked session that gives no known `waitingFor`. */
const BLOCKED = { kind: 'blocked', severity: 'medium' };
function text(value) {
    return typeof value === 'string' && value.trim() !== '' ? value : null;
}
/** An ISO time from a number of milliseconds or from a date string; null when the value is neither. */
function isoOf(value) {
    const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
    const date = new Date(time);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
/** The rows of the host's output: a top-level array, or an object with an `agents` or a `sessions` array. */
function rowsOf(data) {
    let list = data;
    if (!Array.isArray(data)) {
        if (data === null || typeof data !== 'object')
            return null;
        const { agents, sessions } = data;
        list = Array.isArray(agents) ? agents : sessions;
    }
    if (!Array.isArray(list))
        return null;
    return list.filter((row) => row !== null && typeof row === 'object');
}
/** The host command, launched the way the repo launches claude on this platform (through cmd.exe on Windows). */
export function hostInvocation(platform = process.platform) {
    return claudeInvocation(['agents', '--json', '--all'], platform);
}
/**
 * Runs `claude agents --json --all` once. A command that runs past the limit is killed and reported as `timeout`; a
 * missing command, a non-zero exit or an unknown output is `unavailable`.
 */
function readHost(env) {
    const invocation = hostInvocation();
    return new Promise((resolveRead) => {
        execFile(invocation.command, invocation.args, {
            env,
            timeout: HOST_READ_TIMEOUT_MS,
            maxBuffer: HOST_MAX_BUFFER,
            windowsHide: true,
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        }, (error, stdout) => {
            if (error) {
                const overflow = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
                resolveRead({ host: error.killed && !overflow ? 'timeout' : 'unavailable', rows: [] });
                return;
            }
            let rows;
            try {
                rows = rowsOf(JSON.parse(stdout));
            }
            catch {
                rows = null;
            }
            resolveRead(rows ? { host: 'ok', rows } : { host: 'unavailable', rows: [] });
        });
    });
}
/** The realpath of the git common directory of `directory` (shared by all its worktrees), else the directory itself. */
export function locationOf(directory) {
    const absolute = resolve(directory);
    try {
        const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
            cwd: absolute,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: HOST_READ_TIMEOUT_MS,
            windowsHide: true,
        }).trim();
        return realpathSync(resolve(absolute, common));
    }
    catch {
        try {
            return realpathSync(absolute);
        }
        catch {
            return absolute;
        }
    }
}
const ANSWER_IN_TERMINAL = 'answer in the session terminal';
/** The host's `waitingFor` values a text reply can answer. Consent, dialogs and unknown waits are answered in the terminal. */
const REPLYABLE_WAITS = new Set(['input needed', 'worker request']);
/** The session id of a host row: the full id, else the short one. */
function rowSessionId(row) {
    return text(row.sessionId) ?? text(row.id);
}
/** Whether a text reply may go to this row: a row that waits must wait for one of REPLYABLE_WAITS. */
function replyable(row) {
    if (row.status !== 'waiting' && row.state !== 'blocked')
        return true;
    const waitingFor = text(row.waitingFor);
    return waitingFor !== null && REPLYABLE_WAITS.has(waitingFor);
}
/** A reply when a panel takes it; else `claude attach` with the short id of a background session. */
function actionFor(sessionId, row, hasPanel) {
    if (sessionId === null)
        return ANSWER_IN_TERMINAL;
    if (replyable(row) && hasPanel(sessionId))
        return `omc attention reply ${sessionId} <text>`;
    const shortId = text(row.id);
    return row.kind === 'background' && shortId !== null ? `claude attach ${shortId}` : ANSWER_IN_TERMINAL;
}
/**
 * Reads the host now for one session. A session that waits for anything a reply cannot answer (consent above all) is
 * refused, a session the host does not list is refused, and every session is refused while the host does not answer.
 */
export async function sessionHostState(sessionId, env) {
    const { host, rows } = await readHost(env);
    const row = rows.find((candidate) => rowSessionId(candidate) === sessionId);
    const attachId = row !== undefined && row.kind === 'background' ? text(row.id) : null;
    let refusal = null;
    if (host !== 'ok') {
        refusal = `the host did not answer (host: ${host}), so the state of session ${sessionId} is unknown`;
    }
    else if (row === undefined) {
        refusal = `the host does not list session ${sessionId}`;
    }
    else if (!replyable(row)) {
        refusal = `session ${sessionId} waits for ${text(row.waitingFor) ?? 'a decision'}, which a reply cannot answer`;
    }
    return { host, attachId, refusal };
}
function hostItem(row, location, hasPanel) {
    if (row.status !== 'waiting' && row.state !== 'blocked')
        return null;
    const waitingFor = text(row.waitingFor);
    const { kind, severity } = (waitingFor === null ? undefined : WAITING_FOR.get(waitingFor)) ?? BLOCKED;
    const sessionId = rowSessionId(row);
    return {
        source: 'host',
        kind,
        severity,
        waiting_on: 'user',
        session_id: sessionId,
        location,
        started_at: isoOf(row.startedAt),
        summary: text(row.name) ?? '',
        recommended_action: actionFor(sessionId, row, hasPanel),
        operator_question: null,
    };
}
/** Ultragoal goals that wait for a review decision: `review_blocked`, or `failed`. */
async function ultragoalItems(cwd, location) {
    const planIds = await listUltragoalPlanIds(cwd);
    if (existsSync(ultragoalGoalsPath(cwd)))
        planIds.push(undefined);
    const items = [];
    for (const planId of planIds) {
        let plan;
        try {
            plan = await readUltragoalPlan(cwd, planId);
        }
        catch {
            continue;
        }
        for (const goal of plan.goals) {
            if (goal.status !== 'review_blocked' && goal.status !== 'failed')
                continue;
            items.push({
                source: 'ultragoal',
                kind: 'decision',
                severity: 'medium',
                waiting_on: 'user',
                session_id: null,
                location,
                started_at: isoOf(goal.reviewBlockedAt ?? goal.failedAt ?? goal.updatedAt),
                summary: goal.title,
                recommended_action: 'omc ultragoal status',
                operator_question: text(goal.failureReason),
            });
        }
    }
    return items;
}
/**
 * Missions whose state is blocked, each mapped to the session it belongs to. While the host answers, a mission is listed
 * only if the host lists its session: a session that has ended drops out of the queue. While the host does not answer,
 * the blocked missions stay listed, with a note that the liveness of their session was not checked.
 */
function missionItems(cwd, location, host, hasPanel) {
    const owners = new Map();
    const states = [];
    for (const sessionId of listMissionBoardSessionIds(cwd)) {
        const state = readMissionBoardState(cwd, sessionId);
        if (!state)
            continue;
        states.push(state);
        for (const mission of state.missions)
            owners.set(mission.id, sessionId);
    }
    const rows = new Map();
    for (const row of host.rows) {
        const sessionId = rowSessionId(row);
        if (sessionId !== null)
            rows.set(sessionId, row);
    }
    // The merge keeps only maxMissions missions, so it must not cut before the blocked ones are picked out.
    const merged = mergeMissionBoardStates(states, { ...DEFAULT_MISSION_BOARD_CONFIG, maxMissions: Number.MAX_SAFE_INTEGER });
    return merged.missions.flatMap((mission) => {
        const sessionId = owners.get(mission.id) ?? null;
        if (mission.status !== 'blocked' || sessionId === null)
            return [];
        const row = rows.get(sessionId);
        const unchecked = host.host !== 'ok';
        if (!unchecked && row === undefined)
            return [];
        return [
            {
                source: 'mission',
                kind: 'worker-blocked',
                severity: 'medium',
                waiting_on: 'user',
                session_id: sessionId,
                location,
                started_at: isoOf(mission.updatedAt),
                summary: unchecked ? `${mission.name} (session liveness not checked: host ${host.host})` : mission.name,
                recommended_action: unchecked || row === undefined ? ANSWER_IN_TERMINAL : actionFor(sessionId, row, hasPanel),
                operator_question: null,
            },
        ];
    });
}
const INTERRUPTED_WHAT = {
    interrupted_turn: 'a turn was running',
    interrupted_prompt: 'a prompt got no answer',
    degraded_history: 'the transcript is unreadable',
};
function interruptedSummary(candidate) {
    const why = candidate.reason === 'boot-changed' ? 'the machine restarted' : 'the claude host exited';
    return `${INTERRUPTED_WHAT[candidate.kind]}; ${why}`;
}
/**
 * Sessions a restart or a crash interrupted: the recovery scan lists them only with proof that they stopped (a started turn
 * and a claude host that is gone). Recovery records exist only while OMC_RECOVER=1. A scan that fails adds no items.
 */
function recoverItems(env) {
    let candidates;
    try {
        candidates = scanRecoverableSessions({ globalRoot: globalStateRoot(env) });
    }
    catch {
        return [];
    }
    return candidates.map((candidate) => ({
        source: 'recover',
        kind: 'interrupted',
        severity: 'medium',
        waiting_on: 'user',
        session_id: candidate.sessionId,
        location: locationOf(candidate.cwd),
        started_at: null,
        summary: interruptedSummary(candidate),
        recommended_action: 'omc recover',
        operator_question: null,
    }));
}
function compareTimes(a, b) {
    if (a === b)
        return 0;
    if (a === null)
        return 1;
    if (b === null)
        return -1;
    return Date.parse(a) - Date.parse(b);
}
function compareItems(a, b) {
    const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    return bySeverity !== 0 ? bySeverity : compareTimes(a.started_at, b.started_at);
}
/**
 * Collects the attention queue: one host read, one read of each OMC source and of the recovery records, sorted by severity
 * and then by start time.
 * Without `all`, only the items of the location of `cwd` are kept. A host that fails is reported in `host`; the OMC
 * items are listed either way. The open wishes and the open questions of the agents (`asks`) of the project come when
 * OMC_WISHLIST=1; they do not touch the queue.
 */
export async function collectAttention(options) {
    const cwd = resolve(options.cwd);
    const env = options.env ?? process.env;
    const hasPanel = options.hasPanel ?? (() => false);
    const here = locationOf(cwd);
    const [host, ultragoal] = await Promise.all([readHost(env), ultragoalItems(cwd, here)]);
    const locations = new Map();
    const hostItems = [];
    for (const row of host.rows) {
        const rowCwd = text(row.cwd);
        let location = null;
        if (rowCwd !== null) {
            location = locations.get(rowCwd) ?? locationOf(rowCwd);
            locations.set(rowCwd, location);
        }
        const entry = hostItem(row, location, hasPanel);
        if (entry)
            hostItems.push(entry);
    }
    const items = [...hostItems, ...ultragoal, ...missionItems(cwd, here, host, hasPanel), ...recoverItems(env)]
        .filter((entry) => options.all === true || entry.location === here)
        .sort(compareItems);
    let wishes = [];
    let asks = [];
    if (env.OMC_WISHLIST === '1') {
        try {
            // the omc root of the project, not of the subdirectory `cwd` (same root as `omc wish`)
            const worktreeRoot = (env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd)) ?? cwd;
            wishes = openWishes(getOmcRoot(worktreeRoot, env));
            // the questions live under the shared root of the repository, not under the worktree's own
            asks = openAsks(getOmcRoot(sharedProjectDir(cwd), env));
        }
        catch {
            // an unreadable wish or ask file adds nothing; the queue stays as collected
        }
    }
    return { host: host.host, items, wishes, asks };
}
/** One cache per directory (keyed by its realpath), so the HUD of a directory never shows the items of another one. */
export function attentionCachePath(cwd) {
    let real = resolve(cwd);
    try {
        real = realpathSync(real);
    }
    catch {
        // The directory is gone: its path is the key.
    }
    const key = createHash('sha256').update(real).digest('hex').slice(0, 16);
    return join(getGlobalOmcStateRoot(), `attention-cache-${key}.json`);
}
/**
 * Claims the refresh of the cache of `cwd` for one HUD refresh window. True when no claim was made in the last
 * ATTENTION_REFRESH_MS: each statusline render is a new process, so the claim is a stamp file next to the cache.
 */
export function claimAttentionRefresh(cwd) {
    const stamp = `${attentionCachePath(cwd)}.refresh`;
    try {
        // Date.now() is whole milliseconds; a stamp in the same millisecond must not read as a negative age.
        const age = Date.now() - Math.floor(statSync(stamp).mtimeMs);
        if (age >= 0 && age < ATTENTION_REFRESH_MS)
            return false;
    }
    catch {
        // No claim yet.
    }
    try {
        mkdirSync(dirname(stamp), { recursive: true, mode: 0o700 });
        writeFileSync(stamp, '', { mode: 0o600 });
    }
    catch {
        // An unwritable state root means no refresh, and the HUD keeps the cache it has.
        return false;
    }
    return true;
}
/** Writes the result for the HUD. The file is replaced in one rename, so a reader never sees a partial file. */
export function writeAttentionCache(result, cwd, now = new Date()) {
    const cache = {
        generatedAt: now.toISOString(),
        cwd,
        host: result.host,
        items: result.items,
        wishes: result.wishes,
        asks: result.asks,
    };
    const path = attentionCachePath(cwd);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(cache, null, 2), { mode: 0o600 });
    renameSync(temp, path);
    return cache;
}
export function readAttentionCache(cwd) {
    try {
        const parsed = JSON.parse(readFileSync(attentionCachePath(cwd), 'utf8'));
        const valid = typeof parsed.generatedAt === 'string' && Array.isArray(parsed.items);
        // a cache written before the wish section has no `wishes`: it reads as none
        return valid
            ? { ...parsed, wishes: Array.isArray(parsed.wishes) ? parsed.wishes : [], asks: Array.isArray(parsed.asks) ? parsed.asks : [] }
            : null;
    }
    catch {
        return null;
    }
}
/** A cache older than this is not shown: the HUD refreshes it at least once per ATTENTION_REFRESH_MS while it is on. */
const ATTENTION_CACHE_MAX_AGE_MS = 60_000;
/** The cache of `cwd` the HUD may show: none while OMC_ATTENTION is not 1, and none once the cache is stale. */
export function readAttentionForHud(env, cwd) {
    if (env.OMC_ATTENTION !== '1')
        return null;
    const cache = readAttentionCache(cwd);
    if (cache === null)
        return null;
    const generatedAt = Date.parse(cache.generatedAt);
    return Number.isFinite(generatedAt) && Date.now() - generatedAt <= ATTENTION_CACHE_MAX_AGE_MS ? cache : null;
}
