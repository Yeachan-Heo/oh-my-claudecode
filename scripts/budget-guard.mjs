#!/usr/bin/env node
/* global process, console, Buffer */

/**
 * Stop Hook: run-budget guard (E2).
 *
 * Enforces OMC_RUN_BUDGET_TOKENS for unattended sessions: when an active
 * mode (ralph, autopilot, team, ultragoal) is running and the session's
 * token spend crosses the budget, the hook stops the stop — the model is
 * sent back to finish with a resumable budget report.
 *
 * Rollout is tri-state (mirrors the jev off/shadow/active protocol):
 *   OMC_BUDGET_ENFORCE=off     — do nothing
 *   OMC_BUDGET_ENFORCE=shadow  — log judgments to the enforcement shadow
 *                                log, never block or warn (default)
 *   OMC_BUDGET_ENFORCE=active  — warn at 90%, block at 100%
 *
 * Token accounting reads assistant-message usage from the session's usage
 * ledger (scripts/lib/usage-ledger.mjs). The main transcript and the subagent
 * transcripts are scanned incrementally first, so every message counts once.
 * A missing/unreadable transcript degrades to a pass with a `degraded` log
 * line: this hook must never block on absent evidence, and a ledger that
 * cannot be written degrades the same way.
 *
 * OMC_BUDGET_ENFORCE=hard blocks like active; its extra rules (token and USD
 * hard limits, plan shares, the tool gate) live in scripts/budget-gate.mjs.
 *
 * A Stop at a full context (a context-limit stop, or the transcript's context fill at 95% or more) is never blocked here,
 * and the run's one reminder is kept for a later Stop, as in scripts/persistent-mode.mjs.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'fs';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { logEnforcement } from './lib/enforcement-log.mjs';
import { claimStopReminder, countFrom, runLimitsOf, runSpend } from './lib/run-budget.mjs';
import { isContextLimitStop } from './lib/stop-reasons.mjs';
import { scanSessionUsage, sessionKey } from './lib/usage-ledger.mjs';
import { yieldToDispatcher } from './lib/stop-primary.mjs';

/**
 * Token spend of the session: the usage ledger after an incremental scan of
 * the transcripts. null when the main transcript is missing or unreadable
 * (degraded — never estimate).
 */
function sessionSpend(stateRoot, key, transcriptPath, sinceMs) {
  const spend = runSpend(stateRoot, key, transcriptPath, sinceMs, null, undefined);
  return spend === null ? null : spend.tokens;
}

// The context fill at which a Stop is released: the same threshold and reading as scripts/persistent-mode.mjs.
const CRITICAL_CONTEXT_STOP_PERCENT = 95;

/** The context fill of the last assistant row of the transcript, in percent; 0 when unknown. */
function estimateContextPercent(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return 0;
  let fd = -1;
  try {
    const size = statSync(transcriptPath).size;
    if (size === 0) return 0;

    // Read only the last 4KB to avoid OOM on large transcripts (10-100MB)
    const readSize = Math.min(4096, size);
    const buf = Buffer.alloc(readSize);
    fd = openSync(transcriptPath, "r");
    readSync(fd, buf, 0, readSize, size - readSize);
    closeSync(fd);
    fd = -1;

    const content = buf.toString("utf-8");
    const windowMatch = content.match(/"context_window"\s{0,5}:\s{0,5}(\d+)/g);
    const inputMatch = content.match(/"input_tokens"\s{0,5}:\s{0,5}(\d+)/g);
    if (!windowMatch || !inputMatch) return 0;

    const lastWindow = parseInt(windowMatch[windowMatch.length - 1].match(/(\d+)/)[1], 10);
    const lastInput = parseInt(inputMatch[inputMatch.length - 1].match(/(\d+)/)[1], 10);
    if (!Number.isFinite(lastWindow) || lastWindow <= 0 || !Number.isFinite(lastInput)) return 0;
    return Math.round((lastInput / lastWindow) * 100);
  } catch {
    if (fd !== -1) try { closeSync(fd); } catch { /* best-effort */ }
    return 0;
  }
}

function blockReason({ mode, spend, budget }) {
  const percent = Math.round((spend / budget) * 100);
  return [
    `Run budget exhausted: ~${spend} of ${budget} tokens (${percent}%) during this ${mode} run.`,
    'Stop now with a budget report so the session is resumable:',
    '- what was completed and verified (fresh evidence only)',
    '- what remains (state files and progress artifacts are preserved)',
    '- the resume pointer (re-enter the mode to continue from artifacts)',
    'Budget exhaustion is a stop condition, not a failure — do not start new work.',
  ].join('\n');
}

