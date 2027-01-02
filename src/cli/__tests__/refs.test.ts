import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGlobalOmcStatePath } from '../../../scripts/lib/global-state-root.mjs';
import { readClaudeAgents } from '../../../scripts/lib/jev-pool.mjs';
import { recordWorkRef, recordWorktreeRef, worktreeRefsOf } from '../../../scripts/lib/work-refs.mjs';
import { refsCommand } from '../commands/refs.js';

vi.mock('../../../scripts/lib/jev-pool.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../scripts/lib/jev-pool.mjs')>();
  return { ...actual, readClaudeAgents: vi.fn(actual.readClaudeAgents) };
});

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
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-refs-')));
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
    recordWorktreeRef({ cwd: worktree, number: 45, repo: repoDir });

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
      ref: { number: 45, repo: repoDir, intent: 'work', source: 'prompt' },
    });
    recordWorkRef({
      sessionId: 'docs-chat',
      cwd: repoDir,
      pid: livePid(),
      ref: { number: 45, repo: repoDir, intent: 'mention', source: 'prompt' },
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

  it('keeps two projects of one name and no origin apart, and shows a number only for its own project', () => {
    const first = join(home, 'first', 'shop');
    const second = join(home, 'second', 'shop');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    recordWorkRef({
      sessionId: 'sess-first',
      cwd: first,
      pid: livePid(),
      ref: { number: 45, repo: null, intent: 'work', source: 'prompt' },
    });

    const fromFirst = capture(() => refsCommand('45', { cwd: first }));
    expect(fromFirst.code).toBe(0);
    expect(fromFirst.out).toHaveLength(2);
    expect(fromFirst.out[0]).toBe('#45  shop');
    expect(fromFirst.out[1]).toContain('sess-first');
    expect(fromFirst.out[1]).toContain(first);

    const fromSecond = capture(() => refsCommand('45', { cwd: second }));
    expect(fromSecond.code).toBe(0);
    expect(fromSecond.out).toEqual(['Nobody is working on #45.']);
  });

  it('shows the full path in the header only when two projects of one name are listed', () => {
    const first = join(home, 'first', 'shop');
    const second = join(home, 'second', 'shop');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    recordWorkRef({
      sessionId: 'sess-first',
      cwd: first,
      pid: livePid(),
      ref: { number: 45, repo: null, intent: 'work', source: 'prompt' },
    });
    recordWorkRef({
      sessionId: 'sess-second',
      cwd: second,
      pid: livePid(),
      ref: { number: 45, repo: null, intent: 'work', source: 'prompt' },
    });

    const { code, out } = capture(() => refsCommand('45', { all: true, cwd: first }));

    expect(code).toBe(0);
    expect(out).toHaveLength(4);
    const headerOf = (session: string) => out[out.findIndex((line) => line.includes(session)) - 1];
    expect(headerOf('sess-first')).toBe(`#45  ${first}`);
    expect(headerOf('sess-second')).toBe(`#45  ${second}`);
  });

  it('writes the control characters of a session name as escapes in the text output', () => {
    const repoDir = join(home, 'shop');
    mkdirSync(repoDir);
    recordWorkRef({
      sessionId: 'checkout-fix',
      cwd: repoDir,
      pid: livePid(),
      ref: { number: 45, repo: repoDir, intent: 'work', source: 'prompt' },
    });
    vi.mocked(readClaudeAgents).mockReturnValueOnce({
      agents: [{ sessionId: 'checkout-fix', name: 'fix\x1b[2Jnow' }],
    } as ReturnType<typeof readClaudeAgents>);

    const { code, out } = capture(() => refsCommand('45', { cwd: repoDir }));

    expect(code).toBe(0);
    expect(out[1]).toContain('fix\\x1b[2Jnow');
    expect(out.join('\n')).not.toContain('\x1b');
  });
});

describe('work-refs records of a teleported worktree', () => {
  it('reads the record of the checkout root above a directory inside the worktree', () => {
    const worktree = join(home, 'Workspace', 'shop-45');
    mkdirSync(join(worktree, 'src', 'deep'), { recursive: true });
    writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere\n');
    recordWorktreeRef({ cwd: worktree, number: 45, repo: 'shop' });

    expect(worktreeRefsOf(join(worktree, 'src', 'deep'))).toEqual([
      { number: 45, repo: 'shop', intent: 'work', source: 'teleport' },
    ]);
  });

  it('reads no record from a checkout that has none', () => {
    const worktree = join(home, 'Workspace', 'shop-46');
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere\n');

    expect(worktreeRefsOf(worktree)).toEqual([]);
  });

  it('keeps a record whose parent directory is missing, and removes one whose parent exists', () => {
    const recordFiles = () => readdirSync(getGlobalOmcStatePath('work-refs')).filter((name) => name.endsWith('.json')).length;
    recordWorktreeRef({ cwd: join(home, 'unmounted', 'shop-1'), number: 1, repo: 'shop' });
    expect(recordFiles()).toBe(1);

    const present = join(home, 'present');
    mkdirSync(present);
    // The directory is gone while its parent exists: the write that follows removes this record at once.
    recordWorktreeRef({ cwd: join(present, 'shop-2'), number: 2, repo: 'shop' });
    expect(recordFiles()).toBe(1);
  });
});
