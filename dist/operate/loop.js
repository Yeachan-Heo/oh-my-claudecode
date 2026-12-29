/**
 * The operate loop: send the goal once, then observe the pane, classify it, repair what is stuck and, when the
 * session says it is done, let the finalize gate decide. Every repair is counted against a budget per class and
 * in total. A send that the pane did not take is not counted. One loop at a time drives a pane: a lock file names it.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDaemonRunning } from '../features/rate-limit-wait/daemon.js';
import { analyzePaneContent, capturePaneContent, isPaneAlive, paneLiveness, paneProviderIdentity, providerRunningInPane, sendResumeSequence, sendToPaneOutcome, } from '../features/rate-limit-wait/tmux-detector.js';
import { classifyPane, observePane } from '../team/pane-readiness.js';
import { classify, hasLiveLimitMenu, screenAsksForInput, screenShowsMenu } from './classify.js';
import { currentBootId, isOperateStopRequested, operateLoopLive, operateStateDir, readOperateState, saveOperateState, } from './state.js';
import { defaultTmuxSocket, panePid, respawnPane, verifySessionLink } from './session-link.js';
import { buildRestartReceipt, writeRestartReceipt } from './receipt.js';
import { readTranscriptSnapshot } from './transcript.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { evaluateFinalize } from '../../scripts/lib/finalize-verdict.mjs';
export const DEFAULT_POLL_MS = 30_000;
/**
 * How long a delivered resume sequence counts. A limit screen that is still shown after this long gets the sequence
 * again. The record stays when the screen goes: a limit back within this time is not answered again.
 */
export const RESUME_RETRY_MS = 10 * 60_000;
/**
 * Fixed repair texts. They carry no mode keyword: the pane receives them as a prompt, and the keyword detector
 * would otherwise activate a mode from them.
 */
export const REPAIR_PROMPTS = {
    stalled: 'Continue the goal from where you stopped. Check what is left and finish it.',
    api_error: 'The last request failed. Retry the step you were on, then continue the goal.',
    // A command is typed alone: inside a sentence the model reads /compact as text and the context stays full.
    context_full: '/compact',
    pane_dead: 'The session was restarted. Continue the goal from where it stopped.',
};
const realClock = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
/** A prompt on one line: pane input is typed line by line. */
function singleLine(text) {
    return text.replace(/\s*\r?\n\s*/g, ' ').trim();
}
export function startPrompt(goal) {
    return singleLine(`Goal: ${goal}. Work on it until it is done, then say so.`);
}
/** The repair prompt for a completion the gate did not accept. It names every reason, and the receipts still missing. */
export function finalizeRepairPrompt(missing, reasons) {
    const parts = [];
    if (missing.length > 0)
        parts.push(`Missing finalize receipts: ${missing.join(', ')}.`);
    if (reasons.length > 0)
        parts.push(`Not verified yet: ${reasons.join('; ')}.`);
    if (parts.length === 0)
        parts.push('Not verified yet.');
    return singleLine(`The goal is not verified yet. ${parts.join(' ')} Run the missing checks with omc finalize run, fix what fails, then continue the goal.`);
}
function linkOf(state) {
    return {
        paneId: state.paneId,
        panePid: state.panePid,
        tmuxSocket: state.tmuxSocket,
        sessionId: state.sessionId,
        transcriptPath: state.transcriptPath,
    };
}
/** The tmux server socket of the run's pane, undefined for the default server. */
function socketOf(state) {
    return state.tmuxSocket ?? undefined;
}
/**
 * Checks the link before a key is sent: the marker still names the session, the pane pid is the saved one (unless
 * `checkPid` is false), claude still runs in the pane, and the program in the foreground is the one the run recorded.
 * A pane that shows its shell would take the text as shell commands. Returns the reason to stop, or null when the send
 * may go ahead.
 */
