import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const SKILLS_DIR = join(import.meta.dirname, '../../skills');

function readSkill(name: string): string {
  return readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
}

function frontmatterOf(source: string): string {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(source);
  if (!match) throw new Error('SKILL.md has no frontmatter');
  return match[1];
}

// Tool names in `allowed-tools`, in inline (`Read, Write(src/**)`) or block (`- Edit`) form.
function allowedToolNames(frontmatter: string): string[] {
  const value = ((parse(frontmatter) ?? {}) as Record<string, unknown>)['allowed-tools'];
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return items.map((item) => String(item).trim().split('(')[0]);
}

function editToolsIn(frontmatter: string): string[] {
  return allowedToolNames(frontmatter).filter((name) => name === 'Edit' || name === 'Write');
}

function level2Headings(source: string): string[] {
  return [...source.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim());
}

const API_DESIGN_SECTIONS = [
  '1. Understand the Consumer',
  '2. Naming Conventions',
  '3. Input Design',
  '4. Output Design',
  '5. Error Handling',
  '6. Versioning & Evolution',
  '7. Documentation',
];

describe('api-design skill', () => {
  const source = readSkill('api-design');
  const frontmatter = frontmatterOf(source);

  it('has exactly the seven source sections as level-2 headings', () => {
    expect(level2Headings(source)).toEqual(API_DESIGN_SECTIONS);
  });

  it('links architect and names typescript-best-practices for types, boundaries and state', () => {
    expect(source).toContain('[architect](../architect/SKILL.md)');
    expect(existsSync(join(SKILLS_DIR, 'architect', 'SKILL.md'))).toBe(true);
    expect(source).toContain('`typescript-best-practices`');
  });

  it('is manual-only and declares no Edit or Write tools', () => {
    expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    expect(editToolsIn(frontmatter)).toEqual([]);
  });

  it('credits the cline source file in metadata', () => {
    expect(frontmatter).toContain('api-design.md');
  });
});

describe('allowed-tools lookup', () => {
  it('finds Edit or Write in a block list and in an inline list', () => {
    expect(editToolsIn('allowed-tools:\n  - Read\n  - Edit\n')).toEqual(['Edit']);
    expect(editToolsIn('allowed-tools: Read, Write(src/**)')).toEqual(['Write']);
    expect(editToolsIn('allowed-tools: [Read, Glob]')).toEqual([]);
  });
});

describe('string-review skill', () => {
  const source = readSkill('string-review');
  const frontmatter = frontmatterOf(source);

  it('shows the result format with a rejected and an accepted example', () => {
    expect(source).toMatch(/^\s*- ❌ ".+"$/m);
    expect(source).toMatch(/^\s*- ✅ `?".+"`?$/m);
  });

  it('states that it suggests only and never edits strings without user approval', () => {
    expect(source).toContain('without user approval');
  });

  it('uses Claude for analysis and OMC for execution, never Gemini', () => {
    expect(source).toMatch(/Use "Claude" for analysis and model output\. Use "OMC" for execution by the tool\./);
    expect(source).not.toMatch(/Gemini/);
  });

  it('takes terms from GLOSSARY.md only when the reviewed repository has one, and says so when it has none', () => {
    expect(source).toMatch(/If the reviewed repository has a `GLOSSARY\.md` at its root, take terms from it/);
    expect(source).toMatch(/If there is no `GLOSSARY\.md`, skip this check and say so/);
  });

  it('names the OMC places only when reviewing the oh-my-claudecode repository, before the place list', () => {
    const scope = source.indexOf('When reviewing the oh-my-claudecode repository');
    expect(scope).toBeGreaterThanOrEqual(0);
    expect(source.indexOf('`scripts/', scope)).toBeGreaterThan(scope);
    expect(source.indexOf('`src/cli/`', scope)).toBeGreaterThan(scope);
    expect(source.indexOf('`src/tools/', scope)).toBeGreaterThan(scope);
  });

  it('is manual-only and credits the gemini-cli source file in metadata', () => {
    expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    expect(frontmatter).toContain('string-reviewer/SKILL.md');
  });
});
