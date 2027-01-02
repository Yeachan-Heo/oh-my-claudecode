import process from 'node:process';
import { resolveOmcStateRoot } from './state-root.mjs';
import { loadContextText } from './context-text-loader.mjs';

// The batch collect can wait on the provider after the hook stopped waiting for it. Its child exits at this multiple of its budget,
// counted from the message, so no collect outlives the hook by more than that. An exit mid-collect skips the release of the task
// lock; the holder is gone, so the next command takes the lock over as an orphan.
const BATCH_HARD_EXIT_FACTOR = 3;

// Runs one advisory step and returns its result; a failed step gives null, and the caller's output does not depend on it.
async function runStep({ step, options, deadline, budgetMs }) {
  let result = null;
  // Set by the batch step: the notice is cleared only after the hook has taken its line.
  let confirm = null;
  if (step === 'batch') {
    setTimeout(() => process.exit(0), budgetMs * BATCH_HARD_EXIT_FACTOR).unref();
  }
  try {
    if (step === 'rescan') {
      // Saves the memory; the parent reads the saved memory after this step settles, whatever its outcome.
      const { rescanProjectMemory } = await import('../project-memory-session.mjs');
      await rescanProjectMemory(options.sessionId, options.directory, deadline);
    } else if (step === 'wiki') {
      const { wikiIndexContext } = await import('../wiki-session-start.mjs');
      result = await wikiIndexContext(options.data);
    } else if (step === 'tree') {
      const { buildWorkspaceTree } = await import('./workspace-tree.mjs');
      result = buildWorkspaceTree(options.directory, { deadlineMs: options.deadlineMs, skipPaths: options.skipPaths });
    } else if (step === 'registers') {
      const { currentBranch, projectRegistersStartBlock } = await import('./project-registers.mjs');
      result = projectRegistersStartBlock(options.omcRoot, currentBranch(options.directory), await loadContextText());
    } else if (step === 'batch') {
      // The batch collect reads its own state root from the profile; it needs no state root of the advisory steps.
      const { batchAutocollectLine } = await import('./batch-autocollect.mjs');
      const notice = await batchAutocollectLine({ directory: options.directory, budgetMs });
      result = notice?.line ?? null;
      confirm = notice?.confirm ?? null;
    } else if (step === 'memory') {
      // The memory module's start answer (blocks, shown, waiting). The parent ends this step at its time limit, so a module that never
      // answers leaves the start without its context; a failure here gives null, as every step does.
      const { loadRecallBridge } = await import('./recall-bridge.mjs');
      const bridge = loadRecallBridge();
      result = bridge
        ? await bridge.sessionStartMemory({ cwd: options.directory, sessionId: options.sessionId, source: options.source, env: process.env })
        : null;
    } else if (step === 'repo-map') {
      const { repoMapStartBlock } = await import('./repo-map-start.mjs');
      result = repoMapStartBlock(options.directory, await resolveOmcStateRoot(options.directory), { budgetTokens: options.budgetTokens });
    } else {
      options.stateRoot ??= await resolveOmcStateRoot(options.directory);
      if (step === 'stale') {
        const { staleRunContext } = await import('../stale-run-reporter.mjs');
        result = await staleRunContext(options);
      } else if (step === 'reconcile') {
        const { runsReconciliationContext } = await import('../runs-reconciler.mjs');
        result = await runsReconciliationContext(options);
      } else if (step === 'media') {
        // Reads the notice only. The parent marks the jobs delivered once the notice is in its output (session-start.mjs).
        const { undeliveredNotice } = await import('./media-jobs.mjs');
        result = undeliveredNotice(options.stateRoot);
      }
    }
  } catch {
    // Advisory failures must not suppress restore or the sibling's output.
  }
  return { result, confirm };
}

// A message with an id is one of several steps the parent sends to this child: the reply is { id, result } and the child stays up for
// the next message. A message without an id is one step answered with its bare result; the child then ends, or waits for the batch ack.
// A child whose step never settles stays alive until the parent's limit ends it.
process.on('message', async (message) => {
  // The batch ack carries no step; the batch step reads it below.
  if (typeof message?.step !== 'string') return;
  const { id, ...request } = message;
  const { result, confirm } = await runStep(request);
  if (id !== undefined) {
    if (process.connected) process.send({ id, result }, () => {});
    return;
  }
  if (!process.connected) return;
  if (confirm === null) {
    // The reply is flushed before the channel closes, so the child exits right after it.
    process.send(result, () => {
      if (process.connected) process.disconnect();
    });
    return;
  }
  process.send(result, () => {});
  // The parent answers with an ack only while it still waits for this line. Without it (the parent stopped listening) the notice stays.
  await new Promise((done) => {
    process.once('disconnect', done);
    process.once('message', async (ackMessage) => {
      if (ackMessage?.ack === true) await confirm();
      if (process.connected) process.disconnect();
    });
  });
});
