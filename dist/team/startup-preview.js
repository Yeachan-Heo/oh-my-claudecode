import { workerRoleOf } from './track-record.js';
export function buildTeamStartupPreview(config, plan) {
    const configuredAgents = plan.workerNames.map((worker, index) => {
        const agentType = plan.startupAssignments.get(worker).agentType;
        const binaryError = plan.missingBinaryReasons.find((entry) => entry.agentType === agentType);
        return {
            worker,
            agent_type: agentType,
            role: workerRoleOf(plan.startupAssignments.get(worker).role, config.workerRoles?.[index], agentType),
            binary_path: plan.resolvedBinaryPaths.get(agentType) ?? null,
            binary_error: binaryError?.reason ?? null,
            trust_level: plan.workerTrust.get(worker) ?? null,
        };
    });
    const allocationByTask = new Map(plan.startupAllocations.map((allocation) => [allocation.taskIndex, allocation]));
    const taskAssignments = config.tasks.map((task, index) => {
        const blockedBy = plan.dependencyByIndex.get(index) ?? [];
        if (blockedBy.length > 0) {
            return {
                task_index: index + 1,
                subject: task.subject,
                worker: null,
                class: 'blocked',
                reason: 'waits for dependencies',
                blocked_by: [...blockedBy],
            };
        }
        // Startup allocates every task without dependencies, so an allocation always exists here.
        const allocation = allocationByTask.get(index);
        return {
            task_index: index + 1,
            subject: task.subject,
            worker: allocation.workerName,
            class: 'assigned',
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
            ok: plan.missingBinaryReasons.length === 0,
        },
        future_gates: [
            'cli_binary_preflight',
            'worker_binary_attestation',
            'team_instance_reservation',
            'tmux_session',
            'worker_launch',
        ],
    };
}
