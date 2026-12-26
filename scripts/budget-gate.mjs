#!/usr/bin/env node
/* global process, Buffer */

/**
 * PreToolUse: run cost gate, agent step limit and repeated-call action.
 *
 * Run cost limit (in an active unattended mode, see scripts/lib/run-budget.mjs). It is set per run by
 * `omc budget usd <amount>` (run limit file under the state root) or by OMC_RUN_BUDGET_TOKENS and
 * OMC_RUN_BUDGET_USD under OMC_BUDGET_ENFORCE=hard:
 *   90% of the limit    additionalContext once per run (the model sees it) and a systemMessage (the user sees it)
 *   100% of the limit   every tool is denied except Read, Glob, Grep, Skill cancel, state_write, state_clear,
 *                       AskUserQuestion, and writes under the state root (budget report, progress, mode state),
 *                       except the files the budget judgment reads: run limit file, budget plan, budget gate state,
 *                       usage ledger and ultragoal ledgers
 *   a plan (omc budget) that stops the running goal denies the same way
 * The spend counts from the start of the run, for the session and its subagents. The Stop hook
 * (scripts/persistent-mode.mjs) gives a run at its limit one reminder to write the report, then releases it.
 * USD uses the bundled Anthropic price table (scripts/lib/pricing-anthropic.mjs) or OMC_PRICING_FILE when set.
 * A model without a price shows "no price for <model>": its tokens count only through OMC_RUN_BUDGET_TOKENS,
 * and USD is a lower bound. When USD cannot be checked and there is no token budget, the call is denied at 100%.
 * A row without tokens (for example '<synthetic>') costs nothing.
 * OMC_BUDGET_ENFORCE=shadow only writes the would-deny judgments to the enforcement shadow log.
 * OMC_BUDGET_ENFORCE=off turns off only the budget judgment and the tool activity record; OMC_AGENT_MAX_STEPS and
 * OMC_LOOP_ACTION still apply, as on dev.
 * The settings file env block fills in any of these variables the process does not set.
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
import { dirname, join, relative, resolve, sep } from 'path';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { logEnforcement } from './lib/enforcement-log.mjs';
import { sessionKey, usageDir } from './lib/usage-ledger.mjs';
import { budgetPlanPath } from './lib/budget-plan.mjs';
import { noteToolCall } from './lib/unattended-mode.mjs';
import { assessRun, budgetEnv, budgetGateStatePath, claimOnce, positiveNumber, reached, runLimitsOf } from './lib/run-budget.mjs';
import { callSignature, isExempt, loopWarningConfig, readState, resolveStatePath } from './tool-loop-warning.mjs';

const REASON_LIMIT_BYTES = 400;
const CONTEXT_LIMIT_BYTES = 160;
const ALLOWED_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const RAISE_HINT = 'To raise the limit, the user runs: omc budget usd <amount>.';

function capBytes(text, limit) {
  let out = text;
  while (Buffer.byteLength(out, 'utf8') > limit) out = out.slice(0, -1);
  return out;
}

function emit(hookSpecificOutput, extra = {}) {
  process.stdout.write(`${JSON.stringify({ ...extra, hookSpecificOutput: { hookEventName: 'PreToolUse', ...hookSpecificOutput } })}\n`);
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

/**
 * The files the budget judgment reads or keeps under the state root: the run limit file, the budget plan, the gate state
 * (state/budget-gate/), the usage ledger (usage/: rows and cursors) and the ultragoal ledgers whose goal windows attribute
 * the spend (ultragoal/ledger.jsonl and ultragoal/plans/<plan>/ledger.jsonl). Both paths are lower-cased by the caller.
 */
function isJudgedFile(root, file) {
  if (file === join(root, 'state', 'run-limit.json')) return true;
  if (file === budgetPlanPath(root)) return true;
  if (file.startsWith(join(root, 'state', 'budget-gate') + sep)) return true;
  if (file.startsWith(usageDir(root) + sep)) return true;
  const ledger = relative(join(root, 'ultragoal'), file).split(sep);
  if (ledger.length === 1) return ledger[0] === 'ledger.jsonl';
  return ledger.length === 3 && ledger[0] === 'plans' && ledger[2] === 'ledger.jsonl';
}

/**
 * At the limit, these calls still go through: reading, cancelling the run, the state tools, and asking the user (who may
 * raise the limit). Write and Edit pass only under the state root and only for files the budget judgment does not read
 * (isJudgedFile); the report, notes, mode state and session files there keep passing. Letter case is ignored in the
 * comparison, as on macOS and Windows.
 */
function isAllowedAtLimit(payload, stateRoot) {
  const name = String(payload.tool_name ?? '');
  if (name === 'Skill' && /cancel/i.test(String(payload.tool_input?.skill ?? ''))) return true;
  if (/(^|__)state_(write|clear)$/.test(name) || name === 'AskUserQuestion') return true;
  if (name !== 'Write' && name !== 'Edit') return false;
  const target = payload.tool_input?.file_path;
  if (typeof target !== 'string') return false;
  const root = resolve(stateRoot).toLowerCase();
  const file = resolve(payload.cwd ?? process.cwd(), target).toLowerCase();
  return file.startsWith(root + sep) && !isJudgedFile(root, file);
}

async function main() {
  const env = budgetEnv();
  const budgetOff = env.OMC_BUDGET_ENFORCE === 'off';
  const maxSteps = positiveNumber(env.OMC_AGENT_MAX_STEPS);
  const loopMode = env.OMC_LOOP_ACTION === 'ask' || env.OMC_LOOP_ACTION === 'deny' ? env.OMC_LOOP_ACTION : null;
  if (budgetOff && maxSteps === null && loopMode === null) process.exit(0);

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
    let why;
    if (verdict.planBlocked) why = `Budget plan: ${verdict.plan.reason} for ${verdict.plan.goal ?? 'the plan'}.`;
    else if (verdict.usdBlind) why = `Run cost limit cannot be checked in ${mode} (${verdict.note}); set OMC_RUN_BUDGET_TOKENS.`;
    else why = `Run budget exhausted (${percent}%) in ${mode}.`;
    const caveat = verdict.note !== null && !verdict.usdBlind ? ` ${verdict.note}.` : '';
    decide('deny', `${why} ${RAISE_HINT} Write the budget report to ${verdict.reportPath} and stop; do not start new work.${caveat}`);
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
