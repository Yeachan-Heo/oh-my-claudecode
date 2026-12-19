import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

const uiDesignQaSkill = readFileSync(
  join(PROJECT_ROOT, 'skills', 'ui-design-qa', 'SKILL.md'),
  'utf-8'
);

describe('ui-design-qa skill contract', () => {
  it('names the three design branches', () => {
    for (const branch of [
      'Existing design system',
      'Greenfield selected references',
      'Extract existing system first',
    ]) {
      expect(uiDesignQaSkill).toContain(branch);
    }
  });

  it('carries the six DESIGN.md template headings', () => {
    for (const heading of [
      'Tokens',
      'Layout grammar',
      'Component anatomy',
      'States',
      'Motion and depth',
      'Responsive behavior',
    ]) {
      expect(uiDesignQaSkill).toMatch(new RegExp(`^#{1,6} ${heading}\\s*$`, 'm'));
    }
  });

  it('makes bad CJK line breaks a blocking defect', () => {
    expect(uiDesignQaSkill).toContain('CJK semantic line breaks block completion');
  });

  it('names the four terminal evidence files', () => {
    for (const file of ['terminal.txt', 'terminal-ansi.txt', 'terminal.html', 'metadata.json']) {
      expect(uiDesignQaSkill).toContain(file);
    }
  });

  it('keeps the seven PR checklist items', () => {
    const items = uiDesignQaSkill.split('\n').filter((line) => /^- \[ \] /.test(line));
    expect(items).toHaveLength(7);
  });

  it('points terminal evidence at the omc capture-terminal command', () => {
    expect(uiDesignQaSkill).toContain('omc capture-terminal');
  });

  it('is user-invoked only, so its listing stays out of the model context', () => {
    expect(uiDesignQaSkill).toMatch(/^disable-model-invocation: true$/m);
  });
});
