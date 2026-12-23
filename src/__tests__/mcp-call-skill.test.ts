import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parseFrontmatter } from '../utils/frontmatter.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_PATH = join(REPO_ROOT, 'skills', 'mcp-call', 'SKILL.md');
const PLUGIN_JSON = join(REPO_ROOT, '.claude-plugin', 'plugin.json');

const source = readFileSync(SKILL_PATH, 'utf-8');
const { metadata, body } = parseFrontmatter(source);

describe('mcp-call skill', () => {
  it('is manual-only so it does not enter the always-on listing', () => {
    expect(metadata['disable-model-invocation']).toBe('true');
    expect(metadata.name).toBe('mcp-call');
    expect(metadata['argument-hint']).toBeTruthy();
    expect(metadata.level).toBeTruthy();
  });

  it('teaches the omc mcp path first and the mcporter fallback second', () => {
    expect(body).toContain('omc mcp servers --json');
    expect(body).toContain('omc mcp tools');
    expect(body).toContain('omc mcp call');
    expect(body).toContain('OMC_MCP_CALL=1');
    expect(body).toContain('--allow-project-servers');
    expect(body.indexOf('omc mcp call')).toBeLessThan(body.indexOf('command -v mcporter'));
    expect(body).toContain('command -v mcporter');
    expect(body).toContain('mcporter auth');
    expect(body).toContain('keeps no OAuth tokens');
    expect(body).toContain('make the call from a Claude Code session');
    expect(body).not.toContain('claude mcp login');
  });

  it('never installs mcporter itself; the install command appears only as a line for the user', () => {
    const installLines = body.split('\n').filter((line) => line.includes('npm i -g'));
    expect(installLines).toHaveLength(1);
    expect(installLines[0]).toMatch(/user/i);
  });

  it('points permanent session tools to claude mcp add or omc mcp add', () => {
    expect(body).toContain('claude mcp add');
    expect(body).toContain('omc mcp add');
  });

  it('credits the MIT-licensed source it adapts', () => {
    expect(source).toMatch(/credits:[\s\S]*openclaw/);
  });

  it('is registered in plugin.json', () => {
    const plugin = JSON.parse(readFileSync(PLUGIN_JSON, 'utf-8')) as { skills?: string[] };
    expect(plugin.skills).toContain('./skills/mcp-call/');
  });
});
