/**
 * The mission board reads and writes session and team state at the git root when its directory is a git
 * subdirectory. A team launched from a subdirectory stays visible from that subdirectory.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  listMissionBoardSessionIds,
  readMissionBoardView,
  recordMissionAgentStart,
} from '../../hud/mission-board.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

const SESSION = 'sess-anchor';

function addTeam(
  root: string,
  teamName: string,
  { task = `Task of ${teamName}`, createdAt = '2026-10-29T18:00:00.000Z' }: { task?: string; createdAt?: string } = {},
): void {
  const teamRoot = join(root, '.omc', 'state', 'team', teamName);
  mkdirSync(join(teamRoot, 'tasks'), { recursive: true });
  writeFileSync(
    join(teamRoot, 'config.json'),
    JSON.stringify({
      name: teamName,
      task,
      created_at: createdAt,
      workers: [{ name: 'worker-1', role: 'executor', assigned_tasks: ['1'] }],
    }),
  );
  writeFileSync(
    join(teamRoot, 'tasks', '1.json'),
    JSON.stringify({ id: '1', subject: 'Discover live teams', status: 'in_progress', owner: 'worker-1' }),
  );
}

describe('mission board state anchor for git subdirectories', () => {
  let repo: string;
  let subdir: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(homedir(), 'mission-anchor-')));
    subdir = join(repo, 'apps', 'web');
    mkdirSync(subdir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
    clearWorktreeCache();
  });

  afterEach(() => {
    clearWorktreeCache();
    rmSync(repo, { recursive: true, force: true });
  });

  const start = (directory: string) =>
    recordMissionAgentStart(
      directory,
      {
        sessionId: SESSION,
        agentId: 'agent-1',
        agentType: 'oh-my-claudecode:executor',
        parentMode: 'autopilot',
        taskDescription: 'Anchor the board',
      },
      SESSION,
    );

  it('lists a session written from a subdirectory at the git root', () => {
    start(subdir);
    expect(listMissionBoardSessionIds(repo)).toEqual([SESSION]);
  });

  it('lists a session written at the git root from a subdirectory', () => {
    start(repo);
    expect(listMissionBoardSessionIds(subdir)).toEqual([SESSION]);
  });

  it('reads the session mission written from a subdirectory at the git root', () => {
    start(subdir);
    const sources = readMissionBoardView(repo, undefined, SESSION).missions.map((mission) => mission.source);
    expect(sources).toContain('session');
  });

  it('shows a team of the git root from a subdirectory', () => {
    addTeam(repo, 'alpha');
    const ids = readMissionBoardView(subdir, undefined, SESSION).missions.map((mission) => mission.id);
    expect(ids).toContain('team:alpha');
  });

  it('keeps a team launched from a subdirectory visible from that subdirectory', () => {
    addTeam(subdir, 'beta');
    const ids = readMissionBoardView(subdir, undefined, SESSION).missions.map((mission) => mission.id);
    expect(ids).toContain('team:beta');
  });

  // The same team name at the git root and in a subdirectory is one mission: the entry with the newer updatedAt wins.
  const OLDER = '2026-10-29T18:00:00.000Z';
  const NEWER = '2026-10-30T18:00:00.000Z';
  const sameNameTeam = (directory: string) =>
    readMissionBoardView(directory, undefined, SESSION)
      .missions.filter((mission) => mission.id === 'team:gamma')
      .map((mission) => ({ objective: mission.objective, updatedAt: mission.updatedAt }));

  it('keeps the git root copy when it is the newer one, read from the subdirectory', () => {
    addTeam(repo, 'gamma', { task: 'Root copy', createdAt: NEWER });
    addTeam(subdir, 'gamma', { task: 'Subdirectory copy', createdAt: OLDER });
    expect(sameNameTeam(subdir)).toEqual([{ objective: 'Root copy', updatedAt: NEWER }]);
  });

  it('keeps the subdirectory copy when it is the newer one, read from the subdirectory', () => {
    addTeam(repo, 'gamma', { task: 'Root copy', createdAt: OLDER });
    addTeam(subdir, 'gamma', { task: 'Subdirectory copy', createdAt: NEWER });
    expect(sameNameTeam(subdir)).toEqual([{ objective: 'Subdirectory copy', updatedAt: NEWER }]);
  });
});
