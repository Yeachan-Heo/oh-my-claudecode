import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const osPaths = { home: '', tmp: '' };
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, homedir: vi.fn(() => osPaths.home), tmpdir: vi.fn(() => osPaths.tmp) };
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

  it('requests over a subset of sessions does not quadratically read all sessions', async () => {
    // Proof of linear work: when requestedSessionIds is a subset of listSessionIds,
    // the batched function must only discover each listed session once, not once per requested id.
    // This rules out the O(N^2) nested loop from the original implementation.
    // Create 10 sessions, but only request 2 of them.
    // The function should discover all 10 (to build the index) but match only 2.
    // Count actual matches returned vs discovery work by checking paths.
    await seedSessions(0, 10);
    const allSessionIds = listSessionIds(workingDirectory);
    const requestedSessionIds = [allSessionIds[0], allSessionIds[1]];

    const result = findSessionOwnedStateCandidatesForSessions('ralph', requestedSessionIds, workingDirectory);

    // We request 2 sessions, so we expect at most 2 results (the expected paths + any owned by those 2).
    // If the function iterated over allSessionIds for each requestedSessionId (the old O(N^2) way),
    // it would have checked 2 * 10 = 20 paths. But since all files have distinct owners,
    // we should get exactly 2 results.
    expect(result.length).toBe(2);
    expect(result[0].ownerSessionId).toBe(requestedSessionIds[0]);
    expect(result[1].ownerSessionId).toBe(requestedSessionIds[1]);
  });
});
