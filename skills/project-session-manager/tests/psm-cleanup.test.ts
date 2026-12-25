/**
 * Test for the PSM cleanup command (skills/project-session-manager/psm.sh cleanup).
 * Runs the real script in a temporary HOME with a temporary source repository and stubbed gh and tmux.
 * Nothing touches the network, the real ~/.psm, or a real tmux or gh.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PSM = join(__dirname, '../psm.sh');

interface Fixture {
  root: string;
  home: string;
  local: string;
  env: Record<string, string>;
  worktrees: string[];
}

let fixture: Fixture;

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, env: fixture.env, stdio: 'pipe' });
}

function setup(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 's5974-psm-cleanup-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const local = join(root, 'local');
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });

  // Stubs: gh reports every PR as merged, tmux has no session. Both are first in PATH.
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho \'{"merged":true}\'\n');
  writeFileSync(join(bin, 'tmux'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'tmux'), 0o755);

  const inherited = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith('OMC_PSM')),
  );
  const env = {
    ...inherited,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'psm',
    GIT_AUTHOR_EMAIL: 'psm@example.invalid',
    GIT_COMMITTER_NAME: 'psm',
    GIT_COMMITTER_EMAIL: 'psm@example.invalid',
  };
  const next: Fixture = { root, home, local, env, worktrees: [] };
  fixture = next;

  mkdirSync(local, { recursive: true });
  git(local, ['init', '-q', '-b', 'main']);
  writeFileSync(join(local, 'README.md'), 'base\n');
  git(local, ['add', 'README.md']);
  git(local, ['commit', '-q', '-m', 'init']);

  // psm_create_pr_worktree fetches pull/N/head from origin, so the clone gets a remote that holds the PR heads.
  const origin = join(root, 'origin.git');
  git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(local, ['remote', 'add', 'origin', origin]);
  git(local, ['push', '-q', 'origin', 'main']);
  for (const n of [1, 2]) {
    git(local, ['push', '-q', 'origin', `HEAD:refs/pull/${n}/head`]);
    // The review worktrees come from psm_create_pr_worktree, as PSM makes them: its files are in info/exclude already.
    const script = [
      'source "$1/config.sh"',
      'source "$1/worktree.sh"',
      'psm_init >/dev/null',
      'psm_create_pr_worktree "$2" omc "$3" "feat-$3" >/dev/null',
    ].join('\n');
    execFileSync('bash', ['-c', script, 'bash', join(__dirname, '../lib'), local, String(n)], { env: fixture.env, stdio: 'pipe' });
    next.worktrees.push(join(home, '.psm', 'worktrees', 'omc', `pr-${n}`));
  }

  writeFileSync(join(home, '.psm', 'projects.json'), JSON.stringify({
    aliases: { omc: { repo: 'acme/widget', local, default_base: 'main' } },
    defaults: { worktree_root: join(home, '.psm', 'worktrees'), cleanup_after_days: 14, auto_cleanup_merged: true },
  }));

  const sessions: Record<string, unknown> = {};
  for (const n of [1, 2]) {
    const id = `omc:pr-${n}`;
    sessions[id] = {
      id,
      type: 'review',
      project: 'omc',
      ref: `pr-${n}`,
      branch: `feat-${n}`,
      base: 'main',
      tmux: `psm_omc_pr-${n}`,
      worktree: next.worktrees[n - 1],
      source_repo: local,
      provider: 'github',
      metadata: { pr_number: String(n) },
    };
  }
  writeFileSync(join(home, '.psm', 'sessions.json'), JSON.stringify({
    version: 1,
    sessions,
    stats: { total_created: 2, total_cleaned: 0 },
  }));
  return next;
}

describe('psm cleanup of merged review sessions', () => {
  beforeEach(() => {
    fixture = setup();
  });

  afterEach(() => {
    rmSync(fixture.root, { recursive: true, force: true });
  });

  it('[D096-N1] cleanup removes every merged review session, not only the first one', () => {
    const result = spawnSync('bash', [PSM, 'cleanup'], {
      cwd: fixture.root,
      env: fixture.env,
      encoding: 'utf-8',
      timeout: 120_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const sessions = JSON.parse(readFileSync(join(fixture.home, '.psm', 'sessions.json'), 'utf-8')).sessions as Record<string, unknown>;

    expect(result.status, output).toBe(0);
    expect(Object.keys(sessions), output).toEqual([]);
    for (const wt of fixture.worktrees) {
      expect(existsSync(wt), `${wt} still exists\n${output}`).toBe(false);
    }
  }, 150_000);

  it('cleanup removes a review worktree that holds only PSM files, and keeps one with a change of the user', () => {
    const [clean, dirty] = fixture.worktrees;
    // psm_create_pr_worktree added PSM's own files to info/exclude of the clone, so a worktree with only those files is clean.
    mkdirSync(join(clean, '.psm'));
    writeFileSync(join(clean, '.psm', 'review.md'), 'context\n');
    writeFileSync(join(clean, '.psm-session.json'), '{}\n');
    symlinkSync(join(fixture.local, 'node_modules'), join(clean, 'node_modules'));
    writeFileSync(join(dirty, 'user-notes.txt'), 'work of the user\n');

    const result = spawnSync('bash', [PSM, 'cleanup'], {
      cwd: fixture.root,
      env: fixture.env,
      encoding: 'utf-8',
      timeout: 120_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const sessions = JSON.parse(readFileSync(join(fixture.home, '.psm', 'sessions.json'), 'utf-8')).sessions as Record<string, unknown>;

    expect(existsSync(clean), `worktree with PSM files still exists\n${output}`).toBe(false);
    expect(existsSync(join(dirty, 'user-notes.txt')), output).toBe(true);
    expect(Object.keys(sessions), output).toEqual(['omc:pr-2']);
  }, 150_000);

  it('cleanup removes a review worktree whose ignored files are rebuildable output, and keeps one with an ignored .env', () => {
    const [rebuild, withEnv] = fixture.worktrees;
    appendFileSync(join(fixture.local, '.git', 'info', 'exclude'), 'dist/\nnode_modules/\n.env\n');
    mkdirSync(join(rebuild, 'dist'));
    writeFileSync(join(rebuild, 'dist', 'index.js'), 'built\n');
    mkdirSync(join(rebuild, 'packages', 'a', 'node_modules'), { recursive: true });
    writeFileSync(join(rebuild, 'packages', 'a', 'node_modules', 'dep.js'), 'module.exports = 1;\n');
    writeFileSync(join(withEnv, '.env'), 'TOKEN=1\n');
    spawnSync('bash', [PSM, 'cleanup'], { cwd: fixture.root, env: fixture.env, encoding: 'utf8' });
    expect(existsSync(rebuild)).toBe(false);
    expect(existsSync(withEnv)).toBe(true);
  }, 150_000);

  it('cleanup keeps a review worktree that holds an ignored file of the user', () => {
    const [kept] = fixture.worktrees;
    // The clone's info/exclude ignores .env in every worktree, as a .gitignore of the PR tree would.
    appendFileSync(join(fixture.local, '.git', 'info', 'exclude'), '.env\n');
    writeFileSync(join(kept, '.env'), 'TOKEN=secret\n');

    const result = spawnSync('bash', [PSM, 'cleanup'], {
      cwd: fixture.root,
      env: fixture.env,
      encoding: 'utf-8',
      timeout: 120_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const sessions = JSON.parse(readFileSync(join(fixture.home, '.psm', 'sessions.json'), 'utf-8')).sessions as Record<string, unknown>;

    expect(existsSync(join(kept, '.env')), output).toBe(true);
    expect(existsSync(kept), `worktree with an ignored user file was removed\n${output}`).toBe(true);
    expect(Object.keys(sessions), output).toEqual(['omc:pr-1']);
  }, 150_000);

  it('kill of a session whose worktree directory is gone kills its tmux session and removes its record', () => {
    rmSync(fixture.worktrees[0], { recursive: true, force: true });
    // A tmux that reports every session and logs the calls made to it.
    const bin = join(fixture.root, 'tmux-bin');
    const log = join(fixture.root, 'tmux.log');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'tmux'), `#!/bin/sh\necho "$@" >> '${log}'\n`);
    chmodSync(join(bin, 'tmux'), 0o755);
    const result = spawnSync('bash', [PSM, 'kill', 'omc:pr-1'], {
      cwd: fixture.root,
      env: { ...fixture.env, PATH: `${bin}:${fixture.env.PATH}` },
      encoding: 'utf-8',
      timeout: 120_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const sessions = JSON.parse(readFileSync(join(fixture.home, '.psm', 'sessions.json'), 'utf-8')).sessions as Record<string, unknown>;

    expect(result.status, output).toBe(0);
    expect(readFileSync(log, 'utf-8'), output).toContain('kill-session');
    expect(Object.keys(sessions), output).toEqual(['omc:pr-2']);
  }, 150_000);
});
