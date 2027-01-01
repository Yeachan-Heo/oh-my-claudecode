// The run cost limit of an unattended run. The tool gate (scripts/budget-gate.mjs) and the Stop hook
// (scripts/persistent-mode.mjs) judge through this module, so both see the same run.
//
// The limit comes from OMC_RUN_BUDGET_TOKENS and OMC_RUN_BUDGET_USD (process env, then the Claude settings
// env block) and from the run limit file that `omc budget usd <amount>` writes under the state root. When the
// env and the file both give a USD amount, the lower one applies. The file applies to every session when it
// has no session_id, otherwise only to that session.
//
// The spend counts from the start of the run: the later of the run's started_at and the moment the limit was set.
// The run is the live run the run limit file belongs to, or else the session's earliest live run. It covers the
// session's transcript and its subagent transcripts, nothing else.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { getClaudeConfigDir } from './config-dir.mjs';
import { unattendedRuns } from './unattended-mode.mjs';
import { decideBudgetPlan, readBudgetPlan } from './budget-plan.mjs';
import { costOf, pricesFor, readUsageRows, scanSessionUsage, sessionKey, sumRows } from './usage-ledger.mjs';

const BUDGET_VARIABLES = ['OMC_BUDGET_ENFORCE', 'OMC_RUN_BUDGET_TOKENS', 'OMC_RUN_BUDGET_USD', 'OMC_PRICING_FILE', 'OMC_AGENT_MAX_STEPS', 'OMC_LOOP_ACTION'];

/** Env block of the user settings, read on each call so a changed value applies to the running session. */
function settingsEnv() {
  try {
    const env = JSON.parse(readFileSync(join(getClaudeConfigDir(), 'settings.json'), 'utf8').replace(/^\uFEFF/, '')).env;
    return env && typeof env === 'object' && !Array.isArray(env) ? env : {};
  } catch {
    return {};
  }
}

/** Process env first, then the settings env block, for the budget variables only. */
export function budgetEnv() {
  const settings = settingsEnv();
  const env = {};
  for (const name of BUDGET_VARIABLES) {
    const value = process.env[name] ?? settings[name];
    if (typeof value === 'string') env[name] = value;
  }
  return env;
}

export function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** True when the spend ratio reaches a limit; the tolerance keeps an exact 90% or 100% (0.18 / 0.2 is 0.8999...) from falling short. */
export function reached(ratio, limit) {
  return ratio >= limit - 1e-9;
}

export function budgetGateStatePath(stateRoot, key) {
  return join(stateRoot, 'state', 'budget-gate', `${key}.json`);
}

/** Absolute path of the report the run writes when it reaches its limit. */
export function budgetReportPath(stateRoot) {
  return resolve(stateRoot, 'state', 'budget-report.md');
}

