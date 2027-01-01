import type { StartTeamV2Config, TeamStartupPlan } from './runtime-v2.js';
import { workerRoleOf, type TrustLevel } from './track-record.js';
import {
  localFindings,
  preflightEnabled,
  preflightInput,
  preflightWorkers,
  type PreflightFinding,
  type PreflightHost,
  type PreflightWorker,
} from './start-preflight.js';

/**
 * Read-only projection of the launch `startTeamV2` would perform. `launch_preview`
 * records that the dry run starts nothing and writes nothing.
 */
export interface TeamStartupPreview {
  team_name: string;
  configured_agents: Array<{
    worker: string;
    agent_type: string;
    role: string;
    binary_path: string | null;
    binary_error: string | null;
    /** Null when the track record is not loaded (OMC_TEAM_TRACK_RECORD is off). */
    trust_level: TrustLevel | null;
    /** Present only when OMC_TEAM_PREFLIGHT is on: the model and effort passed to the CLI. */
    model?: string | null;
    effort?: string | null;
    effort_source?: PreflightWorker['effort_source'];
    /** Present only for a remote worker: the ssh host it runs on and the folder there. */
    host?: string;
    workspace?: string | null;
  }>;
  /** `task_index` is one-based, matching the task ids written to team state. */
  task_assignments: Array<{
    task_index: number;
    subject: string;
    worker: string | null;
    class: 'assigned' | 'blocked';
    reason: string;
    blocked_by: string[];
  }>;
  launch_preview: {
    process_started: false;
    tmux_session_created: false;
    state_written: false;
    provider_called: false;
  };
  status_projection: {
    workers: number;
    tasks: number;
    assigned: number;
    blocked: number;
    workspace_mode: string;
    worktree_mode: string;
    ok: boolean;
  };
  /**
   * Local start checks run on this host; `not_run` names checks the dry run could not perform.
   * Present only when OMC_TEAM_PREFLIGHT is on.
   */
  preflight?: {
    findings: PreflightFinding[];
    not_run: string[];
  };
  /** Gates that only a real start passes; the dry run reports them without running them. */
  future_gates: string[];
}

export function buildTeamStartupPreview(
  config: StartTeamV2Config,
  plan: TeamStartupPlan,
  host: PreflightHost = {},
): TeamStartupPreview {
  const env = host.env ?? process.env;
  const preflightOn = preflightEnabled(env);
  const findings = preflightOn ? localFindings(preflightInput(plan), host) : [];
  const hasProblem = findings.some((finding) => finding.level === 'problem');
  const launchByWorker = new Map<string, PreflightWorker>();
  if (preflightOn) {
    for (const launch of preflightWorkers(config, plan, host)) launchByWorker.set(launch.name, launch);
  }
  const configuredAgents = plan.workerNames.map((worker, index) => {
    const agentType = plan.startupAssignments.get(worker)!.agentType;
    const remote = plan.workerHosts?.[index];
    // A remote worker's binary is on its host; the leader's resolution does not describe it.
    const binaryError = remote === undefined
      ? plan.missingBinaryReasons.find((entry) => entry.agentType === agentType)
      : undefined;
    const launch = launchByWorker.get(worker);
    return {
      worker,
      agent_type: agentType,
      role: workerRoleOf(plan.startupAssignments.get(worker)!.role, config.workerRoles?.[index], agentType),
      binary_path: remote === undefined ? (plan.resolvedBinaryPaths.get(agentType) ?? null) : null,
      binary_error: binaryError?.reason ?? null,
      trust_level: plan.workerTrust.get(worker) ?? null,
      ...(launch ? { model: launch.model, effort: launch.effort, effort_source: launch.effort_source } : {}),
      ...(remote === undefined ? {} : { host: remote.name, workspace: remote.workspace ?? null }),
    };
  });
  // The Codex account is asked for local Codex workers only.
  const localCodex = plan.workerNames.some(
    (worker, index) => plan.startupAssignments.get(worker)!.agentType === 'codex' && plan.workerHosts?.[index] === undefined,
  );
  const remoteWorkers = plan.workerHosts?.some((remote) => remote !== undefined) ?? false;

  const allocationByTask = new Map(
    plan.startupAllocations.map((allocation) => [allocation.taskIndex, allocation]),
  );
  const taskAssignments = config.tasks.map((task, index) => {
    const blockedBy = plan.dependencyByIndex.get(index) ?? [];
    if (blockedBy.length > 0) {
      return {
        task_index: index + 1,
        subject: task.subject,
        worker: null,
        class: 'blocked' as const,
        reason: 'waits for dependencies',
        blocked_by: [...blockedBy],
      };
    }
    // Startup allocates every task without dependencies, so an allocation always exists here.
    const allocation = allocationByTask.get(index)!;
    return {
      task_index: index + 1,
      subject: task.subject,
      worker: allocation.workerName,
      class: 'assigned' as const,
      reason: allocation.reason,
      blocked_by: [],
    };
  });

  return {
    team_name: plan.sanitizedTeamName,
    configured_agents: configuredAgents,
    task_assignments: taskAssignments,
    launch_preview: {
      process_started: false,
      tmux_session_created: false,
      state_written: false,
      provider_called: false,
    },
    status_projection: {
      workers: plan.workerNames.length,
      tasks: config.tasks.length,
      assigned: taskAssignments.filter((task) => task.class === 'assigned').length,
      blocked: taskAssignments.filter((task) => task.class === 'blocked').length,
      workspace_mode: plan.workspaceMode,
      worktree_mode: plan.worktreeMode,
      ok: plan.missingBinaryReasons.length === 0 && !hasProblem,
    },
    ...(preflightOn
      ? { preflight: { findings, not_run: env.OMC_CODEX_DISCOVERY === '1' && localCodex ? ['codex_account'] : [] } }
      : {}),
    future_gates: [
      'cli_binary_preflight',
      ...(remoteWorkers ? ['remote_host_probe'] : []),
      'worker_binary_attestation',
      'team_instance_reservation',
      'tmux_session',
      'worker_launch',
    ],
  };
}
