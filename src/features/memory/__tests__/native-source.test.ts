// Notes of the Claude Code auto memory directory (src/features/memory/native-source.ts). Every home, config and project
// directory is temporary. git runs only where a project holds a `.git` entry; no claude process runs.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeMemoryDir } from '../../../../scripts/lib/native-memory-dir.mjs';
import { readNativeMemoryEntries } from '../native-source.js';
import { grantProjectConsent, ProjectRegistryError, registerProject, resolveProject } from '../projects.js';

const failing = vi.hoisted(() => ({ name: '' }));

// Reading the file named in `failing` throws, as a file that cannot be read does.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = (path: unknown, ...rest: unknown[]) => {
    if (failing.name !== '' && String(path).endsWith(failing.name)) {
      throw Object.assign(new Error('EIO: test read failure'), { code: 'EIO' });
    }
    return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  };
  return { ...actual, readFileSync };
});

const KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'CLAUDE_CODE_PROJECT_DIR_NAME',
] as const;
const saved: Record<string, string | undefined> = {};
const WHEN = new Date('2026-12-30T12:00:00Z');
let box: string;
let config: string;

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  box = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-source-')));
  config = join(box, 'claude-config');
  mkdirSync(config);
  process.env.HOME = join(box, 'home');
  process.env.USERPROFILE = join(box, 'home');
  process.env.OMC_HOME = join(box, 'omc-home');
  process.env.CLAUDE_CONFIG_DIR = config;
});

afterEach(() => {
  failing.name = '';
  vi.restoreAllMocks();
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(box, { recursive: true, force: true });
});

function writeFile(file: string, text: string, when: Date = WHEN): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, when, when);
}

function writeJson(file: string, value: unknown): void {
  writeFile(file, JSON.stringify(value));
}

// A project directory (outside git) and the memory directory Claude Code uses for it.
function makeProject(name: string): { project: string; memory: string } {
  const project = join(box, name);
  mkdirSync(project, { recursive: true });
  const memory = nativeMemoryDir(project) as string;
  return { project, memory };
}

function ids(entries: { id: string }[]): string[] {
  return entries.map((entry) => entry.id);
}

// Runs git with a test identity, so that commits need no global configuration.
function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

// A repository with one commit, so that it can have linked worktrees and submodules.
function makeRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['commit', '--allow-empty', '-q', '-m', 'init']);
}

