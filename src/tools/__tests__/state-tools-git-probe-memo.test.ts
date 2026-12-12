import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const osPaths = { home: '', tmp: '' };
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, homedir: vi.fn(() => osPaths.home), tmpdir: vi.fn(() => osPaths.tmp) };
});

// Counts reads of ralph state files (mode-state-io reads them through 'fs').
const stateReads = { count: 0 };
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const readFileSync = ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
    if (String(path).endsWith('ralph-state.json')) stateReads.count++;
    return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

const suiteParent = resolve(process.env.HOME || '/Users');
const suiteRoot = mkdtempSync(join(suiteParent, 'omc-probe-memo-'));
osPaths.home = join(suiteRoot, 'home');
osPaths.tmp = join(suiteRoot, 'tmp');
mkdirSync(osPaths.home, { recursive: true });
mkdirSync(osPaths.tmp, { recursive: true });

import { stateClearTool, stateGetStatusTool, stateListActiveTool, stateWriteTool } from '../state-tools.js';
import { clearWorktreeCache, getOmcRoot, listSessionIds, setGitShowToplevelProbeForTests } from '../../lib/worktree-paths.js';
import { findSessionOwnedStateCandidates, findSessionOwnedStateCandidatesForSessions } from '../../lib/mode-state-io.js';

function notARepository(): Error & { status: number; stderr: string } {
  const err = new Error('Command failed: git rev-parse --show-toplevel') as Error & { status: number; stderr: string };
  err.status = 128;
  err.stderr = 'fatal: not a git repository (or any of the parent directories): .git\n';
  return err;
}

let workingDirectory: string;
let probeCalls = 0;
const previousCwd = process.cwd();
const previousStateDir = process.env.OMC_STATE_DIR;

