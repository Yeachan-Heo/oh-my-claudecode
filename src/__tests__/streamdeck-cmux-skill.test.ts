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
    const start = SKILL.indexOf('## Safety invariants');
    const invariants = SKILL.slice(start, SKILL.indexOf('\n## ', start + 1));
    for (let number = 1; number <= 11; number++) {
      expect(invariants).toMatch(new RegExp(`^${number}\\. `, 'm'));
    }
    expect(invariants).not.toMatch(/^12\. /m);
  });

  it('describes shift+tab as the permission mode switch and never as a thinking control', () => {
    expect(SKILL).not.toContain('Think level');
    expect(SKILL).not.toContain('is not an answer to any prompt');
    expect(SKILL).toMatch(/shift\+tab[^\n]*may approve the edit/);
    expect(SKILL).toMatch(/shift\+tab[^\n]*permission mode/);
    expect(SKILL).toMatch(/shift\+tab[^\n]*only when the operator asks/);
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

  it('records the cmux key names the panel sends as not verified on a live cmux', () => {
    expect(DOC).toContain('https://cmux.com/docs/api');
    expect(DOC).toContain('not verified on a live cmux');
  });

  it('points at docs/STREAMDECK.md for the scope, the reply checks and the probe result', () => {
    expect(SKILL).toContain('docs/STREAMDECK.md');
    expect(DOC).toContain('Probe status');
  });

  it('refuses a session with no status as one with no live process, not a background session as such', () => {
    expect(DOC).not.toContain('A background session has `state` and no `status`');
    expect(DOC).toContain('A session with no `status` has no live process');
  });

  it('documents the scope, the five reply checks in order, the coordinator route and the hook timing', () => {
    expect(DOC).toContain('## Scope');
    expect(DOC).toContain('## Reply checks');
    expect(DOC).toContain('## Coordinator sessions');
    expect(DOC).toContain('reachable');
    expect(DOC).toContain('submit_answer');
    expect(DOC).toContain('decide_permission');
    expect(DOC).toContain('AskUserQuestion');
    expect(DOC).toContain('idle_prompt');
    expect(DOC).toContain('hooks.md:2687');
    expect(DOC).toContain('hooks.md:2712');
    const checks = ['--id', 'CMUX_WORKSPACE_ID', 'host process', 'claude agents --json', 'cmuxCaptureSurface'];
    const positions = checks.map((check) => DOC.indexOf(check));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});
