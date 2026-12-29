// src/team/merge-orchestrator.ts
//
// Auto-merge / auto-rebase orchestrator for v2 team runtime.
//
// Responsibilities:
//   - Watch each registered worker branch HEAD (commit watcher).
//   - On observed SHA change: drive auto-merge from a dedicated "merger" worktree
//     on a detached HEAD (mutex-serialised, with pre-flight reset). The merge commit
//     then moves the leader branch through the leader's own worktree (`merge --ff-only`),
//     so the leader's files and index follow the ref.
//   - On clean merge: fan-out auto-rebase to every other registered worker, with
//     the M1 existing-rebase short-circuit, sentinel pause/resume, and M4 dirty
//     audit on resolution.
//   - Persist last-observed SHAs for diagnostics and reconcile live tips on restart.
//   - On stop: drain pending merges within drainTimeoutMs and emit a teardown
//     audit row + leader-inbox audit message for any worker we couldn't merge.
//
// Hardening flags wired in:
//   M1: existing rebase short-circuit (gitdir-aware).
//   M3: refuse main/master leader branch.
//   M4: dirty-tree audit on rebase resolution.
//   M5: v2 gate via default-on runtime-v2 flag semantics.
//   M6: persisted SHA state + restart recovery.
//
// All git invocations go through `execFileSync` (sync) so vitest can mock the
// node:child_process module via `vi.mock(...)` without spawning real processes.
//
// ## Plan divergences
//
// The implementation diverges from the original design plan in three places.
// These are intentional and known; flagged here so future readers don't try to
// "fix" them by aligning with the plan:
//
//   1. Events are written to a dedicated `orchestrator-events.jsonl` log under
//      `.omc/state/team/{team}/`, NOT to the shared `events.jsonl` used by the
//      rest of the runtime. This keeps orchestrator-internal state isolated and
//      avoids interleaving with worker/leader event streams that have different
//      consumers and retention rules.
//
//   2. The leader inbox is written on conflict (merge or rebase) and on
//      teardown (drain audit) only — NOT on every merge success. Successful
//      merges are recorded in `orchestrator-events.jsonl` and don't need to
//      page the leader. This keeps the leader inbox actionable instead of a
//      noisy log.
//
//   3. `extendLeaderBootstrapPrompt` produces a directive that is appended to
//      the leader inbox file at startup; it is NOT injected into a leader-pane
//      spawn prompt because v2 has no leader-pane prompt hook. The v2 leader
//      runs in the parent Claude Code session and discovers the inbox via the
//      file path that gets written into the leader inbox itself.
//
//   4. Sentinel forgeability: `.hook-paused` is a plain file in the worktree
//      root that any process inside the worktree can create or remove. This is
//      a deliberate trade-off — workers and the orchestrator both need
//      synchronous, lock-free coordination, and the worktree is already a
//      trust boundary owned by the worker process. A worker that forges or
//      deletes the sentinel is already inside the trust boundary.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWriteJson, ensureDirWithMode, validateResolvedPath } from './fs-utils.js';
import { safeRealpath } from '../lib/safe-realpath.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { teamOmcRoot } from './state-paths.js';
import { untrustedWorktreeGit, listTeamWorktrees, getWorktreePath, getBranchName } from './git-worktree.js';
import { checkMergeConflicts, mergeWorkerBranch, validateBranchName, configureHarnessMergeAttributes, removeHarnessMergeAttributes } from './merge-coordinator.js';
import { appendToInbox } from './worker-bootstrap.js';
import { appendToLeaderInbox, ensureLeaderInbox } from './leader-inbox.js';
import { formatMergeConflictForLeader, formatRebaseConflictForWorker, } from './conflict-mailbox.js';
import { isHookPaused, pauseHookViaSentinel, resumeHookViaSentinel, } from './worker-commit-cadence.js';
const liveServiceOwners = new Map();
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 10000;
// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------
function mergerWorktreePathFor(repoRoot, teamName) {
    return join(teamOmcRoot(repoRoot), 'team', sanitizeName(teamName), 'merger');
}
function persistedStatePath(repoRoot, teamName) {
    return join(teamOmcRoot(repoRoot), 'state', 'team', sanitizeName(teamName), 'auto-merge-state.json');
}
function teardownAuditPath(repoRoot, teamName) {
    return join(teamOmcRoot(repoRoot), 'state', 'team', sanitizeName(teamName), 'teardown-audit.jsonl');
}
function orchestratorEventLogPath(repoRoot, teamName) {
    return join(teamOmcRoot(repoRoot), 'state', 'team', sanitizeName(teamName), 'orchestrator-events.jsonl');
}
// ---------------------------------------------------------------------------
// Guards (M3, M5)
// ---------------------------------------------------------------------------
function assertLeaderBranchAllowed(leaderBranch) {
    const stripped = leaderBranch.replace(/^refs\/heads\//i, '').toLowerCase();
    if (stripped === 'main' || stripped === 'master') {
        throw new Error('auto-merge refuses main/master leader branch — use a feature branch');
    }
}
function assertRuntimeV2Gate() {
    if (!isRuntimeV2Enabled()) {
        throw new Error('auto-merge requires runtime v2 (OMC_RUNTIME_V2 is explicitly disabled).');
    }
}
async function appendEvent(repoRoot, teamName, event) {
    const path = orchestratorEventLogPath(repoRoot, teamName);
    await mkdir(dirname(path), { recursive: true });
    const full = {
        ts: new Date().toISOString(),
        team: teamName,
        ...event,
    };
    await appendFile(path, `${JSON.stringify(full)}\n`, 'utf-8');
}
// ---------------------------------------------------------------------------
// Mutex (chained-Promise serialisation)
// ---------------------------------------------------------------------------
function createMutex() {
    let lock = Promise.resolve();
    return (fn) => {
        const next = lock.then(fn, fn);
        // Swallow rejections in the chain so a failed merge doesn't poison the lock.
        lock = next.catch(() => undefined);
        return next;
    };
}
// ---------------------------------------------------------------------------
// Git helpers (all sync; mockable via vi.mock('node:child_process'))
// ---------------------------------------------------------------------------
function gitOutput(cwd, ...args) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
    }).trim();
}
function gitRevParseHead(repoRoot, branch) {
    const sha = gitOutput(repoRoot, 'rev-parse', `refs/heads/${branch}`);
    if (!sha)
        throw new Error(`Could not resolve branch ${branch}`);
    return sha;
}
function rebaseStateDir(worktreePath) {
    const gitDir = gitOutput(worktreePath, 'rev-parse', '--absolute-git-dir');
    if (!gitDir)
        throw new Error('Could not resolve worktree Git directory');
    const mergeDir = join(gitDir, 'rebase-merge');
    if (statSync(mergeDir, { throwIfNoEntry: false })?.isDirectory())
        return mergeDir;
    const applyDir = join(gitDir, 'rebase-apply');
    // git am uses the same directory with an applying marker.
    return statSync(join(applyDir, 'rebasing'), { throwIfNoEntry: false }) ? applyDir : undefined;
}
function isWorktreeRegistered(repoRoot, wtPath) {
    try {
        const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
            cwd: repoRoot,
            encoding: 'utf-8',
            stdio: 'pipe',
            windowsHide: true,
        });
        // git lists canonical paths; compare resolved paths so symlinked state dirs match.
        const wanted = safeRealpath(wtPath);
        for (const line of out.split('\n')) {
            if (line.startsWith('worktree ')) {
                if (safeRealpath(line.slice('worktree '.length).trim()) === wanted)
                    return true;
            }
        }
    }
    catch {
        // best-effort
    }
    return false;
}
// The merger never holds the leader branch. A branch checked out in two worktrees
// lets a merge move its ref without refreshing the leader's files and index, so
// the leader's next commit would revert the merged work. The merger stays on a
// detached HEAD; the merge commit reaches the leader through its own worktree.
function ensureMergerWorktree(repoRoot, mergerPath, leaderBranch) {
    ensureDirWithMode(dirname(mergerPath));
    if (existsSync(mergerPath) && isWorktreeRegistered(repoRoot, mergerPath)) {
        // A merger left on the leader branch by an older build would move that ref.
        // Detaching moves no ref.
        let attached = true;
        try {
            gitOutput(mergerPath, 'symbolic-ref', '--quiet', 'HEAD');
        }
        catch {
            attached = false; // detached HEAD: symbolic-ref --quiet exits 1
        }
        if (attached) {
            try {
                execFileSync('git', ['checkout', '--force', '--detach'], {
                    cwd: mergerPath,
                    stdio: 'pipe',
                    windowsHide: true,
                });
            }
            catch (err) {
                const stderr = String(err.stderr ?? '').trim();
                throw new Error(`Could not detach merger worktree ${mergerPath}: ${stderr || String(err)}`);
            }
        }
        return; // reuse
    }
    // --detach: the leader branch may already be checked out in the leader's worktree.
    execFileSync('git', ['worktree', 'add', '--force', '--detach', mergerPath, leaderBranch], {
        cwd: repoRoot,
        stdio: 'pipe',
        windowsHide: true,
    });
}
/** Merger checkouts, from this team or an older build's. They never take the leader's files. */
const MERGER_CHECKOUT = /[\\/]team[\\/][^\\/]+[\\/]merger$/;
function listCheckouts(repoRoot) {
    const checkouts = [];
    for (const line of gitOutput(repoRoot, 'worktree', 'list', '--porcelain').split('\n')) {
        if (line.startsWith('worktree ')) {
            checkouts.push({ path: line.slice('worktree '.length).trim() });
        }
        else if (line.startsWith('branch ') && checkouts.length > 0) {
            checkouts[checkouts.length - 1].branch = line.slice('branch '.length).trim();
        }
    }
    // A worktree whose directory was deleted but not pruned holds no checkout.
    return checkouts.filter((checkout) => existsSync(checkout.path) && !MERGER_CHECKOUT.test(checkout.path));
}
/** Branch that a rebase in the worktree at `worktreePath` is finishing, or undefined when none runs there. */
function rebaseBranch(worktreePath) {
    const stateDir = rebaseStateDir(worktreePath);
    if (!stateDir)
        return undefined;
    try {
        return readFileSync(join(stateDir, 'head-name'), 'utf-8').trim();
    }
    catch {
        return undefined;
    }
}
/**
 * Worktree that takes the leader branch's files and index, or undefined when no worktree checks it out.
 * The repository's own worktree wins when it holds the branch. Throws when the branch is being rebased (its
 * worktree then has a detached HEAD) or when several other worktrees hold it.
 */
