import { createHash, randomUUID } from 'crypto';
import { execFileSync, execSync, spawn } from 'child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cpSync, mkdirSync, rmSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, mkdtempSync, unlinkSync } from 'fs';
import { basename, dirname, join } from 'path';
import { tmpdir } from 'os';

import { emergencyMutateStateFileIf, recoverEmergencyStateFile, captureModeStateCleanup, findCompletedSessionStateCandidates, findSessionOwnedStateCandidates, getStateMutationLockDiagnostic, writeModeState, readModeState, readModeStateWithMeta, clearModeStateFile, withStateFileMutationLock, writeStateFileLockedIf } from '../mode-state-io.js';
import { atomicWriteJsonSync } from '../atomic-write.js';
import { clearWorktreeCache, getOmcRoot, getProjectIdentifier } from '../worktree-paths.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { pathToFileURL } from 'node:url';
import { provisionStandaloneStateLockBridge } from '../../installer/index.js';
import { copyHookLibDir } from '../../__tests__/helpers/hook-lib.js';

async function installedAtomicHelper() {
  const hooks = join(tempDir, 'installed-hooks');
  copyHookLibDir(join(hooks, 'lib'));
  cpSync(join(process.cwd(), 'templates', 'hooks'), hooks, { recursive: true });
  provisionStandaloneStateLockBridge(process.cwd(), join(hooks, 'lib', 'state-lock.mjs'));
  return import(pathToFileURL(join(hooks, 'lib', 'atomic-write.mjs')).href);
}

async function recoveryHelpers(): Promise<Array<{ name: string; recover: typeof recoverEmergencyStateFile }>> {
  return [
    { name: 'typescript', recover: recoverEmergencyStateFile },
    // @ts-expect-error shipped JavaScript helper intentionally has no TypeScript declaration
    { name: 'plugin', recover: (await import('../../../scripts/lib/atomic-write.mjs')).recoverEmergencyStateFile as typeof recoverEmergencyStateFile },
    { name: 'template', recover: (await installedAtomicHelper()).recoverEmergencyStateFile as typeof recoverEmergencyStateFile },
  ];
}


let tempDir: string;
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;

