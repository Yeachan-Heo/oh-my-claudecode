import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILL_DIR = join(import.meta.dirname, '../../skills/test-audit');
const skillMd = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
const campaignMd = readFileSync(join(SKILL_DIR, 'references/campaign.md'), 'utf8');
const ledgerMd = readFileSync(join(SKILL_DIR, 'references/ledger.md'), 'utf8');

describe('test-audit skill', () => {
  it.each(['R', 'F', 'C', 'D'])('defines rating %s with its meaning', (mark) => {
    expect(skillMd).toMatch(new RegExp(`^- \\*\\*${mark} \\(`, 'm'));
  });

  it('requires a mutation confirmed by a sha256 check', () => {
    const text = `${skillMd}\n${campaignMd}`;
    expect(text).toContain('mutation');
    expect(text).toContain('sha256');
  });

  it('keeps the campaign as eight numbered steps in order', () => {
    const steps = [...campaignMd.matchAll(/^## (\d+)\. /gm)].map((match) => Number(match[1]));
    expect(steps).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('forbids deleting a test from a failing baseline', () => {
    expect(skillMd).toContain('failing baseline');
  });

  it('gives the ledger the five columns of a rating record', () => {
    expect(ledgerMd).toContain('| file | declaration | rating | evidence | absorbing owner |');
  });
});
