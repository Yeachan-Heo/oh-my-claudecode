/**
 * Active work sessions for a team report: the same state as
 * `omc mission-board --json`, reduced to counts. Objectives, agent updates and
 * timeline details are conversation content and are never copied.
 */
import { discoverTeamMissionBoardState, listMissionBoardSessionIds, mergeMissionBoardStates, refreshMissionBoardState, } from '../hud/mission-board.js';
/** The limits `omc mission-board --json` uses. */
const MISSION_BOARD_CONFIG = {
    enabled: true,
    maxMissions: 5,
    maxAgentsPerMission: 8,
    maxTimelineEvents: 8,
    persistCompletedForMinutes: 20,
};
export function projectMissionBoard(state) {
    return {
        missions: state.missions.map((mission) => ({
            name: mission.name,
            source: mission.source,
            status: mission.status,
            workerCount: mission.workerCount,
            taskCounts: { ...mission.taskCounts },
            updatedAt: mission.updatedAt,
        })),
    };
}
/** Reads the state the way the command does: persisted sessions when there are any, otherwise the team state on disk. */
export function currentMissionBoard(cwd) {
    const sessionIds = listMissionBoardSessionIds(cwd).slice(0, 5);
    const state = sessionIds.length === 0
        ? discoverTeamMissionBoardState(cwd, MISSION_BOARD_CONFIG)
        : mergeMissionBoardStates(sessionIds.map((sessionId) => refreshMissionBoardState(cwd, MISSION_BOARD_CONFIG, sessionId)), MISSION_BOARD_CONFIG);
    return projectMissionBoard(state);
}