/** The run limit file written by `omc budget usd`: { usd, mode, session_id, started_at }, or null. */
export function readRunLimit(stateRoot) {
  try {
    const value = JSON.parse(readFileSync(join(stateRoot, 'state', 'run-limit.json'), 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && positiveNumber(value.usd) !== null ? value : null;
  } catch {
    return null;
  }
}

// A run limit file set this long before the run's start still belongs to that run (the skill may set it first).
const RUN_LIMIT_SLACK_MS = 10 * 60 * 1000;

/**
 * The run limit file applies only to the active run it was set for: the same mode, the same session when it has one,
 * and set no earlier than the run's start (less a slack). A finished run, another mode or another session never gets it.
 */
export function runLimitFileApplies(file, run, sessionId) {
  if (file === null || run === null || file.mode !== run.mode) return false;
  if (file.session_id != null && file.session_id !== sessionId) return false;
  if (run.startedAt === null) return true;
  const setAt = Date.parse(file.started_at);
  return Number.isFinite(setAt) && setAt >= Date.parse(run.startedAt) - RUN_LIMIT_SLACK_MS;
}

/** The run the limits count from: the live run the run limit file belongs to, else the earliest live run (null: none). */
function runOfLimits(file, runs, sessionId) {
  const fileRun = runs.find((run) => runLimitFileApplies(file, run, sessionId));
  return fileRun !== undefined ? { run: fileRun, fromFile: true } : { run: runs[0] ?? null, fromFile: false };
}

/**
 * The limits in force for one call of this session, with the run they count from (run is null when no run is live).
 * The run limit file applies to the live run of its mode, whichever other modes run beside it.
 */
export async function runLimitsOf(env, stateRoot, sessionId) {
  const file = readRunLimit(stateRoot);
  const { run, fromFile } = runOfLimits(file, unattendedRuns(stateRoot, sessionId), sessionId);
  const fileUsd = fromFile ? positiveNumber(file.usd) : null;
  const usd = [positiveNumber(env.OMC_RUN_BUDGET_USD), fileUsd].filter((value) => value !== null);
  return {
    run,
    // A run limit file applies hard enforcement unless OMC_BUDGET_ENFORCE says otherwise.
    enforce: env.OMC_BUDGET_ENFORCE || (fromFile ? 'hard' : 'shadow'),
    tokenBudget: positiveNumber(env.OMC_RUN_BUDGET_TOKENS),
    usdBudget: usd.length > 0 ? Math.min(...usd) : null,
    pricingFile: env.OMC_PRICING_FILE || undefined,
    limitSetAt: fromFile && typeof file.started_at === 'string' ? file.started_at : null,
  };
}

/** The moment (ms) from which the spend of the run counts; null when neither time is known. */
export function countFrom(runStartedAt, limitSetAt) {
  const times = [runStartedAt, limitSetAt].map((value) => (typeof value === 'string' ? Date.parse(value) : NaN)).filter(Number.isFinite);
  return times.length > 0 ? Math.max(...times) : null;
}

function inRun(ts, sinceMs) {
  if (sinceMs === null) return true;
  const time = Date.parse(ts);
  return Number.isFinite(time) && time >= sinceMs;
}

/**
 * Token and USD spend of the run; null when the transcripts cannot be read. costUsd is the sum over the priced rows:
 * a lower bound when `unpriced` lists models without a price. costUsd is null and `pricing` says why when the price
 * table is unreadable.
 */
export function runSpend(stateRoot, key, transcriptPath, sinceMs, usdBudget, pricingFile) {
  if (scanSessionUsage({ stateRoot, key, transcriptPath }) === null) return null;
  const rows = readUsageRows(stateRoot, { key }).filter((row) => inRun(row.ts, sinceMs));
  const tokens = sumRows(rows).total;
  if (usdBudget === null) return { tokens, costUsd: null, unpriced: [], pricing: null };
  let prices;
  try {
    prices = pricesFor(pricingFile);
  } catch (error) {
    return { tokens, costUsd: null, unpriced: [], pricing: `pricing file unreadable (${error instanceof Error ? error.message : String(error)})` };
  }
  let costUsd = 0;
  const unpriced = new Set();
  for (const row of rows) {
    if (sumRows([row]).total === 0) continue;
    const cost = costOf(row, prices);
    if (cost === null) unpriced.add(String(row.model ?? 'unknown'));
    else costUsd += cost;
  }
  return { tokens, costUsd, unpriced: [...unpriced].sort(), pricing: null };
}

/** Why the USD limit is not exact, with the models that have no price; null when it is exact. */
function usdNote(spend) {
  if (spend.pricing !== null) return `USD limit not checked: ${spend.pricing}`;
  if (spend.unpriced.length > 0) return `no price for ${spend.unpriced.join(', ')}; USD is a lower bound`;
  return null;
}

function readGateState(path) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    return state && typeof state === 'object' ? state : {};
  } catch {
    return {};
  }
}

function writeGateState(path, state) {
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), 'utf8');
  renameSync(tmp, path);
}

/**
 * The Stop reminder of a run at its limit: true only at the first Stop of that run. persistent-mode and budget-guard
 * both call it, so the run gets one block in total.
 */
export function claimStopReminder(stateRoot, sessionId, transcriptPath, sinceMs) {
  return claimOnce(budgetGateStatePath(stateRoot, sessionKey(sessionId, transcriptPath)), `stopReminded:${sinceMs ?? 0}`);
}

/** Sets a once-per-run flag in the gate state; true only the first time it is set. */
export function claimOnce(path, flag) {
  const state = readGateState(path);
  if (state[flag] === true) return false;
  state[flag] = true;
  writeGateState(path, state);
  return true;
}

/**
 * The verdict of the run in `limits` (from runLimitsOf), or null when no run is live or no limit is set.
 * exhausted: the spend reached 100% of a limit, or the budget plan stops the running goal.
 */
