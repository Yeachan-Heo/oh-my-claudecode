/**
 * Test for creating a PSM review worktree of a PR that carries its own hooks (skills/project-session-manager/lib/worktree.sh).
 * Runs psm_create_pr_worktree from the real library in a temporary HOME and a temporary repository.
 * The PR tree holds a post-checkout hook that writes a marker file; the marker must not appear.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const LIB = join(__dirname, '../lib');

let root: string;
let env: Record<string, string>;

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, env, stdio: 'pipe' });
}

describe('review worktree of a PR tree with hooks', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 's5974-psm-hooks-'));
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith('OMC_PSM')),
    );
    env = {
      ...inherited,
      HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'psm',
      GIT_AUTHOR_EMAIL: 'psm@example.invalid',
      GIT_COMMITTER_NAME: 'psm',
      GIT_COMMITTER_EMAIL: 'psm@example.invalid',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('[P5] a failed second preparation with extensions.worktreeConfig already on does not write core.bare into the shared config', () => {
    const local = join(root, 'local');
    git(root, ['init', '-q', local]);
    git(local, ['config', '--local', '--unset', 'core.bare']);
    git(local, ['config', 'extensions.worktreeConfig', 'true']);
    // The core key that an earlier preparation moved out of the shared config into config.worktree.
    git(local, ['config', '--file', join(local, '.git', 'config.worktree'), 'core.bare', 'true']);
    const prepared = spawnSync(
      'bash',
      ['-c', 'source "$1"; psm_disable_worktree_hooks "$2" "$3" >/dev/null 2>&1; echo "rc=$?"', 'psm', join(LIB, 'worktree.sh'), local, join(root, 'missing')],
      { env, encoding: 'utf8' },
    );
    expect(prepared.stdout).toContain('rc=1');
    const shared = spawnSync('git', ['-C', local, 'config', '--local', '--get', 'core.bare'], { env, encoding: 'utf8' });
    expect(shared.status).not.toBe(0);
  }, 150_000);

  it('[D02608] creating a review worktree does not run the post-checkout hook of the PR tree', () => {
    const origin = join(root, 'origin');
    const local = join(root, 'local');
    const marker = join(root, 'hook-ran');
    mkdirSync(join(origin, '.husky'), { recursive: true });
    const hook = join(origin, '.husky', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\necho ran > "$PSM_HOOK_MARK"\n');
    chmodSync(hook, 0o755);
    git(origin, ['init', '-q', '-b', 'main']);
    git(origin, ['add', '.husky/post-checkout']);
    git(origin, ['commit', '-q', '-m', 'pr tree with hook']);
    // psm_create_pr_worktree fetches pull/7/head from origin, so origin carries the PR head ref.
    git(origin, ['update-ref', 'refs/pull/7/head', 'main']);

    // The clone is made the way the PR tree is set up: core.hooksPath points at the tracked .husky directory.
    git(root, ['clone', '-q', origin, local]);
    git(local, ['config', 'core.hooksPath', '.husky']);

    const script = [
      'set -u',
      `for f in config.sh parse.sh worktree.sh tmux.sh session.sh review-trust.sh providers/interface.sh providers/github.sh providers/jira.sh; do source "${LIB}/$f"; done`,
      'log_info() { :; }; log_warn() { :; }; log_error() { :; }; log_success() { :; }',
      'psm_init >/dev/null',
      `psm_create_pr_worktree "${local}" omc 7 feature-7 "" 1 >/dev/null 2>&1 || true`,
    ].join('\n');
    const result = spawnSync('bash', ['-c', script], {
      cwd: local,
      env: { ...env, PSM_HOOK_MARK: marker },
      encoding: 'utf-8',
      timeout: 120_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const worktree = join(env.HOME, '.psm', 'worktrees', 'omc', 'pr-7');

    // Guard against a vacuous pass: the worktree must exist, so the hook had its chance to run.
    expect(existsSync(join(worktree, '.husky', 'post-checkout')), output).toBe(true);
    expect(existsSync(marker), `post-checkout hook of the PR tree ran\n${output}`).toBe(false);
  }, 150_000);
});