function sendProblem(state, omcRoot, options = {}) {
    const check = verifySessionLink(omcRoot, linkOf(state), options);
    if (!check.ok)
        return check.reason;
    const running = providerRunningInPane(state.paneId, socketOf(state));
    if (running !== true) {
        return running === false
            ? `claude is not running in pane ${state.paneId}: the pane shows its shell`
            : `cannot tell whether claude is running in pane ${state.paneId}`;
    }
    // The identity is recorded the first time claude runs in the pane, never from a shell. Once recorded, another program in
    // the foreground (claude exited, vim or ssh started) is not the session the run drives, even though it is not the shell.
    // The caller saves the state after a send.
    const identity = paneProviderIdentity(state.paneId, socketOf(state));
    if (state.paneIdentity === null) {
        if (identity !== null)
            state.paneIdentity = identity;
    }
    else if (identity === null) {
        return `cannot tell which program holds pane ${state.paneId}`;
    }
    else if (identity !== state.paneIdentity) {
        return `another program holds pane ${state.paneId} now, not the one the run started with`;
    }
    return null;
}
/**
 * One observation of the pane. The iteration's observation (track true) updates the change timers kept in the state. A control
 * read before a send (track false) changes no timer, so the quiet window keeps counting from the iteration's own observation.
 */
function observe(state, now, track = true) {
    const alive = isPaneAlive(state.paneId, socketOf(state));
    const content = alive ? capturePaneContent(state.paneId, 40, socketOf(state)) : '';
    const contentHash = createHash('sha256').update(content).digest('hex');
    const snapshot = readTranscriptSnapshot(state.transcriptPath);
    const transcriptKey = snapshot ? `${snapshot.size}:${snapshot.mtimeMs}` : null;
    if (track) {
        if (state.watch.contentHash !== contentHash) {
            state.watch.contentHash = contentHash;
            state.watch.contentSince = now;
        }
        if (state.watch.transcriptKey !== transcriptKey) {
            state.watch.transcriptKey = transcriptKey;
            state.watch.transcriptSince = now;
        }
    }
    return {
        paneAlive: alive,
        content,
        state: classifyPane(observePane(content, 'claude')),
        analysis: analyzePaneContent(content),
        paneUnchangedMs: now - state.watch.contentSince,
        transcriptUnchangedMs: snapshot ? now - state.watch.transcriptSince : null,
        lastEntry: snapshot?.lastEntry ?? 'none',
    };
}
const WAITING_FOR_ANSWER = 'the pane waits for an answer; answer it in the pane, then run omc operate resume';
/**
 * The lock that keeps one loop on a pane. It is named by the tmux server and the pane, so a second run on the same pane
 * (another run id, or the same run started twice) finds it taken.
 */
export function paneLockPath(omcRoot, state) {
    const key = createHash('sha256').update(`${state.tmuxSocket ?? ''}\n${state.paneId}`).digest('hex').slice(0, 32);
    return join(operateStateDir(omcRoot), `pane-${key}.lock`);
}
/** Whether the owner recorded in a lock file ("<pid> <boot id>") is a live loop of this boot. */
function lockOwnerLive(text) {
    const [pidText = '', bootId = ''] = text.trim().split(/\s+/);
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    const boot = currentBootId();
    if (bootId !== '' && boot !== null && bootId !== boot)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        // EPERM: the process exists but belongs to someone else, so it is still a live pid.
        return error.code === 'EPERM';
    }
}
/**
 * Takes the pane for this loop. The file is created exclusively, so two loops cannot both take it. A lock whose owner is
 * gone is taken over; a live owner, or a lock still being written (empty), refuses.
 */
function takePaneLock(omcRoot, state) {
    const file = paneLockPath(omcRoot, state);
    mkdirSync(dirname(file), { recursive: true });
    const owner = `${process.pid} ${currentBootId() ?? ''}\n`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            writeFileSync(file, owner, { flag: 'wx', mode: 0o600 });
            return true;
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
        }
        let holder = '';
        try {
            holder = readFileSync(file, 'utf-8');
        }
        catch {
            // The holder released the lock between the two calls: the next attempt takes it.
            continue;
        }
        if (holder.trim() === '' || lockOwnerLive(holder))
            return false;
        rmSync(file, { force: true });
    }
    return false;
}
/**
 * Runs the loop until a terminal status, a status that waits for the owner, or the end of the observation window.
 * Persists the state after every step. Resuming a state that has its start prompt sent does not send it again.
 * A pane another loop drives is not touched: the returned state says so. The refusal is stored for this run, so a run
 * that was left as running without a loop pid (a new `start`) reads as blocked; a stored state that a live loop of its own
 * drives is not overwritten.
 */
