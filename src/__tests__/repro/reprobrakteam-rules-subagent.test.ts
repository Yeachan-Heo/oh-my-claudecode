// Reproduces D05371: a rule injected into a subagent (agent_id set) marks the rule as delivered for the
// whole session, so the main agent of the same session no longer receives it. Runs the real hook
// script; it needs dist/hooks/rules-injector built (CLAUDE_PLUGIN_ROOT=REPO_ROOT), as the sibling
// post-tool-rules-injector.test.ts does. Expected correct behavior: the main agent gets the rule.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const NODE = process.execPath;
const REPO_ROOT = resolve(join(__dirname, '..', '..', '..'));
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs');
const RULE_MARKER = 'RULE-D05371-marker';

function runHook(input: Record<string, unknown>) {
  const raw = execFileSync(NODE, [SCRIPT_PATH], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      CLAUDE_CONFIG_DIR: join(tmpdir(), 'omc-d05371-no-global-rules'),
      NODE_ENV: 'test',
    },
    timeout: 15000,
  }).trim();
  return JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } };
}

describe('reprobrakteam D05371: subagent rule delivery is scoped to the subagent', () => {
  it('still injects the rule for the main agent after a subagent received it in the same session', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-d05371-'));
    try {
      writeFileSync(join(root, 'package.json'), '{"type":"module"}');
      mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
      writeFileSync(join(root, '.claude', 'rules', 'shared.md'), `---\nglobs: src/**\n---\n${RULE_MARKER}\n`);
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src', 'a.ts'), 'export {};\n');

      const base = {
        cwd: root,
        session_id: 'sess-d05371',
        tool_name: 'Read',
        tool_input: { file_path: join(root, 'src', 'a.ts') },
      };

      const subagent = runHook({ ...base, agent_id: 'a1' });
      expect(subagent.hookSpecificOutput?.additionalContext).toContain(RULE_MARKER);

      const main = runHook(base);
      expect(main.hookSpecificOutput?.additionalContext ?? '').toContain(RULE_MARKER);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
