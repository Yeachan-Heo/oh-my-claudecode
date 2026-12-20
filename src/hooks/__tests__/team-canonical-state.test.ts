import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  canonicalTeamStateIsTerminal,
  readCanonicalTeamStateCandidate,
  type CanonicalTeamStateCandidate,
} from '../team-canonical-state.js';

function candidate(stage: CanonicalTeamStateCandidate['stage']): CanonicalTeamStateCandidate {
  return {
    teamName: 'demo',
    sessionId: 'sess-1',
    stage,
    active: false,
    startedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:01:00Z',
    task: 'demo',
  };
}

describe('canonicalTeamStateIsTerminal', () => {
  it('treats complete, failed and cancelled stages as terminal', () => {
    expect(canonicalTeamStateIsTerminal(candidate('complete'))).toBe(true);
    expect(canonicalTeamStateIsTerminal(candidate('failed'))).toBe(true);
    expect(canonicalTeamStateIsTerminal(candidate('cancelled'))).toBe(true);
  });

  it('keeps a running stage non-terminal', () => {
    expect(canonicalTeamStateIsTerminal(candidate('team-exec'))).toBe(false);
    expect(canonicalTeamStateIsTerminal(null)).toBe(false);
  });
});

describe('readCanonicalTeamStateCandidate team selection', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'team-canonical-'));
    // A git root keeps the team state inside this temp dir. A non-git dir
    // resolves to the shared per-run HOME, so teams would leak between tests.
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeTeam(name: string, sessionId: string, phase: string): void {
    const teamDir = join(getOmcRoot(dir), 'state', 'team', name);
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(
      join(teamDir, 'manifest.json'),
      JSON.stringify({
        name,
        task: name,
        leader: { session_id: sessionId },
        created_at: '2026-01-01T00:00:00Z',
      }),
    );
    writeFileSync(
      join(teamDir, 'phase-state.json'),
      JSON.stringify({ current_phase: phase, updated_at: '2026-01-01T00:01:00Z' }),
    );
  }

  it('returns an executing team over an alphabetically earlier completed team', () => {
    writeTeam('alpha', 'sess-1', 'completed');
    writeTeam('beta', 'sess-1', 'executing');
    const result = readCanonicalTeamStateCandidate(dir, 'sess-1');
    expect(result?.teamName).toBe('beta');
    expect(result?.stage).toBe('team-exec');
  });

  it('returns a live fixing team over an alphabetically earlier failed team', () => {
    writeTeam('a-failed', 'sess-1', 'failed');
    writeTeam('z-live', 'sess-1', 'fixing');
    const result = readCanonicalTeamStateCandidate(dir, 'sess-1');
    expect(result?.teamName).toBe('z-live');
    expect(result?.stage).toBe('team-fix');
  });

  it('falls back to a terminal team when no team is live', () => {
    writeTeam('alpha', 'sess-1', 'completed');
    const result = readCanonicalTeamStateCandidate(dir, 'sess-1');
    expect(result?.teamName).toBe('alpha');
    expect(result?.stage).toBe('complete');
    expect(canonicalTeamStateIsTerminal(result)).toBe(true);
  });
});
