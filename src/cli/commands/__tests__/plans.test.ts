import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { plansCommand, plansCommandEnabled } from '../plans.js';

let cwd: string;
let originalCwd: string;
let originalExitCode: typeof process.exitCode;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;

function captureConsole() {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  });
  const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  });
  return { out, err, restore: () => { log.mockRestore(); error.mockRestore(); } };
}

async function run(args: string[]): Promise<void> {
  await plansCommand().parseAsync(args, { from: 'user' });
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-plans-cli-'));
  originalCwd = process.cwd();
  originalExitCode = process.exitCode;
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  process.exitCode = undefined;
  process.chdir(cwd);
  await mkdir(join(cwd, '.omc/plans'), { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  await writeFile(join(cwd, '.omc/plans/a.md'), '- [x] x\n- [ ] y\n');
  await utimes(join(cwd, '.omc/plans/a.md'), now - 100, now - 100);
  await writeFile(join(cwd, '.omc/plans/b.md'), '- [x] z\n');
  await utimes(join(cwd, '.omc/plans/b.md'), now, now);
  await writeFile(
    join(cwd, '.omc/boulder.json'),
    JSON.stringify({ active_plan: join(cwd, '.omc/plans/a.md'), started_at: '', session_ids: [], plan_name: 'a', active: true, updatedAt: '' }),
  );
});

afterEach(async () => {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

describe('plansCommandEnabled', () => {
  it('is off unless OMC_PLANS is 1', () => {
    expect(plansCommandEnabled({})).toBe(false);
    expect(plansCommandEnabled({ OMC_PLANS: '0' })).toBe(false);
    expect(plansCommandEnabled({ OMC_PLANS: '1' })).toBe(true);
  });
});

describe('omc plans', () => {
  it('list --json prints the inventory as one JSON line', async () => {
    const captured = captureConsole();
    try {
      await run(['list', '--json']);
    } finally {
      captured.restore();
    }

    expect(captured.out).toHaveLength(1);
    const inventory = JSON.parse(captured.out[0]!) as { schema_version: number; candidates: Array<{ id: string; pinned: boolean }> };
    expect(inventory.schema_version).toBe(1);
    expect(inventory.candidates.map((candidate) => candidate.id)).toEqual(['b', 'a']);
    expect(inventory.candidates.find((candidate) => candidate.id === 'a')?.pinned).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('list rejects a limit of 0 with exit code 1', async () => {
    const captured = captureConsole();
    try {
      await run(['list', '--limit', '0']);
    } finally {
      captured.restore();
    }

    expect(process.exitCode).toBe(1);
    expect(captured.err.join('\n')).toMatch(/limit/);
  });

  it('archive of the pinned plan exits 1 and moves nothing', async () => {
    const captured = captureConsole();
    try {
      await run(['archive', 'a', '--yes']);
    } finally {
      captured.restore();
    }

    expect(process.exitCode).toBe(1);
    expect(captured.err.join('\n')).toMatch(/pinned/);
    await expect(access(join(cwd, '.omc/plans/a.md'))).resolves.toBeUndefined();
  });

  it('archive without --yes only previews the move', async () => {
    const captured = captureConsole();
    try {
      await run(['archive', 'b']);
    } finally {
      captured.restore();
    }

    expect(process.exitCode).toBeUndefined();
    expect(captured.out.join('\n')).toMatch(/would move/);
    await expect(access(join(cwd, '.omc/plans/b.md'))).resolves.toBeUndefined();
  });

  it('archive --yes moves the plan and list --archived shows it', async () => {
    const captured = captureConsole();
    try {
      await run(['archive', 'b', '--yes']);
      captured.out.length = 0;
      await run(['list', '--archived', '--json']);
    } finally {
      captured.restore();
    }

    await expect(access(join(cwd, '.omc/plans/.archive/b.md'))).resolves.toBeUndefined();
    const inventory = JSON.parse(captured.out[0]!) as { candidates: Array<{ id: string }> };
    expect(inventory.candidates.map((candidate) => candidate.id)).toEqual(['b']);
  });

  it('restore previews first, then with --yes moves an archived plan back', async () => {
    await run(['archive', 'b', '--yes']);
    const captured = captureConsole();
    try {
      await run(['restore', 'b']);
    } finally {
      captured.restore();
    }

    expect(process.exitCode).toBeUndefined();
    expect(captured.out.join('\n')).toMatch(/would move .*\.archive[\\/]b\.md -> .*plans[\\/]b\.md \(pass --yes to restore\)/);
    await expect(access(join(cwd, '.omc/plans/.archive/b.md'))).resolves.toBeUndefined();
    await expect(access(join(cwd, '.omc/plans/b.md'))).rejects.toThrow();

    const done = captureConsole();
    try {
      await run(['restore', 'b', '--yes']);
    } finally {
      done.restore();
    }

    expect(done.out.join('\n')).toMatch(/^restored b: /m);
    await expect(access(join(cwd, '.omc/plans/b.md'))).resolves.toBeUndefined();
    await expect(access(join(cwd, '.omc/plans/.archive/b.md'))).rejects.toThrow();
  });

  it('list without --json prints a page and the next offset when plans remain', async () => {
    const first = captureConsole();
    try {
      await run(['list', '--limit', '1']);
    } finally {
      first.restore();
    }

    expect(first.out).toHaveLength(2);
    expect(first.out[0]).toMatch(/^b\s+planner\s+complete\s/);
    expect(first.out[1]).toBe('more plans: rerun with --offset 1');

    const second = captureConsole();
    try {
      await run(['list', '--limit', '1', '--offset', '1']);
    } finally {
      second.restore();
    }

    expect(second.out).toHaveLength(1);
    expect(second.out[0]).toMatch(/^a\s+planner\s+open\s/);
  });

  it('finds the plans of the git repository from a subdirectory', async () => {
    execFileSync('git', ['init', '-q'], { cwd });
    const sub = join(cwd, 'src/deep');
    await mkdir(sub, { recursive: true });
    process.chdir(sub);
    const captured = captureConsole();
    try {
      await run(['list', '--json']);
    } finally {
      captured.restore();
    }

    const inventory = JSON.parse(captured.out[0]!) as { candidates: Array<{ id: string; pinned: boolean }> };
    expect(inventory.candidates.map((candidate) => candidate.id)).toEqual(['b', 'a']);
    expect(inventory.candidates.find((candidate) => candidate.id === 'a')?.pinned).toBe(true);
  });

  it('handoff prints the assignment block for a known plan', async () => {
    const captured = captureConsole();
    try {
      await run(['handoff', 'b']);
    } finally {
      captured.restore();
    }

    expect(process.exitCode).toBeUndefined();
    expect(captured.out.join('\n')).toContain('Assigned plan: b (planner)');
  });

  it('handoff for an unknown plan exits 1', async () => {
    const captured = captureConsole();
    try {
      await run(['handoff', 'missing']);
    } finally {
      captured.restore();
    }

    expect(process.exitCode).toBe(1);
    expect(captured.err.join('\n')).toMatch(/Unknown plan/);
  });
});
