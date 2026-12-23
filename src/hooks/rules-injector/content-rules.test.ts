import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collectContentRuleFiles, loadContentRule } from './index.js';
import { matchContentRules } from './matcher.js';

let root: string;
let cwd: string;
let savedEnv: { HOME?: string; CLAUDE_CONFIG_DIR?: string };

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'content-rules-'));
  cwd = join(root, 'project');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  savedEnv = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.HOME = join(root, 'home');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'home', '.claude');
});

afterEach(() => {
  process.env.HOME = savedEnv.HOME;
  if (savedEnv.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedEnv.CLAUDE_CONFIG_DIR;
  rmSync(root, { recursive: true, force: true });
});

describe('loadContentRule state key', () => {
  // The when block is read only with OMC_CONTENT_RULES_WHEN=1; without it the rule has no when and is not loaded.
  beforeEach(() => {
    process.env.OMC_CONTENT_RULES_WHEN = '1';
  });
  afterEach(() => {
    delete process.env.OMC_CONTENT_RULES_WHEN;
  });

  it('gives a rule with another when block another content hash', () => {
    const hashOf = (): string => {
      const file = collectContentRuleFiles(cwd).find((candidate) => candidate.relativePath === '.omc/rules/a.md');
      const loaded = file ? loadContentRule(file) : null;
      if (!loaded || !('rule' in loaded)) throw new Error('rule not loaded');
      return loaded.rule.contentHash;
    };
    write(join(cwd, '.omc', 'rules', 'a.md'), '---\nwhen: { path: "src/**" }\n---\nSame body');
    const before = hashOf();
    write(join(cwd, '.omc', 'rules', 'a.md'), '---\nwhen: { path: "lib/**" }\n---\nSame body');
    expect(hashOf()).not.toBe(before);
  });

  it('gives a rule with another classifier name another content hash', () => {
    const hashOf = (): string => {
      const file = collectContentRuleFiles(cwd).find((candidate) => candidate.relativePath === '.omc/rules/a.md');
      const loaded = file ? loadContentRule(file) : null;
      if (!loaded || !('rule' in loaded)) throw new Error('rule not loaded');
      return loaded.rule.contentHash;
    };
    write(join(cwd, '.omc', 'rules', 'a.md'), '---\nwhen: { "noul.risky": ">=0.7" }\nclassifier.risky: { type: noul, question: "Is this risky?" }\n---\nSame body');
    const before = hashOf();
    write(join(cwd, '.omc', 'rules', 'a.md'), '---\nwhen: { "noul.risky": ">=0.7" }\nclassifier.other: { type: noul, question: "Is this risky?" }\n---\nSame body');
    expect(hashOf()).not.toBe(before);
  });
});

describe('collectContentRuleFiles', () => {
  it('finds project .omc/rules files and user ~/.omc/rules files', () => {
    write(join(cwd, '.omc', 'rules', 'x.md'), '---\ncondition: rm\n---\nbody');
    write(join(root, 'home', '.omc', 'rules', 'user.md'), '---\ncondition: rm\n---\nbody');
    const files = collectContentRuleFiles(cwd);
    expect(files.map((file) => file.relativePath).sort()).toEqual(['.omc/rules/x.md', join(root, 'home', '.omc', 'rules', 'user.md')].sort());
    expect(files.find((file) => file.relativePath === '.omc/rules/x.md')?.hostLoaded).toBe(false);
  });

  it('searches from the working directory up to the project root', () => {
    write(join(cwd, '.omc', 'rules', 'top.md'), '---\ncondition: a\n---\n');
    write(join(cwd, 'pkg', '.omc', 'rules', 'nested.md'), '---\ncondition: b\n---\n');
    expect(collectContentRuleFiles(join(cwd, 'pkg')).map((file) => file.relativePath).sort())
      .toEqual([join('pkg', '.omc', 'rules', 'nested.md'), join('.omc', 'rules', 'top.md')].sort());
  });

  it('finds the root rules from a sub-package that has its own package.json', () => {
    write(join(cwd, '.omc', 'rules', 'no-force-push.md'), '---\ncondition: x\naction: deny\n---\nbody');
    write(join(cwd, 'packages', 'web', 'package.json'), '{}');
    expect(collectContentRuleFiles(join(cwd, 'packages', 'web')).map((file) => file.relativePath)).toEqual([join('.omc', 'rules', 'no-force-push.md')]);
  });

  it('a root rule found from a sub-package has the root as its project root, so its globs are root-relative', () => {
    write(join(cwd, '.omc', 'rules', 'web-only.md'), '---\ncondition: x\nglobs: packages/web/**/*.ts\n---\nbody');
    write(join(cwd, 'packages', 'web', 'package.json'), '{}');
    const [file] = collectContentRuleFiles(join(cwd, 'packages', 'web'));
    expect(file.projectRoot).toBe(cwd);
  });

  it('a rule in the sub-package own .omc/rules has the sub-package as its project root', () => {
    write(join(cwd, 'packages', 'web', 'package.json'), '{}');
    write(join(cwd, 'packages', 'web', '.omc', 'rules', 'local.md'), '---\ncondition: x\n---\nbody');
    const [file] = collectContentRuleFiles(join(cwd, 'packages', 'web'));
    expect(file.projectRoot).toBe(join(cwd, 'packages', 'web'));
  });

  it('finds content rules in .cursor/rules and .github/instructions', () => {
    write(join(cwd, '.cursor', 'rules', 'c.md'), '---\ncondition: a\n---\n');
    write(join(cwd, '.github', 'instructions', 'g.instructions.md'), '---\ncondition: b\n---\n');
    expect(collectContentRuleFiles(cwd).map((file) => file.relativePath).sort())
      .toEqual([join('.cursor', 'rules', 'c.md'), join('.github', 'instructions', 'g.instructions.md')].sort());
  });

  it('a .git file (worktree or submodule) marks the git root, so the root rules are found from a sub-package', () => {
    const worktree = join(root, 'worktree');
    write(join(worktree, '.git'), 'gitdir: /somewhere/else');
    write(join(worktree, '.omc', 'rules', 'w.md'), '---\ncondition: a\n---\nbody');
    write(join(worktree, 'pkg', 'package.json'), '{}');
    expect(collectContentRuleFiles(join(worktree, 'pkg')).map((file) => file.relativePath)).toEqual([join('.omc', 'rules', 'w.md')]);
  });

  it('outside git the search stops at the nearest project marker and does not pass it', () => {
    const nogit = join(root, 'nogit');
    write(join(root, '.omc', 'rules', 'above.md'), '---\ncondition: a\n---\nbody');
    write(join(nogit, 'package.json'), '{}');
    write(join(nogit, '.omc', 'rules', 'in.md'), '---\ncondition: b\n---\nbody');
    expect(collectContentRuleFiles(nogit).map((file) => file.relativePath)).toEqual([join('.omc', 'rules', 'in.md')]);
  });

  it('marks a rules directory of CLAUDE_CONFIG_DIR as host-loaded, whatever its name', () => {
    process.env.CLAUDE_CONFIG_DIR = join(root, 'cfg');
    write(join(root, 'cfg', 'rules', 'host.md'), '---\ncondition: a\n---\nbody');
    const host = collectContentRuleFiles(cwd).find((file) => file.path === join(root, 'cfg', 'rules', 'host.md'));
    expect(host?.hostLoaded).toBe(true);
    expect(host && loadContentRule(host)).toEqual({ skip: 'host-loaded-dir' });
  });

  it('marks a .claude/rules file as host-loaded', () => {
    write(join(cwd, '.claude', 'rules', 'host.md'), '---\ncondition: a\n---\n');
    const host = collectContentRuleFiles(cwd).find((file) => file.relativePath === join('.claude', 'rules', 'host.md'));
    expect(host?.hostLoaded).toBe(true);
  });
});

describe('loadContentRule', () => {
  it('two rules with the same body and different conditions have different hashes', () => {
    write(join(cwd, '.omc', 'rules', 'a.md'), '---\ncondition: pytest\non: tool-input\n---\nCheck the test log first.');
    write(join(cwd, '.omc', 'rules', 'b.md'), '---\ncondition: Traceback\non: tool-output\n---\nCheck the test log first.');
    const hashes = collectContentRuleFiles(cwd).map((file) => {
      const loaded = loadContentRule(file);
      return loaded && 'rule' in loaded ? loaded.rule.contentHash : '';
    });
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).not.toBe('');
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it('loads a file with a condition as a content rule, with its body and a hash', () => {
    write(join(cwd, '.omc', 'rules', 'no-force.md'), "---\ncondition: 'git\\s+push\\s+.*--force'\naction: deny\n---\nNever force push.\n");
    const [file] = collectContentRuleFiles(cwd);
    const loaded = loadContentRule(file);
    expect(loaded && 'rule' in loaded).toBe(true);
    if (loaded && 'rule' in loaded) {
      expect(loaded.rule.content).toBe('Never force push.');
      expect(loaded.rule.metadata).toMatchObject({ condition: 'git\\s+push\\s+.*--force', action: 'deny' });
      expect(loaded.rule.contentHash).toHaveLength(16);
    }
  });

  it('skips a file whose when map does not parse, with the invalid-field reason', () => {
    process.env.OMC_CONTENT_RULES_WHEN = '1';
    try {
      write(join(cwd, '.omc', 'rules', 'bad-when.md'), '---\nwhen: lines\naction: remind\n---\nbody');
      const [file] = collectContentRuleFiles(cwd);
      expect(loadContentRule(file)).toEqual({ skip: 'invalid-field' });
    } finally {
      delete process.env.OMC_CONTENT_RULES_WHEN;
    }
  });

  it('returns null for a file without a condition (a path rule)', () => {
    write(join(cwd, '.omc', 'rules', 'path.md'), '---\nglobs: "*.ts"\n---\nbody');
    expect(loadContentRule(collectContentRuleFiles(cwd)[0])).toBeNull();
  });

  it('skips a condition in a host-loaded directory with the host-loaded-dir reason', () => {
    write(join(cwd, '.claude', 'rules', 'host.md'), '---\ncondition: a\n---\nbody');
    const file = collectContentRuleFiles(cwd).find((candidate) => candidate.hostLoaded);
    expect(file && loadContentRule(file)).toEqual({ skip: 'host-loaded-dir' });
  });

  it('skips an invalid condition and an invalid field', () => {
    write(join(cwd, '.omc', 'rules', 'bad.md'), '---\ncondition: "("\n---\nbody');
    write(join(cwd, '.omc', 'rules', 'field.md'), '---\ncondition: a\naction: block\n---\nbody');
    const byName = Object.fromEntries(collectContentRuleFiles(cwd).map((file) => [file.relativePath, file]));
    expect(loadContentRule(byName[join('.omc', 'rules', 'bad.md')])).toEqual({ skip: 'invalid-condition' });
    expect(loadContentRule(byName[join('.omc', 'rules', 'field.md')])).toEqual({ skip: 'invalid-field' });
  });

  it('skips a condition that the safety check refuses', () => {
    write(join(cwd, '.omc', 'rules', 'nested.md'), '---\ncondition: "(a+)+$"\n---\nbody');
    const [file] = collectContentRuleFiles(cwd);
    expect(loadContentRule(file, { isSafe: () => false })).toEqual({ skip: 'unsafe-condition' });
    expect(loadContentRule(file, { isSafe: () => true })).toMatchObject({ rule: { relativePath: join('.omc', 'rules', 'nested.md') } });
  });
});

describe('user-level content rules reach the matcher with userLevel set', () => {
  it('keeps userLevel from discovery to the matcher, so a user-level rule still applies outside the project', () => {
    write(join(root, 'home', '.omc', 'rules', 'no-env.md'), '---\ncondition: "KEY="\nglobs: "**/.env"\naction: deny\n---\nNo env writes.\n');
    write(join(cwd, '.omc', 'rules', 'proj.md'), '---\ncondition: "KEY="\nglobs: "**/.env"\naction: deny\n---\nNo env writes here.\n');
    const files = collectContentRuleFiles(cwd);
    const userFile = files.find((file) => file.path === join(root, 'home', '.omc', 'rules', 'no-env.md'));
    const projectFile = files.find((file) => file.path === join(cwd, '.omc', 'rules', 'proj.md'));

    expect(projectFile && loadContentRule(projectFile)).toMatchObject({ rule: { userLevel: false } });
    const loaded = userFile && loadContentRule(userFile);
    if (!loaded || !('rule' in loaded)) throw new Error('user-level rule did not load');
    expect(loaded.rule.userLevel).toBe(true);

    const result = matchContentRules([loaded.rule], { on: 'tool-input', toolName: 'Write', filePath: join(root, 'other', '.env'), text: 'KEY=1' });
    expect(result.matches).toEqual([loaded.rule]);
  });
});
