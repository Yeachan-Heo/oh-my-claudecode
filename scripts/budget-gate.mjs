#!/usr/bin/env node
/* global process, Buffer */

/**
 * PreToolUse: run cost gate, agent step limit and repeated-call action.
 *
 * Run cost limit (in an active unattended mode, see scripts/lib/run-budget.mjs). It is set per run by
 * `omc budget usd <amount>` (run limit file under the state root) or by OMC_RUN_BUDGET_TOKENS and
 * OMC_RUN_BUDGET_USD under OMC_BUDGET_ENFORCE=hard:
 *   90% of the limit    additionalContext once per run (the model sees it) and a systemMessage (the user sees it)
 *   100% of the limit   every tool is denied except Read, Glob, Grep, ToolSearch, Skill cancel, state_clear, state_read,
 *                       state_list_active, state_get_status, AskUserQuestion,
 *                       state_write with active false (the run ends), and, under the state root, Write or Edit of
 *                       the budget report and of a prd.json or progress.txt (outside usage/ and state/budget-gate/).
 *                       Every other write under the state root, mode state and run files included, is denied
 *   a plan (omc budget) that stops the running goal denies the same way
 * The spend counts from the start of the run, for the session and its subagents. The Stop hook
 * (scripts/persistent-mode.mjs) gives a run at its limit one reminder to write the report, then releases it.
 * USD uses the bundled Anthropic price table (scripts/lib/pricing-anthropic.mjs) plus the models of OMC_PRICING_FILE when set:
 * a model the file names is priced by the file, a model it does not name keeps its bundled price.
 * A model without a price shows "no price for <model>": its tokens count only through OMC_RUN_BUDGET_TOKENS,
 * and USD is a lower bound. When USD cannot be checked, the call is denied at 100%: an unreadable OMC_PRICING_FILE always,
 * a model without a price only when there is no token budget.
 * A row without tokens (for example '<synthetic>') costs nothing.
 * OMC_BUDGET_ENFORCE=shadow only writes the would-deny judgments to the enforcement shadow log.
 * OMC_BUDGET_ENFORCE=off turns off only the budget judgment and the tool activity record; OMC_AGENT_MAX_STEPS,
 * OMC_LOOP_ACTION and the spend ceiling below (OMC_SPEND_MODE has its own switch) still apply.
 * The settings file env block fills in any of these variables the process does not set.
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
import { dirname, resolve, sep } from 'path';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { logEnforcement } from './lib/enforcement-log.mjs';
import { sessionKey } from './lib/usage-ledger.mjs';
import { spendPolicy, subagentLaunchStop } from './lib/spend-admission.mjs';
import { noteToolCall } from './lib/unattended-mode.mjs';
import { assessRun, blindFix, budgetEnv, budgetGateStatePath, budgetReportPath, claimOnce, positiveNumber, RAISE_HINT, reached, runLimitsOf } from './lib/run-budget.mjs';
import { callSignature, isExempt, loopWarningConfig, readState, resolveStatePath } from './tool-loop-warning.mjs';

const REASON_LIMIT_BYTES = 400;
const CONTEXT_LIMIT_BYTES = 160;
const ALLOWED_TOOLS = new Set(['Read', 'Glob', 'Grep']);

function capBytes(text, limit) {
  let out = text;
  while (Buffer.byteLength(out, 'utf8') > limit) out = out.slice(0, -1);
  return out;
}

function emit(hookSpecificOutput, extra = {}) {
  process.stdout.write(`${JSON.stringify({ ...extra, hookSpecificOutput: { hookEventName: 'PreToolUse', ...hookSpecificOutput } })}\n`);
}

// continue false stops only the subagent that makes the call (the rest of the session keeps running).
function stopSubagent(reason) {
  process.stdout.write(`${JSON.stringify({ continue: false, stopReason: reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: capBytes(reason, REASON_LIMIT_BYTES) } })}\n`);
}

function decide(permissionDecision, reason) {
  emit({ permissionDecision, permissionDecisionReason: capBytes(reason, REASON_LIMIT_BYTES) });
}

/** Counts one call of a subagent; returns the count when it exceeds the limit, else 0. */
function overStepLimit(path, agentId, maxSteps) {
  let state = {};
  try {
    state = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    state = {};
  }
  const steps = state.steps && typeof state.steps === 'object' ? state.steps : {};
  steps[agentId] = (Number.isInteger(steps[agentId]) ? steps[agentId] : 0) + 1;
  state.steps = steps;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), 'utf8');
  renameSync(tmp, path);
  return steps[agentId] > maxSteps ? steps[agentId] : 0;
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

const SESSION_FILE_NAMES = new Set(['prd.json', 'progress.txt']);

/**
 * At the limit, these calls still go through: reading, loading tools (ToolSearch), reading run state (state_read,
 * state_list_active, state_get_status), cancelling the run (Skill cancel), state_clear, asking the user (who may raise the
 * limit), and state_write with active false, which ends the run. Write and Edit pass only for the budget
 * report (its exact path) and for a prd.json or progress.txt under the state root; a file under usage/ or state/budget-gate/
 * is not one of them, since those hold the budget's own ledger and gate state. Every other write under the state root is
 * denied, mode state and run files included: a state_write with active true can set a new started_at, and a write to
 * run-limit.json or the plan can raise the limit. Paths are compared as resolved, with the letter case kept. The two
 * excluded directories are matched without regard to letter case, so a case-insensitive file system cannot reach them.
 */
