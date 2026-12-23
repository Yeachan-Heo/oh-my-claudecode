import process from 'node:process';
import { resolveOmcStateRoot } from './state-root.mjs';
import { loadContextText } from './context-text-loader.mjs';

// Keep module loading and synchronous state reads off the SessionStart event loop.
process.once('message', async ({ step, options, deadline }) => {
  let result = null;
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
  if (process.connected) process.send(result, () => {});
});
