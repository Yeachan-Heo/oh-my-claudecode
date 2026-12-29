import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const ACP_RUN = 'mcp__t__acp_run';

let tmp = '';
let homeDir = '';
let stateDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'acp-run-hook-'));
  homeDir = join(tmp, 'home');
  stateDir = join(tmp, 'state');
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Runs the PreToolUse hook on one payload with its own home and state directories; `extraEnv` adds OMC_ switches. */
function runHook(payload: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const result = spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'ses-acp-run',
      tool_use_id: 't-acp-run',
      cwd: tmp,
      ...payload,
    }),
    env: {
      ...base,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
      OMC_STATE_DIR: stateDir,
      OMC_JEV_QUIET: '1',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null') as Record<string, any> | null;
  }
}

const ACP_ON = { OMC_ACP: '1' };

describe('PreToolUse guard for acp_run', () => {
  it('denies acp_run in plan mode', () => {
    const output = runHook({ tool_name: ACP_RUN, tool_input: { agent: 'claude', task: 'x' }, permission_mode: 'plan' }, ACP_ON);

    expect(output?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(output?.hookSpecificOutput?.permissionDecisionReason).toContain('[ACP RUN]');
  });

  it('denies acp_run for an agent type whose definition disallows Write and Edit', () => {
    const output = runHook(
      {
        tool_name: ACP_RUN,
        tool_input: { agent: 'claude', task: 'x' },
        permission_mode: 'default',
        agent_type: 'oh-my-claudecode:analyst',
      },
      ACP_ON,
    );

    expect(output?.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('denies acp_run for an agent definition with CRLF line endings that disallows Write and Edit', () => {
    const pluginRoot = join(tmp, 'plugin');
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    writeFileSync(
      join(pluginRoot, 'agents', 'acp-crlf-writer.md'),
      ['---', 'name: acp-crlf-writer', 'description: test agent', 'disallowedTools: Write, Edit', '---', 'Body text.', ''].join('\r\n'),
    );
    const output = runHook(
      { tool_name: ACP_RUN, tool_input: { agent: 'claude', task: 'x' }, permission_mode: 'default', agent_type: 'acp-crlf-writer' },
      { ...ACP_ON, CLAUDE_PLUGIN_ROOT: pluginRoot },
    );

    expect(output?.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('denies acp_run for an agent definition whose header closes past the read limit', () => {
    const pluginRoot = join(tmp, 'plugin-long-header');
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    writeFileSync(
      join(pluginRoot, 'agents', 'acp-long-writer.md'),
      ['---', 'name: acp-long-writer', `description: ${'x'.repeat(70 * 1024)}`, 'disallowedTools: Write, Edit', '---', 'Body text.', ''].join('\n'),
    );
    const output = runHook(
      { tool_name: ACP_RUN, tool_input: { agent: 'claude', task: 'x' }, permission_mode: 'default', agent_type: 'acp-long-writer' },
      { ...ACP_ON, CLAUDE_PLUGIN_ROOT: pluginRoot },
    );

    expect(output?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(output?.hookSpecificOutput?.permissionDecisionReason).toContain('has no readable header');
  });

  it('denies acp_run for an agent definition file that has no header block', () => {
    const pluginRoot = join(tmp, 'plugin-no-header');
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    writeFileSync(join(pluginRoot, 'agents', 'acp-no-header.md'), ['Body text.', ''].join('\n'));
    const output = runHook(
      { tool_name: ACP_RUN, tool_input: { agent: 'claude', task: 'x' }, permission_mode: 'default', agent_type: 'acp-no-header' },
      { ...ACP_ON, CLAUDE_PLUGIN_ROOT: pluginRoot },
    );

    expect(output?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(output?.hookSpecificOutput?.permissionDecisionReason).toContain('has no readable header');
  });

  // runHook has a 60 s spawn timeout: a hook that blocks on the FIFO is killed there and the status check fails.
  it.skipIf(process.platform === 'win32')('denies acp_run without hanging for an agent definition that is a FIFO', () => {
    const pluginRoot = join(tmp, 'plugin-fifo');
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    execFileSync('mkfifo', [join(pluginRoot, 'agents', 'acp-fifo.md')]);
    const output = runHook(
      { tool_name: ACP_RUN, tool_input: { agent: 'claude', task: 'x' }, permission_mode: 'default', agent_type: 'acp-fifo' },
      { ...ACP_ON, CLAUDE_PLUGIN_ROOT: pluginRoot },
    );

    expect(output?.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('allows acp_run for an agent type with no definition file', () => {
    const pluginRoot = join(tmp, 'plugin-no-definition');
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    const output = runHook(
      { tool_name: ACP_RUN, tool_input: { agent: 'claude', task: 'x' }, permission_mode: 'default', agent_type: 'acp-no-definition' },
      { ...ACP_ON, CLAUDE_PLUGIN_ROOT: pluginRoot },
    );

    expect(output?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('allows acp_run outside plan mode for an agent type that may write', () => {
    const output = runHook({ tool_name: ACP_RUN, tool_input: { agent: 'claude', task: 'x' }, permission_mode: 'default' }, ACP_ON);

    expect(output?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('leaves a same-named foreign tool alone when OMC_ACP is off', () => {
    const output = runHook({ tool_name: 'mcp__foo__acp_run', tool_input: { task: 'x' }, permission_mode: 'plan' });

    expect(output?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('does not deny acp_run in plan mode when OMC_ACP is off', () => {
    const output = runHook({ tool_name: ACP_RUN, tool_input: { agent: 'claude', task: 'x' }, permission_mode: 'plan' });

    expect(output?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('leaves other tools alone in plan mode', () => {
    const output = runHook({ tool_name: 'Bash', tool_input: { command: 'echo ok' }, permission_mode: 'plan' });

    expect(output?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });
});
