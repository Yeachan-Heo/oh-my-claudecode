import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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
  { name: 'data-analysis', maxBytes: 4500 },
  { name: 'goal-draft', maxBytes: 9500 },
  { name: 'graph-design', maxBytes: 8000 },
  { name: 'pr-program', maxBytes: 8192 },
  { name: 'refine', maxBytes: 6000 },
  { name: 'repo-health', maxBytes: 6000 },
  { name: 'screenpipe', maxBytes: 4096 },
  { name: 'string-review', maxBytes: 4000 },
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
    expect(new Set(names).size).toBe(names.length);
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

describe('graph-design guidance', () => {
  const text = readFileSync(join(ROOT, 'skills', 'graph-design', 'SKILL.md'), 'utf8');

  it('says a rerun with the same run_id repeats the stored result, and names how to run again', () => {
    expect(text).toContain('repeats its stored result (success exit 0, failure exit 1) and runs no node');
    expect(text).not.toContain('`graph succeeded`, exit 0');
    expect(text).toContain('fails with exit 21');
    expect(text).toContain('a new `run_id` (preferred)');
    expect(text).toContain('--runs-root <other dir>');
    expect(text).toContain('`omc graph gc` cleans only `.omc/graph-runs`');
    expect(text).toContain('To run an already finished descriptor again');
    expect(text).toContain('with `!` in front of `omc graph run` for a graph with human-approval');
    expect(text).toContain('`omc graph gc` does not clean that directory');
  });

  it('says an agent answer does not stop the run, and makes a command check that exits non-zero the gate', () => {
    expect(text).toContain('Command checks decide by exit code only');
    expect(text).toContain('Without `OMC_GRAPH_OUTPUT_ROUTE=on`, an agent node');
    expect(text).toContain('does not stop the run');
    expect(text).toContain('does not reach later nodes');
    expect(text).toContain(
      'The minimal shape is therefore a command node that makes the change, a command check for the tests, and a command terminal node named in `terminal_verification_node_id`.',
    );
    expect(text).toContain('exits non-zero');
    expect(text).toContain('[Run tests]  command check: exit 0 continues');
    expect(text).not.toContain('independent review');
    expect(text).not.toContain('one gate');
  });

  it('names the node fields, the command environment, both approval modes, and every node text to accept', () => {
    expect(text).toContain('idempotency_key_template');
    expect(text).toContain('allowlisted environment');
    expect(text).toContain('`fan_out_node_id`');
    expect(text).toContain('`input_branch_ids`');
    expect(text).toContain('`owner_join_id`');
    expect(text).toContain('`branch_id`');
    expect(text).toContain('--approval-mode remote');
    expect(text).toContain('`fields` for human-ask');
    expect(text).toContain('`gate` for gate nodes');
    expect(text).not.toContain('It runs only interactively');
  });
});

describe('review units brief', () => {
  it('names the Triage result that a unit reviewer reads as its focus', () => {
    const text = readFileSync(join(ROOT, 'skills', 'review', 'references', 'units.md'), 'utf8');
    expect(text).toMatch(/^3\. For each unit, name its `focus`:/m);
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
