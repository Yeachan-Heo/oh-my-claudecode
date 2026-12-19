// The final advisor gate's GO as an approval receipt for HEAD. Called by the provider advisor (CommonJS) after a GO
// that passed the citation and freshness checks. Off unless OMC_FINALIZE=1.
import { recordReview, repoState } from './finalize-receipts.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';
import process from 'node:process';

/**
 * Records the GO of the repository at cwd as an approval for its HEAD. Returns true when the stored review approves HEAD;
 * a review that does not approve (for example a manual request for changes) is kept and returns false.
 */
export async function recordAdvisorGo(cwd) {
  if (process.env.OMC_FINALIZE !== '1') return false;
  const state = repoState(cwd, await resolveOmcStateRoot(cwd));
  if (!state.head) return false;
  const stored = recordReview(state.dir, { head: state.head, verdict: 'APPROVE', evidence: 'advisor final gate GO', source: 'advisor' });
  return stored.verdict === 'APPROVE';
}
