import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { loadAgentPrompt } from '../agents/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

const uiDesignQaSkill = readFileSync(
  join(PROJECT_ROOT, 'skills', 'ui-design-qa', 'SKILL.md'),
  'utf-8'
);

const visualVerdictSkill = readFileSync(
  join(PROJECT_ROOT, 'skills', 'visual-verdict', 'SKILL.md'),
  'utf-8'
);

const ralplanSkill = readFileSync(
  join(PROJECT_ROOT, 'skills', 'ralplan', 'SKILL.md'),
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

  it('stays model-invocable because the designer agent calls it', () => {
    expect(uiDesignQaSkill).not.toContain('disable-model-invocation');
  });
});

describe('ui-design-qa pointers', () => {
  it('makes the designer agent prompt point at the contract and DESIGN.md', () => {
    const designerPrompt = loadAgentPrompt('designer');
    expect(designerPrompt).toContain('ui-design-qa');
    expect(designerPrompt).toContain('DESIGN.md');
  });

  it('names ui-design-qa in the visual-verdict skill', () => {
    expect(visualVerdictSkill).toContain('ui-design-qa');
  });

  it('names ui-design-qa in the ralplan skill', () => {
    expect(ralplanSkill).toContain('ui-design-qa');
  });
});
