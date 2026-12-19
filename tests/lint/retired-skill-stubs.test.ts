import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseFrontmatter } from '../../src/utils/frontmatter.js';
import { RETIRED_SKILL_REPLACEMENTS, validateSkillName } from '../../src/config/quality-gates.js';
import { createBuiltinSkills } from '../../src/features/builtin-skills/skills.js';
import { getEntry, registryAliasLookup } from '../../src/workflow/registry.js';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const RETIRED_STUBS = [
  'ccg',
  'deep-dive',
  'learner',
  'mcp-setup',
  'merge-readiness',
  'omc-reference',
  'omc-teams',
  'sciomc',
  'ultraqa',
  'ultrawork',
  'writer-memory',
];

function readStub(name: string): { metadata: Record<string, string>; body: string; bytes: number } {
  const source = readFileSync(join(REPO_ROOT, 'skills', name, 'SKILL.md'), 'utf-8');
  const { metadata, body } = parseFrontmatter(source);
  return { metadata, body, bytes: Buffer.byteLength(source) };
}

describe('retired-name stub skills (5.0.0)', () => {
  it('ultrawork stub is manual-only, names its successor, and forwards the task', () => {
    const { metadata, body, bytes } = readStub('ultrawork');
    expect(metadata.name).toBe('ultrawork');
    expect(metadata['disable-model-invocation']).toBe('true');
    expect(body).toContain('/oh-my-claudecode:execute');
    expect(body).toContain('{{ARGUMENTS}}');
    expect(bytes).toBeLessThanOrEqual(700);
  });

  it.each(RETIRED_STUBS)('%s stub is hidden from model invocation, so only a typed slash name reaches it', (name) => {
    expect(readStub(name).metadata['disable-model-invocation'], name).toBe('true');
  });

  it.each(RETIRED_STUBS)('%s stub contains its quality-gate replacement', (name) => {
    const replacement = RETIRED_SKILL_REPLACEMENTS[name];
    expect(replacement, `${name} replacement`).toBeTruthy();
    expect(readStub(name).body).toContain(replacement as string);
  });

  it('createBuiltinSkills() loads every stub, and no stub has an alias target', () => {
    // The total is pinned by skills.test.ts; this file asserts only the names it owns, so a merge that adds skills does not break it.
    const names = createBuiltinSkills().map((skill) => skill.name);
    for (const name of RETIRED_STUBS) {
      expect(names, name).toContain(name);
      expect(registryAliasLookup(name), name).toBeUndefined();
    }
  });

  it('registers each stub as a kept entry with stub notes and no alias target', () => {
    for (const name of RETIRED_STUBS) {
      expect(getEntry(name, 'skill')?.decision, name).toBe('keep');
      expect(getEntry(name, 'skill')?.notes, name).toContain('stub');
      expect(registryAliasLookup(name), name).toBeUndefined();
    }
    expect(getEntry('pipeline', 'skill')).toBeUndefined();
  });

  it('quality gates reject the retired ultrawork name with its replacement', () => {
    expect(validateSkillName('ultrawork')).toEqual({
      valid: false,
      error: "Skill name 'ultrawork' is retired; use 'execute' instead",
    });
  });
});

describe('retired-name stubs point to a command that exists', () => {
  it.each(RETIRED_STUBS)('%s stub description says it forwards the task to its successor', (name) => {
    expect(readStub(name).metadata.description, name).toContain('forwards the task');
  });

  it('merge-readiness names the review skill as omc-review, the name it installs under', () => {
    const { body } = readStub('merge-readiness');
    expect(body).toContain('/oh-my-claudecode:omc-review');
    expect(body).not.toMatch(/\/oh-my-claudecode:review\b/);
  });

  it('the migration table names no /oh-my-claudecode:review command', () => {
    const migration = readFileSync(join(REPO_ROOT, 'docs', 'MIGRATION.md'), 'utf-8');
    expect(migration).not.toMatch(/\/oh-my-claudecode:review\b/);
  });
});

describe('docs/MIGRATION.md retired-name step', () => {
  it('separates the names with no stub, which are pruned, from the eleven stubs, which are installed', () => {
    const migration = readFileSync(join(REPO_ROOT, 'docs', 'MIGRATION.md'), 'utf-8');
    const step = migration.split('\n2. Run `omc setup`')[1]?.split('\n3. ')[0] ?? '';
    expect(step).toContain('stub');
    expect(step).not.toContain('no manual cleanup needed');
  });
});
