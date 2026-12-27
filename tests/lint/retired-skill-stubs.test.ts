import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RETIRED_SKILL_REPLACEMENTS, validateSkillName } from '../../src/config/quality-gates.js';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));

// Retired in 5.0.0 with a successor. None of them ships a skill directory; the names stay rejected.
const RETIRED_NAMES = [
  'ccg',
  'deep-dive',
  'learner',
  'mcp-setup',
  'merge-readiness',
  'omc-reference',
  'omc-teams',
  'sciomc',
  'ultraqa',
  'ultrawork',
  'writer-memory',
];

describe('retired-name skills are removed (5.0.0)', () => {
  it.each(RETIRED_NAMES)('%s has no skill directory', (name) => {
    expect(existsSync(join(REPO_ROOT, 'skills', name)), name).toBe(false);
  });

  it.each(RETIRED_NAMES)('%s is not listed in the plugin manifest', (name) => {
    const manifest = readFileSync(join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf-8');
    expect(manifest, name).not.toContain(`"./skills/${name}/"`);
  });

  it.each(RETIRED_NAMES)('%s is rejected by quality gates with its replacement', (name) => {
    const replacement = RETIRED_SKILL_REPLACEMENTS[name];
    expect(replacement, `${name} replacement`).toBeTruthy();
    const result = validateSkillName(name);
    expect(result.valid, name).toBe(false);
    expect(result.error, name).toContain(replacement as string);
  });
});
