/* global process, Buffer */

/**
 * Spend admission for new agent launches (opt-in). The switch is a ceiling: OMC_SPEND_CEILING_TOKENS
 * or OMC_SPEND_CEILING_USD. Without a ceiling nothing here reads the ledger or the transcripts.
 *
 * A launch is admitted when the spend measured over the window, plus the bounds of the launches
 * that still hold a slot, plus this launch's own bound, stays within the ceiling. A configured
 * number is not a bound by itself: a launch with no OMC_SPEND_LAUNCH_BOUND_TOKENS has no bound.
 * Soft mode admits it with a warning, hard mode refuses it. Hard mode also reserves the response
 * margin (OMC_SPEND_RESPONSE_MARGIN_TOKENS) on top of the bound, for the last answer of the agent.
 *
 * The spend of a session counts its subagents too: the transcripts under `<session>/subagents/` are read with the session's own.
 * Unmeasured spend is not zero: a transcript or a ledger row that cannot be read refuses the launch.
 * A USD ceiling has no token bound, so it never reserves tokens and cannot be enforced on a subagent; in hard mode
 * a USD ceiling refuses every launch (spend_usd_hard_unsupported), because nothing can stop a launch by dollars.
 *
 * In hard mode the only executable bound on a subagent is its own stop: budget-gate.mjs calls
 * subagentLaunchStop for each tool call of a subagent and stops it once its spend reached the bound.
 *
 * The admission rules follow the measured-spend notes of loopx (Apache-2.0); the code is written for
 * the OMC usage ledger in scripts/lib/usage-ledger.mjs.
 */

import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { costOf, loadPricing, millisOf, readUsageRows, scanTranscript, sessionKey, sumRows, sumSince } from './usage-ledger.mjs';

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_MS = { '24h': 24 * HOUR_MS, '7d': 7 * 24 * HOUR_MS };
const DEFAULT_MARGIN_TOKENS = 32000;
const REASON_LIMIT_BYTES = 300;
const SAFE_AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SUBAGENT_TRANSCRIPT = /^agent-([A-Za-z0-9_-]{1,128})\.jsonl$/;

const MESSAGES = {
  spend_ceiling_exceeded: (r, unit) => `${r.spent} spent and reserved, plus ${r.reserve} for this launch, is over ${r.ceiling} ${unit} in the window`,
  spend_launch_bound_unavailable: () => 'no launch bound: set OMC_SPEND_LAUNCH_BOUND_TOKENS',
  spend_launch_bound_exceeded: (r) => `this agent spent ${r.spent} tokens, its bound is ${r.bound}`,
  spend_measurement_unreadable: () => 'the usage ledger or the transcript cannot be read',
  spend_measurement_incomplete: () => 'workers of this CLI are not measured by the usage ledger',
  spend_price_unknown: () => 'a model has no price: set OMC_PRICING_FILE with a price for every model',
  spend_usd_hard_unsupported: () => 'a USD ceiling cannot be enforced in hard mode: use OMC_SPEND_CEILING_TOKENS',
  spend_pool_lock_busy: () => 'the agent pool is busy with another launch: retry this one',
};

function capBytes(text, limit) {
  let out = text;
  while (Buffer.byteLength(out, 'utf8') > limit) out = out.slice(0, -1);
  return out;
}

function positiveInteger(value) {
  const raw = String(value ?? '').trim();
  if (!/^[0-9]{1,15}$/.test(raw)) return null;
  const number = Number(raw);
  return number > 0 ? number : null;
}

function positiveNumber(value) {
  const raw = String(value ?? '').trim();
  if (!/^[0-9]+(\.[0-9]+)?$/.test(raw)) return null;
  const number = Number(raw);
  return number > 0 ? number : null;
}

/**
 * The spend policy from the environment, or null when no ceiling is set. Tokens win when both
 * ceilings are set. Unknown OMC_SPEND_WINDOW values use 24h; any mode other than hard is soft.
 */
