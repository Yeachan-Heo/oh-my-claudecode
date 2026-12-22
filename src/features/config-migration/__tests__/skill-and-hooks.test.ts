import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { getEntry } from '../../../workflow/registry.js';
import { applyMigrationPlan } from '../apply.js';
import { buildMigrationPlan } from '../plan.js';

describe('migrate-config skill registration', () => {
  it('is a manual skill in the secrets-privacy risk class', () => {
    const skillPath = join(process.cwd(), 'skills', 'migrate-config', 'SKILL.md');
    expect(existsSync(skillPath)).toBe(true);
    const skill = readFileSync(skillPath, 'utf-8');
    expect(skill).toMatch(/^name: migrate-config$/m);
    expect(skill).toMatch(/^disable-model-invocation: true$/m);

    expect(getEntry('migrate-config', 'skill')).toMatchObject({
      decision: 'keep',
      riskClass: 'secrets-privacy',
    });
  });
});

describe('config migration: frontmatter with a byte order mark', () => {
  let testRoot: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = mkdtempSync(join(tmpdir(), 'omc-migrate-bom-'));
    mkdirSync(join(testRoot, '.codex', 'prompts'), { recursive: true });
    process.env.CODEX_HOME = join(testRoot, '.codex');
    process.env.CLAUDE_CONFIG_DIR = join(testRoot, '.claude');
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

  it('keeps the original frontmatter once and adds only the missing name, when the file starts with a BOM', () => {
    writeFileSync(join(testRoot, '.codex', 'prompts', 'deploy.md'), '\uFEFF---\ndescription: Deploy\ndisable-model-invocation: true\n---\n\n# Deploy\n');

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const item = plan.items.find(entry => entry.kind === 'command' && entry.name === 'deploy');
    const text = Buffer.from(item?.writes?.[0].content ?? '').toString('utf-8');

    expect(text).toBe('---\ndescription: Deploy\ndisable-model-invocation: true\nname: deploy\n---\n\n# Deploy\n');
  });
});

describe('config migration: Codex hooks', () => {
  let testRoot: string;
  let codexDir: string;
  let projectDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = mkdtempSync(join(tmpdir(), 'omc-migrate-hooks-'));
    codexDir = join(testRoot, '.codex');
    projectDir = join(testRoot, 'project');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    process.env.CODEX_HOME = codexDir;
    process.env.CLAUDE_CONFIG_DIR = join(testRoot, '.claude');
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

  it('lists a hooks section as unsupported and writes nothing for it', () => {
    writeFileSync(join(codexDir, 'config.toml'), [
      '[hooks.PostToolUse]',
      'command = "lint-after-edit"',
      '',
    ].join('\n'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    expect(plan.items.filter(item => item.kind === 'hook')).toEqual([
      expect.objectContaining({ action: 'unsupported', origin: 'codex' }),
    ]);

    const result = applyMigrationPlan(plan, { overwrite: false });
    expect(result.written).toEqual([]);
    expect(existsSync(join(projectDir, '.mcp.json'))).toBe(false);
    expect(existsSync(join(projectDir, '.claude'))).toBe(false);
  });
});
