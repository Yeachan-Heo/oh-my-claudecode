import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { compactPluginSkillPayload } from '../installer/index.js';
import { parseFrontmatter } from '../utils/frontmatter.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_PATH = join(REPO_ROOT, 'skills', 'agent-quality', 'SKILL.md');
const CLI_SOURCE_PATH = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const COMPACT_SHIM_BUDGET_BYTES = 2048;

// Symptom-to-command references that steps 1-6 of the checklist must name.
const DIAGNOSIS_REFERENCES = [
  '/model',
  '/status',
  '/context',
  '/usage',
  'omc jev status',
  'autoCompactWindow',
  '/autocompact',
  '/memory',
  'notepad_read',
  'project_memory_read',
  '/skills',
  '/mcp',
  'OMC_DISABLE_TOOLS',
  '.omc/state/checkpoints',
  'omc session friction report',
  'omc session search',
  'session_search',
];

function readSkill(): string {
  return readFileSync(SKILL_PATH, 'utf-8');
}

describe('agent-quality skill', () => {
  it('is a manual-only entrypoint', () => {
    const { metadata } = parseFrontmatter(readSkill());
    expect(String(metadata['disable-model-invocation'])).toBe('true');
    expect(metadata.name).toBe('agent-quality');
  });

  it('has seven numbered steps, from the most frequent cause to the symptom table', () => {
    const headings = readSkill().match(/^## [1-7]\. /gm) ?? [];
    expect(headings).toHaveLength(7);
  });

  it('names the host and OMC commands of steps 1-6', () => {
    const body = readSkill();
    for (const reference of DIAGNOSIS_REFERENCES) {
      expect(body, reference).toContain(reference);
    }
  });

  it('references only omc subcommands that the CLI registers', () => {
    const cliSource = readFileSync(CLI_SOURCE_PATH, 'utf-8');
    const invocations = [...readSkill().matchAll(/`omc ([^`]+)`/g)].map((match) => match[1]);
    expect(invocations.length).toBeGreaterThan(0);

    for (const invocation of invocations) {
      const words = invocation.split(/\s+/).filter((word) => /^[a-z][\w-]*$/.test(word));
      for (const word of words) {
        expect(cliSource, `omc ${invocation}: ${word}`).toMatch(new RegExp(`command\\('${word}[ ']`));
      }
    }
  });

  it('keeps the installed plugin shim under the per-file budget', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'omc-agent-quality-shim-'));
    try {
      const skillDir = join(tempRoot, 'skills', 'agent-quality');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), readSkill());

      const result = compactPluginSkillPayload(tempRoot);
      const shim = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');

      expect(result.errors).toEqual([]);
      expect(result.compacted).toBe(1);
      expect(existsSync(join(tempRoot, 'skill-bodies', 'agent-quality', 'SKILL.md'))).toBe(true);
      expect(Buffer.byteLength(shim)).toBeLessThan(COMPACT_SHIM_BUDGET_BYTES);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
