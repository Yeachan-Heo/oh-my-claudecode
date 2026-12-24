import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findMediaPaths } from '../../scripts/lib/media-paths.mjs';

// Layout: <root>/outside.mp3 and <root>/far/far.mp3 lie beside the working directory <root>/project, not under it.
describe('findMediaPaths', () => {
  let root;
  let project;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-media-paths-'));
    project = join(root, 'project');
    mkdirSync(project);
    mkdirSync(join(root, 'far'));
    writeFileSync(join(root, 'outside.mp3'), 'x');
    writeFileSync(join(root, 'far', 'far.mp3'), 'x');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('finds a file named under the working directory', () => {
    writeFileSync(join(project, 'clip.mp3'), 'x');
    expect(findMediaPaths('listen clip.mp3', project).map((item) => item.path)).toEqual([join(project, 'clip.mp3')]);
  });

  it('refuses a relative name that climbs out of the working directory', () => {
    expect(findMediaPaths('listen ../outside.mp3', project)).toEqual([]);
  });

  it('accepts an absolute path to a file the user owns outside the working directory', () => {
    const far = join(root, 'far', 'far.mp3');
    expect(findMediaPaths(`listen ${far}`, project).map((item) => item.path)).toEqual([far]);
  });

  it('refuses a symbolic link inside the working directory whose target is outside it and outside home', () => {
    symlinkSync(join(root, 'far', 'far.mp3'), join(project, 'link.mp3'));
    expect(findMediaPaths('listen link.mp3', project)).toEqual([]);
  });

  it('accepts a symbolic link whose target is under the working directory', () => {
    writeFileSync(join(project, 'real.mp3'), 'x');
    symlinkSync(join(project, 'real.mp3'), join(project, 'alias.mp3'));
    expect(findMediaPaths('listen alias.mp3', project).map((item) => item.path)).toEqual([join(project, 'alias.mp3')]);
  });
});
