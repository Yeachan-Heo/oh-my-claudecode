#!/usr/bin/env node
/* global process, Buffer */

/**
 * PreToolUse: run-budget gate, agent step limit and repeated-call action.
 *
 * Hard budget (OMC_BUDGET_ENFORCE=hard, with OMC_RUN_BUDGET_TOKENS and/or
 * OMC_RUN_BUDGET_USD, in an active unattended mode):
 *   90% of the budget   additionalContext once per session (the model sees it;
 *                       a systemMessage reaches the user only)
 *   100% of the budget  every tool is denied except Read, Glob, Grep and a Write
 *                       of <state>/budget-report.md, so the run can end with a report
 *   a plan (omc budget) that stops the running goal denies the same way
 * The spend counts the main transcript and the subagent transcripts of the session.
 * USD is a lower bound when a model has no price: the denial and the enforcement
 * log say so. A row without tokens (for example '<synthetic>') costs nothing.
 * OMC_BUDGET_ENFORCE=shadow only writes the would-deny judgments to the
 * enforcement shadow log.
 *
 * Spend ceiling in hard mode (OMC_SPEND_MODE=hard with OMC_SPEND_LAUNCH_BOUND_TOKENS, scripts/lib/spend-admission.mjs): a subagent
 * (agent_id present) whose own spend reached its launch bound gets continue false with a deny, which stops only that subagent.
 *
 * OMC_AGENT_MAX_STEPS=N: a subagent (agent_id present) may make N tool calls;
 * the next one is denied with a request to return its result to the parent.
 * The main session is not limited.
 *
 * OMC_LOOP_ACTION=ask|deny: when the repeat counter of the PostToolUse warning
 * hook (scripts/tool-loop-warning.mjs) has reached its threshold and the call
 * repeats the last recorded call, the call gets permissionDecision ask or deny.
 * The budget is judged first: a call the budget denies is denied, never asked.
 * The action needs that hook registered; without its state it does nothing.
 * The repeat-action idea follows Kilo's doom_loop permission (MIT, its
 * cost-controls-and-usage-safeguards docs).
 *
 * Every output is one JSON object on stdout. Denial reasons stay under 400 bytes.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { logEnforcement } from './lib/enforcement-log.mjs';
import { activeUnattendedMode } from './lib/unattended-mode.mjs';
import { costOf, loadPricing, readUsageRows, scanSessionUsage, sessionKey, sumRows } from './lib/usage-ledger.mjs';
import { spendPolicy, subagentLaunchStop } from './lib/spend-admission.mjs';
import { decideBudgetPlan, readBudgetPlan } from './lib/budget-plan.mjs';
import { callSignature, isExempt, loopWarningConfig, readState, resolveStatePath } from './tool-loop-warning.mjs';

const REASON_LIMIT_BYTES = 400;
const CONTEXT_LIMIT_BYTES = 160;
const ALLOWED_TOOLS = new Set(['Read', 'Glob', 'Grep']);

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function capBytes(text, limit) {
  let out = text;
  while (Buffer.byteLength(out, 'utf8') > limit) out = out.slice(0, -1);
  return out;
}

function emit(hookSpecificOutput) {
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...hookSpecificOutput } })}\n`);
}

// continue false stops only the subagent that makes the call (the rest of the session keeps running).
function stopSubagent(reason) {
  process.stdout.write(`${JSON.stringify({ continue: false, stopReason: reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: capBytes(reason, REASON_LIMIT_BYTES) } })}\n`);
}

function decide(permissionDecision, reason) {
  emit({ permissionDecision, permissionDecisionReason: capBytes(reason, REASON_LIMIT_BYTES) });
}

function stateFile(stateRoot, key) {
  return join(stateRoot, 'state', 'budget-gate', `${key}.json`);
}

/** Absolute path of the report the denial asks for; the gate lets a Write to exactly this path through. */
function budgetReportPath(stateRoot) {
  return resolve(stateRoot, 'state', 'budget-report.md');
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

/** Sets a once-per-session flag in the gate state; true only the first time it is set. */
function claimOnce(path, flag) {
  const state = readGateState(path);
  if (state[flag] === true) return false;
  state[flag] = true;
  writeGateState(path, state);
  return true;
}

/** Counts one call of a subagent; true when the call exceeds the limit. */
function overStepLimit(path, agentId, maxSteps) {
  const state = readGateState(path);
  const steps = state.steps && typeof state.steps === 'object' ? state.steps : {};
  steps[agentId] = (Number.isInteger(steps[agentId]) ? steps[agentId] : 0) + 1;
  state.steps = steps;
  writeGateState(path, state);
  return steps[agentId] > maxSteps ? steps[agentId] : 0;
}

/**
 * Token and USD spend of the session; null when the transcripts cannot be read.
 * costUsd is the sum over the priced rows and a lower bound when `unpriced` rows
 * carry tokens; costUsd is null and `pricing` says why when no USD total exists.
 */
function sessionSpend(stateRoot, key, transcriptPath, usdBudget) {
  if (scanSessionUsage({ stateRoot, key, transcriptPath }) === null) return null;
  const rows = readUsageRows(stateRoot, { key });
  const tokens = sumRows(rows).total;
  if (usdBudget === null) return { tokens, costUsd: null, unpriced: 0, pricing: null };
  const file = process.env.OMC_PRICING_FILE;
  if (!file) return { tokens, costUsd: null, unpriced: 0, pricing: 'OMC_PRICING_FILE is not set' };
  let prices;
  try {
    prices = loadPricing(file);
  } catch (error) {
    return { tokens, costUsd: null, unpriced: 0, pricing: `pricing file unreadable (${error instanceof Error ? error.message : String(error)})` };
  }
  let costUsd = 0;
  let unpriced = 0;
  for (const row of rows) {
    if (sumRows([row]).total === 0) continue;
    const cost = costOf(row, prices);
    if (cost === null) unpriced += 1;
    else costUsd += cost;
  }
  return { tokens, costUsd, unpriced, pricing: null };
}

/** Why the USD limit is not exact; null when it is exact. */
function usdNote(spend) {
  if (spend.pricing !== null) return `USD limit not checked: ${spend.pricing}`;
  if (spend.unpriced > 0) return `USD is a lower bound: ${spend.unpriced} message(s) use a model without a price`;
  return null;
}

async function loopAction(payload) {
  const config = loopWarningConfig(process.env);
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  const toolInput = payload.tool_input ?? {};
  if (!toolName || isExempt(toolName, toolInput, config.mcpSuffixes)) return null;
  const path = await resolveStatePath(config, payload);
  if (!path || !existsSync(path) || config.threshold <= 0) return null;
  const state = readState(path);
  const last = state.sequence.at(-1);
  if (state.loopCount < config.threshold || !last || last.s !== callSignature(toolName, toolInput)) return null;
  return `The same ${toolName} call has repeated ${state.loopCount} times in a row without a change. Change the approach or stop and report.`;
}

function isBudgetReportWrite(payload, stateRoot) {
  if (payload.tool_name !== 'Write') return false;
  const target = payload.tool_input?.file_path;
  if (typeof target !== 'string') return false;
  return resolve(payload.cwd ?? process.cwd(), target) === budgetReportPath(stateRoot);
}

async function main() {
  const enforce = process.env.OMC_BUDGET_ENFORCE || 'shadow';
  const tokenBudget = positiveNumber(process.env.OMC_RUN_BUDGET_TOKENS);
  const usdBudget = positiveNumber(process.env.OMC_RUN_BUDGET_USD);
  const maxSteps = positiveNumber(process.env.OMC_AGENT_MAX_STEPS);
  const loopMode = process.env.OMC_LOOP_ACTION === 'ask' || process.env.OMC_LOOP_ACTION === 'deny' ? process.env.OMC_LOOP_ACTION : null;
  // A budget plan (omc budget) is enforced under hard even without a token or USD budget.
  const budgetCapable = enforce !== 'off' && (tokenBudget !== null || usdBudget !== null || enforce === 'hard');
  // A hard token ceiling with a launch bound stops a subagent by its own spend (without it, the launch was refused).
  // A USD ceiling has no token bound and refuses every hard launch instead, so it never stops a subagent.
  const ceiling = spendPolicy(process.env);
  const spendLaunch = ceiling !== null && ceiling.unit === 'tokens' && ceiling.mode === 'hard' && ceiling.bound !== null ? ceiling : null;
  if (!budgetCapable && maxSteps === null && loopMode === null && spendLaunch === null) process.exit(0);

  const raw = await readStdin(3000);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  if (!payload || typeof payload !== 'object') process.exit(0);

  const started = Date.now();
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined;
  let stateRoot;
  try {
    stateRoot = await resolveOmcStateRoot(cwd);
  } catch {
    process.exit(0);
  }
  const key = sessionKey(sessionId, payload.transcript_path);

  if (spendLaunch !== null && typeof payload.agent_id === 'string' && payload.agent_id) {
    const stop = subagentLaunchStop({ stateRoot, sessionId, transcriptPath: payload.transcript_path, agentId: payload.agent_id, bound: spendLaunch.bound });
    if (stop !== null) {
      stopSubagent(stop.reason);
      process.exit(0);
    }
  }

  if (maxSteps !== null && typeof payload.agent_id === 'string' && payload.agent_id) {
    const over = overStepLimit(stateFile(stateRoot, key), payload.agent_id, maxSteps);
    if (over > 0) {
      decide('deny', `Subagent step limit reached (${maxSteps} tool calls). Stop now and return your current result to the parent session.`);
      process.exit(0);
    }
  }

  // The repeat action is emitted only when the budget does not deny the call; every
  // exit below that does not deny goes through passCall.
  const loopReason = loopMode !== null ? await loopAction(payload) : null;
  const passCall = () => {
    if (loopReason !== null) decide(loopMode, loopReason);
    process.exit(0);
  };

  if (!budgetCapable) passCall();
  const mode = await activeUnattendedMode(stateRoot, sessionId);
  if (!mode) passCall();

  const planDecision = enforce === 'hard' && readBudgetPlan(stateRoot) !== null ? decideBudgetPlan({ stateRoot }) : null;
  const hasBudget = tokenBudget !== null || usdBudget !== null;
  if (!hasBudget && planDecision === null) passCall();
  const spend = hasBudget ? sessionSpend(stateRoot, key, payload.transcript_path, usdBudget) : null;
  const note = spend !== null && usdBudget !== null ? usdNote(spend) : null;
  const ratios = [];
  if (spend !== null && tokenBudget !== null) ratios.push(spend.tokens / tokenBudget);
  if (spend !== null && usdBudget !== null && spend.costUsd !== null) ratios.push(spend.costUsd / usdBudget);
  const ratio = ratios.length > 0 ? Math.max(...ratios) : 0;
  const latencyMs = Date.now() - started;
  const percent = Math.round(ratio * 100);
  const detail = spend === null
    ? 'transcript unavailable; no estimate attempted'
    : `~${spend.tokens} tokens${tokenBudget !== null ? `/${tokenBudget}` : ''}${spend.costUsd !== null && usdBudget !== null ? `, ~${spend.costUsd.toFixed(4)} USD/${usdBudget}` : ''} (${percent}%)`;
  if (note !== null && claimOnce(stateFile(stateRoot, key), 'warnedUsd')) {
    logEnforcement({ stateRoot, rule: 'budget-usd', mode, outcome: 'warn', detail: note, latencyMs });
  }

  const blockedByPlan = planDecision !== null && planDecision.decision !== 'eligible';
  if (spend !== null && ratio >= 1 || blockedByPlan) {
    const why = blockedByPlan
      ? `Budget plan: ${planDecision.reason} for ${planDecision.goal ?? 'the plan'}.`
      : `Run budget exhausted (${percent}%) in ${mode}.`;
    if (enforce !== 'hard') {
      logEnforcement({ stateRoot, rule: 'budget-deny', mode, outcome: 'warn', detail, latencyMs });
      passCall();
    }
    if (ALLOWED_TOOLS.has(payload.tool_name) || isBudgetReportWrite(payload, stateRoot)) passCall();
    logEnforcement({ stateRoot, rule: 'budget-deny', mode, outcome: 'block', detail, latencyMs });
    const caveat = note !== null ? ` ${note}.` : '';
    decide('deny', `${why} Write the budget report to ${budgetReportPath(stateRoot)} and stop; do not start new work.${caveat}`);
    process.exit(0);
  }

  if (enforce === 'hard' && ratio >= 0.9 && loopReason === null && claimOnce(stateFile(stateRoot, key), 'warned90')) {
    emit({ additionalContext: capBytes(`[BUDGET] ${mode} run at ${percent}% of its budget. Finish the current unit, then stop with a budget report.`, CONTEXT_LIMIT_BYTES) });
    process.exit(0);
  }
  passCall();
}

await main();
