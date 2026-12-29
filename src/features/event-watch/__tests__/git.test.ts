import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotifyLike, WatchNotifyData } from '../emit.js';
import { readGitSnapshot } from '../git.js';
import { claimEventId, recordEventDelivered } from '../register.js';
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
  return { anySuccess: true };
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
    expect(calls[0].data.eventId).toBe(`git:${repo}:${git(['rev-parse', 'HEAD'])}:1`);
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

  it('reports a return to a branch it already left, without a new commit, as a new event', async () => {
    const watcher = createWatcher(options(), deps());
    await watcher.tick(0);
    git(['checkout', '-q', '-b', 'x']);
    await watcher.tick(15_000);
    git(['checkout', '-q', 'main']);
    await watcher.tick(30_000);
    git(['checkout', '-q', 'x']);
    await watcher.tick(45_000);
    expect(calls.map((call) => call.data.contextSummary)).toEqual(expect.arrayContaining(['switched to x', 'switched to main']));
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((call) => call.data.eventId)).size).toBe(3);
    await watcher.close();
  });

  it('reports a commit again on the next read when the first send was not delivered', async () => {
    let delivered = false;
    const notifyOnce: NotifyLike = async (event, data) => {
      calls.push({ event, data });
      return delivered ? { anySuccess: true } : null;
    };
    const watcher = createWatcher(options(), { notify: notifyOnce, panes: () => [] });
    await watcher.tick(0);

    commit('feature one');
    await watcher.tick(15_000);
    expect(calls).toHaveLength(1);

    delivered = true;
    await watcher.tick(30_000);
    expect(calls).toHaveLength(2);
    expect(calls[1].event).toBe('git-commit');
    expect(calls[1].data.eventId).toBe(calls[0].data.eventId);

    await watcher.tick(45_000);
    expect(calls).toHaveLength(2);
    await watcher.close();
  });

  it('reports a branch change on the same HEAD again on the next read when the first send was not delivered', async () => {
    let delivered = false;
    const notifyOnce: NotifyLike = async (event, data) => {
      calls.push({ event, data });
      return delivered ? { anySuccess: true } : null;
    };
    const watcher = createWatcher(options(), { notify: notifyOnce, panes: () => [] });
    await watcher.tick(0);

    git(['checkout', '-q', '-b', 'x']);
    await watcher.tick(15_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].event).toBe('git-branch');

    delivered = true;
    await watcher.tick(30_000);
    expect(calls).toHaveLength(2);
    expect(calls[1].event).toBe('git-branch');
    expect(calls[1].data.eventId).toBe(calls[0].data.eventId);

    await watcher.tick(45_000);
    expect(calls).toHaveLength(2);
    await watcher.close();
  });

  it('moves the stored state past a commit whose id was already delivered, so the next commit gets the next count', async () => {
    const watcher = createWatcher(options(), deps());
    await watcher.tick(0);

    commit('feature one');
    const first = git(['rev-parse', 'HEAD']);
    // Already delivered: the id is recorded as delivered, so the observer moves on past this commit.
    expect(claimEventId(`git:${repo}:${first}:1`)).toBe('claimed');
    recordEventDelivered(`git:${repo}:${first}:1`);
    await watcher.tick(15_000);
    expect(calls).toEqual([]);

    commit('feature two');
    const second = git(['rev-parse', 'HEAD']);
    await watcher.tick(30_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].data.eventId).toBe(`git:${repo}:${second}:2`);
    await watcher.close();
  });

  it('logs the reason when a watched path is not a readable repository', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await readGitSnapshot(join(root, 'not-a-repo'))).toBeNull();
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('not-a-repo'));
    } finally {
      errors.mockRestore();
    }
  });
});
