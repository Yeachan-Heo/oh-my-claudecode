import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { applyMigrationPlan, rollbackMigration } from '../apply.js';
import { buildMigrationPlan } from '../plan.js';

describe('config migration: instruction files', () => {
  let testRoot: string;
  let codexDir: string;
  let projectDir: string;
  let claudeDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = mkdtempSync(join(tmpdir(), 'omc-migrate-instr-'));
    codexDir = join(testRoot, '.codex');
    projectDir = join(testRoot, 'project');
    claudeDir = join(testRoot, '.claude');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    process.env.CODEX_HOME = codexDir;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.CLAUDE_MCP_CONFIG_PATH = join(testRoot, '.claude.json');
    process.env.OMC_HOME = join(testRoot, '.omc');
    process.env.OMC_MCP_REGISTRY_PATH = join(testRoot, 'registry', 'mcp-registry.json');
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('adds an @AGENTS.md import to CLAUDE.md and rolls back byte for byte', () => {
    writeFileSync(join(projectDir, 'AGENTS.md'), '# Agents\n\nRules.\n');
    const claudeMd = '# Project\n\n<!-- BEGIN OMC -->\nmanaged\n<!-- END OMC -->\n';
    writeFileSync(join(projectDir, 'CLAUDE.md'), claudeMd);

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    expect(plan.items.filter(item => item.kind === 'instruction').map(item => [item.name, item.action])).toEqual([
      ['AGENTS.md', 'add-import'],
    ]);

    const { id } = applyMigrationPlan(plan, { overwrite: false });
    const after = readFileSync(join(projectDir, 'CLAUDE.md'), 'utf-8');
    expect(after.startsWith('@AGENTS.md\n')).toBe(true);
    expect(after.slice('@AGENTS.md\n'.length)).toBe(claudeMd);

    rollbackMigration(id, projectDir);
    expect(readFileSync(join(projectDir, 'CLAUDE.md'), 'utf-8')).toBe(claudeMd);
  });

  it('plans CLAUDE.md with the AGENTS.md import when there is no CLAUDE.md, since the host loads only CLAUDE.md at start', () => {
    writeFileSync(join(projectDir, 'AGENTS.md'), '# Agents\n');

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    expect(plan.items.filter(item => item.kind === 'instruction').map(item => [item.name, item.action])).toEqual([
      ['AGENTS.md', 'add-import'],
    ]);
    const result = applyMigrationPlan(plan, { overwrite: false });
    expect(result.written).toHaveLength(1);
    expect(readFileSync(join(projectDir, 'CLAUDE.md'), 'utf-8')).toBe('@AGENTS.md\n');
  });

  it('does not rewrite a CLAUDE.md that is a symbolic link', () => {
    writeFileSync(join(projectDir, 'AGENTS.md'), '# Agents\n');
    symlinkSync(join(projectDir, 'AGENTS.md'), join(projectDir, 'CLAUDE.md'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    expect(plan.items.find(item => item.name === 'AGENTS.md')?.action).toBe('skip-symlink');
    applyMigrationPlan(plan, { overwrite: true });
    expect(lstatSync(join(projectDir, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
  });

  it('treats a CLAUDE.md that already imports AGENTS.md as skip-identical', () => {
    writeFileSync(join(projectDir, 'AGENTS.md'), '# Agents\n');
    writeFileSync(join(projectDir, 'CLAUDE.md'), '@AGENTS.md\n\n# Project\n');

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    expect(plan.items.filter(item => item.kind === 'instruction').map(item => item.action)).toEqual(['skip-identical']);
  });

  it('copies ~/.codex/AGENTS.md to the Claude rules directory for user scope', () => {
    const content = '# Personal Codex rules\n';
    writeFileSync(join(codexDir, 'AGENTS.md'), content);

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    expect(plan.items.filter(item => item.kind === 'instruction').map(item => [item.name, item.action])).toEqual([
      ['AGENTS.md', 'add'],
    ]);

    const { id } = applyMigrationPlan(plan, { overwrite: false });
    const copied = join(claudeDir, 'rules', 'codex-agents.md');
    expect(readFileSync(copied, 'utf-8')).toBe(content);

    rollbackMigration(id, projectDir);
    expect(existsSync(copied)).toBe(false);
  });

  it('copies a project .cursorrules file to .claude/rules and reports .cursor/rules as already-read', () => {
    const rules = 'Always use tabs.\n';
    writeFileSync(join(projectDir, '.cursorrules'), rules);
    mkdirSync(join(projectDir, '.cursor', 'rules'), { recursive: true });

    const plan = buildMigrationPlan({ from: 'cursor', scope: 'project', projectRoot: projectDir });
    expect(plan.items.filter(item => item.kind === 'instruction').map(item => [item.name, item.action])).toEqual([
      ['.cursorrules', 'add'],
      ['.cursor/rules', 'already-read'],
    ]);

    applyMigrationPlan(plan, { overwrite: false });
    expect(readFileSync(join(projectDir, '.claude', 'rules', 'cursorrules.md'), 'utf-8')).toBe(rules);
  });
});
