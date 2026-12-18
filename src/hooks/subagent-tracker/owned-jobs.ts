/**
 * Background jobs an agent still owns at its SubagentStop (OMC_BG_JOBS_GATE=1).
 *
 * The HUD records which agent started a job; the host lists what is actually running in the payload
 * (`background_tasks`). A job counts only when both agree: the HUD entry is running and owned by the
 * stopping agent, and the host lists it as running, matched by id or, for shell jobs, by command.
 * A HUD entry the host does not confirm is ignored.
 */

import type { BackgroundTask } from "../../hud/types.js";

/** A background job as the host lists it in a Stop or SubagentStop payload. */
export interface HostBackgroundTask {
  id: string;
  type?: string;
  status?: string;
  command?: string;
}

/** A job the stopping agent still owns, under the id the host reports. */
export interface OwnedJob {
  id: string;
  description: string;
}

export function confirmedOwnedJobs(
  hudTasks: readonly BackgroundTask[],
  agentId: string | undefined,
  hostTasks: readonly HostBackgroundTask[] | undefined,
): OwnedJob[] {
  if (!agentId || !Array.isArray(hostTasks)) return [];
  const running = hostTasks.filter((task) => task?.status === "running" && typeof task.id === "string");
  const jobs: OwnedJob[] = [];
  const confirmed = new Set<string>();
  for (const task of hudTasks) {
    if (task.ownerAgentId !== agentId || task.status !== "running") continue;
    const host =
      running.find((candidate) => candidate.id === task.id) ??
      running.find((candidate) => candidate.type === "shell" && candidate.command === task.description);
    if (!host || confirmed.has(host.id)) continue;
    confirmed.add(host.id);
    jobs.push({ id: host.id, description: host.command ?? task.description });
  }
  return jobs;
}
