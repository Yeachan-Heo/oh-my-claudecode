import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { compactPluginSkillPayload } from '../installer/index.js';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SKILL_DIR = join(REPO_ROOT, 'skills', 'beads');
const RESOURCE = join(SKILL_DIR, 'resources', 'plan-to-beads.md');
const RESOURCE_BYTES_LIMIT = 1800;
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe('skills/beads resources/plan-to-beads.md', () => {
  it('exists and stays within 1800 bytes', () => {
    expect(existsSync(RESOURCE)).toBe(true);
    expect(statSync(RESOURCE).size).toBeLessThanOrEqual(RESOURCE_BYTES_LIMIT);
  });

  it('creates an epic and phase tasks with bd create, and links phases with bd dep add', () => {
    const text = readFileSync(RESOURCE, 'utf8');
    expect(text).toContain('bd create');
    expect(text).toContain('bd dep add');
    expect(text).toContain('-t epic');
  });

  it('reads the most recent plan by default and delegates to the executor agent', () => {
    const text = readFileSync(RESOURCE, 'utf8');
    expect(text).toContain('ls -t "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/plans/*.md');
    expect(text).toContain('executor');
    expect(text).not.toContain('general-purpose');
  });

  it('names the beads source file it is ported from', () => {
    expect(readFileSync(RESOURCE, 'utf8')).toContain('integrations/claude-code/commands/plan-to-beads.md');
  });

  it('is linked from SKILL.md', () => {
    expect(readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8')).toContain('resources/plan-to-beads.md');
  });

  it('is kept in skill-bodies after compaction, like the other beads resources', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-beads-plan-to-beads-'));
    created.push(root);
    cpSync(SKILL_DIR, join(root, 'skills', 'beads'), { recursive: true });
    expect(compactPluginSkillPayload(root)).toMatchObject({ compacted: 1, errors: [] });
    expect(existsSync(join(root, 'skill-bodies', 'beads', 'resources', 'plan-to-beads.md'))).toBe(true);
  });
});
