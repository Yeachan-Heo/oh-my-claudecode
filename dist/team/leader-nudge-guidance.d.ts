import type { TeamSnapshotV2 } from './runtime-v2.js';
export type TeamLeaderNextAction = 'shutdown' | 'reuse-current-team' | 'launch-new-team' | 'keep-checking-status';
export interface TeamLeaderGuidanceInput {
    tasks: {
        pending: number;
        blocked: number;
        inProgress: number;
        completed: number;
        failed: number;
    };
    workers: {
        total: number;
        alive: number;
        idle: number;
        nonReporting: number;
    };
}
export interface TeamLeaderGuidance {
    nextAction: TeamLeaderNextAction;
    reason: string;
    message: string;
}
/**
 * Builds the guidance input from a team snapshot. With OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS=1,
 * a worker whose provider is dead is neither alive nor idle, even if its pane still exists.
 * Dead providers never reach nonReportingWorkers, so that count needs no filter.
 */
export declare function buildTeamLeaderGuidanceInput(snapshot: Pick<TeamSnapshotV2, 'tasks' | 'workers' | 'nonReportingWorkers'>): TeamLeaderGuidanceInput;
export declare function deriveTeamLeaderGuidance(input: TeamLeaderGuidanceInput): TeamLeaderGuidance;
