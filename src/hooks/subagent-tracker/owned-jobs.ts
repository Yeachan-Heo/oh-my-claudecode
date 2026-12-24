/**
 * Background jobs an agent still owns at its SubagentStop (OMC_BG_JOBS_GATE=1).
 *
 * The PreToolUse hook records each run_in_background Bash or Agent call of an agent (scripts/lib/owned-jobs.mjs), and the SubagentStop
 * hook passes those records here as the agent's owned tasks. The host lists what is actually running in the payload
 * (`background_tasks`). A job counts only when both agree: a recorded task is confirmed by the host listing it as running, matched by id
 * or, for shell jobs, by the SHA-256 of the whole command. Each host job confirms at most one recorded job, so two identical commands
 * are two jobs. A recorded task the host does not confirm is ignored.
 */
import { createHash } from "node:crypto";

/** A background job as the host lists it in a Stop or SubagentStop payload. */
export interface HostBackgroundTask {
  id: string;
  type?: string;
  status?: string;
  command?: string;
}

/**
 * A job the stopping agent started, as the PreToolUse hook recorded it. `id` is the tool-use id when the call carried one. For a shell
 * job `command_sha256` is the hash of the whole command; `description` is a bounded, masked prefix for display.
 */
export interface OwnedTask {
  id?: string;
  type: "shell" | "task";
  description: string;
  command_sha256?: string;
}

/** A job the stopping agent still owns, under the id the host reports. */
export interface OwnedJob {
  id: string;
  description: string;
}

export function commandSha256(command: string): string {
  return createHash("sha256").update(command).digest("hex");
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
    // A host job already confirmed for another recorded job is not offered again.
    const unclaimed = running.filter((candidate) => !confirmed.has(candidate.id));
    const host =
      (task.id === undefined ? undefined : unclaimed.find((candidate) => candidate.id === task.id)) ??
      (task.type === "shell" && task.command_sha256 !== undefined
        ? unclaimed.find(
            (candidate) =>
              candidate.type === "shell" &&
              typeof candidate.command === "string" &&
              commandSha256(candidate.command) === task.command_sha256,
          )
        : undefined);
    if (!host) continue;
    confirmed.add(host.id);
    jobs.push({ id: host.id, description: host.command ?? task.description });
  }
  return jobs;
}
