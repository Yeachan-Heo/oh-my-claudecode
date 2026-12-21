import { describe, expect, it } from 'vitest';
import type { MissionBoardMission, MissionBoardState } from '../../hud/mission-board.js';
import { projectMissionBoard } from '../mission-board.js';
import { renderTeamReport } from '../template.js';
import { buildReport } from '../aggregate.js';
import { reportWindow } from '../collect-github.js';

const CHAT = 'PRIVATE_CHAT_TEXT_must_not_leave';

function mission(): MissionBoardMission {
  return {
    id: 'm1',
    source: 'session',
    name: 'release-notes',
    objective: `objective: ${CHAT}`,
    createdAt: '2026-12-18T08:00:00.000Z',
    updatedAt: '2026-12-18T09:00:00.000Z',
    status: 'running',
    workerCount: 2,
    taskCounts: { total: 4, pending: 1, blocked: 0, inProgress: 1, completed: 2, failed: 0 },
    agents: [
      {
        name: 'writer',
        role: 'writer',
        status: 'running',
        currentStep: 'drafting',
        latestUpdate: `latest: ${CHAT}`,
        completedSummary: `done: ${CHAT}`,
      },
    ],
    timeline: [
      { id: 't1', at: '2026-12-18T09:00:00.000Z', kind: 'update', agent: 'writer', detail: `detail: ${CHAT}`, sourceKey: 'k1' },
    ],
  };
}

const STATE: MissionBoardState = { updatedAt: '2026-12-18T09:00:00.000Z', missions: [mission()] };

describe('projectMissionBoard', () => {
  it('keeps counts and status and drops every conversation field', () => {
    const section = projectMissionBoard(STATE);
    expect(section).toEqual({
      missions: [
        {
          name: 'release-notes',
          source: 'session',
          status: 'running',
          workerCount: 2,
          taskCounts: { total: 4, pending: 1, blocked: 0, inProgress: 1, completed: 2, failed: 0 },
          updatedAt: '2026-12-18T09:00:00.000Z',
        },
      ],
    });
    expect(JSON.stringify(section)).not.toContain(CHAT);
  });

  it('the rendered report carries no conversation text either', () => {
    const data = buildReport({
      window: reportWindow('day', new Date('2026-12-19T00:00:00.000Z')),
      generatedAt: '2026-12-19T00:00:00.000Z',
      github: [],
      missionBoard: projectMissionBoard(STATE),
      warnings: [],
    });
    const markdown = renderTeamReport(1, data);
    expect(markdown).toContain('## Current sessions');
    expect(markdown).toContain('| release-notes | session | running | 2 | 2/4 |');
    expect(markdown).not.toContain(CHAT);
  });

  it('says so when no mission is active', () => {
    const data = buildReport({
      window: reportWindow('day', new Date('2026-12-19T00:00:00.000Z')),
      generatedAt: '2026-12-19T00:00:00.000Z',
      github: [],
      missionBoard: { missions: [] },
      warnings: [],
    });
    expect(renderTeamReport(1, data)).toContain('No active missions.');
  });
});
