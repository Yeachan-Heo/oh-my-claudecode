import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyDelegateTool } from '../../../scripts/lib/delegate-config.mjs';
import { compile } from '../compile.js';
import { loadDelegateConfig, type DelegateConfig } from '../schema.js';

const SKILL_DIR = join(process.cwd(), 'skills', 'delegate');

const BASE: DelegateConfig = {
  level: 1,
  tools: { read: ['mcp__gmail__search*'], draft: ['mcp__gmail__draft*'], send: ['mcp__gmail__send*'], admin: [] },
  hardBlocks: [],
  audit: true,
};

describe('delegate permission compile (sub-step 1)', () => {
  it('level 1 denies send and admin', () => {
    expect(compile(BASE).deny).toEqual(['mcp__gmail__send*']);
    expect(compile(BASE).ask).toEqual([]);
  });

  it('level 2 asks on send and denies admin', () => {
    const rules = compile({ ...BASE, level: 2, tools: { ...BASE.tools, admin: ['mcp__gmail__settings*'] } });
    expect(rules.ask).toEqual(['mcp__gmail__send*']);
    expect(rules.deny).toEqual(['mcp__gmail__settings*']);
  });

  it('level 3 sends without a question and denies admin and hard blocks', () => {
    const rules = compile({ ...BASE, level: 3, tools: { ...BASE.tools, admin: ['mcp__gmail__settings*'] }, hardBlocks: ['mcp__gmail__export*'] });
    expect(rules.ask).toEqual([]);
    expect(rules.deny).toEqual(['mcp__gmail__settings*', 'mcp__gmail__export*']);
  });

  it('allows read and draft tools at every level, and send only at level 3', () => {
    expect(compile(BASE).allow).toEqual(['mcp__gmail__search*', 'mcp__gmail__draft*']);
    expect(compile({ ...BASE, level: 3 }).allow).toEqual(['mcp__gmail__search*', 'mcp__gmail__draft*', 'mcp__gmail__send*']);
  });
});

describe('delegate config loading (sub-step 1)', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'delegate-config-'));
    mkdirSync(join(root, '.omc'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a missing file as absent, not as an error', () => {
    expect(loadDelegateConfig(join(root, 'nowhere'))).toEqual({ exists: false, config: null, findings: [] });
  });

  it('accepts JSONC with comments and trailing commas', () => {
    writeFileSync(join(root, '.omc', 'delegate.jsonc'), '{ // level one\n "level": 1, "tools": { "send": ["mcp__gmail__send*"], }, }\n');
    const loaded = loadDelegateConfig(root);
    expect(loaded.findings).toEqual([]);
    expect(loaded.config).toMatchObject({ level: 1, tools: { send: ['mcp__gmail__send*'] }, hardBlocks: [] });
  });

  it('rejects a level that is not 1, 2 or 3 and names the key', () => {
    writeFileSync(join(root, '.omc', 'delegate.jsonc'), '{ "level": 4 }');
    const loaded = loadDelegateConfig(root);
    expect(loaded.config).toBeNull();
    expect(loaded.findings.join('\n')).toContain('level');
  });

  it('rejects an unknown tool class', () => {
    writeFileSync(join(root, '.omc', 'delegate.jsonc'), '{ "level": 1, "tools": { "delete": ["x"] } }');
    expect(loadDelegateConfig(root).config).toBeNull();
  });
});

describe('delegate skill (sub-step 5)', () => {
  it('is manual-only and within the size budgets', () => {
    const core = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const levels = readFileSync(join(SKILL_DIR, 'levels.md'), 'utf8');
    const guard = readFileSync(join(SKILL_DIR, 'guard.md'), 'utf8');
    expect(core).toMatch(/^---\nname: delegate\n/);
    expect(core).toContain('disable-model-invocation: true');
    expect(Buffer.byteLength(core, 'utf8')).toBeLessThanOrEqual(3500);
    expect(Buffer.byteLength(levels, 'utf8')).toBeLessThanOrEqual(2000);
    expect(Buffer.byteLength(guard, 'utf8')).toBeLessThanOrEqual(2000);
  });

  it('lists the hard blocks before the tool limits, the sandbox, the audit and the account', () => {
    const core = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const order = ['## Hard blocks', '## Tool limits', '## Sandbox', '## Audit', '## Account'].map((heading) => core.indexOf(heading));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('gives hard block examples that match the tools they name', () => {
    const core = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const section = core.slice(core.indexOf('## Hard blocks'), core.indexOf('## Tool limits'));
    const examples = [...section.slice(section.indexOf('Examples:')).matchAll(/`([^`]+)`/g)].map((match) => match[1].replace('<server>', 'gmail'));
    const config: DelegateConfig = { ...BASE, hardBlocks: examples };
    for (const tool of ['mcp__gmail__export_contacts', 'mcp__gmail__update_settings', 'Bash']) {
      expect(classifyDelegateTool(config, tool)).toBe('hardBlock');
    }
    expect(classifyDelegateTool(config, 'mcp__gmail__search_messages')).toBe('read');
  });
});
