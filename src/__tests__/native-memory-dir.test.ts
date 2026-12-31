// Native memory directory of Claude Code (scripts/lib/native-memory-dir.mjs) and the text before a write
// (scripts/lib/write-before.mjs). The config directory, the home directory and every settings file are temporary.
// No git or claude process runs.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeProjectPath } from '../../scripts/lib/encode-project-path.mjs';
import { locateNativeMemory, nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';
import { textBeforeWrite } from '../../scripts/lib/write-before.mjs';

const KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'CLAUDE_CONFIG_DIR',
  'OMC_CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'CLAUDE_CODE_PROJECT_DIR_NAME',
] as const;
const saved: Record<string, string | undefined> = {};
let box: string;
let home: string;
let config: string;

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  box = mkdtempSync(join(tmpdir(), 'native-memory-dir-'));
  home = join(box, 'home');
  config = join(box, 'claude-config');
  mkdirSync(home);
  mkdirSync(config);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(box, 'omc-home');
  process.env.CLAUDE_CONFIG_DIR = config;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(box, { recursive: true, force: true });
});

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

// A settings file of a directory: <dir>/.claude/<name>.
function settingsOf(dir: string, name: string, value: unknown): void {
  writeJson(join(dir, '.claude', name), value);
}

function userSettings(value: unknown): void {
  writeJson(join(config, 'settings.json'), value);
}

function makeDir(name: string): string {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeRepo(name: string): string {
  const repo = makeDir(name);
  mkdirSync(join(repo, '.git'));
  return repo;
}

// A linked worktree: a `.git` file names its git directory, whose commondir names the common git directory.
function makeWorktree(repo: string, name: string): string {
  const gitDir = join(repo, '.git', 'worktrees', name);
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, 'commondir'), '../..\n');
  const worktree = makeDir(name);
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
  return worktree;
}

// The store Claude Code names for a project root: <config>/projects/<encoded root>/memory.
function storeOf(root: string): string {
  return join(config, 'projects', encodeProjectPath(root), 'memory');
}

function makeStore(root: string): string {
  const store = storeOf(root);
  mkdirSync(store, { recursive: true });
  return store;
}

describe('native memory directory: project root', () => {
  it('uses the primary checkout of a linked worktree', () => {
    const repo = makeRepo('repo');
    const worktree = makeWorktree(repo, 'feature');
    makeStore(realpathSync(repo));
    expect(nativeMemoryDir(worktree)).toBe(storeOf(realpathSync(repo)));
  });

  it('uses the repository root for a subdirectory of a checkout', () => {
    const repo = makeRepo('repo');
    const deep = join(repo, 'src', 'deep');
    mkdirSync(deep, { recursive: true });
    expect(nativeMemoryDir(deep)).toBe(storeOf(repo));
  });

  it('names the store by the directory itself outside git, even when the directory does not exist', () => {
    const missing = join(box, 'missing');
    expect(locateNativeMemory(missing)).toEqual({ dir: storeOf(missing), reason: null });
  });

  it('ignores a project marker above a directory outside git', () => {
    const marked = makeDir('marked');
    writeFileSync(join(marked, 'package.json'), '{}');
    const session = join(marked, 'src');
    mkdirSync(session);
    expect(nativeMemoryDir(session)).toBe(storeOf(session));
  });

  it.skipIf(process.platform === 'win32')('uses the existing store under the real path when the given path is a symbolic link', () => {
    const plain = makeDir('plain');
    const link = join(box, 'link');
    symlinkSync(plain, link);
    const store = makeStore(realpathSync(plain));
    expect(nativeMemoryDir(link)).toBe(store);
  });
});

describe('native memory directory: settings order', () => {
  it('reads local settings first, then project settings, then user settings', () => {
    const local = makeDir('local-first');
    settingsOf(local, 'settings.local.json', { autoMemoryEnabled: false });
    settingsOf(local, 'settings.json', { autoMemoryEnabled: true });
    userSettings({ autoMemoryEnabled: true });
    expect(locateNativeMemory(local)).toEqual({ dir: null, reason: 'off' });

    const project = makeDir('project-first');
    settingsOf(project, 'settings.json', { autoMemoryEnabled: false });
    userSettings({ autoMemoryEnabled: true });
    expect(locateNativeMemory(project)).toEqual({ dir: null, reason: 'off' });

    const user = makeDir('user-only');
    userSettings({ autoMemoryEnabled: false });
    expect(locateNativeMemory(user)).toEqual({ dir: null, reason: 'off' });

    const localOn = makeDir('local-on');
    settingsOf(localOn, 'settings.local.json', { autoMemoryEnabled: true });
    userSettings({ autoMemoryEnabled: false });
    expect(locateNativeMemory(localOn).reason).toBeNull();
  });

  it('reads the settings of the session directory before those of its repository root within one kind', () => {
    const repo = makeRepo('repo');
    const session = join(repo, 'src');
    mkdirSync(session, { recursive: true });
    settingsOf(session, 'settings.local.json', { autoMemoryEnabled: true });
    settingsOf(repo, 'settings.local.json', { autoMemoryEnabled: false });
    expect(locateNativeMemory(session).reason).toBeNull();
  });
});

