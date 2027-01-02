import { childEnv } from '../../utils/windows-search.js';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { claimSessionEndAction, claimSessionEndDiscoveryTickets, claimSessionEndJob, failClosedExhaustedForegroundCleanup, failClosedMissingCoreProducer, finishSessionEndAction, markSessionEndActionRunner, readSessionEndJob, reapStaleSessionEndOwner, recordSessionEndWorkerExit, recoverPreparedCoreProducer, releaseSessionEndDiscoveryTicket, releaseSessionEndJob, renewSessionEndLease, type SessionEndActionName, updateSessionEndActionPayload, type SessionEndActionAuthority, recordSessionEndPresence, sessionStartedAfterJob, isJobFromEarlierBoot, keepTeamsAfterRestart, expireResumedEndAction, END_SCOPED_ACTIONS } from './cleanup-manifest.js';
import { runSessionEndAction } from './action-runner.js';
import { chatAdapterEnvironment } from '../../notifications/platforms/registry.js';
import { presenceEnvironmentKeys, readSessionEndPresence, sessionEndPresenceNeeded } from '../../lib/presence.js';
import { armSessionEndActionWatchdog } from './action-watchdog.js';
import { getProcessStartIdentity, isProcessIdentityLive } from '../../platform/process-utils.js';
import { deliveryEnvironmentKeys } from '../../notifications/config.js';
import { isOffRecordEgress } from '../../../scripts/lib/off-record-gate.mjs';

const WORKER_ARG = '--omc-session-end-worker';
const MAX_WORKER_MS = 10_000;
const RELEASE_RETRY_DELAYS_MS = [0, 250, 1_000];
const RELEASE_RETRY_BUDGET_MS = 6_000;
/** Worst-case wait in cleanup-manifest withLock before it gives up; a retry starts only if one more fits the budget. */
const RELEASE_LOCK_WAIT_MS = 5_000;
export interface SessionEndWorkerPayload { directory: string; sessionId: string; }

/** Durable OpenClaw routing and team worker switches are supplied from the manifest to the action runner, never from worker ambient state. */
export function workerEnvironment(): NodeJS.ProcessEnv {
  // APPDATA/LOCALAPPDATA are required for gh keyring-free auth lookup on Windows
  // (hosts.yml lives in %AppData%\GitHub CLI); without them every
  // worker-spawned session sees gh as unauthenticated.
  // OMC_TEMP_CLEANUP, OMC_ATTENTION and the agent-result switch and retention are read by the foreground cleanup (session-end/index.ts); action-runner.ts passes them on to that action only.
  // OMC_KEEP_TEAMS_AFTER_RESTART, OMC_RECOVER and OMC_TEAM_KILL_PANE_TREE are read by team-cleanup and cleanupSessionOwnedTeams; action-runner.ts passes them on to team-cleanup only.
  const keys = ['PATH', 'HOME', 'USERPROFILE', ...(process.platform === 'win32' ? ['APPDATA', 'LOCALAPPDATA'] : []), 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'COMSPEC', 'LANG', 'LC_ALL', 'NODE_ENV', 'CLAUDE_CONFIG_DIR', 'OMC_STATE_DIR', 'OMC_STATE_TMP_ROOTS_SENSITIVE', 'OMC_HOOK_CONFIG', 'OMC_CONFIG_PATH', 'OMC_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'OMC_TEMP_CLEANUP', 'OMC_ATTENTION', 'OMC_AGENT_RESULT', 'OMC_AGENT_RESULT_RETENTION_DAYS', 'OMC_KEEP_TEAMS_AFTER_RESTART', 'OMC_TEAM_KILL_PANE_TREE', 'OMC_RECOVER', 'OMC_SECRETS_HELPER', 'OMC_SECRETS_OP', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'OMC_NOTIFY', 'OMC_NOTIFY_PROFILE', 'OMC_TELEGRAM', 'OMC_DISCORD', 'OMC_SLACK', 'OMC_WEBHOOK', 'OMC_DISCORD_MENTION', 'OMC_DISCORD_NOTIFIER_BOT_TOKEN', 'OMC_DISCORD_NOTIFIER_CHANNEL', 'OMC_DISCORD_WEBHOOK_URL', 'OMC_TELEGRAM_BOT_TOKEN', 'OMC_TELEGRAM_NOTIFIER_BOT_TOKEN', 'OMC_TELEGRAM_CHAT_ID', 'OMC_TELEGRAM_NOTIFIER_CHAT_ID', 'OMC_TELEGRAM_NOTIFIER_UID', 'OMC_SLACK_WEBHOOK_URL', 'OMC_SLACK_MENTION', 'OMC_SLACK_BOT_TOKEN', 'OMC_SLACK_APP_TOKEN', 'OMC_SLACK_BOT_CHANNEL', 'OMC_FEISHU', 'OMC_FEISHU_APP_ID', 'OMC_FEISHU_APP_SECRET', 'OMC_FEISHU_CHAT_ID', 'OMC_FEISHU_AUTHORIZED_OPEN_IDS', 'OMC_FEISHU_DOMAIN', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'OMC_HOOK_BRIDGE', ...(process.env.NODE_ENV === 'test' ? ['OMC_SESSION_END_TEST_PRODUCER_GRACE_MS'] : []), ...presenceEnvironmentKeys(process.env), ...deliveryEnvironmentKeys(process.env)];
  // ANTHROPIC_* carries model provider auth/routing (API key, base URL, token);
  // without it worker-spawned sessions exit "Not logged in" immediately.
  const authPassthrough = Object.entries(process.env).filter(([key]) => key.startsWith('ANTHROPIC_'));
  // Chat adapters: each one's OMC_<ID> switch and its OMC_<ID>_* settings, so a session-end notification reaches them.
  return { ...Object.fromEntries([...keys.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]] as const]), ...authPassthrough]), ...chatAdapterEnvironment() };
}
export function spawnSessionEndWorker(payload: SessionEndWorkerPayload): boolean {
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), WORKER_ARG, JSON.stringify(payload)], { detached: true, stdio: 'ignore', env: childEnv(workerEnvironment()), windowsHide: true });
    child.unref();
    return true;
  } catch { return false; }
}
/**
 * A session that started again after its job was created or last refreshed is live: its state, teams, Python bridge, replies and session summary belong to it
 * now, so the cleanups and the summary of that job must not touch them. Read right before each destructive call, since a resume can land during a run.
 */
