import { describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compactPluginSkillPayload } from '../installer/index.js';
import { parseFrontmatter } from '../utils/frontmatter.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

/**
 * Skills that are run by hand only: each has disable-model-invocation: true, its
 * relative references/ and scripts/ links resolve, and its SKILL.md stays under
 * maxBytes. One entry per skill, sorted by name.
 */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'actions-audit', maxBytes: 7000 },
  { name: 'adversarial-qa', maxBytes: 6500 },
  { name: 'agent-mailbox', maxBytes: 4096 },
  { name: 'agent-reproduce-align', maxBytes: 8192 },
  { name: 'agent-reproduce-feature', maxBytes: 8192 },
  { name: 'api-debug', maxBytes: 7000 },
  { name: 'api-design', maxBytes: 4000 },
  { name: 'attach-debugger', maxBytes: 7000 },
  { name: 'blue-green-deploy', maxBytes: 6000 },
  { name: 'bot-webhook-ui', maxBytes: 4000 },
  { name: 'browser', maxBytes: 6000 },
  { name: 'ccg', maxBytes: 700 },
  { name: 'co-change', maxBytes: 6000 },
  { name: 'code-wiki', maxBytes: 8000 },
  { name: 'compress-file', maxBytes: 6000 },
  { name: 'connectors', maxBytes: 2048 },
  { name: 'contribute-fix', maxBytes: 6000 },
  { name: 'curate-skills', maxBytes: 3000 },
  { name: 'data-analysis', maxBytes: 4500 },
  { name: 'deep-dive', maxBytes: 700 },
  { name: 'design-extract', maxBytes: 3500 },
  { name: 'doc-sync', maxBytes: 8192 },
  { name: 'docs-audit', maxBytes: 8192 },
  { name: 'dream', maxBytes: 3200 },
  { name: 'eval-integrity', maxBytes: 5000 },
  { name: 'figma', maxBytes: 3584 },
  { name: 'find-simplifications', maxBytes: 6000 },
  { name: 'follow-through', maxBytes: 4096 },
  { name: 'goal-draft', maxBytes: 9500 },
  { name: 'graph-design', maxBytes: 8000 },
  { name: 'healthcheck', maxBytes: 3600 },
  { name: 'instructions-promote', maxBytes: 3072 },
  { name: 'learner', maxBytes: 700 },
  { name: 'manager', maxBytes: 8192 },
  { name: 'mcp-call', maxBytes: 4096 },
  { name: 'mcp-setup', maxBytes: 700 },
  { name: 'media-gen', maxBytes: 8192 },
  { name: 'merge-gate', maxBytes: 8192 },
  { name: 'merge-readiness', maxBytes: 700 },
  { name: 'mobile-qa', maxBytes: 3072 },
  { name: 'moonshot', maxBytes: 3000 },
  { name: 'omc-reference', maxBytes: 700 },
  { name: 'omc-teams', maxBytes: 700 },
  { name: 'one-three-one', maxBytes: 3000 },
  { name: 'plan-attest', maxBytes: 1280 },
  { name: 'pr-program', maxBytes: 8192 },
  { name: 'project-journey', maxBytes: 12288 },
  { name: 'prompt-craft', maxBytes: 5120 },
  { name: 'refactor', maxBytes: 6144 },
  { name: 'refine', maxBytes: 6000 },
  { name: 'repo-health', maxBytes: 6000 },
  { name: 'repo-hygiene', maxBytes: 6000 },
  { name: 'repo-recap', maxBytes: 9500 },
  { name: 'sciomc', maxBytes: 700 },
  { name: 'screenpipe', maxBytes: 4096 },
  { name: 'semantic-grep-install', maxBytes: 5000 },
  { name: 'string-review', maxBytes: 4000 },
  { name: 'stuck', maxBytes: 4000 },
  { name: 'team-report', maxBytes: 4096 },
  { name: 'tech-debt-audit', maxBytes: 6000 },
  { name: 'test-audit', maxBytes: 4096 },
  { name: 'test-failures', maxBytes: 4000 },
  { name: 'tracker-triage', maxBytes: 4096 },
  { name: 'ultraqa', maxBytes: 700 },
  { name: 'ultrawork', maxBytes: 700 },
  { name: 'ux-adversary', maxBytes: 5000 },
  { name: 'verify-pr', maxBytes: 8192 },
  { name: 'visual-qa', maxBytes: 8000 },
  { name: 'web-dogfood', maxBytes: 5500 },
  { name: 'webchat', maxBytes: 1400 },
  { name: 'writer-memory', maxBytes: 700 },
];

