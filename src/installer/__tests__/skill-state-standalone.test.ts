import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Installer = typeof import('../index.js');
type SkillStates = typeof import('../../cli/commands/skill-states.js');

let tmp: string;
let project: string;
let claudeDir: string;
let hooksDir: string;
let skillStatesCommand: SkillStates['skillStatesCommand'];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-skill-standalone-'));
  project = join(tmp, 'project');
  claudeDir = join(tmp, 'claude');
  hooksDir = join(claudeDir, 'hooks');
  mkdirSync(project, { recursive: true });
  // Install into a temporary config dir the way a user without the plugin does; the hooks then read skills from its skills/.
  vi.resetModules();
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
  vi.stubEnv('CLAUDE_PLUGIN_ROOT', undefined);
  vi.stubEnv('HOME', tmp);
  vi.stubEnv('USERPROFILE', tmp);
  vi.stubEnv('OMC_HOME', join(tmp, '.omc'));
  vi.stubEnv('OMC_SKILL_STATES', '1');
  const installer: Installer = await import('../index.js');
  const result = installer.install({ skipClaudeCheck: true, skipHud: true });
  expect(result.success).toBe(true);
  ({ skillStatesCommand } = await import('../../cli/commands/skill-states.js'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

function runHook(script: string, payload: Record<string, unknown>): string {
  const result = spawnSync(process.execPath, [join(hooksDir, script)], {
    input: JSON.stringify({ cwd: project, session_id: 'skill-standalone', ...payload }),
    encoding: 'utf8',
    env: process.env,
  });
  return result.stdout;
}

describe('standalone install without the plugin: skill states', () => {
  it('installs the expansion hook, its gate library, and the UserPromptExpansion wiring', () => {
    const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
    const commands = settings.hooks.UserPromptExpansion.flatMap((group: { hooks: { command: string }[] }) =>
      group.hooks.map((hook) => hook.command),
    );
    expect(commands).toEqual([expect.stringContaining('skill-state-expansion.mjs')]);
    expect(existsSync(join(hooksDir, 'skill-state-expansion.mjs'))).toBe(true);
    expect(existsSync(join(hooksDir, 'lib', 'skill-state-gates.mjs'))).toBe(true);
    expect(existsSync(join(hooksDir, 'lib', 'skill-states.mjs'))).toBe(true);
  });

  it('blocks a disabled skill on the typed command and the Skill tool paths', async () => {
    await skillStatesCommand(['disable', 'tdd'], { cwd: project });

    expect(
      runHook('skill-state-expansion.mjs', {
        hook_event_name: 'UserPromptExpansion',
        command_name: 'oh-my-claudecode:tdd',
        prompt: '/oh-my-claudecode:tdd',
      }),
    ).toContain('"decision":"block"');

    expect(
      runHook('pre-tool-use.mjs', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:tdd' },
      }),
    ).toContain('"permissionDecision":"deny"');
  });

  it('suggests a Skill call for an enabled skill named as a Task type, and none once it is disabled', async () => {
    const payload = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Task',
      tool_input: { subagent_type: 'oh-my-claudecode:tdd' },
    };
    expect(runHook('pre-tool-use.mjs', payload)).toContain('Skill(skill=');

    await skillStatesCommand(['disable', 'tdd'], { cwd: project });
    expect(runHook('pre-tool-use.mjs', payload)).not.toContain('Skill(skill=');
  });

  it('keeps a disabled skill out of keyword routing and routes it while on', async () => {
    const enabled = runHook('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', prompt: '/ralph' });
    expect(enabled).toContain('ralph');

    await skillStatesCommand(['disable', 'ralph'], { cwd: project });
    const disabled = runHook('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', prompt: '/ralph' });
    expect(disabled).not.toContain('oh-my-claudecode:ralph');
  });

  it('starts no named autopilot workflow while autopilot is off', async () => {
    const prompt = '/autopilot --workflow missing-flow build the thing';
    await skillStatesCommand(['disable', 'autopilot'], { cwd: project });

    const out = runHook('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', prompt });
    expect(out).toContain('"suppressOutput":true');
    expect(out).not.toContain('AUTOPILOT WORKFLOW ERROR');
  });

  it('allows the skill again once it is enabled for the project', async () => {
    await skillStatesCommand(['disable', 'tdd'], { cwd: project });
    await skillStatesCommand(['enable', 'tdd'], { cwd: project });

    expect(
      runHook('pre-tool-use.mjs', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:tdd' },
      }),
    ).not.toContain('"permissionDecision":"deny"');
  });
});
