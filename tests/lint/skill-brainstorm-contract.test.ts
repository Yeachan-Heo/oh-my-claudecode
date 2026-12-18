import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILL_DIR = join(import.meta.dirname, '../../skills/brainstorm');
const SKILL_PATH = join(SKILL_DIR, 'SKILL.md');
const TECHNIQUES_PATH = join(SKILL_DIR, 'references/techniques.md');
const EXPORT_PATH = join(SKILL_DIR, 'references/export-template.md');

const TECHNIQUES = ['Pattern Spotting', 'Paradox Hunting', 'Naming the Unnamed', 'Contrast Creation'];
const EXPORT_SECTIONS = [
  'Narrative Arc',
  'Breakthroughs',
  'Named Concepts',
  'Patterns',
  'Paradoxes',
  'Applications',
  'Next Steps',
];
const CORE_BYTE_LIMIT = 5500;

/** Level-2 headings and the text under each, split at every line that starts with "## ". */
function sectionsOf(text: string): Array<{ heading: string; body: string }> {
  return text
    .split(/^(?=## )/m)
    .filter((chunk) => chunk.startsWith('## '))
    .map((chunk) => {
      const newline = chunk.indexOf('\n');
      return { heading: chunk.slice(0, newline), body: chunk.slice(newline + 1) };
    });
}

function level2Headings(text: string): string[] {
  return text.split('\n').filter((line) => line.startsWith('## ')).map((line) => line.slice(3).trim());
}

describe('brainstorm skill core', () => {
  const core = readFileSync(SKILL_PATH, 'utf8');

  it('names the four breakthrough techniques', () => {
    for (const technique of TECHNIQUES) {
      expect(core, `${technique} missing from SKILL.md`).toContain(technique);
    }
  });

  it('states the one-question-at-a-time rule', () => {
    expect(core.toLowerCase()).toContain('one question at a time');
  });

  it('points to both reference files', () => {
    expect(core).toContain('references/techniques.md');
    expect(core).toContain('references/export-template.md');
  });

  it('documents the --team flag', () => {
    expect(core).toContain('--team');
  });

  it('keeps the core under the byte limit', () => {
    expect(Buffer.byteLength(core, 'utf8')).toBeLessThan(CORE_BYTE_LIMIT);
  });

  it('calls omc ask only inside the --team section, and that section requires at least two providers', () => {
    const withAsk = sectionsOf(core).filter((section) => section.body.includes('omc ask'));
    expect(withAsk, 'omc ask must appear in exactly one section').toHaveLength(1);
    const [teamSection] = withAsk;
    expect(teamSection.heading).toContain('--team');
    expect(teamSection.body).toContain('at least two providers');
  });
});

describe('brainstorm techniques reference', () => {
  const techniques = readFileSync(TECHNIQUES_PATH, 'utf8');

  it('has exactly four technique headings, one per technique', () => {
    const headings = level2Headings(techniques);
    expect(headings).toHaveLength(TECHNIQUES.length);
    for (const technique of TECHNIQUES) {
      expect(headings, `${technique} heading`).toContain(technique);
    }
  });
});

describe('brainstorm export template reference', () => {
  const template = readFileSync(EXPORT_PATH, 'utf8');

  it('has exactly seven export section headings', () => {
    const headings = level2Headings(template);
    expect(headings).toHaveLength(EXPORT_SECTIONS.length);
    for (const section of EXPORT_SECTIONS) {
      expect(headings.some((heading) => heading.startsWith(section)), `${section} heading`).toBe(true);
    }
  });
});
