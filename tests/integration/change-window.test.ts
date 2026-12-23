import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  changeWindowAdvisory,
  changeWindowNow,
  formatInstant,
  hookCommand,
  introducesCommit,
  isBlocked,
  nextEligibleAt,
  normalizeConfig,
  parseWindowSpec,
  repoRoot,
  verifyChangeWindow,
} from '../../scripts/lib/change-window.mjs';
import {
  changeWindowInstall,
  changeWindowList,
  changeWindowReconcile,
  changeWindowRecord,
  changeWindowResolve,
  changeWindowStatus,
  changeWindowUninstall,
  changeWindowVerify,
} from '../../src/cli/commands/change-window.js';

const LEDGER = join('.omc', 'change-window', 'ledger.jsonl');
const LOCATOR = join('.git', 'omc-change-window', 'locator.json');

// Wednesday 2026-12-16 13:00 in Asia/Shanghai is inside the window `mon-fri 10:00-21:00`; the window ends at 21:00 there.
const INSIDE = '2026-12-16T05:00:00Z';
const AFTER = '2026-12-16T14:00:00Z';

const dirs: string[] = [];
// The repositories and worktrees that carry the test clock: setNow writes the same instant into each of them.
let clockRoots: string[] = [];

beforeEach(() => {
  clockRoots = [];
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// The window reads this file only under NODE_ENV=test, so no environment variable reaches the git hooks.
function setNow(iso: string): void {
  for (const root of clockRoots) {
    mkdirSync(join(root, '.omc', 'change-window'), { recursive: true });
    writeFileSync(join(root, '.omc', 'change-window', 'clock'), iso);
  }
}

// The global and system git config of the machine is not part of the test: a core.hooksPath or a hook template there would
// change what the window sees as the previous hook.
function isolatedGitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: isolatedGitEnv() });
}