function currentProcessStart(): string {
  const identity = getProcessStartIdentitySync(process.pid);
  if (identity === null) throw new Error('current process identity unavailable');
  return identity;
}
describe('mode-state-io', () => {
  beforeEach(() => {
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mode-state-io-test-')));
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    clearWorktreeCache();
  });

  it('keeps a non-Git cwd in the non-git centralized namespace when HOME is Git-backed', () => {
    const homeRepo = join(tempDir, 'home-repo');
    const nonGitCwd = join(tempDir, 'non-git-cwd');
    const centralized = join(tempDir, 'centralized-state');
    mkdirSync(homeRepo, { recursive: true });
    mkdirSync(nonGitCwd, { recursive: true });
    execFileSync('git', ['init'], { cwd: homeRepo, stdio: 'pipe' });
    process.env.HOME = homeRepo;
    process.env.USERPROFILE = homeRepo;
    process.env.OMC_STATE_DIR = centralized;
    clearWorktreeCache();

    expect(writeModeState('ralph', { active: true }, nonGitCwd, 'home-git-session')).toBe(true);
    expect(readModeState('ralph', nonGitCwd, 'home-git-session')).toMatchObject({ active: true });
    expect(getOmcRoot(nonGitCwd)).toBe(join(centralized, 'non-git'));
    expect(existsSync(join(centralized, 'non-git', 'state', 'sessions', 'home-git-session', 'ralph-state.json'))).toBe(true);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    clearWorktreeCache();
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_PATH;
    delete process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_BASE64;
    delete process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_PATH;
    delete process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_BASE64;
    delete process.env.OMC_TEST_FLOCK_AVAILABLE;
    delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;
    delete process.env.OMC_TEST_EMERGENCY_REPLACEMENT_PATH;
    delete process.env.OMC_TEST_EMERGENCY_REPLACEMENT_BASE64;
    delete process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_PATH;
    delete process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_BASE64;
    delete process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID;
  });

  // -----------------------------------------------------------------------
  // writeModeState
  // -----------------------------------------------------------------------
  describe('writeModeState', () => {
    it('should write state with _meta containing written_at and mode', () => {
      const result = writeModeState('ralph', { active: true, iteration: 3 }, tempDir);

      expect(result).toBe(true);

      const filePath = join(tempDir, '.omc', 'state', 'ralph-state.json');
      expect(existsSync(filePath)).toBe(true);

      const written = JSON.parse(readFileSync(filePath, 'utf-8'));
      expect(written.active).toBe(true);
      expect(written.iteration).toBe(3);
      expect(written._meta).toBeDefined();
      expect(written._meta.mode).toBe('ralph');
      expect(written._meta.written_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('should write session-scoped state when sessionId is provided', () => {
      const result = writeModeState('ultrawork', { active: true }, tempDir, 'pid-123-1000');

      expect(result).toBe(true);

      const filePath = join(tempDir, '.omc', 'state', 'sessions', 'pid-123-1000', 'ultrawork-state.json');
      expect(existsSync(filePath)).toBe(true);

      const written = JSON.parse(readFileSync(filePath, 'utf-8'));
      expect(written._meta.mode).toBe('ultrawork');
      expect(written.active).toBe(true);
    });

    it('should create parent directories as needed', () => {
      const result = writeModeState('autopilot', { phase: 'exec' }, tempDir);

      expect(result).toBe(true);
      expect(existsSync(join(tempDir, '.omc', 'state'))).toBe(true);
    });

    it('should resolve writes to the git worktree root when called from a subdirectory', () => {
      const nestedDir = join(tempDir, 'nested', 'cwd');
      mkdirSync(nestedDir, { recursive: true });
      execSync('git init', { cwd: tempDir, stdio: 'pipe' });

      const result = writeModeState('autopilot', { phase: 'exec' }, nestedDir);

      expect(result).toBe(true);
      expect(existsSync(join(tempDir, '.omc', 'state', 'autopilot-state.json'))).toBe(true);
      expect(existsSync(join(nestedDir, '.omc', 'state', 'autopilot-state.json'))).toBe(false);
    });

    it('should write file with 0o600 permissions', () => {
      writeModeState('ralph', { active: true }, tempDir);
      const filePath = join(tempDir, '.omc', 'state', 'ralph-state.json');
      const { mode } = require('fs').statSync(filePath);
      // 0o600 = owner read+write only (on Linux the file mode bits are in the lower 12 bits)
      expect(mode & 0o777).toBe(0o600);
    });

    it('should not leave shared .tmp file after successful write (uses atomic write with unique temp)', () => {
      writeModeState('ralph', { active: true }, tempDir);

      const filePath = join(tempDir, '.omc', 'state', 'ralph-state.json');
      expect(existsSync(filePath)).toBe(true);
      // atomicWriteJsonSync uses random UUID-based temp files, not shared .tmp suffix
      expect(existsSync(filePath + '.tmp')).toBe(false);
    });

    it('releases normal writes without external flock', () => {
      process.env.NODE_ENV = 'test';
      process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
      expect(writeModeState('autopilot', { active: true }, tempDir)).toBe(true);
      expect(writeModeState('autopilot', { active: false }, tempDir)).toBe(true);
      expect(existsSync(join(tempDir, '.omc', 'state', 'autopilot-state.json.mutation.lock'))).toBe(false);
    });

    it('supports exclusive mutations without external flock when SQLite is available', () => {
      process.env.NODE_ENV = 'test';
      process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
      const statePath = join(tempDir, '.omc', 'state', 'ralph-prd.json');

      expect(withStateFileMutationLock(statePath, () => true, true)).toEqual({
        acquired: true,
        value: true,
      });
      expect(existsSync(`${statePath}.mutation.lock`)).toBe(false);
    });

    it('uses one state-root SQLite lock database for nested session paths when available', () => {
      const statePath = join(tempDir, '.omc', 'state', 'sessions', 'session-a', 'autopilot-state.json');
      mkdirSync(dirname(statePath), { recursive: true });
      expect(withStateFileMutationLock(statePath, () => true)).toMatchObject({ acquired: true, value: true });
      if (getStateMutationLockDiagnostic()) {
        expect(existsSync(join(tempDir, '.omc', 'state', '.state-mutation-locks.db'))).toBe(false);
      } else {
        expect(existsSync(join(tempDir, '.omc', 'state', '.state-mutation-locks.db'))).toBe(true);
      }
      expect(existsSync(join(dirname(statePath), '.state-mutation-locks.db'))).toBe(false);
    });

    it('reclaims abandoned lock metadata under the SQLite guard', () => {
      process.env.NODE_ENV = 'test';
      process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
      const statePath = join(tempDir, '.omc', 'state', 'autopilot-state.json');
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(`${statePath}.mutation.lock`, JSON.stringify({ version: 1, pid: 999999999, processStart: '1', createdAt: new Date().toISOString(), nonce: randomUUID() }));

      expect(writeModeState('autopilot', { active: true }, tempDir)).toBe(true);
      expect(existsSync(`${statePath}.mutation.lock`)).toBe(false);
    });

    it('rejects live lock metadata rather than using an unlocked fallback', () => {
      process.env.NODE_ENV = 'test';
      process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
      const statePath = join(tempDir, '.omc', 'state', 'autopilot-state.json');
      mkdirSync(dirname(statePath), { recursive: true });
      const processStart = currentProcessStart();
      const owner = { version: 1, pid: process.pid, processStart, createdAt: new Date().toISOString(), nonce: randomUUID() };
      writeFileSync(`${statePath}.mutation.lock`, JSON.stringify(owner));

      expect(writeModeState('autopilot', { active: true }, tempDir)).toBe(false);
      expect(existsSync(statePath)).toBe(false);
      expect(existsSync(`${statePath}.mutation.lock`)).toBe(true);
    });

    it('should include sessionId in _meta when sessionId is provided', () => {
      writeModeState('ralph', { active: true }, tempDir, 'pid-session-42');

      const filePath = join(tempDir, '.omc', 'state', 'sessions', 'pid-session-42', 'ralph-state.json');
      expect(existsSync(filePath)).toBe(true);

      const written = JSON.parse(readFileSync(filePath, 'utf-8'));
      expect(written._meta.sessionId).toBe('pid-session-42');
    });

    it('should not include sessionId in _meta when sessionId is not provided', () => {
      writeModeState('ralph', { active: true }, tempDir);

      const filePath = join(tempDir, '.omc', 'state', 'ralph-state.json');
      const written = JSON.parse(readFileSync(filePath, 'utf-8'));
      expect(written._meta.sessionId).toBeUndefined();
    });

    it('should use atomic write preventing race conditions from shared .tmp path', () => {
      // Two concurrent writes should not collide on temp file paths
      // (atomicWriteJsonSync uses crypto.randomUUID() for temp file names)
      const result1 = writeModeState('ralph', { active: true, iteration: 1 }, tempDir);
      const result2 = writeModeState('ralph', { active: true, iteration: 2 }, tempDir);

      expect(result1).toBe(true);
      expect(result2).toBe(true);

      // The last write should win
      const state = readModeState<Record<string, unknown>>('ralph', tempDir);
      expect(state).not.toBeNull();
      expect(state!.iteration).toBe(2);
    });

    it('keeps centralized submodule mode state under the submodule identity', () => {
      const parentDir = mkdtempSync(join(tmpdir(), 'mode-state-submod-parent-'));
      const subDir = mkdtempSync(join(tmpdir(), 'mode-state-submod-child-'));
      const stateDir = mkdtempSync(join(tmpdir(), 'mode-state-central-'));

      try {
        execSync('git init', { cwd: subDir, stdio: 'pipe' });
        execSync('git commit --allow-empty -m "sub init"', {
          cwd: subDir,
          stdio: 'pipe',
          env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.com' },
        });
        execSync('git init', { cwd: parentDir, stdio: 'pipe' });
        execSync('git commit --allow-empty -m "parent init"', {
          cwd: parentDir,
          stdio: 'pipe',
          env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.com' },
        });
        execSync(`git -c protocol.file.allow=always submodule add "${subDir}" mysub`, {
          cwd: parentDir,
          stdio: 'pipe',
        });
        process.env.OMC_STATE_DIR = stateDir;
        clearWorktreeCache();

        const submodulePath = join(parentDir, 'mysub');
        const submoduleId = getProjectIdentifier(submodulePath);
        const parentId = getProjectIdentifier(parentDir);

        const result = writeModeState('ralph', { active: true }, submodulePath, 'session-submodule');

        expect(result).toBe(true);
        expect(existsSync(join(stateDir, submoduleId, 'state', 'sessions', 'session-submodule', 'ralph-state.json'))).toBe(true);
        expect(existsSync(join(stateDir, parentId, 'state', 'sessions', 'session-submodule', 'ralph-state.json'))).toBe(false);
      } finally {
        delete process.env.OMC_STATE_DIR;
        clearWorktreeCache();
        rmSync(stateDir, { recursive: true, force: true });
        rmSync(parentDir, { recursive: true, force: true });
        rmSync(subDir, { recursive: true, force: true });
      }
    });
  });

  // -----------------------------------------------------------------------
  // readModeState
  // -----------------------------------------------------------------------
  describe('readModeState', () => {
    it('should read state from legacy path when no sessionId', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'ralph-state.json'),
        JSON.stringify({ active: true, _meta: { mode: 'ralph', written_at: '2026-01-01T00:00:00Z' } }),
      );

      const result = readModeState('ralph', tempDir);
      expect(result).not.toBeNull();
      expect(result!.active).toBe(true);
    });

    it('should strip _meta from the returned state', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'ralph-state.json'),
        JSON.stringify({ active: true, iteration: 5, _meta: { mode: 'ralph', written_at: '2026-01-01T00:00:00Z' } }),
      );

      const result = readModeState('ralph', tempDir) as Record<string, unknown>;
      expect(result).not.toBeNull();
      expect(result.active).toBe(true);
      expect(result.iteration).toBe(5);
      expect(result._meta).toBeUndefined();
    });

    it('should handle files without _meta (pre-migration)', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'ultrawork-state.json'),
        JSON.stringify({ active: true, phase: 'running' }),
      );

      const result = readModeState('ultrawork', tempDir) as Record<string, unknown>;
      expect(result).not.toBeNull();
      expect(result.active).toBe(true);
      expect(result.phase).toBe('running');
    });

    it('should read state from the git worktree root when given a subdirectory', () => {
      const nestedDir = join(tempDir, 'nested', 'cwd');
      mkdirSync(nestedDir, { recursive: true });
      execSync('git init', { cwd: tempDir, stdio: 'pipe' });
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'ralph-state.json'),
        JSON.stringify({ active: true, _meta: { mode: 'ralph', written_at: '2026-01-01T00:00:00Z' } }),
      );

      const result = readModeState('ralph', nestedDir);

      expect(result).not.toBeNull();
      expect(result!.active).toBe(true);
    });

    it('should read from session path when sessionId is provided', () => {
      const sessionDir = join(tempDir, '.omc', 'state', 'sessions', 'pid-999-2000');
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(
        join(sessionDir, 'autopilot-state.json'),
        JSON.stringify({ active: true, phase: 'exec' }),
      );

      const result = readModeState('autopilot', tempDir, 'pid-999-2000') as Record<string, unknown>;
      expect(result).not.toBeNull();
      expect(result.active).toBe(true);
      expect(result.phase).toBe('exec');
    });

    it('should NOT read legacy path when sessionId is provided', () => {
      // Write at legacy path only
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'ralph-state.json'),
        JSON.stringify({ active: true }),
      );

      // Read with sessionId — should NOT find it at legacy path
      const result = readModeState('ralph', tempDir, 'pid-555-3000');
      expect(result).toBeNull();
    });

    it('should return null when file does not exist', () => {
      const result = readModeState('ralph', tempDir);
      expect(result).toBeNull();
    });

    it('should return null on invalid JSON', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, 'ralph-state.json'), 'not-json{{{');

      const result = readModeState('ralph', tempDir);
      expect(result).toBeNull();
    });

    it.each([
      ['metadata owner', { _meta: { sessionId: 'session-other' } }],
      ['top-level owner', { session_id: 'session-other' }],
    ])('should reject a session-scoped state owned by another session (%s)', (_label, state) => {
      const sessionDir = join(tempDir, '.omc', 'state', 'sessions', 'session-requester');
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'ralph-state.json'), JSON.stringify({ active: true, ...state }));

      expect(readModeState('ralph', tempDir, 'session-requester')).toBeNull();
      expect(readModeStateWithMeta('ralph', tempDir, 'session-requester')).toBeNull();
    });

    it.each([
      ['same owner', { _meta: { sessionId: 'session-requester' } }],
      ['unowned legacy', {}],
    ])('should preserve session-scoped reads for %s state', (_label, state) => {
      const sessionDir = join(tempDir, '.omc', 'state', 'sessions', 'session-requester');
      mkdirSync(sessionDir, { recursive: true });
      const persisted = { active: true, ...state };
      writeFileSync(join(sessionDir, 'ralph-state.json'), JSON.stringify(persisted));

      expect(readModeState('ralph', tempDir, 'session-requester')).toMatchObject({ active: true });
      expect(readModeStateWithMeta('ralph', tempDir, 'session-requester')).toEqual(persisted);
    });

    it('should exclude a foreign owner from the expected session path discovery', () => {
      const sessionDir = join(tempDir, '.omc', 'state', 'sessions', 'session-requester');
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(
        join(sessionDir, 'ralph-state.json'),
        JSON.stringify({ active: true, _meta: { sessionId: 'session-other' } }),
      );

      expect(findSessionOwnedStateCandidates('ralph', 'session-requester', tempDir)).toEqual([]);
    });
  });

  // -----------------------------------------------------------------------
  // findCompletedSessionStateCandidates
  // -----------------------------------------------------------------------
  describe('findCompletedSessionStateCandidates', () => {
    const ENDED_AT = '2026-12-31T10:00:00.000Z';

    /** Plants a session that ended at ENDED_AT, with an active ralph state that carries `extra`. */
    function plantEndedSession(sessionId: string, extra: Record<string, unknown>): void {
      const omcRoot = getOmcRoot(tempDir);
      mkdirSync(join(omcRoot, 'sessions'), { recursive: true });
      writeFileSync(join(omcRoot, 'sessions', `${sessionId}.json`), JSON.stringify({ session_id: sessionId, ended_at: ENDED_AT }));
      const sessionDir = join(omcRoot, 'state', 'sessions', sessionId);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'ralph-state.json'), JSON.stringify({ active: true, session_id: sessionId, ...extra }));
    }

    it('treats a mode started before the recorded end as finished by that end', () => {
      plantEndedSession('ended-before', { started_at: '2026-12-31T09:00:00.000Z' });

      expect(findCompletedSessionStateCandidates('ralph', tempDir).map((candidate) => candidate.completedSessionId)).toEqual(['ended-before']);
    });

    it('does not treat a mode started after the recorded end as finished, because a resumed session started it', () => {
      plantEndedSession('resumed-after', { started_at: '2026-12-31T11:00:00.000Z' });

      expect(findCompletedSessionStateCandidates('ralph', tempDir)).toEqual([]);
    });

    it('treats a mode without started_at as finished by the recorded end', () => {
      plantEndedSession('no-start-time', {});

      expect(findCompletedSessionStateCandidates('ralph', tempDir).map((candidate) => candidate.completedSessionId)).toEqual(['no-start-time']);
    });
  });

  // -----------------------------------------------------------------------
  // clearModeStateFile
  // -----------------------------------------------------------------------
  describe('clearModeStateFile', () => {
    it('clears state after safely reclaiming stale lock metadata without flock', () => {
      process.env.NODE_ENV = 'test';
      process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
      const sessionId = 'workflow-session';
      expect(writeModeState('autopilot', { active: true }, tempDir, sessionId)).toBe(true);
      const statePath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json');
      const lockPath = `${statePath}.mutation.lock`;
      writeFileSync(lockPath, JSON.stringify({
        version: 1,
        pid: 999999999,
        processStart: '1',
        createdAt: new Date().toISOString(),
        nonce: randomUUID(),
      }));

      expect(clearModeStateFile('autopilot', tempDir, sessionId)).toBe(true);
      expect(existsSync(statePath)).toBe(false);
      expect(existsSync(lockPath)).toBe(false);
    });

    it('preserves a replacement activation during ghost-legacy cleanup', () => {
      const sessionId = 'ghost-owner';
      expect(writeModeState('autopilot', { active: true, session_id: sessionId, workflowRunId: 'old-run' }, tempDir)).toBe(true);
      const legacyPath = join(tempDir, '.omc', 'state', 'autopilot-state.json');
      const replacement = { active: true, session_id: 'new-session', workflowRunId: 'new-run' };
      process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_PATH = legacyPath;
      process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_BASE64 = Buffer.from(JSON.stringify(replacement)).toString('base64');

      expect(clearModeStateFile('autopilot', tempDir, sessionId)).toBe(true);
      expect(JSON.parse(readFileSync(legacyPath, 'utf8'))).toEqual(replacement);
    });

    it('preserves same-session replacement generations published after capture', () => {
      const sessionId = 'generation-replacement';
      const state = { active: true, session_id: sessionId, iteration: 4, owner_pid: process.pid };
      expect(writeModeState('ralph', state, tempDir, sessionId)).toBe(true);
      const statePath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');
      const captured = captureModeStateCleanup('ralph', tempDir, sessionId);

      const replacement = { ...state, iteration: 5 };
      atomicWriteJsonSync(statePath, replacement);

      expect(clearModeStateFile('ralph', tempDir, sessionId, state, captured)).toBe(false);
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject(replacement);
    });

    it('rechecks the captured generation at the final unlink boundary', () => {
      const sessionId = 'generation-final-boundary';
      const state = { active: true, session_id: sessionId, iteration: 4, owner_pid: process.pid };
      expect(writeModeState('ralph', state, tempDir, sessionId)).toBe(true);
      const statePath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');
      const captured = captureModeStateCleanup('ralph', tempDir, sessionId);
      const replacement = { ...state, iteration: 6, replacement: true };
      process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_PATH = statePath;
      process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_BASE64 = Buffer.from(JSON.stringify(replacement)).toString('base64');

      expect(clearModeStateFile('ralph', tempDir, sessionId, state, captured)).toBe(false);
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject(replacement);
    });

    it('leaves uncaptured runtime artifacts and legacy generations intact', () => {
      const sessionId = 'generation-artifacts';
      const state = { active: true, session_id: sessionId, iteration: 4, owner_pid: process.pid };
      expect(writeModeState('ralph', state, tempDir, sessionId)).toBe(true);
      const stateDir = join(tempDir, '.omc', 'state');
      const sessionDir = join(stateDir, 'sessions', sessionId);
      const artifactPath = join(sessionDir, 'ralph-stop-breaker.json');
      const legacyPath = join(stateDir, 'ralph-state.json');
      writeFileSync(artifactPath, JSON.stringify({ count: 1 }));
      writeFileSync(legacyPath, JSON.stringify({ active: true, session_id: sessionId, iteration: 4 }));

      const captured = captureModeStateCleanup('ralph', tempDir, sessionId);
      const replacementArtifact = { count: 2, replacement: true };
      const replacementLegacy = { active: true, session_id: sessionId, iteration: 5, replacement: true };
      atomicWriteJsonSync(artifactPath, replacementArtifact);
      atomicWriteJsonSync(legacyPath, replacementLegacy);

      expect(clearModeStateFile('ralph', tempDir, sessionId, state, captured)).toBe(false);
      expect(JSON.parse(readFileSync(artifactPath, 'utf8'))).toEqual(replacementArtifact);
      expect(JSON.parse(readFileSync(legacyPath, 'utf8'))).toEqual(replacementLegacy);
    });

    it('preserves runtime artifacts and ghost legacy state when expected primary clear is locked', () => {
      const sessionId = 'locked-primary-cleanup';
      const stateDir = join(tempDir, '.omc', 'state');
      const sessionDir = join(stateDir, 'sessions', sessionId);
      mkdirSync(sessionDir, { recursive: true });
      const state = { active: true, session_id: sessionId, workflowRunId: '11111111-1111-4111-8111-111111111111', workflow: { profileHash: 'a'.repeat(64) } };
      const statePath = join(sessionDir, 'autopilot-state.json');
      const legacyPath = join(stateDir, 'autopilot-state.json');
      const artifactPath = join(sessionDir, 'autopilot-stop-breaker.json');
      writeFileSync(statePath, JSON.stringify(state));
      writeFileSync(legacyPath, JSON.stringify(state));
      writeFileSync(artifactPath, JSON.stringify({ count: 2 }));
      const processStart = currentProcessStart();
      writeFileSync(`${statePath}.mutation.lock`, JSON.stringify({ version: 1, pid: process.pid, processStart, createdAt: new Date().toISOString(), nonce: randomUUID() }));
      const snapshots = [statePath, legacyPath, artifactPath].map((path) => readFileSync(path));

      expect(clearModeStateFile('autopilot', tempDir, sessionId, state)).toBe(false);
      [statePath, legacyPath, artifactPath].forEach((path, index) => expect(readFileSync(path)).toEqual(snapshots[index]));
    });

    it('waits for an in-flight publisher before deciding the state is absent', async () => {
      const sessionId = 'in-flight-activation';
      const statePath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json');
      mkdirSync(dirname(statePath), { recursive: true });
      const processStart = currentProcessStart();
      const lockPath = `${statePath}.mutation.lock`;
      writeFileSync(lockPath, JSON.stringify({ version: 1, pid: process.pid, processStart, createdAt: new Date().toISOString(), nonce: randomUUID() }));
      const childScript = String.raw`
        const fs = require('fs');
        const [statePath, lockPath] = process.argv.slice(1);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        fs.writeFileSync(statePath, JSON.stringify({ active: true, session_id: 'in-flight-activation' }));
        fs.unlinkSync(lockPath);
      `;
      const child = spawn(process.execPath, ['-e', childScript, statePath, lockPath], { stdio: 'ignore' });
      const completed = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error(`publisher exited ${code}`)));
      });

      expect(clearModeStateFile('autopilot', tempDir, sessionId)).toBe(true);
      await completed;
      expect(existsSync(statePath)).toBe(false);
    });
    it('should clear state from the git worktree root when given a subdirectory', () => {
      const nestedDir = join(tempDir, 'nested', 'cwd');
      mkdirSync(nestedDir, { recursive: true });
      execSync('git init', { cwd: tempDir, stdio: 'pipe' });
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const filePath = join(stateDir, 'ralph-state.json');
      writeFileSync(filePath, JSON.stringify({ active: true }));

      const result = clearModeStateFile('ralph', nestedDir);

      expect(result).toBe(true);
      expect(existsSync(filePath)).toBe(false);
      expect(existsSync(join(nestedDir, '.omc', 'state', 'ralph-state.json'))).toBe(false);
    });

    it('should delete the legacy state file', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const filePath = join(stateDir, 'ralph-state.json');
      writeFileSync(filePath, JSON.stringify({ active: true }));

      const result = clearModeStateFile('ralph', tempDir);
      expect(result).toBe(true);
      expect(existsSync(filePath)).toBe(false);
    });

    it('should delete session-scoped state file', () => {
      const sessionDir = join(tempDir, '.omc', 'state', 'sessions', 'pid-100-500');
      mkdirSync(sessionDir, { recursive: true });
      const filePath = join(sessionDir, 'ultrawork-state.json');
      writeFileSync(filePath, JSON.stringify({ active: true }));

      const result = clearModeStateFile('ultrawork', tempDir, 'pid-100-500');
      expect(result).toBe(true);
      expect(existsSync(filePath)).toBe(false);
    });

    it('should perform ghost-legacy cleanup for files with matching session_id', () => {
      // Create legacy file owned by this session (top-level session_id)
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const legacyPath = join(stateDir, 'ralph-state.json');
      writeFileSync(
        legacyPath,
        JSON.stringify({ active: true, session_id: 'pid-200-600' }),
      );

      // Create session-scoped file too
      const sessionDir = join(tempDir, '.omc', 'state', 'sessions', 'pid-200-600');
      mkdirSync(sessionDir, { recursive: true });
      const sessionPath = join(sessionDir, 'ralph-state.json');
      writeFileSync(sessionPath, JSON.stringify({ active: true }));

      const result = clearModeStateFile('ralph', tempDir, 'pid-200-600');
      expect(result).toBe(true);
      // Both files should be deleted
      expect(existsSync(sessionPath)).toBe(false);
      expect(existsSync(legacyPath)).toBe(false);
    });

    it('should clean up legacy file with no session_id (unowned/orphaned)', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const legacyPath = join(stateDir, 'ultrawork-state.json');
      writeFileSync(legacyPath, JSON.stringify({ active: true }));

      const result = clearModeStateFile('ultrawork', tempDir, 'pid-300-700');
      expect(result).toBe(true);
      expect(existsSync(legacyPath)).toBe(false);
    });

    it('should clean up legacy root-level mode files for the matching session', () => {
      const legacyRootPath = join(tempDir, '.omc', 'ralph-state.json');
      mkdirSync(join(tempDir, '.omc'), { recursive: true });
      writeFileSync(
        legacyRootPath,
        JSON.stringify({ active: true, session_id: 'pid-legacy-root-1' }),
      );

      const result = clearModeStateFile('ralph', tempDir, 'pid-legacy-root-1');
      expect(result).toBe(true);
      expect(existsSync(legacyRootPath)).toBe(false);
    });

    it('should NOT delete legacy file owned by a different session', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const legacyPath = join(stateDir, 'ralph-state.json');
      writeFileSync(
        legacyPath,
        JSON.stringify({ active: true, session_id: 'pid-other-999' }),
      );

      clearModeStateFile('ralph', tempDir, 'pid-mine-100');
      // Legacy file should survive — it belongs to another session
      expect(existsSync(legacyPath)).toBe(true);
    });

    it('should NOT delete legacy file owned by a different session via _meta.sessionId', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const legacyPath = join(stateDir, 'autopilot-state.json');
      writeFileSync(
        legacyPath,
        JSON.stringify({ active: true, _meta: { sessionId: 'session-other-321' } }),
      );

      clearModeStateFile('autopilot', tempDir, 'session-mine-123');
      expect(existsSync(legacyPath)).toBe(true);
    });

    it('should delete legacy file owned by this session via _meta.sessionId', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const legacyPath = join(stateDir, 'autopilot-state.json');
      writeFileSync(
        legacyPath,
        JSON.stringify({ active: true, _meta: { sessionId: 'session-mine-123' } }),
      );

      clearModeStateFile('autopilot', tempDir, 'session-mine-123');
      expect(existsSync(legacyPath)).toBe(false);
    });

    it('should remove all session-scoped files when no session_id is provided', () => {
      const sessionAPath = join(tempDir, '.omc', 'state', 'sessions', 'session-a', 'ralph-state.json');
      const sessionBPath = join(tempDir, '.omc', 'state', 'sessions', 'session-b', 'ralph-state.json');
      mkdirSync(join(tempDir, '.omc', 'state', 'sessions', 'session-a'), { recursive: true });
      mkdirSync(join(tempDir, '.omc', 'state', 'sessions', 'session-b'), { recursive: true });
      writeFileSync(sessionAPath, JSON.stringify({ active: true, session_id: 'session-a' }));
      writeFileSync(sessionBPath, JSON.stringify({ active: true, session_id: 'session-b' }));

      const result = clearModeStateFile('ralph', tempDir);

      expect(result).toBe(true);
      expect(existsSync(sessionAPath)).toBe(false);
      expect(existsSync(sessionBPath)).toBe(false);
    });

    it('should remove mode runtime artifacts during session-scoped clear', () => {
      const stateDir = join(tempDir, '.omc', 'state');
      const sessionDir = join(stateDir, 'sessions', 'session-runtime-cleanup');
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'ralph-state.json'), JSON.stringify({ active: true }));
      writeFileSync(join(sessionDir, 'ralph-stop-breaker.json'), JSON.stringify({ count: 2 }));
      writeFileSync(join(stateDir, 'ralph-stop-breaker.json'), JSON.stringify({ count: 2 }));
      writeFileSync(join(stateDir, 'ralph-last-steer-at'), new Date().toISOString());
      writeFileSync(join(stateDir, 'ralph-continue-steer.lock'), `${process.pid}`);

      const result = clearModeStateFile('ralph', tempDir, 'session-runtime-cleanup');

      expect(result).toBe(true);
      expect(existsSync(join(sessionDir, 'ralph-state.json'))).toBe(false);
      expect(existsSync(join(sessionDir, 'ralph-stop-breaker.json'))).toBe(false);
      expect(existsSync(join(stateDir, 'ralph-stop-breaker.json'))).toBe(false);
      expect(existsSync(join(stateDir, 'ralph-last-steer-at'))).toBe(false);
      expect(existsSync(join(stateDir, 'ralph-continue-steer.lock'))).toBe(false);
    });

    it('keeps the historical cleanup when a foreign session owns the target state', () => {
      // Historical behaviour, kept from dev: a refused session clear is recorded as failure,
      // while the mode's runtime artifacts (shared under the state root, not scoped to one
      // session) and the session's own ghost legacy state are still removed. The owning
      // session's state file stays, which the assertions below pin.
      const stateDir = join(tempDir, '.omc', 'state');
      const sessionDir = join(stateDir, 'sessions', 'session-foreign-clear');
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'ralph-state.json'), JSON.stringify({ active: true, session_id: 'other-session' }));
      writeFileSync(join(sessionDir, 'ralph-stop-breaker.json'), JSON.stringify({ count: 2 }));
      writeFileSync(join(stateDir, 'ralph-stop-breaker.json'), JSON.stringify({ count: 2 }));
      writeFileSync(join(stateDir, 'ralph-last-steer-at'), new Date().toISOString());
      writeFileSync(join(stateDir, 'ralph-continue-steer.lock'), 'steer');
      writeFileSync(join(stateDir, 'ralph-state.json'), JSON.stringify({ active: true, session_id: 'session-foreign-clear' }));

      const result = clearModeStateFile('ralph', tempDir, 'session-foreign-clear');

      expect(result).toBe(false);
      expect(existsSync(join(sessionDir, 'ralph-state.json'))).toBe(true);
      expect(existsSync(join(sessionDir, 'ralph-stop-breaker.json'))).toBe(false);
      expect(existsSync(join(stateDir, 'ralph-stop-breaker.json'))).toBe(false);
      expect(existsSync(join(stateDir, 'ralph-last-steer-at'))).toBe(false);
      expect(existsSync(join(stateDir, 'ralph-continue-steer.lock'))).toBe(false);
      expect(existsSync(join(stateDir, 'ralph-state.json'))).toBe(false);
    });

    it('should return true when file does not exist (already absent)', () => {
      const result = clearModeStateFile('ralph', tempDir);
      expect(result).toBe(true);
    });
  });

  describe('durable emergency mutation journal', () => {
    it('recovers a paused publication interrupted after primary publication', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-state.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: 'one' }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'after-publication';
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'one', (state) => ({ ...state, active: false }))).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;
      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ active: false, run: 'one' });
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
    });

    it('preserves a foreign transaction under the recovery claim while default recovery still converges', () => {
      const path = join(tempDir, '.omc', 'state', 'shared-home-autopilot-state.json');
      mkdirSync(dirname(path), { recursive: true });
      const foreign = { active: true, project_path: '/projects/b', run: 'foreign' };
      writeFileSync(path, JSON.stringify(foreign));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'after-publication';
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'foreign', (state) => ({ ...state, active: false }))).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;
      const artifacts = new Map(readdirSync(dirname(path))
        .filter((name) => name.startsWith(`${basename(path)}.emergency-`))
        .map((name) => [name, readFileSync(join(dirname(path), name), 'utf8')]));
      const primary = readFileSync(path, 'utf8');

      expect(recoverEmergencyStateFile(path, { authorizeState: (state) => state.project_path === '/projects/a' })).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(primary);
      for (const [name, contents] of artifacts) {
        expect(readFileSync(join(dirname(path), name), 'utf8')).toBe(contents);
      }

      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false, project_path: '/projects/b' });
    });
    it('preserves an unattributable recovery claim before authorizing shared-home recovery', () => {
      const path = join(tempDir, '.omc', 'state', 'shared-home-recovery-claim.json');
      const claimPath = `${path}.emergency-recovery.claim`;
      const primary = JSON.stringify({ active: true, project_path: '/projects/a' });
      const claim = JSON.stringify({ version: 1, pid: 999999999, processStart: '1', createdAt: '2026-01-01T00:00:00.000Z', nonce: '00000000-0000-4000-8000-000000000000' });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, primary);
      writeFileSync(claimPath, claim);

      expect(recoverEmergencyStateFile(path, { authorizeState: (state) => state.project_path === '/projects/a' })).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(primary);
      expect(readFileSync(claimPath, 'utf8')).toBe(claim);
    });

    it('preserves an unattributable recovery-claim publication temp before authorizing shared-home recovery', () => {
      const path = join(tempDir, '.omc', 'state', 'shared-home-recovery-claim-temp.json');
      const tempPath = `${path}.emergency-recovery.claim.999999999.1.00000000-0000-4000-8000-000000000000.tmp`;
      const primary = JSON.stringify({ active: true, project_path: '/projects/a' });
      const temp = '{"version":1,"pid":999999999,"processStart":"1"}';
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, primary);
      writeFileSync(tempPath, temp);

      expect(recoverEmergencyStateFile(path, { authorizeState: (state) => state.project_path === '/projects/a' })).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(primary);
      expect(readFileSync(tempPath, 'utf8')).toBe(temp);
    });

    it('converges a same-project interrupted transaction after claiming shared-home recovery', () => {
      const path = join(tempDir, '.omc', 'state', 'shared-home-same-project-recovery.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, project_path: '/projects/a', run: 'same-project' }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'after-publication';
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'same-project', (state) => ({ ...state, active: false }))).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;

      expect(recoverEmergencyStateFile(path, { authorizeState: (state) => state.project_path === '/projects/a' })).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false, project_path: '/projects/a' });
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
      expect(existsSync(`${path}.emergency-recovery.claim`)).toBe(false);
    });

    it('authenticates the replacement generation after claiming recovery', () => {
      const path = join(tempDir, '.omc', 'state', 'replacement-at-recovery.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, project_path: '/projects/a', run: 'a' }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'after-rename';
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'a', null)).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;

      const transactionId = randomUUID();
      const quarantinePath = `${path}.emergency-quarantine.${transactionId}`;
      const foreignRaw = JSON.stringify({ active: true, project_path: '/projects/b', run: 'b' });
      const journalPath = `${path}.emergency-journal.json`;
      const foreignJournal = JSON.stringify({
        version: 1,
        transactionId,
        owner: { pid: 999999999, processStart: '1', nonce: randomUUID() },
        originalDigest: createHash('sha256').update(foreignRaw).digest('hex'),
        intent: 'clear',
        quarantinePath,
        phase: 'quarantined',
      });
      process.env.OMC_TEST_EMERGENCY_RECOVERY_REPLACEMENT_PATH = path;
      process.env.OMC_TEST_EMERGENCY_RECOVERY_REPLACEMENT_BASE64 = Buffer.from(JSON.stringify([
        { path: journalPath, content: foreignJournal },
        { path: quarantinePath, content: foreignRaw },
      ])).toString('base64');

      expect(recoverEmergencyStateFile(path, { authorizeState: (state) => state.project_path === '/projects/a' })).toBe(true);
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(journalPath, 'utf8')).toBe(foreignJournal);
      expect(readFileSync(quarantinePath, 'utf8')).toBe(foreignRaw);
    });

    it.each([
      ['after-payload', 'pause'],
      ['after-payload', 'clear'],
      ['before-rename', 'pause'],
      ['after-rename', 'pause'],
      ['after-publication', 'pause'],
      ['before-cleanup', 'pause'],
      ['before-rename', 'clear'],
      ['after-rename', 'clear'],
      ['before-cleanup', 'clear'],
    ] as const)('recovers the %s crash boundary for exact %s', (phase, operation) => {
      const path = join(tempDir, '.omc', 'state', `autopilot-${phase}-${operation}.json`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: `${phase}-${operation}` }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = phase;
      const transform = operation === 'pause' ? (state: Record<string, unknown>) => ({ ...state, active: false }) : null;
      expect(emergencyMutateStateFileIf(path, (state) => state.run === `${phase}-${operation}`, transform)).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;
      expect(recoverEmergencyStateFile(path)).toBe(true);
      if (operation === 'pause') expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false });
      else expect(existsSync(path)).toBe(false);
    });

    it('recovers a durable preparing payload without leaving an ownerless artifact', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-preparing-payload.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: 'preparing-payload' }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'after-payload';

      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'preparing-payload', (state) => ({ ...state, active: false }))).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;
      const journal = JSON.parse(readFileSync(`${path}.emergency-journal.json`, 'utf8')) as { phase: string; quarantinePath: string };
      expect(journal.phase).toBe('preparing');
      expect(existsSync(`${journal.quarantinePath}.payload`)).toBe(true);
      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false, run: 'preparing-payload' });
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
      expect(existsSync(journal.quarantinePath)).toBe(false);
      expect(existsSync(`${journal.quarantinePath}.payload`)).toBe(false);
    });

    it('preserves an unrelated replacement after an interrupted clear and lets a retry converge', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-state.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: 'one' }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'after-rename';
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'one', null)).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;
      const replacement = JSON.stringify({ active: true, run: 'replacement' });
      writeFileSync(path, replacement);
      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(replacement);
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'replacement', null)).toBe(true);
      expect(existsSync(path)).toBe(false);
    });

    it('preserves an unrelated replacement after an interrupted pause', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-pause-replacement.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: 'one' }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'after-rename';
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'one', (state) => ({ ...state, active: false }))).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;
      const replacement = JSON.stringify({ active: true, run: 'replacement' });
      writeFileSync(path, replacement);
      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(replacement);
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
    });

    it('does not remove a replacement made between authenticated predicate and capture', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-replaced-before-capture.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: 'one' }));
      const replacement = { active: true, run: 'replacement', untouched: true };
      const replacementRaw = JSON.stringify(replacement, null, 2);
      process.env.OMC_TEST_EMERGENCY_REPLACEMENT_PATH = path;
      process.env.OMC_TEST_EMERGENCY_REPLACEMENT_BASE64 = Buffer.from(replacementRaw).toString('base64');

      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'one', null)).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(replacementRaw);
      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(replacementRaw);
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'replacement', null)).toBe(true);
      expect(existsSync(path)).toBe(false);
    });

    it('does not unlink a replacement injected after capture identity verification', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-replaced-at-capture-boundary.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: 'one' }));
      const replacementRaw = JSON.stringify({ active: true, run: 'replacement', untouched: true });
      process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_PATH = path;
      process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_BASE64 = Buffer.from(replacementRaw).toString('base64');

      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'one', null)).toBe(false);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(JSON.parse(replacementRaw));
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
      expect(recoverEmergencyStateFile(path)).toBe(true);
    });

    it('lets only the claimed pause transaction mutate a primary while a concurrent clear recovers it', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-concurrent-emergency.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: 'one' }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'before-rename';
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'one', (state) => ({ ...state, active: false }))).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;

      // The clear cannot replace the pause journal. It recovers the owner, then
      // observes the paused state and leaves it intact.
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'one' && state.active === true, null)).toBe(false);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ active: false, run: 'one' });
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
    });

    it('refuses recovery and competing writers while the journal owner is live', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-live-owner.json');
      const raw = JSON.stringify({ active: true, run: 'live-owner' });
      const transactionId = randomUUID();
      const processStart = currentProcessStart();
      const quarantinePath = `${path}.emergency-quarantine.${transactionId}`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, raw);
      writeFileSync(`${quarantinePath}.payload`, JSON.stringify({ active: false, run: 'live-owner' }));
      writeFileSync(`${path}.emergency-journal.json`, JSON.stringify({
        version: 1,
        transactionId,
        owner: { pid: process.pid, processStart, nonce: randomUUID() },
        originalDigest: createHash('sha256').update(raw).digest('hex'),
        intendedDigest: createHash('sha256').update(JSON.stringify({ active: false, run: 'live-owner' })).digest('hex'),
        intent: 'publish',
        quarantinePath,
        phase: 'prepared',
      }));

      expect(recoverEmergencyStateFile(path)).toBe(false);
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'live-owner', null)).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(raw);
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(true);
    });

    it('recovers a PID-reused journal owner whose start identity does not match', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-pid-reused-owner.json');
      const raw = JSON.stringify({ active: true, run: 'pid-reused' });
      const transformed = JSON.stringify({ active: false, run: 'pid-reused' });
      const transactionId = randomUUID();
      const quarantinePath = `${path}.emergency-quarantine.${transactionId}`;
      const actualStart = currentProcessStart();
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, raw);
      writeFileSync(`${quarantinePath}.payload`, transformed);
      writeFileSync(`${path}.emergency-journal.json`, JSON.stringify({
        version: 1, transactionId, owner: { pid: process.pid, processStart: actualStart === '1' ? '2' : '1', nonce: randomUUID() },
        originalDigest: createHash('sha256').update(raw).digest('hex'), intendedDigest: createHash('sha256').update(transformed).digest('hex'),
        intent: 'publish', quarantinePath, phase: 'prepared',
      }));

      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(transformed);
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
    });

    it('fails closed when a journal owner process identity is unknown', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-unknown-owner.json');
      const raw = JSON.stringify({ active: true, run: 'unknown-owner' });
      const transactionId = randomUUID();
      const quarantinePath = `${path}.emergency-quarantine.${transactionId}`;
      const processStart = currentProcessStart();
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, raw);
      writeFileSync(`${path}.emergency-journal.json`, JSON.stringify({
        version: 1, transactionId, owner: { pid: process.pid, processStart, nonce: randomUUID() },
        originalDigest: createHash('sha256').update(raw).digest('hex'), intent: 'clear', quarantinePath, phase: 'prepared',
      }));
      process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID = String(process.pid);

      expect(recoverEmergencyStateFile(path)).toBe(false);
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(raw);
    });
    it('reclaims a proven stale recovery claim using SQLite without flock', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-portable-stale-claim.json');
      const raw = JSON.stringify({ active: true, run: 'portable-stale-claim' });
      const transactionId = randomUUID();
      const quarantinePath = `${path}.emergency-quarantine.${transactionId}`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, raw);
      writeFileSync(`${quarantinePath}.payload`, JSON.stringify({ active: false, run: 'portable-stale-claim' }));
      writeFileSync(`${path}.emergency-journal.json`, JSON.stringify({
        version: 1, transactionId, owner: { pid: 999999999, processStart: '1', nonce: randomUUID() },
        originalDigest: createHash('sha256').update(raw).digest('hex'), intendedDigest: createHash('sha256').update(JSON.stringify({ active: false, run: 'portable-stale-claim' })).digest('hex'),
        intent: 'publish', quarantinePath, phase: 'prepared',
      }));
      const claimPath = `${path}.emergency-recovery.claim`;
      const staleClaim = { version: 1, pid: 999999999, processStart: '1', createdAt: new Date().toISOString(), nonce: randomUUID() };
      writeFileSync(claimPath, JSON.stringify(staleClaim));
      process.env.NODE_ENV = 'test';
      process.env.OMC_TEST_FLOCK_AVAILABLE = '0';

      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(existsSync(claimPath)).toBe(false);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ active: false, run: 'portable-stale-claim' });
    });

    it('reclaims a stale recovery claim under the state guard and releases it for a second recovery', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-guarded-stale-claim.json');
      const raw = JSON.stringify({ active: true, run: 'guarded-stale-claim' });
      const writeDeadJournal = () => {
        const transactionId = randomUUID();
        const quarantinePath = `${path}.emergency-quarantine.${transactionId}`;
        writeFileSync(`${quarantinePath}.payload`, JSON.stringify({ active: false, run: 'guarded-stale-claim' }));
        writeFileSync(`${path}.emergency-journal.json`, JSON.stringify({
          version: 1, transactionId, owner: { pid: 999999999, processStart: '1', nonce: randomUUID() },
          originalDigest: createHash('sha256').update(raw).digest('hex'), intendedDigest: createHash('sha256').update(JSON.stringify({ active: false, run: 'guarded-stale-claim' })).digest('hex'),
          intent: 'publish', quarantinePath, phase: 'prepared',
        }));
      };
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, raw);
      writeDeadJournal();
      const claimPath = `${path}.emergency-recovery.claim`;
      writeFileSync(claimPath, JSON.stringify({ version: 1, pid: 999999999, processStart: '1', createdAt: new Date().toISOString(), nonce: randomUUID() }));

