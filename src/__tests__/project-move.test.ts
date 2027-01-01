import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { movedProjectName } from '../../scripts/lib/auto-memory-store.mjs';
import { encodeProjectPath } from '../../scripts/lib/encode-project-path.mjs';
import { nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';
import { checkProjectMove, folderKey, placeOf, settleProjectMove } from '../../scripts/lib/project-move.mjs';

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
const checkReadOnly = (dir: string) => checkProjectMove({ directory: dir, omcRoot: join(dir, '.omc'), env: process.env, readOnly: true });
const settle = (dir: string, mode: 'relocated' | 'dismissed', from?: string) =>
  settleProjectMove(dir, 'test', mode, from === undefined ? { env: process.env } : { env: process.env, from });
const recordFileOf = (dir: string) => join(dir, '.git', 'omc-project-path.json');
const recordOf = (dir: string) => JSON.parse(readFileSync(recordFileOf(dir), 'utf8'));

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

  it('keeps the recorded memory folder when the folder that now stands for it does not exist', () => {
    const a = gitProject('a');
    const memory = writeMemory(a);
    expect(check(a)).toBeNull();

    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'elsewhere';
    expect(check(a)).toBeNull();
    expect(recordOf(a).current.memoryDir).toBe(memory);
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

describe('project move records', () => {
  it('reads the proposal with readOnly without writing, and the next writing check still finds the move', () => {
    const a = gitProject('a');
    writeMemory(a);
    const aReal = realpathSync(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    const before = readFileSync(recordFileOf(b), 'utf8');

    const quiet = checkReadOnly(b);
    expect(quiet?.sources.map((source) => source.path)).toEqual([aReal]);
    expect(quiet?.memoryFiles).toBe(1);
    expect(readFileSync(recordFileOf(b), 'utf8')).toBe(before);

    expect(check(b)?.sources.map((source) => source.path)).toEqual([aReal]);
  });

  it('writes nothing with readOnly when the project has no record yet', () => {
    const a = gitProject('a');
    writeMemory(a);

    expect(checkReadOnly(a)).toBeNull();
    expect(existsSync(recordFileOf(a))).toBe(false);
  });

  it('settles only the source given as from', () => {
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
    expect(check(c)?.sources.map((source) => source.path)).toEqual([aReal, bReal]);

    expect(settle(c, 'relocated', aReal)).toBe(true);
    expect(check(c)?.sources.map((source) => source.path)).toEqual([bReal]);
  });

  it('writes nothing when from is not a source of the record', () => {
    const a = gitProject('a');
    writeMemory(a);
    const aReal = realpathSync(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    const before = readFileSync(recordFileOf(b), 'utf8');

    expect(settle(b, 'relocated', join(base, 'nowhere'))).toBe(false);
    expect(readFileSync(recordFileOf(b), 'utf8')).toBe(before);
    expect(check(b)?.sources.map((source) => source.path)).toEqual([aReal]);
  });

  it('returns false for a project without a record', () => {
    expect(settle(join(base, 'never'), 'relocated')).toBe(false);
    expect(existsSync(join(base, 'omc-home', 'state', 'project-paths.json'))).toBe(false);
  });

  it('settles an existing record whatever OMC_PROJECT_MOVE is', () => {
    const a = gitProject('a');
    writeMemory(a);
    expect(check(a)).toBeNull();

    const b = join(base, 'b');
    renameSync(a, b);
    expect(check(b)).not.toBeNull();

    process.env.OMC_PROJECT_MOVE = '0';
    expect(settle(b, 'dismissed')).toBe(true);
    process.env.OMC_PROJECT_MOVE = '1';

    expect(check(b)).toBeNull();
  });

  it('keeps the OMC state folder of a checkout when a later check runs without OMC_STATE_DIR', () => {
    const a = gitProject('a');
    const aOmc = join(a, '.omc');
    expect(check(a)).toBeNull();
    expect(recordOf(a).current.omcRoot).toBeNull();

    process.env.OMC_STATE_DIR = join(base, 'state');
    expect(check(a)).toBeNull();
    expect(recordOf(a).current.omcRoot).toBe(aOmc);

    delete process.env.OMC_STATE_DIR;
    expect(check(a)).toBeNull();
    expect(recordOf(a).current.omcRoot).toBe(aOmc);
  });
});

describe('placeOf', () => {
  it('places a path that no longer exists by the realpath of its nearest existing folder', () => {
    const missing = join(base, 'gone', 'shop');

    expect(placeOf(missing, { omcRoot: join(base, 'omc') }).path).toBe(join(realpathSync(base), 'gone', 'shop'));
  });

  it('keeps a link at the old path as the old path, not the folder it points to', () => {
    const now = join(base, 'shop-api');
    mkdirSync(now);
    const old = join(base, 'shop');
    symlinkSync(now, old);

    expect(placeOf(old, { omcRoot: join(base, 'omc'), git: false }).path).toBe(join(realpathSync(base), 'shop'));
  });

  it('takes the memory folder of the old path from its text, not from a repository above it', () => {
    mkdirSync(join(base, '.git'));
    const old = join(base, 'work', 'shop');

    expect(placeOf(old, { omcRoot: join(base, 'omc'), git: false }).memoryDir).toBe(
      join(process.env.CLAUDE_CONFIG_DIR ?? '', 'projects', encodeProjectPath(old), 'memory'),
    );
  });

  it('takes the memory folder of the old path from its text while the automatic memory is switched off', () => {
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    const old = join(base, 'work', 'shop');

    expect(placeOf(old, { omcRoot: join(base, 'omc'), git: false }).memoryDir).toBe(
      join(process.env.CLAUDE_CONFIG_DIR ?? '', 'projects', encodeProjectPath(old), 'memory'),
    );
  });

  it('takes the kind of a path from the caller when the old folder is gone', () => {
    const old = join(base, 'shop');
    const omcRoot = join(base, 'state', 'shop-hash');
    process.env.OMC_STATE_DIR = join(base, 'state');

    expect(placeOf(old, { omcRoot, git: true }).omcRoot).toBe(omcRoot);
    expect(placeOf(old, { omcRoot, git: false }).omcRoot).toBeNull();
    expect(placeOf(old, { omcRoot, git: false }).projectMemory).not.toBeNull();
  });
});

describe('folderKey', () => {
  const stats = (over: Partial<Parameters<typeof folderKey>[0]>) => ({ ino: 5n, birthtimeNs: 7n, ctimeNs: 9n, mtimeNs: 9n, ...over });

  it('has no key without a birth time, and keys a folder by inode and birth time', () => {
    expect(folderKey(stats({ birthtimeNs: 0n }))).toBeNull();
    expect(folderKey(stats({ birthtimeNs: 7n }))).toBe('5:7');
  });

  it('has no key when the birth time is the change time and the folder changed after its last write', () => {
    expect(folderKey(stats({ birthtimeNs: 9n, ctimeNs: 9n, mtimeNs: 3n }))).toBeNull();
  });

  it('keeps the key of an unchanged new folder, and of a folder whose birth time differs from its change time', () => {
    expect(folderKey(stats({ birthtimeNs: 9n, ctimeNs: 9n, mtimeNs: 9n }))).toBe('5:9');
    expect(folderKey(stats({ birthtimeNs: 7n, ctimeNs: 9n, mtimeNs: 3n }))).toBe('5:7');
  });
});
