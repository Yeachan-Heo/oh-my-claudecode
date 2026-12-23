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
const ADVISOR_PATH = join(import.meta.dirname, '../../scripts/run-provider-advisor.js');
const ASK_PATH = join(import.meta.dirname, '../../src/cli/ask.ts');

/** The quoted names in a constant array literal of a source file, read as text. */
function listConstant(path: string, name: string): string[] {
  const match = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(readFileSync(path, 'utf8'));
  expect(match, `${name} in ${path}`).not.toBeNull();
  return [...(match?.[1] ?? '').matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
}

/** Backticked lowercase provider names in a piece of skill text. */
const backtickedNames = (text: string): string[] => [...text.matchAll(/`([a-z][a-z-]*)`/g)].map((m) => m[1]);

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

  it('points to both reference files through the skill directory', () => {
    expect(core).toContain('${CLAUDE_SKILL_DIR}/references/techniques.md');
    expect(core).toContain('${CLAUDE_SKILL_DIR}/references/export-template.md');
  });

  it('seats only the providers that omc ask runs with --read-only, and names the rest as skipped', () => {
    const seats = core.slice(core.indexOf('**Seats.**'), core.indexOf('**Cost.**'));
    const [seatPart = '', skippedPart = ''] = seats.split('Skipped:');
    const readOnly = listConstant(ADVISOR_PATH, 'READ_ONLY_PROVIDERS');
    const askProviders = listConstant(ASK_PATH, 'ASK_PROVIDERS');
    // claude is the host session, so it is not a seat.
    expect(backtickedNames(seatPart).sort()).toEqual(readOnly.filter((p) => p !== 'claude').sort());
    expect(backtickedNames(skippedPart).sort()).toEqual(askProviders.filter((p) => !readOnly.includes(p)).sort());
    expect(core).not.toMatch(/omc ask (agy|cursor-agent)\b/);
  });

  it('keeps --read-only on the omc ask call and forbids --allow-write', () => {
    expect(core).toContain('omc ask <provider> --read-only');
    expect(core).toContain('Never pass `--allow-write`');
  });

  it('documents the --team flag', () => {
    expect(core).toContain('--team');
  });

  it('keeps the core under the byte limit', () => {
    expect(Buffer.byteLength(core, 'utf8')).toBeLessThan(CORE_BYTE_LIMIT);
  });

  it('calls omc ask only inside the --team section, and that section requires at least two providers', () => {
    // Counted over the whole file, so a mention in the intro, the frontmatter or a fenced block also counts.
    const team = sectionsOf(core).find((section) => section.heading.includes('--team'));
    expect(team, 'a --team section').toBeDefined();
    const askInTeam = (team?.body ?? '').split('omc ask').length - 1;
    expect(askInTeam, 'omc ask appears in the --team section').toBeGreaterThan(0);
    expect(askInTeam, 'every omc ask call lies in the --team section').toBe(core.split('omc ask').length - 1);
    expect(team?.body).toContain('at least two providers');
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
