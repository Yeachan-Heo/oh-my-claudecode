import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

// @ts-expect-error Shared hook library is a JS module loaded directly by the tests.
import { bundledSkillName, resolveSkillStates, skillStateOf } from '../../scripts/lib/skill-states.mjs';
import { skillStatesCommand } from '../cli/commands/skill-states.js';

const PRE_TOOL_SCRIPT = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const EXPANSION_SCRIPT = join(process.cwd(), 'scripts', 'skill-state-expansion.mjs');
const ACCEPTANCE_CONFIG = {
  skills: {
    defaultDisabled: ['deep-interview', 'autoresearch'],
    enabled: ['autoresearch'],
    disabled: ['tdd'],
  },
};

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function sandboxEnv(home: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CLAUDE_PLUGIN_ROOT: '',
    NODE_ENV: 'test',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_STATE_DIR: '',
    OMC_QUIET: '',
    OMC_SKILL_STATES: '',
    ...extra,
  };
}

function runSkillCall(cwd: string, skill: string, env: Record<string, string> = {}): Record<string, unknown> {
  const home = join(cwd, '.test-home');
  const stdout = execFileSync(process.execPath, [PRE_TOOL_SCRIPT], {
    cwd,
    input: JSON.stringify({
      tool_name: 'Skill',
      cwd,
      session_id: 'skill-states-session',
      transcript_path: '',
      toolInput: { skill },
    }),
    encoding: 'utf-8',
    timeout: 10_000,
    env: sandboxEnv(home, env),
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function denialOf(output: Record<string, unknown>): { decision: unknown; reason: string } {
  const hookOutput = (output.hookSpecificOutput ?? {}) as Record<string, unknown>;
  return {
    decision: hookOutput.permissionDecision,
    reason: String(hookOutput.permissionDecisionReason ?? ''),
  };
}

function runExpansion(cwd: string, commandName: string, env: Record<string, string> = {}): string {
  return execFileSync(process.execPath, [EXPANSION_SCRIPT], {
    cwd,
    input: JSON.stringify({
      hook_event_name: 'UserPromptExpansion',
      command_name: commandName,
      cwd,
      session_id: 'skill-states-session',
    }),
    encoding: 'utf-8',
    timeout: 10_000,
    env: sandboxEnv(join(cwd, '.test-home'), env),
  }).trim();
}

describe('skill states resolver (scripts/lib/skill-states.mjs)', () => {
  let root: string;
  let configDir: string;
  let project: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-resolver-'));
    configDir = join(root, 'claude');
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function resolve() {
    return resolveSkillStates({ configDir, cwd: project });
  }

  it('gives disabled precedence over enabled, and enabled over defaultDisabled', () => {
    writeJson(join(configDir, '.omc-config.json'), ACCEPTANCE_CONFIG);
    const lists = resolve();

    expect(skillStateOf('tdd', lists)).toEqual({ state: 'off', by: 'disabled' });
    expect(skillStateOf('autoresearch', lists)).toEqual({ state: 'on', by: 'enabled' });
    expect(skillStateOf('deep-interview', lists)).toEqual({ state: 'off', by: 'defaultDisabled' });
    expect(skillStateOf('ralph', lists)).toEqual({ state: 'on', by: null });
  });

  it('never disables protected skills', () => {
    writeJson(join(configDir, '.omc-config.json'), { skills: { disabled: ['cancel', 'omc-setup'] } });
    const lists = resolve();

    expect(skillStateOf('cancel', lists)).toEqual({ state: 'on', by: 'protected' });
    expect(skillStateOf('omc-setup', lists)).toEqual({ state: 'on', by: 'protected' });
  });

  it('merges the user file and the project file; a project enabled entry beats a user defaultDisabled entry', () => {
    writeJson(join(configDir, '.omc-config.json'), { skills: { defaultDisabled: ['deep-interview'], disabled: ['tdd'] } });
    writeJson(join(project, '.omc', 'config.json'), { skills: { enabled: ['deep-interview'] } });
    const lists = resolve();

    expect(skillStateOf('deep-interview', lists)).toEqual({ state: 'on', by: 'enabled' });
    expect(skillStateOf('tdd', lists)).toEqual({ state: 'off', by: 'disabled' });
  });

  it('keeps every skill on when no list is configured', () => {
    expect(skillStateOf('deep-interview', resolve())).toEqual({ state: 'on', by: null });
  });

  it('refuses a malformed list instead of guessing', () => {
    writeJson(join(configDir, '.omc-config.json'), { skills: { disabled: 'tdd' } });
    expect(() => resolve()).toThrow();
  });

  it('reads a skill name only from the bundled namespace or as a bare name', () => {
    expect(bundledSkillName('oh-my-claudecode:tdd')).toBe('tdd');
    expect(bundledSkillName('/oh-my-claudecode:Deep-Interview')).toBe('deep-interview');
    expect(bundledSkillName('ralph')).toBe('ralph');
    expect(bundledSkillName('other-plugin:tdd')).toBeNull();
    expect(bundledSkillName('')).toBeNull();
  });
});

describe('skill states in the PreToolUse Skill gate (OMC_SKILL_STATES=1)', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-skill-gate-'));
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), ACCEPTANCE_CONFIG);
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('denies a skill disabled in the disabled list, naming the list', () => {
    const { decision, reason } = denialOf(runSkillCall(cwd, 'oh-my-claudecode:tdd', { OMC_SKILL_STATES: '1' }));

    expect(decision).toBe('deny');
    expect(reason).toContain('disabled');
    expect(reason).toContain('omc skills enable tdd');
  });

  it('denies a skill that is default-disabled, naming the defaultDisabled list', () => {
    const { decision, reason } = denialOf(runSkillCall(cwd, 'deep-interview', { OMC_SKILL_STATES: '1' }));

    expect(decision).toBe('deny');
    expect(reason).toContain('defaultDisabled');
  });

  it('lets an enabled skill and an unlisted skill through', () => {
    for (const skill of ['autoresearch', 'oh-my-claudecode:ralph']) {
      expect(denialOf(runSkillCall(cwd, skill, { OMC_SKILL_STATES: '1' })).decision).not.toBe('deny');
    }
  });

  it('does nothing while the switch is off', () => {
    expect(denialOf(runSkillCall(cwd, 'oh-my-claudecode:tdd')).decision).not.toBe('deny');
    expect(denialOf(runSkillCall(cwd, 'deep-interview')).decision).not.toBe('deny');
  });
});