export function spendPolicy(env = process.env) {
  const tokens = positiveInteger(env?.OMC_SPEND_CEILING_TOKENS);
  const usd = positiveNumber(env?.OMC_SPEND_CEILING_USD);
  if (tokens === null && usd === null) return null;
  const window = env?.OMC_SPEND_WINDOW === '7d' ? '7d' : '24h';
  const marginRaw = String(env?.OMC_SPEND_RESPONSE_MARGIN_TOKENS ?? '').trim();
  return {
    unit: tokens !== null ? 'tokens' : 'usd',
    ceiling: tokens !== null ? tokens : usd,
    window,
    windowMs: WINDOW_MS[window],
    mode: env?.OMC_SPEND_MODE === 'hard' ? 'hard' : 'soft',
    bound: positiveInteger(env?.OMC_SPEND_LAUNCH_BOUND_TOKENS),
    margin: /^[0-9]{1,15}$/.test(marginRaw) ? Number(marginRaw) : DEFAULT_MARGIN_TOKENS,
  };
}

function verdict(decision, code, { warning = false, reserve = 0, spent = 0, ceiling = 0 } = {}) {
  return { decision, code, warning, reserve, spent, ceiling };
}

/**
 * The text of a refusal or warning: `[SPEND] <code> <detail>`, under 300 bytes. `result` carries the
 * numbers of spendReason; `unit` names the ceiling unit.
 */
export function spendReason(code, result = {}, unit = 'tokens') {
  const message = MESSAGES[code];
  const detail = message ? message(result, unit) : '';
  return capBytes(`[SPEND] ${code}${detail ? ` ${detail}` : ''}`, REASON_LIMIT_BYTES);
}

export function formatSpendReason(result, unit = 'tokens') {
  return spendReason(result.code, result, unit);
}

/**
 * The admission of one launch. `observed` is the spend measured over the window (a number), or
 * `{ error: code }` when it could not be measured. `reservations` are the bounds, in tokens, of the
 * launches that still hold a slot. The reservation is `bound`, plus the margin in hard mode.
 * Returns {decision: 'allow'|'deny', code, warning, reserve, spent, ceiling}; `warning` is true when a
 * soft-mode launch without a bound is admitted, and `code` then names that warning.
 * The reservations are not reduced by the spend their agents already show in `observed`: a running agent counts
 * twice (its spend, then its full bound). That is the conservative side, and it is kept on purpose.
 */
export function admit({ ceiling, unit, mode, observed, reservations = [], bound = null, margin = 0 }) {
  if (observed !== null && typeof observed === 'object') return verdict('deny', observed.error);
  const launchBound = unit === 'tokens' ? bound : null;
  const reserved = unit === 'tokens' ? reservations.reduce((sum, value) => sum + value, 0) : 0;
  const spent = observed + reserved;
  if (unit === 'usd' && mode === 'hard') return verdict('deny', 'spend_usd_hard_unsupported', { spent, ceiling });
  if (launchBound === null) {
    if (mode === 'hard') return verdict('deny', 'spend_launch_bound_unavailable', { spent, ceiling });
    if (spent >= ceiling) return verdict('deny', 'spend_ceiling_exceeded', { spent, ceiling });
    return verdict('allow', 'spend_launch_bound_unavailable', { warning: true, spent, ceiling });
  }
  const reserve = launchBound + (mode === 'hard' ? margin : 0);
  if (spent + reserve > ceiling) return verdict('deny', 'spend_ceiling_exceeded', { spent, ceiling, reserve });
  return verdict('allow', null, { spent, ceiling, reserve });
}

/** Folder of the subagent transcripts of a session: `<session>/subagents/`, next to `<session>.jsonl`. */
function subagentFolder(transcriptPath) {
  return join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), 'subagents');
}

