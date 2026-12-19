/**
 * The report_metric charts the HUD shows for a session: the charts the reader finds, filtered by the completion times the
 * subagent tracker records. Read only when the metrics element is on (the watch loop and the presets that enable it).
 */

import { readReportMetricCharts, selectVisibleCharts } from "../../scripts/lib/report-metric.mjs";
import { readTrackingState } from "../hooks/subagent-tracker/index.js";
import { getOmcRoot } from "../lib/worktree-paths.js";

/** The completion time (epoch ms) of each agent of the session as the subagent tracker records it; undefined for the others. */
export function trackedCompletedAt(directory: string, sessionId: string): (agentId: string) => number | undefined {
  const completed = new Map<string, number>();
  try {
    for (const agent of readTrackingState(directory, sessionId).agents) {
      const time = agent.completed_at ? Date.parse(agent.completed_at) : Number.NaN;
      if (Number.isFinite(time)) completed.set(agent.agent_id, time);
    }
  } catch {
    // the tracker is read best-effort: without it an agent's charts are judged by their own update time
  }
  return (agentId) => completed.get(agentId);
}

/** The charts of the session that the HUD shows at `now`, per agent (the main thread first). */
export function readVisibleMetricCharts(directory: string, sessionId: string, now: number = Date.now()) {
  return selectVisibleCharts(
    readReportMetricCharts(getOmcRoot(directory), sessionId),
    now,
    trackedCompletedAt(directory, sessionId),
  );
}
