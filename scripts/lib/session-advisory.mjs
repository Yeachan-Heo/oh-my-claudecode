import process from 'node:process';

// Keep module loading and synchronous state reads off the SessionStart event loop.
process.once('message', async ({ step, options }) => {
  let result = null;
  try {
    if (step === 'stale') {
      const { staleRunContext } = await import('../stale-run-reporter.mjs');
      result = await staleRunContext(options);
    } else if (step === 'reconcile') {
      const { runsReconciliationContext } = await import('../runs-reconciler.mjs');
      result = await runsReconciliationContext(options);
    }
  } catch {
    // Advisory failures must not suppress restore or the sibling's output.
  }
  process.send(result);
});
