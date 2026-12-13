import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';

describe('Team drain Git hook configuration', () => {
  const { setup, cleanup, start, drain, ancestryStatus, git, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it('suppresses automatic maintenance in a fetch launched by a merge hook', async () => {
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    git(repoRoot, 'config', 'maintenance.auto', 'true');
    installGitHook('reference-transaction', 'cat >/dev/null');
    const hook = installGitHook('pre-merge-commit', 'GIT_TRACE2_EVENT="$0.trace" git fetch . HEAD');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    const commands = readFileSync(hook + '.trace', 'utf8').trim().split('\n')
      .map(line => JSON.parse(line).name);
    expect(commands).toContain('fetch');
    expect(commands).not.toContain('maintenance');
  });

  it('does not start automatic maintenance during fetch or merge', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'incoming.txt', 'incoming\n');
    git(repoRoot, 'remote', 'add', 'origin', repoRoot);
    git(repoRoot, 'config', 'maintenance.auto', 'true');
    const trace = join(repoRoot, 'drain-trace.json').replaceAll('\\', '/');
    vi.stubEnv('GIT_TRACE2_EVENT', trace);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    const commands = readFileSync(trace, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line).name);
    expect(commands).toEqual(expect.arrayContaining(['fetch', 'merge']));
    expect(commands).not.toContain('maintenance');
  });

  it('drains added paths exceeding the 1 MiB Git response limit', async () => {
    const { name, worktreePath } = fixture.workers[0];
    git(config.repoRoot, 'config', 'merge.stat', 'false');
    const handle = await start();
    await handle.registerWorker(name);
    for (let i = 0; i < 5000; i++) {
      writeFileSync(join(worktreePath, String(i).padStart(220, 'x')), '');
    }
    git(worktreePath, 'add', '.');
    git(worktreePath, 'commit', '-qm', 'Add long paths');
    const sha = git(worktreePath, 'rev-parse', 'HEAD');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  }, 30000);

  it('preserves the configured hooks directory for read-only aliases during drain', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    installGitHook('reference-transaction', 'cat >/dev/null');
    git(config.repoRoot, 'config', 'alias.hooks', 'config --get core.hooksPath');
    git(config.repoRoot, 'config', 'alias.shellhooks', '!git config --get core.hooksPath');
    git(config.repoRoot, 'config', 'alias.optionhooks', '-c review.option=true config --get core.hooksPath');
    git(config.repoRoot, 'config', 'alias.emailhooks', '-c user.email=fixture@example.com config --get core.hooksPath');
    const hook = installGitHook('pre-merge-commit', [
      'git hooks > "$0.observed" || exit 1',
      '[ "$(cat "$0.observed")" -ef "$(dirname "$0")" ] || exit 1',
      '[ "$(git optionhooks)" -ef "$(dirname "$0")" ] || exit 1',
      '[ "$(git emailhooks)" -ef "$(dirname "$0")" ] || exit 1',
      '[ "$(git shellhooks)" -ef "$(dirname "$0")" ] || exit 1',
      '[ "$(git -c alias.directory=hooks directory)" -ef "$(dirname "$0")" ]',
    ].join('\n'));

    const result = await drain(handle);
    expect(readFileSync(hook + '.observed', 'utf8').trim()).toBe(git(config.repoRoot, 'config', 'core.hooksPath'));
    expect(result.unmerged).toEqual([]);
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.each(['strict', 'foreign'])('honors the nested alias veto (%s) during drain', async (mode) => {
    const { repoRoot } = config;
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    const target = mode === 'foreign' ? join(repoRoot, '..', 'foreign') : repoRoot;
    const ref = 'refs/heads/bookkeeping';
    const veto = [
      `[ "$1" = prepared ] && grep -q ' ${ref}$' || exit 0`,
      mode === 'strict' ? '[ "$(git config review.strict)" = true ] || exit 0' : '',
      'echo veto > "$VETO_FILE"',
      'exit 1',
    ].join('\n');
    vi.stubEnv('VETO_FILE', join(repoRoot, 'veto').replaceAll('\\', '/'));
    if (mode === 'foreign') {
      git(repoRoot, 'clone', '--local', repoRoot, target);
      vi.stubEnv('OTHER_DIR', join(target, '.git').replaceAll('\\', '/'));
      mkdirSync(join(target, '.git/hooks'), { recursive: true });
      writeFileSync(join(target, '.git/hooks/reference-transaction'), `#!/bin/sh\n${veto}\n`, { mode: 0o755 });
    }
    installGitHook('reference-transaction', mode === 'strict' ? veto : 'exit 0');
    const alias = mode === 'strict' ? '-c review.strict=true update-ref' : '!git --git-dir="$OTHER_DIR" update-ref';
    installGitHook('pre-merge-commit', `git -c 'alias.record=${alias}' record ${ref} HEAD || exit 1`);

    const result = await drain(handle);
    expect(existsSync(join(repoRoot, 'veto'))).toBe(true);
    expect(git(target, 'for-each-ref', '--format=%(refname)', ref)).toBe('');
    expect(result.unmerged).toHaveLength(1);
    expect(ancestryStatus(sha)).toBe(1);
  });
});
