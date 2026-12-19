import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkPersistentModes } from '../index.js';
import type { StopContext } from '../../todo-continuation/index.js';
import { provisionStandaloneStateLockBridge } from '../../../installer/index.js';
import { copyHookLibDir } from '../../../__tests__/helpers/hook-lib.js';

const RUN_ID = 'run-gate';
const CELL = { cell_type: 'code', id: 'cell', execution_count: null, metadata: {}, source: 'print(1)', outputs: [] };

async function initRepo(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-research-gate-'));
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'ignore' });
  await writeFile(join(cwd, 'README.md'), 'hello\n', 'utf-8');
  execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd, stdio: 'ignore' });
  return cwd;
}

describe.each(['registered', 'template', 'TypeScript'])('research gate at Stop (%s)', (entry) => {
  const sessionId = 'research-session-a';
  const otherSession = 'research-session-b';
  const root = process.cwd();
  let repo: string;
  let command = process.execPath;
  let args: string[];

  beforeAll(async () => {
    vi.stubEnv('OMC_STATE_DIR', undefined);
    repo = await initRepo();
    if (entry === 'template') {
      const hooks = join(repo, 'installed-hooks');
      await cp(join(root, 'templates/hooks'), hooks, { recursive: true });
      copyHookLibDir(join(hooks, 'lib'));
      provisionStandaloneStateLockBridge(root, join(hooks, 'lib/state-lock.mjs'));
      args = [join(hooks, 'persistent-mode.mjs')];
    } else if (entry === 'registered') {
      type Hook = { command: string; args: string[] };
      const manifest = JSON.parse(await readFile(join(root, 'hooks/hooks.json'), 'utf8'));
      const hooks: Hook[] = manifest.hooks.Stop.flatMap((group: { hooks: Hook[] }) => group.hooks);
      const hook = hooks.find(h => h.args?.some(arg => arg.endsWith('/scripts/persistent-mode.mjs')));
      if (!hook) throw new Error('Missing registered persistent-mode Stop hook');
      command = hook.command;
      args = hook.args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', root));
    }
  });
  afterEach(async () => {
    await rm(join(repo, '.omc'), { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.stubEnv('OMC_STATE_DIR', undefined);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(repo, { recursive: true, force: true });
  });

  const runDir = () => join(repo, '.omc', 'research', 'runs', RUN_ID);
  const markerPath = (id: string) => join(repo, '.omc', 'state', 'sessions', id, 'research-gate-state.json');

  async function writeRun(status: string) {
    await mkdir(runDir(), { recursive: true });
    const now = new Date().toISOString();
    await writeFile(join(runDir(), 'run.json'), JSON.stringify({
      researchSessionID: RUN_ID, title: 'Gate', goal: 'Gate', dataPath: null, status, createdAt: now, updatedAt: now,
    }));
    await writeFile(join(runDir(), 'notebook.ipynb'), JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }));
  }

  async function addCell() {
    const path = join(runDir(), 'notebook.ipynb');
    const notebook = JSON.parse(await readFile(path, 'utf8'));
    notebook.cells.push({ ...CELL, id: `cell-${notebook.cells.length + 1}` });
    await writeFile(path, JSON.stringify(notebook));
  }

  async function writeLedger(claims: Array<{ id: string; verdict?: 'accepted' | 'rejected' }>) {
    const before = new Date(Date.now() - 60_000).toISOString();
    const evaluatedAt = new Date().toISOString();
    const state = {
      claims: claims.map(({ id, verdict }) => ({
        id, claim: `claim ${id}`, confidence: 'high', unknowns: [], evidenceNeeded: ['e'],
        counterexampleQueries: ['q'], sourceConflictPolicy: 'p', dropCondition: 'd', verifierChecks: ['v'],
        ...(verdict ? { evaluation: { finalVerdict: verdict, survivingSources: ['s'], evaluatedAt } } : {}),
      })),
      evidence: claims.map(({ id }) => ({ claimId: id, source: 's', confidence: 'high', verdict: 'support', addedAt: before })),
    };
    await writeFile(join(runDir(), 'ledger.json'), JSON.stringify(state));
  }

  async function writeMarker(id: string, overrides: Record<string, unknown> = {}) {
    await mkdir(dirname(markerPath(id)), { recursive: true });
    await writeFile(markerPath(id), JSON.stringify({
      researchSessionID: RUN_ID, _meta: { sessionId: id }, updatedAt: new Date().toISOString(),
      blocks: 0, progressAtLastBlock: 0, ...overrides,
    }));
  }

  async function stop(context: StopContext & { stop_hook_active?: boolean } = {}, { gate = true, id = sessionId } = {}) {
    if (entry === 'TypeScript') {
      vi.stubEnv('OMC_RESEARCH_GATE', gate ? '1' : '');
      const result = await checkPersistentModes(id, repo, context);
      return { shouldBlock: result.shouldBlock, message: result.message, systemMessage: undefined as string | undefined };
    }
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: repo, USERPROFILE: repo };
    if (entry === 'registered') env.CLAUDE_PLUGIN_ROOT = root;
    if (gate) env.OMC_RESEARCH_GATE = '1';
    const output = JSON.parse(execFileSync(command, args, {
      cwd: repo,
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: repo, session_id: id, stop_hook_active: false, ...context }),
      env,
      encoding: 'utf8',
    }));
    return {
      shouldBlock: output.decision === 'block',
      message: output.reason as string | undefined,
      systemMessage: output.systemMessage as string | undefined,
    };
  }

  it('blocks a session whose run is active, names the run and the final=false exit', async () => {
    await writeRun('active');
    await writeMarker(sessionId);
    const result = await stop();
    expect(result.shouldBlock).toBe(true);
    expect(result.message).toContain(RUN_ID);
    expect(result.message).toContain('final=false');
    expect(Buffer.byteLength(result.message ?? '', 'utf8')).toBeLessThanOrEqual(500);
  });

  it('does not block another session in the same project', async () => {
    await writeRun('active');
    await writeMarker(sessionId);
    const result = await stop({}, { id: otherSession });
    expect(result.shouldBlock).toBe(false);
  });

  it('does not block a second Stop of the same turn (stop_hook_active)', async () => {
    await writeRun('active');
    await writeMarker(sessionId);
    const result = await stop({ stop_hook_active: true });
    expect(result.shouldBlock).toBe(false);
  });

  it('releases with a systemMessage after three blocks without progress, and blocks again after a new cell', async () => {
    await writeRun('active');
    await writeMarker(sessionId);
    for (let i = 0; i < 3; i += 1) {
      expect((await stop()).shouldBlock).toBe(true);
    }
    const released = await stop();
    expect(released.shouldBlock).toBe(false);
    if (entry !== 'TypeScript') expect(released.systemMessage).toContain(RUN_ID);
    expect(JSON.parse(await readFile(markerPath(sessionId), 'utf8')).blocks).toBe(3);

    await addCell();
    expect((await stop()).shouldBlock).toBe(true);
    expect(JSON.parse(await readFile(markerPath(sessionId), 'utf8')).blocks).toBe(1);
  });

  it('releases when the run is incomplete', async () => {
    await writeRun('incomplete');
    await writeMarker(sessionId);
    expect((await stop()).shouldBlock).toBe(false);
  });

  it('blocks a closed run whose ledger has a claim without an accepted or rejected verdict, naming the claim', async () => {
    await writeRun('closed');
    await writeLedger([{ id: 'c1', verdict: 'accepted' }, { id: 'c2' }]);
    await writeMarker(sessionId);
    const result = await stop();
    expect(result.shouldBlock).toBe(true);
    expect(result.message).toContain('c2');
    expect(result.message).not.toContain('c1');
  });

  it('releases a closed run whose claims all have a verdict', async () => {
    await writeRun('closed');
    await writeLedger([{ id: 'c1', verdict: 'accepted' }, { id: 'c2', verdict: 'rejected' }]);
    await writeMarker(sessionId);
    expect((await stop()).shouldBlock).toBe(false);
  });

  it('does nothing without OMC_RESEARCH_GATE=1, whatever the run state', async () => {
    await writeRun('active');
    await writeMarker(sessionId);
    const withoutSwitch = await stop({}, { gate: false });
    expect(withoutSwitch.shouldBlock).toBe(false);
    expect(withoutSwitch.systemMessage).toBeUndefined();
  });

  it('releases on a corrupt marker', async () => {
    await writeRun('active');
    await mkdir(dirname(markerPath(sessionId)), { recursive: true });
    await writeFile(markerPath(sessionId), '{ not json');
    expect((await stop()).shouldBlock).toBe(false);
  });
});

describe('research gate library copies', () => {
  const root = process.cwd();

  it('ships research-gate.mjs in the standalone hooks/lib list and the installed copy keeps the source bytes', async () => {
    const installer = readFileSync(join(root, 'src/installer/index.ts'), 'utf8');
    const declared = installer.match(/const STANDALONE_HOOK_LIB_FILES = \[([\s\S]*?)\] as const;/)?.[1] ?? '';
    expect(declared).toContain("'research-gate.mjs'");

    const libDir = await mkdtemp(join(tmpdir(), 'omc-research-gate-lib-'));
    try {
      copyHookLibDir(libDir);
      const source = readFileSync(join(root, 'scripts/lib/research-gate.mjs'));
      expect(readFileSync(join(libDir, 'research-gate.mjs')).equals(source)).toBe(true);
    } finally {
      await rm(libDir, { recursive: true, force: true });
    }
  });
});
