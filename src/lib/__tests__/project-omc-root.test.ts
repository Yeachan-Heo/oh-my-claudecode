import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { projectOmcRoot } from '../worktree-paths.js';

// The .omc root of a project for the files a tool writes: the repository's .omc inside git (also from a subdirectory),
// and <project>/.omc outside git. The home directory is never the root of a non-git project.
describe('projectOmcRoot', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-project-root-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses <project>/.omc for a directory outside git', () => {
    const project = join(dir, 'plain');
    mkdirSync(project);
    expect(projectOmcRoot(project, { ...process.env, OMC_STATE_DIR: '' })).toBe(join(project, '.omc'));
  });

  it('uses the repository .omc from a subdirectory of a repository', () => {
    const repo = join(dir, 'repo');
    const sub = join(repo, 'sub');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    expect(projectOmcRoot(sub, { ...process.env, OMC_STATE_DIR: '' })).toBe(join(repo, '.omc'));
  });

  it('gives two non-git directories two different roots', () => {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    mkdirSync(a);
    mkdirSync(b);
    const env = { ...process.env, OMC_STATE_DIR: '' };
    expect(projectOmcRoot(a, env)).not.toBe(projectOmcRoot(b, env));
  });
});
