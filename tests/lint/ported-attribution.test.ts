import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');
const NOTICE = readFileSync(join(REPO_ROOT, 'NOTICE-qwen-code.md'), 'utf8');
const CREDITS = readFileSync(join(REPO_ROOT, 'docs', 'CREDITS.md'), 'utf8');

// Rows of the NOTICE table: `| \`<adapted file>\` | \`<upstream path>\` |`.
const ADAPTED = [...NOTICE.matchAll(/^\| `(skills\/[^`]+)` \| `([^`]+)` \|$/gm)].map((match) => ({
  file: match[1],
  upstream: match[2],
}));

const SCRIPTS = ADAPTED.filter((entry) => /\.(py|sh)$/.test(entry.file));

describe('NOTICE-qwen-code.md', () => {
  it('lists adapted files', () => {
    expect(SCRIPTS.length).toBeGreaterThan(0);
  });

  it.each(SCRIPTS)('keeps the qwen-code header and upstream path in $file', ({ file, upstream }) => {
    const text = readFileSync(join(REPO_ROOT, file), 'utf8');
    expect(text).toContain('# Adapted from qwen-code (Apache-2.0), see NOTICE-qwen-code.md.');
    expect(text).toContain(`# Source: .qwen/skills/${upstream}`);
  });

  it.each(ADAPTED)('names no target-code origin in $file', ({ file }) => {
    expect(readFileSync(join(REPO_ROOT, file), 'utf8')).not.toMatch(/target-code|\.target\//);
  });

  it('names no target-code origin in itself', () => {
    expect(NOTICE).not.toMatch(/target-code|\.target\//);
  });
});

// Markdown references adapted from qwen-code carry no header, so the NOTICE table is their only attribution.
const DERIVED_REFERENCES = [
  ['skills/repo-hygiene/references/scan.md', 'repo-hygiene/references/scan.md'],
  ['skills/repo-hygiene/references/fix.md', 'repo-hygiene/references/fix.md'],
  ['skills/find-simplifications/references/survey.md', 'find-simplifications/references/survey.md'],
  ['skills/find-simplifications/references/land.md', 'find-simplifications/references/land.md'],
] as const;

describe('NOTICE-qwen-code.md derived references', () => {
  it.each(DERIVED_REFERENCES)('lists %s with its upstream path', (file, upstream) => {
    expect(ADAPTED).toContainEqual({ file, upstream });
  });
});

describe('docs/CREDITS.md', () => {
  it.each([
    'adversarial-qa',
    'agent-reproduce-feature',
    'agent-reproduce-align',
    'find-simplifications',
    'prompt-craft',
    'refactor',
    'repo-hygiene',
    'tech-debt-audit',
  ])('has a row for the %s skill', (name) => {
    expect(CREDITS).toMatch(new RegExp(`^\\| \`${name}\` skill \\|`, 'm'));
  });
});