function leaderWorktreePath(repoRoot, leaderBranch) {
    const branchRef = `refs/heads/${leaderBranch}`;
    const checkouts = listCheckouts(repoRoot);
    for (const checkout of checkouts) {
        if (rebaseBranch(checkout.path) === branchRef) {
            throw new Error(`${leaderBranch} is being rebased in ${checkout.path}`);
        }
    }
    const holders = checkouts.filter((checkout) => checkout.branch === branchRef);
    if (holders.length === 0)
        return undefined;
    const root = safeRealpath(repoRoot);
    const own = holders.find((checkout) => safeRealpath(checkout.path) === root);
    if (own)
        return own.path;
    if (holders.length === 1)
        return holders[0].path;
    throw new Error(`${leaderBranch} is checked out in several worktrees: ${holders.map((h) => h.path).join(', ')}`);
}
function gitErrorText(err) {
    const stderr = String(err.stderr ?? '').trim();
    return stderr || (err instanceof Error ? err.message : String(err));
}
/**
 * Move the leader branch from `leaderSha` to `mergeCommit`, or move nothing.
 * `moved`: the branch no longer points at `leaderSha` (it was reset or moved during the merge), or the
 * compare-and-swap lost a race. `blocked`: the leader cannot take the commit. With a leader worktree,
 * `merge --ff-only` refuses when local changes overlap the merge or when HEAD is not an ancestor of
 * `mergeCommit`; the leader branch is also blocked while it is being rebased or several worktrees hold it.
 * With a leader worktree, `merge --ff-only` also refreshes its files and index. Without one, the ref
 * moves alone through a compare-and-swap.
 */
