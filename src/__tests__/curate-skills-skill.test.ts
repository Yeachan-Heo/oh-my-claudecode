/**
 * Content contract of the curate-skills skill: it drives the omc skill-curator command, it archives instead of
 * deleting, and it contains no `rm ` command.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const text = readFileSync(join(import.meta.dirname, '../../skills/curate-skills/SKILL.md'), 'utf8');

describe('curate-skills skill content', () => {
  it('uses the status, backup and archive subcommands of omc skill-curator', () => {
    expect(text).toContain('skill-curator status --json');
    expect(text).toContain('skill-curator backup');
    expect(text).toContain('skill-curator archive');
  });

  it('never deletes with rm', () => {
    expect(text).not.toContain('rm ');
  });
});