function isAllowedAtLimit(payload, stateRoot) {
  const name = String(payload.tool_name ?? '');
  if (name === 'Skill' && /cancel/i.test(String(payload.tool_input?.skill ?? ''))) return true;
  if (/(^|__)state_clear$/.test(name) || name === 'AskUserQuestion') return true;
  if (name === 'ToolSearch' || /(^|__)(state_read|state_list_active|state_get_status)$/.test(name)) return true;
  if (/(^|__)state_write$/.test(name)) return payload.tool_input?.active === false;
  if (name !== 'Write' && name !== 'Edit') return false;
  const target = payload.tool_input?.file_path;
  if (typeof target !== 'string') return false;
  const root = resolve(stateRoot);
  const file = resolve(payload.cwd ?? process.cwd(), target);
  if (file === budgetReportPath(root)) return true;
  if (!file.startsWith(root + sep)) return false;
  const parts = file.slice(root.length + 1).split(sep);
  if (!SESSION_FILE_NAMES.has(parts.at(-1))) return false;
  const top = parts[0].toLowerCase();
  const second = (parts[1] ?? '').toLowerCase();
  return top !== 'usage' && !(top === 'state' && second === 'budget-gate');
}

async function main() {
  const env = budgetEnv();
  const budgetOff = env.OMC_BUDGET_ENFORCE === 'off';
  const maxSteps = positiveNumber(env.OMC_AGENT_MAX_STEPS);
  const loopMode = env.OMC_LOOP_ACTION === 'ask' || env.OMC_LOOP_ACTION === 'deny' ? env.OMC_LOOP_ACTION : null;
  // A hard token ceiling with a launch bound stops a subagent by its own spend (without it, the launch was refused).
  // A USD ceiling has no token bound and refuses every hard launch instead, so it never stops a subagent.
  // The spend ceiling has its own switch (OMC_SPEND_MODE), so OMC_BUDGET_ENFORCE=off does not turn it off.
  const ceiling = spendPolicy(process.env);
  const spendLaunch = ceiling !== null && ceiling.unit === 'tokens' && ceiling.mode === 'hard' && ceiling.bound !== null ? ceiling : null;
  if (budgetOff && maxSteps === null && loopMode === null && spendLaunch === null) process.exit(0);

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
  // A tool call is activity of its session: it keeps a run that is stale in its state live, before the call is judged.
  if (!budgetOff) noteToolCall(stateRoot, sessionId);

  if (spendLaunch !== null && typeof payload.agent_id === 'string' && payload.agent_id) {
    const stop = subagentLaunchStop({ stateRoot, sessionId, transcriptPath: payload.transcript_path, agentId: payload.agent_id, bound: spendLaunch.bound });
    if (stop !== null) {
      stopSubagent(stop.reason);
      process.exit(0);
    }
  }

  if (maxSteps !== null && typeof payload.agent_id === 'string' && payload.agent_id) {
    const over = overStepLimit(budgetGateStatePath(stateRoot, key), payload.agent_id, maxSteps);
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

  if (budgetOff) passCall();
  const limits = await runLimitsOf(env, stateRoot, sessionId);
  const verdict = await assessRun({ stateRoot, sessionId, transcriptPath: payload.transcript_path, limits });
  if (verdict === null) passCall();

  const { mode, percent, detail } = verdict;
  const latencyMs = Date.now() - started;
  const runMark = verdict.sinceMs ?? 0;
  if (verdict.note !== null && claimOnce(budgetGateStatePath(stateRoot, key), `warnedUsd:${runMark}`)) {
    logEnforcement({ stateRoot, rule: 'budget-usd', mode, outcome: 'warn', detail: verdict.note, latencyMs });
  }

  if (verdict.exhausted) {
    if (limits.enforce !== 'hard') {
      logEnforcement({ stateRoot, rule: 'budget-deny', mode, outcome: 'warn', detail, latencyMs });
      passCall();
    }
    if (ALLOWED_TOOLS.has(payload.tool_name) || isAllowedAtLimit(payload, stateRoot)) passCall();
    logEnforcement({ stateRoot, rule: 'budget-deny', mode, outcome: 'block', detail, latencyMs });
    const fix = blindFix(verdict);
    let why;
    if (verdict.planBlocked) why = `Budget plan: ${verdict.plan.reason} for ${verdict.plan.goal ?? 'the plan'}.`;
    else if (fix !== null) why = `Run cost limit cannot be checked in ${mode}; ${fix}.`;
    else why = `Run budget exhausted (${percent}%) in ${mode}.`;
    // A blind cost limit is not raised by `omc budget usd`, so the raise advice is left out.
    const advice = fix === null ? ` ${RAISE_HINT}` : '';
    const caveat = verdict.note !== null ? ` ${verdict.note}.` : '';
    decide('deny', `${why}${advice} Write the budget report to ${verdict.reportPath} and stop; do not start new work.${caveat}`);
    process.exit(0);
  }

  if (limits.enforce === 'hard' && reached(verdict.ratio, 0.9) && loopReason === null && claimOnce(budgetGateStatePath(stateRoot, key), `warned90:${runMark}`)) {
    emit(
      { additionalContext: capBytes(`[BUDGET] ${mode} run at ${percent}% of its budget. Finish the current unit, then stop with a budget report.`, CONTEXT_LIMIT_BYTES) },
      { systemMessage: `[BUDGET] ${mode} run at ${percent}% of its budget; new work stops at 100%. ${RAISE_HINT}` },
    );
    process.exit(0);
  }
  passCall();
}

await main();
