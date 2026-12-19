// The debate skill text against the code it drives: the seats it offers must be providers that `omc ask --read-only` accepts,
// and round prompts must not be pasted into a quoted shell argument.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const skill = readFileSync(join(ROOT, 'skills', 'debate', 'SKILL.md'), 'utf8');
const advisor = readFileSync(join(ROOT, 'scripts', 'run-provider-advisor.js'), 'utf8');

describe('debate skill', () => {
  it('offers only seats whose provider accepts --read-only', () => {
    const readOnly = [...(/const READ_ONLY_PROVIDERS = \[([^\]]*)\]/.exec(advisor)?.[1] ?? '').matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    const seatsLine = skill.split('\n').find((line) => line.startsWith('- `--seats')) ?? '';
    const offered = [...seatsLine.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]);
    expect(readOnly.length).toBeGreaterThan(0);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.filter((provider) => !readOnly.includes(provider))).toEqual([]);
  });

  it('passes round prompts through a file and never inside a quoted argument', () => {
    expect(skill).not.toContain('--read-only "<prompt>"');
    expect(skill).toContain('"$(cat ');
  });
});