beforeEach(() => {
  workingDirectory = join(suiteRoot, `work-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(workingDirectory, { recursive: true });
  process.chdir(workingDirectory);
  process.env.OMC_STATE_DIR = join(workingDirectory, 'central');
  clearWorktreeCache();
  probeCalls = 0;
  setGitShowToplevelProbeForTests(() => {
    probeCalls++;
    throw notARepository();
  });
});

afterEach(() => {
  setGitShowToplevelProbeForTests(undefined);
  process.chdir(previousCwd);
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  clearWorktreeCache();
});

afterAll(() => rmSync(suiteRoot, { recursive: true, force: true }));

async function seedSessions(from: number, to: number): Promise<void> {
  for (let i = from; i < to; i++) {
    const result = await stateWriteTool.handler({ mode: 'ralph', session_id: `memo-${i}`, active: i % 2 === 0, workingDirectory });
    expect(result.isError).toBeUndefined();
  }
}

async function probesFor(run: () => Promise<{ content: Array<{ text: string }> }>): Promise<{ calls: number; text: string }> {
  probeCalls = 0;
  const result = await run();
  return { calls: probeCalls, text: result.content[0].text };
}

describe('aggregate state reads in a non-git working directory', () => {
  // Invariant: one aggregate read probes git a fixed number of times, independent of the session count.
  it('state_list_active spawns the git probe a fixed number of times, not once per session', async () => {
    await seedSessions(0, 2);
    const small = await probesFor(() => stateListActiveTool.handler({ all: true, workingDirectory }));
    await seedSessions(2, 12);
    const large = await probesFor(() => stateListActiveTool.handler({ all: true, workingDirectory }));

    expect(large.text).toContain('memo-10');
    expect(large.text).not.toContain('memo-11');
    expect(large.calls).toBe(small.calls);
  });

  it('state_get_status spawns the git probe a fixed number of times, not once per session', async () => {
    await seedSessions(0, 2);
    const small = await probesFor(() => stateGetStatusTool.handler({ mode: 'ralph', workingDirectory }));
    const smallAll = await probesFor(() => stateGetStatusTool.handler({ workingDirectory }));
    await seedSessions(2, 12);
    const large = await probesFor(() => stateGetStatusTool.handler({ mode: 'ralph', workingDirectory }));
    const largeAll = await probesFor(() => stateGetStatusTool.handler({ workingDirectory }));

    expect(large.text).toContain('memo-10');
    expect(large.calls).toBe(small.calls);
    expect(largeAll.calls).toBe(smallAll.calls);
  });

  it('does not reuse probe results across calls', async () => {
    await seedSessions(0, 1);
    const first = await probesFor(() => stateListActiveTool.handler({ all: true, workingDirectory }));
    const second = await probesFor(() => stateListActiveTool.handler({ all: true, workingDirectory }));

    expect(first.calls).toBeGreaterThan(0);
    expect(second.calls).toBe(first.calls);
  });
});

describe('state_clear in a non-git working directory', () => {
  // Invariant: one clear probes git a fixed number of times, independent of the session count.
  // Before the scope, the broad branch probed once per session x session (findSessionOwnedStateCandidates per session).
  it('broad clear (no session_id) spawns the git probe a fixed number of times, not once per session pair', async () => {
    await seedSessions(0, 2);
    const small = await probesFor(() => stateClearTool.handler({ mode: 'ralph', workingDirectory }));
    await seedSessions(0, 12);
    const large = await probesFor(() => stateClearTool.handler({ mode: 'ralph', workingDirectory }));

    expect(large.text).toContain('Cleared state for mode: ralph');
    expect(large.calls).toBe(small.calls);
    const sessionsDir = join(getOmcRoot(workingDirectory), 'state', 'sessions');
    for (let i = 0; i < 12; i++) {
      expect(existsSync(join(sessionsDir, `memo-${i}`, 'ralph-state.json'))).toBe(false);
    }
  });

  it('session clear spawns the git probe a fixed number of times, not once per session', async () => {
    await seedSessions(0, 2);
    const small = await probesFor(() => stateClearTool.handler({ mode: 'ralph', session_id: 'memo-0', workingDirectory }));
    await seedSessions(0, 12);
    const large = await probesFor(() => stateClearTool.handler({ mode: 'ralph', session_id: 'memo-0', workingDirectory }));

    expect(large.text).toContain('memo-0');
    expect(large.calls).toBe(small.calls);
  });

  it('broad clear reads session state files a number of times linear in the session count (#5213)', async () => {
    const readsFor = async (total: number): Promise<number> => {
      await seedSessions(0, total);
      stateReads.count = 0;
      const result = await stateClearTool.handler({ mode: 'ralph', workingDirectory });
      expect(result.content[0].text).toContain('Cleared state for mode: ralph');
      return stateReads.count;
    };
    const at4 = await readsFor(4);
    const at8 = await readsFor(8);
    const at12 = await readsFor(12);
    // Linear work adds the same number of reads for each extra 4 sessions; the per-session
    // flatMap (N x N) adds more each time (44, 116, 220 reads at 4, 8, 12 sessions).
    expect(at12 - at8).toBe(at8 - at4);
    expect(at12).toBeLessThan(at4 * 3);
  });

  it('does not reuse probe results across clear calls', async () => {
    await seedSessions(0, 1);
    const first = await probesFor(() => stateClearTool.handler({ mode: 'ralph', workingDirectory }));
    await seedSessions(0, 1);
    const second = await probesFor(() => stateClearTool.handler({ mode: 'ralph', workingDirectory }));

    expect(first.calls).toBeGreaterThan(0);
    expect(second.calls).toBe(first.calls);
  });
});

describe('findSessionOwnedStateCandidatesForSessions', () => {
  // The broad clear used listSessionIds(root).flatMap(findSessionOwnedStateCandidates), which re-reads
  // every session file once per session. The batched form must return the same candidates in the same order.
  it('matches the per-session flatMap, including state stranded under another session directory', async () => {
    await seedSessions(0, 6);
    const sessionsDir = join(getOmcRoot(workingDirectory), 'state', 'sessions');
    mkdirSync(join(sessionsDir, 'stranded-x'), { recursive: true });
    copyFileSync(join(sessionsDir, 'memo-3', 'ralph-state.json'), join(sessionsDir, 'stranded-x', 'ralph-state.json'));
    mkdirSync(join(sessionsDir, 'empty-y'), { recursive: true });

    const sessionIds = listSessionIds(workingDirectory);
    const perSession = sessionIds.flatMap((sid) => findSessionOwnedStateCandidates('ralph', sid, workingDirectory));
    const batched = findSessionOwnedStateCandidatesForSessions('ralph', sessionIds, workingDirectory);

    expect(batched.map((c) => c.path)).toEqual(perSession.map((c) => c.path));
    expect(batched.map((c) => c.snapshot)).toEqual(perSession.map((c) => c.snapshot));
    expect(batched.map((c) => c.path)).toContain(join(sessionsDir, 'stranded-x', 'ralph-state.json'));
  });

  it('reads each session state file once, whatever the number of requested sessions (#5213)', async () => {
    for (const total of [4, 12]) {
      await seedSessions(0, total);
      const sessionIds = listSessionIds(workingDirectory);
      expect(sessionIds.length).toBe(total);
      stateReads.count = 0;
      const batched = findSessionOwnedStateCandidatesForSessions('ralph', sessionIds, workingDirectory);
      expect(batched.map((c) => c.ownerSessionId)).toEqual(sessionIds);
      expect(stateReads.count, `${total} sessions`).toBe(total);
    }
  });
});
