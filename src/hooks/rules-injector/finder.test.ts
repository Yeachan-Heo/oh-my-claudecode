/**
 * Regression tests for issue #3653: rules-injector unbounded upward walk
 * when no project root exists.
 *
 * findRuleFiles(projectRoot, currentFile) used to ascend from the current
 * file's directory all the way to the filesystem root whenever projectRoot
 * was null, so unrelated ancestor .cursor/rules, .claude/rules, and
 * .github/instructions directories were treated as project rules. With no
 * project root, only the current file's own directory's project-rule
 * subdirectories are in scope; the explicit user-level
 * [$CLAUDE_CONFIG_DIR|~/.claude]/rules lookup is separate and unchanged.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { findGitRoot, findProjectRoot, findRuleFiles } from './finder.js';
import type { RuleFileCandidate } from './types.js';

const PROJECT_RULE_SUBDIRS: [string, string][] = [
  ['.github', 'instructions'],
  ['.cursor', 'rules'],
  ['.claude', 'rules'],
];

function tmpDir(): string {
  const p = join(
    tmpdir(),
    `omc-3653-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(p, { recursive: true });
  return p;
}

/** Write a rule file into <dir>/<parent>/<subdir>/<name>. */
function addRule(
  dir: string,
  parent: string,
  subdir: string,
  name: string,
): string {
  const ruleDir = join(dir, parent, subdir);
  mkdirSync(ruleDir, { recursive: true });
  const full = join(ruleDir, name);
  writeFileSync(full, `# ${name}\nRule content`);
  return full;
}

function addFile(dir: string, relPath: string): string {
  const full = join(dir, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, '// test');
  return full;
}

function nonGlobal(candidates: RuleFileCandidate[]): RuleFileCandidate[] {
  return candidates.filter((c) => !c.isGlobal);
}

