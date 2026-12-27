/**
 * Active work sessions for a team report: the same state as
 * `omc mission-board --json`, reduced to counts. Objectives, agent updates and
 * timeline details are conversation content and are never copied.
 */

import {
  discoverTeamMissionBoardState,
  listMissionBoardSessionIds,
  mergeMissionBoardStates,
  refreshMissionBoardState,
  type MissionBoardConfig,
  type MissionBoardMission,
  type MissionBoardSource,
  type MissionBoardState,
  type MissionBoardStatus,
} from '../hud/mission-board.js';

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

/** The limits `omc mission-board --json` uses. */
const MISSION_BOARD_CONFIG: MissionBoardConfig = {
  enabled: true,
  maxMissions: 5,
  maxAgentsPerMission: 8,
  maxTimelineEvents: 8,
  persistCompletedForMinutes: 20,
};

export function projectMissionBoard(state: MissionBoardState): MissionBoardSection {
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
export function currentMissionBoard(cwd: string): MissionBoardSection {
  const sessionIds = listMissionBoardSessionIds(cwd).slice(0, 5);
  const state = sessionIds.length === 0
    ? discoverTeamMissionBoardState(cwd, MISSION_BOARD_CONFIG)
    : mergeMissionBoardStates(
      sessionIds.map((sessionId) => refreshMissionBoardState(cwd, MISSION_BOARD_CONFIG, sessionId)),
      MISSION_BOARD_CONFIG,
    );
  return projectMissionBoard(state);
}
