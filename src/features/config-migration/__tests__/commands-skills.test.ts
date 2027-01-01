import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { applyMigrationPlan, rollbackMigration } from '../apply.js';
import { buildMigrationPlan } from '../plan.js';

describe('config migration: commands, skills and symlinks', () => {
  let testRoot: string;
  let codexDir: string;
  let projectDir: string;
  let claudeDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-migrate-files-')));
    codexDir = join(testRoot, '.codex');
    projectDir = join(testRoot, 'project');
    claudeDir = join(testRoot, '.claude');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    process.env.HOME = testRoot;
    process.env.USERPROFILE = testRoot;
    process.env.CODEX_HOME = codexDir;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.CLAUDE_MCP_CONFIG_PATH = join(testRoot, '.claude.json');
    process.env.OMC_HOME = join(testRoot, 'omc-state');
    process.env.OMC_MCP_REGISTRY_PATH = join(testRoot, 'registry', 'mcp-registry.json');
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    rmSync(testRoot, { recursive: true, force: true });
  });

  function writeText(path: string, content: string): void {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  }

  function frontmatterOf(content: string): Record<string, string> {
    const match = content.match(/^---\n([\s\S]*?)\n---\n/);
    if (!match) return {};
    return Object.fromEntries(match[1].split('\n').map(line => {
      const index = line.indexOf(':');
      return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
    }));
  }

  it('plans two Codex prompts and one Codex skill as add, and applies them with valid frontmatter', () => {
    writeText(join(codexDir, 'prompts', 'review.md'), '# Review code\n\nCheck the diff.\n');
    writeText(join(codexDir, 'prompts', 'explain.md'), '---\ndescription: Explain a file\n---\n\nExplain.\n');
    writeText(join(codexDir, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Ship the build\n---\n\n# Deploy\n');
    writeText(join(codexDir, 'skills', 'deploy', 'notes.txt'), 'extra file');

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });

    expect(plan.items.filter(item => item.kind !== 'mcp').map(item => [item.kind, item.name, item.action])).toEqual([
      ['command', 'explain', 'add'],
      ['command', 'review', 'add'],
      ['skill', 'deploy', 'add'],
    ]);

    applyMigrationPlan(plan, { overwrite: false });

    expect(existsSync(join(claudeDir, 'commands', 'review.md'))).toBe(true);
    expect(existsSync(join(claudeDir, 'commands', 'explain.md'))).toBe(true);
    expect(readFileSync(join(claudeDir, 'skills', 'deploy', 'notes.txt'), 'utf-8')).toBe('extra file');
    expect(frontmatterOf(readFileSync(join(claudeDir, 'skills', 'deploy', 'SKILL.md'), 'utf-8'))).toEqual({
      name: 'deploy',
      description: 'Ship the build',
    });
    expect(frontmatterOf(readFileSync(join(claudeDir, 'commands', 'review.md'), 'utf-8')))
      .toEqual({ name: 'review', description: 'Review code' });
    expect(frontmatterOf(readFileSync(join(claudeDir, 'commands', 'explain.md'), 'utf-8')))
      .toEqual({ description: 'Explain a file', name: 'explain' });
  });

  it('reports a missing prompts directory as source-missing and does not fail', () => {
    writeText(join(codexDir, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Ship\n---\n');

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });

    expect(plan.items.find(item => item.kind === 'command')).toEqual(expect.objectContaining({
      action: 'source-missing',
    }));
    expect(() => applyMigrationPlan(plan, { overwrite: false })).not.toThrow();
  });

  it('marks an identical target skip-identical and a differing target conflict, which --overwrite replaces and rollback restores', () => {
    const prompt = '---\nname: review\ndescription: Review\n---\n\nBody\n';
    writeText(join(codexDir, 'prompts', 'review.md'), prompt);
    writeText(join(claudeDir, 'commands', 'review.md'), prompt);

    const identical = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    expect(identical.items.filter(item => item.kind === 'command').map(item => [item.name, item.action])).toEqual([['review', 'skip-identical']]);

    const other = '---\nname: review\ndescription: Mine\n---\n\nMine\n';
    writeText(join(claudeDir, 'commands', 'review.md'), other);
    const conflict = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    expect(conflict.items.filter(item => item.kind === 'command').map(item => [item.name, item.action])).toEqual([['review', 'conflict']]);

    const { id } = applyMigrationPlan(conflict, { overwrite: true });
    expect(readFileSync(join(claudeDir, 'commands', 'review.md'), 'utf-8')).toBe(prompt);

    rollbackMigration(id, projectDir);
    expect(readFileSync(join(claudeDir, 'commands', 'review.md'), 'utf-8')).toBe(other);
  });

  it('skips a symbolic link in the source with a plan entry and writes nothing for it', () => {
    writeText(join(codexDir, 'prompts', 'review.md'), '# Review\n');
    symlinkSync(join(codexDir, 'prompts', 'review.md'), join(codexDir, 'prompts', 'link.md'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    expect(plan.items.find(item => item.name === 'link')?.action).toBe('skip-symlink');

    applyMigrationPlan(plan, { overwrite: false });
    expect(existsSync(join(claudeDir, 'commands', 'link.md'))).toBe(false);
  });

  it('leaves a target that is a symbolic link as it is, and writes only the skill files that are missing or differ', () => {
    writeText(join(codexDir, 'prompts', 'review.md'), '---\nname: review\ndescription: Review\n---\n\nBody\n');
    const dotfile = join(testRoot, 'dotfiles', 'review.md');
    writeText(dotfile, 'Mine\n');
    mkdirSync(join(claudeDir, 'commands'), { recursive: true });
    symlinkSync(dotfile, join(claudeDir, 'commands', 'review.md'));

    writeText(join(codexDir, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Ship\n---\n\n# Deploy\n');
    writeText(join(codexDir, 'skills', 'deploy', 'notes.txt'), 'same notes');
    writeText(join(claudeDir, 'skills', 'deploy', 'notes.txt'), 'same notes');

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    expect(plan.items.find(item => item.kind === 'command' && item.name === 'review')?.action).toBe('skip-symlink');
    const deploy = plan.items.find(item => item.kind === 'skill' && item.name === 'deploy');
    expect(deploy?.action).toBe('add');
    expect(deploy?.writes?.map(write => write.path)).toEqual([join(claudeDir, 'skills', 'deploy', 'SKILL.md')]);

    applyMigrationPlan(plan, { overwrite: true });

    expect(lstatSync(join(claudeDir, 'commands', 'review.md')).isSymbolicLink()).toBe(true);
    expect(readFileSync(dotfile, 'utf-8')).toBe('Mine\n');
  });

  it('treats a target symbolic link that holds the same bytes as skip-identical and leaves the link alone', () => {
    const prompt = '---\nname: review\ndescription: Review\n---\n\nBody\n';
    writeText(join(codexDir, 'prompts', 'review.md'), prompt);
    const dotfile = join(testRoot, 'dotfiles', 'review.md');
    writeText(dotfile, prompt);
    mkdirSync(join(claudeDir, 'commands'), { recursive: true });
    symlinkSync(dotfile, join(claudeDir, 'commands', 'review.md'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    expect(plan.items.filter(item => item.kind === 'command').map(item => [item.name, item.action])).toEqual([['review', 'skip-identical']]);

    applyMigrationPlan(plan, { overwrite: true });
    expect(lstatSync(join(claudeDir, 'commands', 'review.md')).isSymbolicLink()).toBe(true);
    expect(readFileSync(dotfile, 'utf-8')).toBe(prompt);
  });

  it('writes the missing files of a skill whose SKILL.md is a symbolic link with the same bytes', () => {
    const skill = '---\nname: deploy\ndescription: Ship\n---\n\n# Deploy\n';
    writeText(join(codexDir, 'skills', 'deploy', 'SKILL.md'), skill);
    writeText(join(codexDir, 'skills', 'deploy', 'notes.txt'), 'extra file');
    const dotfile = join(testRoot, 'dotfiles', 'deploy-SKILL.md');
    writeText(dotfile, skill);
    mkdirSync(join(claudeDir, 'skills', 'deploy'), { recursive: true });
    symlinkSync(dotfile, join(claudeDir, 'skills', 'deploy', 'SKILL.md'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    const deploy = plan.items.find(item => item.kind === 'skill' && item.name === 'deploy');
    expect(deploy?.action).toBe('add');
    expect(deploy?.writes?.map(write => write.path)).toEqual([join(claudeDir, 'skills', 'deploy', 'notes.txt')]);

    applyMigrationPlan(plan, { overwrite: false });
    expect(readFileSync(join(claudeDir, 'skills', 'deploy', 'notes.txt'), 'utf-8')).toBe('extra file');
    expect(lstatSync(join(claudeDir, 'skills', 'deploy', 'SKILL.md')).isSymbolicLink()).toBe(true);
    expect(readFileSync(dotfile, 'utf-8')).toBe(skill);
  });

  it('skips a whole skill when a symbolic link in it holds different bytes', () => {
    writeText(join(codexDir, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Ship\n---\n\n# Deploy\n');
    writeText(join(codexDir, 'skills', 'deploy', 'notes.txt'), 'extra file');
    const dotfile = join(testRoot, 'dotfiles', 'deploy-SKILL.md');
    writeText(dotfile, 'Mine\n');
    mkdirSync(join(claudeDir, 'skills', 'deploy'), { recursive: true });
    symlinkSync(dotfile, join(claudeDir, 'skills', 'deploy', 'SKILL.md'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    expect(plan.items.find(item => item.kind === 'skill' && item.name === 'deploy')?.action).toBe('skip-symlink');

    applyMigrationPlan(plan, { overwrite: true });
    expect(existsSync(join(claudeDir, 'skills', 'deploy', 'notes.txt'))).toBe(false);
    expect(readFileSync(dotfile, 'utf-8')).toBe('Mine\n');
  });

  it('imports project-scope commands and skills under the project and removes them on rollback', () => {
    writeText(join(projectDir, '.cursor', 'commands', 'fix.md'), '# Fix the lint errors\n');
    writeText(join(projectDir, '.agents', 'skills', 'lint', 'SKILL.md'), '# Lint\n\nRun the linter.\n');
    writeText(join(codexDir, 'prompts', 'user-only.md'), '# Not for project scope\n');

    const plan = buildMigrationPlan({ from: 'cursor', scope: 'project', projectRoot: projectDir });
    expect(plan.items.filter(item => item.kind === 'command' || item.kind === 'skill').map(item => item.name))
      .toEqual(['fix']);

    const codexPlan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    expect(codexPlan.items.filter(item => item.kind !== 'mcp').map(item => [item.kind, item.name, item.action])).toEqual([
      ['skill', 'lint', 'add'],
    ]);

    const { id } = applyMigrationPlan(codexPlan, { overwrite: false });
    const commandPath = join(projectDir, '.claude', 'skills', 'lint', 'SKILL.md');
    expect(frontmatterOf(readFileSync(commandPath, 'utf-8'))).toEqual({ name: 'lint', description: 'Lint' });

    rollbackMigration(id, projectDir);
    expect(existsSync(commandPath)).toBe(false);
  });
});
