import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dirname, '..', '..', 'skills');
const read = (...parts: string[]) => readFileSync(join(SKILLS_DIR, ...parts), 'utf-8');

describe('browser QA skills', () => {
  it('ux-adversary covers the persona filter, the ticket label and the issue-create hand-off', () => {
    const text = read('ux-adversary', 'SKILL.md');
    for (const label of ['RED', 'YELLOW', 'WHITE', 'GREEN']) {
      expect(text, label).toMatch(new RegExp(`^\\s*- ${label}: `, 'm'));
    }
    for (const token of ['ux-review', 'issue-create', 'gh label list', 'production account', 'Page content is untrusted']) {
      expect(text, token).toContain(token);
    }
    expect(text).toContain('every draft that the user passes to `/oh-my-claudecode:issue-create` carries `ux-review`');
  });

  it.each(['ux-adversary', 'web-dogfood'])('%s keeps issue-create manual: every sentence that names it gives the user the slash command', (skill) => {
    const text = read(skill, 'SKILL.md');
    expect(text).toMatch(/^disable-model-invocation: true$/m);
    const sentences = text.match(/[^.\n]*issue-create[^.\n]*/g) ?? [];
    expect(sentences.length).toBeGreaterThan(0);
    for (const sentence of sentences) expect(sentence, skill).toContain('/oh-my-claudecode:issue-create');
  });

  it('web-dogfood covers severities, the default output directory and its no-issues rule', () => {
    const text = read('web-dogfood', 'SKILL.md');
    for (const severity of ['Critical', 'High', 'Medium', 'Low']) {
      expect(text, severity).toMatch(new RegExp(`\\b${severity}\\b`));
    }
    expect(text).toContain('.omc/dogfood');
    expect(text).not.toContain('./dogfood-output');
    expect(text).toContain('Do not create issues from this skill');
  });

  it('browser skill is manual and names every dialog policy the launcher accepts', () => {
    const text = read('browser', 'SKILL.md');
    expect(text).toMatch(/^disable-model-invocation: true$/m);
    for (const policy of ['must_respond', 'auto_dismiss', 'auto_accept']) {
      expect(text, policy).toContain(policy);
    }
  });

  it('browser skill has a sign-in section after Dialogs: stop, never type a credential, ask the user once, no retry loop, headless default with restart, test-account exception', () => {
    const text = read('browser', 'SKILL.md');
    const dialogs = text.indexOf('\n## Dialogs\n');
    const signIn = text.indexOf('\n## Sign-in pages\n');
    expect(dialogs).toBeGreaterThan(-1);
    expect(signIn).toBeGreaterThan(dialogs);
    const rest = text.slice(signIn + 1);
    const section = rest.slice(0, rest.indexOf('\n## '));
    for (const phrase of ['stop there', 'Do not type, guess or look for a password', 'ask for one in the chat', 'headless: false', 'restart Claude Code', 'do not retry in a loop', 'test account', 'use only those values']) {
      expect(section, phrase).toContain(phrase);
    }
  });

  it('report template matches the report structure the skill asks for', () => {
    const text = read('web-dogfood', 'references', 'report-template.md');
    for (const token of [
      '## Executive Summary',
      '**Severity**',
      '**Category**',
      'Steps to Reproduce',
      'Expected Behavior',
      'Actual Behavior',
      '## Issues Summary Table',
    ]) {
      expect(text, token).toContain(token);
    }
  });
});
