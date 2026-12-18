/**
 * Completion gate for OMC subagents on SubagentStop (opt-in: OMC_SUBAGENT_STOP_GATE=1).
 *
 * A stop is held back, with a reason the agent can act on, while the agent's final report is
 * empty or misses the section its role contract requires. Each agent is held back at most
 * STOP_GATE_MAX_REMINDERS times; after that the stop completes whatever the report says.
 */

import { existsSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

/**
 * Reminders per agent before the stop is let through. The host's own limit on repeated SubagentStop
 * continuations has not been measured; if a host run shows it stops earlier, set this to that count
 * minus one.
 */
export const STOP_GATE_MAX_REMINDERS = 3;

/** A final report shorter than this (after trimming whitespace) is treated as missing. */
export const MIN_FINAL_REPORT_LENGTH = 40;

/**
 * Section each OMC role's Final_Response_Contract requires, taken from the first heading of its
 * Output_Format block in agents/<role>.md. A report starting with SUCCESS or FAILED: is exempt.
 */
export const FINAL_REPORT_MARKERS: Readonly<Record<string, string>> = {
  analyst: "## Analyst Review:",
  architect: "## Summary",
  "code-reviewer": "## Code Review Summary",
  critic: "**VERDICT:",
  debugger: "## Bug Report",
  "security-reviewer": "# Security Review Report",
  tracer: "## Trace Report",
  verifier: "## Verification Report",
};

const OMC_AGENT_PREFIX = "oh-my-claudecode:";
// A directory the runtime reads, not a module it loads: joined from the file, as scripts/pre-tool-enforcer.mjs does.
const AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "agents");
const AGENT_FILE_NAME = /^[a-z][a-z0-9-]*$/;
const EXIT_OPTIONS =
  "Either finish the work and end with the full report for your role, or end with a report that starts with SUCCESS or FAILED: <reason>.";
// Reminders of a declared result that agent_yield has not submitted (ported from oh-my-pi (MIT), prompts/system/subagent-yield-reminder.md).
const YIELD_REMINDER =
  'Your structured result is not submitted. Submit it with agent_yield: {"data": <your output>} for the result, {"error": "message"} for a failure, or {"key": N, ...} for a workpool item.';
const YIELD_LAST_REMINDER =
  'Your structured result is still not submitted. Call agent_yield now, and do not call any other tool.';

export type StopGateVerdict =
  | { decision: "pass" }
  | { decision: "remind"; reason: string };

const PASS: StopGateVerdict = { decision: "pass" };

/**
 * Role name of an OMC agent type: the part after the `oh-my-claudecode:` prefix, or an unprefixed
 * type that names a shipped agents/<name>.md file. Undefined for host agents and unknown types.
 */
export function roleOfAgentType(agentType: string | undefined): string | undefined {
  if (!agentType) return undefined;
  if (agentType.startsWith(OMC_AGENT_PREFIX)) {
    const role = agentType.slice(OMC_AGENT_PREFIX.length);
    return role.length > 0 ? role : undefined;
  }
  if (AGENT_FILE_NAME.test(agentType) && existsSync(join(AGENTS_DIR, `${agentType}.md`))) {
    return agentType;
  }
  return undefined;
}

/**
 * Decide whether a SubagentStop may complete the agent.
 *
 * Criteria in order: an abnormal termination passes; a host agent passes; the reminder limit passes;
 * (a) an empty or short report reminds; (b) a role with a contract whose report lacks its section
 * reminds (SUCCESS and FAILED: reports exempt); (c) open tasks remind; (e) a declared structured result
 * that agent_yield has not submitted reminds (yieldPending, set by the caller from the agent's record).
 */
export function evaluateStopGate(input: {
  report: string;
  agentType: string | undefined;
  attempts: number;
  abnormal: boolean;
  openTasks: readonly string[];
  yieldPending?: boolean;
}): StopGateVerdict {
  if (input.abnormal) return PASS;
  const role = roleOfAgentType(input.agentType);
  if (role === undefined) return PASS;
  if (input.attempts >= STOP_GATE_MAX_REMINDERS) return PASS;

  const text = input.report.trim();
  if (text.length < MIN_FINAL_REPORT_LENGTH) {
    return remind(`Your final report is empty or shorter than ${MIN_FINAL_REPORT_LENGTH} characters. ${EXIT_OPTIONS}`);
  }

  const marker = FINAL_REPORT_MARKERS[role];
  if (marker !== undefined && !/^(SUCCESS|FAILED:)/.test(text) && !input.report.includes(marker)) {
    return remind(`Your final report lacks the required "${marker}" section. ${EXIT_OPTIONS}`);
  }

  if (input.openTasks.length > 0) {
    return remind(`${input.openTasks.length} task(s) are still open. ${EXIT_OPTIONS}`);
  }

  if (input.yieldPending === true) {
    // The last reminder names the call, as the structured result is the one thing still missing.
    const lastReminder = input.attempts + 1 >= STOP_GATE_MAX_REMINDERS;
    return remind(lastReminder ? YIELD_LAST_REMINDER : YIELD_REMINDER);
  }

  return PASS;
}

function remind(reason: string): StopGateVerdict {
  return { decision: "remind", reason };
}
