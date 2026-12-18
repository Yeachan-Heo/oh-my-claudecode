import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The PreToolUse hook refuses secret_request from a subagent: only the main session asks for a secret.
const SCRIPT = join(import.meta.dirname, '../../../scripts/pre-tool-enforcer.mjs');
const TOOL = 'mcp__plugin_oh-my-claudecode_t__secret_request';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-hook-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function runHook(input: Record<string, unknown>, enable: boolean): Record<string, unknown> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: home,
    USERPROFILE: home,
    OMC_HOME: join(home, 'omc'),
    OMC_STATE_DIR: '',
    CLAUDE_PLUGIN_ROOT: '',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_ENABLE_TOOLS: enable ? 'secrets' : '',
  };
  const out = execFileSync('node', [SCRIPT], {
    cwd: home,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'sess-secret', cwd: home, ...input }),
    encoding: 'utf8',
    env,
    timeout: 20_000,
  });
  return JSON.parse(out.trim().split('\n').filter(Boolean).pop() ?? '{}');
}

describe('PreToolUse and secret_request', () => {
  it('denies secret_request from a subagent when the secrets group is enabled', () => {
    const out = runHook({ tool_name: TOOL, tool_input: { name: 'STRIPE_KEY', reason: 'x' }, agent_id: 'sub-7' }, true);
    const specific = out.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string };
    expect(specific.permissionDecision).toBe('deny');
    expect(specific.permissionDecisionReason).toMatch(/main session/);
  });

  it('does not deny secret_request from the main session', () => {
    const out = runHook({ tool_name: TOOL, tool_input: { name: 'STRIPE_KEY', reason: 'x' } }, true);
    expect((out.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).not.toBe('deny');
  });

  it('does nothing while the secrets group is off', () => {
    const out = runHook({ tool_name: TOOL, tool_input: { name: 'STRIPE_KEY', reason: 'x' }, agent_id: 'sub-7' }, false);
    expect((out.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).not.toBe('deny');
  });
});
