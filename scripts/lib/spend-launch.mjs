/* global process */

/**
 * Spend ceiling for the launches that hold a reservation in the agent pool: the start of a team (omc team) and the
 * status block of omc budget. Reservations live in the pool (scripts/lib/jev-pool.mjs), so agent launches and team
 * starts count against one ceiling. The admission rules are in scripts/lib/spend-admission.mjs.
 *
 * A team holds one reservation (teamSpendToken) from its start until its shutdown. After a successful start the
 * reservation is committed as alive, so it counts while the workers run; a team that is gone without a shutdown
 * expires with the alive TTL of the pool.
 */

import { join } from 'node:path';
import { commitAgent, poolDir, readPoolState, refusalText, releaseAgentByToolUseId, reserveAgent } from './jev-pool.mjs';
import { invalidCeilingsOf, measureSpend, spendMode, spendPolicy, spendReason } from './spend-admission.mjs';

// The workers whose spend the usage ledger measures: Claude Code writes the transcripts the ledger reads.
const MEASURED_AGENT_TYPES = new Set(['claude']);

const refusal = (code, reason) => ({ ok: false, code, reason });

/** Pool token of the reservation of one team: the same token admits, commits and releases it. */
export function teamSpendToken(teamName) {
  return `team:${teamName}`;
}

function reservedTokensOf(pool, unit) {
  if (unit !== 'tokens') return 0;
  return [...pool.alive, ...pool.pending].reduce((sum, entry) => sum + entry.boundTokens, 0);
}

/**
 * Admission of a team start: every worker reserves one launch bound, so the start is admitted with N bounds at once.
 * A worker that is not Claude Code is not in the usage ledger: hard mode refuses such a team, soft mode admits it with a
 * warning. A ceiling variable set to an invalid value refuses the start in hard mode and warns in soft mode.
 * Returns {ok: true, warnings}, or {ok: false, code, reason}. Commit the reservation with commitTeamStart once the start
 * succeeded, and release it with releaseTeamStart at the team's shutdown or when the start fails.
 */
export function admitTeamStart({ stateRoot, env = process.env, agentTypes, teamName = 'team', nowMs = Date.now() }) {
  const invalid = invalidCeilingsOf(env);
  if (invalid.length > 0 && spendMode(env) === 'hard') {
    return refusal('spend_ceiling_invalid', spendReason('spend_ceiling_invalid', { name: invalid[0] }));
  }
  const invalidWarnings = invalid.map((name) => spendReason('spend_ceiling_invalid', { name }));
  const policy = spendPolicy(env);
  if (policy === null) return { ok: true, warnings: invalidWarnings };
  const unmeasured = agentTypes.filter((type) => !MEASURED_AGENT_TYPES.has(String(type).trim().toLowerCase()));
  if (unmeasured.length > 0 && policy.mode === 'hard') {
    const reason = spendReason('spend_measurement_incomplete', {}, policy.unit);
    return refusal('spend_measurement_incomplete', reason);
  }
  const workers = agentTypes.length;
  const measured = measureSpend({ stateRoot, policy, env, nowMs });
  const token = teamSpendToken(teamName);
  const dir = poolDir(env, join(stateRoot, 'state'));
  let result;
  try {
    result = reserveAgent({
      dir,
      sessionId: token,
      toolUseId: token,
      subagentType: 'team',
      label: teamName,
      now: nowMs,
      env,
      spend: {
        ...policy,
        observed: measured.error ? { error: measured.error, model: measured.model ?? null } : measured.observed,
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
  const warnings = [...invalidWarnings];
  if (result.warning) warnings.push(spendReason(result.warning, {}, policy.unit));
  if (unmeasured.length > 0) warnings.push(spendReason('spend_measurement_incomplete', {}, policy.unit));
  return { ok: true, warnings };
}

/**
 * Makes the reservation of a team alive once its start succeeded: it then counts until the team is shut down, not only
 * until the start is over. False when the team holds no reservation (no ceiling, or none was admitted).
 */
export function commitTeamStart({ stateRoot, env = process.env, teamName, nowMs = Date.now() }) {
  const token = teamSpendToken(teamName);
  return commitAgent(poolDir(env, join(stateRoot, 'state')), token, nowMs, { agentType: 'team', label: teamName, agentId: token });
}

/** Releases the reservation of a team at its shutdown, or when its start failed. False when there is none. */
export function releaseTeamStart({ stateRoot, env = process.env, teamName }) {
  try {
    return releaseAgentByToolUseId(poolDir(env, join(stateRoot, 'state')), teamSpendToken(teamName));
  } catch {
    return false;
  }
}

/**
 * The spend ceiling block of omc budget status: the ceiling, the window, the spend observed over the window, the
 * reservations still held (tokens only) and the headroom. Null without a ceiling. Reads only.
 * An invalid ceiling variable is reported as an error that names it.
 */
export function spendStatusOf({ stateRoot, env = process.env, nowMs = Date.now() }) {
  const policy = spendPolicy(env);
  if (policy === null) {
    const invalid = invalidCeilingsOf(env);
    return invalid.length > 0 ? { error: 'spend_ceiling_invalid', name: invalid[0] } : null;
  }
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
