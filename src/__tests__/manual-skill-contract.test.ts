import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compactPluginSkillPayload } from '../installer/index.js';

const ROOT = join(import.meta.dirname, '..', '..');

// Manually invoked skills (`disable-model-invocation: true`), one per line,
// sorted by name. `maxBytes` caps the SKILL.md size.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'blue-green-deploy', maxBytes: 6000 },
  { name: 'co-change', maxBytes: 6000 },
  { name: 'plan-attest', maxBytes: 1280 },
  { name: 'pr-program', maxBytes: 8192 },
];

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const RELATIVE_LINK = /(?:^|[\s(`'"])((?:references|scripts)\/[\w./-]+)/g;

function linksIn(text: string): string[] {
  return [...text.matchAll(RELATIVE_LINK)].map((match) => (match[1] ?? '').replace(/\.+$/, ''));
}

describe('manual skill contract', () => {
  it('lists skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    const skillDir = join(ROOT, 'skills', name);
    const skillPath = join(skillDir, 'SKILL.md');
    const text = readFileSync(skillPath, 'utf8');

    it(`${name}: declares disable-model-invocation: true`, () => {
      const frontmatter = text.match(FRONTMATTER)?.[1] ?? '';
      expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    });

    it(`${name}: every relative references/ and scripts/ link exists`, () => {
      const missing = linksIn(text).filter((link) => !existsSync(join(skillDir, link)));
      expect(missing).toEqual([]);
    });

    it(`${name}: SKILL.md stays below ${maxBytes} bytes`, () => {
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(maxBytes);
    });
  }
});

describe('plan-attest argument handoff', () => {
  it('the compacted plugin shim points at the archived body, which hands the arguments over without a shell $ARGUMENTS', () => {
    const plugin = mkdtempSync(join(tmpdir(), 'omc-plan-attest-compact-'));
    try {
      mkdirSync(join(plugin, 'skills'), { recursive: true });
      cpSync(join(ROOT, 'skills', 'plan-attest'), join(plugin, 'skills', 'plan-attest'), { recursive: true });

      expect(compactPluginSkillPayload(plugin)).toMatchObject({ compacted: 1, errors: [] });

      const shim = readFileSync(join(plugin, 'skills', 'plan-attest', 'SKILL.md'), 'utf8');
      expect(shim).toContain('skill-bodies/plan-attest/SKILL.md');
      const body = readFileSync(join(plugin, 'skill-bodies', 'plan-attest', 'SKILL.md'), 'utf8');
      expect(body).not.toContain('$ARGUMENTS');
      expect(body).toContain('`ARGUMENTS:`');
      expect(body).toContain('with none, run it bare');
    } finally {
      rmSync(plugin, { recursive: true, force: true });
    }
  });
});