describe('native memory directory: switches and directories', () => {
  it('is off when CLAUDE_CODE_DISABLE_AUTO_MEMORY is 1, whatever the settings say', () => {
    const plain = makeDir('plain');
    userSettings({ autoMemoryEnabled: true });
    expect(locateNativeMemory(plain, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })).toEqual({ dir: null, reason: 'off' });
  });

  it('does not use a directory that the project settings name', () => {
    const plain = makeDir('plain');
    settingsOf(plain, 'settings.json', { autoMemoryDirectory: join(box, 'elsewhere') });
    expect(locateNativeMemory(plain)).toEqual({ dir: null, reason: 'project-settings' });
  });

  it('does not use a directory that the local settings name', () => {
    const plain = makeDir('plain');
    settingsOf(plain, 'settings.local.json', { autoMemoryDirectory: join(box, 'elsewhere') });
    expect(locateNativeMemory(plain)).toEqual({ dir: null, reason: 'project-settings' });
  });

  it('gives off before project-settings when the project switches memory off', () => {
    const plain = makeDir('plain');
    settingsOf(plain, 'settings.json', { autoMemoryDirectory: join(box, 'elsewhere'), autoMemoryEnabled: false });
    expect(locateNativeMemory(plain)).toEqual({ dir: null, reason: 'off' });
  });

  it('uses an absolute autoMemoryDirectory of the user settings', () => {
    const plain = makeDir('plain');
    const memory = join(box, 'user-memory');
    userSettings({ autoMemoryDirectory: memory });
    expect(locateNativeMemory(plain)).toEqual({ dir: memory, reason: null });
  });

  it('expands ~/ in the autoMemoryDirectory of the user settings against the home directory', () => {
    const plain = makeDir('plain');
    userSettings({ autoMemoryDirectory: '~/memories' });
    expect(nativeMemoryDir(plain)).toBe(join(home, 'memories'));
  });

  it('ignores a relative autoMemoryDirectory of the user settings', () => {
    const plain = makeDir('plain');
    userSettings({ autoMemoryDirectory: 'memories' });
    expect(nativeMemoryDir(plain)).toBe(storeOf(plain));
  });
});

describe('native memory directory: CLAUDE_CODE_PROJECT_DIR_NAME', () => {
  it('names the project directory when the name is valid and CLAUDE_CONFIG_DIR is set', () => {
    const plain = makeDir('plain');
    expect(nativeMemoryDir(plain, { CLAUDE_CODE_PROJECT_DIR_NAME: 'my-proj_1' })).toBe(
      join(config, 'projects', 'my-proj_1', 'memory'),
    );
  });

  it('ignores a valid name when CLAUDE_CONFIG_DIR is not set and uses the default store', () => {
    const plain = makeDir('plain');
    delete process.env.CLAUDE_CONFIG_DIR;
    expect(nativeMemoryDir(plain, { CLAUDE_CODE_PROJECT_DIR_NAME: 'my-proj_1' })).toBe(
      join(home, '.claude', 'projects', encodeProjectPath(plain), 'memory'),
    );
  });

  it.each(['', 'bad/name', 'dot.name', 'space name', 'x'.repeat(65)])('ignores the invalid name %j', (name) => {
    const plain = makeDir('plain');
    expect(nativeMemoryDir(plain, { CLAUDE_CODE_PROJECT_DIR_NAME: name })).toBe(storeOf(plain));
  });
});

describe('native memory directory: damaged settings', () => {
  it('reads a damaged local settings file as empty', () => {
    const plain = makeDir('plain');
    mkdirSync(join(plain, '.claude'), { recursive: true });
    writeFileSync(join(plain, '.claude', 'settings.local.json'), '{"autoMemoryEnabled": fal');
    expect(nativeMemoryDir(plain)).toBe(storeOf(plain));
  });

  it('reads a damaged user settings file as empty, so the memory stays on', () => {
    const plain = makeDir('plain');
    writeFileSync(join(config, 'settings.json'), '{');
    expect(locateNativeMemory(plain)).toEqual({ dir: storeOf(plain), reason: null });
  });

  it.each([[false], null, 'off'])('reads settings that are not an object (%j) as empty', (value) => {
    const plain = makeDir('plain');
    userSettings(value);
    expect(locateNativeMemory(plain)).toEqual({ dir: storeOf(plain), reason: null });
  });
});

describe('textBeforeWrite', () => {
  it('returns the text of originalFile, an empty string included', () => {
    expect(textBeforeWrite({ type: 'update', originalFile: 'A\n' })).toBe('A\n');
    expect(textBeforeWrite({ originalFile: '' })).toBe('');
  });

  it('returns null for a create without originalFile', () => {
    expect(textBeforeWrite({ type: 'create', content: 'A\n' })).toBeNull();
  });

  it('gives the text of originalFile before the create type', () => {
    expect(textBeforeWrite({ type: 'create', originalFile: 'A\n' })).toBe('A\n');
  });

  it('returns undefined when there is no originalFile and the type is not create', () => {
    expect(textBeforeWrite({ type: 'update' })).toBeUndefined();
    expect(textBeforeWrite({})).toBeUndefined();
    expect(textBeforeWrite({ type: 'update', originalFile: null })).toBeUndefined();
  });

  it.each([null, undefined, 'text', 5, true])('returns undefined for a response that is not an object: %j', (value) => {
    expect(textBeforeWrite(value)).toBeUndefined();
  });
});