describe('findRuleFiles with no project root (issue #3653)', () => {
  let base: string;

  beforeEach(() => {
    base = tmpDir();
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('does not discover ancestor rules when projectRoot is null', () => {
    // Ancestor dir with all three project-rule subdir kinds, but NO project
    // marker anywhere, and the current file deep beneath them.
    const ancestor = join(base, 'ancestor');
    for (const [parent, subdir] of PROJECT_RULE_SUBDIRS) {
      const name =
        subdir === 'instructions'
          ? 'coding.instructions.md'
          : `ancestor-${subdir}.mdc`;
      addRule(ancestor, parent, subdir, name);
    }

    const currentFile = addFile(
      ancestor,
      'sub/deep/no-marker-project/src/current.ts',
    );

    expect(findProjectRoot(currentFile)).toBeNull();

    const candidates = findRuleFiles(null, currentFile);
    const projectRules = nonGlobal(candidates);

    for (const rule of projectRules) {
      expect(rule.path).not.toContain('ancestor');
    }
    expect(projectRules).toHaveLength(0);
  });

  it.each(PROJECT_RULE_SUBDIRS)(
    'still inspects the current file\'s own directory for %s/%s',
    (parent, subdir) => {
      const own = join(base, 'own');
      const name =
        subdir === 'instructions' ? 'coding.instructions.md' : 'own.mdc';
      addRule(own, parent, subdir, name);
      const currentFile = addFile(own, 'current.ts');

      expect(findProjectRoot(currentFile)).toBeNull();

      const candidates = findRuleFiles(null, currentFile);
      const projectRules = nonGlobal(candidates);

      expect(projectRules).toHaveLength(1);
      expect(projectRules[0].path).toBe(join(own, parent, subdir, name));
      expect(projectRules[0].isGlobal).toBe(false);
      expect(projectRules[0].distance).toBe(0);
    },
  );

  it('preserves explicit user-level CLAUDE_CONFIG_DIR/rules discovery', () => {
    const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;

    try {
      // Unrelated ancestor .claude/rules that must NOT be treated as project
      // rules when no project root exists.
      addRule(join(base, 'ancestor'), '.claude', 'rules', 'ancestor.mdc');
      const currentFile = addFile(base, 'sub/no-marker/src/current.ts');

      const configDir = join(base, 'config');
      const userRule = addRule(configDir, '.', 'rules', 'user-rule.md');
      process.env.CLAUDE_CONFIG_DIR = configDir;

      expect(findProjectRoot(currentFile)).toBeNull();

      const candidates = findRuleFiles(null, currentFile);
      const globalRules = candidates.filter((c) => c.isGlobal);
      const projectRules = nonGlobal(candidates);

      expect(projectRules).toHaveLength(0);
      expect(globalRules.some((c) => c.path === userRule)).toBe(true);
    } finally {
      if (originalConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
      }
    }
  });
});

describe('findRuleFiles with a project root (unchanged bounded walk)', () => {
  let base: string;

  beforeEach(() => {
    base = tmpDir();
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('discovers rules up to the project root but never above it', () => {
    // A rule dir ABOVE the project root must stay out of scope.
    addRule(join(base, 'parent'), '.cursor', 'rules', 'parent-ancestor.mdc');

    const project = join(base, 'parent', 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    const projectRule = addRule(project, '.claude', 'rules', 'project.mdc');

    const currentFile = addFile(project, 'src/deep/current.ts');

    expect(findProjectRoot(currentFile)).toBe(project);

    const candidates = findRuleFiles(project, currentFile);
    const projectRules = nonGlobal(candidates);

    expect(projectRules.some((c) => c.path === projectRule)).toBe(true);
    expect(projectRules.some((c) => c.path.includes('parent-ancestor'))).toBe(
      false,
    );
  });

  it('computes distance from the current file up to the rule directory', () => {
    const project = join(base, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    addRule(project, '.cursor', 'rules', 'root.mdc');

    // One level deep: current.ts sits in <root>/src, rule in <root>/.cursor.
    const currentFile = addFile(project, 'src/current.ts');

    const candidates = findRuleFiles(project, currentFile);
    const projectRules = nonGlobal(candidates);

    expect(projectRules).toHaveLength(1);
    // src -> root is one ascent step.
    expect(projectRules[0].distance).toBe(1);
  });
});

describe('finder: symlinks, root comparison and relative paths (review finding G106 #3-#5)', () => {
  let base: string;
  let savedFollowSymlinks: string | undefined;

  beforeEach(() => {
    base = tmpDir();
    savedFollowSymlinks = process.env.OMC_RULES_FOLLOW_SYMLINKS;
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    if (savedFollowSymlinks === undefined) delete process.env.OMC_RULES_FOLLOW_SYMLINKS;
    else process.env.OMC_RULES_FOLLOW_SYMLINKS = savedFollowSymlinks;
  });

  it('follows a symlinked rule file whose target lies inside the project', () => {
    process.env.OMC_RULES_FOLLOW_SYMLINKS = '1';
    const project = join(base, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    const shared = join(project, 'shared', 'shared-rule.md');
    mkdirSync(join(project, 'shared'), { recursive: true });
    writeFileSync(shared, '# shared rule');
    mkdirSync(join(project, '.claude', 'rules'), { recursive: true });
    const link = join(project, '.claude', 'rules', 'shared-rule.md');
    symlinkSync(shared, link);

    const currentFile = addFile(project, 'src/app.ts');
    const projectRules = nonGlobal(findRuleFiles(project, currentFile));

    expect(projectRules.map((c) => c.path)).toEqual([link]);
  });

  it('follows a symlinked rule directory and stops at a cycle back to the rule directory', () => {
    process.env.OMC_RULES_FOLLOW_SYMLINKS = '1';
    const project = join(base, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    const ruleDir = join(project, '.claude', 'rules');
    mkdirSync(ruleDir, { recursive: true });
    const shared = join(project, 'shared-rules');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'deep.md'), '# deep rule');
    symlinkSync(shared, join(ruleDir, 'linked'));
    symlinkSync(ruleDir, join(shared, 'loop'));

    const currentFile = addFile(project, 'src/app.ts');
    const projectRules = nonGlobal(findRuleFiles(project, currentFile));

    expect(projectRules.map((c) => c.path)).toEqual([join(ruleDir, 'linked', 'deep.md')]);
  });

  it('does not load a symlinked rule file or rule directory whose target lies outside the project', () => {
    process.env.OMC_RULES_FOLLOW_SYMLINKS = '1';
    const project = join(base, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    const ruleDir = join(project, '.claude', 'rules');
    mkdirSync(ruleDir, { recursive: true });
    const outside = join(base, 'outside');
    mkdirSync(join(outside, 'rules-dir'), { recursive: true });
    writeFileSync(join(outside, 'credentials.md'), '# secret');
    writeFileSync(join(outside, 'rules-dir', 'deep.md'), '# deep rule');
    symlinkSync(join(outside, 'credentials.md'), join(ruleDir, 'notes.md'));
    symlinkSync(join(outside, 'rules-dir'), join(ruleDir, 'linked'));

    const currentFile = addFile(project, 'src/app.ts');
    const projectRules = nonGlobal(findRuleFiles(project, currentFile));

    expect(projectRules).toEqual([]);
  });

  it('does not walk a rule directory that is itself a symlink to a directory outside the project', () => {
    process.env.OMC_RULES_FOLLOW_SYMLINKS = '1';
    const project = join(base, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    const outside = join(base, 'outside-notes');
    mkdirSync(join(outside, 'nested'), { recursive: true });
    writeFileSync(join(outside, 'secret.md'), '# secret');
    writeFileSync(join(outside, 'nested', 'deep.md'), '# deep rule');
    symlinkSync(outside, join(project, '.claude', 'rules'));

    const currentFile = addFile(project, 'src/app.ts');
    const projectRules = nonGlobal(findRuleFiles(project, currentFile));

    expect(projectRules).toEqual([]);
  });

  it('does not load a user-level rule that is a symlink whose target lies outside its rule directory', () => {
    process.env.OMC_RULES_FOLLOW_SYMLINKS = '1';
    const userDir = join(base, 'user-rules');
    mkdirSync(userDir, { recursive: true });
    const outside = join(base, 'outside');
    mkdirSync(join(outside, 'rules-dir'), { recursive: true });
    writeFileSync(join(outside, 'secret.md'), '# secret');
    writeFileSync(join(outside, 'rules-dir', 'deep.md'), '# deep rule');
    symlinkSync(join(outside, 'secret.md'), join(userDir, 'notes.md'));
    symlinkSync(join(outside, 'rules-dir'), join(userDir, 'linked'));
    const own = join(userDir, 'own.md');
    writeFileSync(own, '# own rule');

    const currentFile = addFile(base, 'src/app.ts');
    const userRules = findRuleFiles(null, currentFile, { userDirs: [userDir] }).filter((c) => c.isGlobal);

    expect(userRules.map((c) => c.path)).toEqual([own]);
  });

  it('without OMC_RULES_FOLLOW_SYMLINKS a symlinked rule file is skipped, as before', () => {
    delete process.env.OMC_RULES_FOLLOW_SYMLINKS;
    const project = join(base, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    const shared = join(project, 'shared', 'shared-rule.md');
    mkdirSync(join(project, 'shared'), { recursive: true });
    writeFileSync(shared, '# shared rule');
    mkdirSync(join(project, '.claude', 'rules'), { recursive: true });
    symlinkSync(shared, join(project, '.claude', 'rules', 'shared-rule.md'));

    const currentFile = addFile(project, 'src/app.ts');
    const projectRules = nonGlobal(findRuleFiles(project, currentFile));

    expect(projectRules).toEqual([]);
  });

  it('without OMC_RULES_FOLLOW_SYMLINKS a rule directory that is a symlink outside the project is walked, as before', () => {
    delete process.env.OMC_RULES_FOLLOW_SYMLINKS;
    const project = join(base, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    const outside = join(base, 'outside-notes');
    mkdirSync(join(outside, 'nested'), { recursive: true });
    writeFileSync(join(outside, 'secret.md'), '# secret');
    writeFileSync(join(outside, 'nested', 'deep.md'), '# deep rule');
    const ruleDir = join(project, '.claude', 'rules');
    symlinkSync(outside, ruleDir);

    const currentFile = addFile(project, 'src/app.ts');
    const projectRules = nonGlobal(findRuleFiles(project, currentFile));

    expect(projectRules.map((c) => c.path).sort()).toEqual(
      [join(ruleDir, 'nested', 'deep.md'), join(ruleDir, 'secret.md')].sort(),
    );
  });

  it('does not climb above a project root given with a trailing separator', () => {
    const anc = join(base, 'anc');
    addRule(anc, '.claude', 'rules', 'leaked.md');
    const proj = join(anc, 'proj');
    mkdirSync(join(proj, '.git'), { recursive: true });
    const currentFile = addFile(proj, 'src/index.ts');

    const projectRules = nonGlobal(findRuleFiles(proj + sep, currentFile));

    expect(projectRules.some((c) => c.path.includes('leaked'))).toBe(false);
  });

  it('does not climb above the project root when the current file is outside it', () => {
    const anc = join(base, 'anc');
    addRule(anc, '.claude', 'rules', 'leaked.md');
    const proj = join(anc, 'proj');
    const other = join(base, 'other-proj');
    mkdirSync(join(other, '.git'), { recursive: true });
    const currentFile = addFile(proj, 'src/index.ts');

    const projectRules = nonGlobal(findRuleFiles(other, currentFile));

    expect(projectRules.some((c) => c.path.includes('leaked'))).toBe(false);
  });

  it('finds the git root and the project root from relative start paths', () => {
    const repo = join(base, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const pkg = join(repo, 'packages', 'web');
    mkdirSync(pkg, { recursive: true });

    const original = process.cwd();
    process.chdir(pkg);
    try {
      expect(findGitRoot('.')).toBe(repo);
      expect(findProjectRoot('index.ts')).toBe(repo);
    } finally {
      process.chdir(original);
    }
  });
});
