// The debate skill drives the council runner: the seats it can offer must be providers that accept --read-only,
// and the runner must dispatch seats without a shell, so model output is never parsed by one. A decision or task
// reaches omc council run only through a file read with cat, never typed into the command text.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const skill = readFileSync(join(ROOT, 'skills', 'debate', 'SKILL.md'), 'utf8');
const councilSkill = readFileSync(join(ROOT, 'skills', 'council', 'SKILL.md'), 'utf8');
const advisor = readFileSync(join(ROOT, 'scripts', 'run-provider-advisor.js'), 'utf8');
const council = readFileSync(join(ROOT, 'src', 'cli', 'commands', 'council.ts'), 'utf8');
const runner = readFileSync(join(ROOT, 'scripts', 'lib', 'council', 'runner.mjs'), 'utf8');

describe('debate skill', () => {
  it('offers only seats whose provider accepts --read-only', () => {
    const readOnly = [...(/const READ_ONLY_PROVIDERS = \[([^\]]*)\]/.exec(advisor)?.[1] ?? '').matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    const offered = [...(/const COUNCIL_PROVIDERS = \[([^\]]*)\]/.exec(council)?.[1] ?? '').matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    expect(readOnly.length).toBeGreaterThan(0);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.filter((provider) => !readOnly.includes(provider))).toEqual([]);
  });

  it('dispatches seats without a shell', () => {
    expect(runner).toMatch(/spawn\(PROVIDER_BINARIES\[provider\], args, \{/);
    expect(runner).not.toMatch(/\bshell\s*:/);
  });

  it('passes the decision or the task to omc council run through a file read with cat, never inside the command', () => {
    for (const doc of [skill, councilSkill]) {
      expect(doc).toMatch(/omc council run "\$\(cat <[^>]+>\)"/);
      expect(doc).not.toMatch(/omc council run "<[^>]+>"/);
    }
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
