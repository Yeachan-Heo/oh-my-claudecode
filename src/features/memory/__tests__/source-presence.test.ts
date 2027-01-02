import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import {
  isInsideDirectory,
  MIRROR_SOURCE_PREFIX,
  mirrorOf,
  mirrorPresence,
  mirrorSource,
  sourcesFor,
} from '../source-presence.js';

// Removing read access is not possible as root, and Windows has no read bit to remove.
const canLoseReadAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

let base: string;
let dir: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'source-presence-')));
  dir = join(base, 'project');
  mkdirSync(join(dir, 'docs'), { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('mirrorPresence', () => {
  it('a file that is there is present, missing once it is removed, and present again when it comes back', () => {
    const file = join(dir, 'docs', 'spec.md');
    writeFileSync(file, 'Refunds go to the card.\n');
    expect(mirrorPresence(file, dir)).toEqual({ state: 'present' });

    rmSync(file);
    expect(mirrorPresence(file, dir)).toEqual({ state: 'missing' });

    writeFileSync(file, 'Refunds go to the card within 30 days.\n');
    expect(mirrorPresence(file, dir)).toEqual({ state: 'present' });
  });

  it('a file whose folder is gone is missing, and so is a file under a step that is a file', () => {
    const file = join(dir, 'docs', 'spec.md');
    writeFileSync(file, 'text');
    rmSync(join(dir, 'docs'), { recursive: true });
    expect(mirrorPresence(file, dir)).toEqual({ state: 'missing' });

    writeFileSync(join(dir, 'notes'), 'not a folder');
    expect(mirrorPresence(join(dir, 'notes', 'spec.md'), dir)).toEqual({ state: 'missing' });
  });

  it.skipIf(!canLoseReadAccess)('a file without read permission is unknown, and is not taken for a missing file', () => {
    const file = join(dir, 'docs', 'spec.md');
    writeFileSync(file, 'text');
    chmodSync(file, 0o000);
    try {
      expect(mirrorPresence(file, dir).state).toBe('unknown');
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it('a path outside the project directory is refused, also when it climbs out with a step up', () => {
    writeFileSync(join(base, 'outside.md'), 'text');
    expect(mirrorPresence(join(base, 'outside.md'), dir).state).toBe('refused');
    expect(mirrorPresence(join(dir, '..', 'outside.md'), dir).state).toBe('refused');
    expect(mirrorPresence(join(base, 'missing.md'), dir).state).toBe('refused');
  });

  it('a relative path, a folder, and a call with no project directory are refused', () => {
    writeFileSync(join(dir, 'spec.md'), 'text');
    expect(mirrorPresence('spec.md', dir).state).toBe('refused');
    expect(mirrorPresence(join(dir, 'docs'), dir).state).toBe('refused');
    expect(mirrorPresence(join(dir, 'spec.md'), null).state).toBe('refused');
  });

  it('a Windows path is refused on every system when it is not in the project directory', () => {
    expect(mirrorPresence('C:\\Users\\ana\\notes\\spec.md', dir).state).toBe('refused');
  });

  it.skipIf(process.platform === 'win32')('a link is refused and never read through, as a file or as a folder on the way', () => {
    writeFileSync(join(base, 'secret.md'), 'text');
    symlinkSync(join(base, 'secret.md'), join(dir, 'docs', 'link.md'));
    expect(mirrorPresence(join(dir, 'docs', 'link.md'), dir).state).toBe('refused');

    mkdirSync(join(base, 'elsewhere'));
    writeFileSync(join(base, 'elsewhere', 'spec.md'), 'text');
    symlinkSync(join(base, 'elsewhere'), join(dir, 'linked'), 'dir');
    expect(mirrorPresence(join(dir, 'linked', 'spec.md'), dir).state).toBe('refused');
  });
});

describe('mirrorSource', () => {
  it('gives the source of a file that is there, and refuses a file that is not', () => {
    const file = join(dir, 'docs', 'spec.md');
    writeFileSync(file, 'text');
    expect(mirrorSource(file, dir)).toBe(`${MIRROR_SOURCE_PREFIX}${file}`);

    expect(() => mirrorSource(join(dir, 'docs', 'gone.md'), dir)).toThrow('does not exist');
    expect(() => mirrorSource(join(base, 'outside.md'), dir)).toThrow('outside the project directory');
  });
});

describe('Windows paths', () => {
  // The Windows rules are checked with the win32 path functions, so the case holds on every system.
  it('a file is inside a folder by its drive, its folder and its case, and a step up leaves the folder', () => {
    expect(isInsideDirectory('C:\\Users\\ana\\notes\\spec.md', 'c:\\users\\ANA', win32)).toBe(true);
    expect(isInsideDirectory('C:\\Users\\ana\\..\\bob\\spec.md', 'C:\\Users\\ana', win32)).toBe(false);
    expect(isInsideDirectory('D:\\notes\\spec.md', 'C:\\Users\\ana', win32)).toBe(false);
    expect(isInsideDirectory('C:\\Users\\ana', 'C:\\Users\\ana', win32)).toBe(false);
  });

  it('a mirror source keeps a Windows path whole, drive letter and colon included', () => {
    const file = 'C:\\Users\\ana\\notes\\spec.md';
    expect(mirrorOf([`${MIRROR_SOURCE_PREFIX}${file}`])).toBe(file);
  });
});

describe('mirrorOf and sourcesFor', () => {
  const mirror = `${MIRROR_SOURCE_PREFIX}/project/docs/spec.md`;

  it('reads the mirror of the sources, and none when there is none', () => {
    expect(mirrorOf(['session-1', mirror])).toBe('/project/docs/spec.md');
    expect(mirrorOf(['session-1', 'file:notes.md'])).toBeUndefined();
    expect(mirrorOf([MIRROR_SOURCE_PREFIX])).toBeUndefined();
  });

  it('keeps every source of the entry when the call gives neither a source nor a mirror', () => {
    expect(sourcesFor(['session-1', mirror], undefined, undefined)).toBeUndefined();
  });

  it('keeps the mirror of the entry when the call gives only a source, and replaces it when the call gives a new one', () => {
    expect(sourcesFor(['session-1', mirror], 'session-2', undefined)).toEqual(['session-2', mirror]);
    expect(sourcesFor(['session-1', mirror], undefined, `${MIRROR_SOURCE_PREFIX}/project/README.md`))
      .toEqual(['session-1', `${MIRROR_SOURCE_PREFIX}/project/README.md`]);
  });

  it('refuses a source that names a mirror, because a mirror is given as mirrors', () => {
    expect(() => sourcesFor([], mirror, undefined)).toThrow('given as mirrors');
  });
});
