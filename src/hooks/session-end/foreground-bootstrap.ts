import { prepareSessionEndManifest } from './cleanup-manifest.js';
import { planChainEnqueue, recordChainDecision } from './chain-enqueuer.js';
import { resolveToWorktreeRoot, validateSessionId, withProjectIdentifierScope } from '../../lib/worktree-paths.js';
import { recordSkillCuratorSessionEnd } from '../learner/curator.js';

// The SessionEnd hook (scripts/session-end.mjs) imports the marker writer through this tracked module.
export { recordTeamLeaderTransition } from './team-leader-transition.js';

export interface SessionEndBootstrapInput { session_id: string; transcript_path: string; cwd: string; permission_mode: string; hook_event_name: 'SessionEnd'; reason: 'clear' | 'resume' | 'logout' | 'prompt_input_exit' | 'other'; }
export interface SessionEndBootstrapResult { continue: true; }

/**
 * Publish the durable core cleanup intent (without sealing it) and hand off
 * to the existing worker. Core stays `prepared`, not `sealed`: sealing is
 * the worker's job via `recoverPreparedCoreProducer`, performed only after
 * `foreground-cleanup` durably completes. Sealing here would leave
 * `producers.core.state !== 'prepared'` permanently, which blocks the
 * worker's producer-grace bypass for `foreground-cleanup` and stalls the job.
 */
export async function publishSessionEndBootstrap(input: SessionEndBootstrapInput): Promise<SessionEndBootstrapResult> {
  validateSessionId(input.session_id);
  recordSkillCuratorSessionEnd(input.session_id, Date.now());
  const directory = resolveToWorktreeRoot(input.cwd);
  // Plugin installs route SessionEnd here (hooks/hooks.json → scripts/session-end.mjs),
  // so the chain enqueue must happen on this path — the standalone settings.json
  // forwarder (processSessionEnd) is not registered when plugin hooks are enabled.
  const chain = planChainEnqueue(directory, input.session_id, input.reason);
  const payload = chain
    ? { transcriptPath: input.transcript_path, cwd: input.cwd, reason: input.reason, input, initialTeamNames: [], chain }
    : { transcriptPath: input.transcript_path, cwd: input.cwd, reason: input.reason, input, initialTeamNames: [] };
  const prepared = prepareSessionEndManifest(directory, input.session_id, payload);
  if (!prepared || prepared === 'busy') {
    // The enqueuer already recorded 'enqueued'; without a manifest (another
    // writer holds the lease) nothing will ever execute that chain. Record the
    // stall so the audit trail names it instead of showing a phantom enqueue.
    if (chain) {
      recordChainDecision(directory, {
        decision: 'manifest-unavailable',
        sessionId: input.session_id,
        intentId: chain.intentId,
      });
    }
    // Without a job nobody else does the local cleanup and the summary, and they do not need one. A process that holds
    // the job does them itself, and can still need the state that the cleanup removes.
    // Metrics are read before cleanup removes the state they come from. The summary is written
    // first, so a cleanup that fails or is killed keeps it.
    if (!prepared) await withProjectIdentifierScope(async () => {
      const local = await import('./index.js').catch(() => null);
      if (!local) return;
      try {
        const metrics = local.recordSessionMetrics(directory, input);
        local.exportSessionSummary(directory, metrics);
      } catch { /* the summary never blocks session end */ }
      try { await local.runForegroundSessionEndCleanup(directory, input.session_id, false); } catch { /* local cleanup never blocks session end */ }
    });
    return { continue: true };
  }
  const { spawnSessionEndWorker } = await import('./worker.js');
  // A failed worker spawn is equally silent: the chain payload is durable but
  // no executor will pick it up. Name it in the same trail.
  if (!spawnSessionEndWorker({ directory, sessionId: input.session_id }) && chain) {
    recordChainDecision(directory, {
      decision: 'worker-spawn-failed',
      sessionId: input.session_id,
      intentId: chain.intentId,
    });
  }
  return { continue: true };
}

export default publishSessionEndBootstrap;
