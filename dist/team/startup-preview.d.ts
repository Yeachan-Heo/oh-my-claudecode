import type { StartTeamV2Config, TeamStartupPlan } from './runtime-v2.js';
import { type TrustLevel } from './track-record.js';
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
    /** Gates that only a real start passes; the dry run reports them without running them. */
    future_gates: string[];
}
export declare function buildTeamStartupPreview(config: StartTeamV2Config, plan: TeamStartupPlan): TeamStartupPreview;
