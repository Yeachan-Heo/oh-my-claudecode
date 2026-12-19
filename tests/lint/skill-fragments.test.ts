import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Long skills are split: the body that is printed on request moves to a guide or a reference file, and the skill keeps
// a pointer to each section. These checks hold the split in place: the byte limits, and every pointer finding its target.

const read = (rel: string): string => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const headings = (text: string): Set<string> =>
  new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((match) => match[1].trim()));

// Limits are the measured size after the split, rounded up to 1000 bytes.
const LIMITS: Record<string, number> = {
  'skills/omc-doctor/SKILL.md': 44000,
  'skills/team/SKILL.md': 32000,
};

const doctor = read('skills/omc-doctor/SKILL.md');
const doctorGuide = read('scripts/omc-doctor-guide.md');
const team = read('skills/team/SKILL.md');
const teamReference = read('skills/team/reference.md');

describe('skill size and fragments on request', () => {
  it.each(Object.entries(LIMITS))('%s stays within its byte limit', (file, limit) => {
    expect(bytes(read(file))).toBeLessThanOrEqual(limit);
  });

  it('every guide section the omc-doctor skill names exists in the guide', () => {
    const named = [
      ...doctor.matchAll(/guide section `([a-z][a-z0-9-]*)`/g),
    ].map((match) => match[1]);
    const guideNames = new Set(
      [...doctorGuide.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim()),
    );
    const missing = [...new Set(named)].filter((name) => !guideNames.has(name));
    expect(missing, `guide sections named by the skill but missing from omc-doctor-guide.md`).toEqual([]);
    expect(named.length).toBeGreaterThan(0);
  });

  it('every reference.md section the team skill points to exists in reference.md', () => {
    const named = [...team.matchAll(/`reference\.md`, section `([^`]+)`/g)].map((match) => match[1]);
    const names = headings(teamReference);
    const missing = [...new Set(named)].filter((name) => !names.has(name));
    expect(missing, `reference.md sections named by the team skill but missing from reference.md`).toEqual([]);
    expect(named.length).toBeGreaterThan(0);
  });

  it('keeps the stop rules and the resume check in the team skill', () => {
    expect(team).toContain('### Verify/Fix Loop and Stop Conditions');
    expect(team).toContain('### Resume Check (Before Initialization)');
    expect(team).toContain('### Shutdown Protocol (BLOCKING)');
    expect(bytes(team.slice(0, team.indexOf('### Verify/Fix Loop and Stop Conditions')))).toBeLessThan(20000);
  });

  it('keeps the outdated-plugin fix in the omc-doctor skill and no step 7 or later with its body', () => {
    expect(doctor).toContain('### Fix: Outdated Plugin');
    for (const part of doctor.split(/^(?=#{1,3} )/m)) {
      const step = part.match(/^### Step (\d+): /);
      if (!step || Number(step[1]) < 7) continue;
      expect(part, `Step ${step[1]} keeps its shell blocks in the skill`).not.toMatch(/^```/m);
    }
  });
});
