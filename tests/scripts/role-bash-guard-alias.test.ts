import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { canonicalTeamRole, DELEGATION_ROLE_ALIASES } from '../../scripts/lib/role-bash-guard.mjs';

const typesSource = readFileSync(
  fileURLToPath(new URL('../../src/features/delegation-routing/types.ts', import.meta.url)),
  'utf8',
);
const start = typesSource.indexOf('export const DEPRECATED_ROLE_ALIASES');
const block = typesSource.slice(start, typesSource.indexOf('};', start));
const fromSource: Record<string, string> = Object.fromEntries(
  [...block.matchAll(/^\s*'?([\w-]+)'?:\s*'([\w-]+)',/gm)].map((match) => [match[1], match[2]]),
);

describe('role alias map of the PreToolUse hook', () => {
  it('matches DEPRECATED_ROLE_ALIASES in the delegation routing', () => {
    expect(Object.keys(fromSource).length).toBeGreaterThan(0);
    expect(DELEGATION_ROLE_ALIASES).toEqual(fromSource);
  });

  it('maps an alias to its canonical name and passes other names through', () => {
    expect(canonicalTeamRole('quality-reviewer')).toBe('code-reviewer');
    expect(canonicalTeamRole('reviewer')).toBe('code-reviewer');
    expect(canonicalTeamRole('executor')).toBe('executor');
    expect(canonicalTeamRole('not-a-role')).toBe('not-a-role');
  });
});
