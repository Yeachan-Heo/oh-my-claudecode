/**
 * Final-report source for the SubagentStop completion gate.
 *
 * An agent can hand its report back through a dedicated tool call; that handback is stored per
 * agent under the session state directory and takes precedence over the host's
 * last_assistant_message, which may only carry a short closing line.
 */
export interface SubagentReport {
    text: string;
    source: "handback" | "last_assistant_message";
}
/**
 * Store the handback report of an agent. Written atomically with owner-only permissions. Returns
 * false, writing nothing, when an id is unsafe or the write fails.
 */
export declare function recordHandbackReport(omcRoot: string, sessionId: string, agentId: string, message: string): boolean;
/**
 * The report the completion gate judges: the agent's handback report when one was recorded,
 * otherwise the host's last_assistant_message (empty when absent).
 */
export declare function resolveSubagentReport(omcRoot: string, sessionId: string | undefined, agentId: string | undefined, input: {
    last_assistant_message?: string;
}): SubagentReport;
