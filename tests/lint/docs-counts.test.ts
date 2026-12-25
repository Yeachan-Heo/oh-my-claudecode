/**
 * Count headings in docs/REFERENCE.md must match the shipped tree.
 *
 * Counts in prose are not tested: they drifted and were removed. The
 * headings are the single place a count stays, so they are checked here.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { enumerateInstalledSurfaces } from '../../src/workflow/projections.js';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const REFERENCE = join(REPO_ROOT, 'docs', 'REFERENCE.md');

function headingTotal(doc: string, title: string): number {
  const match = new RegExp(`^## ${title} \\((\\d+) Total\\)$`, 'm').exec(doc);
  if (!match) {
    throw new Error(`no "## ${title} (N Total)" heading in docs/REFERENCE.md`);
  }
  return Number(match[1]);
}

// Names in the first column of the Skills section's tables. Slash-form rows
// (`/oh-my-claudecode:<x>`) are usage lines, not skill names.
function skillsTableNames(doc: string): string[] {
  const start = doc.indexOf('\n## Skills (');
  if (start < 0) {
    throw new Error('no "## Skills (N Total)" heading in docs/REFERENCE.md');
  }
  const rest = doc.slice(start + 1);
  const end = rest.indexOf('\n## ', 1);
  const section = end < 0 ? rest : rest.slice(0, end);
  return [...section.matchAll(/^\| `([^`/][^`]*)`/gm)].map((match) => match[1]);
}

describe('docs/REFERENCE.md count headings', () => {
  const doc = readFileSync(REFERENCE, 'utf8');

  it('lists each skill once in the Skills table', () => {
    const names = skillsTableNames(doc);
    const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
    expect(duplicates).toEqual([]);
  });

  it('Skills (N Total) equals the installed skills', () => {
    const installed = enumerateInstalledSurfaces(REPO_ROOT);
    expect(headingTotal(doc, 'Skills')).toBe(installed.skills.length);
  });

  it('keeps every Skills table row in the one table block under the heading', () => {
    const lines = doc.split('\n');
    const start = lines.findIndex((line) => line.startsWith('## Skills ('));
    const end = lines.findIndex((line, idx) => idx > start && line.startsWith('## '));
    const section = lines.slice(start, end);
    const header = section.findIndex((line) => line.startsWith('| Skill '));
    let blockEnd = header;
    while (blockEnd < section.length && section[blockEnd].startsWith('|')) blockEnd++;
    const rowsInBlock = section.slice(header, blockEnd).filter((line) => line.startsWith('| `')).length;
    const rowsInSection = section.filter((line) => line.startsWith('| `')).length;
    expect(rowsInBlock).toBe(rowsInSection);
    // Every line of the table is a three-cell row (or its separator), so a two-cell command row cannot sit in it.
    for (const line of section.slice(header, blockEnd)) {
      expect(line.split('|').length - 2, line).toBe(3);
    }
  });

  it('Agents (N Total) equals the agent files', () => {
    const agents = readdirSync(join(REPO_ROOT, 'agents')).filter((name) => name.endsWith('.md'));
    expect(headingTotal(doc, 'Agents')).toBe(agents.length);
  });
});
