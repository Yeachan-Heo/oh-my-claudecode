/**
 * The report_metric charts the HUD shows for a session: the charts the reader finds, filtered by the completion times the
 * subagent tracker records. Read only when the metrics element is on (the watch loop and the presets that enable it).
 */
/**
 * Per agent of the session, as the subagent tracker records it: the completion time (epoch ms), null for an agent listed
 * without a completion time (still running), undefined for an agent the tracker does not list.
 */
export declare function trackedCompletedAt(directory: string, sessionId: string): (agentId: string) => number | null | undefined;
/** The charts of the session that the HUD shows at `now`, per agent (the main thread first). */
export declare function readVisibleMetricCharts(directory: string, sessionId: string, now?: number): import("../../scripts/lib/report-metric.mjs").AgentMetricRecord[];
