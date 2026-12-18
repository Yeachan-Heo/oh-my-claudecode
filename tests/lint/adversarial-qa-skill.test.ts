import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseFrontmatter } from '../../src/utils/frontmatter.js';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const SKILL_DIR = join(REPO_ROOT, 'skills', 'adversarial-qa');
const FLAGS = ['--tests', '--build', '--lint', '--typecheck', '--interactive', '--custom', '--campaign'];
const END_STRINGS = [
  'ADVERSARIAL-QA COMPLETE',
  'ADVERSARIAL-QA STOPPED',
  'ADVERSARIAL-QA BLOCKED',
  'ADVERSARIAL-QA ERROR',
];
const MATRIX_COLUMNS = ['Class', 'Scenario', 'Exact command', 'Expected', 'Observed', 'Verdict', 'Artifact', 'Cleanup'];

const read = (rel: string): string => readFileSync(join(SKILL_DIR, rel), 'utf-8');
const cells = (row: string): string[] => row.split('|').slice(1, -1).map((cell) => cell.trim());

const source = read('SKILL.md');
const { metadata, body } = parseFrontmatter(source);
const matrix = read('references/scenario-matrix.md');
const campaign = read('references/campaign.md');

describe('adversarial-qa skill', () => {
  it('is manual-only and named adversarial-qa', () => {
    expect(metadata.name).toBe('adversarial-qa');
    expect(metadata['disable-model-invocation']).toBe('true');
  });

  it('stays under 6500 bytes', () => {
    expect(Buffer.byteLength(source, 'utf-8')).toBeLessThan(6500);
  });

  it('documents every flag it advertises in argument-hint', () => {
    const hint = source.match(/^argument-hint:\s*(.*)$/m)?.[1] ?? '';
    const flags = [...new Set(hint.match(/--[a-z][a-z0-9-]*/g) ?? [])].sort();
    expect(flags).toEqual([...FLAGS].sort());
    for (const flag of FLAGS) {
      expect(body, `${flag} is in argument-hint but not the skill body`).toContain(flag);
    }
  });

  it('ends with the four status lines', () => {
    for (const end of END_STRINGS) {
      expect(body, end).toContain(end);
    }
  });

  it('caps the run at 5 cycles and never writes the ultraqa mode state', () => {
    expect(body).toContain('at most 5 cycles');
    expect(body).not.toContain('"mode":"ultraqa"');
    expect(body).not.toContain('state_write');
  });

  it('delegates --interactive to the qa-tester agent and links its two reference files', () => {
    expect(body).toContain('qa-tester');
    expect(body).toContain('references/scenario-matrix.md');
    expect(body).toContain('references/campaign.md');
  });

  it('credits the MIT sources it adapts', () => {
    expect(source).toContain('credits:');
    expect(source).toContain('ultraqa');
    expect(source).toContain('auto-qa');
  });
});

describe('adversarial-qa scenario matrix', () => {
  it('has exactly eight class headings, H1 to H8', () => {
    const headings = [...matrix.matchAll(/^#{1,6} H([1-8])\b/gm)].map((match) => match[1]);
    expect(headings).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
  });

  it('uses the eight matrix columns', () => {
    const header = matrix.split('\n').find((line) => line.startsWith('| Class |'));
    expect(header, 'matrix header row').toBeDefined();
    expect(cells(header as string)).toEqual(MATRIX_COLUMNS);
  });

  it('keeps columns 2 to 7 identical to the verify evidence matrix header', () => {
    const verify = readFileSync(join(REPO_ROOT, 'skills', 'verify', 'SKILL.md'), 'utf-8');
    const verifyHeader = verify.split('\n').find((line) => line.startsWith('| Scenario |'));
    expect(verifyHeader, 'verify header row').toBeDefined();
    const ours = cells(matrix.split('\n').find((line) => line.startsWith('| Class |')) as string);
    expect(ours.slice(1, 7)).toEqual(cells(verifyHeader as string).slice(0, 6));
  });
});

describe('adversarial-qa campaign reference', () => {
  it('keeps the ledger under .omc/qa and gates merges on explicit consent', () => {
    expect(campaign).toContain('.omc/qa/');
    expect(campaign).toContain('ledger.md');
    expect(campaign).toMatch(/explicit (user )?consent/);
  });

  it('routes lanes through team and each fix through review and pr', () => {
    expect(campaign).toContain('team');
    expect(campaign).toContain('/oh-my-claudecode:review');
    expect(campaign).toContain('/oh-my-claudecode:pr');
  });
});

describe('ultraqa stub', () => {
  it('points hostile scenarios to adversarial-qa', () => {
    const stub = parseFrontmatter(readFileSync(join(REPO_ROOT, 'skills', 'ultraqa', 'SKILL.md'), 'utf-8')).body;
    expect(stub).toContain('/oh-my-claudecode:adversarial-qa');
  });
});
