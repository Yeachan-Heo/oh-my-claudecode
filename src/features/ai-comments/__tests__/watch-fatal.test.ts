import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, watch as fsWatch } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAiCommentWatch } from '../watch.js';

// The watcher is replaced: each test decides what the operating system reports and which directories are watched.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, watch: vi.fn(actual.watch) };
});

function enospc(): NodeJS.ErrnoException {
  return Object.assign(new Error('ENOSPC: System limit for number of file watchers reached'), { code: 'ENOSPC' });
}

function fakeWatcher() {
  const emitter = new EventEmitter() as EventEmitter & { close: () => void };
  emitter.close = vi.fn();
  return emitter;
}

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'omc-ai-watch-fatal-'));
});

afterEach(() => {
  vi.mocked(fsWatch).mockRestore();
  rmSync(repo, { recursive: true, force: true });
});

describe('startAiCommentWatch when the watch cannot cover the repository', () => {
  it('stops with onFatal when the watch cannot even start, and does not throw', () => {
    vi.mocked(fsWatch).mockImplementation(() => {
      throw enospc();
    });
    const onFatal = vi.fn();

    expect(() =>
      startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true, onFatal }),
    ).not.toThrow();
    expect(onFatal).toHaveBeenCalledTimes(1);
  });

  it('stops with onFatal and closes its watchers when a watcher reports ENOSPC', () => {
    const watchers: ReturnType<typeof fakeWatcher>[] = [];
    vi.mocked(fsWatch).mockImplementation(() => {
      const watcher = fakeWatcher();
      watchers.push(watcher);
      return watcher as unknown as ReturnType<typeof fsWatch>;
    });
    const onFatal = vi.fn();
    startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true, onFatal });

    watchers[0].emit('error', enospc());

    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(watchers[0].close).toHaveBeenCalled();
  });

  it('watches the source directories and not node_modules or .git', () => {
    mkdirSync(join(repo, 'src'));
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    const watched: string[] = [];
    vi.mocked(fsWatch).mockImplementation((path) => {
      watched.push(String(path));
      return fakeWatcher() as unknown as ReturnType<typeof fsWatch>;
    });

    const handle = startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true });
    handle.close();

    expect(watched).toContain(join(repo, 'src'));
    expect(watched.some((path) => path.includes('node_modules') || path.includes('.git'))).toBe(false);
  });
});
