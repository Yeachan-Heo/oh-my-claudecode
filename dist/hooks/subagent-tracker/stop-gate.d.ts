/**
 * Completion gate for OMC subagents on SubagentStop (opt-in: OMC_SUBAGENT_STOP_GATE=1).
 *
 * A stop is held back, with a reason the agent can act on, while the agent still owns a running background job
 * (OMC_BG_JOBS_GATE=1), or declared a structured result it has not submitted (OMC_AGENT_YIELD=1). Those two apply to
 * every tracked agent type. For an OMC role only, the stop is also held back while the agent's final report is
 * empty or misses the section its role contract requires. Each agent is held back at most
 * STOP_GATE_MAX_REMINDERS times; after that the stop completes whatever the report says.
 */
import type { OwnedJob } from "./owned-jobs.js";
/**
 * Reminders per agent before the stop is let through. The host's own limit on repeated SubagentStop
 * continuations has not been measured; if a host run shows it stops earlier, set this to that count
 * minus one.
 */
export declare const STOP_GATE_MAX_REMINDERS = 3;
/** A final report shorter than this (after trimming whitespace) is treated as missing. */
export declare const MIN_FINAL_REPORT_LENGTH = 40;
export interface FinalReportContract {
    /** Section the role's Final_Response_Contract requires, taken from its Output_Format block in agents/<role>.md. */
    marker: string;
    /** Verdict the report ends with, for the roles whose verdict is recorded; absent otherwise. */
    verdict?: (report: string) => string | null;
}
/**
 * Section each OMC role's Final_Response_Contract requires. A report starting with SUCCESS or FAILED: is exempt.
 * The rows of the roles with a recorded verdict also carry the rule that reads it.
 */
export declare const FINAL_REPORT_CONTRACTS: Readonly<Record<string, FinalReportContract>>;
export type StopGateVerdict = {
    decision: "pass";
} | {
    decision: "remind";
    reason: string;
};
/**
 * Role name of an OMC agent type: the part after the `oh-my-claudecode:` prefix, or an unprefixed
 * type that names a shipped agents/<name>.md file. Undefined for host agents and unknown types.
 */
export declare function roleOfAgentType(agentType: string | undefined): string | undefined;
/**
 * Role of an agent type whose verdict is recorded (code-reviewer, architect, critic); undefined otherwise.
 */
export declare function verdictRoleOf(agentType: string | undefined): string | undefined;
/**
 * Verdict a report of the role ends with, or null when the report has no verdict the contract accepts.
 * A null verdict is never approval.
 */
export declare function reviewVerdictOf(role: string, report: string): string | null;
/**
 * Decide whether a SubagentStop may complete the agent.
 *
 * Criteria in order, for every tracked agent type: an abnormal termination passes; the reminder limit passes;
 * (a) background jobs the agent still owns remind (OMC_BG_JOBS_GATE=1, see owned-jobs.ts); (b) a declared
 * structured result that agent_yield has not submitted reminds (yieldPending, set by the caller from the record).
 * Then, for an OMC role only (a host agent type passes from here on): (c) an empty or short report reminds;
 * (d) a role with a contract whose report lacks its section reminds (SUCCESS and FAILED: reports exempt);
 * (e) open tasks remind.
 */
export declare function evaluateStopGate(input: {
    report: string;
    agentType: string | undefined;
    attempts: number;
    abnormal: boolean;
    openTasks: readonly string[];
    ownedJobs?: readonly OwnedJob[];
    yieldPending?: boolean;
}): StopGateVerdict;
