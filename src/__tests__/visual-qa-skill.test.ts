import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';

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

  it('keeps pass A to items G to J and puts the DESIGN.md rule in pass B', () => {
    expect(passA).not.toMatch(/\b[A-F][1-9]\b/);
    expect(passA).not.toContain('F and B');
    expect(passB).toContain('DESIGN.md');
    expect(passB).toContain('blocked_capability');
  });

  it('keeps the verdict schema parseable with its assessment and tag values', () => {
    const schema = JSON.parse(read('references', 'verdict-schema.json'));
    expect(schema.properties.assessment.enum).toEqual(['GOOD', 'NEEDS WORK', 'NEEDS HUMAN REVIEW']);
    expect(schema.properties.findings.items.properties.tag.enum).toEqual(['product', 'evidence']);
  });

  it('enforces the evidence rules: a capture for PASS and FAIL, a reason for UNVERIFIED and N/A, no FAIL under GOOD', () => {
    const schema = JSON.parse(read('references', 'verdict-schema.json'));
    delete schema.$schema; // the default Ajv class is draft-07; the if/then rules read the same in both drafts
    const validate = new Ajv({ allErrors: true }).compile(schema);
    const verdict = (checklist: unknown[], assessment = 'NEEDS WORK') => ({ assessment, checklist, findings: [] });

    expect(
      validate(
        verdict([
          { id: 'A1', status: 'PASS', screenshot: 'before.png' },
          { id: 'B1', status: 'UNVERIFIED', reason: 'blocked_capability' },
          { id: 'C1', status: 'N/A', reason: 'element_absent' },
        ]),
      ),
    ).toBe(true);
    expect(validate(verdict([{ id: 'A1', status: 'PASS' }]))).toBe(false);
    expect(validate(verdict([{ id: 'B1', status: 'UNVERIFIED' }]))).toBe(false);
    expect(validate(verdict([{ id: 'C1', status: 'N/A' }]))).toBe(false);
    expect(validate(verdict([{ id: 'A1', status: 'FAIL', screenshot: 'a.png' }], 'GOOD'))).toBe(false);
  });
});

describe('visual-qa pointers', () => {
  it('gives the visual-parity playbook the fixed image-diff command and the zero-diff rule', () => {
    const playbook = readFileSync(join(process.cwd(), 'skills', 'map', 'playbooks', 'visual-parity.md'), 'utf-8');
    expect(playbook).toContain('visual-qa.mjs image-diff');
    expect(playbook).toContain('diffPixels: 0');
    expect(playbook).not.toContain('skill-bodies');
  });

  it('uses the skill directory variable in the commands, not the {skill_dir} placeholder', () => {
    expect(skill).toContain('node "${CLAUDE_SKILL_DIR}/scripts/visual-qa.mjs" image-diff');
    expect(skill).toContain('node "${CLAUDE_SKILL_DIR}/scripts/visual-qa.mjs" tui-check');
    expect(skill).not.toContain('{skill_dir}');
  });
});
