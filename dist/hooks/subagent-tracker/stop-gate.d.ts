/**
 * Completion gate for OMC subagents on SubagentStop (opt-in: OMC_SUBAGENT_STOP_GATE=1).
 *
 * A stop is held back, with a reason the agent can act on, while the agent's final report is
 * empty or misses the section its role contract requires. Each agent is held back at most
 * STOP_GATE_MAX_REMINDERS times; after that the stop completes whatever the report says.
 */
/**
 * Reminders per agent before the stop is let through. The host's own limit on repeated SubagentStop
 * continuations has not been measured; if a host run shows it stops earlier, set this to that count
 * minus one.
 */
export declare const STOP_GATE_MAX_REMINDERS = 3;
/** A final report shorter than this (after trimming whitespace) is treated as missing. */
export declare const MIN_FINAL_REPORT_LENGTH = 40;
/**
 * Section each OMC role's Final_Response_Contract requires, taken from the first heading of its
 * Output_Format block in agents/<role>.md. A report starting with SUCCESS or FAILED: is exempt.
 */
export declare const FINAL_REPORT_MARKERS: Readonly<Record<string, string>>;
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
 * Decide whether a SubagentStop may complete the agent.
 *
 * Criteria in order: an abnormal termination passes; a host agent passes; the reminder limit passes;
 * (a) an empty or short report reminds; (b) a role with a contract whose report lacks its section
 * reminds (SUCCESS and FAILED: reports exempt); (c) open tasks remind.
 */
export declare function evaluateStopGate(input: {
    report: string;
    agentType: string | undefined;
    attempts: number;
    abnormal: boolean;
    openTasks: readonly string[];
}): StopGateVerdict;
