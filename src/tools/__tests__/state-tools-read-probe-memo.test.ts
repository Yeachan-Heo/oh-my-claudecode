import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const osPaths = { home: '', tmp: '' };
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, homedir: vi.fn(() => osPaths.home), tmpdir: vi.fn(() => osPaths.tmp) };
});

const { homedir: actualHomedir } = await vi.importActual<typeof import('node:os')>('node:os');
const suiteRoot = mkdtempSync(join(resolve(actualHomedir()), 'omc-read-probe-memo-'));
// Stop workspace-marker discovery before it can reach the host's home.
osPaths.home = suiteRoot;
osPaths.tmp = join(suiteRoot, 'tmp');
mkdirSync(osPaths.tmp, { recursive: true });

import { stateReadTool } from '../state-tools.js';
import { clearWorktreeCache, setGitShowToplevelProbeForTests } from '../../lib/worktree-paths.js';

function notARepository(): Error & { status: number; stderr: string } {
  const err = new Error('Command failed: git rev-parse --show-toplevel') as Error & { status: number; stderr: string };
  err.status = 128;
  err.stderr = 'fatal: not a git repository (or any of the parent directories): .git\n';
  return err;
}

let workingDirectory: string;
let probeCalls = 0;
let probeError: Error;
const previousCwd = process.cwd();
const previousStateDir = process.env.OMC_STATE_DIR;

beforeEach(() => {
  workingDirectory = join(suiteRoot, `work-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(workingDirectory, { recursive: true });
  process.chdir(workingDirectory);
  process.env.OMC_STATE_DIR = join(workingDirectory, 'central');
  clearWorktreeCache();
  probeCalls = 0;
  probeError = notARepository();
  setGitShowToplevelProbeForTests(() => {
    probeCalls++;
    throw probeError;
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

// Seed the canonical non-git layout without running state_write or its locks.
function seedSessions(from: number, to: number): void {
  for (let i = from; i < to; i++) {
    const sessionId = `memo-${i}`;
    const sessionDir = join(workingDirectory, 'central', 'non-git', 'state', 'sessions', sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'ralph-state.json'), JSON.stringify({ active: i % 2 === 0, _meta: { sessionId } }));
  }
}

async function probesFor(run: () => Promise<{ content: Array<{ text: string }> }>): Promise<{ calls: number; text: string }> {
  probeCalls = 0;
  const result = await run();
  return { calls: probeCalls, text: result.content[0].text };
}

describe('state_read in a non-git working directory', () => {
  // The base probes again for each existence check and each matching file read.
  // Keep the probe count independent of how many sessions have matching files.
  it('aggregate read (no session_id) spawns the git probe a fixed number of times, not once per session', async () => {
    seedSessions(0, 2);
    const small = await probesFor(() => stateReadTool.handler({ mode: 'ralph', workingDirectory }));
    seedSessions(2, 12);
    const large = await probesFor(() => stateReadTool.handler({ mode: 'ralph', workingDirectory }));

    expect(small.text).toContain('### Active Sessions (2)');
    expect(large.text).toContain('### Active Sessions (12)');
    expect(small.text).toContain('"sessionId": "memo-1"');
    expect(small.text).not.toContain('"sessionId": "memo-11"');
    expect(large.text).toContain('"sessionId": "memo-1"');
    expect(large.text).toContain('"sessionId": "memo-11"');
    expect(large.text).not.toContain('Error reading state file');
    expect(small.calls).toBeGreaterThan(0);
    expect(large.calls).toBe(small.calls);
    expect(small.calls).toBeLessThanOrEqual(3);
  });

  it('session read spawns the git probe a fixed number of times, not once per session', async () => {
    seedSessions(0, 2);
    const small = await probesFor(() => stateReadTool.handler({ mode: 'ralph', session_id: 'memo-1', workingDirectory }));
    seedSessions(2, 12);
    const large = await probesFor(() => stateReadTool.handler({ mode: 'ralph', session_id: 'memo-1', workingDirectory }));

    // Match the returned state, not session-like strings in the absolute path.
    expect(small.text).toContain('"sessionId": "memo-1"');
    expect(large.text).toContain('"sessionId": "memo-1"');
    expect(large.text).not.toContain('"sessionId": "memo-11"');
    expect(large.text).not.toContain('### Active Sessions');
    expect(small.calls).toBeGreaterThan(0);
    expect(large.calls).toBe(small.calls);
  });

  it('rejects an explicit working directory outside the non-git cwd', async () => {
    seedSessions(0, 1);
    const result = await stateReadTool.handler({ mode: 'ralph', workingDirectory: suiteRoot });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('outside the trusted worktree root');
    expect(result.content[0].text).not.toContain('**Session: memo-0**');
    expect(result.content[0].text).not.toContain('"sessionId": "memo-0"');
  });

  it.each([false, true])('validates the explicit in-root child with its own probe (failure: %s)', async (failChildProbe) => {
    seedSessions(0, 1);
    const child = join(workingDirectory, 'child');
    mkdirSync(child);
    setGitShowToplevelProbeForTests((cwd) => {
      if (cwd === child && failChildProbe) throw new Error('simulated child-only git probe failure');
      throw notARepository();
    });

    const result = await stateReadTool.handler({ mode: 'ralph', workingDirectory: child });
    if (failChildProbe) {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('git probe failed and was not used');
      expect(result.content[0].text).not.toContain('"sessionId": "memo-0"');
    } else {
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('"sessionId": "memo-0"');
    }
  });

  it('fails closed on a fresh git probe error and recovers on the next call', async () => {
    seedSessions(0, 1);
    const args = { mode: 'ralph', workingDirectory } as const;
    const first = await stateReadTool.handler(args);
    expect(first.isError).toBeUndefined();
    expect(first.content[0].text).toContain('**Session: memo-0**');

    probeError = new Error('simulated git probe failure');
    const failed = await stateReadTool.handler(args);
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toContain('git probe failed and was not used');
    expect(failed.content[0].text).not.toContain('**Session: memo-0**');
    expect(failed.content[0].text).not.toContain('"sessionId": "memo-0"');

    probeError = notARepository();
    const recovered = await stateReadTool.handler(args);
    expect(recovered).toEqual(first);
  });
});
