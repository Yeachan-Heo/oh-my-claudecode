import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SKILL_DIR = join(process.cwd(), 'skills', 'visual-qa');
const read = (...parts: string[]): string => readFileSync(join(SKILL_DIR, ...parts), 'utf-8');

const skill = read('SKILL.md');
const checklist = read('references', 'checklist.md');
const passA = read('references', 'pass-a.md');
const passB = read('references', 'pass-b.md');

function mentionsId(text: string, id: string): boolean {
  return new RegExp(`\\b${id}\\b`).test(text);
}

describe('visual-qa skill contract', () => {
  it('is user-invoked only, so its listing stays out of the model context', () => {
    expect(skill).toMatch(/^disable-model-invocation: true$/m);
  });

  it('keeps the SKILL.md body within 8000 bytes', () => {
    expect(Buffer.byteLength(skill, 'utf-8')).toBeLessThanOrEqual(8000);
  });

  it('names the terminal screenshot, the blocked-capability rule and both scripts', () => {
    for (const token of ['terminal.png', 'capture-terminal', 'UNVERIFIED', 'blocked_capability', 'image-diff', 'tui-check']) {
      expect(skill, token).toContain(token);
    }
  });

  it('gives every checklist item A1 to J1 exactly one line', () => {
    const lines = checklist.split('\n');
    for (const letter of 'ABCDEFGHIJ') {
      const id = `${letter}1`;
      expect(lines.filter((line) => line.startsWith(`- ${id} `)), id).toHaveLength(1);
    }
  });

  it('splits the oracles: pass A covers G to J, pass B covers A to F', () => {
    for (const letter of 'GHIJ') expect(mentionsId(passA, `${letter}1`), `pass A ${letter}`).toBe(true);
    for (const letter of 'ABCDEF') expect(mentionsId(passB, `${letter}1`), `pass B ${letter}`).toBe(true);
  });

  it('keeps the verdict schema parseable with its assessment and tag values', () => {
    const schema = JSON.parse(read('references', 'verdict-schema.json'));
    expect(schema.properties.assessment.enum).toEqual(['GOOD', 'NEEDS WORK', 'NEEDS HUMAN REVIEW']);
    expect(schema.properties.findings.items.properties.tag.enum).toEqual(['product', 'evidence']);
  });
});

describe('visual-qa pointers', () => {
  it('gives the visual-parity playbook the fixed image-diff command and the zero-diff rule', () => {
    const playbook = readFileSync(join(process.cwd(), 'skills', 'map', 'playbooks', 'visual-parity.md'), 'utf-8');
    expect(playbook).toContain('visual-qa.mjs image-diff');
    expect(playbook).toContain('diffPixels: 0');
  });
});
