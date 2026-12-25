import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The secrets group reaches the agent through the installed PreToolUse hook (hooks/pre-tool-use.mjs), which loads
// lib/secret-hook.mjs only while OMC_ENABLE_TOOLS names the group. The npm install writes no entries for package scripts.

const ORIG_ENV = { ...process.env };
const PACKAGE_SCRIPT_ENTRY = /[\\/]scripts[\\/](pre-tool-enforcer|post-tool-verifier|post-tool-use-failure)\.mjs/;

type SettingsHooks = Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
type HookOutput = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };

async function loadInstaller() {
  vi.resetModules();
  return await import('../index.js');
}

function readSettingsHooks(configDir: string): SettingsHooks {
  const settings = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf-8')) as { hooks?: SettingsHooks };
  return settings.hooks ?? {};
}

function hookEnv(omcHome: string, enableTools?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, OMC_HOME: omcHome };
  delete env.OMC_ENABLE_TOOLS;
  delete env.OMC_DISABLE_TOOLS;
  delete env.PLUGIN_ROOT;
  delete env.CLAUDE_PLUGIN_ROOT;
  if (enableTools) env.OMC_ENABLE_TOOLS = enableTools;
  return env;
}

function runInstalledPreToolUse(configDir: string, env: NodeJS.ProcessEnv, input: unknown): HookOutput {
  const result = spawnSync(process.execPath, [join(configDir, 'hooks', 'pre-tool-use.mjs')], {
    input: JSON.stringify(input),
    env,
    encoding: 'utf-8',
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim()) as HookOutput;
}

describe('npm install and the secrets group of the installed hook', () => {
  let tempRoot: string;
  let configDir: string;
  let omcHome: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'npm-secrets-hooks-'));
    configDir = join(tempRoot, '.claude');
    omcHome = join(tempRoot, '.omc');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.OMC_PLUGIN_ROOT;
  });

  afterEach(() => {
    process.env = { ...ORIG_ENV };
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('writes no settings.json entries for the package scripts', async () => {
    const { install } = await loadInstaller();
    expect(install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    const commands = Object.values(readSettingsHooks(configDir))
      .flat()
      .flatMap(group => group.hooks ?? [])
      .map(hook => hook.command ?? '');
    expect(commands.filter(command => PACKAGE_SCRIPT_ENTRY.test(command))).toEqual([]);
  });

  it('refuses a Bash command that reads the secret store when the secrets group is on', async () => {
    const { install } = await loadInstaller();
    expect(install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    const command = `cat ${join(omcHome, 'secrets', 'store.json')}`;
    const output = runInstalledPreToolUse(
      configDir,
      hookEnv(omcHome, 'secrets'),
      { tool_name: 'Bash', tool_input: { command }, cwd: tempRoot },
    );
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain('[SECRETS]');
  });

  it('asks instead of passing when the secrets modules cannot load', async () => {
    const { install } = await loadInstaller();
    expect(install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);
    rmSync(join(configDir, 'hooks', 'lib', 'secret-store.mjs'));

    const output = runInstalledPreToolUse(
      configDir,
      hookEnv(omcHome, 'secrets'),
      { tool_name: 'Read', tool_input: { file_path: join(tempRoot, 'notes.md') }, cwd: tempRoot },
    );
    expect(output.hookSpecificOutput?.permissionDecision).toBe('ask');
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain('[SECRETS]');
  });

  it('refuses secret_request from a subagent on the installed hook when the secrets group is on', async () => {
    const { install } = await loadInstaller();
    expect(install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    const output = runInstalledPreToolUse(
      configDir,
      hookEnv(omcHome, 'secrets'),
      { tool_name: 'mcp__t__secret_request', agent_id: 'agent-1', tool_input: {}, cwd: tempRoot },
    );
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain('main session');
  });

  it('lets the same command through when the secrets group is off', async () => {
    const { install } = await loadInstaller();
    expect(install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    const command = `cat ${join(omcHome, 'secrets', 'store.json')}`;
    const output = runInstalledPreToolUse(
      configDir,
      hookEnv(omcHome),
      { tool_name: 'Bash', tool_input: { command }, cwd: tempRoot },
    );
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });
});
