/* global process */

/**
 * Spend ceiling for the launches that hold a reservation in the agent pool: the start of a team (omc team) and the
 * status block of omc budget. Reservations live in the pool (scripts/lib/jev-pool.mjs), so agent launches and team
 * starts count against one ceiling. The admission rules are in scripts/lib/spend-admission.mjs.
 */

import { join } from 'node:path';
import { poolDir, readPoolState, refusalText, releaseAgentByToolUseId, reserveAgent } from './jev-pool.mjs';
import { measureSpend, spendPolicy, spendReason } from './spend-admission.mjs';

// The workers whose spend the usage ledger measures: Claude Code writes the transcripts the ledger reads.
const MEASURED_AGENT_TYPES = new Set(['claude']);

const refusal = (code, reason) => ({ ok: false, code, reason });

function reservedTokensOf(pool, unit) {
  if (unit !== 'tokens') return 0;
  return [...pool.alive, ...pool.pending].reduce((sum, entry) => sum + entry.boundTokens, 0);
}

/**
 * Admission of a team start: every worker reserves one launch bound, so the start is admitted with N bounds at once.
 * A worker that is not Claude Code is not in the usage ledger: hard mode refuses such a team, soft mode admits it with a
 * warning. Returns {ok: true, token, warnings} (token null without a ceiling), or {ok: false, code, reason}. The token
 * releases the reservation with releaseTeamStart once the start is over.
 */
export function admitTeamStart({ stateRoot, env = process.env, agentTypes, teamName = 'team', nowMs = Date.now() }) {
  const policy = spendPolicy(env);
  if (policy === null) return { ok: true, token: null, warnings: [] };
  const unmeasured = agentTypes.filter((type) => !MEASURED_AGENT_TYPES.has(String(type).trim().toLowerCase()));
  if (unmeasured.length > 0 && policy.mode === 'hard') {
    const reason = spendReason('spend_measurement_incomplete', {}, policy.unit);
    return refusal('spend_measurement_incomplete', reason);
  }
  const workers = agentTypes.length;
  // No transcript is given here: the figure is the ledger as of its last scan (see the ceiling docs in docs/REFERENCE.md).
  const measured = measureSpend({ stateRoot, policy, env, nowMs });
  const token = `team-${nowMs}-${Math.random().toString(36).slice(2, 10)}`;
  const dir = poolDir(env, join(stateRoot, 'state'));
  let result;
  try {
    result = reserveAgent({
      dir,
      toolUseId: token,
      subagentType: 'team',
      label: teamName,
      now: nowMs,
      env,
      spend: {
        ...policy,
        observed: measured.error ? { error: measured.error } : measured.observed,
        bound: policy.bound === null ? null : policy.bound * workers,
      },
    });
  } catch {
    return refusal('spend_measurement_unreadable', spendReason('spend_measurement_unreadable', {}, policy.unit));
  }
  if (result.ok === false && result.spend) {
    return refusal(result.spend.code, spendReason(result.spend.code, result.spend, policy.unit));
  }
  if (result.ok === false) return refusal('agent_pool_full', refusalText(result.occupied, result.limit));
  const warnings = [];
  if (result.warning) warnings.push(spendReason(result.warning, {}, policy.unit));
  if (unmeasured.length > 0) warnings.push(spendReason('spend_measurement_incomplete', {}, policy.unit));
  return { ok: true, token, warnings };
}

/** Releases the reservation of a team start. A null token (no ceiling) and a failed release are no-ops. */
export function releaseTeamStart({ stateRoot, env = process.env, token }) {
  if (!token) return false;
  try {
    return releaseAgentByToolUseId(poolDir(env, join(stateRoot, 'state')), token);
  } catch {
    return false;
  }
}

/**
 * The spend ceiling block of omc budget status: the ceiling, the window, the spend observed over the window, the
 * reservations still held (tokens only) and the headroom. Null without a ceiling. Reads only.
 */
export function spendStatusOf({ stateRoot, env = process.env, nowMs = Date.now() }) {
  const policy = spendPolicy(env);
  if (policy === null) return null;
  const base = { unit: policy.unit, ceiling: policy.ceiling, window: policy.window, mode: policy.mode };
  const measured = measureSpend({ stateRoot, policy, env, nowMs });
  let reserved;
  try {
    reserved = reservedTokensOf(readPoolState(poolDir(env, join(stateRoot, 'state')), nowMs), policy.unit);
  } catch {
    return { ...base, error: 'spend_measurement_unreadable' };
  }
  if (measured.error) return { ...base, error: measured.error };
  return { ...base, observed: measured.observed, reserved, headroom: policy.ceiling - measured.observed - reserved };
}
