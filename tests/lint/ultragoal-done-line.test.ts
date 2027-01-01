/**
 * The ultragoal skill files name the DONE line as a line the status output contains, not as the line it ends with.
 * The status output prints other lines after it, so "ends with" would be false.
 */

import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { ULTRAGOAL_DONE_LINE } from '../../src/ultragoal/artifacts.js';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const SKILL_FILES = ['SKILL.md', 'enforcement.md'];

describe('ultragoal skill: DONE line wording', () => {
  for (const file of SKILL_FILES) {
    const text = readFileSync(join(REPO_ROOT, 'skills', 'ultragoal', file), 'utf-8');

    it(`${file} quotes the exact DONE line`, () => {
      expect(text).toContain(`\`${ULTRAGOAL_DONE_LINE}\``);
    });

    it(`${file} does not say the DONE line ends the output`, () => {
      expect(text).not.toMatch(/ends with/i);
    });
  }
});
