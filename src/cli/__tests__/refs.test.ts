import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordWorkRef, recordWorktreeRef } from '../../../scripts/lib/work-refs.mjs';
import { refsCommand } from '../commands/refs.js';

let home: string;
let savedOmcHome: string | undefined;
let savedPath: string | undefined;
let savedSessionPr: string | undefined;
const peers: ChildProcess[] = [];

/** The pid of a process that stays up for the test run. A session is live only while its host pid is. */
function livePid(): number {
  const peer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  peers.push(peer);
  return peer.pid as number;
}

/** Runs `run` and returns its exit code with the lines it printed with console.log. */
function capture(run: () => number): { code: number; out: string[] } {
  const out: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  });
  try {
    return { code: run(), out };
  } finally {
    spy.mockRestore();
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'omc-refs-'));
  savedOmcHome = process.env.OMC_HOME;
  savedPath = process.env.PATH;
  savedSessionPr = process.env.OMC_SESSION_PR;
  process.env.OMC_HOME = home;
  // No git and no claude on PATH: the folder names the repository and the session names are not read.
  process.env.PATH = join(home, 'empty-bin');
  mkdirSync(join(home, 'empty-bin'));
  delete process.env.OMC_SESSION_PR;
});

afterEach(() => {
  for (const peer of peers.splice(0)) peer.kill();
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedSessionPr === undefined) delete process.env.OMC_SESSION_PR;
  else process.env.OMC_SESSION_PR = savedSessionPr;
  rmSync(home, { recursive: true, force: true });
});

describe('omc refs', () => {
  it('shows the teleported worktree of a number with from teleport', () => {
    const repoDir = join(home, 'shop');
    const worktree = join(home, 'Workspace', 'omc-worktrees', 'pr', 'shop-45');
    mkdirSync(repoDir);
    mkdirSync(worktree, { recursive: true });
    recordWorktreeRef({ cwd: worktree, number: 45, repo: 'shop' });

    const { code, out } = capture(() => refsCommand('45', { cwd: repoDir }));

    expect(code).toBe(0);
    expect(out).toEqual([
      '#45  shop',
      `  ${'no session'.padEnd(10)}  ${worktree}  (from teleport)`,
    ]);
  });

  it('lists a live session with its directory first, then a session that only mentions the number', () => {
    const repoDir = join(home, 'shop');
    const workDir = join(home, 'shop-2');
    mkdirSync(repoDir);
    mkdirSync(workDir);
    recordWorkRef({
      sessionId: 'checkout-fix',
      cwd: workDir,
      pid: livePid(),
      ref: { number: 45, repo: 'shop', intent: 'work', source: 'prompt' },
    });
    recordWorkRef({
      sessionId: 'docs-chat',
      cwd: repoDir,
      pid: livePid(),
      ref: { number: 45, repo: 'shop', intent: 'mention', source: 'prompt' },
    });

    const { code, out } = capture(() => refsCommand('45', { cwd: repoDir }));

    expect(code).toBe(0);
    expect(out[0]).toBe('#45  shop');
    expect(out[1]).toMatch(/^ {2}live {6} {2}checkout-fix {2}/);
    expect(out[1]).toContain(workDir);
    expect(out[1]).toContain('(from the prompt)');
    expect(out[2]).toMatch(/^ {2}live {6} {2}docs-chat {2}/);
    expect(out[2]).toContain(repoDir);
    expect(out[2]).toContain('(only mentioned)');
    expect(out).toHaveLength(3);
  });

  it('says that nobody works on a number that no record holds, with exit code 0', () => {
    const repoDir = join(home, 'shop');
    mkdirSync(repoDir);

    const { code, out } = capture(() => refsCommand('999', { cwd: repoDir }));

    expect(code).toBe(0);
    expect(out).toEqual(['Nobody is working on #999.']);
  });
});
