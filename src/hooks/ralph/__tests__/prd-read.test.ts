import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { ensurePrdForStartup, findPrdPath, getPrdPath, getSessionPrdPath, markStoryComplete, readPrd, readPrdFromPath } from '../prd.js';

const PRD = {
  project: 'demo',
  branchName: 'feat/demo',
  description: 'a demo PRD',
  userStories: [
    {
      id: 'S1',
      title: 'story one',
      description: 'does a thing',
      acceptanceCriteria: ['it works'],
      priority: 1,
      passes: false,
    },
  ],
};

function writePrd(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-prd-read-'));
  const path = join(dir, 'prd.json');
  writeFileSync(path, content, 'utf-8');
  return path;
}

describe('readPrdFromPath', () => {
  it('reads a prd.json saved without a BOM', () => {
    const result = readPrdFromPath(writePrd(JSON.stringify(PRD, null, 2)));
    expect(result.error).toBeUndefined();
    expect(result.prd?.userStories).toHaveLength(1);
  });

  it('reads a prd.json saved as UTF-8 with BOM', () => {
    // Editors on Windows prepend U+FEFF, which JSON.parse rejects. The stories in a
    // prd.json are hand-edited, so the file comes back through an editor.
    const result = readPrdFromPath(writePrd(`\uFEFF${JSON.stringify(PRD, null, 2)}`));
    expect(result.error).toBeUndefined();
    expect(result.prd?.userStories).toHaveLength(1);
  });

  it('keeps a U+FEFF that is inside a string value', () => {
    const withMark = { ...PRD, description: `a\uFEFFb` };
    const result = readPrdFromPath(writePrd(`\uFEFF${JSON.stringify(withMark, null, 2)}`));
    expect(result.error).toBeUndefined();
    expect(result.prd?.description).toBe(`a\uFEFFb`);
  });

  it('still reports genuinely malformed JSON', () => {
    const result = readPrdFromPath(writePrd('{ not json'));
    expect(result.error).toBeDefined();
    expect(result.prd).toBeUndefined();
  });
});

describe('legacy subdirectory PRD locations', () => {
  it('migrates a PRD written under the old subdirectory .omc before scaffolding', () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-prd-legacy-subdir-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      const subdir = join(repo, 'packages', 'app');
      mkdirSync(join(subdir, '.omc'), { recursive: true });
      const legacyPath = join(subdir, '.omc', 'prd.json');
      writeFileSync(legacyPath, JSON.stringify(PRD));

      expect(findPrdPath(subdir, 'sess')).toBe(legacyPath);
      const startup = ensurePrdForStartup(subdir, 'demo', 'main', 'desc', undefined, 'sess');
      expect(startup).toMatchObject({ ok: true, created: false });
      expect(startup.prd?.userStories[0]?.title).toBe('story one');
      expect(startup.path).toBe(join(repo, '.omc', 'state', 'sessions', 'sess', 'prd.json'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('does not adopt a cwd-local .omc PRD in a Git-less directory', () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-prd-legacy-nongit-'));
    const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    const savedState = process.env.OMC_STATE_DIR;
    try {
      process.env.HOME = base;
      process.env.USERPROFILE = base;
      const work = join(base, 'work');
      mkdirSync(join(work, '.omc'), { recursive: true });
      writeFileSync(join(work, '.omc', 'prd.json'), JSON.stringify(PRD));
      expect(findPrdPath(work, 'sess')).toBeNull();
      expect(readPrd(work, 'sess')).toBeNull();

      process.env.OMC_STATE_DIR = join(base, 'central');
      expect(findPrdPath(work, 'sess')).toBeNull();
      expect(readPrd(work, 'sess')).toBeNull();
    } finally {
      if (savedHome.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome.HOME;
      if (savedHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedHome.USERPROFILE;
      if (savedState === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedState;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('migrates a PRD from a legacy centralized submodule store before scaffolding', () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-prd-legacy-central-submodule-'));
    const savedState = process.env.OMC_STATE_DIR;
    const git = (cwd: string, args: string[]) => execFileSync('git', args, {
      cwd,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@test.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@test.com',
      },
    });
    try {
      const parent = join(base, 'parent');
      const childRepo = join(base, 'child-repo');
      mkdirSync(parent, { recursive: true });
      mkdirSync(childRepo, { recursive: true });
      git(parent, ['init', '--quiet']);
      git(parent, ['commit', '--allow-empty', '-m', 'parent init']);
      git(childRepo, ['init', '--quiet']);
      git(childRepo, ['commit', '--allow-empty', '-m', 'child init']);
      git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', childRepo, 'mysub']);
      const nested = join(parent, 'mysub', 'nested');
      mkdirSync(nested, { recursive: true });
      process.env.OMC_STATE_DIR = join(base, 'central');
      const legacyRoot = getOmcRoot(nested);
      const normalizedRoot = getOmcRoot(join(parent, 'mysub'));
      expect(legacyRoot).not.toBe(normalizedRoot);
      mkdirSync(legacyRoot, { recursive: true });
      const legacyPath = join(legacyRoot, 'prd.json');
      writeFileSync(legacyPath, JSON.stringify({
        ...PRD,
        userStories: [{ ...PRD.userStories[0], title: 'legacy central story' }],
      }));

      expect(findPrdPath(nested)).toBe(legacyPath);
      expect(readPrd(nested)?.userStories[0]?.title).toBe('legacy central story');
      const startup = ensurePrdForStartup(nested, 'demo', 'main', 'desc');
      expect(startup).toMatchObject({ ok: true, created: false, path: legacyPath });
      expect(startup.prd?.userStories[0]?.title).toBe('legacy central story');
      expect(existsSync(join(normalizedRoot, 'prd.json'))).toBe(false);
    } finally {
      if (savedState === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedState;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('migrates legacy session PRD mutations to the normalized session path', () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-prd-legacy-mutate-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      const subdir = join(repo, 'packages', 'app');
      const legacySessionDir = join(subdir, '.omc', 'state', 'sessions', 'legacy-sess');
      mkdirSync(legacySessionDir, { recursive: true });
      writeFileSync(join(legacySessionDir, 'prd.json'), JSON.stringify(PRD));

      expect(markStoryComplete(subdir, 'S1', 'done', 'legacy-sess')).toBe(true);
      const migrated = readPrd(subdir, 'legacy-sess');
      expect(migrated?.userStories[0]).toMatchObject({ passes: true, notes: 'done' });
      expect(existsSync(join(repo, '.omc', 'state', 'sessions', 'legacy-sess', 'prd.json'))).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('PRD project paths with a parent workspace marker', () => {
  it('keeps project-level PRD discovery on the repository while state stays anchored to the workspace', () => {
    const workspace = mkdtempSync(join(homedir(), 'omc-prd-workspace-'));
    try {
      const repo = join(workspace, 'repo');
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      writeFileSync(join(repo, 'prd.json'), JSON.stringify(PRD));

      expect(getPrdPath(repo)).toBe(join(repo, 'prd.json'));
      expect(findPrdPath(repo, 'sess')).toBe(join(repo, 'prd.json'));
      expect(readPrd(repo, 'sess')?.userStories).toHaveLength(1);
      expect(getSessionPrdPath(repo, 'sess')).toBe(join(workspace, '.omc', 'state', 'sessions', 'sess', 'prd.json'));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
