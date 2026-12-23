import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILL_DIR = join(import.meta.dirname, '../../skills/test-audit');
const skillMd = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
const campaignMd = readFileSync(join(SKILL_DIR, 'references/campaign.md'), 'utf8');
const mutationMd = readFileSync(join(SKILL_DIR, 'references/mutation.md'), 'utf8');
const ledgerMd = readFileSync(join(SKILL_DIR, 'references/ledger.md'), 'utf8');

describe('test-audit skill', () => {
  it.each(['R', 'F', 'C', 'D'])('defines rating %s with its meaning', (mark) => {
    expect(skillMd).toMatch(new RegExp(`^- \\*\\*${mark} \\(`, 'm'));
  });

  it('requires a mutation confirmed by a sha256 check, in the Mutation check section of SKILL.md', () => {
    const section = skillMd.split(/^## /m).find((part) => part.startsWith('Mutation check')) ?? '';
    expect(section, 'Mutation check section').not.toBe('');
    expect(section).toContain('one mutation is required');
    expect(section).toContain('references/mutation.md');
    expect(mutationMd).toContain('sha256');
  });

  it('states one mutation rule, the same in the skill and the campaign', () => {
    const rule = 'one mutation is required for each R test that is the single keeper';
    expect(skillMd).toContain(rule);
    expect(campaignMd).toContain('mutation rule');
    expect(campaignMd).not.toMatch(/for each restored contract, make one/);
  });

  it('backs up each mutated file under a path-unique name and restores it in the same step', () => {
    expect(mutationMd).toContain('<repo-relative path with / replaced by __>.<sha256>');
    expect(mutationMd).toContain('mutation in progress');
    expect(mutationMd).toMatch(/Restore the file from the backup in this same step, even if the keeper run fails/);
    expect(mutationMd).not.toMatch(/copy it to `\.omc\/test-audit\/mutation\/`\./);
  });

  it('computes the backup digest before the mutation in progress line that names the backup', () => {
    const digest = mutationMd.indexOf('Compute the sha256 digest');
    const marker = mutationMd.indexOf('mutation in progress: <file> <backup>');
    expect(digest, 'digest step').toBeGreaterThanOrEqual(0);
    expect(marker, 'ledger marker').toBeGreaterThan(digest);
  });

  it('keeps the campaign as eight numbered steps in order', () => {
    const steps = [...campaignMd.matchAll(/^## (\d+)\. /gm)].map((match) => Number(match[1]));
    expect(steps).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('serializes mutations across all agents with one lock taken before the first backup', () => {
    expect(mutationMd).toContain('.omc/test-audit/mutation.lock');
    expect(mutationMd.indexOf('.omc/test-audit/mutation.lock')).toBeLessThan(mutationMd.indexOf('Compute the sha256 digest'));
    expect(campaignMd).toContain('mutation.lock');
  });

  it('removes the owner file before the lock directory, on release and on recovery', () => {
    const rmdirLines = mutationMd.split('\n').filter((line) => line.includes('rmdir'));
    expect(rmdirLines).toHaveLength(2);
    for (const line of rmdirLines) {
      const owner = line.indexOf('mutation.lock/owner');
      expect(owner, line).toBeGreaterThanOrEqual(0);
      expect(line.indexOf('rmdir'), line).toBeGreaterThan(owner);
    }
  });

  it('forbids deleting a test from a failing baseline', () => {
    expect(skillMd).toContain('failing baseline');
  });

  it('gives the ledger the five columns of a rating record', () => {
    expect(ledgerMd).toContain('| file | declaration | rating | evidence | absorbing owner |');
  });
});