/** The subagent transcripts of a session as {agent, path}. Throws when the folder exists and cannot be read. */
function subagentTranscripts(transcriptPath) {
  const folder = subagentFolder(transcriptPath);
  if (!existsSync(folder)) return [];
  const found = [];
  for (const name of readdirSync(folder)) {
    const match = SUBAGENT_TRANSCRIPT.exec(name);
    if (match) found.push({ agent: match[1], path: join(folder, name) });
  }
  return found;
}

/**
 * The spend of the window measured now, after the session's transcript and the transcripts of its subagents were read into
 * the ledger. Returns {observed} (tokens, or USD for a USD ceiling) or {error: code}. A transcript that is given and cannot
 * be read, a ledger with a line that is not JSON, or a model without a price is an error.
 * Only the caller decides whether to call this: with no policy nothing is read here.
 */
export function measureSpend({ stateRoot, policy, sessionId = null, transcriptPath = null, env = process.env, nowMs = Date.now() }) {
  if (transcriptPath) {
    const key = sessionKey(sessionId, transcriptPath);
    if (scanTranscript({ stateRoot, key, transcriptPath }) === null) return { error: 'spend_measurement_unreadable' };
    let subagents;
    try {
      subagents = subagentTranscripts(transcriptPath);
    } catch {
      return { error: 'spend_measurement_unreadable' };
    }
    for (const { agent, path } of subagents) {
      if (scanTranscript({ stateRoot, key, transcriptPath: path, agent }) === null) return { error: 'spend_measurement_unreadable' };
    }
  }
  let rows;
  try {
    rows = readUsageRows(stateRoot, { strict: true });
  } catch {
    return { error: 'spend_measurement_unreadable' };
  }
  const since = nowMs - policy.windowMs;
  if (policy.unit === 'tokens') return { observed: sumSince(rows, since, Number.POSITIVE_INFINITY) };
  let prices = null;
  try {
    prices = env?.OMC_PRICING_FILE ? loadPricing(env.OMC_PRICING_FILE) : null;
  } catch {
    prices = null;
  }
  if (prices === null) return { error: 'spend_price_unknown' };
  let usd = 0;
  for (const row of rows) {
    const ms = millisOf(row.ts);
    if (ms === null || ms < since) continue;
    const cost = costOf(row, prices);
    if (cost === null) return { error: 'spend_price_unknown' };
    usd += cost;
  }
  return { observed: usd };
}

/** Transcript of one subagent: `<session>/subagents/agent-<id>.jsonl` next to `<session>.jsonl`. */
export function subagentTranscriptPath(transcriptPath, agentId) {
  return join(subagentFolder(transcriptPath), `agent-${agentId}.jsonl`);
}

/**
 * Hard mode, per tool call of a subagent: null while the agent is under its bound. Otherwise
 * {code, reason}: `spend_launch_bound_exceeded` when its own spend reached the bound, or
 * `spend_launch_bound_unavailable` when its transcript exists but cannot be read (or no transcript
 * path or agent id is given). A subagent transcript that is not written yet counts as zero.
 * Reads only the subagent's transcript, incrementally, into the session's ledger.
 */
export function subagentLaunchStop({ stateRoot, sessionId = null, transcriptPath, agentId, bound }) {
  const unavailable = { code: 'spend_launch_bound_unavailable', reason: spendReason('spend_launch_bound_unavailable') };
  if (!transcriptPath || typeof agentId !== 'string' || !SAFE_AGENT_ID.test(agentId)) return unavailable;
  const key = sessionKey(sessionId, transcriptPath);
  const file = subagentTranscriptPath(transcriptPath, agentId);
  if (existsSync(file) && scanTranscript({ stateRoot, key, transcriptPath: file, agent: agentId }) === null) return unavailable;
  let rows;
  try {
    rows = readUsageRows(stateRoot, { key }).filter((row) => row.agent === agentId);
  } catch {
    return unavailable;
  }
  const spent = sumRows(rows).total;
  if (spent < bound) return null;
  return { code: 'spend_launch_bound_exceeded', reason: spendReason('spend_launch_bound_exceeded', { spent, bound }) };
}
