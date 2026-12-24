import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import {
  bundledSkillKey,
  bundledSkillName,
  bundledSkillTable,
  resolveSkillStates,
  resolveSkillStatesFailOpen,
  skillStateOf,
} from '../../scripts/lib/skill-states.mjs';
import { skillStatesCommand } from '../cli/commands/skill-states.js';
import { buildHookRegistry, selectApplicableEntries, type HooksJson } from '../hooks/registry/index.js';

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

interface PreToolCallOptions {
  sessionId?: string;
  transcriptPath?: string;
  payloadCwd?: string;
}

function runPreToolCall(
  cwd: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  env: Record<string, string> = {},
  options: PreToolCallOptions = {},
): Record<string, unknown> {
  const home = join(cwd, '.test-home');
  const stdout = execFileSync(process.execPath, [PRE_TOOL_SCRIPT], {
    cwd,
    input: JSON.stringify({
      tool_name: toolName,
      cwd: options.payloadCwd ?? cwd,
      session_id: options.sessionId ?? 'skill-states-session',
      transcript_path: options.transcriptPath ?? '',
      toolInput,
    }),
    encoding: 'utf-8',
    timeout: 10_000,
    env: sandboxEnv(home, env),
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function runSkillCall(cwd: string, skill: string, env: Record<string, string> = {}): Record<string, unknown> {
  return runPreToolCall(cwd, 'Skill', { skill }, env);
}

function denialOf(output: Record<string, unknown>): { decision: unknown; reason: string } {
  const hookOutput = (output.hookSpecificOutput ?? {}) as Record<string, unknown>;
  return {
    decision: hookOutput.permissionDecision,
    reason: String(hookOutput.permissionDecisionReason ?? ''),
  };
}

interface ExpansionCallOptions {
  payloadCwd?: string;
}

function runExpansion(cwd: string, commandName: string, env: Record<string, string> = {}, options: ExpansionCallOptions = {}): string {
  return execFileSync(process.execPath, [EXPANSION_SCRIPT], {
    cwd,
    input: JSON.stringify({
      hook_event_name: 'UserPromptExpansion',
      command_name: commandName,
      cwd: options.payloadCwd ?? cwd,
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

  it('reads the project file at the repository root when the working directory is a subdirectory of it', () => {
    mkdirSync(join(project, '.git'));
    writeJson(join(project, '.omc', 'config.json'), { skills: { disabled: ['tdd'] } });
    const lists = resolveSkillStates({ configDir, cwd: join(project, 'src') });

    expect(skillStateOf('tdd', lists)).toEqual({ state: 'off', by: 'disabled' });
  });

  it('reads a config file that starts with a UTF-8 byte order mark', () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.omc-config.json'), '\uFEFF{"skills":{"disabled":["tdd"]}}');

    expect(skillStateOf('tdd', resolve())).toEqual({ state: 'off', by: 'disabled' });
  });

  it('keeps every skill on when no list is configured', () => {
    expect(skillStateOf('deep-interview', resolve())).toEqual({ state: 'on', by: null });
  });

  it('reads each file on its own: a file that is not valid JSON enforces nothing and the other file still applies', () => {
    writeJson(join(configDir, '.omc-config.json'), { skills: { disabled: ['tdd'] } });
    mkdirSync(join(project, '.omc'), { recursive: true });
    writeFileSync(join(project, '.omc', 'config.json'), '{"skills": {');

    expect(skillStateOf('tdd', resolveSkillStatesFailOpen({ configDir, cwd: project }))).toEqual({ state: 'off', by: 'disabled' });
    expect(() => resolve()).toThrow();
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

describe('bundled skill names (bundledSkillTable)', () => {
  it('registers a skill under its frontmatter name: plan is omc-plan and review is omc-review', () => {
    const table = bundledSkillTable();

    expect(table.primaries).toContain('omc-plan');
    expect(table.primaries).toContain('omc-review');
    expect(table.primaries).not.toContain('plan');
    expect(table.invoked.has('plan')).toBe(false);
  });

  it('answers to the directory name only under the bundled namespace: oh-my-claudecode:plan is omc-plan, bare plan is the native command', () => {
    expect(bundledSkillKey('oh-my-claudecode:plan')).toBe('omc-plan');
    expect(bundledSkillKey('plan')).toBeNull();
  });

  it('maps an alias to the registered name of its skill', () => {
    expect(bundledSkillTable().invoked.get('psm')).toBe('project-session-manager');
    expect(bundledSkillKey('oh-my-claudecode:psm')).toBe('project-session-manager');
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

  it('never denies a bare name that the user or the project defines as its own command', () => {
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), { skills: { disabled: ['tdd'] } });
    expect(denialOf(runSkillCall(cwd, 'tdd', { OMC_SKILL_STATES: '1' })).decision).toBe('deny');

    mkdirSync(join(cwd, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'commands', 'tdd.md'), '# my own tdd command\n');
    expect(denialOf(runSkillCall(cwd, 'tdd', { OMC_SKILL_STATES: '1' })).decision).not.toBe('deny');
    expect(runExpansion(cwd, 'tdd', { OMC_SKILL_STATES: '1' })).toBe('');
  });

  it('denies a bare name whose only skill copy is OMC-managed, and a user-owned copy is not denied', () => {
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), { skills: { disabled: ['tdd'] } });
    const copy = join(cwd, '.test-home', '.claude', 'skills', 'tdd');
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, 'SKILL.md'), '---\nname: tdd\n---\nbundled text\n');
    writeFileSync(join(copy, '.omc-managed'), 'omc-managed\n');
    expect(denialOf(runSkillCall(cwd, 'tdd', { OMC_SKILL_STATES: '1' })).decision).toBe('deny');

    rmSync(join(copy, '.omc-managed'));
    expect(denialOf(runSkillCall(cwd, 'tdd', { OMC_SKILL_STATES: '1' })).decision).not.toBe('deny');
  });

  it('reads the .omc/config.json of a subdirectory of the repository, not only the root one', () => {
    mkdirSync(join(cwd, '.git'));
    const sub = join(cwd, 'packages', 'a');
    writeJson(join(sub, '.omc', 'config.json'), { skills: { disabled: ['omc-plan'] } });
    expect(denialOf(runSkillCall(sub, 'oh-my-claudecode:plan', { OMC_SKILL_STATES: '1' })).decision).toBe('deny');
    expect(denialOf(runSkillCall(cwd, 'oh-my-claudecode:plan', { OMC_SKILL_STATES: '1' })).decision).not.toBe('deny');
  });

  it('denies a disabled skill under its directory name in the bundled namespace', () => {
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), { skills: { disabled: ['omc-plan'] } });
    expect(denialOf(runSkillCall(cwd, 'oh-my-claudecode:plan', { OMC_SKILL_STATES: '1' })).decision).toBe('deny');
  });

  it('reads the skill states of the directory the call runs in, not of the hook process directory', () => {
    mkdirSync(join(cwd, '.git'));
    writeJson(join(cwd, 'packages', 'a', '.omc', 'config.json'), { skills: { disabled: ['omc-plan'] } });
    const agentCall = (payloadCwd: string) =>
      String(denialOf(runPreToolCall(cwd, 'Agent', { subagent_type: 'oh-my-claudecode:plan', description: 'x', prompt: 'x' }, { OMC_SKILL_STATES: '1' }, { payloadCwd })).reason);

    expect(agentCall(join(cwd, 'packages', 'a'))).not.toContain('SKILL vs AGENT');
    expect(agentCall(cwd)).toContain('SKILL vs AGENT');
  });

  it('does not read the project file of the hook process directory for a call that runs in another project', () => {
    writeJson(join(cwd, '.omc', 'config.json'), { skills: { disabled: ['omc-plan'] } });
    const other = join(cwd, 'other');
    mkdirSync(other);
    const reason = String(denialOf(runPreToolCall(cwd, 'Agent', { subagent_type: 'oh-my-claudecode:plan', description: 'x', prompt: 'x' }, { OMC_SKILL_STATES: '1' }, { payloadCwd: other })).reason);

    expect(reason).toContain('SKILL vs AGENT');
  });

  it('does not arm the TDD guard on a Skill call it refuses', () => {
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), { skills: { disabled: ['tdd'] } });
    expect(denialOf(runSkillCall(cwd, 'oh-my-claudecode:tdd', { OMC_SKILL_STATES: '1', OMC_TDD_GUARD: '1' })).decision).toBe('deny');

    const files = readdirSync(cwd, { recursive: true }).map(String);
    expect(files.some((file) => file.endsWith('tdd-guard.json'))).toBe(false);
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

  it('denies a skill by its registered name, omc-plan', () => {
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), { skills: { disabled: ['omc-plan'] } });
    const { decision, reason } = denialOf(runSkillCall(cwd, 'oh-my-claudecode:omc-plan', { OMC_SKILL_STATES: '1' }));

    expect(decision).toBe('deny');
    expect(reason).toContain('omc skills enable omc-plan');
  });

  it('denies an alias of a disabled skill under the registered name of the skill', () => {
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), { skills: { disabled: ['project-session-manager'] } });

    expect(denialOf(runSkillCall(cwd, 'oh-my-claudecode:psm', { OMC_SKILL_STATES: '1' })).decision).toBe('deny');
  });

  it('names the project scope when the project file disables the skill', () => {
    writeJson(join(cwd, '.omc', 'config.json'), { skills: { disabled: ['ralph'] } });
    const { decision, reason } = denialOf(runSkillCall(cwd, 'oh-my-claudecode:ralph', { OMC_SKILL_STATES: '1' }));

    expect(decision).toBe('deny');
    expect(reason).toContain('project scope');
    expect(reason).toContain('omc skills enable ralph --scope project');
  });

  it('does not let a malformed project file lift a disable of the user file', () => {
    mkdirSync(join(cwd, '.omc'), { recursive: true });
    writeFileSync(join(cwd, '.omc', 'config.json'), '{"skills": {');

    expect(denialOf(runSkillCall(cwd, 'oh-my-claudecode:tdd', { OMC_SKILL_STATES: '1' })).decision).toBe('deny');
  });

  it('allows every skill when the only config file is not valid JSON', () => {
    writeFileSync(join(cwd, '.test-home', '.claude', '.omc-config.json'), '{"skills": {');

    expect(denialOf(runSkillCall(cwd, 'oh-my-claudecode:tdd', { OMC_SKILL_STATES: '1' })).decision).not.toBe('deny');
  });

  it('leaves an off skill out of the skill registry, so an Agent call naming it is not a skill call', () => {
    const agentCall = (env: Record<string, string>) =>
      denialOf(runPreToolCall(cwd, 'Agent', { subagent_type: 'oh-my-claudecode:tdd', description: 'x', prompt: 'x' }, env));

    expect(String(agentCall({ OMC_SKILL_STATES: '1' }).reason)).not.toContain('SKILL vs AGENT');
    expect(String(agentCall({}).reason)).toContain('SKILL vs AGENT');
  });

  it('leaves a skill whose directory name differs out of the registry under its registered name', () => {
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), { skills: { disabled: ['omc-plan'] } });
    const reason = String(denialOf(runPreToolCall(cwd, 'Agent', { subagent_type: 'oh-my-claudecode:omc-plan', description: 'x', prompt: 'x' }, { OMC_SKILL_STATES: '1' })).reason);

    expect(reason).not.toContain('SKILL vs AGENT');
  });

  it('counts repeated skill-state denials under the denial counter and marks each count', () => {
    const env = { OMC_SKILL_STATES: '1', OMC_JEV_DENIAL_COUNTER: '1', OMC_JEV_DENIAL_K: '1' };
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const reasons = ['msg_counter_1', 'msg_counter_2'].map((messageId) => {
      const transcript = join(cwd, `transcript-${messageId}.jsonl`);
      writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { id: messageId } })}\n`);
      return denialOf(runPreToolCall(cwd, 'Skill', { skill: 'oh-my-claudecode:tdd' }, env, { sessionId, transcriptPath: transcript })).reason;
    });

    expect(reasons[0]).toMatch(/\[denial [0-9a-f]{16} #1\]/);
    expect(reasons[1]).toMatch(/\[denial [0-9a-f]{16} #2\]/);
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

  it('names the project scope of a skill that the project of the prompt disables, not the project of the hook process', () => {
    writeJson(join(cwd, 'project', '.omc', 'config.json'), { skills: { disabled: ['ralph'] } });
    const out = JSON.parse(runExpansion(cwd, 'oh-my-claudecode:ralph', { OMC_SKILL_STATES: '1' }, { payloadCwd: join(cwd, 'project') })) as Record<string, unknown>;

    expect(out.decision).toBe('block');
    expect(String(out.reason)).toContain('omc skills enable ralph --scope project');
  });

  it('is selected by the hook registry: the installed UserPromptExpansion matcher is empty and selects every input', () => {
    const { hooks } = JSON.parse(readFileSync(join(process.cwd(), 'hooks', 'hooks.json'), 'utf-8')) as { hooks: HooksJson };
    const registry = buildHookRegistry(hooks);

    expect(selectApplicableEntries(registry, 'UserPromptExpansion', undefined).map((entry) => entry.entrypoint)).toEqual(['skill-state-expansion.mjs']);
  });

  it('treats the empty matcher as every input for any event', () => {
    const fixture = {
      PostToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/run.cjs', '${CLAUDE_PLUGIN_ROOT}/scripts/post-tool-verifier.mjs'], timeout: 5 }] }],
    };
    const registry = buildHookRegistry(fixture as unknown as HooksJson);

    for (const input of [undefined, 'Bash']) {
      expect(selectApplicableEntries(registry, 'PostToolUse', input).map((entry) => entry.entrypoint)).toEqual(['post-tool-verifier.mjs']);
    }
  });
});

describe('skill states in the keyword path (scripts/keyword-detector.mjs)', () => {
  const KEYWORD_SCRIPT = join(process.cwd(), 'scripts', 'keyword-detector.mjs');
  const RALPH_PROMPT = '/oh-my-claudecode:ralph fix the regression in src/app.ts';
  let cwd: string;

  const runKeywordPrompt = (env: Record<string, string>): string => execFileSync(process.execPath, [KEYWORD_SCRIPT], {
    cwd,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: 'skill-states-session', prompt: RALPH_PROMPT }),
    encoding: 'utf-8',
    timeout: 20_000,
    env: sandboxEnv(join(cwd, '.test-home'), env),
  }).trim();

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-skill-keyword-'));
    mkdirSync(join(cwd, '.test-home'), { recursive: true });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('starts an enabled keyword skill', () => {
    expect(runKeywordPrompt({ OMC_SKILL_STATES: '1' })).toContain('[MAGIC KEYWORD: RALPH]');
  });

  it('does not start a keyword skill that is off, and hands the model no SKILL.md to follow', () => {
    writeJson(join(cwd, '.test-home', '.claude', '.omc-config.json'), { skills: { disabled: ['ralph'] } });

    expect(runKeywordPrompt({ OMC_SKILL_STATES: '1' })).not.toContain('MAGIC KEYWORD: RALPH');
  });
});

describe('omc skills command (src/cli/commands/skill-states.ts)', () => {
  let root: string;
  let configDir: string;
  let project: string;
  let previous: { config?: string; switch?: string };
  let log: { mock: { calls: unknown[][] } };
  let errorLog: { mock: { calls: unknown[][] } };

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

  it('default-off after disable drops the disabled entry, so a project enable lifts the default', async () => {
    await skillStatesCommand(['disable', 'ralph'], { cwd: project });
    await skillStatesCommand(['default-off', 'ralph'], { cwd: project });

    expect(readUserSkills().disabled).toEqual([]);
    expect(readUserSkills().defaultDisabled).toEqual(['ralph']);

    await skillStatesCommand(['enable', 'ralph', '--scope', 'project'], { cwd: project });
    expect(skillStateOf('ralph', resolveSkillStates({ configDir, cwd: project }))).toEqual({ state: 'on', by: 'enabled' });
  });

  it('default-off adds the skill to defaultDisabled and drops it from enabled', async () => {
    await skillStatesCommand(['enable', 'ralph'], { cwd: project });
    await skillStatesCommand(['default-off', 'ralph'], { cwd: project });

    expect(readUserSkills().defaultDisabled).toEqual(['ralph']);
    expect(readUserSkills().enabled).toEqual([]);
  });

  it('writes the project file at the repository root when the working directory is a subdirectory of it', async () => {
    mkdirSync(join(project, '.git'));
    mkdirSync(join(project, 'src'), { recursive: true });
    await skillStatesCommand(['disable', 'tdd', '--scope', 'project'], { cwd: join(project, 'src') });

    const written = JSON.parse(readFileSync(join(project, '.omc', 'config.json'), 'utf-8')) as { skills: Record<string, string[]> };
    expect(written.skills.disabled).toEqual(['tdd']);
    expect(existsSync(join(project, 'src', '.omc'))).toBe(false);
  });

  it('writes the project file under the working directory with --scope project', async () => {
    await skillStatesCommand(['disable', 'tdd', '--scope', 'project'], { cwd: project });

    const written = JSON.parse(readFileSync(join(project, '.omc', 'config.json'), 'utf-8')) as { skills: Record<string, string[]> };
    expect(written.skills.disabled).toEqual(['tdd']);
    expect(existsSync(userConfig())).toBe(false);
  });

  it('reads and writes the project file at the workspace root of a multi-repo layout', async () => {
    const workspace = join(root, 'workspace');
    const repo = join(workspace, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '');
    await skillStatesCommand(['disable', 'tdd', '--scope', 'project'], { cwd: join(repo, 'src') });

    expect(JSON.parse(readFileSync(join(workspace, '.omc', 'config.json'), 'utf-8')).skills.disabled).toEqual(['tdd']);
    expect(existsSync(join(repo, '.omc'))).toBe(false);
    expect(process.exitCode).toBeUndefined();

    await skillStatesCommand(['list', '--json'], { cwd: join(repo, 'src') });
    const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { skills: Array<Record<string, unknown>> };
    expect(payload.skills).toContainEqual(expect.objectContaining({ name: 'tdd', state: 'off', by: 'disabled' }));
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

  it('lists the registered names: omc-plan and omc-review, not the directory names', async () => {
    await skillStatesCommand(['list', '--json'], { cwd: project });

    const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { skills: Array<{ name: string }> };
    const names = payload.skills.map((row) => row.name);
    expect(names).toContain('omc-plan');
    expect(names).toContain('omc-review');
    expect(names).not.toContain('plan');
  });

  it('stores a skill under its registered name and refuses its directory name', async () => {
    await skillStatesCommand(['disable', 'omc-plan'], { cwd: project });
    expect(readUserSkills().disabled).toEqual(['omc-plan']);

    await skillStatesCommand(['disable', 'plan'], { cwd: project });
    expect(process.exitCode).toBe(1);
    expect(String(errorLog.mock.calls.at(-1)?.[0])).toContain('Unknown bundled skill: plan');
  });

  it('warns when the other file still holds the skill off, and names that file', async () => {
    writeJson(userConfig(), { skills: { disabled: ['tdd'] } });
    await skillStatesCommand(['enable', 'tdd', '--scope', 'project'], { cwd: project });

    const warnings = log.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('warning:'));
    expect(warnings).toEqual([`warning: tdd stays off (disabled in ${userConfig()}, enabled in ${join(project, '.omc', 'config.json')})`]);
  });

  it('exits 0 when the other file is malformed: the change is written and the warning step does not fail the command', async () => {
    mkdirSync(join(project, '.omc'), { recursive: true });
    writeFileSync(join(project, '.omc', 'config.json'), '{"skills": {');
    await skillStatesCommand(['disable', 'tdd'], { cwd: project });

    expect(readUserSkills().disabled).toEqual(['tdd']);
    expect(process.exitCode).toBeUndefined();
    expect(errorLog).not.toHaveBeenCalled();
  });
});
