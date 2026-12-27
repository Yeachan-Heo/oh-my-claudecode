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

  it('gives every checklist item A1 to J2 exactly one line', () => {
    const lines = checklist.split('\n');
    for (const letter of 'ABCDEFGHIJ') {
      for (const number of '12') {
        const id = `${letter}${number}`;
        expect(lines.filter((line) => line.startsWith(`- ${id} `)), id).toHaveLength(1);
      }
    }
  });

  it('splits the oracles: pass A covers G to J, pass B covers A to F', () => {
    for (const letter of 'GHIJ') {
      for (const number of '12') expect(mentionsId(passA, `${letter}${number}`), `pass A ${letter}${number}`).toBe(true);
    }
    for (const letter of 'ABCDEF') {
      for (const number of '12') expect(mentionsId(passB, `${letter}${number}`), `pass B ${letter}${number}`).toBe(true);
    }
  });

  it('keeps pass A to items G to J and puts the DESIGN.md rule in pass B', () => {
    expect(passA).not.toMatch(/\b[A-F][1-9]\b/);
    expect(passA).not.toContain('F and B');
    expect(passB).toContain('DESIGN.md');
    expect(passB).toContain('blocked_capability');
    // Without DESIGN.md the B and F items are judged from the captures, so a GOOD verdict stays reachable.
    expect(passB).toContain('B1 and B2 need no design system');
    expect(passB).not.toContain('B1, B2, F1 and F2) are UNVERIFIED');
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
    expect(playbook).toContain('visual-qa.mjs" image-diff');
    expect(playbook).toContain('OMC_PLUGIN_ROOT');
    expect(playbook).toContain('diffPixels: 0');
    expect(playbook).not.toContain('skill-bodies');
  });

  it('finds the script through the plugin roots, so the commands also work in a compact install', () => {
    expect(skill).toContain('for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/visual-qa" "${OMC_PLUGIN_ROOT:-}/skills/visual-qa"');
    expect(skill).toContain('node "$H/scripts/visual-qa.mjs" image-diff');
    expect(skill).toContain('node "$H/scripts/visual-qa.mjs" tui-check');
    expect(skill).not.toContain('{skill_dir}');
  });

  it('runs the loop that sets $H in the same bash block as the commands that use it', () => {
    const blocks = skill.split('```bash').slice(1).map((part) => part.split('```')[0]);
    const block = blocks.find((code) => code.includes('for H in'));
    expect(block).toBeDefined();
    expect(block).toContain('node "$H/scripts/visual-qa.mjs" image-diff');
    expect(block).toContain('node "$H/scripts/visual-qa.mjs" tui-check');
  });
});