export async function runOperate(initial, options) {
    if (!takePaneLock(options.omcRoot, initial)) {
        const refused = {
            ...initial,
            status: 'blocked',
            reason: `another loop already drives pane ${initial.paneId}`,
            loopPid: null,
            loopBootId: null,
        };
        const stored = readOperateState(options.omcRoot, initial.id);
        if (stored === null || !operateLoopLive(stored))
            saveOperateState(options.omcRoot, refused);
        return refused;
    }
    try {
        return await driveOperate(initial, options);
    }
    finally {
        rmSync(paneLockPath(options.omcRoot, initial), { force: true });
    }
}
async function driveOperate(initial, options) {
    const clock = options.clock ?? realClock;
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    const state = initial;
    const finish = (status, reason = null) => {
        state.status = status;
        state.reason = reason;
        state.loopPid = null;
        state.loopBootId = null;
        saveOperateState(options.omcRoot, state);
        return state;
    };
    state.status = 'running';
    state.reason = null;
    // The pid of this loop is recorded, so `omc operate resume` and `status` can tell that the run is driven.
    state.loopPid = process.pid;
    state.loopBootId = currentBootId();
    // A restart of a dead pane takes the place of the start prompt: the restarted session continues the goal from the
    // repair prompt, and nothing is typed into a pane that shows no session.
    const restartsDeadPane = state.restart && !state.promptSent && paneLiveness(state.paneId, socketOf(state)) === 'dead';
    if (!state.promptSent && !restartsDeadPane) {
        const problem = sendProblem(state, options.omcRoot);
        if (problem !== null)
            return finish('blocked', problem);
        // The goal is typed into the pane, so it must not reach a window that waits for an answer or a limit: a key there
        // would answer it. No quiet window has passed at the start, so the question and trust checks read the screen now.
        // The observation changes no key and sends nothing.
        const observation = observe(state, clock.now());
        const waiting = classify(observation);
        if (waiting === 'awaiting_input' || screenAsksForInput(observation)) {
            return finish('awaiting_input', WAITING_FOR_ANSWER);
        }
        if (waiting === 'rate_limited') {
            return finish('blocked', 'the pane shows a limit; the start prompt was not typed in. Run omc operate resume after the limit resets');
        }
        const outcome = sendToPaneOutcome(state.paneId, startPrompt(state.goal), true, socketOf(state));
        state.lastSend = outcome;
        state.promptSent = outcome !== 'not_attempted';
        if (outcome !== 'delivered')
            return finish('blocked', `the start prompt was ${outcome}`);
    }
    for (;;) {
        if (isOperateStopRequested(options.omcRoot, state.id)) {
            return finish('stopped', 'stop requested');
        }
        if (state.iteration >= state.maxIterations) {
            return finish('window_closed', 'the observation window ended without a completion signal; resume to continue');
        }
        state.iteration += 1;
        const observation = observe(state, clock.now());
        let cls = classify(observation);
        // With --restart, a claude that exited normally leaves its shell in the pane (path A keeps it, and pane_dead stays 0):
        // a pane that shows its shell with nothing in the foreground is a dead session for the restart.
        if (cls !== 'working' && state.restart && providerRunningInPane(state.paneId, socketOf(state)) === false)
            cls = 'pane_dead';
        state.lastClass = cls;
        saveOperateState(options.omcRoot, state);
        if (cls === 'working') {
            await clock.sleep(pollMs);
            continue;
        }
        // A quiet pane with no transcript read: nothing tells the end of a turn, and a repair would go to a finished session.
        if (cls === 'stalled' && observation.transcriptUnchangedMs === null) {
            return finish('blocked', `no transcript for session ${state.sessionId}: the loop cannot tell when its turn ends`);
        }
        if (cls === 'rate_limited') {
            // Only a live menu takes the key 1. Without one the limit is waited out, and no key goes into the pane.
            // The key 1 goes only into a live limit menu that is still on the screen now.
            if (hasLiveLimitMenu(observe(state, clock.now()))) {
                const problem = sendProblem(state, options.omcRoot);
                if (problem !== null)
                    return finish('blocked', problem);
                // The rate-limit daemon of `omc wait` resumes the panes of the default tmux server. Other servers are the loop's own.
                if (state.tmuxSocket === defaultTmuxSocket() && isDaemonRunning()) {
                    state.resumedBy = 'daemon';
                }
                else if (state.resumeSentAt === null || clock.now() - state.resumeSentAt >= RESUME_RETRY_MS) {
                    // Only a delivered sequence is remembered. A failed one is sent again at the next observation.
                    if (sendResumeSequence(state.paneId, socketOf(state))) {
                        state.resumeSentAt = clock.now();
                        state.resumedBy = 'operate';
                    }
                }
            }
            saveOperateState(options.omcRoot, state);
            await clock.sleep(pollMs);
            continue;
        }
        if (cls === 'awaiting_input') {
            return finish('awaiting_input', WAITING_FOR_ANSWER);
        }
        if (cls === 'pane_dead') {
            // isPaneAlive reports a tmux error as a dead pane. Only an explicit answer confirms a death: tmux says the pane's process
            // exited (#{pane_dead}), or the pane shows its shell with nothing in the foreground. A tmux error is not known yet, so
            // the observation goes on.
            const confirmedDead = paneLiveness(state.paneId, socketOf(state)) === 'dead' || providerRunningInPane(state.paneId, socketOf(state)) === false;
            if (!confirmedDead) {
                await clock.sleep(pollMs);
                continue;
            }
            if (!state.restart)
                return finish('pane_dead', 'the pane has exited; start again with --restart to resume it');
            const used = state.repairs.byClass.pane_dead ?? 0;
            if (used >= state.maxRepairsPerClass || state.repairs.total >= state.maxRepairs) {
                return finish('budget_exhausted', `restarts of the pane: ${used} of ${state.maxRepairsPerClass}; in total: ${state.repairs.total} of ${state.maxRepairs}`);
            }
            // The marker may be gone: SessionEnd removes it when claude exits normally. A marker that names another session still stops the restart.
            const check = verifySessionLink(options.omcRoot, linkOf(state), { checkPid: false, allowRemovedMarker: true });
            if (!check.ok)
                return finish('blocked', check.reason);
            // The receipt comes first: a restart replaces the process, and nothing is restarted without a receipt that reads back.
            const restartReceipt = buildRestartReceipt(state, options.cwd);
            if (restartReceipt.transcriptTailSha256 === null) {
                return finish('blocked', 'the transcript cannot be read, so the restart receipt would prove nothing; nothing is restarted');
            }
            const receipt = writeRestartReceipt(options.omcRoot, restartReceipt);
            if (!receipt.ok)
                return finish('blocked', receipt.reason);
            try {
                respawnPane(state.paneId, state.sessionId, state.tmuxSocket);
            }
            catch (error) {
                return finish('blocked', `the pane could not be restarted: ${error instanceof Error ? error.message : String(error)}`);
            }
            state.panePid = panePid(state.paneId, state.tmuxSocket) ?? state.panePid;
            // The restarted claude records its identity at the continuation's send, once it runs in the pane.
            state.paneIdentity = null;
            // A run whose goal never reached the pane gives its goal to the restarted session, not a repair for a goal it never got.
            const startsGoal = !state.promptSent;
            state.repairs.total += 1;
            state.repairs.byClass.pane_dead = used + 1;
            saveOperateState(options.omcRoot, state);
            // Give the resumed session time to draw its prompt before the continuation is typed in.
            await clock.sleep(pollMs);
            // Reads the pane again right before the continuation is typed in. A menu on that screen waits for an answer whatever its
            // question says, and a respawned claude draws a new screen, so the earlier observation may be gone. The read is a control
            // read: it must not start the quiet window of the restarted pane, or the next iteration would repair a pane that just got its continuation.
            const observed = observe(state, clock.now(), false);
            if (screenShowsMenu(observed))
                return finish('awaiting_input', WAITING_FOR_ANSWER);
            // A live limit menu gets the limit's own handling, never the continuation typed into it. A goal that never reached the
            // restarted pane stops here as blocked instead: the limit's handling would not type it, and the resume sends it.
            if (hasLiveLimitMenu(observed)) {
                if (startsGoal)
                    return finish('blocked', 'the goal did not reach the restarted pane and a limit menu is up; resume sends the goal');
                continue;
            }
            // The continuation is a send like any other. The pid saved before the respawn is stale by construction, and tmux may
            // not report a dead pane by pid, so the marker and the claude check decide here, as for the restart itself.
            const continuationProblem = sendProblem(state, options.omcRoot, { checkPid: false });
            if (continuationProblem !== null)
                return finish('blocked', continuationProblem);
            const sent = sendToPaneOutcome(state.paneId, startsGoal ? startPrompt(state.goal) : REPAIR_PROMPTS.pane_dead, true, socketOf(state));
            state.lastSend = sent;
            // A goal that never reached the restarted pane stays unsent, so the blocked run gives it to the resume.
            if (startsGoal && sent === 'not_attempted')
                return finish('blocked', 'the goal did not reach the restarted pane; resume sends it');
            // The goal is marked sent only once it reached the pane. A send that may be partly typed counts as sent, so it is not typed again.
            if (startsGoal && sent !== 'not_attempted')
                state.promptSent = true;
            if (sent === 'unconfirmed')
                return finish('blocked', 'the continuation prompt may be partly typed into the pane; check the pane');
            saveOperateState(options.omcRoot, state);
            await clock.sleep(pollMs);
            continue;
        }
        let text;
        if (cls === 'completed') {
            if (state.noFinalize)
                return finish('completed_unverified', 'finalize was skipped with --no-finalize');
            const verdict = evaluateFinalize(options.cwd, { omcRoot: options.omcRoot, config: options.finalizeConfig, network: true });
            if (verdict.verdict === 'COMPLETE')
                return finish('complete');
            if (verdict.verdict === 'OWNER_CONFIRMATION_REQUIRED') {
                return finish('owner_confirmation_required', verdict.reasons.join('; '));
            }
            if (verdict.verdict === 'NOT_CONFIGURED') {
                return finish('blocked', 'no finalize commands are configured; run omc finalize init');
            }
            text = finalizeRepairPrompt(verdict.missing, verdict.reasons);
        }
        else {
            text = REPAIR_PROMPTS[cls];
        }
        const used = state.repairs.byClass[cls] ?? 0;
        if (used >= state.maxRepairsPerClass || state.repairs.total >= state.maxRepairs) {
            return finish('budget_exhausted', `repairs for ${cls}: ${used} of ${state.maxRepairsPerClass}; in total: ${state.repairs.total} of ${state.maxRepairs}`);
        }
        const observed = observe(state, clock.now());
        if (screenShowsMenu(observed))
            return finish('awaiting_input', WAITING_FOR_ANSWER);
        // A live limit menu gets the limit's own handling, never the repair typed into it.
        if (hasLiveLimitMenu(observed))
            continue;
        const problem = sendProblem(state, options.omcRoot);
        if (problem !== null)
            return finish('blocked', problem);
        const outcome = sendToPaneOutcome(state.paneId, singleLine(text), true, socketOf(state));
        state.lastSend = outcome;
        if (outcome === 'unconfirmed') {
            return finish('blocked', 'the repair prompt may be partly typed into the pane; check the pane');
        }
        if (outcome === 'delivered') {
            state.repairs.total += 1;
            state.repairs.byClass[cls] = used + 1;
        }
        saveOperateState(options.omcRoot, state);
        await clock.sleep(pollMs);
    }
}
