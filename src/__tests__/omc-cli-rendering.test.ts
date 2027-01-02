import { describe, expect, it } from 'vitest';
import {
  formatOmcCliInvocation,
  formatOmcTeamApiCommand,
  resolveOmcCliPrefix,
  rewriteOmcCliInvocations,
} from '../utils/omc-cli-rendering.js';

const POWERSHELL_PREFIX = '[Console]::InputEncoding=$OutputEncoding=[System.Text.UTF8Encoding]::new($false); ';

describe('omc CLI rendering', () => {
  it('uses omc when the binary is available', () => {
    expect(resolveOmcCliPrefix({ omcAvailable: true, env: {} as NodeJS.ProcessEnv })).toBe('omc');
    expect(formatOmcCliInvocation('team api claim-task', { omcAvailable: true, env: {} as NodeJS.ProcessEnv }))
      .toBe('omc team api claim-task');
  });

  it('falls back to the plugin bridge when omc is unavailable but CLAUDE_PLUGIN_ROOT is set', () => {
    const env = { CLAUDE_PLUGIN_ROOT: '/tmp/plugin-root' } as NodeJS.ProcessEnv;
    expect(resolveOmcCliPrefix({ omcAvailable: false, env }))
      .toBe('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs');
    expect(formatOmcCliInvocation('autoresearch --mission "m"', { omcAvailable: false, env }))
      .toBe('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs autoresearch --mission "m"');
  });

  it('rewrites inline and list-form omc commands for plugin installs', () => {
    const env = { CLAUDE_PLUGIN_ROOT: '/tmp/plugin-root' } as NodeJS.ProcessEnv;
    const input = [
      'Run `omc autoresearch --mission "m" --eval "e"`.',
      '- omc team api claim-task --input \'{}\' --json',
      '> omc ask codex --agent-prompt critic "check"',
    ].join('\n');

    const output = rewriteOmcCliInvocations(input, { omcAvailable: false, env });

    expect(output).toContain('`node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs autoresearch --mission "m" --eval "e"`');
    expect(output).toContain('- node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api claim-task --input \'{}\' --json');
    expect(output).toContain('> node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs ask codex --agent-prompt critic "check"');
  });

  it('routes ask invocations through the plugin bridge inside an active Claude session when CLAUDE_PLUGIN_ROOT is set', () => {
    const env = {
      CLAUDE_PLUGIN_ROOT: '/tmp/plugin-root',
      CLAUDECODE: '1',
      CLAUDE_SESSION_ID: 'session-123',
    } as NodeJS.ProcessEnv;

    expect(resolveOmcCliPrefix({ omcAvailable: false, env })).toBe('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs');
    expect(formatOmcCliInvocation('ask codex --prompt "check"', { omcAvailable: false, env }))
      .toBe('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs ask codex --prompt "check"');

    const input = [
      'Run `omc ask codex "review"`.',
      '> omc ask gemini --prompt "improve docs"',
    ].join('\n');

    const output = rewriteOmcCliInvocations(input, { omcAvailable: false, env });
    expect(output).toContain('`node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs ask codex "review"`');
    expect(output).toContain('> node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs ask gemini --prompt "improve docs"');
  });

  it('leaves text unchanged when omc remains the selected prefix', () => {
    const input = 'Use `omc team status demo` and\nomc team wait demo';
    expect(rewriteOmcCliInvocations(input, { omcAvailable: true, env: {} as NodeJS.ProcessEnv })).toBe(input);
  });

  it('renders a team API command for bash with the JSON as one single-quoted argument', () => {
    expect(formatOmcTeamApiCommand('recover-worker', { team_name: 'my-team', worker: 'worker-1' }, 'bash'))
      .toBe(`omc team api recover-worker --input '{"team_name":"my-team","worker":"worker-1"}' --json`);
  });

  it('renders a team API command for PowerShell with the JSON piped into --input -', () => {
    expect(formatOmcTeamApiCommand('recover-worker', { team_name: 'my-team', worker: 'worker-1' }, 'powershell', { omcAvailable: true }))
      .toBe(`${POWERSHELL_PREFIX}'{"team_name":"my-team","worker":"worker-1"}' | omc team api recover-worker --input - --json`);
  });

  it('assigns $OutputEncoding before the console input encoding in the PowerShell prefix', () => {
    const command = formatOmcTeamApiCommand('send-message', { team_name: 'my-team' }, 'powershell', { omcAvailable: true });
    expect(command.startsWith('[Console]::InputEncoding=$OutputEncoding=[System.Text.UTF8Encoding]::new($false); ')).toBe(true);
  });

  it('names the plugin bridge with $env:CLAUDE_PLUGIN_ROOT in PowerShell when omc is not on PATH', () => {
    const env = { CLAUDE_PLUGIN_ROOT: '/tmp/plugin-root' } as NodeJS.ProcessEnv;
    expect(resolveOmcCliPrefix({ omcAvailable: false, env, shell: 'powershell' }))
      .toBe('node "$env:CLAUDE_PLUGIN_ROOT/bridge/cli.cjs"');
    expect(formatOmcTeamApiCommand('recover-worker', { team_name: 'my-team', worker: 'worker-1' }, 'powershell', { omcAvailable: false, env }))
      .toBe(`${POWERSHELL_PREFIX}'{"team_name":"my-team","worker":"worker-1"}' | node "$env:CLAUDE_PLUGIN_ROOT/bridge/cli.cjs" team api recover-worker --input - --json`);
  });

  it('keeps the bash form on omc when the plugin bridge is the only CLI', () => {
    const env = { CLAUDE_PLUGIN_ROOT: '/tmp/plugin-root' } as NodeJS.ProcessEnv;
    expect(formatOmcTeamApiCommand('recover-worker', { team_name: 'my-team', worker: 'worker-1' }, 'bash', { omcAvailable: false, env }))
      .toBe("omc team api recover-worker --input '{\"team_name\":\"my-team\",\"worker\":\"worker-1\"}' --json");
  });

  it('keeps text outside ASCII unchanged in a PowerShell command, behind the UTF-8 prefix', () => {
    const body = 'Zażółć gęślą jaźń 日本語 ✓';
    const command = formatOmcTeamApiCommand('send-message', { team_name: 'my-team', body }, 'powershell', { omcAvailable: true });
    expect(command.startsWith(POWERSHELL_PREFIX)).toBe(true);
    expect(command).toBe(`${POWERSHELL_PREFIX}'{"team_name":"my-team","body":"${body}"}' | omc team api send-message --input - --json`);
  });

  it('escapes an apostrophe in a value for bash by closing and reopening the quote, and for PowerShell by doubling it', () => {
    const input = { team_name: 'my-team', worker: "O'Brien" };
    expect(formatOmcTeamApiCommand('recover-worker', input, 'bash'))
      .toBe(`omc team api recover-worker --input '{"team_name":"my-team","worker":"O'\\''Brien"}' --json`);
    expect(formatOmcTeamApiCommand('recover-worker', input, 'powershell', { omcAvailable: true }))
      .toBe(`${POWERSHELL_PREFIX}'{"team_name":"my-team","worker":"O''Brien"}' | omc team api recover-worker --input - --json`);
  });
});
