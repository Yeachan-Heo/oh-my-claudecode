import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');

function read(path: string): string {
  return readFileSync(join(REPO_ROOT, path), 'utf8');
}

describe('issue-create skill contract', () => {
  const text = read('skills/issue-create/SKILL.md');

  it('writes the body to a temporary file, passes it with --body-file, and removes it on error', () => {
    expect(text).toContain('--body-file');
    expect(text).toContain('mktemp');
    expect(text).toContain('trap');
  });

  it('asks the user to agree to the draft before gh issue create runs', () => {
    const create = text.lastIndexOf('gh issue create --title');
    const gate = text.indexOf('**Show and wait.**');
    expect(create).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(0);
    expect(text.slice(gate, create)).toMatch(/do not create it until the user agrees/);
    expect(text).toContain('Never create an issue without the agreement');
  });

  it('passes the title and labels so the shell does not expand them', () => {
    expect(text).toContain("<<'ISSUE_TITLE'");
    expect(text).toContain('--title "$(cat "$title_file")"');
    expect(text).not.toMatch(/--title "<agreed title>"/);
    expect(text).toContain("--label '<label>'");
  });

  it('does not carry the gemini-cli maintainer-only label', () => {
    expect(text).not.toContain('maintainer only');
  });
});

describe('effort skill contract', () => {
  const text = read('skills/effort/SKILL.md');

  it('returns the effort JSON with one of the three estimates', () => {
    expect(text).toContain('"effort_estimate"');
    expect(text).toContain('"effort_reasoning"');
    for (const level of ['SMALL', 'MEDIUM', 'LARGE']) {
      expect(text).toContain(level);
    }
  });

  it('never rates an intermittent, platform- or environment-bound bug SMALL', () => {
    expect(text).toMatch(/intermittent/i);
    expect(text).toMatch(/never SMALL|must not be SMALL/);
  });

  it('reads the OMC level reference and the architecture doc, and asks explore when exploration output is missing', () => {
    expect(text).toContain('references/effort-levels.md');
    expect(text).toContain('docs/ARCHITECTURE.md');
    expect(text).toContain('explore');
    expect(existsSync(join(REPO_ROOT, 'skills/effort/references/effort-levels.md'))).toBe(true);
  });
});

describe('pr-reviewers domain step', () => {
  const text = read('skills/pr-reviewers/SKILL.md');

  it('builds the domain file list and passes it to plan --domain-files', () => {
    expect(text).toContain('--domain-files');
    expect(text).toContain('mktemp');
  });

  it('gathers the domain without asking the user questions', () => {
    expect(text).toMatch(/do not ask/i);
  });
});
