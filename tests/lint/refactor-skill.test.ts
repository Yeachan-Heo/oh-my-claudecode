import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allTools } from '../../src/mcp/tool-registry.js';

const REPO_ROOT = join(import.meta.dirname, '../..');
const SKILL_DIR = join(REPO_ROOT, 'skills/refactor');
const SKILL = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
const TEAM_MODE = readFileSync(join(SKILL_DIR, 'references/team-mode.md'), 'utf8');

function argumentHint(source: string): string {
  return source.match(/^argument-hint:\s*(.*)$/m)?.[1] ?? '';
}

function flagValues(hint: string, flag: string): string[] {
  const match = hint.match(new RegExp(`--${flag}=([a-z|]+)`));
  return match?.[1]?.split('|') ?? [];
}

describe('refactor skill contract', () => {
  it('gates every edit behind one intent question in Phase 0', () => {
    expect(SKILL).toMatch(/Phase 0: Intent gate/);
    expect(SKILL).toMatch(/ask one question before any edit/i);
  });

  it('documents every --scope and --strategy value the argument-hint advertises', () => {
    const hint = argumentHint(SKILL);

    expect(flagValues(hint, 'scope')).toEqual(['file', 'module', 'project']);
    expect(flagValues(hint, 'strategy')).toEqual(['safe', 'aggressive']);
    for (const value of [...flagValues(hint, 'scope'), ...flagValues(hint, 'strategy')]) {
      expect(SKILL, `value ${value} is documented in the body`).toContain(`\`${value}\``);
    }
  });

  it('hands the Phase 4 stream table to the team task, and names the verifier as the team-verify stage', () => {
    expect(TEAM_MODE).toContain('stream table');
    expect(TEAM_MODE).toContain('team-verify');
  });

  it('runs the streams on the shared checkout the default team edits, and has no merge step', () => {
    expect(TEAM_MODE).toContain('## Stream rules');
    const rules = TEAM_MODE.slice(TEAM_MODE.indexOf('## Stream rules'), TEAM_MODE.indexOf('## Limits'));
    expect(TEAM_MODE).toContain('shared checkout');
    expect(rules).toContain('restores only the files it edited');
    expect(rules).not.toMatch(/merge/i);
  });

  it('blocks refactoring of untested code', () => {
    expect(SKILL).toMatch(/No tests blocks the refactor/);
    expect(SKILL).toContain('/oh-my-claudecode:tdd');
  });

  it('names only tools that exist in the standalone tool registry', () => {
    const toolNames = new Set(allTools.map((tool) => tool.name));
    const tokens = new Set(
      [...`${SKILL}\n${TEAM_MODE}`.matchAll(/\b(?:lsp_[a-z_]+|ast_grep_[a-z_]+|python_repl)\b/g)].map(
        (match) => match[0],
      ),
    );

    expect(tokens.size).toBeGreaterThanOrEqual(5);
    for (const token of tokens) {
      expect(toolNames.has(token), `${token} is missing from allTools`).toBe(true);
    }
  });
});
