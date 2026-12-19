import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(import.meta.dirname, '../../skills');

function readSkill(name: string): string {
  return readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
}

function frontmatterOf(source: string): string {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(source);
  if (!match) throw new Error('SKILL.md has no frontmatter');
  return match[1];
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
    expect(frontmatter).not.toMatch(/allowed-tools[^\n]*\b(Edit|Write)\b/);
  });

  it('credits the cline source file in metadata', () => {
    expect(frontmatter).toContain('api-design.md');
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
    expect(source).toContain('Claude');
    expect(source).toContain('OMC');
    expect(source).not.toMatch(/Gemini/);
  });

  it('takes terms from GLOSSARY.md and names the OMC places where user-facing text lives', () => {
    expect(source).toContain('GLOSSARY.md');
    expect(source).toContain('scripts/');
    expect(source).toContain('src/cli/');
    expect(source).toContain('src/tools/');
  });

  it('is manual-only and credits the gemini-cli source file in metadata', () => {
    expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    expect(frontmatter).toContain('string-reviewer/SKILL.md');
  });
});
