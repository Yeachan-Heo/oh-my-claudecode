import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FatalWatchError } from './types.js';
const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
const PR_LIMIT = 50;
const RUN_LIMIT = 30;
/** GitHub's search index and the clocks lag, so a pull request is fresh from this long before the previous poll started. */
const FRESHNESS_SLACK_MS = 10 * 60_000;
/** gh exits with 4 when it is not logged in. */
const GH_NOT_LOGGED_IN_EXIT = 4;
/** Webhook actions that change a pull request's state. Other actions (labeled, synchronize, edited) do not. */
const PR_STATE_ACTIONS = new Set(['opened', 'reopened', 'closed']);
/** The only fields the observer asks gh for; each one is printed by the gh release the watcher is tested with. */
const PR_FIELDS = 'number,state,title,createdAt,updatedAt,closedAt';
const RUN_FIELDS = 'databaseId,status,conclusion,startedAt';
/** Polling interval of the GitHub observer. */
export const GITHUB_POLL_MS = 60_000;
export function createGithubState() {
    return { started: false, prs: new Map(), runs: new Map(), open: new Set(), readAtMs: 0 };
}
/** Runs the gh CLI with fixed arguments; no shell, no token in the arguments. */
export async function runGh(args) {
    const { stdout } = await execFileAsync('gh', args, {
        encoding: 'utf8',
        timeout: GH_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
    });
    return stdout;
}
/** A run's state: its conclusion once it has completed, otherwise its status. */
export function runState(status, conclusion) {
    return status === 'completed' && conclusion ? conclusion : status;
}
function prEvent(repo, pr) {
    // A pull request can be closed, reopened and closed again. A closing carries its closing time and a
    // reopening its reopening time, so each transition has its own id.
    const marker = pr.state === 'OPEN' ? pr.reopenedAt : pr.closedAt;
    return {
        event: 'github-pr',
        eventId: `gh:${repo}:pr:${pr.number}:${pr.state}${marker ? `:${marker}` : ''}`,
        projectName: repo,
        detail: `#${pr.number} ${pr.title} ${pr.state}`,
    };
}
/** A run's id carries the start of its attempt: a re-run of a finished run has the same run id and a later start. */
function runEvent(repo, id, startedAt, state) {
    return {
        event: 'github-run',
        eventId: `gh:${repo}:run:${id}:started:${startedAt}:${state}`,
        projectName: repo,
        detail: `workflow run ${id} ${state}`,
    };
}
function parseList(text) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed))
        throw new Error('gh printed something other than a JSON list');
    return parsed;
}
function parseRun(text) {
    const parsed = JSON.parse(text);
    if (!isRecord(parsed))
        throw new Error('gh printed something other than a JSON object');
    return parsed;
}
function reasonOf(error) {
    const stderr = error.stderr;
    const text = typeof stderr === 'string' ? stderr : error instanceof Error ? error.message : String(error);
    return text.trim().split('\n')[0] || 'no output';
}
/** Only a missing gh binary and a missing login end the watcher; other failures are retried on the next poll. */
function isFatalGhError(error) {
    const code = error.code;
    return code === 'ENOENT' || code === GH_NOT_LOGGED_IN_EXIT;
}
/** Whether a GitHub timestamp is at or after `sinceMs`; an absent or unreadable time is not. */
function happenedSince(time, sinceMs) {
    if (!time)
        return false;
    const ms = Date.parse(time);
    return !Number.isNaN(ms) && ms >= sinceMs;
}
/** Records one run as seen now and reports it when its state or attempt start changed. */
async function noteRun(repo, id, run, state, baseline, emit, runsNow, openNow) {
    const startedAt = run.startedAt ?? '';
    const current = runState(run.status, run.conclusion);
    const key = `${startedAt}:${current}`;
    let stored = key;
    let undelivered = false;
    if (!baseline && state.runs.get(id) !== key) {
        const outcome = await emit(runEvent(repo, id, startedAt, current));
        // A run that nothing delivered keeps its stored state, so the next poll reports it again.
        if (outcome === 'undelivered') {
            stored = state.runs.get(id) ?? '';
            undelivered = true;
        }
    }
    runsNow.set(id, stored);
    // A run still in progress, or one whose end nothing delivered, stays open: it is read by id once it leaves the list.
    if (run.status !== 'completed' || undelivered)
        openNow.add(id);
}
/**
 * One poll of pull requests and workflow runs. The first successful poll is a
 * baseline. A later state change, or a new item, is reported with an id that
 * the webhook listener derives the same way.
 */