export async function assessRun({ stateRoot, sessionId, transcriptPath, limits }) {
  const run = limits.run;
  if (run === null) return null;
  const hasBudget = limits.tokenBudget !== null || limits.usdBudget !== null;
  const plan = limits.enforce === 'hard' && readBudgetPlan(stateRoot) !== null ? decideBudgetPlan({ stateRoot }) : null;
  if (!hasBudget && plan === null) return null;

  const key = sessionKey(sessionId, transcriptPath);
  const sinceMs = countFrom(run.startedAt, limits.limitSetAt);
  const spend = hasBudget ? runSpend(stateRoot, key, transcriptPath, sinceMs, limits.usdBudget, limits.pricingFile) : null;
  const usdExact = spend === null || limits.usdBudget === null || (spend.pricing === null && spend.unpriced.length === 0);
  const note = spend !== null && limits.usdBudget !== null ? usdNote(spend) : null;
  // USD cannot be checked and the call is refused at 100%, so the cost cap is never skipped silently. That holds for an
  // unreadable price file, and for a model without a price when no token limit stands in for it.
  const usdBlind = spend !== null && limits.usdBudget !== null && !usdExact && (limits.tokenBudget === null || spend.pricing !== null);
  const ratios = [];
  if (spend !== null && limits.tokenBudget !== null) ratios.push(spend.tokens / limits.tokenBudget);
  if (spend !== null && limits.usdBudget !== null && spend.costUsd !== null) ratios.push(spend.costUsd / limits.usdBudget);
  const ratio = usdBlind ? 1 : ratios.length > 0 ? Math.max(...ratios) : 0;
  const percent = Math.round(ratio * 100);
  const planBlocked = plan !== null && plan.decision !== 'eligible';
  const detail = spend === null
    ? 'transcript unavailable; no estimate attempted'
    : `~${spend.tokens} tokens${limits.tokenBudget !== null ? `/${limits.tokenBudget}` : ''}${spend.costUsd !== null && limits.usdBudget !== null ? `, ~${spend.costUsd.toFixed(4)} USD/${limits.usdBudget}` : ''} (${percent}%)`;
  return {
    mode: run.mode,
    sinceMs,
    ratio,
    percent,
    detail,
    note,
    usdBlind,
    priceFileBroken: spend !== null && spend.pricing !== null,
    plan,
    planBlocked,
    exhausted: (spend !== null && reached(ratio, 1)) || planBlocked,
    reportPath: budgetReportPath(stateRoot),
  };
}

export const RAISE_HINT = 'To raise the limit, the user runs: omc budget usd <amount>.';

/**
 * The fix for a cost limit that cannot be checked, or null. Raising the USD limit does not unblock such a run,
 * so the advice names only this fix. A model without a price and no token limit gets the token limit; an unreadable
 * price file always gets the price file.
 */
export function blindFix(verdict) {
  if (verdict.planBlocked || !verdict.usdBlind) return null;
  return verdict.priceFileBroken ? 'fix OMC_PRICING_FILE' : 'set OMC_RUN_BUDGET_TOKENS';
}

/**
 * Stop-side verdict: null unless the run is exhausted under hard enforcement. remind is true at the first Stop of
 * that run, which gets one reminder to write the report; every later Stop of the same run is released.
 */
export async function stopVerdict({ stateRoot, sessionId, transcriptPath }) {
  const limits = await runLimitsOf(budgetEnv(), stateRoot, sessionId);
  if (limits.enforce !== 'hard') return null;
  const verdict = await assessRun({ stateRoot, sessionId, transcriptPath, limits });
  if (verdict === null || !verdict.exhausted) return null;
  const remind = claimStopReminder(stateRoot, sessionId, transcriptPath, verdict.sinceMs);
  const fix = blindFix(verdict);
  const why = fix !== null ? `Run cost limit cannot be checked in ${verdict.mode}; ${fix}.` : `Run budget reached (${verdict.percent}%) in ${verdict.mode}.`;
  return {
    mode: verdict.mode,
    remind,
    reason: `${why} Write the budget report to ${verdict.reportPath} and stop; this run ends at the next Stop.${fix === null ? ` ${RAISE_HINT}` : ''}`,
  };
}
