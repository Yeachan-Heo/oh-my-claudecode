import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HOUR, readCalls, sandbox, setAnswer, writeTranscript, type Sandbox } from '../../src/features/tuner/__tests__/helpers.js';
import { readTunerState, setTunerMode, tunerStatePath } from '../../src/features/tuner/state.js';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { SCHEMA_VERSION } from '../../src/hooks/project-memory/constants.js';
import { getMemoryPath, loadProjectMemory, saveProjectMemory } from '../../src/hooks/project-memory/storage.js';
import { lockPathFor } from '../../src/lib/file-lock.js';
import type { ProjectMemory, UserDirective } from '../../src/hooks/project-memory/types.js';

const script = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));

let box: Sandbox & { restore: () => void };

beforeEach(() => {
  // The sandbox sets the state roots and the fake claude: a scheduled run never starts the real claude.
  box = sandbox();
  execFileSync('git', ['init', '-q'], { cwd: box.project, stdio: 'ignore' });
  setAnswer(box, 'ok');
});

afterEach(() => {
  box.restore();
});

// A project memory with the directive "Use tabs" and its correction "Use spaces" waiting for review.
async function memoryWithProvisional(): Promise<void> {
  const now = Date.now();
  await memoryWithDirective({
    id: 'dir-tabs',
    timestamp: now - 2 * HOUR,
    directive: 'Use tabs',
    context: '',
    source: 'explicit',
    priority: 'normal',
    provisional: { id: 'prv-00000001', text: 'Use spaces', evidence: 'we use spaces now', proposedAt: now },
  });
}

// Saves the project memory of the sandbox with the given directive.
async function memoryWithDirective(directive: UserDirective): Promise<void> {
  const now = Date.now();
  const memory = {
    version: SCHEMA_VERSION,
    lastScanned: now,
    projectRoot: box.project,
    techStack: { languages: ['TypeScript'], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [directive],
  } as ProjectMemory;
  await saveProjectMemory(box.project, memory);
}

// One session start of the project, run as the hook runs it. Its environment is the sandbox only.
function startSession(sessionId: string, extraEnv: Record<string, string> = {}): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [script], {
    cwd: box.project,
    env: {
      PATH: process.env.PATH,
      HOME: box.root,
      USERPROFILE: box.root,
      // A closed local port: the update check of the session start gets a refused connection, not the npm registry.
      OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
      ...box.env,
      ...extraEnv,
    },
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: sessionId, cwd: box.project }),
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout };
}

describe('SessionStart hooks: offline tuner', () => {
  it('with the tuner on, a session start marks the waiting correction as provisional and records the scheduled run', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithProvisional();
    const started = Date.now();

    const result = startSession('tuner-on');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('- note (provisional): Use spaces');
    const lastRunAt = readTunerState(box.project).lastRunAt;
    expect(lastRunAt).toBeGreaterThanOrEqual(started);
    expect(lastRunAt).toBeLessThanOrEqual(Date.now());
  });

  it('with the tuner on, a scheduled run started by a session start calls the model with the later user message', async () => {
    setTunerMode(box.project, 'on');
    const now = Date.now();
    await memoryWithDirective({
      id: 'dir-tabs',
      timestamp: now - 2 * HOUR,
      directive: 'Use tabs',
      context: '',
      source: 'explicit',
      priority: 'normal',
    });
    const message = 'From now on use spaces, not tabs.';
    writeTranscript(box, 'tuner-run', [{ role: 'user', text: message, ts: new Date(now - HOUR).toISOString() }]);
    setAnswer(box, JSON.stringify({ correction: 'Use spaces', evidence: message }));

    const result = startSession('tuner-run');

    expect(result.status).toBe(0);
    // The run is a detached child. tuneSkills runs before tunePreferences and the per-call tuner lock is released
    // inside the model call; after the proposal is saved the project-memory lock is still held, so its release is the
    // run's last write. Wait for it before afterEach removes the sandbox.
    const memoryLock = lockPathFor(getMemoryPath(box.project));
    const deadline = Date.now() + 25_000;
    let called = false;
    let proposalSaved = false;
    let lockReleased = false;
    while (Date.now() < deadline) {
      called = readCalls(box).some((call) => call.prompt.includes(message));
      const directive = (await loadProjectMemory(box.project))?.userDirectives.find((d) => d.id === 'dir-tabs');
      proposalSaved = directive?.provisional?.text === 'Use spaces';
      lockReleased = proposalSaved && !existsSync(memoryLock);
      if (called && lockReleased) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(called).toBe(true);
    expect(proposalSaved).toBe(true);
    expect(lockReleased).toBe(true);
  }, 30_000);

  it('a tuner.json with mode on in the repository does not start the tuner in a session', async () => {
    const file = tunerStatePath(box.project);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mode: 'on', calls: { skills: [], preferences: [] }, skillTunedAt: {} }));
    await memoryWithProvisional();

    const result = startSession('tuner-repo-file');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Use tabs');
    expect(result.stdout).not.toContain('(provisional)');
    expect(readTunerState(box.project).lastRunAt).toBeUndefined();
  });

  it('with the tuner off, a session start shows the directive without the provisional marker and records no run', async () => {
    setTunerMode(box.project, 'off');
    await memoryWithProvisional();

    const result = startSession('tuner-off');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Use tabs');
    expect(result.stdout).not.toContain('(provisional)');
    expect(readTunerState(box.project).lastRunAt).toBeUndefined();
  });

  it('with the tuner on, a session switched off-record starts no run', async () => {
    setTunerMode(box.project, 'on');
    await memoryWithProvisional();
    const offRecordEnv = { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(box.root, 'jev') };
    setOffRecord({ sessionId: 'tuner-off-record', offRecord: true }, offRecordEnv);

    const result = startSession('tuner-off-record', offRecordEnv);

    expect(result.status).toBe(0);
    expect(readTunerState(box.project).lastRunAt).toBeUndefined();
  });
});
