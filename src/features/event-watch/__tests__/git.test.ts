import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NotifyLike, WatchNotifyData } from '../emit.js';
import { createWatcher, type WatchDeps, type WatchOptions } from '../loop.js';
import type { WatchEventName } from '../types.js';

interface Call {
  event: WatchEventName;
  data: WatchNotifyData;
}

let root: string;
let repo: string;
let previousOmcHome: string | undefined;
let calls: Call[];

const notifyFake: NotifyLike = async (event, data) => {
  calls.push({ event, data });
  return null;
};

function git(args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function commit(message: string): void {
  writeFileSync(join(repo, `${message.replace(/\W/g, '-')}.txt`), message);
  git(['add', '-A']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

function options(): WatchOptions {
  return { gitRepos: [repo], intervalMs: 15_000, staleMs: 600_000, keywords: [] };
}

function deps(): WatchDeps {
  return { notify: notifyFake, panes: () => [] };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-event-watch-git-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  commit('initial');
  calls = [];
  previousOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
});

afterEach(() => {
  if (previousOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = previousOmcHome;
  rmSync(root, { recursive: true, force: true });
});

describe('event-watch git observer', () => {
  it('reports one git-commit per new HEAD and reports nothing after a restart without new commits', async () => {
    const first = createWatcher(options(), deps());
    await first.tick(0);
    expect(calls).toEqual([]);

    commit('feature one');
    await first.tick(15_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].event).toBe('git-commit');
    expect(calls[0].data.eventId).toBe(`git:${repo}:${git(['rev-parse', 'HEAD'])}`);
    expect(calls[0].data.contextSummary).toContain(git(['rev-parse', '--short', 'HEAD']));
    expect(calls[0].data.contextSummary).toContain('feature one');
    await first.close();

    const restarted = createWatcher(options(), deps());
    await restarted.tick(30_000);
    expect(calls).toHaveLength(1);
    await restarted.close();
  });

  it('reports one git-branch with the new branch name when the branch changes without a new commit', async () => {
    const watcher = createWatcher(options(), deps());
    await watcher.tick(0);

    git(['checkout', '-q', '-b', 'x']);
    await watcher.tick(15_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].event).toBe('git-branch');
    expect(calls[0].data.contextSummary).toContain('switched to x');
    await watcher.close();
  });
});