function gitResult(cwd: string, args: string[], input?: string) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', input, env: isolatedGitEnv() });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-change-window-'));
  dirs.push(dir);
  clockRoots.push(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'owner@example.test']);
  git(dir, ['config', 'user.name', 'Owner']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function writeExecutable(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function stageFile(repo: string, name: string): void {
  writeFileSync(join(repo, name), name);
  git(repo, ['add', name]);
}

function ledgerEntries(repo: string): Array<Record<string, string | null>> {
  const path = join(repo, LEDGER);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function pushesOf(repo: string): Array<{ ref: string; sha: string; remoteSha: string }> {
  return ledgerEntries(repo)[0].pushes as unknown as Array<{ ref: string; sha: string; remoteSha: string }>;
}

function captured() {
  const lines: string[] = [];
  return { lines, out: (line: string) => lines.push(line) };
}

const WEEKDAY_WINDOW = { windows: ['mon-fri 10:00-21:00'], tz: 'Asia/Shanghai', mode: 'hooks' as const };

describe('change window schedule', () => {
  const config = normalizeConfig({ tz: 'Asia/Shanghai', windows: [parseWindowSpec('mon-fri 10:00-21:00')], mode: 'hooks' });

  it('blocks from the inclusive start to the exclusive end, in the configured zone', () => {
    expect(isBlocked(Date.parse('2026-12-16T02:00:00Z'), config)).toBe(true); // Wed 10:00 Shanghai
    expect(isBlocked(Date.parse('2026-12-16T01:59:00Z'), config)).toBe(false); // Wed 09:59 Shanghai
    expect(isBlocked(Date.parse(INSIDE), config)).toBe(true); // Wed 13:00 Shanghai
    expect(isBlocked(Date.parse('2026-12-16T13:00:00Z'), config)).toBe(false); // Wed 21:00 Shanghai
  });

  it('is open on days outside the window', () => {
    expect(isBlocked(Date.parse('2026-12-19T05:00:00Z'), config)).toBe(false); // Sat 13:00 Shanghai
  });

  it('reports the end of the blocking window as the next eligible instant', () => {
    expect(formatInstant(nextEligibleAt(Date.parse(INSIDE), config))).toBe('2026-12-16T13:00:00Z');
    expect(formatInstant(nextEligibleAt(Date.parse(AFTER), config))).toBe('2026-12-16T14:00:00Z');
  });

  it('keeps an overnight window blocked until its end on the following day', () => {
    const night = normalizeConfig({ tz: 'UTC', windows: [parseWindowSpec('fri 22:00-06:00')], mode: 'hooks' });
    expect(isBlocked(Date.parse('2026-12-18T23:00:00Z'), night)).toBe(true); // Fri 23:00
    expect(isBlocked(Date.parse('2026-12-19T03:00:00Z'), night)).toBe(true); // Sat 03:00, started Friday
    expect(isBlocked(Date.parse('2026-12-19T07:00:00Z'), night)).toBe(false); // Sat 07:00
    expect(formatInstant(nextEligibleAt(Date.parse('2026-12-19T03:00:00Z'), night))).toBe('2026-12-19T06:00:00Z');
  });

  it('parses day ranges, lists and wrapping ranges in weekday order', () => {
    expect(parseWindowSpec('mon-fri 10:00-21:00')).toEqual({ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '10:00', to: '21:00' });
    expect(parseWindowSpec('sat,sun 00:00-24:00').days).toEqual(['sat', 'sun']);
    expect(parseWindowSpec('fri-mon 09:00-10:00').days).toEqual(['mon', 'fri', 'sat', 'sun']);
  });

  it('rejects an empty window, a malformed spec and an unknown zone', () => {
    expect(() => parseWindowSpec('mon 10:00-10:00')).toThrow();
    expect(() => parseWindowSpec('someday 10:00-11:00')).toThrow();
    expect(() => normalizeConfig({ tz: 'Not/AZone', windows: [parseWindowSpec('mon 10:00-11:00')], mode: 'hooks' })).toThrow();
  });
});

describe('change window install and uninstall', () => {
  it('keeps the user hooks path as the previous one after the repository moves', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    writeExecutable(join(repo, 'old', 'hooks', 'pre-commit'), '#!/bin/sh\necho ran >> hook-ran\n');
    git(repo, ['config', 'core.hooksPath', 'old/hooks']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    const moved = join(mkdtempSync(join(tmpdir(), 'omc-change-window-moved-')), 'moved');
    renameSync(repo, moved);
    dirs.push(dirname(moved));
    clockRoots = [moved];
    expect(changeWindowInstall({ cwd: moved, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(JSON.parse(readFileSync(join(moved, LOCATOR), 'utf8')).previousHooksDir).toBe('old/hooks');

    stageFile(moved, 'b.txt');
    setNow(AFTER);
    expect(gitResult(moved, ['commit', '-q', '-m', 'second']).status).toBe(0);
    expect(readFileSync(join(moved, 'hook-ran'), 'utf8')).toBe('ran\n');

    expect(changeWindowUninstall({ cwd: moved, out: captured().out })).toBe(0);
    expect(git(moved, ['config', '--get', 'core.hooksPath']).trim()).toBe('old/hooks');
  });

  it('installs again after the repository moves without core.hooksPath, and runs the hooks of its own .git/hooks', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    writeExecutable(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho ran >> hook-ran\n');
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    const moved = join(mkdtempSync(join(tmpdir(), 'omc-change-window-moved-')), 'moved');
    dirs.push(dirname(moved));
    renameSync(repo, moved);
    clockRoots = [moved];
    expect(changeWindowInstall({ cwd: moved, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(JSON.parse(readFileSync(join(moved, LOCATOR), 'utf8')).previousHooksDir).toBeNull();

    stageFile(moved, 'b.txt');
    setNow(AFTER);
    expect(gitResult(moved, ['commit', '-q', '-m', 'second']).status).toBe(0);
    expect(readFileSync(join(moved, 'hook-ran'), 'utf8')).toBe('ran\n');

    expect(changeWindowUninstall({ cwd: moved, out: captured().out })).toBe(0);
    expect(gitResult(moved, ['config', '--local', '--get', 'core.hooksPath']).status).toBe(1);
  });

  it('uninstall in a copied repository removes the window that the original listed for it', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    const copy = join(mkdtempSync(join(tmpdir(), 'omc-change-window-copy-')), 'copy');
    dirs.push(dirname(copy));
    cpSync(repo, copy, { recursive: true });
    expect(changeWindowInstall({ cwd: copy, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    expect(changeWindowUninstall({ cwd: copy, out: captured().out })).toBe(0);
    expect(gitResult(copy, ['config', '--local', '--get', 'core.hooksPath']).status).toBe(1);
    expect(git(repo, ['config', '--local', '--get', 'core.hooksPath']).trim()).toContain('omc-change-window');
  });

  it('uninstall in a copy that was never installed removes the copied wiring and says so', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    const copy = join(mkdtempSync(join(tmpdir(), 'omc-change-window-copy-')), 'copy');
    dirs.push(dirname(copy));
    cpSync(repo, copy, { recursive: true });
    const uninstall = captured();
    expect(changeWindowUninstall({ cwd: copy, out: uninstall.out })).toBe(0);
    expect(uninstall.lines).toEqual(['change window uninstalled; the previous git hook settings are restored']);
    expect(gitResult(copy, ['config', '--local', '--get', 'core.hooksPath']).status).toBe(1);
    expect(git(repo, ['config', '--local', '--get', 'core.hooksPath']).trim()).toContain('omc-change-window');
  });

  it('keeps a linked worktree whose git fails while its config exists, and uninstall in the moved repository names it', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    const side = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(dirname(side));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', side]);
    expect(changeWindowInstall({ cwd: side, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    // The repository moves before git worktree repair: the .git file of the worktree names the old common directory, so git fails in it.
    const moved = join(mkdtempSync(join(tmpdir(), 'omc-change-window-moved-')), 'moved');
    dirs.push(dirname(moved));
    renameSync(repo, moved);
    clockRoots = [moved];
    expect(changeWindowInstall({ cwd: moved, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(gitResult(side, ['rev-parse', '--git-common-dir']).status).not.toBe(0);

    const uninstall = captured();
    expect(changeWindowUninstall({ cwd: moved, out: uninstall.out })).toBe(0);
    expect(uninstall.lines.join('\n')).toContain(`it stays installed in ${realpathSync(side)}`);
    expect(uninstall.lines.join('\n')).toContain(join(realpathSync(side), '.omc', 'change-window.json'));
    expect(uninstall.lines.join('\n')).toContain('then run omc change-window uninstall again');
  });

  it('does not keep a window hooks path spelled relative with a trailing slash as the previous one', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    git(repo, ['config', 'core.hooksPath', '.git/omc-change-window/hooks/']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    const locator = JSON.parse(readFileSync(join(repo, LOCATOR), 'utf8'));
    expect(locator.hooksPath).toBeNull();
    expect(locator.previousHooksDir).toBeNull();

    expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);
    expect(gitResult(repo, ['config', '--local', '--get', 'core.hooksPath']).status).toBe(1);
  });

  it('runs a previous hook that calls the window wrapper once, without a loop', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    const own = join(repo, 'own-hooks');
    const wrapper = join(repo, '.git', 'omc-change-window', 'hooks', 'pre-commit');
    // The hook calls the wrapper once; a second run of the hook would write a second line.
    writeExecutable(join(own, 'pre-commit'), `#!/bin/sh\necho ran >> ran.log\nif [ ! -e nested ]; then\n  touch nested\n  "${wrapper}" "$@"\nfi\n`);
    git(repo, ['config', 'core.hooksPath', own]);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    stageFile(repo, 'b.txt');
    setNow(AFTER);
    expect(gitResult(repo, ['commit', '-q', '-m', 'second']).status).toBe(0);
    expect(readFileSync(join(repo, 'ran.log'), 'utf8')).toBe('ran\n');
  });

  it('keeps the core.sshCommand the user set when a strict window moves with its repository', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['config', 'core.sshCommand', 'echo user-ssh']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);

    const moved = join(mkdtempSync(join(tmpdir(), 'omc-change-window-moved-')), 'moved');
    dirs.push(dirname(moved));
    renameSync(repo, moved);
    clockRoots = [moved];
    expect(changeWindowInstall({ cwd: moved, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
    expect(JSON.parse(readFileSync(join(moved, LOCATOR), 'utf8')).sshLocal).toBe('echo user-ssh');

    expect(changeWindowUninstall({ cwd: moved, out: captured().out })).toBe(0);
    expect(git(moved, ['config', '--get', 'core.sshCommand']).trim()).toBe('echo user-ssh');
  });

  it('refuses a commit inside the window even when the guard variable of the previous hook is already set', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    stageFile(repo, 'b.txt');
    setNow(INSIDE);
    const root = realpathSync(repo);
    const saved = process.env.OMC_CHANGE_WINDOW_RUNNING_PREVIOUS;
    process.env.OMC_CHANGE_WINDOW_RUNNING_PREVIOUS = `pre-commit\n${join(root, '.git', 'hooks')}\n${root}`;
    try {
      const commit = gitResult(repo, ['commit', '-q', '-m', 'second']);
      expect(commit.status).not.toBe(0);
      expect(commit.stderr).toContain('change window');
    } finally {
      if (saved === undefined) delete process.env.OMC_CHANGE_WINDOW_RUNNING_PREVIOUS;
      else process.env.OMC_CHANGE_WINDOW_RUNNING_PREVIOUS = saved;
    }
    expect(ledgerEntries(repo)).toHaveLength(1);
  });

  it('writes the replaced hooks directory into the wrapper as the locator holds it, relative when configured so', () => {
    const repo = makeRepo();
    writeExecutable(join(repo, '.githooks', 'pre-commit'), '#!/bin/sh\necho ran >> hook-ran\n');
    git(repo, ['config', 'core.hooksPath', '.githooks/']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    const wrapper = readFileSync(join(repo, '.git', 'omc-change-window', 'hooks', 'pre-commit'), 'utf8');
    expect(wrapper).toContain("'.githooks/'");
  });

  it('runs the replaced hook once when the entry is missing, and the guard stops the loop through it', () => {
    const repo = makeRepo();
    const own = join(repo, 'own-hooks');
    const template = readFileSync(join(process.cwd(), 'scripts', 'change-window-hooks', 'wrapper.sh'), 'utf8');
    const wrapper = join(repo, 'pre-commit-wrapper');
    writeFileSync(wrapper, template
      .replaceAll('@NODE@', `'${join(repo, 'missing-node')}'`)
      .replaceAll('@ENTRY@', `'${join(repo, 'missing-entry.mjs')}'`)
      .replaceAll('@PREVIOUS@', `'${own}'`)
      .replaceAll('@HOOK@', "'pre-commit'"));
    chmodSync(wrapper, 0o755);
    // The replaced hook calls the wrapper again while it has run fewer than three times: without the guard each call runs it once more.
    writeExecutable(join(own, 'pre-commit'), `#!/bin/sh\necho ran >> ran.log\nif [ "$(wc -l < ran.log)" -lt 3 ]; then\n  "${wrapper}" "$@"\nfi\n`);
    const result = spawnSync(wrapper, [], { cwd: repo, encoding: 'utf8', env: isolatedGitEnv() });
    expect(readFileSync(join(repo, 'ran.log'), 'utf8')).toBe('ran\n');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the hook entry is missing');
  });

  it('runs the user hook of each repository when a hook commits in another one that shares its hooks directory', () => {
    const repoA = makeRepo();
    const repoB = makeRepo();
    for (const repo of [repoA, repoB]) {
      stageFile(repo, 'a.txt');
      setNow(AFTER);
      git(repo, ['commit', '-q', '-m', 'first']);
    }
    const shared = mkdtempSync(join(tmpdir(), 'omc-change-window-shared-hooks-'));
    dirs.push(shared);
    // The shared hook logs in its own repository. In repository A it first commits in B, as a tool hook may do.
    writeExecutable(join(shared, 'pre-commit'), '#!/bin/sh\necho ran >> ran.log\nif [ -f nest-into ]; then\n  target=$(cat nest-into)\n  rm -f nest-into\n  (unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE; cd "$target" && echo nested >> nested.txt && git add nested.txt && git commit -q -m nested)\nfi\n');
    for (const repo of [repoA, repoB]) {
      git(repo, ['config', 'core.hooksPath', shared]);
      expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    }

    writeFileSync(join(repoA, 'nest-into'), repoB);
    stageFile(repoA, 'b.txt');
    setNow(AFTER);
    expect(gitResult(repoA, ['commit', '-q', '-m', 'second']).status).toBe(0);
    expect(readFileSync(join(repoA, 'ran.log'), 'utf8')).toBe('ran\n');
    expect(readFileSync(join(repoB, 'ran.log'), 'utf8')).toBe('ran\n');
  });

  it('a partial uninstall in strict mode adopts the core.sshCommand the user set, and the wrapper runs it', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(join(worktree, '..'));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    clockRoots.push(worktree);
    const stubDir = mkdtempSync(join(tmpdir(), 'omc-change-window-ssh-'));
    dirs.push(stubDir);
    const userSsh = join(stubDir, 'user-ssh');
    writeExecutable(userSsh, '#!/bin/sh\necho user-ssh "$@"\n');
    const envSsh = join(stubDir, 'env-ssh');
    writeExecutable(envSsh, '#!/bin/sh\necho env-ssh "$@"\n');
    const saved = process.env.GIT_SSH;
    process.env.GIT_SSH = envSsh;
    try {
      expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
      expect(changeWindowInstall({ cwd: worktree, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
      git(repo, ['config', 'core.sshCommand', userSsh]);
      expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);

      const fetch = spawnSync(join(repo, '.git', 'omc-change-window', 'ssh'), ['host', "git-upload-pack 'repo'"], { cwd: repo, encoding: 'utf8' });
      expect(fetch.stdout).toContain('user-ssh host');
    } finally {
      if (saved === undefined) delete process.env.GIT_SSH;
      else process.env.GIT_SSH = saved;
    }
  });

  it('restores a previous core.hooksPath exactly on uninstall', () => {
    const repo = makeRepo();
    git(repo, ['config', 'core.hooksPath', 'old/hooks']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(git(repo, ['config', '--get', 'core.hooksPath']).trim()).toBe(join(repo, '.git', 'omc-change-window', 'hooks'));
    expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);
    expect(git(repo, ['config', '--get', 'core.hooksPath']).trim()).toBe('old/hooks');
  });

  it('leaves a core.hooksPath and a core.sshCommand that were changed after the install, and warns about them', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
    git(repo, ['config', 'core.hooksPath', '.husky/_']);
    git(repo, ['config', 'core.sshCommand', 'echo later']);

    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let stderr = '';
    try {
      expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);
    } finally {
      stderr = write.mock.calls.map(([text]) => String(text)).join('');
      write.mockRestore();
    }
    expect(stderr).toContain('core.hooksPath is ".husky/_", not the window\'s value; left unchanged');
    expect(stderr).toContain('core.sshCommand is "echo later", not the window\'s value; left unchanged');
    expect(git(repo, ['config', '--get', 'core.hooksPath']).trim()).toBe('.husky/_');
    expect(git(repo, ['config', '--get', 'core.sshCommand']).trim()).toBe('echo later');
  });

  it('keeps the core.hooksPath and core.sshCommand set after the first install as the values to restore', () => {
    const repo = makeRepo();
    writeExecutable(join(repo, 'user-hooks', 'pre-commit'), '#!/bin/sh\necho ran > marker\n');
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
    git(repo, ['config', 'core.hooksPath', 'user-hooks']);
    git(repo, ['config', 'core.sshCommand', 'echo user-ssh']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);

    setNow(AFTER);
    stageFile(repo, 'a.txt');
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(readFileSync(join(repo, 'marker'), 'utf8')).toBe('ran\n');

    expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);
    expect(git(repo, ['config', '--get', 'core.hooksPath']).trim()).toBe('user-hooks');
    expect(git(repo, ['config', '--get', 'core.sshCommand']).trim()).toBe('echo user-ssh');
  });

  it('does not report the git settings as restored when uninstall leaves a value that the user set', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    git(repo, ['config', 'core.hooksPath', '.husky/_']);

    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const lines = captured();
    try {
      expect(changeWindowUninstall({ cwd: repo, out: lines.out })).toBe(0);
    } finally {
      write.mockRestore();
    }
    expect(lines.lines).toEqual(['change window uninstalled; core.hooksPath was changed after the install and is not restored']);
  });

  it('removes core.hooksPath on uninstall when none was set before', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);
    expect(gitResult(repo, ['config', '--get', 'core.hooksPath']).status).toBe(1);
  });

  it('says on install that the SessionStart notice needs OMC_CHANGE_WINDOW=1 when the switch is unset', () => {
    const repo = makeRepo();
    const saved = process.env.OMC_CHANGE_WINDOW;
    delete process.env.OMC_CHANGE_WINDOW;
    try {
      const { lines, out } = captured();
      expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out })).toBe(0);
      expect(lines.join('\n')).toContain('OMC_CHANGE_WINDOW=1');
    } finally {
      if (saved !== undefined) process.env.OMC_CHANGE_WINDOW = saved;
    }
  });

  it.skipIf(process.platform === 'win32')('writes the locator with mode 0600', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(statSync(join(repo, LOCATOR)).mode & 0o777).toBe(0o600);
  });

  it('writes nothing when the window is invalid', () => {
    const repo = makeRepo();
    const { lines, out } = captured();
    expect(changeWindowInstall({ cwd: repo, windows: ['mon 10:00-10:00'], tz: 'Asia/Shanghai', mode: 'hooks', out })).toBe(1);
    expect(lines.join('\n')).toContain('mon 10:00-10:00');
    expect(existsSync(join(repo, '.omc', 'change-window.json'))).toBe(false);
    expect(gitResult(repo, ['config', '--get', 'core.hooksPath']).status).toBe(1);
  });

  it('verify names a wrapper that was deleted', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(changeWindowVerify({ cwd: repo, out: captured().out })).toBe(0);
    unlinkSync(join(repo, '.git', 'omc-change-window', 'hooks', 'pre-commit'));
    const { lines, out } = captured();
    expect(changeWindowVerify({ cwd: repo, out })).toBe(1);
    expect(lines.join('\n')).toContain('pre-commit');
  });

  it('keeps the wiring when another worktree still has the window, and restores the original settings when the last one uninstalls', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['config', 'core.hooksPath', 'old/hooks']);
    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(join(worktree, '..'));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    clockRoots.push(worktree);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(changeWindowInstall({ cwd: worktree, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);
    const wiring = git(worktree, ['config', '--get', 'core.hooksPath']).trim();
    expect(existsSync(wiring)).toBe(true);
    expect(changeWindowUninstall({ cwd: worktree, out: captured().out })).toBe(0);
    expect(git(worktree, ['config', '--get', 'core.hooksPath']).trim()).toBe('old/hooks');
  });

  it('names the worktrees that keep the window when uninstall runs in one of them', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(join(worktree, '..'));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(changeWindowInstall({ cwd: worktree, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    const first = captured();
    expect(changeWindowUninstall({ cwd: repo, out: first.out })).toBe(0);
    expect(first.lines.join('\n')).toContain(`uninstalled in this worktree; it stays installed in ${realpathSync(worktree)}`);
    expect(first.lines.join('\n')).not.toContain('previous git hook settings are restored');

    const second = captured();
    expect(changeWindowUninstall({ cwd: repo, out: second.out })).toBe(0);
    expect(second.lines.join('\n')).toContain('not installed in this worktree; it stays installed in');
  });

  it('verify accepts a fresh install where every file reports mode 0666, as on Windows, on every platform', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    chmodSync(join(repo, LOCATOR), 0o666);
    expect(verifyChangeWindow(repoRoot(repo), 'win32')).toEqual([]);
  });
});

describe('change window hook commands', () => {
  it('runs a hook file through sh on Windows and directly elsewhere', () => {
    expect(hookCommand('/repo/.git/hooks/pre-commit', ['msg'], 'win32')).toEqual({ command: 'sh', args: ['/repo/.git/hooks/pre-commit', 'msg'] });
    expect(hookCommand('/repo/.git/hooks/pre-commit', ['msg'], 'linux')).toEqual({ command: '/repo/.git/hooks/pre-commit', args: ['msg'] });
  });
});

describe.skipIf(process.platform === 'win32')('change window git hooks', () => {
  it('blocks a commit inside the window, runs the previous hook after it passes, and keeps one pending change', () => {
    const repo = makeRepo();
    writeExecutable(join(repo, 'old', 'hooks', 'post-commit'), '#!/bin/sh\necho ran > marker\n');
    git(repo, ['config', 'core.hooksPath', 'old/hooks']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    stageFile(repo, 'a.txt');

    setNow(INSIDE);
    const blocked = gitResult(repo, ['commit', '-q', '-m', 'first']);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain('2026-12-16T13:00:00Z');
    expect(ledgerEntries(repo)).toHaveLength(1);
    expect(ledgerEntries(repo)[0].state).toBe('pending');
    expect(existsSync(join(repo, 'marker'))).toBe(false);

    expect(gitResult(repo, ['commit', '-q', '-m', 'first']).status).toBe(1);
    expect(ledgerEntries(repo)).toHaveLength(1);

    setNow(AFTER);
    expect(gitResult(repo, ['commit', '-q', '-m', 'first']).status).toBe(0);
    expect(existsSync(join(repo, 'marker'))).toBe(true);

    const { lines, out } = captured();
    expect(changeWindowReconcile({ cwd: repo, out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('landed');
    expect(lines.join('\n')).toContain('1 landed');
  });

  it('keeps a commit-msg hook of the previous hooks directory working outside the window', () => {
    const repo = makeRepo();
    writeExecutable(join(repo, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\ngrep -q "[^[:space:]]" "$1" || { echo "empty message" >&2; exit 1; }\n');
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    stageFile(repo, 'a.txt');

    setNow(AFTER);
    const rejected = gitResult(repo, ['commit', '-q', '--allow-empty-message', '-m', '']);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain('empty message');
    expect(ledgerEntries(repo)).toHaveLength(0);
  });

  it('blocks a push inside the window and records it as a push', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['remote', 'add', 'origin', remote]);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    const pushed = gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    expect(pushed.status).not.toBe(0);
    expect(pushed.stderr).toContain('change window');
    expect(ledgerEntries(repo).map((entry) => entry.kind)).toEqual(['push']);
  });

  it('keeps fetch and branch working once the config is removed, and still refuses a commit', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    rmSync(join(repo, '.omc'), { recursive: true, force: true });
    expect(gitResult(repo, ['fetch', '-q', 'origin']).status).toBe(0);
    expect(gitResult(repo, ['branch', 'side']).status).toBe(0);
    stageFile(repo, 'b.txt');
    const rejected = gitResult(repo, ['commit', '-q', '-m', 'second']);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain('no change window config');
  });

  it('strict mode rejects a commit made with --no-verify inside the window', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
    stageFile(repo, 'a.txt');

    setNow(INSIDE);
    const rejected = gitResult(repo, ['commit', '-q', '--no-verify', '-m', 'first']);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain('change window');
    expect(ledgerEntries(repo)).toHaveLength(1);
  });

  it('strict mode still allows a new branch at a commit another branch already has', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(gitResult(repo, ['branch', 'other']).status).toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(0);
  });

  it('a blocked push stays pending after reconcile until the remote-tracking ref holds the pushed commit', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['remote', 'add', 'origin', remote]);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']).status).not.toBe(0);
    const { out } = captured();
    expect(changeWindowReconcile({ cwd: repo, out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');

    setNow(AFTER);
    expect(gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']).status).toBe(0);
    expect(changeWindowReconcile({ cwd: repo, out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('landed');
  });

  it('a blocked push to another branch does not land on the tracking ref of a commit that another branch holds', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/release']).status).not.toBe(0);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');

    setNow(AFTER);
    expect(gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/release']).status).toBe(0);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('landed');
  });

  it('a commit made in a linked worktree is refused when the window is installed in another worktree', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);

    // The linked worktree is created before the window: a window-installed repository refuses the ref update that creates it.
    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(join(worktree, '..'));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    clockRoots.push(worktree);
    writeFileSync(join(worktree, 'b.txt'), 'b');
    git(worktree, ['add', 'b.txt']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    const refused = gitResult(worktree, ['commit', '-q', '-m', 'second']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('change window');
  });

  it('a --no-verify commit in a linked worktree without a config of its own is refused by reference-transaction in strict mode', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);

    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(join(worktree, '..'));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    clockRoots.push(worktree);
    writeFileSync(join(worktree, 'b.txt'), 'b');
    git(worktree, ['add', 'b.txt']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);

    // --no-verify skips pre-commit, so only the reference-transaction hook can refuse the new commit.
    // git exits 128 when a reference-transaction hook refuses a commit, so the test checks that the commit failed and HEAD did not move.
    const headBefore = git(worktree, ['rev-parse', 'HEAD']);
    setNow(INSIDE);
    const refused = gitResult(worktree, ['commit', '-q', '--no-verify', '-m', 'second']);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('change window');
    expect(git(worktree, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('git worktree add works with the window installed, inside the window and outside it', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    // The new worktree has no window config, and its reset moves no new commit: git must not refuse it.
    const parent = mkdtempSync(join(tmpdir(), 'omc-change-window-add-'));
    dirs.push(parent);
    setNow(INSIDE);
    const inside = gitResult(repo, ['worktree', 'add', '-q', '-b', 'inside', join(parent, 'inside')]);
    expect(inside.status, inside.stderr).toBe(0);
    setNow(AFTER);
    const outside = gitResult(repo, ['worktree', 'add', '-q', '--detach', join(parent, 'outside')]);
    expect(outside.status, outside.stderr).toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(0);
  });

  it('a hook wrapper whose entry is missing names the uninstall command and refuses the operation', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    const wrapper = join(repo, '.git', 'omc-change-window', 'hooks', 'pre-commit');
    const body = readFileSync(wrapper, 'utf8').replace(/'[^']*change-window-hook\.mjs'/, "'/nonexistent/change-window-hook.mjs'");
    writeFileSync(wrapper, body);

    const run = spawnSync('sh', [wrapper], { cwd: repo, encoding: 'utf8', input: '', env: isolatedGitEnv() });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('omc change-window uninstall');
  });

  it('introduces no commit for a symbolic ref update of HEAD', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);

    expect(introducesCommit(repo, `${'0'.repeat(40)} ref:refs/heads/main HEAD\n`)).toBe(false);
  });

  it('strict mode routes SSH pushes through a wrapper that refuses them inside the window only', () => {
    const repo = makeRepo();
    git(repo, ['config', 'core.sshCommand', 'echo routed']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
    const wrapper = join(repo, '.git', 'omc-change-window', 'ssh');
    setNow(INSIDE);

    const fetch = spawnSync(wrapper, ['host', "git-upload-pack 'repo'"], { cwd: repo, encoding: 'utf8' });
    expect(fetch.status).toBe(0);
    expect(fetch.stdout).toContain('routed host');

    const push = spawnSync(wrapper, ['host', "git-receive-pack 'repo'"], { cwd: repo, encoding: 'utf8' });
    expect(push.status).toBe(1);
    expect(push.stdout).not.toContain('routed');

    expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);
    expect(git(repo, ['config', '--get', 'core.sshCommand']).trim()).toBe('echo routed');
  });
});

describe.skipIf(process.platform === 'win32')('change window repository hooks', () => {
  it('keeps the replaced hooks running when the window directory of a worktree is removed', () => {
    const repo = makeRepo();
    writeExecutable(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho ran > marker\n');
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    rmSync(join(repo, '.omc'), { recursive: true, force: true });
    stageFile(repo, 'a.txt');

    const commit = gitResult(repo, ['commit', '-q', '-m', 'first']);
    expect(existsSync(join(repo, 'marker'))).toBe(true);
    expect(commit.status).toBe(1);
    expect(commit.stderr).toContain('change window');
  });

  it('refuses a merge commit with the way out when the entry is missing, as it does for a commit', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    const wrapper = join(repo, '.git', 'omc-change-window', 'hooks', 'pre-merge-commit');
    writeFileSync(wrapper, readFileSync(wrapper, 'utf8').split(process.execPath).join('/nonexistent/node'));

    const run = spawnSync('sh', [wrapper], { cwd: repo, encoding: 'utf8', input: '', env: isolatedGitEnv() });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('omc change-window uninstall');
  });

  it('lets a non-guarded hook through, after the replaced hook, when the entry is missing', () => {
    const repo = makeRepo();
    writeExecutable(join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho ran > marker\n');
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    const wrapper = join(repo, '.git', 'omc-change-window', 'hooks', 'post-checkout');
    const body = readFileSync(wrapper, 'utf8').replace(/'[^']*change-window-hook\.mjs'/, "'/nonexistent/change-window-hook.mjs'");
    writeFileSync(wrapper, body);

    const run = spawnSync('sh', [wrapper, 'a', 'b', '1'], { cwd: repo, encoding: 'utf8', input: '', env: isolatedGitEnv() });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(repo, 'marker'))).toBe(true);
  });

  it('refuses a commit with the way out when the Node.js recorded by the install is gone', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    const wrapper = join(repo, '.git', 'omc-change-window', 'hooks', 'pre-commit');
    writeFileSync(wrapper, readFileSync(wrapper, 'utf8').split(process.execPath).join('/nonexistent/node'));

    const run = spawnSync('sh', [wrapper], { cwd: repo, encoding: 'utf8', input: '', env: isolatedGitEnv() });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('omc change-window uninstall');
  });

  it('refuses a merge commit inside the window', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['checkout', '-q', '-b', 'feature']);
    stageFile(repo, 'b.txt');
    git(repo, ['commit', '-q', '-m', 'feature']);
    git(repo, ['checkout', '-q', '-']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    const merged = gitResult(repo, ['merge', '--no-ff', '-q', 'feature', '-m', 'merge']);
    expect(merged.status).not.toBe(0);
    expect(merged.stderr).toContain('change window');
    expect(ledgerEntries(repo).map((entry) => entry.kind)).toEqual(['commit']);
  });

  it('records the commits of a refused push, not the checked-out HEAD', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'origin', remote]);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    git(repo, ['checkout', '-q', '-b', 'feature']);
    stageFile(repo, 'b.txt');
    git(repo, ['commit', '-q', '-m', 'feature']);
    const featureSha = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['checkout', '-q', '-']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', 'origin', 'feature']).status).not.toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(1);
    expect(ledgerEntries(repo)[0].heads).toEqual([featureSha]);

    // main is on the remote, the feature is not: the refused push has not landed.
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');
  });

  it('keeps the address of a push out of the ledger and of stderr when the address names no configured remote', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    // The address is rewritten to a local path, so the push needs no network; git still passes the address to the hook.
    const address = 'https://x-access-token:TOKEN@host/repo.git';
    git(repo, ['config', `url.${remote}.insteadOf`, address]);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    const push = gitResult(repo, ['push', '-q', address, 'HEAD:refs/heads/main']);
    expect(push.status).not.toBe(0);
    expect(push.stderr).not.toContain('TOKEN');
    expect(ledgerEntries(repo)).toHaveLength(1);
    expect(ledgerEntries(repo)[0].remote).toBeNull();
    expect(readFileSync(join(repo, LEDGER), 'utf8')).not.toContain('TOKEN');
  });

  it('lands a push that is not a fast forward only when the remote-tracking ref holds the sent commit and not the replaced one', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'origin', remote]);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    const first = git(repo, ['rev-parse', 'HEAD']).trim();
    // `sent` is a root commit that does not descend from the remote main.
    git(repo, ['checkout', '-q', '--orphan', 'other']);
    stageFile(repo, 'x.txt');
    git(repo, ['commit', '-q', '-m', 'sent']);
    const sent = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['update-ref', 'refs/remotes/origin/main', first]);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', '-f', 'origin', `${sent}:refs/heads/main`]).status).not.toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(1);
    // The refused force push reaches the hook with the remote sha it replaces, not an empty ref line.
    expect(pushesOf(repo)).toEqual([expect.objectContaining({ ref: 'refs/heads/main', sha: sent, remoteSha: first })]);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');

    git(repo, ['update-ref', 'refs/remotes/origin/main', sent]);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('landed');
  });

  it('keeps a non-fast-forward push pending when the replaced remote sha is not known locally', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'origin', remote]);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    const first = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    stageFile(repo, 'b.txt');
    git(repo, ['commit', '-q', '-m', 'second']);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    // Another clone pushes a commit that this repository never fetched: the remote main now holds it, unknown here.
    const other = join(mkdtempSync(join(tmpdir(), 'omc-change-window-other-')), 'clone');
    dirs.push(dirname(other));
    // The bare remote's HEAD points at master, so the clone names main and takes the identity makeRepo sets in the repository.
    git(dirname(other), ['clone', '-q', '-b', 'main', remote, other]);
    for (const key of ['user.email', 'user.name']) git(other, ['config', key, git(repo, ['config', '--get', key]).trim()]);
    git(other, ['config', 'commit.gpgsign', 'false']);
    stageFile(other, 'c.txt');
    git(other, ['commit', '-q', '-m', 'unknown']);
    git(other, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    expect(gitResult(repo, ['cat-file', '-e', `${git(other, ['rev-parse', 'HEAD']).trim()}^{commit}`]).status).not.toBe(0);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    // Resetting to the first commit and force pushing it replaces the unknown remote sha, which is not an ancestor of the sent one.
    git(repo, ['reset', '-q', '--hard', first]);
    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', '-f', 'origin', `${first}:refs/heads/main`]).status).not.toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(1);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');

    // Once the remote-tracking ref holds the sent commit, the push has landed.
    git(repo, ['update-ref', 'refs/remotes/origin/main', first]);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('landed');
  });

  it('keeps a non-fast-forward push pending when the remote-tracking ref already held the sent sha', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'origin', remote]);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    const sent = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    // Another clone pushes a commit that this repository never fetched, so the remote main holds it and the local tracking ref still holds the sent commit.
    const other = join(mkdtempSync(join(tmpdir(), 'omc-change-window-other-')), 'clone');
    dirs.push(dirname(other));
    git(dirname(other), ['clone', '-q', '-b', 'main', remote, other]);
    for (const key of ['user.email', 'user.name']) git(other, ['config', key, git(repo, ['config', '--get', key]).trim()]);
    git(other, ['config', 'commit.gpgsign', 'false']);
    stageFile(other, 'c.txt');
    git(other, ['commit', '-q', '-m', 'unknown']);
    const unknown = git(other, ['rev-parse', 'HEAD']).trim();
    git(other, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', '-f', 'origin', `${sent}:refs/heads/main`]).status).not.toBe(0);
    expect(pushesOf(repo)).toEqual([expect.objectContaining({ ref: 'refs/heads/main', sha: sent, remoteSha: unknown })]);
    // The ref that holds the sent commit is not evidence that this push landed: the entry waits for resolve.
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');
    expect(changeWindowResolve({ cwd: repo, id: ledgerEntries(repo)[0].change_id as string, as: 'landed', out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('landed');
  });

  it('keeps a push that also deletes a branch pending after its other branch lands', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'origin', remote]);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main', 'HEAD:refs/heads/old']);
    stageFile(repo, 'b.txt');
    git(repo, ['commit', '-q', '-m', 'second']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main', ':refs/heads/old']).status).not.toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(1);

    setNow(AFTER);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');
  });

  it('keeps a refused fast forward pending when its branch is gone on the remote and the stale tracking ref holds the sent commit', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'origin', remote]);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/x']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    // The branch is deleted on the remote without a fetch: refs/remotes/origin/x still holds the commit that is pushed next.
    git(remote, ['update-ref', '-d', 'refs/heads/x']);
    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/x']).status).not.toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(1);

    setNow(AFTER);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');
  });

  it('reopens a refused change with the tracking ref of the new refusal', () => {
    const repo = makeRepo();
    const remote = mkdtempSync(join(tmpdir(), 'omc-change-window-remote-'));
    dirs.push(remote);
    git(remote, ['init', '-q', '--bare']);
    git(repo, ['remote', 'add', 'origin', remote]);
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    const first = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/x']);
    stageFile(repo, 'b.txt');
    git(repo, ['commit', '-q', '-m', 'second']);
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/x']);
    stageFile(repo, 'c.txt');
    git(repo, ['commit', '-q', '-m', 'third']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/x']).status).not.toBe(0);
    const id = ledgerEntries(repo)[0].change_id as string;
    expect(changeWindowResolve({ cwd: repo, id, as: 'dropped', out: captured().out })).toBe(0);

    // The tracking ref moves back to the first commit, then the same change is refused again.
    git(repo, ['update-ref', 'refs/remotes/origin/x', first]);
    expect(gitResult(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/x']).status).not.toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(1);
    expect(ledgerEntries(repo)[0].state).toBe('pending');
    expect((ledgerEntries(repo)[0].pushes as unknown as Array<{ trackedSha: string }>)[0].trackedSha).toBe(first);
  });

  it('does not land a recorded change on a clean checkout at reconcile', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    setNow(INSIDE);
    expect(changeWindowRecord({ cwd: repo, out: captured().out })).toBe(0);
    expect(changeWindowReconcile({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('pending');
  });

  it('lets a checkout of a commit that only a tag holds through in strict mode', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    stageFile(repo, 'b.txt');
    git(repo, ['commit', '-q', '-m', 'second']);
    git(repo, ['tag', 'v1']);
    git(repo, ['reset', '-q', '--hard', 'HEAD~1']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);

    setNow(INSIDE);
    const checkout = gitResult(repo, ['checkout', '-q', 'v1']);
    expect(checkout.status, checkout.stderr).toBe(0);
  });

  it('strict mode keeps the core.sshCommand of the global config, which a local value would shadow', () => {
    const repo = makeRepo();
    const globalConfig = join(mkdtempSync(join(tmpdir(), 'omc-change-window-global-')), 'gitconfig');
    dirs.push(dirname(globalConfig));
    writeFileSync(globalConfig, '[core]\n\tsshCommand = echo global-ssh\n');
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
      setNow(AFTER);
      const fetch = spawnSync(join(repo, '.git', 'omc-change-window', 'ssh'), ['host', "git-upload-pack 'repo'"], { cwd: repo, encoding: 'utf8' });
      expect(fetch.stdout).toContain('global-ssh host');
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
    expect(changeWindowUninstall({ cwd: repo, out: captured().out })).toBe(0);
    expect(gitResult(repo, ['config', '--local', '--get', 'core.sshCommand']).status).toBe(1);
  });

  it('strict mode runs GIT_SSH when no core.sshCommand is set', () => {
    const repo = makeRepo();
    // git runs GIT_SSH as a program path, not as a shell command (`cannot run echo env-ssh` otherwise), so the stub is a file.
    const stubDir = mkdtempSync(join(tmpdir(), 'omc-change-window-ssh-'));
    dirs.push(stubDir);
    const stub = join(stubDir, 'env-ssh');
    writeFileSync(stub, '#!/bin/sh\necho env-ssh "$@"\n');
    chmodSync(stub, 0o755);
    const saved = process.env.GIT_SSH;
    process.env.GIT_SSH = stub;
    try {
      expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
      setNow(AFTER);
      const fetch = spawnSync(join(repo, '.git', 'omc-change-window', 'ssh'), ['host', "git-upload-pack 'repo'"], { cwd: repo, encoding: 'utf8' });
      expect(fetch.stdout).toContain('env-ssh host');
    } finally {
      if (saved === undefined) delete process.env.GIT_SSH;
      else process.env.GIT_SSH = saved;
    }
  });

  it('a refused SSH push gets its own entry on every attempt, from the same HEAD too', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);
    const wrapper = join(repo, '.git', 'omc-change-window', 'ssh');
    const push = () => spawnSync(wrapper, ['host', "git-receive-pack 'repo'"], { cwd: repo, encoding: 'utf8' });

    setNow(INSIDE);
    expect(push().status).toBe(1);
    const first = ledgerEntries(repo)[0].change_id as string;
    expect(ledgerEntries(repo)[0].branch).toBe(git(repo, ['symbolic-ref', '--short', 'HEAD']).trim());
    expect(changeWindowResolve({ cwd: repo, id: first, as: 'landed', out: captured().out })).toBe(0);

    // The route sees no commits: a second refusal from the same HEAD is a second entry.
    expect(push().status).toBe(1);
    expect(ledgerEntries(repo)).toHaveLength(2);
    expect(ledgerEntries(repo).map((entry) => entry.heads)).toEqual([[], []]);
    expect(ledgerEntries(repo)[1].change_id).not.toBe(first);
    expect(ledgerEntries(repo).map((entry) => entry.state)).toEqual(['landed', 'pending']);
  });

  it('runs the hook of the repository after the worktree that installed the window last is removed', () => {
    const repo = makeRepo();
    writeExecutable(join(repo, '.githooks', 'pre-commit'), '#!/bin/sh\necho ran >> hook-ran\n');
    git(repo, ['add', '.githooks/pre-commit']);
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['config', 'core.hooksPath', '.githooks']);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(join(worktree, '..'));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    clockRoots.push(worktree);
    setNow(AFTER);
    expect(changeWindowInstall({ cwd: worktree, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    stageFile(worktree, 'b.txt');
    expect(gitResult(worktree, ['commit', '-q', '-m', 'side']).status).toBe(0);
    expect(existsSync(join(worktree, 'hook-ran'))).toBe(true);

    git(repo, ['worktree', 'remove', '--force', worktree]);
    clockRoots = clockRoots.filter((root) => root !== worktree);
    stageFile(repo, 'c.txt');
    expect(gitResult(repo, ['commit', '-q', '-m', 'main']).status).toBe(0);
    expect(existsSync(join(repo, 'hook-ran'))).toBe(true);
  });

  it('resolves a relative core.hooksPath in each worktree, also after the worktree that installed the window is removed', () => {
    const repo = makeRepo();
    writeExecutable(join(repo, '.githooks', 'pre-commit'), '#!/bin/sh\necho ran >> hook-ran\n');
    git(repo, ['add', '.githooks/pre-commit']);
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    git(repo, ['config', 'core.hooksPath', '.githooks']);

    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(join(worktree, '..'));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    clockRoots.push(worktree);
    setNow(AFTER);
    expect(changeWindowInstall({ cwd: worktree, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);

    stageFile(worktree, 'b.txt');
    expect(gitResult(worktree, ['commit', '-q', '-m', 'side']).status).toBe(0);
    expect(existsSync(join(worktree, 'hook-ran'))).toBe(true);

    git(repo, ['worktree', 'remove', '--force', worktree]);
    clockRoots = clockRoots.filter((root) => root !== worktree);
    stageFile(repo, 'c.txt');
    expect(gitResult(repo, ['commit', '-q', '-m', 'main']).status).toBe(0);
    expect(existsSync(join(repo, 'hook-ran'))).toBe(true);

    git(repo, ['rm', '-q', '-r', '.githooks']);
    const { lines, out } = captured();
    expect(changeWindowVerify({ cwd: repo, out })).toBe(1);
    expect(lines.join('\n')).toContain('.githooks');
    const missing = gitResult(repo, ['commit', '-q', '-m', 'without hooks']);
    expect(missing.status).toBe(0);
    expect(missing.stderr).toContain('does not exist');
  });

  it('strict mode refuses an SSH push from a worktree without a config of its own inside the window', () => {
    const repo = makeRepo();
    stageFile(repo, 'a.txt');
    setNow(AFTER);
    git(repo, ['commit', '-q', '-m', 'first']);
    const worktree = join(mkdtempSync(join(tmpdir(), 'omc-change-window-linked-')), 'side');
    dirs.push(join(worktree, '..'));
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    clockRoots.push(worktree);
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, mode: 'strict', out: captured().out })).toBe(0);

    setNow(INSIDE);
    const push = spawnSync(join(repo, '.git', 'omc-change-window', 'ssh'), ['host', "git-receive-pack 'repo'"], { cwd: worktree, encoding: 'utf8' });
    expect(push.status).toBe(1);
    expect(push.stderr).toContain('change window');
  });
});

describe('change window ledger lifecycle', () => {
  it('lists, records, resolves and reports the state of pending changes', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    stageFile(repo, 'a.txt');

    setNow(INSIDE);
    expect(changeWindowRecord({ cwd: repo, out: captured().out })).toBe(0);
    expect(changeWindowRecord({ cwd: repo, out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)).toHaveLength(1);

    const status = captured();
    expect(changeWindowStatus({ cwd: repo, out: status.out })).toBe(0);
    expect(status.lines.join('\n')).toContain('blocked until 2026-12-16T13:00:00Z');

    const id = ledgerEntries(repo)[0].change_id as string;
    const listed = captured();
    expect(changeWindowList({ cwd: repo, state: 'pending', out: listed.out })).toBe(0);
    expect(listed.lines.join('\n')).toContain(id);

    expect(changeWindowResolve({ cwd: repo, id, as: 'dropped', out: captured().out })).toBe(0);
    expect(ledgerEntries(repo)[0].state).toBe('dropped');
    expect(changeWindowResolve({ cwd: repo, id: 'missing', as: 'landed', out: captured().out })).toBe(1);
  });
});

describe('change window clock', () => {
  it('reads the clock file of the repository under NODE_ENV=test', () => {
    const repo = makeRepo();
    setNow(INSIDE);
    expect(changeWindowNow(repo)).toBe(Date.parse(INSIDE));
  });

  it('ignores OMC_CHANGE_WINDOW_NOW, which git hooks would inherit', () => {
    const repo = makeRepo();
    const saved = process.env.OMC_CHANGE_WINDOW_NOW;
    process.env.OMC_CHANGE_WINDOW_NOW = INSIDE;
    try {
      expect(Math.abs(changeWindowNow(repo) - Date.now())).toBeLessThan(60_000);
    } finally {
      if (saved === undefined) delete process.env.OMC_CHANGE_WINDOW_NOW;
      else process.env.OMC_CHANGE_WINDOW_NOW = saved;
    }
  });
});

describe('SessionStart advisory', () => {
  it('the SessionStart hook shows the advisory only with OMC_CHANGE_WINDOW=1', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    setNow(INSIDE);
    const home = mkdtempSync(join(tmpdir(), 'change-window-home-'));
    dirs.push(home);
    const sessionStart = (switchValue: string) => spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'session-start.mjs')], {
      cwd: repo,
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'change-window-start', cwd: repo, source: 'startup' }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'config'), OMC_STATE_DIR: join(home, 'omc-state'), OMC_CHANGE_WINDOW: switchValue },
      timeout: 60_000,
    });
    expect(sessionStart('1').stdout).toContain('CHANGE WINDOW');
    expect(sessionStart('').stdout).not.toContain('CHANGE WINDOW');
  }, 120_000);

  it('is silent unless OMC_CHANGE_WINDOW=1, and then names the next eligible instant', () => {
    const repo = makeRepo();
    expect(changeWindowInstall({ cwd: repo, ...WEEKDAY_WINDOW, out: captured().out })).toBe(0);
    setNow(INSIDE);
    expect(changeWindowAdvisory(repo, { ...process.env, OMC_CHANGE_WINDOW: '' })).toBeNull();
    const message = changeWindowAdvisory(repo, { ...process.env, OMC_CHANGE_WINDOW: '1' });
    expect(message).toContain('CHANGE WINDOW');
    expect(message).toContain('2026-12-16T13:00:00Z');
    expect(message?.length ?? 0).toBeLessThan(400);
  });
});
