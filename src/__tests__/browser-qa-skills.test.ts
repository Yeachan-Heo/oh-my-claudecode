import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dirname, '..', '..', 'skills');
const read = (...parts: string[]) => readFileSync(join(SKILLS_DIR, ...parts), 'utf-8');

describe('browser QA skills', () => {
  it('ux-adversary covers the persona filter, the ticket label and the issue-create hand-off', () => {
    const text = read('ux-adversary', 'SKILL.md');
    for (const token of ['RED', 'YELLOW', 'WHITE', 'GREEN', 'ux-review', 'issue-create']) {
      expect(text, token).toContain(token);
    }
  });

  it('web-dogfood covers severities and the default output directory', () => {
    const text = read('web-dogfood', 'SKILL.md');
    for (const token of ['Critical', 'High', 'Medium', 'Low', '.omc/dogfood']) {
      expect(text, token).toContain(token);
    }
    expect(text).not.toContain('./dogfood-output');
  });

  it('report template matches the report structure the skill asks for', () => {
    const text = read('web-dogfood', 'references', 'report-template.md');
    for (const token of [
      '## Executive Summary',
      '**Severity**',
      '**Category**',
      'Steps to Reproduce',
      'Expected Behavior',
      'Actual Behavior',
      '## Issues Summary Table',
    ]) {
      expect(text, token).toContain(token);
    }
  });
});
