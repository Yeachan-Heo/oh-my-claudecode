/**
 * Docs audit and doc-sync skills.
 *
 *  (a) docs-audit names the OMC docs pages, the env inventory and the
 *      validation command it relies on;
 *  (b) no file of docs-audit, and the doc-sync surface-impact reference,
 *      refers to the consumers of the upstream skill it was ported from
 *      (qwen-code docs bundle, its _meta.ts navigation and its qc-helper index);
 *  (c) doc-sync documents --worktree in its argument-hint and body, and its body
 *      points to the surface-impact reference.
 */

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const SKILLS_DIR = join(REPO_ROOT, 'skills');
const DOCS_AUDIT_DIR = join(SKILLS_DIR, 'docs-audit');
const DOC_SYNC_DIR = join(SKILLS_DIR, 'doc-sync');
const SURFACE_IMPACT = join(DOC_SYNC_DIR, 'references', 'surface-impact.md');
const SURFACE_IMPACT_MAX_BYTES = 2.5 * 1024;
const FOREIGN_CONSUMERS = ['_meta.ts', 'qc-helper', 'docs/users/'];
const VALIDATION_COMMAND =
  'npx vitest run tests/lint/docs-targets.test.ts tests/lint/docs-counts.test.ts tests/lint/omc-env-inventory.test.ts';

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

function foreignConsumersIn(path: string): string[] {
  const text = readFileSync(path, 'utf8');
  return FOREIGN_CONSUMERS.filter((needle) => text.includes(needle));
}

describe('docs-audit skill', () => {
  it('names the OMC docs pages, the env inventory and the validation command', () => {
    const text = readFileSync(join(DOCS_AUDIT_DIR, 'SKILL.md'), 'utf8');
    for (const needle of ['docs/REFERENCE.md', 'docs/CLAUDE.md', 'omc-env-inventory.json', VALIDATION_COMMAND]) {
      expect(text, `docs-audit/SKILL.md must mention ${needle}`).toContain(needle);
    }
  });

  it('carries no qwen-code consumers in any of its files', () => {
    const problems = filesUnder(DOCS_AUDIT_DIR).flatMap((file) =>
      foreignConsumersIn(file).map((needle) => `${file} ${needle}`),
    );
    expect(problems).toEqual([]);
  });
});

describe('doc-sync surface-impact reference', () => {
  it('stays within 2.5 KB', () => {
    expect(statSync(SURFACE_IMPACT).size).toBeLessThanOrEqual(SURFACE_IMPACT_MAX_BYTES);
  });

  it('carries no qwen-code consumers', () => {
    expect(foreignConsumersIn(SURFACE_IMPACT)).toEqual([]);
  });

  it('gives the same validation command as docs-audit', () => {
    expect(readFileSync(SURFACE_IMPACT, 'utf8')).toContain(VALIDATION_COMMAND);
  });
});

describe('doc-sync --worktree mode', () => {
  it('advertises --worktree in argument-hint and documents it in the body', () => {
    const text = readFileSync(join(DOC_SYNC_DIR, 'SKILL.md'), 'utf8');
    const hint = text.match(/^argument-hint:\s*(.*)$/m)?.[1] ?? '';
    expect(hint).toContain('--worktree');
    expect(text.slice(text.indexOf('\n---\n', 4))).toContain('--worktree');
  });

  it('reads the staged and unstaged change against HEAD', () => {
    const text = readFileSync(join(DOC_SYNC_DIR, 'SKILL.md'), 'utf8');
    expect(text).toContain('`git diff HEAD --stat`');
    expect(text).toContain('`git diff HEAD`');
    expect(text).not.toMatch(/`git diff(?: --stat)?`/);
  });

  it('points its body to the surface-impact reference', () => {
    const text = readFileSync(join(DOC_SYNC_DIR, 'SKILL.md'), 'utf8');
    expect(text).toContain('references/surface-impact.md');
  });
});
