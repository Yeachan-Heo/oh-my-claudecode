import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({
    requestedSessions: 0,
    foundSessions: 0,
    terminatedSessions: 0,
    errors: [],
  })),
}));

import { cleanupMissionState, cleanupTransientState, processSessionEndCleanupWorker } from '../index.js';
import { cleanupBridgeSessions } from '../../../tools/python-repl/bridge-manager.js';

describe('session end: agent replay logs of other sessions', () => {
  let tmpRoot: string;
  let stateDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-replay-'));
    vi.stubEnv('HOME', tmpRoot);
    vi.stubEnv('USERPROFILE', tmpRoot);
    stateDir = path.join(tmpRoot, '.omc', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('removes only the ending session replay log and keeps a concurrent session replay log', () => {
    fs.writeFileSync(path.join(stateDir, 'agent-replay-session-A.jsonl'), '{}\n');
    fs.writeFileSync(path.join(stateDir, 'agent-replay-session-B.jsonl'), '{}\n');

    cleanupTransientState(tmpRoot, 'session-A');

    expect(fs.existsSync(path.join(stateDir, 'agent-replay-session-A.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'agent-replay-session-B.jsonl'))).toBe(true);
  });

  it('still sweeps every agent replay log when no endingSessionId is given (legacy callers)', () => {
    fs.writeFileSync(path.join(stateDir, 'agent-replay-session-A.jsonl'), '{}\n');
    fs.writeFileSync(path.join(stateDir, 'agent-replay-session-B.jsonl'), '{}\n');

    cleanupTransientState(tmpRoot);

    expect(fs.existsSync(path.join(stateDir, 'agent-replay-session-A.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'agent-replay-session-B.jsonl'))).toBe(false);
  });
});

describe('cleanupMissionState: session id matching', () => {
  let tmpRoot: string;
  let missionFile: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-mission-'));
    // A non-git directory resolves its state under HOME: point HOME at tmpRoot so the file written below is the one read.
    vi.stubEnv('HOME', tmpRoot);
    vi.stubEnv('USERPROFILE', tmpRoot);
    fs.mkdirSync(path.join(tmpRoot, '.omc', 'state'), { recursive: true });
    missionFile = path.join(tmpRoot, '.omc', 'state', 'mission-state.json');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function missionIdsAfterCleanup(sessionId: string, ids: string[]): string[] {
    fs.writeFileSync(
      missionFile,
      JSON.stringify({ missions: ids.map((id) => ({ id, source: 'session' })) }),
    );
    cleanupMissionState(tmpRoot, sessionId);
    const parsed = JSON.parse(fs.readFileSync(missionFile, 'utf-8')) as { missions: Array<{ id: string }> };
    return parsed.missions.map((mission) => mission.id);
  }

  it('keeps a sibling session mission whose id only ends with the ending session id', () => {
    const left = missionIdsAfterCleanup('run-1', [
      'session:worker-run-1',
      'session:other-7',
    ]);
    expect(left).toEqual(['session:worker-run-1', 'session:other-7']);
  });

  it('keeps session:sess-1 when the ending session id is "1"', () => {
    const left = missionIdsAfterCleanup('1', ['session:sess-1']);
    expect(left).toEqual(['session:sess-1']);
  });

  it('still removes the ending session missions, exact id and mode-suffixed id', () => {
    const left = missionIdsAfterCleanup('run-1', [
      'session:run-1',
      'session:run-1:ralph',
      'session:other-7',
    ]);
    expect(left).toEqual(['session:other-7']);
  });
});

describe('processSessionEndCleanupWorker: transcript path from the worker payload', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-worker-'));
    vi.stubEnv('HOME', tmpRoot);
    vi.stubEnv('USERPROFILE', tmpRoot);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('cleans the python_repl bridge sessions named in the transcript given in the payload', async () => {
    const transcriptPath = path.join(tmpRoot, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'python_repl', input: { action: 'execute', researchSessionID: 'bridge-C' } },
          ],
        },
      }),
      'utf-8',
    );

    await processSessionEndCleanupWorker({
      directory: tmpRoot,
      sessionId: 'session-456',
      transcriptPath,
      cleanupBudgetMs: 2000,
    });

    expect(cleanupBridgeSessions).toHaveBeenCalledTimes(1);
    expect(vi.mocked(cleanupBridgeSessions).mock.calls[0]?.[0]).toEqual(['bridge-C']);
  });
});
