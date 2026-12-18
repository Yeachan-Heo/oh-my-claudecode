import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTeamRoutingState, workerProfile } from '../routing-state.js';

function workspaceWithProfiles(content: string): string {
  const cwd = mkdtempSync(join(tmpdir(), 'omc-routing-state-'));
  mkdirSync(join(cwd, '.omc', 'team'), { recursive: true });
  writeFileSync(join(cwd, '.omc', 'team', 'profiles.json'), content);
  return cwd;
}

describe('loadTeamRoutingState', () => {
  it('returns undefined when OMC_TEAM_TRACK_RECORD is not 1', async () => {
    const cwd = workspaceWithProfiles(JSON.stringify({ executor: { handles: ['css'] } }));

    await expect(loadTeamRoutingState(cwd, {})).resolves.toBeUndefined();
    await expect(loadTeamRoutingState(cwd, { OMC_TEAM_TRACK_RECORD: '0' })).resolves.toBeUndefined();
  });

  it('reads profiles keyed by role and keeps only string keywords', async () => {
    const cwd = workspaceWithProfiles(JSON.stringify({
      executor: { handles: ['css', 42], does_not_handle: ['sql'] },
    }));

    const state = await loadTeamRoutingState(cwd, { OMC_TEAM_TRACK_RECORD: '1' });

    expect(state?.profiles.executor).toEqual({ handles: ['css'], does_not_handle: ['sql'] });
  });

  it('treats a missing profiles file as no profiles', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-routing-empty-'));

    await expect(loadTeamRoutingState(cwd, { OMC_TEAM_TRACK_RECORD: '1' }))
      .resolves.toEqual({ profiles: {}, trackRecord: {} });
  });

  it('reads the track record alongside the profiles when the switch is on', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-routing-record-'));
    mkdirSync(join(cwd, '.omc', 'state'), { recursive: true });
    writeFileSync(
      join(cwd, '.omc', 'state', 'team-track-record.json'),
      JSON.stringify({ 'codex:executor': { completions: 5, failures: 0, reopened: 0, total_ms: 0 } }),
    );

    const state = await loadTeamRoutingState(cwd, { OMC_TEAM_TRACK_RECORD: '1' });

    expect(state?.trackRecord['codex:executor']?.completions).toBe(5);
  });

  it('rejects a profiles file whose root is not an object', async () => {
    const cwd = workspaceWithProfiles('[]');

    await expect(loadTeamRoutingState(cwd, { OMC_TEAM_TRACK_RECORD: '1' }))
      .rejects.toThrow(/team_profiles_invalid/);
  });
});

describe('workerProfile', () => {
  it('prefers the role entry over the agent type entry', () => {
    const routing = {
      profiles: {
        executor: { handles: ['css'] },
        codex: { handles: ['sql'] },
      },
      trackRecord: {},
    };

    expect(workerProfile(routing, 'executor', 'codex')).toEqual({ handles: ['css'] });
    expect(workerProfile(routing, 'reviewer', 'codex')).toEqual({ handles: ['sql'] });
    expect(workerProfile(undefined, 'executor', 'codex')).toBeUndefined();
  });
});
