import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { movedProjectName } from '../../scripts/lib/auto-memory-store.mjs';
import { nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';
import { checkProjectMove, folderKey, settleProjectMove } from '../../scripts/lib/project-move.mjs';

let base: string;
let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  base = realpathSync(mkdtempSync(join(tmpdir(), 'project-move-')));
  process.env.OMC_HOME = join(base, 'omc-home');
  process.env.CLAUDE_CONFIG_DIR = join(base, 'claude');
  process.env.OMC_PROJECT_MOVE = '1';
  delete process.env.OMC_STATE_DIR;
  delete process.env.CLAUDE_PROJECT_DIR;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(base, { recursive: true, force: true });
});

const check = (dir: string) => checkProjectMove({ directory: dir, omcRoot: join(dir, '.omc'), env: process.env });
const settle = (dir: string, mode: 'relocated' | 'dismissed') =>
  settleProjectMove({ directory: dir, omcRoot: join(dir, '.omc'), env: process.env, mode });

// A git checkout is a folder with a .git directory: enough for the record, which lives in that directory.
function gitProject(name: string): string {
  const dir = join(base, name);
  mkdirSync(join(dir, '.git'), { recursive: true });
  return dir;
}

// Claude Code's memory folder of a project, outside the project; written the way Claude Code leaves it.
function memoryOf(dir: string): string {
  const memory = nativeMemoryDir(dir, process.env);
  if (memory === null) throw new Error(`no memory folder for ${dir}`);
  return memory;
}

function writeMemory(dir: string, text = 'A\n'): string {
  const memory = memoryOf(dir);
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, 'MEMORY.md'), text);
  return memory;
}

describe('project move detection', () => {
  it('proposes the old path after a rename, with the file count', () => {
    const a = gitProject('a');
    writeMemory(a);
    const aReal = realpathSync(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    const move = check(b);

    expect(move?.to.path).toBe(realpathSync(b));
    expect(move?.sources.map((source) => source.path)).toEqual([aReal]);
    expect(move?.memoryFiles).toBe(1);
  });

  it('treats a copy of a project as no move and creates no memory folder for the copy', () => {
    const a = gitProject('a');
    writeMemory(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    cpSync(a, b, { recursive: true });

    expect(check(b)).toBeNull();
    expect(existsSync(memoryOf(b))).toBe(false);
  });

  it('proposes nothing for a rename when there is no old memory', () => {
    const a = gitProject('a');
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);

    expect(check(b)).toBeNull();
  });

  it('names the old path when a link now points from it to the new folder', () => {
    const a = gitProject('a');
    writeMemory(a);
    const aReal = realpathSync(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    expect(check(b)).not.toBeNull();

    symlinkSync(b, a);
    const move = check(b);

    expect(move?.sources.map((source) => source.path)).toEqual([aReal]);
  });

  it('keeps every old path that still holds memory, in the order of the moves', () => {
    const a = gitProject('a');
    writeMemory(a);
    const aReal = realpathSync(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    writeMemory(b, 'B\n');
    const bReal = realpathSync(b);
    expect(check(b)).not.toBeNull();

    const c = join(base, 'c');
    renameSync(b, c);
    const move = check(c);

    expect(move?.sources.map((source) => source.path)).toEqual([aReal, bReal]);
  });

  it('proposes the path that was current before a relocation, after the project returns to it', () => {
    const a = gitProject('a');
    writeMemory(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    const bReal = realpathSync(b);
    expect(check(b)).not.toBeNull();
    settle(b, 'relocated');
    writeMemory(b, 'B\nC\n');

    renameSync(b, a);
    const move = check(a);

    expect(move?.sources.map((source) => source.path)).toEqual([bReal]);
  });

  it('stays quiet for a dismissed pair in both directions, and proposes again for a new folder', () => {
    const a = gitProject('a');
    writeMemory(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    expect(check(b)).not.toBeNull();
    settle(b, 'dismissed');
    expect(check(b)).toBeNull();

    renameSync(b, a);
    expect(check(a)).toBeNull();

    const c = join(base, 'c');
    renameSync(a, c);
    expect(check(c)).not.toBeNull();
  });

  it('proposes nothing for a linked worktree and writes no record', () => {
    const dir = join(base, 'worktree');
    mkdirSync(dir);
    writeFileSync(join(dir, '.git'), 'gitdir: /somewhere/else\n');

    expect(check(dir)).toBeNull();
    expect(existsSync(join(base, 'omc-home', 'state', 'project-paths.json'))).toBe(false);
  });

  it('keeps the old path for a folder outside git, after a rename', () => {
    const a = join(base, 'a');
    mkdirSync(a);
    writeMemory(a);
    const aReal = realpathSync(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    const move = check(b);

    expect(move?.sources.map((source) => source.path)).toEqual([aReal]);
    expect(existsSync(join(b, '.omc'))).toBe(false);
  });

  it('finds the old OMC auto memory of a project that has no Claude Code memory', () => {
    const a = gitProject('a');
    const summary = join(a, '.omc', 'auto-memory', movedProjectName(a));
    mkdirSync(summary, { recursive: true });
    writeFileSync(join(summary, 'memory_summary.md'), 'Old summary\n');
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    const move = check(b);

    expect(move?.sources).toHaveLength(1);
    expect(move?.memoryFiles).toBe(0);
  });

  it('writes nothing unless OMC_PROJECT_MOVE is 1', () => {
    for (const value of [undefined, '0']) {
      if (value === undefined) delete process.env.OMC_PROJECT_MOVE;
      else process.env.OMC_PROJECT_MOVE = value;

      const a = gitProject(`a-${value ?? 'unset'}`);
      writeMemory(a);
      expect(check(a)).toBeNull();
      const b = join(base, `b-${value ?? 'unset'}`);
      renameSync(a, b);
      expect(check(b)).toBeNull();
      settle(b, 'dismissed');

      expect(existsSync(join(b, '.git', 'omc-project-path.json'))).toBe(false);
      expect(existsSync(join(base, 'omc-home', 'state', 'project-paths.json'))).toBe(false);
    }
  });
});

describe('folderKey', () => {
  it('has no key without a birth time, and keys a folder by inode and birth time', () => {
    expect(folderKey({ ino: 5n, birthtimeNs: 0n })).toBeNull();
    expect(folderKey({ ino: 5n, birthtimeNs: 7n })).toBe('5:7');
  });
});
