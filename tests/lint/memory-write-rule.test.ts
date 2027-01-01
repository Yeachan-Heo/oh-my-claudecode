import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MEMORY_WRITE_RULE,
  MEMORY_WRITE_RULE_END,
  MEMORY_WRITE_RULE_START,
} from '../../scripts/lib/memory-write-rule.mjs';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const COPIES = ['docs/CLAUDE.md', 'skills/remember/SKILL.md'];
/** Files that describe memory to the model or to users. They hold no copy of the rule, only short claims about it. */
const DESCRIPTIONS = [
  'README.md',
  'agents/executor.md',
  'docs/ARCHITECTURE.md',
  'src/tools/memory-tools.ts',
  'src/tools/notepad-tools.ts',
  'src/tools/wiki-tools.ts',
];
/** Phrases that promise what no code does, or send a fact to a place the rule does not name. */
const FORBIDDEN_PHRASES = [
  '(7 days)',
  '<remember priority> (permanent)',
  'auto-pruned after 7 days',
  'belong in Claude Code auto memory',
  'a manual edit of the notepad file',
];

/** The text between the markers of one copy, with the line break after the start marker and before the end marker removed. */
function copyOf(relativePath: string): string {
  const text = readFileSync(join(REPO_ROOT, relativePath), 'utf8');
  expect(text.split(MEMORY_WRITE_RULE_START), `${relativePath} must carry the start marker once`).toHaveLength(2);
  expect(text.split(MEMORY_WRITE_RULE_END), `${relativePath} must carry the end marker once`).toHaveLength(2);
  const start = text.indexOf(MEMORY_WRITE_RULE_START) + MEMORY_WRITE_RULE_START.length;
  const end = text.indexOf(MEMORY_WRITE_RULE_END);
  expect(end, `${relativePath} has its end marker before its start marker`).toBeGreaterThan(start);
  return text.slice(start, end).replace(/^\n/, '').replace(/\n$/, '');
}

describe('memory write rule copies', () => {
  it.each(COPIES)('%s carries the rule of memory-write-rule.mjs character for character', (relativePath) => {
    expect(copyOf(relativePath)).toBe(MEMORY_WRITE_RULE);
  });

  it.each([...COPIES, ...DESCRIPTIONS])('%s has no forbidden retention or routing phrase', (relativePath) => {
    const text = readFileSync(join(REPO_ROOT, relativePath), 'utf8');
    for (const phrase of FORBIDDEN_PHRASES) {
      expect(text, `${relativePath} must not contain ${JSON.stringify(phrase)}`).not.toContain(phrase);
    }
  });

  it.each(DESCRIPTIONS)('%s does not copy the rule', (relativePath) => {
    const text = readFileSync(join(REPO_ROOT, relativePath), 'utf8');
    expect(text).not.toContain(MEMORY_WRITE_RULE_START);
    expect(text).not.toContain(MEMORY_WRITE_RULE.split('\n')[0]);
  });
});