describe('readNativeMemoryEntries', () => {
  it('returns the notes in file name order with title, body, date and origin', () => {
    const { project, memory } = makeProject('project');
    writeFile(join(memory, 'b.md'), '---\nname: "Beta note"\ndescription: second\ntype: project\n---\n\nBody of beta.\n', new Date('2026-12-31T23:30:00Z'));
    writeFile(join(memory, 'a.md'), 'Body of alpha.\n', new Date('2026-12-30T12:00:00Z'));

    expect(readNativeMemoryEntries(project)).toEqual([
      { id: 'a.md', title: 'a', body: 'Body of alpha.', date: '2026-12-30', origin: 'agent' },
      { id: 'b.md', title: 'Beta note', body: 'Body of beta.', date: '2026-12-31', origin: 'agent' },
    ]);
  });

  it('reads the name of a CRLF frontmatter without its line ending and keeps the CRLF inside the body', () => {
    const { project, memory } = makeProject('project');
    writeFile(join(memory, 'crlf.md'), '---\r\nname: Windows note\r\n---\r\n\r\nLine one\r\nLine two\r\n');

    expect(readNativeMemoryEntries(project)).toEqual([
      { id: 'crlf.md', title: 'Windows note', body: 'Line one\r\nLine two', date: '2026-12-30', origin: 'agent' },
    ]);
  });

  it('uses the whole text as the body when there is no frontmatter, and the file name as the title', () => {
    const { project, memory } = makeProject('project');
    writeFile(join(memory, 'plain.md'), 'Plain text note\nsecond line\n');

    expect(readNativeMemoryEntries(project)).toEqual([
      { id: 'plain.md', title: 'plain', body: 'Plain text note\nsecond line', date: '2026-12-30', origin: 'agent' },
    ]);
  });

  it('falls back to the file name when the frontmatter name is empty', () => {
    const { project, memory } = makeProject('project');
    writeFile(join(memory, 'empty-name.md'), '---\nname: ""\n---\nText after an empty name\n');

    expect(readNativeMemoryEntries(project)).toEqual([
      { id: 'empty-name.md', title: 'empty-name', body: 'Text after an empty name', date: '2026-12-30', origin: 'agent' },
    ]);
  });

  it('skips the index, hidden files, files that are not Markdown notes, and folders', () => {
    const { project, memory } = makeProject('project');
    writeFile(join(memory, 'MEMORY.md'), 'index');
    writeFile(join(memory, '.hidden.md'), 'hidden');
    writeFile(join(memory, 'notes.txt'), 'text');
    writeFile(join(memory, 'kept.md'), 'kept');
    mkdirSync(join(memory, 'folder.md'));

    expect(ids(readNativeMemoryEntries(project))).toEqual(['kept.md']);
  });

  it.skipIf(process.platform === 'win32')('skips a symbolic link without reading its target', () => {
    const { project, memory } = makeProject('project');
    const outside = join(box, 'outside.md');
    writeFile(outside, 'secret outside the memory directory');
    mkdirSync(memory, { recursive: true });
    symlinkSync(outside, join(memory, 'linked.md'));
    writeFile(join(memory, 'kept.md'), 'kept');

    const entries = readNativeMemoryEntries(project);
    expect(ids(entries)).toEqual(['kept.md']);
    expect(JSON.stringify(entries)).not.toContain('secret outside');
  });

  it('skips a hard link, a file with a second name', () => {
    const { project, memory } = makeProject('project');
    const original = join(box, 'original.md');
    writeFile(original, 'shared text');
    mkdirSync(memory, { recursive: true });
    linkSync(original, join(memory, 'linked.md'));
    writeFile(join(memory, 'kept.md'), 'kept');

    expect(ids(readNativeMemoryEntries(project))).toEqual(['kept.md']);
  });

  it('skips a file larger than the limit and keeps one of exactly the limit', () => {
    const { project, memory } = makeProject('project');
    const limit = 256 * 1024;
    writeFile(join(memory, 'too-big.md'), 'x'.repeat(limit + 1));
    writeFile(join(memory, 'at-limit.md'), 'x'.repeat(limit));

    expect(ids(readNativeMemoryEntries(project))).toEqual(['at-limit.md']);
  });

  it('returns the other notes when one file cannot be read, and logs that file', () => {
    const { project, memory } = makeProject('project');
    writeFile(join(memory, 'a-good.md'), 'good');
    writeFile(join(memory, 'b-broken.md'), 'broken');
    writeFile(join(memory, 'c-good.md'), 'good too');
    failing.name = 'b-broken.md';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(ids(readNativeMemoryEntries(project))).toEqual(['a-good.md', 'c-good.md']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('native memory file b-broken.md');
  });

  it('returns nothing and writes nothing when the memory directory does not exist', () => {
    const { project, memory } = makeProject('project');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(readNativeMemoryEntries(project)).toEqual([]);
    expect(existsSync(memory)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns nothing when the memory directory exists but holds no notes', () => {
    const { project, memory } = makeProject('project');
    mkdirSync(memory, { recursive: true });

    expect(readNativeMemoryEntries(project)).toEqual([]);
  });

  it('returns nothing when the memory directory is a file', () => {
    const { project, memory } = makeProject('project');
    writeFile(memory, 'not a folder');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(readNativeMemoryEntries(project)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns nothing when the environment switches the auto memory off', () => {
    const { project, memory } = makeProject('project');
    writeFile(join(memory, 'kept.md'), 'kept');

    expect(readNativeMemoryEntries(project, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })).toEqual([]);
  });

  it('returns nothing when the user settings switch the auto memory off', () => {
    const { project, memory } = makeProject('project');
    writeFile(join(memory, 'kept.md'), 'kept');
    writeJson(join(config, 'settings.json'), { autoMemoryEnabled: false });

    expect(readNativeMemoryEntries(project)).toEqual([]);
  });

  it('returns nothing when the project settings name another memory directory', () => {
    const { project } = makeProject('project');
    const elsewhere = join(box, 'elsewhere');
    writeFile(join(elsewhere, 'kept.md'), 'kept');
    writeJson(join(project, '.claude', 'settings.json'), { autoMemoryDirectory: elsewhere });

    expect(readNativeMemoryEntries(project)).toEqual([]);
  });

  it('reads only the notes of the given project', () => {
    const { project, memory } = makeProject('project');
    const other = makeProject('other');
    writeFile(join(memory, 'mine.md'), 'mine');
    writeFile(join(other.memory, 'theirs.md'), 'theirs');

    expect(ids(readNativeMemoryEntries(project))).toEqual(['mine.md']);
  });

  it('returns nothing for any project when the user settings name one memory directory for every project', () => {
    const shared = join(box, 'shared');
    writeFile(join(shared, 'shared.md'), 'shared');
    writeJson(join(config, 'settings.json'), { autoMemoryDirectory: shared });
    const { project } = makeProject('project');
    const other = makeProject('other');

    expect(readNativeMemoryEntries(project)).toEqual([]);
    expect(readNativeMemoryEntries(other.project)).toEqual([]);
  });

  it('returns nothing when the environment names the folder of a session, and does not read the folder without the name', () => {
    const named = join(config, 'projects', 'session', 'memory');
    writeFile(join(named, 'session.md'), 'notes of the session');
    const { project, memory } = makeProject('other');
    writeFile(join(memory, 'other.md'), 'notes of the other project');

    expect(readNativeMemoryEntries(project, { CLAUDE_CODE_PROJECT_DIR_NAME: 'session' })).toEqual([]);
  });

  it('returns nothing when the process environment names the folder of a session', () => {
    const named = join(config, 'projects', 'session', 'memory');
    writeFile(join(named, 'session.md'), 'notes of the session');
    const { project, memory } = makeProject('other');
    writeFile(join(memory, 'other.md'), 'notes of the other project');
    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'session';

    expect(readNativeMemoryEntries(project)).toEqual([]);
  });

  it('returns nothing when the .git file of the project names the git directory of another repository', () => {
    const { project, memory } = makeProject('borrowing');
    writeFile(join(memory, 'kept.md'), 'kept');
    expect(ids(readNativeMemoryEntries(project))).toEqual(['kept.md']);

    const lent = join(box, 'lent');
    execFileSync('git', ['init', '-q', lent], { stdio: 'ignore' });
    writeFile(join(nativeMemoryDir(lent) as string, 'secret.md'), 'secret of another project');
    writeFileSync(join(project, '.git'), `gitdir: ${join(lent, '.git')}\n`);

    // The project would read the notes of lent without the refusal; the test is only meaningful while that holds.
    expect(nativeMemoryDir(project)).toBe(nativeMemoryDir(lent));

    expect(readNativeMemoryEntries(project)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('returns nothing when the .git link of the project names the git directory of another repository', () => {
    const { project, memory } = makeProject('linked');
    writeFile(join(memory, 'kept.md'), 'kept');
    const lent = join(box, 'lent');
    makeRepo(lent);
    grantProjectConsent(lent);
    symlinkSync(join(lent, '.git'), join(project, '.git'), 'dir');

    expect(readNativeMemoryEntries(project)).toEqual([]);
    expect(() => registerProject(project)).toThrow(ProjectRegistryError);
    expect(resolveProject(lent)?.consent).toBe(true);
  });

  it('returns nothing when the .git directory of the project names another common directory through commondir', () => {
    const { project, memory } = makeProject('common');
    writeFile(join(memory, 'kept.md'), 'kept');
    const lent = join(box, 'lent');
    makeRepo(lent);
    const admin = join(project, '.git');
    mkdirSync(admin);
    writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(admin, 'commondir'), `${join(lent, '.git')}\n`);

    expect(readNativeMemoryEntries(project)).toEqual([]);
  });

  it('returns nothing when the .git file of the project names the administrative directory of a worktree that still exists', () => {
    const lent = join(box, 'lent');
    const worktree = join(box, 'lent-wt');
    const project = join(box, 'borrowing');
    makeRepo(lent);
    git(lent, ['worktree', 'add', '-q', '-b', 'feature', worktree]);
    mkdirSync(project);
    writeFile(join(nativeMemoryDir(lent) as string, 'secret.md'), 'secret of another project');
    writeFileSync(join(project, '.git'), `gitdir: ${join(lent, '.git', 'worktrees', 'lent-wt')}\n`);

    expect(readNativeMemoryEntries(project)).toEqual([]);
    expect(() => registerProject(project)).toThrow(ProjectRegistryError);
  });

  it('reads the notes of a linked worktree from the memory of its repository', () => {
    const lent = join(box, 'lent');
    const worktree = join(box, 'lent-wt');
    makeRepo(lent);
    git(lent, ['worktree', 'add', '-q', '-b', 'feature', worktree]);
    writeFile(join(nativeMemoryDir(lent) as string, 'shared.md'), 'shared note');

    expect(ids(readNativeMemoryEntries(worktree))).toEqual(['shared.md']);
  });

  it('reads the notes of a submodule from its own memory, not from the superproject', () => {
    const lib = join(box, 'lib');
    const parent = join(box, 'parent');
    makeRepo(lib);
    makeRepo(parent);
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib']);
    const submodule = join(parent, 'vendor', 'lib');
    writeFile(join(nativeMemoryDir(parent) as string, 'parent.md'), 'parent note');
    writeFile(join(nativeMemoryDir(submodule) as string, 'own.md'), 'own note');

    expect(ids(readNativeMemoryEntries(submodule))).toEqual(['own.md']);
  });

  it('reads the project folder when the name variable is not a valid folder name', () => {
    const { project, memory } = makeProject('other');
    writeFile(join(memory, 'other.md'), 'notes of the other project');

    expect(ids(readNativeMemoryEntries(project, { CLAUDE_CODE_PROJECT_DIR_NAME: 'not a name!' }))).toEqual(['other.md']);
  });
});
