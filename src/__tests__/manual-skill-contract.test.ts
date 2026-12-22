import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compactPluginSkillPayload } from '../installer/index.js';

const ROOT = join(import.meta.dirname, '..', '..');

// Manually invoked skills (`disable-model-invocation: true`), one per line,
// sorted by name. `maxBytes` caps the SKILL.md size.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'actions-audit', maxBytes: 7000 },
  { name: 'api-design', maxBytes: 4000 },
  { name: 'blue-green-deploy', maxBytes: 6000 },
  { name: 'bot-webhook-ui', maxBytes: 4000 },
  { name: 'co-change', maxBytes: 6000 },
  { name: 'compress-file', maxBytes: 6000 },
  { name: 'connectors', maxBytes: 2048 },
  { name: 'curate-skills', maxBytes: 3000 },
  { name: 'data-analysis', maxBytes: 4500 },
  { name: 'goal-draft', maxBytes: 9500 },
  { name: 'plan-attest', maxBytes: 1280 },
  { name: 'pr-program', maxBytes: 8192 },
  { name: 'refine', maxBytes: 6000 },
  { name: 'repo-health', maxBytes: 6000 },
  { name: 'screenpipe', maxBytes: 4096 },
  { name: 'string-review', maxBytes: 4000 },
  { name: 'webchat', maxBytes: 1400 },
];

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const RELATIVE_LINK = /(?:^|[\s(`'"])((?:references|scripts)\/[\w./-]+)/g;

function linksIn(text: string): string[] {
  return [...text.matchAll(RELATIVE_LINK)].map((match) => (match[1] ?? '').replace(/\.+$/, ''));
}

describe('refine controller switch', () => {
  const text = readFileSync(join(ROOT, 'skills', 'refine', 'SKILL.md'), 'utf8');

  it('names the OMC_REFINE=1 switch and the manual steps it falls back to', () => {
    expect(text).toContain('OMC_REFINE=1');
    expect(text).toContain('Steps 0-4');
  });

  it('says that an unknown command means the switch is off, not a refusal to report', () => {
    expect(text).toContain("unknown command 'refine'");
  });
});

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

  it('compress-file is a manual skill, so the contract checks apply to it', () => {
    expect(MANUAL_SKILLS.map((skill) => skill.name)).toContain('compress-file');
  });

  it('compress-file is routed from the skill map', () => {
    expect(readFileSync(join(ROOT, 'skills', 'map', 'SKILL.md'), 'utf8')).toContain('compress-file');
  });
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

describe('actions-audit --report-only and decision log', () => {
  const text = readFileSync(join(ROOT, 'skills', 'actions-audit', 'SKILL.md'), 'utf8');

  it('writes the decision log under the OMC state root, only when the decision file is ignored', () => {
    expect(text).toContain('.omc/state/actions-audit/decisions.md');
    expect(text).toContain('git check-ignore -q .omc/state/actions-audit/decisions.md');
    expect(text).toContain('git add -p <file>');
    expect(text).not.toContain('git add <file>`');
    expect(text).not.toContain('.omc/actions-audit/decisions.md');
  });

  it('skips the unstage and log steps under --report-only', () => {
    expect(text).toContain('Without `--report-only`, unstage');
    expect(text).toContain('Without `--report-only`, append');
  });

  it('rejects under --report-only when an item fails, and names no claude -p consumer', () => {
    expect(text).toContain('when `--report-only` is set and any item fails');
    expect(text).not.toContain('claude -p');
  });

  it('leaves version-controlled project skills under .omc/skills/ staged', () => {
    expect(text).toContain('except the version-controlled `.omc/skills/`');
    expect(text).toContain('A version-controlled generated companion that the build verifies stays staged');
  });
});
