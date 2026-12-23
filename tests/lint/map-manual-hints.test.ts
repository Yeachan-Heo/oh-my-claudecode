import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(import.meta.dirname, '../../skills');
const MAP = readFileSync(join(SKILLS_DIR, 'map', 'SKILL.md'), 'utf8');

// Skills the model cannot invoke: their frontmatter sets disable-model-invocation.
const MANUAL_SKILLS = new Set(
  readdirSync(SKILLS_DIR).filter((name) => {
    const path = join(SKILLS_DIR, name, 'SKILL.md');
    return existsSync(path) && /^disable-model-invocation:\s*true\s*$/m.test(readFileSync(path, 'utf8'));
  }),
);

// Table rows of the map, without the header and separator rows.
const ROWS = MAP.split('\n').filter((line) => /^\| .* \|$/.test(line) && !/^\| (You are here|Job|---)/.test(line));

describe('map rows that route to a manual-only skill', () => {
  it('sees the manual-only skills the map names', () => {
    for (const name of ['harbor', 'tech-debt-audit', 'test-audit', 'refit']) {
      expect(MANUAL_SKILLS.has(name), name).toBe(true);
    }
  });

  it('finds the four manual-only skills in the map rows, so the row check below never runs on an empty list', () => {
    const named = new Set<string>();
    for (const row of ROWS) {
      for (const [, name] of row.matchAll(/`([a-z][a-z0-9-]+)`/g)) {
        if (MANUAL_SKILLS.has(name)) named.add(name);
      }
    }
    expect(ROWS.length).toBeGreaterThan(0);
    for (const name of ['harbor', 'tech-debt-audit', 'test-audit', 'refit']) {
      expect(named.has(name), name).toBe(true);
    }
  });

  it('gives every such row the slash command the user must run', () => {
    const missing: string[] = [];
    for (const row of ROWS) {
      for (const [, name] of row.matchAll(/`([a-z][a-z0-9-]+)`/g)) {
        if (MANUAL_SKILLS.has(name) && !row.includes(`/oh-my-claudecode:${name}`)) {
          missing.push(`${name}: ${row.slice(0, 80)}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
