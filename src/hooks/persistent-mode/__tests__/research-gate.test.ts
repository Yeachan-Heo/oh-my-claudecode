import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkPersistentModes } from '../index.js';
import { processHook, type HookInput } from '../../bridge.js';
import type { StopContext } from '../../todo-continuation/index.js';
import { provisionStandaloneStateLockBridge } from '../../../installer/index.js';
import { copyHookLibDir } from '../../../__tests__/helpers/hook-lib.js';

const RUN_ID = 'run-gate';
const RUN_B = 'run-gate-b';
const CELL = { cell_type: 'code', id: 'cell', execution_count: null, metadata: {}, source: 'print(1)', outputs: [] };

/** The compile cache is off: the hook's detached notifier writes it under HOME after the hook ended, while the test deletes HOME. */
const hookEnv = (home: string): Record<string, string> => ({
  PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, NODE_DISABLE_COMPILE_CACHE: '1',
});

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

  const runDir = (id = RUN_ID) => join(repo, '.omc', 'research', 'runs', id);
  const markerPath = (id: string) => join(repo, '.omc', 'state', 'sessions', id, 'research-gate-state.json');

  async function writeRun(status: string, id = RUN_ID) {
    await mkdir(runDir(id), { recursive: true });
    const now = new Date().toISOString();
    await writeFile(join(runDir(id), 'run.json'), JSON.stringify({
      researchSessionID: id, title: 'Gate', goal: 'Gate', dataPath: null, status, createdAt: now, updatedAt: now,
    }));
    await writeFile(join(runDir(id), 'notebook.ipynb'), JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }));
  }

  async function readRunIds(): Promise<string[]> {
    const marker = JSON.parse(await readFile(markerPath(sessionId), 'utf8'));
    return marker.runs.map((entry: { researchSessionID: string }) => entry.researchSessionID);
  }

  async function addCell() {
    const path = join(runDir(), 'notebook.ipynb');
    const notebook = JSON.parse(await readFile(path, 'utf8'));
    notebook.cells.push({ ...CELL, id: `cell-${notebook.cells.length + 1}` });
    await writeFile(path, JSON.stringify(notebook));
  }

  async function writeLedger(claims: Array<{ id: string; verdict?: 'accepted' | 'rejected' }>, evidenceAfterVerdict = false) {
    const before = new Date(Date.now() - 60_000).toISOString();
    const after = new Date(Date.now() + 60_000).toISOString();
    const evaluatedAt = new Date().toISOString();
    const state = {
      claims: claims.map(({ id, verdict }) => ({
        id, claim: `claim ${id}`, confidence: 'high', unknowns: [], evidenceNeeded: ['e'],
        counterexampleQueries: ['q'], sourceConflictPolicy: 'p', dropCondition: 'd', verifierChecks: ['v'],
        ...(verdict ? { evaluation: { finalVerdict: verdict, survivingSources: ['s'], evaluatedAt } } : {}),
      })),
      evidence: claims.map(({ id }) => ({
        claimId: id, source: 's', confidence: 'high', verdict: 'support', addedAt: evidenceAfterVerdict ? after : before,
      })),
    };
    await writeFile(join(runDir(), 'ledger.json'), JSON.stringify(state));
  }

  /** Writes a marker of the current shape with one entry for RUN_ID; `entry` overrides its fields and `owner` is its _meta.sessionId. */
  async function writeMarker(id: string, entry: Record<string, unknown> = {}, owner = id) {
    await mkdir(dirname(markerPath(id)), { recursive: true });
    await writeFile(markerPath(id), JSON.stringify({
      _meta: { sessionId: owner },
      runs: [{ researchSessionID: RUN_ID, updatedAt: new Date().toISOString(), blocks: 0, progressAtLastBlock: 0, ...entry }],
    }));
  }

  /** Runs the PostToolUse hook for a research_* call of this session, as Claude Code does after the tool. */
  function callResearchTool(toolName: string, toolInput: Record<string, unknown> = { researchSessionID: RUN_ID }) {
    execFileSync(process.execPath, [join(root, 'scripts/post-tool-verifier.mjs')], {
      cwd: repo,
      input: JSON.stringify({ cwd: repo, tool_name: toolName, tool_input: toolInput, tool_response: 'ok', session_id: sessionId }),
      env: { ...hookEnv(repo), OMC_RESEARCH_GATE: '1' },
      encoding: 'utf8',
    });
  }

  async function stop(context: StopContext & { stop_hook_active?: boolean } = {}, { gate = true, id = sessionId } = {}) {
    if (entry === 'TypeScript') {
      vi.stubEnv('OMC_RESEARCH_GATE', gate ? '1' : '');
      const result = await checkPersistentModes(id, repo, context);
      return { shouldBlock: result.shouldBlock, message: result.message, systemMessage: undefined as string | undefined };
    }
    const env = hookEnv(repo);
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
    expect(JSON.parse(await readFile(markerPath(sessionId), 'utf8')).runs[0].blocks).toBe(3);

    await addCell();
    expect((await stop()).shouldBlock).toBe(true);
    expect(JSON.parse(await readFile(markerPath(sessionId), 'utf8')).runs[0].blocks).toBe(1);
  });

  it('releases when the run is incomplete', async () => {
    await writeRun('incomplete');
    await writeMarker(sessionId);
    expect((await stop()).shouldBlock).toBe(false);
  });

  it('releases a closed run even when a claim lacks a verdict: the closing call removes the marker, and a marker left by another session is not enforced', async () => {
    await writeRun('closed');
    await writeLedger([{ id: 'c1', verdict: 'accepted' }, { id: 'c2' }]);
    await writeMarker(sessionId);
    expect((await stop()).shouldBlock).toBe(false);
  });

  it('a research_complete that closes the run removes the marker that research_start wrote, so the Stop passes (PostToolUse, then Stop)', async () => {
    await writeRun('active');
    callResearchTool('mcp__t__research_start');
    expect(await readRunIds()).toEqual([RUN_ID]);
    await writeRun('closed');
    callResearchTool('mcp__t__research_complete', { researchSessionID: RUN_ID, final: true });
    await expect(readFile(markerPath(sessionId), 'utf8')).rejects.toThrow();
    const result = await stop();
    expect(result.shouldBlock).toBe(false);
    expect(result.systemMessage).toBeUndefined();
  });

  it('a second run is listed next to the open run; closing it or leaving it with only a ledger keeps the open run listed', async () => {
    const otherRun = 'run-gate-other';
    const otherDir = join(repo, '.omc', 'research', 'runs', otherRun);
    await writeRun('active');
    callResearchTool('mcp__t__research_start');
    await mkdir(otherDir, { recursive: true });
    await writeFile(join(otherDir, 'run.json'), JSON.stringify({ researchSessionID: otherRun, status: 'active' }));
    callResearchTool('mcp__t__research_start', { researchSessionID: otherRun });
    expect(await readRunIds()).toEqual([RUN_ID, otherRun]);

    await writeFile(join(otherDir, 'run.json'), JSON.stringify({ researchSessionID: otherRun, status: 'closed' }));
    callResearchTool('mcp__t__research_complete', { researchSessionID: otherRun, final: true });
    expect(await readRunIds()).toEqual([RUN_ID]);

    await rm(join(otherDir, 'run.json'));
    await writeFile(join(otherDir, 'ledger.json'), JSON.stringify({ claims: [], evidence: [] }));
    callResearchTool('mcp__t__research_ledger', { researchSessionID: otherRun });
    expect(await readRunIds()).toEqual([RUN_ID]);

    expect((await stop()).shouldBlock).toBe(true);
  });

  it('a run that has used its blocks does not hold the Stop: a second open run is blocked and named', async () => {
    await writeRun('active');
    callResearchTool('mcp__t__research_start');
    for (let i = 0; i < 3; i += 1) {
      expect((await stop()).shouldBlock).toBe(true);
    }
    await writeRun('active', RUN_B);
    callResearchTool('mcp__t__research_start', { researchSessionID: RUN_B });
    const result = await stop();
    expect(result.shouldBlock).toBe(true);
    expect(result.message).toContain(RUN_B);
    const runs = JSON.parse(await readFile(markerPath(sessionId), 'utf8')).runs;
    expect(runs.map((run: { researchSessionID: string; blocks: number }) => [run.researchSessionID, run.blocks]))
      .toEqual([[RUN_ID, 3], [RUN_B, 1]]);
  });

  it('names every open run in the Stop block, and closing one of them leaves the other named', async () => {
    // RUN_ID is a prefix of RUN_B, so a run name counts only as a whole word.
    const names = (message: string | undefined, id: string) => new RegExp(`(^|[^\\w-])${id}(?![\\w-])`).test(message ?? '');
    await writeRun('active');
    callResearchTool('mcp__t__research_start');
    await writeRun('active', RUN_B);
    callResearchTool('mcp__t__research_start', { researchSessionID: RUN_B });
    const both = await stop();
    expect(both.shouldBlock).toBe(true);
    expect(names(both.message, RUN_ID)).toBe(true);
    expect(names(both.message, RUN_B)).toBe(true);

    await writeRun('closed');
    callResearchTool('mcp__t__research_complete', { researchSessionID: RUN_ID, final: true });
    expect(await readRunIds()).toEqual([RUN_B]);
    const rest = await stop();
    expect(rest.shouldBlock).toBe(true);
    expect(names(rest.message, RUN_ID)).toBe(false);
    expect(names(rest.message, RUN_B)).toBe(true);
  });

  it('a closed run does not hold the Stop: the open run blocks without another research_* call', async () => {
    await writeRun('active');
    callResearchTool('mcp__t__research_start');
    await writeRun('active', RUN_B);
    callResearchTool('mcp__t__research_start', { researchSessionID: RUN_B });
    await writeRun('closed');
    const result = await stop();
    expect(result.shouldBlock).toBe(true);
    expect(result.message).toContain(RUN_B);
  });

  it('an entry of another run older than 24 hours is dropped when a new run starts: the marker lists only the new run', async () => {
    await writeRun('active');
    await writeMarker(sessionId, { updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
    await writeRun('active', RUN_B);
    callResearchTool('mcp__t__research_start', { researchSessionID: RUN_B });
    expect(await readRunIds()).toEqual([RUN_B]);
    const result = await stop();
    expect(result.shouldBlock).toBe(true);
    expect(result.message).toContain(RUN_B);
  });

  it('a marker of the former single-run shape is no marker', async () => {
    await writeRun('active');
    await mkdir(dirname(markerPath(sessionId)), { recursive: true });
    await writeFile(markerPath(sessionId), JSON.stringify({
      researchSessionID: RUN_ID, _meta: { sessionId }, updatedAt: new Date().toISOString(), blocks: 0, progressAtLastBlock: 0,
    }));
    expect((await stop()).shouldBlock).toBe(false);
  });

  it('a Stop that the gate blocked is released when the re-entry of the same turn arrives (stop_hook_active)', async () => {
    await writeRun('active');
    await writeMarker(sessionId);
    expect((await stop()).shouldBlock).toBe(true);
    expect((await stop({ stop_hook_active: true })).shouldBlock).toBe(false);
  });

  it('keeps releasing later Stops while the run has no new progress, and the marker keeps blocks at 3', async () => {
    await writeRun('active');
    await writeMarker(sessionId);
    for (let i = 0; i < 3; i += 1) {
      expect((await stop()).shouldBlock).toBe(true);
    }
    expect((await stop()).shouldBlock).toBe(false);
    expect((await stop()).shouldBlock).toBe(false);
    expect(JSON.parse(await readFile(markerPath(sessionId), 'utf8')).runs[0].blocks).toBe(3);
  });

  it('a verdict is void when evidence was added after its evaluation', async () => {
    await writeRun('active');
    await writeMarker(sessionId);
    await writeLedger([{ id: 'c1', verdict: 'accepted' }]);
    expect((await stop()).message ?? '').not.toContain('verdict for c1');
    await writeLedger([{ id: 'c1', verdict: 'accepted' }], true);
    expect((await stop()).message).toContain('verdict for c1');
  });

  it('does not block on a marker older than 24 hours', async () => {
    await writeRun('active');
    await writeMarker(sessionId, { updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
    expect((await stop()).shouldBlock).toBe(false);
  });

  it('does not block on a marker whose _meta.sessionId is another session', async () => {
    await writeRun('active');
    await writeMarker(sessionId, {}, otherSession);
    expect((await stop()).shouldBlock).toBe(false);
  });

  it('does not read a run outside runs/ when the marker names it with ..', async () => {
    await mkdir(join(repo, '.omc', 'research', 'x'), { recursive: true });
    await writeFile(join(repo, '.omc', 'research', 'x', 'run.json'), JSON.stringify({ researchSessionID: '../x', status: 'active' }));
    await writeFile(join(repo, '.omc', 'research', 'x', 'notebook.ipynb'), JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }));
    await writeMarker(sessionId, { researchSessionID: '../x' });
    expect((await stop()).shouldBlock).toBe(false);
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

describe('research gate with its library file missing from an installed hooks/lib', () => {
  const root = process.cwd();
  const sessionId = 'research-session-a';
  let repo: string;
  let hooks: string;

  beforeAll(async () => {
    repo = await initRepo();
    hooks = join(repo, 'installed-hooks');
    await cp(join(root, 'templates/hooks'), hooks, { recursive: true });
    copyHookLibDir(join(hooks, 'lib'));
    provisionStandaloneStateLockBridge(root, join(hooks, 'lib/state-lock.mjs'));
    await rm(join(hooks, 'lib', 'research-gate.mjs'));
  });
  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  function stopWith(env: Record<string, string>) {
    const output = execFileSync(process.execPath, [join(hooks, 'persistent-mode.mjs')], {
      cwd: repo,
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: repo, session_id: sessionId, stop_hook_active: false }),
      env: { ...hookEnv(repo), ...env },
      encoding: 'utf8',
    });
    return JSON.parse(output) as { continue?: boolean; decision?: string };
  }

  it('the Stop still runs with the switch off (the default)', () => {
    const output = stopWith({});
    expect(output.decision).toBeUndefined();
    expect(output.continue).toBe(true);
  });

  it('the Stop is released, not broken, with the switch on', () => {
    const output = stopWith({ OMC_RESEARCH_GATE: '1' });
    expect(output.decision).toBeUndefined();
    expect(output.continue).toBe(true);
  });
});

describe('research gate re-entry through processHook', () => {
  const sessionId = 'research-session-a';
  const runId = 'run-bridge-reentry';
  let repo: string;

  beforeAll(async () => {
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_RESEARCH_GATE', '1');
    repo = await initRepo();
    const runDir = join(repo, '.omc', 'research', 'runs', runId);
    await mkdir(runDir, { recursive: true });
    const now = new Date().toISOString();
    await writeFile(join(runDir, 'run.json'), JSON.stringify({
      researchSessionID: runId, title: 'Gate', goal: 'Gate', dataPath: null, status: 'active', createdAt: now, updatedAt: now,
    }));
    await writeFile(join(runDir, 'notebook.ipynb'), JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }));
    const markerDir = join(repo, '.omc', 'state', 'sessions', sessionId);
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'research-gate-state.json'), JSON.stringify({
      _meta: { sessionId }, runs: [{ researchSessionID: runId, updatedAt: now, blocks: 0, progressAtLastBlock: 0 }],
    }));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(repo, { recursive: true, force: true });
  });

  it('blocks the first Stop of a turn and releases its re-entry (stop_hook_active) instead of blocking again', async () => {
    const first = await processHook('persistent-mode', { session_id: sessionId, directory: repo, stop_hook_active: false } as HookInput);
    expect(first.continue).toBe(false);
    expect(first.message).toContain(runId);
    const reentry = await processHook('persistent-mode', { session_id: sessionId, directory: repo, stop_hook_active: true } as HookInput);
    expect(reentry.continue).toBe(true);
  });
});

