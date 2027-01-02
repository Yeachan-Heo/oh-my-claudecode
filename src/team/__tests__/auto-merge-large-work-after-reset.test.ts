// An owner saves the worker's work. With no owner running, the worker throws it away with a hard reset onto the leader and commits new work.
// That must merge, also when the old or the new work is a diff of more than 1 MiB. Work that the leader removed must not come back,
// also when Git is set to leave changes outside of the team's subfolder, of submodules, or the lines of some files out of a diff.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('large work after a reset', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;
  afterEach(async () => {
    try { await active?.drainAndStop(); } finally { active = undefined; vi.unstubAllEnvs(); await fixture?.cleanup(); }
  });
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, {
    cwd, encoding: 'utf-8', stdio: 'pipe', maxBuffer: 1024 * 1024 * 1024, env: { ...process.env, GIT_EDITOR: 'true' },
  }).trim();
  /** About `mib` MiB of lines that occur only in this text. */
  const text = (name: string, mib: number): string => Array.from({ length: Math.max(1, Math.round(mib * 16384)) }, (_, i) => `${name} line ${i} `.padEnd(63, '.')).join('\n') + '\n';
  const rows = [
    { old: 1.2, own: 0, leaderDid: 'removed', then: 'new work' },
    { old: 0, own: 1.2, leaderDid: 'removed', then: 'new work' },
    { old: 1.2, own: 1.2, leaderDid: 'removed', then: 'old work again' },
    { old: 1.2, own: 1.2, leaderDid: 'never published', then: 'new work' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', folder: 'sub' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', folder: 'sub' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', submodule: true },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', submodule: true },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', noDiff: true },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', noDiff: true },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: 'a=1\nb=2\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: '- 1\n- 2\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', short: 'try {\n}\nreturn;\nelse 0\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', short: 'return 0;\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', short: 'return null;\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', short: 'return undefined;\n} catch {\n} else if (!true) {\n    continue;\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', short: '} catch (error) {\n  throw error;\n}\nexport default {\n"use strict";\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: 'return 86400;\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: 'return total;\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: '/*********/\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: '{"mode":"slow","limit":5}\n', edited: '{"mode":"slow","added":true,"limit":5}\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: '{"mode":"slow","limit":5}\n', edited: '[{"mode":"slow","limit":5},1]' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: 'The worker writes a long paragraph about the removed feature, with its modes, its limits and the way to turn it on.\n', edited: 'Note. The worker writes a long paragraph about the removed feature, with its modes, its limits and the way to start it.\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: '{"mode":"slow","limit":5}\n', edited: '{\n  "mode": "slow",\n  "limit": 5,\n  "added": true\n}\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: '{\n  "mode": "slow",\n  "limit": 5\n}\n', edited: '{"added":true,"mode":"slow","other":5}\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', short: '{"mode":"slow","limit":5}\n', edited: '{"name":"other","size":5}\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', short: 'The worker writes a long paragraph about the removed feature, with its modes, its limits and the way to turn it on.\n', edited: 'The worker writes a paragraph about another feature, with its own modes and the way to use it in a project.\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: 'export const alpha = 1;\nexport const beta = 2;\n', edited: 'export const alpha = 1; export const beta = 2; export const gamma = 3;\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: 'const client = configure({\n  mode: "slow",\n  limit: 5,\n});\n', edited: 'const client = configure({ mode: "slow", retry: true, limit: 5 });\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: 'const client = configure({ mode: "slow", limit: 5 });\n', edited: 'const client = configure({ mode: "slow", retry: true, limit: 5 });\n' },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', short: 'const client = configure({ mode: "slow", source: "old" });\n', edited: "const client = configure({ mode: 'slow', retry: true, source: 'old' });\n" },
    { old: 0, own: 0, leaderDid: 'removed', then: 'new work', empty: true },
    { old: 0, own: 0, leaderDid: 'removed', then: 'old work again', empty: true },
  ] as Array<{ old: number; own: number; leaderDid: 'removed' | 'never published'; then: 'new work' | 'old work again'; folder?: string; submodule?: boolean; noDiff?: boolean; short?: string; edited?: string; empty?: boolean }>;

  it.each(rows)('old $old MiB, own $own MiB, $leaderDid, $then, folder $folder, submodule $submodule, -diff $noDiff, short lines $short, edited $edited, empty file $empty', async ({ old, own, leaderDid, then, folder, submodule, noDiff, short, edited, empty }) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `big-diff-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    git(repoRoot, 'checkout', '-q', leaderBranch);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    if (noDiff) appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/attributes')), '*.txt -diff\n');
    const base = fixture.getBranchSha(leaderBranch);
    const worker = fixture.workers[0]!;
    const cwd = worker.worktreePath;
    const addSubmodule = (): void => {
      git(cwd, 'update-index', '--add', '--cacheinfo', `160000,${base},lib`);
      mkdirSync(join(cwd, 'lib'), { recursive: true });
    };
    let saved: string;
    if (submodule) {
      git(repoRoot, 'config', 'diff.ignoreSubmodules', 'all');
      addSubmodule();
      git(cwd, 'commit', '-qm', 'add the submodule');
      saved = git(cwd, 'rev-parse', 'HEAD');
    } else saved = await fixture.commitFile(worker.name, 'worker.txt', empty ? '' : short ?? text('removed', old));
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader');
    const leader = fixture.getBranchSha(leaderBranch);
    const teamRoot = join(repoRoot, folder ?? '');
    mkdirSync(teamRoot, { recursive: true });
    if (folder) git(repoRoot, 'config', 'diff.relative', 'true');
    const config: OrchestratorConfig = {
      teamName, instanceId: randomUUID(), repoRoot: teamRoot, leaderBranch, cwd: teamRoot, pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const first = active = await startMergeOrchestrator({ ...config, drainTimeoutMs: 0 });
    await first.registerWorker(worker.name, base);
    await first.drainAndStop();
    active = undefined;
    const published = leaderDid === 'removed';
    if (published) {
      git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'publish worker', worker.branch);
      git(repoRoot, 'reset', '-q', '--hard', leader);
      // Without the removal in the leader's reflog, only the repeated work shows it.
      if (folder || submodule || noDiff || short || empty) git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${leaderBranch}`);
    }
    git(cwd, 'reset', '-q', '--hard', leaderBranch);
    if (then === 'old work again') {
      if (submodule) addSubmodule();
      else git(cwd, 'checkout', '-q', saved, '--', 'worker.txt');
      if (noDiff || short) {
        // A new name and new contents: only a line shows that it is the old work.
        git(cwd, 'mv', 'worker.txt', 'moved.txt');
        if (edited) writeFileSync(join(cwd, 'moved.txt'), edited);
        else appendFileSync(join(cwd, 'moved.txt'), 'one more line of the worker\n');
        git(cwd, 'add', 'moved.txt');
      }
    }
    // New work can have the same lines without a name, such as `}` or `return null;`.
    writeFileSync(join(cwd, 'own.txt'), text('own', own) + (then === 'new work' ? edited ?? short ?? '' : ''));
    git(cwd, 'add', 'own.txt');
    if (empty && then === 'new work') {
      writeFileSync(join(cwd, 'empty.txt'), '');
      git(cwd, 'add', 'empty.txt');
    }
    git(cwd, 'commit', '-qm', 'after the reset');

    const next = active = await startMergeOrchestrator(config);
    await next.registerWorker(worker.name, base);
    for (let i = 0; i < 5; i += 1) await next.pollOnce();
    const { unmerged } = await next.drainAndStop();
    active = undefined;
    const has = (path: string): boolean => spawnSync('git', ['cat-file', '-e', `${leaderBranch}:${path}`], { cwd: repoRoot }).status === 0;
    const merged = has('own.txt');
    const removedBack = published && (has(submodule ? 'lib' : 'worker.txt') || has('moved.txt'));
    expect(removedBack).toBe(false);
    expect(merged).toBe(then === 'new work');
    expect(unmerged).toHaveLength(merged ? 0 : 1);
  }, 120_000);
});
