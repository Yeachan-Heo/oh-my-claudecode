/**
 * Tests for the plugin-path SessionEnd bootstrap chain wiring (defect: plugin
 * installs register hooks/hooks.json → scripts/session-end.mjs →
 * publishSessionEndBootstrap, which is the ONLY SessionEnd entry when plugin
 * hooks are enabled — the standalone settings.json forwarder is skipped).
 * The bootstrap must therefore plan the chain enqueue and merge it into the
 * durable manifest payload exactly like processSessionEnd does.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';

vi.mock('../worker.js', () => ({ spawnSessionEndWorker: vi.fn(() => true) }));
vi.mock('../index.js', async () => {
  const actual = await vi.importActual<typeof import('../index.js')>('../index.js');
  return { ...actual, runForegroundSessionEndCleanup: vi.fn(actual.runForegroundSessionEndCleanup) };
});
// prepareSessionEndManifest calls prepareCoreManifest inside its own module, so
// mocking prepareCoreManifest never reaches the call made by publishSessionEndBootstrap.
vi.mock('../cleanup-manifest.js', async () => {
  const actual = await vi.importActual<typeof import('../cleanup-manifest.js')>('../cleanup-manifest.js');
  return { ...actual, prepareSessionEndManifest: vi.fn(actual.prepareSessionEndManifest) };
});

import { publishSessionEndBootstrap } from '../foreground-bootstrap.js';
import { prepareSessionEndManifest, readSessionEndJob } from '../cleanup-manifest.js';
import { factoryStateDir } from '../chain-enqueuer.js';
import { spawnSessionEndWorker } from '../worker.js';
import { runForegroundSessionEndCleanup } from '../index.js';
import { readCuratorSessions, registerSkillCuratorSession } from '../../learner/curator.js';

const tempRoots: string[] = [];

function chainDecisions(directory: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(join(factoryStateDir(directory), 'chain-decisions.jsonl'), 'utf8')
      .split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-foreground-bootstrap-'));
  tempRoots.push(dir);
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
  tempRoots.length = 0;
  vi.clearAllMocks();
});

function writeLedger(directory: string, sessionId: string, ledger: Record<string, unknown>): void {
  mkdirSync(factoryStateDir(directory), { recursive: true });
  writeFileSync(join(factoryStateDir(directory), `chain-${sessionId}.json`), JSON.stringify(ledger), 'utf8');
}

function bootstrapInput(directory: string, sessionId: string) {
  return {
    session_id: sessionId,
    transcript_path: '',
    cwd: directory,
    permission_mode: '',
    hook_event_name: 'SessionEnd' as const,
    reason: 'prompt_input_exit' as const,
  };
}

describe('publishSessionEndBootstrap chain wiring (plugin session-end path)', () => {
  it('merges the planned chain into the durable manifest payload when a ledger exists', async () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    mkdirSync(join(dir, '.omc'), { recursive: true });
    writeFileSync(join(dir, '.omc', 'factory-routes.json'), JSON.stringify({
      'success:*': { stage: 'review', skill: 'code-review' },
    }), 'utf8');

    const result = await publishSessionEndBootstrap(bootstrapInput(dir, 'sess-a'));

    expect(result).toEqual({ continue: true });
    const manifest = readSessionEndJob(dir, 'sess-a');
    expect(manifest).not.toBeNull();
    const chain = manifest?.actions['spawn-next']?.payload?.chain as Record<string, unknown> | undefined;
    expect(chain).toBeDefined();
    expect(chain?.outcome).toBe('success');
    expect(chain?.intentId).toBe('intent-a');
    // The detached worker must be launched so the spawn-next action executes.
    expect(spawnSessionEndWorker).toHaveBeenCalled();
  });

  it('records no chain payload when the session has no factory ledger', async () => {
    const dir = tempDir();
    await publishSessionEndBootstrap(bootstrapInput(dir, 'sess-b'));
    const manifest = readSessionEndJob(dir, 'sess-b');
    expect(manifest).not.toBeNull();
    expect(manifest?.actions['spawn-next']?.payload?.chain).toBeUndefined();
    expect(spawnSessionEndWorker).toHaveBeenCalled();
  });

  it('records manifest-unavailable in the decision trail when the enqueued chain gets no manifest', async () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-c', { intentId: 'intent-c' });
    mkdirSync(join(dir, '.omc'), { recursive: true });
    writeFileSync(join(dir, '.omc', 'factory-routes.json'), JSON.stringify({
      'success:*': { stage: 'review', skill: 'code-review' },
    }), 'utf8');
    vi.mocked(prepareSessionEndManifest).mockReturnValueOnce(null as never);

    await publishSessionEndBootstrap(bootstrapInput(dir, 'sess-c'));

    // The enqueuer already said 'enqueued'; the phantom enqueue must be named.
    const decisions = chainDecisions(dir);
    expect(decisions.map((record) => record.decision)).toEqual(['enqueued', 'manifest-unavailable']);
    expect(decisions.at(-1)).toMatchObject({ sessionId: 'sess-c', intentId: 'intent-c' });
    expect(spawnSessionEndWorker).not.toHaveBeenCalled();
  });

  it('records worker-spawn-failed when the manifest exists but the detached worker never starts', async () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-d', { intentId: 'intent-d' });
    mkdirSync(join(dir, '.omc'), { recursive: true });
    writeFileSync(join(dir, '.omc', 'factory-routes.json'), JSON.stringify({
      'success:*': { stage: 'review', skill: 'code-review' },
    }), 'utf8');
    vi.mocked(spawnSessionEndWorker).mockReturnValueOnce(false);

    await publishSessionEndBootstrap(bootstrapInput(dir, 'sess-d'));

    const decisions = chainDecisions(dir);
    expect(decisions.map((record) => record.decision)).toEqual(['enqueued', 'worker-spawn-failed']);
    expect(decisions.at(-1)).toMatchObject({ sessionId: 'sess-d', intentId: 'intent-d' });
  });

  it('stays silent when there is no chain to lose', async () => {
    const dir = tempDir();
    vi.mocked(prepareSessionEndManifest).mockReturnValueOnce(null as never);
    vi.mocked(spawnSessionEndWorker).mockReturnValueOnce(false);

    await publishSessionEndBootstrap(bootstrapInput(dir, 'sess-e'));

    // No ledger means no chain; a null manifest or failed worker costs nothing.
    expect(chainDecisions(dir)).toEqual([]);
  });

  it('removes the ended session from the skill curator active sessions', async () => {
    const dir = tempDir();
    const home = join(dir, 'omc-home');
    const saved = { OMC_HOME: process.env.OMC_HOME, OMC_SKILL_CURATOR: process.env.OMC_SKILL_CURATOR };
    process.env.OMC_HOME = home;
    process.env.OMC_SKILL_CURATOR = '1';
    try {
      registerSkillCuratorSession('sess-end', Date.now());

      await publishSessionEndBootstrap(bootstrapInput(dir, 'sess-end'));

      expect(readCuratorSessions().active).toEqual({});
    } finally {
      if (saved.OMC_HOME === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = saved.OMC_HOME;
      if (saved.OMC_SKILL_CURATOR === undefined) delete process.env.OMC_SKILL_CURATOR;
      else process.env.OMC_SKILL_CURATOR = saved.OMC_SKILL_CURATOR;
    }
  });

  it('keeps the summary when the local cleanup throws on the null-manifest path', async () => {
    const dir = tempDir();
    vi.mocked(prepareSessionEndManifest).mockReturnValueOnce(null as never);
    vi.mocked(runForegroundSessionEndCleanup).mockRejectedValueOnce(new Error('cleanup killed'));

    await expect(publishSessionEndBootstrap(bootstrapInput(dir, 'sess-f'))).resolves.toEqual({ continue: true });

    expect(runForegroundSessionEndCleanup).toHaveBeenCalledWith(dir, 'sess-f', false);
    expect(JSON.parse(readFileSync(join(dir, '.omc', 'sessions', 'sess-f.json'), 'utf8'))).toMatchObject({ session_id: 'sess-f' });
  });
});
