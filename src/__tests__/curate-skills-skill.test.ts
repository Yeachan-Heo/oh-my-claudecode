/**
 * Content contract of the curate-skills skill: it drives the omc skill-curator command, asks for consent before any
 * change, backs up before it archives, archives instead of deleting, and names the switch the idle clock needs.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const text = readFileSync(join(import.meta.dirname, '../../skills/curate-skills/SKILL.md'), 'utf8');
const procedure = text.slice(text.indexOf('## Procedure'), text.indexOf('## Limits'));

describe('curate-skills skill content', () => {
  it('uses the status, backup and archive subcommands of omc skill-curator', () => {
    expect(text).toContain('skill-curator status --json');
    expect(text).toContain('skill-curator backup');
    expect(text).toContain('skill-curator archive');
  });

  it('asks for consent before any change and backs up before the first archive', () => {
    expect(procedure).toContain('Ask for consent, then stop.');
    expect(procedure.indexOf('skill-curator backup')).toBeGreaterThan(-1);
    expect(procedure.indexOf('skill-curator backup')).toBeLessThan(procedure.indexOf('skill-curator archive <name>'));
  });

  it('documents restore, pinned and locked skills, and the 7-day observation gap', () => {
    expect(text).toContain('skill-curator restore <name>');
    expect(text).toContain('Pinned and locked skills');
    expect(text).toContain('7 days');
  });

  it('says the idle clock needs OMC_SKILL_CURATOR=1 in the environment that runs omc, and that stale detection is then unavailable', () => {
    expect(procedure).toContain('environment that runs `omc`');
    expect(procedure).toContain('do not conclude that nothing is stale');
  });

  it('tells a merge to update a learner-owned copy at the compatibility path', () => {
    expect(procedure).toContain('skills/<name>/SKILL.md');
    expect(procedure).toContain('copy fallback');
    expect(procedure).toContain('write the merged content there too');
  });

  it('never deletes a file', () => {
    expect(text).not.toMatch(/\b(rm|unlink|rmdir)\s+(-|\/|\.|~|\w)/);
    expect(text).not.toMatch(/\bgit rm\b/);
  });
});
