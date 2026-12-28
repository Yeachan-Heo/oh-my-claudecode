import type { WorkerProfile } from './allocation-policy.js';
import { type TrackRecord } from './track-record.js';
/**
 * Routing inputs read from disk when a team starts. Loaded only when the leader has OMC_TEAM_TRACK_RECORD=1;
 * `undefined` means the switch is off and routing uses the built-in rules alone. Outcome writes do not read
 * this switch: the team config stores the decision (`track_record_enabled`), since worker processes never get it.
 */
export interface TeamRoutingState {
    /** Profiles keyed by worker role or agent type. */
    profiles: Record<string, WorkerProfile>;
    trackRecord: TrackRecord;
}
export declare function isTeamRoutingEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function teamProfilesPath(cwd: string): string;
export declare function loadTeamRoutingState(cwd: string, env?: NodeJS.ProcessEnv): Promise<TeamRoutingState | undefined>;
/** Profile for a worker: the role's entry wins over the agent type's entry. */
export declare function workerProfile(routing: TeamRoutingState | undefined, role: string, agentType: string): WorkerProfile | undefined;
