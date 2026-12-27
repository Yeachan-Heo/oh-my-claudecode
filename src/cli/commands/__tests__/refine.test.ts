import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refineCommand, renderRefineStatus } from '../refine.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { beginPair, initRun, runStatus } from '../../../refine/ledger.js';

let root: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-cli-'));
  const candidate = join(root, 'plan.md');
  writeFileSync(candidate, '# Plan\n');
  runDir = initRun({
    runsRoot: join(root, '.omc', 'refine'),
    target: candidate,
    profile: 'plan',
    now: new Date('2026-12-18T10:00:00.000Z'),
  }).dir;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('omc refine status', () => {
  it('prints the limits and the absolute deadline as JSON', () => {
    beginPair(runDir, 'p1', new Date('2026-12-18T10:00:00.000Z'));
    const parsed = JSON.parse(renderRefineStatus(runStatus(runDir, new Date('2026-12-18T10:05:00.000Z')), { json: true }));
    expect(parsed.deadline).toBe('2026-12-18T10:30:00.000Z');
    expect(parsed.maxCalls).toBe(14);
    expect(parsed.callsRemaining).toBe(12);
  });

  it('prints the same deadline in text mode', () => {
    const text = renderRefineStatus(runStatus(runDir, new Date('2026-12-18T10:05:00.000Z')), { json: false });
    expect(text).toContain('2026-12-18T10:30:00.000Z');
  });
});

describe('omc refine from a git subdirectory', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearWorktreeCache();
  });

  it('reads the run of the repository root', async () => {
    const repo = realpathSync(root);
    const subdir = join(repo, 'src', 'feature');
    mkdirSync(subdir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
    vi.stubEnv('OMC_STATE_DIR', '');
    clearWorktreeCache();
    vi.spyOn(process, 'cwd').mockReturnValue(subdir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const program = new Command();
    refineCommand(program);
    await program.parseAsync(['refine', 'status', basename(runDir)], { from: 'user' });

    const printed = [...log.mock.calls, ...write.mock.calls].map((call) => String(call[0])).join('\n');
    expect(error).not.toHaveBeenCalled();
    expect(printed).toContain(`run ${basename(runDir)}`);
  });
});
