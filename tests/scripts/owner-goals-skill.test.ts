import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_DIR = join(fileURLToPath(import.meta.url), '..', '..', '..', 'skills', 'owner-goals');
const skillText = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf-8');
const frontmatter = (skillText.match(/^---\n([\s\S]*?)\n---\n/) ?? [])[1] ?? '';
const body = skillText.slice(skillText.indexOf('\n---\n', 4) + 5);

describe('owner-goals skill: frontmatter and layout', () => {
  it('is a manual skill with a name, a description and an argument hint', () => {
    expect(frontmatter).toMatch(/^name: owner-goals$/m);
    expect(frontmatter).toMatch(/^description: .+/m);
    expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    expect(frontmatter).toMatch(/^argument-hint: .+/m);
  });

  it('mentions every flag of its argument hint in the body', () => {
    const hint = (frontmatter.match(/^argument-hint: (.+)$/m) ?? [])[1] ?? '';
    const flags = [...hint.matchAll(/--[a-z][a-z-]*/g)].map((match) => match[0]);

    expect(flags.length).toBeGreaterThan(0);
    for (const flag of flags) expect(body).toContain(flag);
  });

  it('names only scripts that exist in the skill folder', () => {
    const scripts = ['export-owner-prompts.mjs', 'save-goals.mjs', 'request-ledger.mjs'];
    for (const script of scripts) {
      expect(skillText).toContain(script);
      expect(existsSync(join(SKILL_DIR, 'scripts', script))).toBe(true);
    }
    expect(existsSync(join(SKILL_DIR, 'scripts', 'lib', 'owner-prompts.mjs'))).toBe(true);
  });

  it('keeps the map prompt in references with the marker format and the three classification tests', () => {
    const mapPrompt = readFileSync(join(SKILL_DIR, 'references', 'map-prompt.md'), 'utf-8');

    expect(mapPrompt).toContain('MM-DD HH:MM');
    for (const term of ['rule', 'request', 'focus']) expect(mapPrompt.toLowerCase()).toContain(term);
    expect(mapPrompt).toContain('dismissed-rules.json');
  });

  it('puts the locator in every block that runs a script, because the shell keeps no variables between calls', () => {
    const prose = body.replace(/```[\s\S]*?```/g, '');
    expect(prose).not.toContain('"$S/');
    const blocks = [...body.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1] ?? '');
    const runs = blocks.filter((block) => block.includes('"$S/'));
    expect(runs.length).toBeGreaterThan(0);
    for (const block of runs) expect(block).toContain('S="$H/scripts"');
    expect(body).toContain('owner-goals scripts not found');
  });

  it('writes the goals, the map and the prompts under .omc/owner-goals', () => {
    expect(body).toContain('--goals .omc/owner-goals/goals.json');
    expect(body).toContain('--map .omc/owner-goals/owner-map.md');
    const mapPrompt = readFileSync(join(SKILL_DIR, 'references', 'map-prompt.md'), 'utf-8');
    for (const path of ['.omc/owner-goals/owner-map.md', '.omc/owner-goals/goals.json', '.omc/owner-goals/owner-goals.json', '.omc/owner-goals/dismissed-rules.json']) {
      expect(mapPrompt).toContain(path);
    }
  });

  it('keeps the full run and the run after --since in blocks of their own, so the one cannot stand in for the other', () => {
    const blocks = [...body.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1] ?? '');

    expect(blocks.some((block) => block.includes('--map') && block.includes('--carried-before'))).toBe(false);
    expect(blocks.filter((block) => block.includes('--carried-before'))).toHaveLength(1);
  });

  it('keeps SKILL.md within the size the shim budget allows', () => {
    expect(statSync(join(SKILL_DIR, 'SKILL.md')).size).toBeLessThan(12_000);
    expect(statSync(join(SKILL_DIR, 'references', 'map-prompt.md')).size).toBeLessThan(6_000);
  });
});
