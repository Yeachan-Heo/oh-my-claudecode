// The final advisor gate's GO as an approval receipt for HEAD. Called by the provider advisor (CommonJS) after a GO
// that passed the citation and freshness checks. Off unless OMC_FINALIZE=1.
import { gitHead, recordReview } from './finalize-receipts.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';
import process from 'node:process';

/** Returns true when a receipt was written. Nothing is written without the switch or without a commit. */
export async function recordAdvisorGo(cwd) {
  if (process.env.OMC_FINALIZE !== '1') return false;
  const head = gitHead(cwd);
  if (!head) return false;
  const omcRoot = await resolveOmcStateRoot(cwd);
  recordReview(omcRoot, { head, verdict: 'APPROVE', evidence: 'advisor final gate GO', source: 'advisor' });
  return true;
}
