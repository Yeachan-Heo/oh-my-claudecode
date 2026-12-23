import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { skillStatesCommand } from '../../cli/commands/skill-states.js';
import { HOOKS_SETTINGS_CONFIG_NODE } from '../hooks.js';

const REPO = process.cwd();
const TEMPLATES = join(REPO, 'templates', 'hooks');
const LIB = join(REPO, 'scripts', 'lib');
const SAVED_ENV = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT,
  OMC_SKILL_STATES: process.env.OMC_SKILL_STATES,
};

let tmp: string;
let project: string;
let hooksDir: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-skill-standalone-'));
  project = join(tmp, 'project');
  hooksDir = join(tmp, 'hooks');
  mkdirSync(project, { recursive: true });
  // Mirror the standalone payload: entrypoints in hooks/, shared helpers in hooks/lib/.
  mkdirSync(join(hooksDir, 'lib'), { recursive: true });
  for (const name of ['pre-tool-use.mjs', 'keyword-detector.mjs', 'skill-state-expansion.mjs']) {
    copyFileSync(join(TEMPLATES, name), join(hooksDir, name));
  }
  cpSync(LIB, join(hooksDir, 'lib'), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
  process.env.CLAUDE_PLUGIN_ROOT = REPO;
  process.env.OMC_SKILL_STATES = '1';
});

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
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
  it('wires UserPromptExpansion to the expansion hook in the settings config', () => {
    const commands = HOOKS_SETTINGS_CONFIG_NODE.hooks.UserPromptExpansion.flatMap((group) =>
      group.hooks.map((hook) => hook.command),
    );
    expect(commands).toEqual([expect.stringContaining('skill-state-expansion.mjs')]);
  });

  it('lists the expansion template and the gate library in the standalone payload', () => {
    const installer = readFileSync(join(REPO, 'src', 'installer', 'index.ts'), 'utf8');
    expect(installer).toContain("'skill-state-expansion.mjs',\n] as const;");
    expect(installer).toContain("'skill-state-gates.mjs',\n  'skill-states.mjs',");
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

  it('keeps a disabled skill out of keyword routing and routes it while on', async () => {
    const enabled = runHook('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'ralph' });
    expect(enabled).toContain('ralph');

    await skillStatesCommand(['disable', 'ralph'], { cwd: project });
    const disabled = runHook('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'ralph' });
    expect(disabled).not.toContain('oh-my-claudecode:ralph');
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
