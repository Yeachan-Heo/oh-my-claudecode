import { describe, it, expect } from 'vitest';
import { startupActivitySignal } from '../pane-readiness.js';
import { providerExitErrorFromPane } from '../provider-exit-errors.js';
import { getWorkerStartupEvidencePolicy } from '../runtime-v2.js';
import type { CliAgentType } from '../model-contract.js';
import type { CustomProviderName } from '../providers.js';

const mycli = 'mycli' as CustomProviderName as CliAgentType;

describe('custom provider fallbacks in per-provider tables', () => {
  it('reads the shared pane patterns, with no startup activity signal', () => {
    expect(startupActivitySignal('codex')).toBe('busy_line');
    expect(startupActivitySignal(mycli)).toBeNull();
  });

  it('reports no provider exit code for a custom provider', () => {
    const pane = [
      'launch-attempts/attempt-1/bootstrap.json',
      'Error: Not signed in',
    ].join('\n');
    expect(providerExitErrorFromPane('grok', 'attempt-1', pane)).toBe('grok_not_signed_in');
    expect(providerExitErrorFromPane(mycli, 'attempt-1', pane)).toBeUndefined();
  });

  it('gives a custom provider the external startup policy with no engaged recheck', () => {
    expect(getWorkerStartupEvidencePolicy(mycli)).toEqual({
      initialBudgetMs: 30_000,
      finalRecheckBudgetMs: 1_000,
      resubmitAttempts: 0,
      resubmitBudgetMs: 0,
      engagedPaneRecheckBudgetMs: 0,
    });
    expect(getWorkerStartupEvidencePolicy('codex').engagedPaneRecheckBudgetMs).toBe(30_000);
  });
});