describe('UserPromptExpansion skill block (scripts/skill-state-expansion.mjs)', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-skill-expansion-'));
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), ACCEPTANCE_CONFIG);
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('blocks a typed /oh-my-claudecode:<name> expansion of a disabled skill', () => {
    const out = JSON.parse(runExpansion(cwd, 'oh-my-claudecode:tdd', { OMC_SKILL_STATES: '1' })) as Record<string, unknown>;

    expect(out.decision).toBe('block');
    expect(String(out.reason)).toContain('disabled');
  });

  it('does not block an enabled skill', () => {
    expect(runExpansion(cwd, 'oh-my-claudecode:ralph', { OMC_SKILL_STATES: '1' })).toBe('');
  });

  it('does not block while the switch is off', () => {
    expect(runExpansion(cwd, 'oh-my-claudecode:tdd')).toBe('');
  });
});

describe('omc skills command (src/cli/commands/skill-states.ts)', () => {
  let root: string;
  let configDir: string;
  let project: string;
  let previous: { config?: string; switch?: string };
  let log: ReturnType<typeof vi.spyOn>;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skills-cli-'));
    configDir = join(root, 'claude');
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    previous = { config: process.env.CLAUDE_CONFIG_DIR, switch: process.env.OMC_SKILL_STATES };
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.OMC_SKILL_STATES = '1';
    process.exitCode = undefined;
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    if (previous.config === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous.config;
    if (previous.switch === undefined) delete process.env.OMC_SKILL_STATES;
    else process.env.OMC_SKILL_STATES = previous.switch;
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const userConfig = () => join(configDir, '.omc-config.json');
  const readUserSkills = () => JSON.parse(readFileSync(userConfig(), 'utf-8')).skills as Record<string, string[]>;

  it('lists each skill with its state and the list that decided it', async () => {
    writeJson(userConfig(), { skills: { defaultDisabled: ['deep-interview'] } });
    await skillStatesCommand(['list', '--json'], { cwd: project });

    const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { switch: string; skills: Array<Record<string, unknown>> };
    expect(payload.switch).toBe('on');
    expect(payload.skills).toContainEqual(expect.objectContaining({ name: 'deep-interview', state: 'off', by: 'defaultDisabled' }));
    expect(payload.skills).toContainEqual(expect.objectContaining({ name: 'ralph', state: 'on' }));
  });

  it('reports the switch as off in list output when OMC_SKILL_STATES is unset', async () => {
    delete process.env.OMC_SKILL_STATES;
    await skillStatesCommand(['list', '--json'], { cwd: project });

    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).switch).toBe('off');
  });

  it('refuses to disable a protected skill and writes nothing', async () => {
    await skillStatesCommand(['disable', 'cancel'], { cwd: project });

    expect(process.exitCode).toBe(1);
    expect(String(errorLog.mock.calls.at(-1)?.[0])).toContain('protected');
    expect(existsSync(userConfig())).toBe(false);
  });

  it('refuses a name that is not a bundled skill', async () => {
    await skillStatesCommand(['disable', 'nieistnieje'], { cwd: project });

    expect(process.exitCode).toBe(1);
    expect(existsSync(userConfig())).toBe(false);
  });

  it('refuses more than 100 names', async () => {
    const names = Array.from({ length: 101 }, (_, index) => `skill-${index}`);
    await skillStatesCommand(['disable', ...names], { cwd: project });

    expect(process.exitCode).toBe(1);
    expect(existsSync(userConfig())).toBe(false);
  });

  it('disable then enable moves a skill between the disabled and enabled lists in the user file', async () => {
    await skillStatesCommand(['disable', 'tdd'], { cwd: project });
    expect(readUserSkills().disabled).toEqual(['tdd']);

    await skillStatesCommand(['enable', 'tdd'], { cwd: project });
    expect(readUserSkills().disabled).toEqual([]);
    expect(readUserSkills().enabled).toEqual(['tdd']);
    expect(process.exitCode).toBeUndefined();
  });

  it('default-off adds the skill to defaultDisabled and drops it from enabled', async () => {
    await skillStatesCommand(['enable', 'ralph'], { cwd: project });
    await skillStatesCommand(['default-off', 'ralph'], { cwd: project });

    expect(readUserSkills().defaultDisabled).toEqual(['ralph']);
    expect(readUserSkills().enabled).toEqual([]);
  });

  it('writes the project file under the working directory with --scope project', async () => {
    await skillStatesCommand(['disable', 'tdd', '--scope', 'project'], { cwd: project });

    const written = JSON.parse(readFileSync(join(project, '.omc', 'config.json'), 'utf-8')) as { skills: Record<string, string[]> };
    expect(written.skills.disabled).toEqual(['tdd']);
    expect(existsSync(userConfig())).toBe(false);
  });

  it('keeps unrelated keys of an existing config file', async () => {
    writeJson(userConfig(), { routing: { forceInherit: false } });
    await skillStatesCommand(['disable', 'tdd'], { cwd: project });

    expect(JSON.parse(readFileSync(userConfig(), 'utf-8')).routing).toEqual({ forceInherit: false });
  });

  it('refuses to rewrite a malformed config file', async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(userConfig(), '{not json');
    await skillStatesCommand(['disable', 'tdd'], { cwd: project });

    expect(process.exitCode).toBe(1);
    expect(readFileSync(userConfig(), 'utf-8')).toBe('{not json');
  });
});