// Repo-level scripts a skill tells the user to run from the repository or plugin root, by skill name.
const REPO_ROOT_LINKS: Partial<Record<string, string[]>> = {
  browser: ['scripts/browser-mcp.mjs'],
  'design-extract': ['scripts/', 'scripts/cluster-colors.mjs', 'scripts/extract-tokens.mjs'],
  figma: ['scripts/figma-skills.mjs'],
  'prompt-craft': ['scripts/tool-prompt-probe.mjs'],
  refine: ['scripts/rubric-score.mjs'],
};

// A relative link starts at the beginning of a token: after whitespace, a
// backtick, a quote, an opening parenthesis, a closing brace of a variable such
// as ${CLAUDE_SKILL_DIR}, or a slash after it.
const RELATIVE_LINK = /(?:^|[\s`"'(}/])((?:references|scripts)\/[A-Za-z0-9_./-]+)/gm;

function skillDir(name: string): string {
  return join(SKILLS_DIR, name);
}

function relativeLinks(text: string): string[] {
  const links = new Set<string>();
  for (const match of text.matchAll(RELATIVE_LINK)) {
    links.add(match[1].replace(/\.+$/, ''));
  }
  return [...links].sort();
}

describe('refine controller switch', () => {
  const text = readFileSync(join(SKILLS_DIR, 'refine', 'SKILL.md'), 'utf8');

  it('names the OMC_REFINE=1 switch and the manual steps it falls back to', () => {
    expect(text).toContain('OMC_REFINE=1');
    expect(text).toContain('Steps 0-4');
  });

  it('says that an unknown command means the switch is off, not a refusal to report', () => {
    expect(text).toContain("unknown command 'refine'");
  });
});

describe('manual skill contract', () => {
  it('lists manual skills sorted by name, one entry each', () => {
    const names = MANUAL_SKILLS.map((entry) => entry.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(MANUAL_SKILLS)('$name is manual-only, links to existing files, and stays small', ({ name, maxBytes }) => {
    const skillPath = join(skillDir(name), 'SKILL.md');
    const source = readFileSync(skillPath, 'utf-8');
    const { metadata } = parseFrontmatter(source);

    expect(metadata['disable-model-invocation'], `${name} disable-model-invocation`).toBe('true');

    // Links resolve against the skill directory. A repo-level script is accepted only
    // when REPO_ROOT_LINKS lists it for that skill.
    for (const link of relativeLinks(source)) {
      const resolved =
        existsSync(join(skillDir(name), link)) ||
        (REPO_ROOT_LINKS[name]?.includes(link) === true && existsSync(join(REPO_ROOT, link)));
      expect(resolved, `${name} links to missing ${link}`).toBe(true);
    }

    expect(statSync(skillPath).size, `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
  });

  it('compress-file is a manual skill, so the contract checks apply to it', () => {
    expect(MANUAL_SKILLS.map((skill) => skill.name)).toContain('compress-file');
  });

  it('compress-file is routed from the skill map', () => {
    expect(readFileSync(join(REPO_ROOT, 'skills', 'map', 'SKILL.md'), 'utf8')).toContain('compress-file');
  });
});

describe('plan-attest argument handoff', () => {
  it('the compacted plugin shim points at the archived body, which hands the arguments over without a shell $ARGUMENTS', () => {
    const plugin = mkdtempSync(join(tmpdir(), 'omc-plan-attest-compact-'));
    try {
      mkdirSync(join(plugin, 'skills'), { recursive: true });
      cpSync(join(SKILLS_DIR, 'plan-attest'), join(plugin, 'skills', 'plan-attest'), { recursive: true });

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

describe('graph-design guidance', () => {
  const text = readFileSync(join(REPO_ROOT, 'skills', 'graph-design', 'SKILL.md'), 'utf8');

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
    const text = readFileSync(join(REPO_ROOT, 'skills', 'review', 'references', 'units.md'), 'utf8');
    expect(text).toMatch(/^3\. For each unit, name its `focus`:/m);
  });
});

describe('actions-audit --report-only and decision log', () => {
  const text = readFileSync(join(REPO_ROOT, 'skills', 'actions-audit', 'SKILL.md'), 'utf8');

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
