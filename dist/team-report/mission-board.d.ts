/**
 * Active work sessions for a team report: the same state as
 * `omc mission-board --json`, reduced to counts. Objectives, agent updates and
 * timeline details are conversation content and are never copied.
 */
import { type MissionBoardMission, type MissionBoardSource, type MissionBoardState, type MissionBoardStatus } from '../hud/mission-board.js';
export interface MissionRow {
    name: string;
    source: MissionBoardSource;
    status: MissionBoardStatus;
    workerCount: number;
    taskCounts: MissionBoardMission['taskCounts'];
    updatedAt: string;
}
export interface MissionBoardSection {
    missions: MissionRow[];
}
export declare function projectMissionBoard(state: MissionBoardState): MissionBoardSection;
/** Reads the state the way the command does: persisted sessions when there are any, otherwise the team state on disk. */
export declare function currentMissionBoard(cwd: string): MissionBoardSection;
