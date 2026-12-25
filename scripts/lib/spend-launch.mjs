/* global process */

/**
 * Spend ceiling for the launches that hold a reservation in the agent pool: the start of a team (omc team) and the
 * status block of omc budget. Reservations live in the pool (scripts/lib/jev-pool.mjs), so agent launches and team
 * starts count against one ceiling. The admission rules are in scripts/lib/spend-admission.mjs.
 *
 * A team start holds one reservation from its admission until the team's shutdown. The reservation is alive from the
 * admission on, so a start longer than the pending TTL keeps its bound. A team that is gone without a shutdown expires with
 * the alive TTL of the pool (24 hours); a start that dies before its release keeps the bound until then, so the ceiling
 * over-counts rather than under-counts.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { commitAgent, poolDir, readPoolState, refusalText, releaseAgent, releaseAgentByToolUseId, reserveAgent } from './jev-pool.mjs';
import { invalidCeilingsOf, measureSpend, spendMode, spendPolicy, spendReason } from './spend-admission.mjs';

// The workers whose spend the usage ledger measures: Claude Code writes the transcripts the ledger reads.
const MEASURED_AGENT_TYPES = new Set(['claude']);

const refusal = (code, reason) => ({ ok: false, code, reason });

/**
 * Pool token of one team, stored as the tool_use_id of its reservations: the shutdown releases by it, from any process. It names
 * the state root of the team (canonicalTeamOmcRoot of the directory it was started from), so a team of the same name in another
 * state root holds its own reservation, and a release for another state root does not touch it.
 * The session_id of a reservation is the startId of one start (the token plus a random part): parallel starts of one team name
 * take the same token, and a failed one releases only its own reservation.
 */
export function teamSpendToken(teamStateRoot, teamName) {
  return `team:${JSON.stringify([teamStateRoot, teamName])}`;
}

function reservedTokensOf(pool, unit) {
  if (unit !== 'tokens') return 0;
  return [...pool.alive, ...pool.pending].reduce((sum, entry) => sum + entry.boundTokens, 0);
}

/**
 * Admission of a team start: every worker reserves one launch bound (and, in hard mode, one response margin), so the start is
 * admitted with N of each at once.
 * A worker that is not Claude Code is not in the usage ledger: hard mode refuses such a team, soft mode admits it with a
 * warning. A ceiling variable set to an invalid value refuses the start in hard mode and warns in soft mode.
 * Returns {ok: true, warnings, startId}, or {ok: false, code, reason}; without a ceiling there is no reservation and no startId.
 * The reservation is alive from here on: release it with releaseTeamStart and the startId when the start fails, and without one
 * at the team's shutdown (shutdownTeamV2).
 */
export function admitTeamStart({ stateRoot, teamStateRoot, env = process.env, agentTypes, teamName = 'team', nowMs = Date.now() }) {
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
  const token = teamSpendToken(teamStateRoot, teamName);
  const startId = `${token}#${randomUUID()}`;
  const dir = poolDir(env, join(stateRoot, 'state'));
  let result;
  try {
    result = reserveAgent({
      dir,
      sessionId: startId,
      toolUseId: token,
      subagentType: 'team',
      label: teamName,
      now: nowMs,
      env,
      spend: {
        ...policy,
        observed: measured.error ? { error: measured.error, model: measured.model ?? null, name: measured.name ?? null } : measured.observed,
        bound: policy.bound === null ? null : policy.bound * workers,
        margin: policy.margin * workers,
      },
    });
  } catch {
    return refusal('spend_measurement_unreadable', spendReason('spend_measurement_unreadable', {}, policy.unit));
  }
  if (result.ok === false && result.spend) {
    return refusal(result.spend.code, spendReason(result.spend.code, result.spend, policy.unit));
  }
  if (result.ok === false) return refusal('agent_pool_full', refusalText(result.occupied, result.limit));
  // Alive at once: a pending reservation expires after 2 minutes, and a start can run longer. A commit that cannot be made
  // refuses the start, since the team would run without its bound.
  if (!commitAgent(dir, startId, nowMs, { agentType: 'team', label: teamName, agentId: startId })) {
    releaseTeamStart({ stateRoot, teamStateRoot, env, teamName, startId });
    return refusal('spend_pool_lock_busy', spendReason('spend_pool_lock_busy'));
  }
  const warnings = [...invalidWarnings];
  if (result.warning) warnings.push(spendReason(result.warning, {}, policy.unit));
  if (unmeasured.length > 0) warnings.push(spendReason('spend_measurement_incomplete', {}, policy.unit));
  return { ok: true, warnings, startId };
}

/**
 * With a startId, releases the reservation of that one start (it failed). Without one, releases every reservation of the team
 * (its shutdown). False when there is none.
 */
export function releaseTeamStart({ stateRoot, teamStateRoot, env = process.env, teamName, startId }) {
  try {
    const dir = poolDir(env, join(stateRoot, 'state'));
    return startId ? releaseAgent(dir, startId) : releaseAgentByToolUseId(dir, teamSpendToken(teamStateRoot, teamName));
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