export async function observeGithub(repo, state, emit, ghExec = runGh) {
    const pollStartMs = Date.now();
    let prs;
    let runs;
    try {
        // Most recently updated first, so a PR merged long after its creation is still in the window.
        prs = parseList(await ghExec(['pr', 'list', '--repo', repo, '--state', 'all', '--search', 'sort:updated-desc', '--limit', String(PR_LIMIT), '--json', PR_FIELDS]));
        runs = parseList(await ghExec(['run', 'list', '--repo', repo, '--limit', String(RUN_LIMIT), '--json', RUN_FIELDS]));
    }
    catch (error) {
        if (isFatalGhError(error)) {
            throw new FatalWatchError(`gh is not available or not logged in for ${repo}: ${reasonOf(error)}`);
        }
        console.error(`[event-watch] github ${repo}: poll failed, retrying on the next poll: ${reasonOf(error)}`);
        return;
    }
    const baseline = !state.started;
    const sinceMs = Math.floor(state.readAtMs / 1000) * 1000 - FRESHNESS_SLACK_MS;
    const prsNow = new Map();
    for (const pr of prs) {
        const previous = state.prs.get(pr.number);
        // '' stands for a pull request first seen and not delivered; it is never a real state.
        const reopenedAt = previous !== undefined && previous !== '' && previous !== 'OPEN' && pr.state === 'OPEN' ? (pr.updatedAt ?? null) : null;
        // The search lists by update time, so an old pull request can come back into the window unchanged: one the
        // previous window did not hold is reported only for a transition within the slack before the previous poll.
        const transitionAt = pr.state === 'OPEN' ? pr.createdAt : pr.closedAt;
        const fresh = previous !== undefined || happenedSince(transitionAt, sinceMs);
        let stored = pr.state;
        if (!baseline && previous !== pr.state && fresh) {
            const outcome = await emit(prEvent(repo, { ...pr, reopenedAt }));
            // A transition that nothing delivered keeps the stored state, so the next poll reports it again.
            if (outcome === 'undelivered')
                stored = previous ?? '';
        }
        prsNow.set(pr.number, stored);
    }
    // A pull request that left the list keeps its stored state (one entry per number), so the slack cannot report it again when it comes back.
    for (const [number, stored] of state.prs) {
        if (!prsNow.has(number))
            prsNow.set(number, stored);
    }
    const runsNow = new Map();
    const openNow = new Set();
    for (const run of runs) {
        await noteRun(repo, run.databaseId, run, state, baseline, emit, runsNow, openNow);
    }
    for (const id of state.open) {
        if (runsNow.has(id))
            continue;
        try {
            const run = parseRun(await ghExec(['run', 'view', String(id), '--repo', repo, '--json', RUN_FIELDS]));
            await noteRun(repo, id, run, state, baseline, emit, runsNow, openNow);
        }
        catch (error) {
            if (isFatalGhError(error)) {
                throw new FatalWatchError(`gh is not available or not logged in for ${repo}: ${reasonOf(error)}`);
            }
            console.error(`[event-watch] github ${repo}: run ${id} read failed, retrying on the next poll: ${reasonOf(error)}`);
            runsNow.set(id, state.runs.get(id) ?? '');
            openNow.add(id);
        }
    }
    state.prs = prsNow;
    state.runs = runsNow;
    state.open = openNow;
    state.readAtMs = pollStartMs;
    state.started = true;
}
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/**
 * The event a GitHub webhook stands for, with the same id the polling observer
 * uses for that transition. Null for other webhook kinds, for pull request
 * actions that do not change the state, and for malformed bodies.
 */
export function githubWebhookEvent(eventName, body) {
    if (!isRecord(body) || !isRecord(body.repository) || typeof body.repository.full_name !== 'string')
        return null;
    const repo = body.repository.full_name;
    if (eventName === 'pull_request') {
        if (typeof body.action !== 'string' || !PR_STATE_ACTIONS.has(body.action))
            return null;
        const pr = body.pull_request;
        if (!isRecord(pr) || typeof pr.number !== 'number' || typeof pr.title !== 'string')
            return null;
        const state = pr.merged === true ? 'MERGED' : pr.state === 'closed' ? 'CLOSED' : 'OPEN';
        const closedAt = typeof pr.closed_at === 'string' ? pr.closed_at : null;
        const reopenedAt = body.action === 'reopened' && typeof pr.updated_at === 'string' ? pr.updated_at : null;
        return prEvent(repo, { number: pr.number, state, title: pr.title, closedAt, reopenedAt });
    }
    if (eventName === 'workflow_run') {
        const run = body.workflow_run;
        if (!isRecord(run) || typeof run.id !== 'number' || typeof run.status !== 'string')
            return null;
        const conclusion = typeof run.conclusion === 'string' ? run.conclusion : null;
        // run_started_at is the start of this attempt, the same time gh prints as startedAt.
        const startedAt = typeof run.run_started_at === 'string' ? run.run_started_at : '';
        return runEvent(repo, run.id, startedAt, runState(run.status, conclusion));
    }
    return null;
}