async function main() {
  if (yieldToDispatcher()) return;
  const started = Date.now();
  const enforce = process.env.OMC_BUDGET_ENFORCE || 'shadow';
  if (enforce === 'off') process.exit(0);

  const raw = await readStdin(3000);
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const cwd = typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const sessionId = typeof payload?.session_id === 'string' ? payload.session_id : undefined;

  let stateRoot;
  try {
    stateRoot = await resolveOmcStateRoot(cwd);
  } catch {
    process.exit(0);
  }

  // The ledger is kept for every session, budget or not.
  const key = sessionKey(sessionId, payload?.transcript_path);
  let spend = null;
  let unavailable = 'transcript unavailable; no estimate attempted';
  try {
    scanSessionUsage({ stateRoot, key, transcriptPath: payload?.transcript_path });
  } catch {
    unavailable = 'usage ledger not writable; no estimate attempted';
  }

  const budget = Number(process.env.OMC_RUN_BUDGET_TOKENS);
  if (!Number.isFinite(budget) || budget <= 0) process.exit(0);

  // The spend counts from the start of this run, the same as the budget gate: earlier chat and runs do not count.
  const limits = await runLimitsOf(process.env, stateRoot, sessionId);
  const run = limits.run;
  if (run === null) process.exit(0);
  const mode = run.mode;
  const sinceMs = countFrom(run.startedAt, limits.limitSetAt);
  try {
    spend = sessionSpend(stateRoot, key, payload?.transcript_path, sinceMs);
  } catch {
    unavailable = 'usage ledger not writable; no estimate attempted';
  }

  if (payload?.stop_hook_active === true || payload?.stopHookActive === true) {
    logEnforcement({
      stateRoot,
      rule: 'budget-stop',
      mode,
      outcome: 'pass',
      detail: 'Stop hook re-entry; budget check skipped to avoid a blocking loop',
      latencyMs: Date.now() - started,
    });
    process.exit(0);
  }

  const detail = spend === null ? unavailable : `~${spend}/${budget} tokens (${Math.round((spend / budget) * 100)}%)`;
  const latencyMs = Date.now() - started;

  if (spend === null) {
    logEnforcement({ stateRoot, rule: 'budget-stop', mode, outcome: 'degraded', detail, latencyMs });
    process.exit(0);
  }

  const ratio = spend / budget;
  const blocking = enforce === 'active' || enforce === 'hard';

  if (ratio >= 1) {
    if (blocking) {
      // A Stop at a full context is released, as in persistent-mode: it is never blocked and the run's one reminder is kept for a later Stop.
      if ((payload && isContextLimitStop(payload)) || estimateContextPercent(payload?.transcript_path) >= CRITICAL_CONTEXT_STOP_PERCENT) {
        logEnforcement({ stateRoot, rule: 'budget-stop', mode, outcome: 'pass', detail: 'Stop at a full context; released without the reminder', latencyMs: Date.now() - started });
        process.exit(0);
      }
      // One block per run, shared with the Stop hook of persistent-mode: the first Stop at the limit is held, later ones pass.
      if (!claimStopReminder(stateRoot, sessionId, payload?.transcript_path, sinceMs)) process.exit(0);
      logEnforcement({ stateRoot, rule: 'budget-stop', mode, outcome: 'block', detail, latencyMs });
      process.stderr.write(`${blockReason({ mode, spend, budget })}\n`);
      process.exit(2);
    }
    // shadow: record the would-block, stay silent
    logEnforcement({ stateRoot, rule: 'budget-stop', mode, outcome: 'warn', detail, latencyMs });
    process.exit(0);
  }

  if (ratio >= 0.9) {
    logEnforcement({ stateRoot, rule: 'budget-stop', mode, outcome: 'warn', detail, latencyMs });
    if (blocking) {
      console.log(JSON.stringify({ continue: true, systemMessage: `[BUDGET] ${mode} run at ${Math.round(ratio * 100)}% of OMC_RUN_BUDGET_TOKENS — finish the current unit, then stop with a budget report.` }));
    }
    process.exit(0);
  }

  logEnforcement({ stateRoot, rule: 'budget-stop', mode, outcome: 'pass', detail, latencyMs });
  process.exit(0);
}

await main();
