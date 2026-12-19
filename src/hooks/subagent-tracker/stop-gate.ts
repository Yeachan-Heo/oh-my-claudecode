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

export interface FinalReportContract {
  /** Section the role's Final_Response_Contract requires, taken from its Output_Format block in agents/<role>.md. */
  marker: string;
  /** Verdict the report ends with, for the roles whose verdict is recorded; absent otherwise. */
  verdict?: (report: string) => string | null;
}

/** The last line that matches the pattern; its first capture group, or null. */
function lastCapture(report: string, pattern: RegExp): string | null {
  let found: string | null = null;
  for (const line of report.split("\n")) {
    const match = pattern.exec(line);
    if (match) found = match[1];
  }
  return found;
}

/**
 * The Recommendation value of a code-reviewer report: the first non-empty line after its last
 * `### Recommendation` heading, when it is one of the three values of the contract.
 */
function recommendationVerdict(report: string): string | null {
  const lines = report.split("\n");
  let heading = -1;
  lines.forEach((line, index) => {
    if (/^###\s+Recommendation\s*$/.test(line)) heading = index;
  });
  if (heading === -1) return null;
  for (const line of lines.slice(heading + 1)) {
    const value = line.trim();
    if (value === "") continue;
    return value === "APPROVE" || value === "REQUEST CHANGES" || value === "COMMENT" ? value : null;
  }
  return null;
}

/**
 * Section each OMC role's Final_Response_Contract requires. A report starting with SUCCESS or FAILED: is exempt.
 * The rows of the roles with a recorded verdict also carry the rule that reads it.
 */
export const FINAL_REPORT_CONTRACTS: Readonly<Record<string, FinalReportContract>> = {
  analyst: { marker: "## Analyst Review:" },
  architect: {
    marker: "## Summary",
    verdict: (report) => lastCapture(report, /^architectStatus:\s*(CLEAR|WATCH|BLOCK)\b/),
  },
  "code-reviewer": {
    marker: "## Code Review Summary",
    verdict: recommendationVerdict,
  },
  critic: {
    marker: "**VERDICT:",
    verdict: (report) => lastCapture(report, /VERDICT:\s*(APPROVE|ITERATE|REJECT)/),
  },
  debugger: { marker: "## Bug Report" },
  "security-reviewer": { marker: "# Security Review Report" },
  tracer: { marker: "## Trace Report" },
  verifier: { marker: "## Verification Report" },
};

const OMC_AGENT_PREFIX = "oh-my-claudecode:";
// A directory the runtime reads, not a module it loads: joined from the file, as scripts/pre-tool-enforcer.mjs does.
const AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "agents");
const AGENT_FILE_NAME = /^[a-z][a-z0-9-]*$/;
const EXIT_OPTIONS =
  "Either finish the work and end with the full report for your role, or end with a report that starts with SUCCESS or FAILED: <reason>.";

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
 * Role of an agent type whose verdict is recorded (code-reviewer, architect, critic); undefined otherwise.
 */
export function verdictRoleOf(agentType: string | undefined): string | undefined {
  const role = roleOfAgentType(agentType);
  return role !== undefined && FINAL_REPORT_CONTRACTS[role]?.verdict !== undefined ? role : undefined;
}

/**
 * Verdict a report of the role ends with, or null when the report has no verdict the contract accepts.
 * A null verdict is never approval.
 */
export function reviewVerdictOf(role: string, report: string): string | null {
  return FINAL_REPORT_CONTRACTS[role]?.verdict?.(report) ?? null;
}

/**
 * Decide whether a SubagentStop may complete the agent.
 *
 * Criteria in order: an abnormal termination passes; a host agent passes; the reminder limit passes;
 * (a) an empty or short report reminds; (b) a role with a contract whose report lacks its section
 * reminds (SUCCESS and FAILED: reports exempt); (c) open tasks remind.
 */
export function evaluateStopGate(input: {
  report: string;
  agentType: string | undefined;
  attempts: number;
  abnormal: boolean;
  openTasks: readonly string[];
}): StopGateVerdict {
  if (input.abnormal) return PASS;
  const role = roleOfAgentType(input.agentType);
  if (role === undefined) return PASS;
  if (input.attempts >= STOP_GATE_MAX_REMINDERS) return PASS;

  const text = input.report.trim();
  if (text.length < MIN_FINAL_REPORT_LENGTH) {
    return remind(`Your final report is empty or shorter than ${MIN_FINAL_REPORT_LENGTH} characters. ${EXIT_OPTIONS}`);
  }

  const marker = FINAL_REPORT_CONTRACTS[role]?.marker;
  if (marker !== undefined && !/^(SUCCESS|FAILED:)/.test(text) && !input.report.includes(marker)) {
    return remind(`Your final report lacks the required "${marker}" section. ${EXIT_OPTIONS}`);
  }

  if (input.openTasks.length > 0) {
    return remind(`${input.openTasks.length} task(s) are still open. ${EXIT_OPTIONS}`);
  }

  return PASS;
}

function remind(reason: string): StopGateVerdict {
  return { decision: "remind", reason };
}