export function sessionResumedAfterJob(directory: string, sessionId: string): boolean {
  const job = readSessionEndJob(directory, sessionId);
  return job !== null && sessionStartedAfterJob(directory, sessionId, job);
}
export async function executeSessionEndAction(name: SessionEndActionName, payload: SessionEndWorkerPayload, authority?: SessionEndActionAuthority): Promise<void> {
  const legacy = await import('./index.js');
  const manifest = readSessionEndJob(payload.directory, payload.sessionId);
  const input = manifest?.actions['foreground-cleanup'].payload.input;
  if (name === 'foreground-cleanup') {
    if (!authority || authority.actionName !== name) throw new Error('foreground-authority-missing');
    if (input && typeof input === 'object') {
      const prepared = await legacy.prepareSessionEndWorkerInput(payload.directory, input as Parameters<typeof legacy.prepareSessionEndWorkerInput>[1]);
      // The session end recorded its metrics before the first cleanup removed the state they are read from; a later run keeps them.
      const recorded = manifest?.actions['foreground-cleanup'].payload.metrics;
      const durable = recorded && typeof recorded === 'object' ? { ...prepared, metrics: recorded } : prepared;
      if (!updateSessionEndActionPayload(payload.directory, payload.sessionId, authority, ['foreground-cleanup', 'team-cleanup', 'python-cleanup', 'callback', 'notification', 'openclaw'], durable)) throw new Error('foreground-payload-not-durable');
      // The summary carries an ended_at of now; written for a resumed session it would mark a live session as ended.
      if (!sessionResumedAfterJob(payload.directory, payload.sessionId)) {
        await legacy.runForegroundSessionEndCleanup(payload.directory, payload.sessionId, false);
        // The cleanup can take a while. A resume, or a new end that refreshed this job while it ran (its claim is marked refreshed), makes the
        // summary of this run belong to another end: the manifest is read once right before the write for both checks, and the next run writes the new end's summary.
        const latest = readSessionEndJob(payload.directory, payload.sessionId);
        const superseded = latest !== null && (sessionStartedAfterJob(payload.directory, payload.sessionId, latest) || latest.actions['foreground-cleanup'].refreshed === true);
        if (!superseded) legacy.exportSessionSummary(payload.directory, durable.metrics as Parameters<typeof legacy.exportSessionSummary>[1]);
      }
    } else if (!sessionResumedAfterJob(payload.directory, payload.sessionId)) {
      await legacy.runForegroundSessionEndCleanup(payload.directory, payload.sessionId, false);
    }
    return;
  }
  const current = readSessionEndJob(payload.directory, payload.sessionId);
  const routing = current?.actions.notification.payload;
  if (typeof routing?.notificationProfile === 'string') process.env.OMC_NOTIFY_PROFILE = routing.notificationProfile;
  // A manifest sealed by an older version may still carry a capture payload; no page is written for it.
  if (name === 'wiki-capture') return;
  // Read right before the call: a resume that landed after the claim leaves the live session's chain link and notifications unsent.
  if (END_SCOPED_ACTIONS.includes(name) && sessionResumedAfterJob(payload.directory, payload.sessionId)) return;
  // A resumed session's teams are live, so this check comes before the restart rule: a resumed job of an earlier boot records no skip.
  if (name === 'team-cleanup') { if (sessionResumedAfterJob(payload.directory, payload.sessionId)) return; if (current && keepTeamsAfterRestart() && isJobFromEarlierBoot(current)) { recordSessionEndWorkerExit(payload.directory, { sessionId: payload.sessionId, pid: process.pid, outcome: 'team-cleanup-skipped', reason: 'computer-restarted', advice: 'omc team shutdown <team>' }); return; } const names = current?.actions['team-cleanup'].payload.initialTeamNames; const reason = current?.actions['team-cleanup'].payload.reason;
    // Read right before the destructive call: a resume that landed while the job was read leaves the live session's teams alone.
    if (sessionResumedAfterJob(payload.directory, payload.sessionId)) return;
    const result = await legacy.cleanupSessionOwnedTeams(payload.directory, payload.sessionId, Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [], typeof reason === 'string' ? reason : undefined); if (result.failed.length > 0) throw new Error(`team-cleanup-incomplete:${result.failed.map(item => item.teamName).join(',')}`); return; }
  if (name === 'python-cleanup') { if (sessionResumedAfterJob(payload.directory, payload.sessionId)) return; return legacy.cleanupSessionPython(payload.directory, payload.sessionId).then(() => undefined); }
  if (name === 'reply-cleanup') { if (sessionResumedAfterJob(payload.directory, payload.sessionId)) return; return legacy.cleanupSessionReplies(payload.sessionId); }
  if (name === 'callback') return legacy.runSessionEndCallbacks(payload.directory, payload.sessionId, current?.actions.callback.idempotencyKey, true);
  if (name === 'notification') return legacy.runSessionEndNotifications(payload.directory, payload.sessionId, true);
  if (name === 'spawn-next') {
    const chain = current?.actions['spawn-next']?.payload?.chain as Parameters<typeof import('./spawn-next.js').executeSpawnNext>[0] | undefined;
    if (!chain || typeof chain !== 'object') return;
    const { executeSpawnNext } = await import('./spawn-next.js');
    try {
      executeSpawnNext(chain, payload.directory);
    } catch (error) {
      const { recordChainDecision } = await import('./chain-enqueuer.js');
      recordChainDecision(payload.directory, {
        decision: 'enqueued-failed',
        sessionId: payload.sessionId,
        intentId: (chain as { intentId?: string }).intentId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    return;
  }
  return legacy.runSessionEndOpenClaw(payload.directory, payload.sessionId, true);
}
/** Resolves true when the owner is proven dead or mismatched, even if a bounded runner then refuses the reap. */
async function reapIfProvenStale(payload: SessionEndWorkerPayload, deadlineAt: number): Promise<boolean> {
  const job = readSessionEndJob(payload.directory, payload.sessionId); const owner = job?.owner;
  if (!owner || Date.now() < Date.parse(owner.leaseExpiresAt)) return false;
  // Windows identity probes shell out to PowerShell (~300-500ms cold); a 250ms
  // budget made workers silently refuse to start / reap.
  const liveness = await isProcessIdentityLive(owner.pid, owner.processStartIdentity, Math.min(deadlineAt, Date.now() + 2_500));
  if (liveness !== 'dead' && liveness !== 'mismatch') return false;
  reapStaleSessionEndOwner(payload.directory, payload.sessionId, owner.nonce, owner.leaseGeneration, liveness);
  return true;
}
function reschedulePendingWorker(payload: SessionEndWorkerPayload, job: ReturnType<typeof readSessionEndJob>): void {
  if (!job || job.phase === 'complete') return;
  const retryableAttempts = Object.values(job.actions).filter(action => action.status === 'retryable').map(action => action.attempts);
  const producersReady = ['sealed', 'no-op'].includes(job.producers.core.state)
    && ['sealed', 'no-op'].includes(job.producers.wiki.state);
  const hasPendingAction = producersReady && Object.values(job.actions).some(action => action.status === 'pending');
  // A manifest with a sealed core but an absent wiki producer (the standalone
  // hook flow never registers one) must wait out the producer grace instead of
  // releasing as settled — otherwise the first worker exits, nothing respawns
  // it after the grace converts absent→no-op, and deferred actions (spawn-next
  // chain enqueue) stall until an unrelated SessionStart reconcile.
  const awaitingProducerGrace = Date.now() < Date.parse(job.producerGraceExpiresAt)
    && (job.producers.core.state === 'prepared'
      || (job.producers.core.state === 'absent' && ['sealed', 'no-op'].includes(job.producers.wiki.state))
      || job.producers.wiki.state === 'absent');
  if (!awaitingProducerGrace && retryableAttempts.length === 0 && !hasPendingAction) return;
  const delay = awaitingProducerGrace
    ? Math.max(1, Date.parse(job.producerGraceExpiresAt) - Date.now())
    : retryableAttempts.length > 0
      ? Math.min(30_000, 250 * 2 ** Math.min(Math.max(...retryableAttempts), 7))
      : 250;
  setTimeout(() => { void processSessionEndWorker(payload); }, delay);
}

/**
 * A job whose claim is refused by a still-bounded runner gets one retry once every such runner deadline has passed.
 * An owner proven dead or mismatched does not block that retry, because its reap is what the retry waits for.
 */
function retryAfterBoundedRunners(payload: SessionEndWorkerPayload, job: ReturnType<typeof readSessionEndJob>, ownerProvenStale: boolean): void {
  if (!job || (job.owner && !ownerProvenStale) || job.phase === 'complete') return;
  const now = Date.now();
  const deadlines = Object.values(job.actions)
    .filter(action => action.status === 'claimed' && action.runner && action.runner.phase !== 'terminal')
    .map(action => Date.parse(action.runner!.deadlineAt))
    .filter(deadline => deadline > now);
  if (deadlines.length === 0) return;
  setTimeout(() => { void processSessionEndWorker(payload); }, Math.max(...deadlines) - now + 1);
}

/**
 * A failed release returns null rather than throwing, and a worker that leaves
 * its own live owner record behind cannot be reaped or reclaimed until the next
 * SessionStart, so retry from the owner's current generation (#4844).
 */
async function releaseOwnedJob(payload: SessionEndWorkerPayload, nonce: string, generation: number, exitReason: string): Promise<ReturnType<typeof releaseSessionEndJob>> {
  let leaseGeneration = generation; const giveUpAt = Date.now() + RELEASE_RETRY_BUDGET_MS;
  for (const delay of [...RELEASE_RETRY_DELAYS_MS, null]) {
    const released = releaseSessionEndJob(payload.directory, payload.sessionId, nonce, leaseGeneration, exitReason);
    if (released) return released;
    const job = readSessionEndJob(payload.directory, payload.sessionId);
    if (job && job.owner?.nonce !== nonce) return null;
    if (job?.owner) leaseGeneration = job.owner.leaseGeneration;
    if (delay === null || Date.now() + delay + RELEASE_LOCK_WAIT_MS > giveUpAt) {
      recordSessionEndWorkerExit(payload.directory, { sessionId: payload.sessionId, pid: process.pid, outcome: 'release-failed', exitReason, ownerNonce: nonce, leaseGeneration, revision: job?.revision, phase: job?.phase });
      return null;
    }
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  }
  return null;
}

export async function processSessionEndWorker(payload: SessionEndWorkerPayload): Promise<void> {
  const deadlineAt = Date.now() + MAX_WORKER_MS; const nonce = randomUUID(); const identity = await getProcessStartIdentity(process.pid, Math.min(deadlineAt, Date.now() + 2_500));
  if (!identity) return;
  let claimed = claimSessionEndJob(payload.directory, payload.sessionId, nonce, identity, deadlineAt);
  let ownerProvenStale = false;
  if (!claimed) { ownerProvenStale = await reapIfProvenStale(payload, deadlineAt); claimed = claimSessionEndJob(payload.directory, payload.sessionId, nonce, identity, deadlineAt); }
  if (!claimed || !claimed.owner) {
    const job = readSessionEndJob(payload.directory, payload.sessionId);
    // A live owner that won the claim after our reap is working the job itself, so no retry is needed.
    const liveOwner = job?.owner != null && Date.now() < Date.parse(job.owner.leaseExpiresAt);
    retryAfterBoundedRunners(payload, job, ownerProvenStale && !liveOwner);
    return;
  }
  let admitted = readSessionEndJob(payload.directory, payload.sessionId);
  const graceExpired = admitted ? Date.now() >= Date.parse(admitted.producerGraceExpiresAt) : false;
  if (admitted && graceExpired) {
    recoverPreparedCoreProducer(payload.directory, payload.sessionId);
    failClosedExhaustedForegroundCleanup(payload.directory, payload.sessionId);
    failClosedMissingCoreProducer(payload.directory, payload.sessionId);
    admitted = readSessionEndJob(payload.directory, payload.sessionId);
  }
  let producerReady = Boolean(admitted && ['sealed', 'no-op'].includes(admitted.producers.core.state) && ['sealed', 'no-op'].includes(admitted.producers.wiki.state));
  let generation = claimed.owner.leaseGeneration;
  // Every loop exit that is not "all actions settled" leaves the job in
  // recoverable-failure; naming the exit is what makes that state diagnosable
  // from the manifest alone (issue #4076).
  let exitReason = 'actions-settled';
  try {
    for (const name of Object.keys(claimed.actions) as SessionEndActionName[]) {
      if (Date.now() >= deadlineAt) { exitReason = 'run-deadline-reached'; break; }
      const before = readSessionEndJob(payload.directory, payload.sessionId);
      if (!before || before.owner?.nonce !== nonce) { exitReason = before ? 'ownership-lost' : 'manifest-unreadable'; break; }
      if (!producerReady && (name !== 'foreground-cleanup' || !graceExpired || before.producers.core.state !== 'prepared')) continue;
      if (name === 'wiki-capture' && before.producers.wiki.state === 'absent') continue;
      // A session that started again is live: the chain link and notifications of the ended session do not run. The next end of this job runs them.
      if (END_SCOPED_ACTIONS.includes(name) && sessionResumedAfterJob(payload.directory, payload.sessionId)) {
        if (!expireResumedEndAction(payload.directory, payload.sessionId, nonce, name)) { exitReason = `resume-skip-failed-${name}`; break; }
        continue;
      }
      // One presence reading per job, taken before the action budget starts; both notification actions read it from the manifest.
      // An off-record session reads none: both notification actions return at once (endsOffRecord in index.ts). The job flag is
      // checked too, since the worker environment may not carry OMC_OFF_RECORD.
      const offRecord = isOffRecordEgress({ sessionId: payload.sessionId }) || before.actions.callback.payload?.offRecord === true;
      if (!offRecord && (name === 'callback' || name === 'notification') && before.presence === undefined && sessionEndPresenceNeeded(name)) {
        if (!recordSessionEndPresence(payload.directory, payload.sessionId, nonce, await readSessionEndPresence(deadlineAt))) { exitReason = 'presence-record-failed'; break; }
      }
      const owned = claimSessionEndAction(payload.directory, payload.sessionId, nonce, name, deadlineAt);
      const action = owned?.actions[name];
      if (!owned || !action || action.status !== 'claimed' || !action.runner) continue;
      const renewed = renewSessionEndLease(payload.directory, payload.sessionId, nonce, generation, deadlineAt);
      if (!renewed?.owner) { exitReason = 'lease-renew-failed-before-action'; break; }
      generation = renewed.owner.leaseGeneration;
      if (!markSessionEndActionRunner(payload.directory, payload.sessionId, nonce, name, action.runner.runnerNonce, 'started')) { exitReason = `runner-start-rejected-${name}`; break; }
      const stopWatchdog = armSessionEndActionWatchdog({ directory: payload.directory, jobId: owned.jobId, action: name, attempt: action.attempts, runnerNonce: action.runner.runnerNonce, deadlineAt: Math.min(deadlineAt, Date.now() + action.budgetMs) });
      const actionDeadline = Math.min(deadlineAt, Date.now() + action.budgetMs);
      let leaseLost = false;
      const heartbeatTimer = setInterval(() => { const renewedLease = renewSessionEndLease(payload.directory, payload.sessionId, nonce, generation, deadlineAt); if (!renewedLease?.owner) leaseLost = true; else generation = renewedLease.owner.leaseGeneration; }, 250);
      heartbeatTimer.unref();
      const authority: SessionEndActionAuthority = { jobId: owned.jobId, actionName: name, attempt: action.attempts, ownerNonce: nonce, runnerNonce: action.runner.runnerNonce };
      const result = await runSessionEndAction({ directory: payload.directory, sessionId: payload.sessionId, job: owned, actionName: name, action, ownerNonce: nonce, runnerNonce: action.runner.runnerNonce, deadlineAt: actionDeadline }, () => executeSessionEndAction(name, payload, authority));
      clearInterval(heartbeatTimer);
      stopWatchdog();
      if (leaseLost) { exitReason = `lease-lost-during-${name}`; break; }
      finishSessionEndAction(payload.directory, payload.sessionId, nonce, name, action.runner.runnerNonce, result.completed, result.code);
      if (name === 'foreground-cleanup' && result.completed) {
        recoverPreparedCoreProducer(payload.directory, payload.sessionId);
        const recovered = readSessionEndJob(payload.directory, payload.sessionId);
        producerReady = Boolean(recovered && ['sealed', 'no-op'].includes(recovered.producers.core.state) && ['sealed', 'no-op'].includes(recovered.producers.wiki.state));
      }
      const heartbeat = renewSessionEndLease(payload.directory, payload.sessionId, nonce, generation, deadlineAt);
      if (!heartbeat?.owner) { exitReason = `lease-renew-failed-after-${name}`; break; }
      generation = heartbeat.owner.leaseGeneration;
    }
  } finally {
    const released = await releaseOwnedJob(payload, nonce, generation, exitReason);
    const terminalized = failClosedExhaustedForegroundCleanup(payload.directory, payload.sessionId);
    reschedulePendingWorker(payload, terminalized ?? released ?? readSessionEndJob(payload.directory, payload.sessionId));
  }
}
/** Bounded fair SessionStart recovery based on durable tickets, not a directory page. */
export function reconcileSessionEndJobs(directory: string, sessionIds?: readonly string[]): void {
  const tickets = sessionIds ? [...sessionIds].slice(0, 4).map(sessionId => ({ sessionId, nonce: '' })) : claimSessionEndDiscoveryTickets(directory, 4);
  for (const ticket of tickets) {
    // Only manifests authenticated to this machine are reconciled; a committed/forged job is skipped (#6350).
    if (!readSessionEndJob(directory, ticket.sessionId)) {
      if (ticket.nonce) releaseSessionEndDiscoveryTicket(directory, ticket.sessionId, ticket.nonce, false);
      continue;
    }
    const spawned = spawnSessionEndWorker({ directory, sessionId: ticket.sessionId });
    if (ticket.nonce && !spawned) releaseSessionEndDiscoveryTicket(directory, ticket.sessionId, ticket.nonce, false);
  }
}
const workerIndex = process.argv.indexOf(WORKER_ARG);
if (workerIndex >= 0) { try { const payload = JSON.parse(process.argv[workerIndex + 1] ?? '') as SessionEndWorkerPayload; void processSessionEndWorker(payload); } catch { /* invalid child input exits naturally */ } }