expect(recoverEmergencyStateFile(path)).toBe(true);
expect(existsSync(claimPath)).toBe(false);
writeFileSync(path, raw);
writeDeadJournal();
expect(recoverEmergencyStateFile(path)).toBe(true);
expect(existsSync(claimPath)).toBe(false);
    });
    it('marks deterministic crash ownership abandoned before same-process recovery', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-abandoned-owner.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, run: 'abandoned-owner' }));
      process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'before-rename';
      expect(emergencyMutateStateFileIf(path, (state) => state.run === 'abandoned-owner', (state) => ({ ...state, active: false }))).toBe(false);
      delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;

      expect(JSON.parse(readFileSync(`${path}.emergency-journal.json`, 'utf8')).owner.pid).toBe(999999999);
      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false, run: 'abandoned-owner' });
    });
    it('finalizes a dead published journal whose quarantine was already removed in TypeScript and shipped helpers', async () => {
      const helpers = [
        { name: 'typescript', recover: recoverEmergencyStateFile },
        // @ts-expect-error shipped JavaScript helper intentionally has no TypeScript declaration
        { name: 'plugin', recover: (await import('../../../scripts/lib/atomic-write.mjs')).recoverEmergencyStateFile as typeof recoverEmergencyStateFile },
        { name: 'template', recover: (await installedAtomicHelper()).recoverEmergencyStateFile as typeof recoverEmergencyStateFile },
      ];
      for (const { name, recover } of helpers) {
        const path = join(tempDir, '.omc', 'state', `autopilot-published-owner-${name}.json`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ active: true, run: 'published-owner' }));
        process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'before-cleanup';
        expect(emergencyMutateStateFileIf(path, (state) => state.run === 'published-owner', (state) => ({ ...state, active: false }))).toBe(false);
        delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;

        const journal = JSON.parse(readFileSync(`${path}.emergency-journal.json`, 'utf8'));
        expect(journal.phase).toBe('published');
        rmSync(journal.quarantinePath, { force: true });
        expect(recover(path)).toBe(true);
        expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
        expect(existsSync(`${journal.quarantinePath}.payload`)).toBe(false);
        expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false, run: 'published-owner' });
      }
    });

    it('does not finalize a prepared journal whose primary is unreadable, in TypeScript and shipped helpers', async () => {
      for (const { name, recover } of await recoveryHelpers()) {
        const path = join(tempDir, '.omc', 'state', `autopilot-unreadable-primary-${name}.json`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ active: true, run: 'unreadable' }));
        process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'before-rename';
        expect(emergencyMutateStateFileIf(path, (state) => state.run === 'unreadable', (state) => ({ ...state, active: false }))).toBe(false);
        delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;

        // A directory at the primary path: it exists, but cannot be read as a state file.
        rmSync(path, { force: true });
        mkdirSync(path);
        // The state-root lock database is not a state artifact: taking the lock may create it.
        const listing = () => readdirSync(dirname(path)).filter((name) => name !== '.state-mutation-locks.db').sort();
        const before = listing();
        expect(recover(path)).toBe(false);
        expect(listing()).toEqual(before);
        expect(statSync(path).isDirectory()).toBe(true);
        expect(existsSync(`${path}.emergency-journal.json`)).toBe(true);
      }
    });

    it('completes a prepared journal whose primary still matches the original, in TypeScript and shipped helpers', async () => {
      for (const { name, recover } of await recoveryHelpers()) {
        const path = join(tempDir, '.omc', 'state', `autopilot-prepared-original-${name}.json`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ active: true, run: 'prepared-original' }));
        process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'before-rename';
        expect(emergencyMutateStateFileIf(path, (state) => state.run === 'prepared-original', (state) => ({ ...state, active: false }))).toBe(false);
        delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;

        expect(JSON.parse(readFileSync(`${path}.emergency-journal.json`, 'utf8')).phase).toBe('prepared');
        expect(recover(path)).toBe(true);
        expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false, run: 'prepared-original' });
      }
    });

    it('finalizes a prepared journal whose primary was replaced by a readable unrelated state, in TypeScript and shipped helpers', async () => {
      for (const { name, recover } of await recoveryHelpers()) {
        const path = join(tempDir, '.omc', 'state', `autopilot-prepared-replaced-${name}.json`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ active: true, run: 'prepared-original' }));
        process.env.OMC_TEST_EMERGENCY_CRASH_PHASE = 'before-rename';
        expect(emergencyMutateStateFileIf(path, (state) => state.run === 'prepared-original', (state) => ({ ...state, active: false }))).toBe(false);
        delete process.env.OMC_TEST_EMERGENCY_CRASH_PHASE;

        const journal = JSON.parse(readFileSync(`${path}.emergency-journal.json`, 'utf8'));
        expect(journal.phase).toBe('prepared');
        writeFileSync(path, JSON.stringify({ active: true, run: 'replacement' }));
        expect(recover(path)).toBe(true);
        expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
        expect(existsSync(`${journal.quarantinePath}.payload`)).toBe(false);
        expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: true, run: 'replacement' });
      }
    });

    it('skips an absent state file without creating its directory or taking the lock', () => {
      const path = join(tempDir, '.omc', 'state', 'absent-dir', 'absent-state.json');

      expect(writeStateFileLockedIf(path, () => true, (state) => ({ ...state, active: true }))).toBe('skipped');
      expect(existsSync(dirname(path))).toBe(false);
      expect(existsSync(`${path}.mutation.lock`)).toBe(false);
      expect(existsSync(join(tempDir, '.omc', 'state', '.state-mutation-locks.db'))).toBe(false);
    });

    it('skips an absent state file even when a stale lock artifact beside it is not a lock owner', () => {
      const path = join(tempDir, '.omc', 'state', 'absent-state.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.mutation.lock`, 'not a lock owner');

      expect(writeStateFileLockedIf(path, () => true, (state) => ({ ...state, active: true }))).toBe('skipped');
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(`${path}.mutation.lock`, 'utf8')).toBe('not a lock owner');
    });

    it('discards a dead preparing transaction with a partial payload without touching the original primary', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-partial-payload.json');
      const raw = JSON.stringify({ active: true, run: 'original' });
      const transactionId = randomUUID();
      const quarantinePath = `${path}.emergency-quarantine.${transactionId}`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, raw);
      writeFileSync(`${quarantinePath}.payload`, '{"active":false');
      writeFileSync(`${path}.emergency-journal.json`, JSON.stringify({
        version: 1, transactionId, owner: { pid: 999999999, processStart: '1', nonce: randomUUID() },
        originalDigest: createHash('sha256').update(raw).digest('hex'), intendedDigest: createHash('sha256').update(JSON.stringify({ active: false })).digest('hex'),
        intent: 'publish', quarantinePath, phase: 'preparing',
      }));

      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(raw);
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
      expect(existsSync(`${quarantinePath}.payload`)).toBe(false);
    });

    it('removes an incomplete legacy journal only while its original primary remains present', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-partial-journal.json');
      const raw = JSON.stringify({ active: true, run: 'original' });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, raw);
      writeFileSync(`${path}.emergency-journal.json`, '{"version":1');

      expect(recoverEmergencyStateFile(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(raw);
      expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
    });
    it('authenticates dead no-journal payload publication temps before reconciling shared state', () => {
      const path = join(tempDir, '.omc', 'state', 'shared-home-publication-temp.json');
      const foreignTemp = `${path}.emergency-quarantine.${randomUUID()}.payload.999999999.1.${randomUUID()}.tmp`;
      const localTemp = `${path}.emergency-quarantine.${randomUUID()}.payload.999999999.1.${randomUUID()}.tmp`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true, project_path: '/projects/a' }));
      writeFileSync(foreignTemp, JSON.stringify({ active: false, project_path: '/projects/b' }));

      const authorizeProjectA = { authorizeState: (state: Record<string, unknown>) => state.project_path === '/projects/a' };
      expect(recoverEmergencyStateFile(path, authorizeProjectA)).toBe(false);
      expect(existsSync(foreignTemp)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(JSON.stringify({ active: true, project_path: '/projects/a' }));

      unlinkSync(foreignTemp);
      writeFileSync(localTemp, JSON.stringify({ active: false, project_path: '/projects/a' }));
      expect(recoverEmergencyStateFile(path, authorizeProjectA)).toBe(true);
      expect(existsSync(localTemp)).toBe(false);
    });

    it('preserves malformed journals under project-aware recovery', () => {
      const path = join(tempDir, '.omc', 'state', 'shared-home-malformed-journal.json');
      const journalPath = `${path}.emergency-journal.json`;
      const primary = JSON.stringify({ active: true, project_path: '/projects/a' });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, primary);
      writeFileSync(journalPath, '{"version":1');

      expect(recoverEmergencyStateFile(path, { authorizeState: (state) => state.project_path === '/projects/a' })).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(primary);
      expect(readFileSync(journalPath, 'utf8')).toBe('{"version":1');
    });
    it('reconciles dead journal, payload, and claim publication temps in TypeScript and shipped helpers', async () => {
      const helpers = [
        { name: 'typescript', recover: recoverEmergencyStateFile },
        // @ts-expect-error shipped JavaScript helper intentionally has no TypeScript declaration
        { name: 'plugin', recover: (await import('../../../scripts/lib/atomic-write.mjs')).recoverEmergencyStateFile as typeof recoverEmergencyStateFile },
        { name: 'template', recover: (await installedAtomicHelper()).recoverEmergencyStateFile as typeof recoverEmergencyStateFile },
      ];
      for (const { name, recover } of helpers) {
        const path = join(tempDir, '.omc', 'state', `autopilot-dead-publication-${name}.json`);
        const processStart = '1';
        const transactionId = randomUUID();
        const temps = [
          `${path}.emergency-journal.json.999999999.${processStart}.${randomUUID()}.tmp`,
          `${path}.emergency-quarantine.${transactionId}.payload.999999999.${processStart}.${randomUUID()}.tmp`,
          `${path}.emergency-recovery.claim.999999999.${processStart}.${randomUUID()}.tmp`,
        ];
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ active: true, run: name }));
        temps.forEach((temp) => writeFileSync(temp, 'unpublished'));
        expect(recover(path)).toBe(true);
        temps.forEach((temp) => expect(existsSync(temp)).toBe(false));
      }
    });

    it('lets state clear converge through a dead emergency publication temp', () => {
      const path = join(tempDir, '.omc', 'state', 'autopilot-state.json');
      const temp = `${path}.emergency-recovery.claim.999999999.1.${randomUUID()}.tmp`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ active: true }));
      writeFileSync(temp, 'unpublished');
      expect(clearModeStateFile('autopilot', tempDir)).toBe(true);
      expect(existsSync(path)).toBe(false);
      expect(existsSync(temp)).toBe(false);
    });

    it('fails closed for live and unknown emergency publication temp owners', async () => {
      const helpers = [
        recoverEmergencyStateFile,
        // @ts-expect-error shipped JavaScript helper intentionally has no TypeScript declaration
        (await import('../../../scripts/lib/atomic-write.mjs')).recoverEmergencyStateFile as typeof recoverEmergencyStateFile,
        (await installedAtomicHelper()).recoverEmergencyStateFile as typeof recoverEmergencyStateFile,
      ];
      const processStart = currentProcessStart();
      for (const [index, recover] of helpers.entries()) {
        const path = join(tempDir, '.omc', 'state', `autopilot-live-publication-${index}.json`);
        const temp = `${path}.emergency-journal.json.${process.pid}.${processStart}.${randomUUID()}.tmp`;
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, '{}');
        writeFileSync(temp, 'unpublished');
        expect(recover(path)).toBe(false);
        expect(existsSync(temp)).toBe(true);
        writeFileSync(temp, 'unpublished');
        process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID = String(process.pid);
        expect(recover(path)).toBe(false);
        expect(existsSync(temp)).toBe(true);
        delete process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID;
      }
    });
  });
});
