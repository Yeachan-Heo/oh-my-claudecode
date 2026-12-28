import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, watch as fsWatch, writeFileSync } from 'node:fs';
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

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: test`), { code });
}

function fakeWatcher() {
  const emitter = new EventEmitter() as EventEmitter & { close: () => void };
  emitter.close = vi.fn();
  return emitter;
}

interface FakeWatch {
  path: string;
  listener: (event: string, name: string | null) => void;
  watcher: ReturnType<typeof fakeWatcher>;
}

/** Each fs.watch call is recorded with its listener; `fail` names the paths whose watch throws. */
function fakeWatches(fail: (path: string) => NodeJS.ErrnoException | null = () => null): FakeWatch[] {
  const made: FakeWatch[] = [];
  vi.mocked(fsWatch).mockImplementation((path, listener) => {
    const error = fail(String(path));
    if (error) throw error;
    const watcher = fakeWatcher();
    made.push({ path: String(path), listener: listener as unknown as FakeWatch['listener'], watcher });
    return watcher as unknown as ReturnType<typeof fsWatch>;
  });
  return made;
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: test`), { code });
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

  it('keeps the watch running when a directory is gone before its watch starts (ENOENT in an event)', () => {
    const made = fakeWatches((path) => (path.endsWith('gone') ? errno('ENOENT') : null));
    const onFatal = vi.fn();
    const handle = startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true, onFatal, debounceMs: 10_000 });
    try {
      mkdirSync(join(repo, 'gone'));
      const root = made.find((m) => m.path === repo) as FakeWatch;
      expect(() => root.listener('rename', 'gone')).not.toThrow();
      expect(onFatal).not.toHaveBeenCalled();
    } finally {
      handle.close();
    }
  });

  it('skips a directory the user cannot read (EACCES in the initial walk) and keeps watching the others', () => {
    mkdirSync(join(repo, 'locked'));
    mkdirSync(join(repo, 'src'));
    const made = fakeWatches((path) => (path.endsWith('locked') ? errno('EACCES') : null));
    const onFatal = vi.fn();
    const handle = startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true, onFatal });
    try {
      expect(made.map((m) => m.path)).toContain(join(repo, 'src'));
      expect(onFatal).not.toHaveBeenCalled();
      expect((made.find((m) => m.path === repo) as FakeWatch).watcher.close).not.toHaveBeenCalled();
    } finally {
      handle.close();
    }
  });

  it('closes the watches already made and rethrows an unexpected start error', () => {
    mkdirSync(join(repo, 'bad'));
    const made = fakeWatches((path) => (path.endsWith('bad') ? errno('EIO') : null));

    expect(() => startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true })).toThrow('EIO');
    expect((made.find((m) => m.path === repo) as FakeWatch).watcher.close).toHaveBeenCalled();
  });

  it('watches a directory again when it is removed and made again under the same name', () => {
    mkdirSync(join(repo, 'docs'));
    const made = fakeWatches();
    const handle = startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true, debounceMs: 10_000 });
    try {
      (made.find((m) => m.path === repo) as FakeWatch).listener('rename', 'docs');
      const docs = made.filter((m) => m.path === join(repo, 'docs'));
      expect(docs).toHaveLength(2);
      expect(docs[0].watcher.close).toHaveBeenCalled();
    } finally {
      handle.close();
    }
  });

  it('does not watch a directory that git ignores', () => {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, '.gitignore'), 'build/\n');
    mkdirSync(join(repo, 'build', 'deep'), { recursive: true });
    writeFileSync(join(repo, 'build', 'deep', 'out.o'), '');
    mkdirSync(join(repo, 'src'));
    const made = fakeWatches();
    const handle = startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true });
    handle.close();

    expect(made.map((m) => m.path)).toContain(join(repo, 'src'));
    expect(made.some((m) => m.path.startsWith(join(repo, 'build')))).toBe(false);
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

  it('skips a subdirectory that cannot be watched and keeps watching the others', () => {
    mkdirSync(join(repo, 'locked'));
    mkdirSync(join(repo, 'src'));
    const watched: string[] = [];
    vi.mocked(fsWatch).mockImplementation((path) => {
      if (String(path) === join(repo, 'locked')) throw errnoError('EACCES');
      watched.push(String(path));
      return fakeWatcher() as unknown as ReturnType<typeof fsWatch>;
    });
    const onFatal = vi.fn();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const handle = startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true, onFatal });
      handle.close();

      expect(onFatal).not.toHaveBeenCalled();
      expect(watched).toContain(join(repo, 'src'));
      expect(watched).not.toContain(join(repo, 'locked'));
      expect(errors.mock.calls.some((call) => String(call[0]).includes('locked'))).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it('does not end the watch when a new directory is gone before it can be watched', () => {
    let onChange: ((event: string, name: string | null) => void) | undefined;
    vi.mocked(fsWatch).mockImplementation(((path: unknown, listener: unknown) => {
      if (String(path) === repo) onChange = listener as (event: string, name: string | null) => void;
      if (String(path) === join(repo, 'fresh')) throw errnoError('ENOENT');
      return fakeWatcher();
    }) as unknown as typeof fsWatch);
    const onFatal = vi.fn();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const handle = startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true, onFatal });
      mkdirSync(join(repo, 'fresh'));
      expect(() => onChange?.('rename', 'fresh')).not.toThrow();
      handle.close();

      expect(onFatal).not.toHaveBeenCalled();
      expect(errors.mock.calls.some((call) => String(call[0]).includes('fresh'))).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it('stops with onFatal when a subdirectory hits the watcher limit', () => {
    mkdirSync(join(repo, 'src'));
    vi.mocked(fsWatch).mockImplementation((path) => {
      if (String(path) === join(repo, 'src')) throw enospc();
      return fakeWatcher() as unknown as ReturnType<typeof fsWatch>;
    });
    const onFatal = vi.fn();

    startAiCommentWatch({ root: repo, omcRoot: join(repo, '.omc'), deliver: () => true, onFatal });

    expect(onFatal).toHaveBeenCalledTimes(1);
  });
});

describe('startAiCommentWatch with a directory created after the start', () => {
  it('sends an AI comment written into the new directory before its watch started', async () => {
    let onRootChange: ((event: string, name: string | null) => void) | undefined;
    vi.mocked(fsWatch).mockImplementation(((path: unknown, listener: unknown) => {
      if (String(path) === repo) onRootChange = listener as (event: string, name: string | null) => void;
      return fakeWatcher();
    }) as unknown as typeof fsWatch);
    const prompts: string[] = [];
    const handle = startAiCommentWatch({
      root: repo,
      omcRoot: join(repo, '.omc'),
      debounceMs: 0,
      deliver: ({ prompt }) => {
        prompts.push(prompt);
        return true;
      },
      onFatal: vi.fn(),
    });

    try {
      // The watcher sends only lines that differ from HEAD, so the watched directory has to be a repository.
      execFileSync('git', ['init', '-q'], { cwd: repo });
      mkdirSync(join(repo, 'fresh'));
      writeFileSync(join(repo, 'fresh', 'a.py'), '# add retry AI!\n');
      onRootChange?.('rename', 'fresh');
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(prompts.join('\n')).toContain('add retry');
    } finally {
      handle.close();
    }
  });
});
