import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL = readFileSync(join(REPO_ROOT, 'skills', 'streamdeck-cmux', 'SKILL.md'), 'utf8');
const DOC = readFileSync(join(REPO_ROOT, 'docs', 'STREAMDECK.md'), 'utf8');

describe('streamdeck-cmux skill', () => {
  it('is invoked by hand only: the frontmatter sets disable-model-invocation: true', () => {
    const frontmatter = SKILL.slice(0, SKILL.indexOf('\n---', 4));
    expect(SKILL.startsWith('---\n')).toBe(true);
    expect(frontmatter).toContain('name: streamdeck-cmux');
    expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
  });

  it('lists the eleven safety invariants as numbered lines and no twelfth', () => {
    for (let number = 1; number <= 11; number++) {
      expect(SKILL).toMatch(new RegExp(`^${number}\\. `, 'm'));
    }
    expect(SKILL).not.toMatch(/^12\. /m);
  });

  it('drives the panel through omc deck status and omc deck reply, not an SDK socket', () => {
    expect(SKILL).toContain('omc deck status');
    expect(SKILL).toContain('omc deck reply');
    expect(SKILL).toContain('--id');
    expect(SKILL).toContain('--key');
    expect(SKILL).not.toMatch(/\bgjc sdk\b/i);
  });

  it('keeps the cmux key map for the session commands and the STEER and ABORT sequences', () => {
    expect(SKILL).toContain('cmux send');
    for (const command of ['/model', '/resume', '/exit', '/clear', '/btw']) {
      expect(SKILL).toContain(command);
    }
    expect(SKILL).toContain('STEER');
    expect(SKILL).toContain('ABORT');
  });

  it('names the reachable field and the operator reply rule', () => {
    expect(SKILL).toContain('reachable');
    expect(SKILL).toContain('shift+tab');
  });

  it('points at docs/STREAMDECK.md for the scope, the reply checks and the probe result', () => {
    expect(SKILL).toContain('docs/STREAMDECK.md');
    expect(DOC).toContain('Probe status');
  });
});
