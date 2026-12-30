import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const workerModule = vi.hoisted(() => ({
  spawnSessionEndWorker: vi.fn(() => true),
}));

const claimsModule = vi.hoisted(() => ({
  releaseOwnerClaims: vi.fn(),
}));

vi.mock('../worker.js', () => workerModule);
vi.mock('../../../../scripts/lib/file-edit-claims.mjs', () => claimsModule);

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>(
    '../../../lib/worktree-paths.js',
  );
  return {
    ...actual,
    resolveToWorktreeRoot: vi.fn((dir?: string) => dir ?? process.cwd()),
    probeGitTopLevel: vi.fn(() => ({ status: 'not_a_repository' as const })),
  };
});

import { processSessionEnd } from '../index.js';
import { publishSessionEndBootstrap } from '../foreground-bootstrap.js';
import { sessionEndJobPath, sessionEndJobsDirectory } from '../cleanup-manifest.js';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';

type KeyFailure = 'unreadable' | 'parent-is-a-file';

describe('session end when the job key is unavailable', () => {
  let tmpDir: string;
  let transcriptPath: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-key-failure-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;
    vi.stubEnv('OMC_HOME', path.join(tmpDir, 'omc-home'));
    transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'done' }] },
    }), 'utf-8');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  function breakKey(mode: KeyFailure): string {
    const keyPath = getGlobalOmcStatePath('session-end-job.key');
    if (mode === 'unreadable') {
      // A directory in place of the key fails to read as well for root.
      fs.mkdirSync(keyPath, { recursive: true });
    } else {
      // The key's parent is a file, so reading the key fails with ENOTDIR before any creation is tried.
      const statePath = path.dirname(keyPath);
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, 'not-a-directory');
    }
    return keyPath;
  }

  function seedEndingSession(sessionId: string): { marker: string; modeState: string; transient: string } {
    const stateDir = path.join(tmpDir, '.omc', 'state');
    const sessionDir = path.join(stateDir, 'sessions', sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    const marker = path.join(sessionDir, 'session-started.json');
    const modeState = path.join(sessionDir, 'ultrawork-state.json');
    const transient = path.join(stateDir, 'hud-state.json');
    fs.writeFileSync(marker, JSON.stringify({ session_id: sessionId, started_at: new Date().toISOString() }), 'utf-8');
    fs.writeFileSync(modeState, JSON.stringify({ active: true, started_at: new Date().toISOString() }), 'utf-8');
    fs.writeFileSync(transient, '{}');
    return { marker, modeState, transient };
  }

  function input(sessionId: string) {
    return {
      session_id: sessionId,
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd' as const,
      reason: 'prompt_input_exit' as const,
    };
  }

  function expectKeyReported(keyPath: string, stderrSpy: { mock: { calls: unknown[][] } }): void {
    expect(stderrSpy.mock.calls.filter(([text]) => String(text).includes(`cannot read or write the key ${keyPath}`))).toHaveLength(1);
    const exits = fs.readFileSync(path.join(sessionEndJobsDirectory(tmpDir), 'worker-exits.jsonl'), 'utf-8');
    expect(exits).toContain('provenance-key-unavailable');
  }

  it.each<KeyFailure>(['unreadable', 'parent-is-a-file'])(
    'runs local cleanup and writes the summary when the key cannot be read (%s)',
    async (mode) => {
      const sessionId = `key-${mode}`;
      const seeded = seedEndingSession(sessionId);
      const keyPath = breakKey(mode);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const summaryPath = path.join(tmpDir, '.omc', 'sessions', `${sessionId}.json`);

      await expect(processSessionEnd(input(sessionId))).resolves.toEqual({ continue: true });

      expect(fs.existsSync(seeded.transient)).toBe(false);
      expect(fs.existsSync(seeded.modeState)).toBe(false);
      expect(fs.existsSync(seeded.marker)).toBe(false);
      expect(fs.existsSync(summaryPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(summaryPath, 'utf-8'))).toMatchObject({ session_id: sessionId });
      expect(claimsModule.releaseOwnerClaims).toHaveBeenCalledTimes(1);
      expect(workerModule.spawnSessionEndWorker).not.toHaveBeenCalled();
      expectKeyReported(keyPath, stderrSpy);
    },
  );

  it('runs local cleanup and writes the summary on the plugin bootstrap path when the key is unreadable', async () => {
    const sessionId = 'key-bootstrap-unreadable';
    const seeded = seedEndingSession(sessionId);
    const keyPath = breakKey('unreadable');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const summaryPath = path.join(tmpDir, '.omc', 'sessions', `${sessionId}.json`);

    await expect(publishSessionEndBootstrap(input(sessionId))).resolves.toEqual({ continue: true });

    expect(fs.existsSync(seeded.transient)).toBe(false);
    expect(fs.existsSync(seeded.modeState)).toBe(false);
    expect(fs.existsSync(seeded.marker)).toBe(false);
    expect(fs.existsSync(summaryPath)).toBe(true);
    expect(claimsModule.releaseOwnerClaims).toHaveBeenCalledTimes(1);
    expect(workerModule.spawnSessionEndWorker).not.toHaveBeenCalled();
    expectKeyReported(keyPath, stderrSpy);
  });

  it.each([
    ['session end', processSessionEnd],
    ['plugin bootstrap', publishSessionEndBootstrap],
  ])('runs local cleanup and summary export on the %s path when the job cannot be written', async (_name, end) => {
    const sessionId = 'job-unwritable';
    const seeded = seedEndingSession(sessionId);
    const jobs = sessionEndJobsDirectory(tmpDir);
    fs.mkdirSync(path.dirname(jobs), { recursive: true });
    // A file in place of the jobs folder fails to take a job for root as well.
    fs.writeFileSync(jobs, 'not-a-directory');

    await expect(end(input(sessionId))).resolves.toEqual({ continue: true });

    expect(fs.existsSync(seeded.modeState)).toBe(false);
    expect(fs.existsSync(seeded.marker)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, '.omc', 'sessions', `${sessionId}.json`))).toBe(true);
    expect(claimsModule.releaseOwnerClaims).toHaveBeenCalledTimes(1);
    expect(workerModule.spawnSessionEndWorker).not.toHaveBeenCalled();
  });

  it.each([
    ['session end', processSessionEnd],
    ['plugin bootstrap', publishSessionEndBootstrap],
  ])('leaves the state to the process that holds the job on the %s path', async (_name, end) => {
    const sessionId = 'key-busy';
    const seeded = seedEndingSession(sessionId);
    const lock = `${sessionEndJobPath(tmpDir, sessionId)}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const holder = { pid: process.pid, processStartIdentity: null, nonce: 'other', createdAt: new Date().toISOString() };
    fs.writeFileSync(lock, JSON.stringify(holder));

    await expect(end(input(sessionId))).resolves.toEqual({ continue: true });

    expect(fs.existsSync(seeded.modeState)).toBe(true);
    expect(fs.existsSync(seeded.marker)).toBe(true);
    expect(claimsModule.releaseOwnerClaims).not.toHaveBeenCalled();
    expect(workerModule.spawnSessionEndWorker).not.toHaveBeenCalled();
  });

  it('runs cleanup and writes the summary on a normal session end', async () => {
    const sessionId = 'key-normal';
    const seeded = seedEndingSession(sessionId);
    const summaryPath = path.join(tmpDir, '.omc', 'sessions', `${sessionId}.json`);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await expect(processSessionEnd(input(sessionId))).resolves.toEqual({ continue: true });

    expect(fs.existsSync(seeded.transient)).toBe(false);
    expect(fs.existsSync(seeded.modeState)).toBe(false);
    expect(fs.existsSync(seeded.marker)).toBe(false);
    expect(fs.existsSync(summaryPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(summaryPath, 'utf-8'))).toMatchObject({ session_id: sessionId });
    expect(claimsModule.releaseOwnerClaims).toHaveBeenCalledTimes(1);
    expect(workerModule.spawnSessionEndWorker).toHaveBeenCalledTimes(1);
    expect(stderrSpy.mock.calls.some(([text]) => String(text).includes('session end:'))).toBe(false);
  });

  it('does not run cleanup itself on a normal plugin bootstrap path', async () => {
    const sessionId = 'key-bootstrap-normal';
    const seeded = seedEndingSession(sessionId);

    await expect(publishSessionEndBootstrap(input(sessionId))).resolves.toEqual({ continue: true });

    expect(fs.existsSync(seeded.transient)).toBe(true);
    expect(fs.existsSync(seeded.modeState)).toBe(true);
    expect(fs.existsSync(seeded.marker)).toBe(true);
    expect(claimsModule.releaseOwnerClaims).not.toHaveBeenCalled();
    expect(workerModule.spawnSessionEndWorker).toHaveBeenCalledTimes(1);
  });

  it('returns continue:true when the sessions directory cannot be created', async () => {
    const sessionId = 'key-sessions-blocked';
    breakKey('unreadable');
    // A file where .omc should be: .omc/sessions cannot be created below it, whoever runs the test.
    fs.writeFileSync(path.join(tmpDir, '.omc'), 'not-a-directory');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await expect(processSessionEnd(input(sessionId))).resolves.toEqual({ continue: true });

    expect(workerModule.spawnSessionEndWorker).not.toHaveBeenCalled();
  });
});
