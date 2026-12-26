import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GroupFile } from '../types.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const REPO_PATH = /(?:src|scripts|skills)\/[\w./-]+\.(?:ts|mjs|cjs|md|js)/g;

async function group(file: 'config' | 'teams'): Promise<GroupFile> {
  return ((await import(`../entries/${file}.js`)) as { default: GroupFile }).default;
}

const config = await group('config');
const teams = await group('teams');

/** Internal names of this change, by exact name, or by prefix when the name ends with a dot. */
const SCOPE = [
  'OMC_AUTOPILOT_NEEDS_FIX_FAILS',
  'OMC_MAX_SIBLING_SESSIONS',
  'omc-jsonc:security.disableAutoUpdate',
  'omc-jsonc:security.disableProjectSkills',
  'omc-jsonc:routing.modelAliases.',
  'omc-jsonc:autopilot.',
  'omc-jsonc:guards.factcheck.',
  'omc-jsonc:team.ops.',
];

function inScope(name: string): boolean {
  return SCOPE.some((key) => (key.endsWith('.') ? name.startsWith(key) : name === key));
}

/** Keys the skills read as instructions for the model. Their reason must say so. */
const SKILL_READ = /^omc-jsonc:(autopilot\.|team\.ops\.|guards\.factcheck\.enabled$)|^OMC_AUTOPILOT_NEEDS_FIX_FAILS$/;

const reasons = [...config.internal, ...teams.internal].filter((entry) => inScope(entry.name));

describe('reader reasons of the config and team keys', () => {
  it('finds the scoped internal names', () => {
    const names = reasons.map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining([
      'OMC_AUTOPILOT_NEEDS_FIX_FAILS',
      'OMC_MAX_SIBLING_SESSIONS',
      'omc-jsonc:security.disableProjectSkills',
      'omc-jsonc:security.disableAutoUpdate',
      'omc-jsonc:routing.modelAliases.haiku',
      'omc-jsonc:guards.factcheck.mode',
      'omc-jsonc:autopilot.maxIterations',
      'omc-jsonc:team.ops.maxAgents',
    ]));
  });

  it.each(reasons.map((entry) => [entry.name, entry.reason] as const))('%s names existing repository paths and claims no dead reader', (name, reason) => {
    expect(reason).not.toMatch(/no code (reads|calls)|nothing reads/i);
    const paths = reason.match(REPO_PATH) ?? [];
    expect(paths.length, `${name} names no repository path`).toBeGreaterThan(0);
    for (const path of paths) {
      expect(existsSync(resolve(REPO_ROOT, path)), `${name} names ${path}, which does not exist`).toBe(true);
    }
  });

  it.each(reasons.filter((entry) => SKILL_READ.test(entry.name)).map((entry) => [entry.name, entry.reason] as const))('%s says the skill reads it as an instruction for the model', (_name, reason) => {
    expect(reason).toContain('instruction for the model');
  });

  it('keeps OMC_MAX_SIBLING_SESSIONS out of the settings and in the internal list, with the warn mode', () => {
    expect(teams.settings.some((setting) => setting.name === 'OMC_MAX_SIBLING_SESSIONS')).toBe(false);
    const entry = teams.internal.find((item) => item.name === 'OMC_MAX_SIBLING_SESSIONS');
    expect(entry?.reason).toContain('selects warn mode');
  });
});
