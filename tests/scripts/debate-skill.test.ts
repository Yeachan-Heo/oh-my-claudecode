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

  it('takes a verdict only from the stdout of the sidecar and leaves it empty after a non-zero exit', () => {
    expect(skill).toContain('OMC_ASK_ARTIFACT_JSON=1 omc ask');
    expect(skill).toContain('Take the verdict only from `stdout`');
    expect(skill).toContain('When `exitCode` is not 0, the verdict is empty');
    expect(skill).not.toContain("Read the last `VERDICT:` line of each seat's final answer");
  });

  it('takes artifact paths from the path omc ask prints, with the debate directory beside the ask directory', () => {
    expect(skill).toContain('`omc ask` prints the path of each artifact');
    expect(skill).toContain('the `ask` directory is its parent');
    expect(skill).not.toContain('.omc/artifacts/debate/<slug>-<timestamp>/seats.json');
  });

  it('tells map that debate runs only when the user starts it', () => {
    const map = readFileSync(join(ROOT, 'skills', 'map', 'SKILL.md'), 'utf8');
    expect(map).toContain('`debate` — run `/oh-my-claudecode:debate` manually');
  });
});
