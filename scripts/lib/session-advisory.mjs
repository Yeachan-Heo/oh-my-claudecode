import process from 'node:process';
import { resolveOmcStateRoot } from './state-root.mjs';
import { loadContextText } from './context-text-loader.mjs';

// The batch collect can wait on the provider after the hook stopped waiting for it. Its child exits at this multiple of its budget,
// counted from the message, so no collect outlives the hook by more than that. An exit mid-collect skips the release of the task
// lock; the holder is gone, so the next command takes the lock over as an orphan.
const BATCH_HARD_EXIT_FACTOR = 3;

// Keep module loading and synchronous state reads off the SessionStart event loop.
process.once('message', async ({ step, options, deadline, budgetMs }) => {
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
    } else if (step === 'repo-map') {
      const { repoMapStartBlock } = await import('./repo-map-start.mjs');
      result = repoMapStartBlock(options.directory, await resolveOmcStateRoot(options.directory), { budgetTokens: options.budgetTokens });
    } else if (step === 'registers') {
      const { currentBranch, projectRegistersStartBlock } = await import('./project-registers.mjs');
      result = projectRegistersStartBlock(options.omcRoot, currentBranch(options.directory), await loadContextText());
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
  if (process.connected) process.send(result, () => {});
  // The parent answers with an ack only while it still waits for this line. Without it (the parent stopped listening) the notice stays.
  if (confirm !== null && process.connected) {
    await new Promise((done) => {
      process.once('disconnect', done);
      process.once('message', async (message) => {
        if (message?.ack === true) await confirm();
        if (process.connected) process.disconnect();
      });
    });
  }
});
