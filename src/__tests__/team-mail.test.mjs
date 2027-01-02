// Tests of the team readers in scripts/lib/team-mail.mjs that the hooks use for finished results and for the leader's session.
// Each case has its own directory under the system temp dir; the team and session names are invented.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { finishedResults, teamLeaderSession } from '../../scripts/lib/team-mail.mjs';

const TEAM = 'team-alpha';

let lane;
beforeAll(() => {
  lane = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-mail-')));
});
afterAll(() => rmSync(lane, { recursive: true, force: true }));

/** The omc root of a case: its team directory is <omcRoot>/state/team/<team>. */
function omcRootOf(name) {
  return join(lane, name);
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function teamDirOf(omcRoot, team = TEAM) {
  return join(omcRoot, 'state', 'team', team);
}

function writeTask(omcRoot, file, task) {
  writeJson(join(teamDirOf(omcRoot), 'tasks', file), task);
}

describe('finishedResults', () => {
  it('lists the completed tasks that have a result and a completion time, oldest completion first', () => {
    const omcRoot = omcRootOf('finished-order');
    writeTask(omcRoot, 'task-1.json', { id: '1', status: 'completed', result: 'first', completed_at: '2026-01-02T10:00:00.000Z' });
    writeTask(omcRoot, 'task-2.json', { id: '2', status: 'completed', result: 'second', completed_at: '2026-01-01T09:00:00.000Z' });
    expect(finishedResults(omcRoot, TEAM)).toEqual([
      { id: '2', completedAt: '2026-01-01T09:00:00.000Z' },
      { id: '1', completedAt: '2026-01-02T10:00:00.000Z' },
    ]);
  });

  it('leaves out tasks that are not completed, have no result or a blank one, or have no completion time', () => {
    const omcRoot = omcRootOf('finished-excluded');
    writeTask(omcRoot, 'task-1.json', { id: '1', status: 'in_progress', result: 'partial', completed_at: '2026-01-01T09:00:00.000Z' });
    writeTask(omcRoot, 'task-2.json', { id: '2', status: 'failed', result: 'broken', completed_at: '2026-01-01T09:00:00.000Z' });
    writeTask(omcRoot, 'task-3.json', { id: '3', status: 'completed', result: '', completed_at: '2026-01-01T09:00:00.000Z' });
    writeTask(omcRoot, 'task-4.json', { id: '4', status: 'completed', result: '   ', completed_at: '2026-01-01T09:00:00.000Z' });
    writeTask(omcRoot, 'task-5.json', { id: '5', status: 'completed', result: 'done' });
    expect(finishedResults(omcRoot, TEAM)).toEqual([]);
  });

  it('gives an empty list for a team without a tasks directory and for an invalid team name', () => {
    const omcRoot = omcRootOf('finished-no-tasks');
    expect(finishedResults(omcRoot, TEAM)).toEqual([]);
    expect(finishedResults(omcRoot, 'bad/team')).toEqual([]);
  });
});

describe('teamLeaderSession', () => {
  it('reads leader_session_id from config.json before the manifest', () => {
    const omcRoot = omcRootOf('leader-config-first');
    writeJson(join(teamDirOf(omcRoot), 'config.json'), { leader_session_id: ' sess-config ' });
    writeJson(join(teamDirOf(omcRoot), 'manifest.json'), { leader: { session_id: 'sess-manifest' } });
    expect(teamLeaderSession(omcRoot, TEAM)).toBe('sess-config');
  });

  it('falls back to the manifest leader.session_id when config.json does not name a leader', () => {
    const omcRoot = omcRootOf('leader-manifest');
    writeJson(join(teamDirOf(omcRoot), 'config.json'), { workers: [] });
    writeJson(join(teamDirOf(omcRoot), 'manifest.json'), { leader: { session_id: 'sess-manifest' } });
    expect(teamLeaderSession(omcRoot, TEAM)).toBe('sess-manifest');
  });

  it('gives an empty string when neither file names a leader, and for an invalid team name', () => {
    const omcRoot = omcRootOf('leader-none');
    writeJson(join(teamDirOf(omcRoot), 'config.json'), {});
    writeJson(join(teamDirOf(omcRoot), 'manifest.json'), { leader: {} });
    expect(teamLeaderSession(omcRoot, TEAM)).toBe('');
    expect(teamLeaderSession(omcRoot, 'bad/team')).toBe('');
  });
});