function advanceLeader(repoRoot, leaderBranch, leaderSha, mergeCommit) {
    let leaderWt;
    try {
        leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
    }
    catch (err) {
        return { status: 'blocked', detail: gitErrorText(err) };
    }
    // Read the ref again right before the update: a reset during the merge must not be carried forward.
    if (gitRevParseHead(repoRoot, leaderBranch) !== leaderSha)
        return { status: 'moved' };
    try {
        if (leaderWt) {
            gitOutput(leaderWt, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--quiet', mergeCommit);
        }
        else {
            gitOutput(repoRoot, 'update-ref', '-m', 'omc auto-merge', `refs/heads/${leaderBranch}`, mergeCommit, leaderSha);
        }
    }
    catch (err) {
        if (!leaderWt)
            return { status: 'moved' };
        return { status: 'blocked', worktreePath: leaderWt, detail: gitErrorText(err) };
    }
    return { status: 'advanced' };
}
function formatLeaderBlockedMessage(input) {
    const where = input.worktreePath
        ? `your worktree at \`${input.worktreePath}\` refused the update`
        : 'the leader branch could not take the update';
    return [
        `## Auto-merge waiting: ${input.workerName} is not in your branch yet`,
        '',
        `\`${input.workerBranch}\` is ready to merge into \`${input.leaderBranch}\`, but ${where}:`,
        '',
        '```',
        input.detail,
        '```',
        '',
        'Nothing was changed. The merge is retried with a growing delay and lands once the blocker is gone.',
    ].join('\n');
}
function fetchLeaderBranch(worktreePath, leaderBranch) {
    try {
        gitOutput(worktreePath, 'fetch', '--no-tags', 'origin', leaderBranch);
    }
    catch {
        // Offline repositories can still merge and rebase against local refs.
    }
}
// Every unmerged status `git status --porcelain` can report, including
// modify/delete (UD, DU) and add conflicts (AU, UA).
const UNMERGED_STATUS = /^(?:DD|AU|UD|UA|DU|AA|UU) /;
function parseUUFiles(porcelainOutput) {
    const files = [];
    for (const line of porcelainOutput.split('\n')) {
        if (UNMERGED_STATUS.test(line)) {
            files.push(line.slice(3).trim());
        }
    }
    return files;
}
// ---------------------------------------------------------------------------
// startMergeOrchestrator
// ---------------------------------------------------------------------------
export async function startMergeOrchestrator(config) {
    assertRuntimeV2Gate();
    assertLeaderBranchAllowed(config.leaderBranch);
    // Refuse leader branch names that could be misread as flags by git
    // (e.g. `--upload-pack=evil`, `-e/payload`).
    validateBranchName(config.leaderBranch);
    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const drainTimeoutMs = config.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    const mergerPath = mergerWorktreePathFor(config.repoRoot, config.teamName);
    const leaderBranchName = config.leaderBranch.replace(/^refs\/heads\//, '');
    // Validate paths stay under the shared OMC team root (defence-in-depth).
    // mergerPath lives under teamOmcRoot(...)/team, which in a .omc-workspace
    // layout is ABOVE repoRoot — validating against repoRoot would false-positive.
    validateResolvedPath(mergerPath, join(teamOmcRoot(config.repoRoot), 'team'));
    // Bootstrap merger worktree + leader inbox.
    ensureMergerWorktree(config.repoRoot, mergerPath, leaderBranchName);
    await ensureLeaderInbox(config.teamName, config.cwd);
    const persistedPath = persistedStatePath(config.repoRoot, config.teamName);
    const service = config.serviceGeneration === undefined || config.serviceAttemptId === undefined
        ? undefined : { generation: config.serviceGeneration, attemptId: config.serviceAttemptId };
    const live = liveServiceOwners.get(config.teamName);
    if (service && live && (live.generation > service.generation || (live.generation === service.generation && live.attemptId !== service.attemptId))) {
        throw new Error('auto_merge_service_owned_by_live_generation');
    }
    if (service)
        liveServiceOwners.set(config.teamName, service);
    const ownsService = () => !service || liveServiceOwners.get(config.teamName)?.generation === service.generation
        && liveServiceOwners.get(config.teamName)?.attemptId === service.attemptId;
    const workers = new Map();
    const mutex = createMutex();
    let stopped = false;
    let polling = false;
    let paused = false;
    function persistState() {
        const payload = {
            lastShas: Object.fromEntries(Array.from(workers.values()).map((w) => [w.workerName, w.lastObservedSha])),
            ...(service ? { service } : {}),
        };
        try {
            atomicWriteJson(persistedPath, payload);
        }
        catch {
            // Observations on disk are diagnostic. A write failure cannot change eligibility.
        }
    }
    function logEvent(event) {
        return appendEvent(config.repoRoot, config.teamName, event).catch(() => undefined);
    }
    function isCurrentWorker(entry) {
        return ownsService() && workers.get(entry.workerName) === entry;
    }
    function canProcess(entry, deadline) {
        return isCurrentWorker(entry) && (deadline === undefined ? !stopped : Date.now() < deadline);
    }
    /**
     * Adopts a rebase that Git has paused in a worker worktree and this process did not start: one left across a
     * hand-off, or one the worker started itself. Its resolution then sets the base as for a rebase this process
     * started. `onto` counts only when it is an ancestor of the leader, because the worker's Git state is not trusted.
     */
    function adoptRebase(entry, rebaseDir) {
        if (entry.rebase)
            return;
        let originalSha = entry.lastObservedSha;
        let onto;
        try {
            originalSha = readFileSync(join(rebaseDir, 'orig-head'), 'utf-8').trim() || originalSha;
            const candidate = readFileSync(join(rebaseDir, 'onto'), 'utf-8').trim();
            if (candidate && isAncestor(candidate, gitRevParseHead(config.repoRoot, leaderBranchName)))
                onto = candidate;
        }
        catch {
            // Without Git's files the rebase still resolves; its base stays unknown.
        }
        entry.rebase = { originalSha, onto };
    }
    function isAncestor(ancestor, descendant) {
        try {
            gitOutput(config.repoRoot, 'merge-base', '--is-ancestor', '--', ancestor, descendant);
            return true;
        }
        catch (err) {
            if (err.status === 1)
                return false;
            throw err;
        }
    }
    function readTips(entry) {
        return {
            workerSha: gitRevParseHead(config.repoRoot, entry.workerBranch),
            leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName),
        };
    }
    function tipsMatch(entry, tips) {
        const current = readTips(entry);
        return current.workerSha === tips.workerSha && current.leaderSha === tips.leaderSha;
    }
    function observeTip(entry, workerSha) {
        if (entry.lastObservedSha === workerSha)
            return false;
        entry.lastObservedSha = workerSha;
        entry.lastCheckedLeaderSha = undefined;
        persistState();
        return true;
    }
    function isInheritedTip(entry, workerSha) {
        const inheritedSha = entry.rebaseBaseSha;
        if (!inheritedSha)
            return false;
        try {
            return isAncestor(workerSha, inheritedSha);
        }
        catch (err) {
            // A reset to a newly verified base can leave the previous rebase target unreachable.
            const object = execFileSync('git', ['cat-file', '--batch-check'], {
                cwd: config.repoRoot,
                input: inheritedSha + '\n',
                encoding: 'utf-8',
                stdio: 'pipe',
                windowsHide: true,
            }).trim();
            if (object !== inheritedSha + ' missing')
                throw err;
            entry.rebaseBaseSha = undefined;
            if (entry.baseSha === inheritedSha)
                entry.baseSha = undefined;
            return false;
        }
    }
    function workerStatus(entry, tips, freshWorktreeBaseSha) {
        const { workerSha, leaderSha } = tips;
        if (isAncestor(workerSha, leaderSha)) {
            entry.baseSha = workerSha;
            entry.consecutiveFailures = 0;
            return 'integrated';
        }
        if (isInheritedTip(entry, workerSha))
            return 'inherited';
        const baseSha = freshWorktreeBaseSha ?? entry.baseSha;
        if (baseSha && isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha)) {
            entry.baseSha = baseSha;
            return 'eligible';
        }
        return 'unknown';
    }
    async function fanOutRebase(triggeringWorker) {
        for (const other of workers.values()) {
            if (stopped || !ownsService())
                return;
            if (other.workerName === triggeringWorker)
                continue;
            const wtPath = other.workerWorktreePath;
            const foreign = untrustedWorktreeGit(config.repoRoot, wtPath);
            if (foreign) {
                console.warn(`[team] rebase skipped for ${other.workerName}: ${wtPath}/.git names ${foreign}, not ${config.repoRoot}`);
                continue;
            }
            let pausedHere = false;
            let rebaseActive = false;
            try {
                if (rebaseStateDir(wtPath)) {
                    await logEvent({
                        type: 'rebase_skipped_in_progress',
                        worker: other.workerName,
                        reason: 'rebase-already-in-progress',
                    });
                    continue;
                }
                if (other.rebase || isHookPaused(wtPath))
                    continue;
                const tips = readTips(other);
                const status = workerStatus(other, tips);
                if (status !== 'integrated' && status !== 'eligible')
                    continue;
                await logEvent({ type: 'rebase_triggered', worker: other.workerName });
                if (!canProcess(other) || isHookPaused(wtPath) || rebaseStateDir(wtPath))
                    continue;
                await pauseHookViaSentinel(wtPath);
                pausedHere = true;
                if (!canProcess(other))
                    continue;
                fetchLeaderBranch(wtPath, leaderBranchName);
                if (!canProcess(other) || !isHookPaused(wtPath) || rebaseStateDir(wtPath) || !tipsMatch(other, tips)
                    || gitOutput(wtPath, 'symbolic-ref', '--quiet', 'HEAD') !== `refs/heads/${other.workerBranch}`) {
                    continue;
                }
                try {
                    // pre-rebase hooks receive the upstream name. Verify against its snapshot afterward.
                    gitOutput(wtPath, 'rebase', leaderBranchName);
                }
                catch (err) {
                    const stateDir = rebaseStateDir(wtPath);
                    rebaseActive = Boolean(stateDir);
                    if (!stateDir) {
                        // git refused to start the rebase (e.g. dirty worktree): no conflict to report.
                        const stderr = String(err.stderr ?? '').trim();
                        await logEvent({
                            type: 'rebase_start_failed',
                            worker: other.workerName,
                            reason: stderr || String(err),
                        });
                        continue;
                    }
                    let onto;
                    if (stateDir) {
                        other.rebase = { originalSha: tips.workerSha };
                        try {
                            onto = readFileSync(join(stateDir, 'onto'), 'utf-8').trim();
                            const originalSha = readFileSync(join(stateDir, 'orig-head'), 'utf-8').trim();
                            if (onto === tips.leaderSha && originalSha === tips.workerSha) {
                                other.rebase.onto = onto;
                            }
                        }
                        catch {
                            // A failed or incomplete rebase may not have written both files.
                        }
                    }
                    let conflictingFiles;
                    try {
                        conflictingFiles = parseUUFiles(gitOutput(wtPath, 'status', '--porcelain'));
                    }
                    catch {
                        conflictingFiles = ['(rebase status unavailable)'];
                    }
                    const message = formatRebaseConflictForWorker({
                        workerName: other.workerName,
                        workerBranch: other.workerBranch,
                        leaderBranch: config.leaderBranch,
                        conflictingFiles,
                        baseSha: onto || tips.leaderSha,
                        worktreePath: wtPath,
                        observedAt: Date.now(),
                    });
                    await appendToInbox(config.teamName, other.workerName, message, config.cwd).catch(() => undefined);
                    await logEvent({ type: 'rebase_conflict', worker: other.workerName, data: { conflictingFiles } });
                    continue;
                }
                other.baseSha = undefined;
                const rebased = readTips(other);
                if (rebased.leaderSha === tips.leaderSha && isAncestor(tips.leaderSha, rebased.workerSha)) {
                    other.baseSha = tips.leaderSha;
                    other.rebaseBaseSha = tips.leaderSha;
                }
                observeTip(other, rebased.workerSha);
                other.lastCheckedLeaderSha = undefined;
                await logEvent({ type: 'rebase_succeeded', worker: other.workerName });
            }
            catch {
                // A ref, worktree, or sentinel check failed. Continue with the other workers.
            }
            finally {
                if (pausedHere && !rebaseActive && canProcess(other)) {
                    try {
                        if (!rebaseStateDir(wtPath))
                            await resumeHookViaSentinel(wtPath);
                    }
                    catch {
                        // Leave cadence paused when Git's phase is unknown.
                    }
                }
            }
        }
    }
    async function reportMergeConflict(entry, conflictingFiles, mergeBaseSha) {
        entry.consecutiveFailures += 1;
        const message = formatMergeConflictForLeader({
            workerName: entry.workerName,
            workerBranch: entry.workerBranch,
            leaderBranch: config.leaderBranch,
            conflictingFiles,
            mergeBaseSha,
            observedAt: Date.now(),
        });
        await appendToLeaderInbox(config.teamName, message, config.cwd).catch(() => undefined);
        await logEvent({
            type: 'merge_conflict',
            worker: entry.workerName,
            data: { conflictingFiles, mergeBaseSha },
        });
    }
    // Workers whose refusal was already logged; the warning is printed once per worker, not per cycle.
    const refusedWorkers = new Set();
    async function processWorker(entry, deadline) {
        // Each attempt holds its own lease, so a merge the drain timeout left running keeps the attributes until it ends.
        const lease = configureHarnessMergeAttributes(config.repoRoot);
        try {
            return await processWorkerLocked(entry, deadline);
        }
        finally {
            removeHarnessMergeAttributes(config.repoRoot, lease);
        }
    }
    async function processWorkerLocked(entry, deadline) {
        return mutex(async () => {
            if (!canProcess(entry, deadline))
                return 'drain-timeout';
            // The worker can rewrite its .git file; host git in its worktree would then read a foreign repository's config and hooks.
            const foreign = untrustedWorktreeGit(config.repoRoot, entry.workerWorktreePath);
            if (foreign) {
                if (!refusedWorkers.has(entry.workerName)) {
                    refusedWorkers.add(entry.workerName);
                    console.warn(`[team] git refused for ${entry.workerName}: ${entry.workerWorktreePath}/.git names ${foreign}, not ${config.repoRoot}`);
                }
                return 'worker-base-unknown';
            }
            const draining = deadline !== undefined;
            const wtPath = entry.workerWorktreePath;
            let workerSha;
            try {
                workerSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
            }
            catch (err) {
                entry.consecutiveFailures += 1;
                await logEvent({
                    type: 'commit_observed',
                    worker: entry.workerName,
                    reason: `rev_parse_failed:${err instanceof Error ? err.message : String(err)}`,
                });
                return 'worker-base-unknown';
            }
            const wasPaused = entry.rebase !== undefined || isHookPaused(wtPath);
            const idle = !draining && workerSha === entry.lastObservedSha && !wasPaused;
            if (idle && workerSha === entry.baseSha)
                return;
            try {
                const tips = { workerSha, leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName) };
                if (idle && tips.leaderSha === entry.lastCheckedLeaderSha)
                    return;
                if (observeTip(entry, workerSha)) {
                    await logEvent({ type: 'commit_observed', worker: entry.workerName, data: { sha: workerSha } });
                    if (!canProcess(entry, deadline))
                        return 'drain-timeout';
                    if (!tipsMatch(entry, tips))
                        return 'worker-base-unknown';
                }
                const rebaseDir = rebaseStateDir(wtPath);
                if (rebaseDir) {
                    adoptRebase(entry, rebaseDir);
                    if (isAncestor(workerSha, tips.leaderSha) || isInheritedTip(entry, workerSha))
                        return;
                    return 'rebase-in-progress';
                }
                if (wasPaused) {
                    await handleRebaseResolution(entry, workerSha, deadline);
                    if (!canProcess(entry, deadline))
                        return 'drain-timeout';
                    if (!tipsMatch(entry, tips))
                        return 'worker-base-unknown';
                    if (isHookPaused(wtPath) || rebaseStateDir(wtPath))
                        return 'rebase-in-progress';
                }
                const status = workerStatus(entry, tips);
                if (status === 'integrated' || status === 'inherited' || (status === 'unknown' && !draining)) {
                    entry.lastCheckedLeaderSha = tips.leaderSha;
                    return status === 'unknown' ? 'worker-base-unknown' : undefined;
                }
                if (status === 'eligible') {
                    await logEvent({ type: 'merge_attempted', worker: entry.workerName, data: { targetSha: workerSha } });
                    if (!tipsMatch(entry, tips))
                        return 'worker-base-unknown';
                }
                if (!canProcess(entry, deadline))
                    return 'drain-timeout';
                // The conflict preview reads attributes from the merger worktree.
                if (status === 'eligible') {
                    gitOutput(mergerPath, 'reset', '--hard', tips.leaderSha);
                }
                else {
                    // Refresh the scratch index and files without writing the shared leader ref.
                    gitOutput(mergerPath, 'read-tree', '--reset', '-u', tips.leaderSha);
                }
                // Check the same commits even for unknown work, so drain can hand off actual conflicts.
                const conflicts = checkMergeConflicts(workerSha, tips.leaderSha, mergerPath);
                if (conflicts.length > 0) {
                    if (!tipsMatch(entry, tips))
                        return 'worker-base-unknown';
                    if (status === 'eligible' && rebaseStateDir(wtPath))
                        return 'rebase-in-progress';
                    const mergeBaseSha = gitOutput(config.repoRoot, 'merge-base', '--', tips.leaderSha, workerSha);
                    entry.lastCheckedLeaderSha = tips.leaderSha;
                    await reportMergeConflict(entry, conflicts, mergeBaseSha || 'unknown');
                    return draining && !tipsMatch(entry, tips) ? 'worker-base-unknown' : 'merge-conflict';
                }
                if (status === 'unknown')
                    return 'worker-base-unknown';
                fetchLeaderBranch(mergerPath, leaderBranchName);
                if (rebaseStateDir(wtPath))
                    return 'rebase-in-progress';
                if (isHookPaused(wtPath) || !tipsMatch(entry, tips))
                    return 'worker-base-unknown';
                if (!canProcess(entry, deadline))
                    return 'drain-timeout';
                // Checkout can run a hook. Check the worker phase again at the actual merge.
                // The merger is detached: the leader sha is the base. The merge commit reaches the leader below.
                const result = mergeWorkerBranch(entry.workerBranch, tips.leaderSha, mergerPath, {
                    ...tips,
                    canMerge: () => !isHookPaused(wtPath) && !rebaseStateDir(wtPath) && canProcess(entry, deadline),
                });
                if (!result) {
                    if (!canProcess(entry, deadline))
                        return 'drain-timeout';
                    return rebaseStateDir(wtPath) ? 'rebase-in-progress' : 'worker-base-unknown';
                }
                if (!result.success) {
                    entry.lastCheckedLeaderSha = tips.leaderSha;
                    const files = result.conflicts.length ? result.conflicts : ['(merge failed after clean check)'];
                    await reportMergeConflict(entry, files, 'unknown');
                    return draining && !tipsMatch(entry, tips) ? 'worker-base-unknown' : 'merge-conflict';
                }
                if (!result.mergeCommit)
                    return 'worker-base-unknown';
                const landed = advanceLeader(config.repoRoot, leaderBranchName, tips.leaderSha, result.mergeCommit);
                if (landed.status === 'moved')
                    return 'worker-base-unknown';
                if (landed.status === 'blocked') {
                    // Count it as a failure so the poll interval backs off while the leader stays blocked.
                    entry.consecutiveFailures += 1;
                    const key = `${tips.leaderSha}:${workerSha}`;
                    if (entry.leaderBlockedKey !== key) {
                        entry.leaderBlockedKey = key;
                        await appendToLeaderInbox(config.teamName, formatLeaderBlockedMessage({
                            workerName: entry.workerName,
                            workerBranch: entry.workerBranch,
                            leaderBranch: config.leaderBranch,
                            worktreePath: landed.worktreePath,
                            detail: landed.detail,
                        }), config.cwd).catch(() => undefined);
                        await logEvent({ type: 'leader_blocked', worker: entry.workerName, reason: landed.detail });
                    }
                    return 'leader-blocked';
                }
                entry.leaderBlockedKey = undefined;
                // A post-merge hook can undo the merge before Git returns.
                entry.baseSha = undefined;
                const mergedLeaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
                if (!isAncestor(workerSha, mergedLeaderSha))
                    return 'worker-base-unknown';
                entry.baseSha = workerSha;
                entry.consecutiveFailures = 0;
                await logEvent({
                    type: 'merge_succeeded',
                    worker: entry.workerName,
                    data: { mergeCommit: result.mergeCommit, targetSha: workerSha },
                });
                if (!canProcess(entry, deadline))
                    return 'drain-timeout';
                if (draining) {
                    const current = readTips(entry);
                    observeTip(entry, current.workerSha);
                    if (!isAncestor(current.workerSha, current.leaderSha))
                        return 'worker-base-unknown';
                    entry.baseSha = current.workerSha;
                }
                else {
                    await fanOutRebase(entry.workerName);
                }
                return undefined;
            }
            catch (err) {
                entry.consecutiveFailures += 1;
                await logEvent({
                    type: 'merge_conflict',
                    worker: entry.workerName,
                    reason: `git_check_failed:${err instanceof Error ? err.message : String(err)}`,
                });
                return 'worker-base-unknown';
            }
        });
    }
    async function handleRebaseResolution(entry, workerSha, deadline) {
        const rebase = entry.rebase;
        if (rebase && workerSha !== rebase.originalSha) {
            entry.baseSha = undefined;
            try {
                if (rebase.onto && isAncestor(rebase.onto, workerSha)) {
                    entry.baseSha = rebase.onto;
                    entry.rebaseBaseSha = rebase.onto;
                }
            }
            catch {
                // An unverified tip can still resume cadence once Git leaves the rebase.
            }
        }
        entry.rebase = undefined;
        // Audit dirty files before cadence can include them in an auto-commit.
        try {
            const status = gitOutput(entry.workerWorktreePath, 'status', '--porcelain');
            const dirtyFiles = status.split('\n').map((line) => line.trim().replace(/^\S+\s+/, '')).filter(Boolean);
            if (dirtyFiles.length > 0) {
                const audit = `## Auto-commit audit: the following files were modified during rebase pause and will be folded into the next auto-commit:\n${dirtyFiles.map((f) => `- \`${f}\``).join('\n')}`;
                await appendToInbox(config.teamName, entry.workerName, audit, config.cwd).catch(() => undefined);
            }
        }
        catch {
            // Status failed. Resume cadence if Git confirms there is no active rebase.
        }
        if (!canProcess(entry, deadline) || rebaseStateDir(entry.workerWorktreePath))
            return;
        await resumeHookViaSentinel(entry.workerWorktreePath);
        await logEvent({ type: 'rebase_resolved', worker: entry.workerName });
    }
    async function runPollOnce() {
        if (stopped || paused || polling || !ownsService())
            return;
        polling = true;
        try {
            for (const entry of workers.values()) {
                if (stopped || !ownsService())
                    break;
                // Cap per-worker exponential backoff so failures never starve a worker.
                const skipModulo = Math.min(30, Math.pow(2, entry.consecutiveFailures));
                if (pollTickCount % skipModulo === 0)
                    await processWorker(entry);
            }
        }
        finally {
            polling = false;
        }
    }
    // ----- Polling driver -----
    // Stop harness overlay files (AGENTS.md, .claude/**) from blocking the
    // auto-merge/auto-rebase fan-out on infrastructure unrelated to the task.
    // Applies across the merger worktree and every worker worktree because they
    // share the common git dir (#3224). Taken after the last throw point before the
    // handle is returned, so a failed start cannot leak it; stop() releases it.
    const harnessLease = configureHarnessMergeAttributes(config.repoRoot);
    let pollTickCount = 0;
    // The timer is referenced on purpose: the poll loop keeps the process alive
    // until drainAndStop clears it, or until a superseding owner takes the service.
    const interval = setInterval(() => {
        if (!ownsService()) {
            clearInterval(interval);
            return;
        }
        pollTickCount += 1;
        void runPollOnce().catch(() => {
            // Errors bubble up here as a defence; per-worker failures already
            // emit events and bump consecutiveFailures inside pollOnce().
        });
    }, pollIntervalMs);
    // ----- Public handle -----
    return {
        async registerWorker(workerName, freshWorktreeBaseSha) {
            if (stopped || !ownsService() || workers.has(workerName))
                return;
            const workerBranch = getBranchName(config.teamName, workerName);
            validateBranchName(workerBranch);
            const workerWorktreePath = getWorktreePath(config.repoRoot, config.teamName, workerName);
            const entry = {
                workerName,
                workerBranch,
                workerWorktreePath,
                lastObservedSha: '',
                consecutiveFailures: 0,
            };
            try {
                entry.lastObservedSha = gitRevParseHead(config.repoRoot, workerBranch);
                const rebaseDir = rebaseStateDir(workerWorktreePath);
                if (rebaseDir) {
                    // A rebase paused across the registration keeps its resolution and the commits after it. The base the worktree
                    // started from is durable and is checked against both tips on every use, so it also survives an abort of this rebase.
                    if (freshWorktreeBaseSha)
                        entry.baseSha = freshWorktreeBaseSha;
                    adoptRebase(entry, rebaseDir);
                }
                else {
                    const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
                    const status = workerStatus(entry, { workerSha: entry.lastObservedSha, leaderSha }, freshWorktreeBaseSha);
                    // Leave any eligible work observed during registration for the first poll.
                    if (status !== 'eligible')
                        entry.lastCheckedLeaderSha = leaderSha;
                }
            }
            catch {
                // A live tip can be reconciled on a later poll or drain when Git is readable.
            }
            workers.set(workerName, entry);
            persistState();
        },
        async unregisterWorker(workerName) {
            if (!ownsService())
                return;
            if (workers.delete(workerName))
                persistState();
        },
        setPaused(value) {
            paused = value;
        },
        async pollOnce() {
            await runPollOnce();
        },
        async drainAndStop(options = {}) {
            stopped = true;
            clearInterval(interval);
            if (!ownsService())
                return { unmerged: [] };
            const deadline = Date.now() + drainTimeoutMs;
            const unmerged = [];
            for (const entry of workers.values()) {
                if (!isCurrentWorker(entry))
                    continue;
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    unmerged.push({ workerName: entry.workerName, reason: 'drain-timeout' });
                    continue;
                }
                let timer;
                try {
                    const reason = await Promise.race([
                        processWorker(entry, deadline),
                        new Promise((resolve) => {
                            timer = setTimeout(() => resolve('drain-timeout'), remaining);
                            timer.unref?.();
                        }),
                    ]);
                    if (reason && isCurrentWorker(entry))
                        unmerged.push({ workerName: entry.workerName, reason });
                }
                finally {
                    clearTimeout(timer);
                }
            }
            // Release the start lease. Merges still running hold their own leases, so the attributes stay until they end.
            removeHarnessMergeAttributes(config.repoRoot, harnessLease);
            // Audit any unmerged drain residue.
            if (unmerged.length > 0 && ownsService() && !options.handOff) {
                try {
                    process.stderr.write(`[team/merge-orchestrator] WARNING: auto-merge left worker commits unmerged at shutdown: ${unmerged.map((u) => `${u.workerName}:${u.reason}`).join(', ')}\n`);
                }
                catch {
                    // best-effort warning
                }
                const auditPath = teardownAuditPath(config.repoRoot, config.teamName);
                await mkdir(dirname(auditPath), { recursive: true }).catch(() => undefined);
                for (const u of unmerged) {
                    if (!ownsService())
                        break;
                    const row = JSON.stringify({
                        type: 'unmerged_at_shutdown',
                        ts: new Date().toISOString(),
                        team: config.teamName,
                        worker: u.workerName,
                        reason: u.reason,
                    });
                    try {
                        await appendFile(auditPath, `${row}\n`, 'utf-8');
                    }
                    catch {
                        // best-effort
                    }
                }
                const message = `## Teardown audit: unmerged worker branches at shutdown\n\n${unmerged.map((u) => `- ${u.workerName}: ${u.reason}`).join('\n')}`;
                if (ownsService()) {
                    await appendToLeaderInbox(config.teamName, message, config.cwd).catch(() => undefined);
                }
            }
            if (service && ownsService())
                liveServiceOwners.delete(config.teamName);
            return { unmerged };
        },
        getState() {
            return {
                workers: Array.from(workers.keys()),
                lastShas: Object.fromEntries(Array.from(workers.values()).map((w) => [w.workerName, w.lastObservedSha])),
                mergerWorktreePath: mergerPath,
            };
        },
    };
}
// ---------------------------------------------------------------------------
// recoverFromRestart (M6)
// ---------------------------------------------------------------------------
export async function recoverFromRestart(config) {
    // Load persisted SHA state.
    const persistedPath = persistedStatePath(config.repoRoot, config.teamName);
    let persistedShasLoaded = 0;
    if (existsSync(persistedPath)) {
        try {
            const persisted = JSON.parse(readFileSync(persistedPath, 'utf-8'));
            const lastShas = persisted?.lastShas;
            if (lastShas && typeof lastShas === 'object' && !Array.isArray(lastShas)) {
                persistedShasLoaded = Object.values(lastShas).filter((sha) => typeof sha === 'string').length;
            }
        }
        catch {
            persistedShasLoaded = 0;
        }
    }
    // Walk the known worktrees and look for orphaned rebase state.
    const orphanedRebases = [];
    let entries = [];
    try {
        entries = listTeamWorktrees(config.teamName, config.repoRoot).map((w) => ({
            workerName: w.workerName,
            path: w.path,
        }));
    }
    catch {
        entries = [];
    }
    for (const entry of entries) {
        try {
            if (!rebaseStateDir(entry.path))
                continue;
        }
        catch {
            // A missing worktree cannot be inspected during recovery.
            continue;
        }
        orphanedRebases.push(entry.workerName);
        const message = `### Runtime restart recovery — your branch is mid-rebase

Runtime restarted while your branch was mid-rebase onto \`${config.leaderBranch}\`.

**Worktree:** \`${entry.path}\`

Cadence remains paused. Resolve and \`git rebase --continue\`, or \`git rebase --abort\` to bail.
Cadence resumes once the git rebase state is gone.`;
        try {
            await appendToInbox(config.teamName, entry.workerName, message, config.cwd);
        }
        catch {
            // best-effort
        }
    }
    if (orphanedRebases.length > 0 || persistedShasLoaded > 0) {
        try {
            await appendEvent(config.repoRoot, config.teamName, {
                type: 'restart_recovery',
                data: { orphanedRebases, persistedShasLoaded },
            });
        }
        catch {
            // best-effort
        }
    }
    return { orphanedRebases, persistedShasLoaded };
}
