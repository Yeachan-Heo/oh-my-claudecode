/**
 * Background jobs an agent still owns at its SubagentStop (OMC_BG_JOBS_GATE=1).
 *
 * The PreToolUse hook records each run_in_background Bash or Agent call of an agent (scripts/lib/owned-jobs.mjs), and the SubagentStop
 * hook passes those records here as the agent's owned tasks. The host lists what is actually running in the payload
 * (`background_tasks`). A job counts only when both agree: a recorded task is confirmed by the host listing it as running, matched by id
 * or, for shell jobs, by command. A recorded task the host does not confirm is ignored.
 */

/** A background job as the host lists it in a Stop or SubagentStop payload. */
export interface HostBackgroundTask {
  id: string;
  type?: string;
  status?: string;
  command?: string;
}

/** A job the stopping agent started, as the PreToolUse hook recorded it. `id` is the tool-use id when the call carried one. */
export interface OwnedTask {
  id?: string;
  type: "shell" | "task";
  description: string;
}

/** A job the stopping agent still owns, under the id the host reports. */
export interface OwnedJob {
  id: string;
  description: string;
}

export function confirmedOwnedJobs(
  ownedTasks: readonly OwnedTask[],
  hostTasks: readonly HostBackgroundTask[] | undefined,
): OwnedJob[] {
  if (!Array.isArray(hostTasks)) return [];
  const running = hostTasks.filter((task) => task?.status === "running" && typeof task.id === "string");
  const jobs: OwnedJob[] = [];
  const confirmed = new Set<string>();
  for (const task of ownedTasks) {
    const host =
      (task.id === undefined ? undefined : running.find((candidate) => candidate.id === task.id)) ??
      (task.type === "shell"
        ? running.find((candidate) => candidate.type === "shell" && candidate.command === task.description)
        : undefined);
    if (!host || confirmed.has(host.id)) continue;
    confirmed.add(host.id);
    jobs.push({ id: host.id, description: host.command ?? task.description });
  }
  return jobs;
}
