import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge with filter and merge driver programs', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const count = (type: string): number => events().filter(event => event.type === type).length;

  /** The filtered data.txt sorts before the tracked program that converts it. */
  function commitTrackedFilter(attributesFile = '.gitattributes'): void {
    const { repoRoot } = config;
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.upper.clean', 'tr A-Z a-z');
    git(repoRoot, 'config', '--file', policy, 'filter.upper.smudge', './z-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.upper.required', 'true');
    if (attributesFile !== '.gitattributes') git(repoRoot, 'config', '--file', policy, 'core.attributesFile', attributesFile);
    writeFileSync(join(repoRoot, attributesFile), 'data.txt filter=upper\n');
    writeFileSync(join(repoRoot, 'z-filter'), '#!/bin/sh\nexec tr a-z A-Z\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, 'data.txt'), 'BASE\n');
    git(repoRoot, 'add', attributesFile, 'z-filter', 'data.txt');
    git(repoRoot, 'commit', '-m', 'tracked filter');
  }

  function mergerData(): string {
    return readFileSync(join(config.repoRoot, '.omc', 'team', fixture.teamName, 'merger', 'data.txt'), 'utf-8');
  }

  it.each(['.gitattributes', 'team.attributes'])('starts and merges when a tracked filter program sorts after the file it converts (%s)', async (attributesFile) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    commitTrackedFilter(attributesFile);
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);

    const handle = await start();
    expect(mergerData()).toBe('BASE\n');
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'work.md', 'worker\n');
    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
  });

  it('merges after a leader commit adds a tracked filter program and the file it converts', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    commitTrackedFilter();
    const sha = await fixture.commitFile(worker.name, 'work.md', 'worker\n');
    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(mergerData()).toBe('BASE\n');
  });

  it('converts files with the new version of a tracked filter program that the leader updated', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const policy = leaderPolicy();
    const useVersion = (version: string): void => {
      git(repoRoot, 'config', '--file', policy, 'filter.version.clean', `sed s/^${version}://`);
      git(repoRoot, 'config', '--file', policy, 'filter.version.smudge', './z-filter');
      git(repoRoot, 'config', '--file', policy, 'filter.version.required', 'true');
      writeFileSync(join(repoRoot, 'z-filter'), `#!/bin/sh\nexec sed s/^/${version}:/\n`, { mode: 0o755 });
      writeFileSync(join(repoRoot, 'data.txt'), `${version}:data ${version}\n`);
      writeFileSync(join(repoRoot, 'd\u00e9j\u00e0 vu.txt'), `${version}:other ${version}\n`);
      git(repoRoot, 'add', '.gitattributes', 'z-filter', '*.txt');
      git(repoRoot, 'commit', '-m', `filter ${version}`);
    };
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=version\n');
    useVersion('OLD');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    expect(mergerData()).toBe('OLD:data OLD\n');
    await handle.registerWorker(worker.name, base);
    useVersion('NEW');
    const sha = await fixture.commitFile(worker.name, 'work.md', 'worker\n');
    await handle.pollOnce();

    expect(mergerData()).toBe('NEW:data NEW\n');
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.each(['filter', 'merge driver'])('tries the same tips again when the configuration of a failed %s changes', async (kind) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    vi.stubEnv('LEADER_ONLY_FILE', '.git/extra');
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), 'data.txt filter=computed\nshared.md merge=computed\n');
    writeFileSync(join(repoRoot, 'shared.md'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'shared.md');
    git(repoRoot, 'commit', '-m', 'attributes');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    if (kind === 'filter') {
      git(repoRoot, 'config', '--file', policy, 'filter.computed.clean', 'cat');
      git(repoRoot, 'config', '--file', policy, 'filter.computed.smudge', 'test -f "$LEADER_ONLY_FILE" && cat');
      git(repoRoot, 'config', '--file', policy, 'filter.computed.required', 'true');
    } else {
      git(repoRoot, 'config', '--file', policy, 'merge.computed.driver', 'test -f "$LEADER_ONLY_FILE" && cat %B > %A');
    }

    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'shared.md'), 'leader\n');
    git(repoRoot, 'commit', '-qam', 'leader change');
    const sha = kind === 'filter'
      ? await fixture.commitFile(worker.name, 'data.txt', 'worker\n')
      : await fixture.commitFile(worker.name, 'shared.md', 'worker\n');
    await handle.pollOnce();
    expect(count('merge_conflict')).toBe(1);
    const attempts = count('merge_attempted');

    // Nothing changed, so the failed merge does not run again.
    await handle.pollOnce();
    expect(count('merge_attempted')).toBe(attempts);
    expect(ancestryStatus(sha)).not.toBe(0);

    git(repoRoot, 'config', '--file', policy, 'omc.autoMergeCommandDirectory', 'leader');
    await handle.pollOnce();
    expect(count('merge_attempted')).toBe(attempts + 1);
    expect(ancestryStatus(sha)).toBe(0);
  });
});
