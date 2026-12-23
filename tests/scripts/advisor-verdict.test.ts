// Tests of the role profiles file of the advisor (scripts/provider/lib/advisor-verdict.cjs, parseProfiles()): the section
// names are read from the file and are the keys of the profiles, so a heading named like an Object property (CONSTRUCTOR)
// is a profile of its own, and the usual sections keep their text. Works on the text only: no file system or network.
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const requireCjs = createRequire(import.meta.url);

describe('advisor protocols: the audit dictionary is not selectable', () => {
  it('OMC_PROVIDER_ADVISOR_PROTOCOL cannot select audit, and the premise-audit verdicts stay defined', () => {
    const { PROTOCOLS, VERDICTS } = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'advisor-verdict.cjs'));
    expect(PROTOCOLS, 'audit is not an advisor profile').not.toContain('audit');
    expect(VERDICTS.audit, 'the audit verdict dictionary stays for the parser').toBeDefined();
  });
});
const { parseProfiles } = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'advisor-verdict.cjs')) as {
  parseProfiles: (text: string) => { common: string; profiles: Record<string, string> };
};

describe('advisor role profiles: section names are plain keys', () => {
  it('a section heading named CONSTRUCTOR is a profile of its own', () => {
    const text = ['## COMMON', 'shared rules', '## CONSTRUCTOR', 'first line', 'second line', '## PLAN', 'plan rules', ''].join('\n');
    const { common, profiles } = parseProfiles(text);
    expect(common).toBe('shared rules');
    expect(profiles.constructor).toBe('first line\nsecond line');
    expect(profiles.plan).toBe('plan rules');
    expect(Object.keys(profiles)).toEqual(['constructor', 'plan']);
  });

  it('the usual sections keep their text and their order', () => {
    const { profiles } = parseProfiles('## COMMON\nc\n## PLAN\np1\np2\n## RESCUE\nr\n## FINAL\nf\n');
    expect(JSON.stringify(profiles)).toBe('{"plan":"p1\\np2","rescue":"r","final":"f"}');
  });
});
