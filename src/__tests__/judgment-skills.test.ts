import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(TESTS_DIR, '..', '..', 'skills');

function read(path: string): string {
  return readFileSync(path, 'utf-8');
}

describe('moonshot skill', () => {
  const skillDir = join(SKILLS_DIR, 'moonshot');
  const MODE_FILES = [
    'mode-1-speed.md',
    'mode-2-reduction.md',
    'mode-3-properties.md',
    'mode-4-invariants.md',
  ];

  it('is listed in the manual skill contract', () => {
    const contract = read(join(TESTS_DIR, 'manual-skill-contract.test.ts'));
    expect(contract).toMatch(/\{ name: 'moonshot', maxBytes: \d+ \}/);
  });

  it('ships one reference file per mode and SKILL.md links each of them', () => {
    const skill = read(join(skillDir, 'SKILL.md'));
    for (const file of MODE_FILES) {
      expect(existsSync(join(skillDir, 'references', file)), file).toBe(true);
      expect(skill, file).toContain(`references/${file}`);
    }
  });

  it('states the proof vocabulary and the measurement skills it relies on', () => {
    const skill = read(join(skillDir, 'SKILL.md'));
    for (const term of ['Proved', 'Falsified', 'Unverified', 'benchmark-checklist', 'perf-diagnosis']) {
      expect(skill, term).toContain(term);
    }
  });

  it('uses fast-check for property tests in mode 3', () => {
    expect(read(join(skillDir, 'references', 'mode-3-properties.md'))).toContain('fast-check');
  });

  it('names the source of the speed lens in mode 1', () => {
    expect(read(join(skillDir, 'references', 'mode-1-speed.md'))).toContain(
      'Source: loopx/skills/loopx-performance-diagnosis/SKILL.md',
    );
  });
});
