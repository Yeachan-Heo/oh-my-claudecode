import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveSessionStatePaths } from '../../../lib/worktree-paths.js';

vi.mock('../callbacks.js', () => ({
  triggerStopCallbacks: vi.fn(async () => undefined),
}));

vi.mock('../../../notifications/index.js', () => ({
  notify: vi.fn(async () => undefined),
  teamWorkerQuiet: () => false,
}));

vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({
    requestedSessions: 0,
    foundSessions: 0,
    terminatedSessions: 0,
    errors: [],
  })),
}));

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>(
    '../../../lib/worktree-paths.js',
  );
  return {
    ...actual,
    resolveToWorktreeRoot: vi.fn((dir?: string) => dir ?? process.cwd()),
  };
});

import { processSessionEnd } from '../index.js';

describe('processSessionEnd mode state cleanup (issue #1427)', () => {
  let tmpDir: string;
  let transcriptPath: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-mode-state-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;
    transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'done' }] },
      }),
      'utf-8',
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('sweeps old files of gone sessions at session end and keeps unknown sessions', async () => {
    const stateDir = path.join(tmpDir, '.omc', 'state');
    const sessionsDir = path.join(tmpDir, '.omc', 'sessions');
    const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    const write = (file: string, body: unknown): string => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(body));
      fs.utimesSync(file, twoDaysAgo, twoDaysAgo);
      return file;
    };

    // Ended normally: no marker, and the ended record exists.
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, 'pid-1427-ended.json'), '{}');
    const endedFile = write(path.join(stateDir, 'autopilot-session-pid-1427-ended.json'), { active: false });

    // Dead: its marker names a transcript that is older than a day.
    const oldTranscript = path.join(tmpDir, 'old-transcript.jsonl');
    fs.writeFileSync(oldTranscript, '{}\n');
    fs.utimesSync(oldTranscript, twoDaysAgo, twoDaysAgo);
    write(path.join(stateDir, 'sessions', 'pid-1427-dead', 'session-started.json'), {
      session_id: 'pid-1427-dead',
      transcript_path: oldTranscript,
    });
    const deadFile = write(path.join(stateDir, 'autopilot-session-pid-1427-dead.json'), { active: false });
    const checkpoint = write(path.join(stateDir, 'checkpoints', 'checkpoint-dead.json'), { session_id: 'pid-1427-dead' });

    // Unknown: no marker and no ended record.
    const unknownFile = write(path.join(stateDir, 'autopilot-session-pid-1427-unknown.json'), { active: false });

    await processSessionEnd({
      session_id: 'pid-1427-current',
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'other',
    });

    expect(fs.existsSync(endedFile)).toBe(false);
    expect(fs.existsSync(deadFile)).toBe(false);
    expect(fs.existsSync(checkpoint)).toBe(false);
    expect(fs.existsSync(unknownFile)).toBe(true);
  });

  it('removes active session-scoped mode state for the ending session', async () => {
    const sessionId = 'pid-1427-current';
    const sessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    const sessionStatePath = path.join(sessionDir, 'ultrawork-state.json');
    fs.writeFileSync(
      sessionStatePath,
      JSON.stringify({ active: true, started_at: new Date().toISOString() }),
      'utf-8',
    );

    await processSessionEnd({
      session_id: sessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    expect(fs.existsSync(sessionStatePath)).toBe(false);
  });

  it('removes the SessionStart marker for a normally ending session', async () => {
    const sessionId = 'pid-2816-ended';
    const sessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    const markerPath = path.join(sessionDir, 'session-started.json');
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        session_id: sessionId,
        started_at: '2026-04-20T00:00:00.000Z',
        ppid: process.pid,
      }),
      'utf-8',
    );

    await processSessionEnd({
      session_id: sessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it('does not remove another session\'s session-scoped state', async () => {
    const endingSessionId = 'pid-1427-ending';
    const otherSessionId = 'pid-1427-other';
    const otherSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', otherSessionId);
    fs.mkdirSync(otherSessionDir, { recursive: true });

    const otherSessionStatePath = path.join(otherSessionDir, 'ultrawork-state.json');
    fs.writeFileSync(
      otherSessionStatePath,
      JSON.stringify({ active: true, started_at: new Date().toISOString() }),
      'utf-8',
    );

    await processSessionEnd({
      session_id: endingSessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    expect(fs.existsSync(otherSessionStatePath)).toBe(true);
  });


  it('removes active team state for the ending session and preserves other sessions', async () => {
    const endingSessionId = 'pid-1427-team-ending';
    const otherSessionId = 'pid-1427-team-other';
    const stateDir = path.join(tmpDir, '.omc', 'state');
    const endingSessionDir = path.join(stateDir, 'sessions', endingSessionId);
    const otherSessionDir = path.join(stateDir, 'sessions', otherSessionId);
    fs.mkdirSync(endingSessionDir, { recursive: true });
    fs.mkdirSync(otherSessionDir, { recursive: true });

    const endingSessionStatePath = path.join(endingSessionDir, 'team-state.json');
    const otherSessionStatePath = path.join(otherSessionDir, 'team-state.json');
    const legacyStatePath = path.join(stateDir, 'team-state.json');

    fs.writeFileSync(
      endingSessionStatePath,
      JSON.stringify({ active: true, current_phase: 'team-exec', started_at: new Date().toISOString() }),
      'utf-8',
    );
    fs.writeFileSync(
      otherSessionStatePath,
      JSON.stringify({ active: true, current_phase: 'team-verify', started_at: new Date().toISOString() }),
      'utf-8',
    );
    fs.writeFileSync(
      legacyStatePath,
      JSON.stringify({ active: true, session_id: endingSessionId, current_phase: 'team-exec' }),
      'utf-8',
    );

    await processSessionEnd({
      session_id: endingSessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    expect(fs.existsSync(endingSessionStatePath)).toBe(false);
    expect(fs.existsSync(legacyStatePath)).toBe(false);
    expect(fs.existsSync(otherSessionStatePath)).toBe(true);
  });
  it('removes both session-scoped and matching legacy state for the ending session', async () => {
    const sessionId = 'pid-1427-legacy';
    const stateDir = path.join(tmpDir, '.omc', 'state');
    const sessionDir = path.join(stateDir, 'sessions', sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    const sessionStatePath = path.join(sessionDir, 'autopilot-state.json');
    const legacyStatePath = path.join(stateDir, 'autopilot-state.json');

    fs.writeFileSync(
      sessionStatePath,
      JSON.stringify({ active: true, started_at: new Date().toISOString() }),
      'utf-8',
    );
    fs.writeFileSync(
      legacyStatePath,
      JSON.stringify({ active: true, session_id: sessionId, started_at: new Date().toISOString() }),
      'utf-8',
    );

    await processSessionEnd({
      session_id: sessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    expect(fs.existsSync(sessionStatePath)).toBe(false);
    expect(fs.existsSync(legacyStatePath)).toBe(false);
  });

  it('cleans up mission-state.json entries for the ending session', async () => {
    const endingSessionId = 'pid-mission-ending';
    const otherSessionId = 'pid-mission-other';
    const stateDir = path.join(tmpDir, '.omc', 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    const missionStatePath = path.join(stateDir, 'mission-state.json');
    fs.writeFileSync(
      missionStatePath,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        missions: [
          { id: `session:${endingSessionId}:ultrawork`, source: 'session', label: 'ending session mission' },
          { id: `session:${otherSessionId}:ultrawork`, source: 'session', label: 'other session mission' },
          { id: 'team-pipeline-abc', source: 'team', label: 'team mission' },
        ],
      }),
      'utf-8',
    );

    await processSessionEnd({
      session_id: endingSessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    const updated = JSON.parse(fs.readFileSync(missionStatePath, 'utf-8'));
    expect(updated.missions).toHaveLength(2);
    expect(updated.missions.some((m: Record<string, unknown>) => m.id === `session:${otherSessionId}:ultrawork`)).toBe(true);
    expect(updated.missions.some((m: Record<string, unknown>) => m.source === 'team')).toBe(true);
    expect(updated.missions.some((m: Record<string, unknown>) => (m.id as string).includes(endingSessionId))).toBe(false);
  });

  it('removes the mission state file of the ending session and keeps the one of another session', async () => {
    vi.stubEnv('OMC_ATTENTION', '1');
    const endingSessionId = 'pid-session-file-ending';
    const otherSessionId = 'pid-session-file-other';
    const endingPath = resolveSessionStatePaths('mission-state', endingSessionId, tmpDir).sessionScoped;
    const otherPath = resolveSessionStatePaths('mission-state', otherSessionId, tmpDir).sessionScoped;
    for (const file of [endingPath, otherPath]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ updatedAt: new Date().toISOString(), missions: [] }), 'utf-8');
    }

    await processSessionEnd({
      session_id: endingSessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    expect(fs.existsSync(endingPath)).toBe(false);
    expect(fs.existsSync(otherPath)).toBe(true);
  });

  it('keeps the mission state file of the ending session without OMC_ATTENTION=1', async () => {
    vi.stubEnv('OMC_ATTENTION', '0');
    const endingSessionId = 'pid-session-file-kept';
    const endingPath = resolveSessionStatePaths('mission-state', endingSessionId, tmpDir).sessionScoped;
    fs.mkdirSync(path.dirname(endingPath), { recursive: true });
    fs.writeFileSync(endingPath, JSON.stringify({ updatedAt: new Date().toISOString(), missions: [] }), 'utf-8');

    await processSessionEnd({
      session_id: endingSessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    expect(fs.existsSync(endingPath)).toBe(true);
  });
});