describe('research gate marker written by the installed PostToolUse template', () => {
  const root = process.cwd();
  const sessionId = 'research-session-a';
  const runId = 'run-template-post';
  let repo: string;
  let hooks: string;

  beforeAll(async () => {
    vi.stubEnv('OMC_STATE_DIR', undefined);
    repo = await initRepo();
    hooks = join(repo, 'installed-hooks');
    await cp(join(root, 'templates/hooks'), hooks, { recursive: true });
    copyHookLibDir(join(hooks, 'lib'));
    provisionStandaloneStateLockBridge(root, join(hooks, 'lib/state-lock.mjs'));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(repo, { recursive: true, force: true });
  });

  it('a research_start PostToolUse of the template writes the marker that the template Stop blocks on, with no manual marker', async () => {
    const runDir = join(repo, '.omc', 'research', 'runs', runId);
    await mkdir(runDir, { recursive: true });
    const now = new Date().toISOString();
    await writeFile(join(runDir, 'run.json'), JSON.stringify({
      researchSessionID: runId, title: 'Gate', goal: 'Gate', dataPath: null, status: 'active', createdAt: now, updatedAt: now,
    }));
    await writeFile(join(runDir, 'notebook.ipynb'), JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }));

    execFileSync(process.execPath, [join(hooks, 'post-tool-use.mjs')], {
      cwd: repo,
      input: JSON.stringify({ cwd: repo, tool_name: 'mcp__t__research_start', tool_input: { researchSessionID: runId }, tool_response: 'ok', session_id: sessionId }),
      env: { ...hookEnv(repo), OMC_RESEARCH_GATE: '1' },
      encoding: 'utf8',
    });
    const marker = JSON.parse(await readFile(join(repo, '.omc', 'state', 'sessions', sessionId, 'research-gate-state.json'), 'utf8'));
    expect(marker.runs[0].researchSessionID).toBe(runId);

    const output = JSON.parse(execFileSync(process.execPath, [join(hooks, 'persistent-mode.mjs')], {
      cwd: repo,
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: repo, session_id: sessionId, stop_hook_active: false }),
      env: { ...hookEnv(repo), OMC_RESEARCH_GATE: '1' },
      encoding: 'utf8',
    }));
    expect(output.decision).toBe('block');
    expect(output.reason).toContain(runId);
  });
});
