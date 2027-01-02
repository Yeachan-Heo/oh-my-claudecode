import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { pathToFileURL } from 'url';
import { createRequire } from 'module';
import { closeEvents, eventsDbPath, insertObservation, memRowId, openEvents } from '../../scripts/lib/observation-store.mjs';
import * as L from '../../scripts/lib/jev-task-list.mjs';
import { encodePng } from '../../scripts/lib/png-resize.mjs';
import { clearWorktreeCache, getOmcRoot } from '../lib/worktree-paths.js';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const RUNNER_PATH = join(process.cwd(), 'scripts', 'run.cjs');

function makeGitTemp(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init'], { cwd: directory, stdio: 'pipe' });
  return directory;
}

function runPreToolEnforcer(input: Record<string, unknown>): Record<string, unknown> {
  return runPreToolEnforcerWithEnv(input);
}

// A key set to undefined is left out of the child's environment, so the hook sees the variable as unset.
function dropUnset(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function runPreToolEnforcerWithEnv(
  input: Record<string, unknown>,
  env: Record<string, string | undefined> = {},
): Record<string, unknown> {
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const homeDir = join(cwd, '.test-home');
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH], {
    cwd,
    input: JSON.stringify(input),
    encoding: 'utf-8',
    timeout: 5000,
    env: dropUnset({
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
      NODE_ENV: 'test',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_STATE_DIR: '',
      CLAUDE_PLUGIN_ROOT: '',
      // Advisory verbosity: unset it so a contributor running with OMC_QUIET
      // exported does not silence the advisories these tests assert on.
      // The OMC_QUIET suites pass their own value via `env`, which wins below.
      OMC_QUIET: '',
      // Reset Bedrock/routing env vars so tests are isolated from the host environment.
      // Tests that exercise Bedrock model-routing behaviour set these explicitly via `env`.
      // Read budget (issue #4054): reset so a host-exported off switch or
      // threshold cannot mask the gate these tests assert on.
      OMC_READ_BUDGET: '',
      OMC_READ_BUDGET_MAX_LINES: '',
      CLAUDE_CODE_MANAGED_SETTINGS_PATH: '',
      OMC_ROUTING_FORCE_INHERIT: '',
      OMC_SUBAGENT_MODEL: '',
      CLAUDE_MODEL: '',
      ANTHROPIC_MODEL: '',
      ANTHROPIC_BASE_URL: '',
      CLAUDE_CODE_USE_BEDROCK: '',
      CLAUDE_CODE_USE_VERTEX: '',
      // Model aliases (routing.modelAliases) come from the env var first: reset so a host-exported alias cannot change a call.
      OMC_MODEL_ALIAS_HAIKU: '',
      OMC_MODEL_ALIAS_SONNET: '',
      OMC_MODEL_ALIAS_OPUS: '',
      OMC_MODEL_ALIAS_FABLE: '',
      // Reset tier-resolution chain env vars (resolveTierAliasToSafeModel reads these).
      OMC_MODEL_LOW: '',
      OMC_MODEL_MEDIUM: '',
      OMC_MODEL_HIGH: '',
      CLAUDE_CODE_BEDROCK_HAIKU_MODEL: '',
      CLAUDE_CODE_BEDROCK_SONNET_MODEL: '',
      CLAUDE_CODE_BEDROCK_OPUS_MODEL: '',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: '',
      ANTHROPIC_DEFAULT_SONNET_MODEL: '',
      ANTHROPIC_DEFAULT_OPUS_MODEL: '',
      CLAUDE_CODE_BEDROCK_FABLE_MODEL: '',
      ANTHROPIC_DEFAULT_FABLE_MODEL: '',
      ...env,
    }),
  });

  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function runCodexPreToolEnforcer(
  input: unknown,
  cwd: string,
  env: Record<string, string> = {},
): string {
  const homeDir = join(cwd, '.codex-home');
  const configDir = join(homeDir, '.claude');
  const tmpDir = join(cwd, '.codex-tmp');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  return execFileSync(process.execPath, [RUNNER_PATH, SCRIPT_PATH], {
    cwd,
    input: JSON.stringify(input),
    encoding: 'utf-8',
    timeout: 10_000,
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CLAUDE_CONFIG_DIR: configDir,
      PLUGIN_ROOT: process.cwd(),
      CLAUDE_PLUGIN_ROOT: process.cwd(),
      NODE_ENV: 'test',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_STATE_DIR: '',
      TMPDIR: tmpDir,
      OMC_QUIET: '',
      OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: '',
      OMC_PRE_TOOL_ADVISORY_NOW_MS: '1000',
      ...env,
    },
  }).trim();
}

function writeJson(filePath: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function writeTranscriptWithContext(filePath: string, contextWindow: number, inputTokens: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const line = JSON.stringify({
    usage: { context_window: contextWindow, input_tokens: inputTokens },
    context_window: contextWindow,
    input_tokens: inputTokens,
  });
  writeFileSync(filePath, `${line}\n`, 'utf-8');
}


describe('pre-tool-enforcer advisory throttling (issue #3163)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-advisory-throttle-');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function runWithThrottle(toolName: string, nowMs = '1000'): Record<string, unknown> {
    return runPreToolEnforcerWithEnv(
      {
        tool_name: toolName,
        cwd: tempDir,
        session_id: 'session-3163',
      },
      {
        OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: '5000',
        OMC_PRE_TOOL_ADVISORY_NOW_MS: nowMs,
      },
    );
  }

  it('emits the first advisory and suppresses an immediate repeated identical advisory', () => {
    const first = runWithThrottle('Bash');
    const repeated = runWithThrottle('Bash');

    expect(first.continue).toBe(true);
    expect((first.hookSpecificOutput as Record<string, unknown>).additionalContext).toContain(
      'Use parallel execution for independent tasks',
    );
    expect(repeated).toEqual({ continue: true, suppressOutput: true });
  });

  it('still emits a different advisory while the previous advisory is cooling down', () => {
    const first = runWithThrottle('Bash');
    const different = runWithThrottle('Edit');

    expect((first.hookSpecificOutput as Record<string, unknown>).additionalContext).toContain(
      'Use parallel execution for independent tasks',
    );
    expect((different.hookSpecificOutput as Record<string, unknown>).additionalContext).toContain(
      'Verify changes work after editing',
    );
  });

  it('does not throttle repeated hard-gate denials', () => {
    const sessionId = 'session-3163';
    writeJson(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ultragoal-state.json'), {
      active: true,
      session_id: sessionId,
      project_path: tempDir,
      objective: 'complete the aggregate ultragoal',
      last_checked_at: new Date().toISOString(),
    });

    const input = {
      tool_name: 'Bash',
      cwd: tempDir,
      session_id: sessionId,
      tool_input: { command: 'echo safe' },
    };
    const env = {
      OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: '5000',
      OMC_PRE_TOOL_ADVISORY_NOW_MS: '1000',
    };

    const first = runPreToolEnforcerWithEnv(input, env);
    const repeated = runPreToolEnforcerWithEnv(input, env);

    for (const output of [first, repeated]) {
      const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
      expect(output.continue).toBe(true);
      expect(hookSpecificOutput.permissionDecision).toBe('deny');
      expect(hookSpecificOutput.permissionDecisionReason).toContain('[ULTRAGOAL /GOAL REQUIRED]');
    }
  });

  it('guards a subdirectory of the project with an ultragoal state written for the project root', () => {
    const sessionId = 'session-3163-subdir';
    const subdir = join(tempDir, 'src', 'deep');
    mkdirSync(subdir, { recursive: true });
    writeJson(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ultragoal-state.json'), {
      active: true,
      session_id: sessionId,
      project_path: tempDir,
      objective: 'complete the aggregate ultragoal',
      last_checked_at: new Date().toISOString(),
    });

    const output = runPreToolEnforcerWithEnv({
      tool_name: 'Bash',
      cwd: subdir,
      session_id: sessionId,
      tool_input: { command: 'echo safe' },
    });
    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookSpecificOutput.permissionDecision).toBe('deny');
    expect(hookSpecificOutput.permissionDecisionReason).toContain('[ULTRAGOAL /GOAL REQUIRED]');
  });

  it('does not guard a subdirectory with an ultragoal state of another project', () => {
    const sessionId = 'session-3163-other-project';
    const otherProject = makeGitTemp('pre-tool-enforcer-other-project-');
    const subdir = join(tempDir, 'src', 'deep');
    mkdirSync(subdir, { recursive: true });
    writeJson(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ultragoal-state.json'), {
      active: true,
      session_id: sessionId,
      project_path: otherProject,
      objective: 'complete the aggregate ultragoal',
      last_checked_at: new Date().toISOString(),
    });

    try {
      const output = runPreToolEnforcerWithEnv({
        tool_name: 'Bash',
        cwd: subdir,
        session_id: sessionId,
        tool_input: { command: 'echo safe' },
      });
      const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown> | undefined;
      expect(hookSpecificOutput?.permissionDecision).not.toBe('deny');
    } finally {
      rmSync(otherProject, { recursive: true, force: true });
    }
  });

  it('uses deterministic cooldown interval boundaries', () => {
    const first = runWithThrottle('Bash', '1000');
    const beforeCooldown = runWithThrottle('Bash', '5999');
    const atCooldown = runWithThrottle('Bash', '6000');

    expect((first.hookSpecificOutput as Record<string, unknown>).additionalContext).toContain(
      'Use parallel execution for independent tasks',
    );
    expect(beforeCooldown).toEqual({ continue: true, suppressOutput: true });
    expect((atCooldown.hookSpecificOutput as Record<string, unknown>).additionalContext).toContain(
      'Use parallel execution for independent tasks',
    );
  });

  it('does not truncate non-integer cooldown values to a few milliseconds', () => {
    for (const cooldown of ['1e4', '30_000']) {
      const sessionId = `session-3163-${cooldown}`;
      const run = (nowMs: string) => runPreToolEnforcerWithEnv(
        { tool_name: 'Bash', cwd: tempDir, session_id: sessionId },
        { OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: cooldown, OMC_PRE_TOOL_ADVISORY_NOW_MS: nowMs },
      );

      run('1000');
      // Falls back to the default cooldown, so a repeat 100ms later stays quiet.
      expect(run('1100')).toEqual({ continue: true, suppressOutput: true });
    }
  });

  it('does not let a future throttle timestamp suppress an advisory', () => {
    runWithThrottle('Bash', '10000');

    const output = runWithThrottle('Bash', '1000');

    expect((output.hookSpecificOutput as Record<string, unknown>).additionalContext).toContain(
      'Use parallel execution for independent tasks',
    );
  });

  it('keeps advisory throttle state capped after adding a new entry', () => {
    const sessionId = 'session-3163';
    const throttlePath = join(
      tempDir,
      '.omc',
      'state',
      'sessions',
      sessionId,
      'pre-tool-advisory-throttle.json',
    );
    const entries = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        `old-${index}`,
        {
          last_emitted_at_ms: 10_000 - index,
          message: `old message ${index}`,
        },
      ]),
    );
    writeJson(throttlePath, { version: 1, entries });

    runWithThrottle('Bash', '20000');

    const state = JSON.parse(readFileSync(throttlePath, 'utf-8')) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(state.entries)).toHaveLength(100);
  });

  it('prunes future throttle entries so they cannot consume the cap', () => {
    const sessionId = 'session-3163';
    const throttlePath = join(
      tempDir,
      '.omc',
      'state',
      'sessions',
      sessionId,
      'pre-tool-advisory-throttle.json',
    );
    const entries = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        `future-${index}`,
        {
          last_emitted_at_ms: 999_000 + index,
          message: `future message ${index}`,
        },
      ]),
    );
    writeJson(throttlePath, { version: 1, entries });

    runWithThrottle('Bash', '20000');

    const state = JSON.parse(readFileSync(throttlePath, 'utf-8')) as {
      entries: Record<string, { last_emitted_at_ms: number }>;
    };
    expect(Object.keys(state.entries)).toHaveLength(1);
    expect(Object.values(state.entries)[0].last_emitted_at_ms).toBe(20_000);
  });
});

describe('Codex PreToolUse output contract (issue #4488)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-codex-4488-');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps advisory context and emits no stdout for the cooldown no-op through run.cjs', () => {
    const input = {
      hook_event_name: 'PreToolUse',
      session_id: 'synthetic-repro',
      cwd: tempDir,
      tool_name: 'Bash',
      tool_input: { command: 'printf synthetic' },
    };

    const firstRaw = runCodexPreToolEnforcer(input, tempDir);
    const first = JSON.parse(firstRaw) as Record<string, unknown>;
    const firstHookOutput = first.hookSpecificOutput as Record<string, unknown>;
    expect(first).not.toHaveProperty('continue');
    expect(first).not.toHaveProperty('suppressOutput');
    expect(firstHookOutput.additionalContext).toContain('Use parallel execution for independent tasks');

    expect(runCodexPreToolEnforcer(input, tempDir)).toBe('');
  });

  it('emits no output for no-op, task-list, disabled, and exception paths', () => {
    expect(runCodexPreToolEnforcer({ tool_name: 'ToolSearch', cwd: tempDir }, tempDir)).toBe('');
    expect(runCodexPreToolEnforcer({ tool_name: 'TaskList', cwd: tempDir }, tempDir)).toBe('');
    expect(runCodexPreToolEnforcer({ tool_name: 'Bash', cwd: tempDir }, tempDir, { DISABLE_OMC: '1' })).toBe('');
    expect(runCodexPreToolEnforcer(null, tempDir)).toBe('');
  });

  it('preserves denial and marks model-input rewrites as allowed', () => {
    const deniedSession = 'codex-ultragoal-deny';
    writeJson(join(tempDir, '.omc', 'state', 'sessions', deniedSession, 'ultragoal-state.json'), {
      active: true,
      session_id: deniedSession,
      project_path: tempDir,
      objective: 'complete the aggregate ultragoal',
      last_checked_at: new Date().toISOString(),
    });

    const denied = JSON.parse(runCodexPreToolEnforcer({
      hook_event_name: 'PreToolUse',
      session_id: deniedSession,
      cwd: tempDir,
      tool_name: 'Bash',
      tool_input: { command: 'echo safe' },
    }, tempDir)) as Record<string, unknown>;
    const deniedHookOutput = denied.hookSpecificOutput as Record<string, unknown>;
    expect(denied).not.toHaveProperty('continue');
    expect(denied).not.toHaveProperty('suppressOutput');
    expect(deniedHookOutput.permissionDecision).toBe('deny');

    writeJson(join(tempDir, '.claude', 'omc.jsonc'), {
      agents: { explore: { model: 'sonnet' } },
    });
    const rewritten = JSON.parse(runCodexPreToolEnforcer({
      hook_event_name: 'PreToolUse',
      session_id: 'codex-model-rewrite',
      cwd: tempDir,
      tool_name: 'Task',
      tool_input: { subagent_type: 'oh-my-claudecode:explore', description: 'find files', prompt: 'x' },
    }, tempDir)) as Record<string, unknown>;
    const rewrittenHookOutput = rewritten.hookSpecificOutput as Record<string, unknown>;
    const updatedInput = rewrittenHookOutput.updatedInput as Record<string, unknown>;
    expect(rewritten).not.toHaveProperty('continue');
    expect(rewritten).not.toHaveProperty('suppressOutput');
    expect(rewrittenHookOutput.permissionDecision).toBe('allow');
    expect(updatedInput.model).toBe('sonnet');
  });
});

describe('pre-tool-enforcer fallback gating (issue #970)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('suppresses unknown-tool fallback when no active mode exists', () => {
    const output = runPreToolEnforcer({
      tool_name: 'ToolSearch',
      cwd: tempDir,
      session_id: 'session-970',
    });

    expect(output).toEqual({ continue: true, suppressOutput: true });
  });

  it('emits boulder fallback for unknown tools when session-scoped mode is active', () => {
    const sessionId = 'session-970';
    writeJson(
      join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'),
      {
        active: true,
        session_id: sessionId,
      },
    );

    const output = runPreToolEnforcer({
      tool_name: 'ToolSearch',
      cwd: tempDir,
      session_id: sessionId,
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(hookSpecificOutput.additionalContext).toContain('The boulder never stops');
  });

  it('does not fall back to legacy mode files when a valid session_id is provided', () => {
    writeJson(join(tempDir, '.omc', 'state', 'ralph-state.json'), {
      active: true,
    });

    const output = runPreToolEnforcer({
      tool_name: 'mcp__omx_state__state_read',
      cwd: tempDir,
      session_id: 'session-970',
    });

    expect(output).toEqual({ continue: true, suppressOutput: true });
  });

  it('uses legacy mode files when session_id is not provided', () => {
    writeJson(join(tempDir, '.omc', 'state', 'ralph-state.json'), {
      active: true,
    });

    const output = runPreToolEnforcer({
      tool_name: 'mcp__omx_state__state_read',
      cwd: tempDir,
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookSpecificOutput.additionalContext).toContain('The boulder never stops');
  });

  // === Team-routing enforcement tests (issue #1006) ===

  it('injects team-routing redirect when Task called without teammate name during active team session', () => {
    const sessionId = 'session-1006';
    writeJson(
      join(tempDir, '.omc', 'state', 'sessions', sessionId, 'team-state.json'),
      {
        active: true,
        session_id: sessionId,
        team_name: 'fix-ts-errors',
      },
    );

    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix type errors',
        prompt: 'Fix all type errors in src/auth/',
      },
      cwd: tempDir,
      session_id: sessionId,
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookSpecificOutput.additionalContext).toContain('TEAM ROUTING REQUIRED');
    expect(hookSpecificOutput.additionalContext).toContain('fix-ts-errors');
    expect(hookSpecificOutput.additionalContext).toContain('name="worker-N"');
    expect(hookSpecificOutput.additionalContext).toContain('TeamCreate and TeamDelete are removed');
    expect(hookSpecificOutput.additionalContext).toContain('team_name for routing');
    expect(hookSpecificOutput.additionalContext).toContain('ignored legacy metadata');
    expect(hookSpecificOutput.additionalContext).not.toContain('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS');
    expect(hookSpecificOutput.additionalContext).not.toContain('verify CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS');
    expect(hookSpecificOutput.additionalContext).not.toContain('Restart Claude Code');

  });

  it('does NOT inject team-routing redirect when Task called WITH teammate name', () => {
    const sessionId = 'session-1006b';
    writeJson(
      join(tempDir, '.omc', 'state', 'sessions', sessionId, 'team-state.json'),
      {
        active: true,
        session_id: sessionId,
        team_name: 'fix-ts-errors',
      },
    );

    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        name: 'worker-1',
        description: 'Fix type errors',
        prompt: 'Fix all type errors in src/auth/',
      },
      cwd: tempDir,
      session_id: sessionId,
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    // Should be a normal spawn message, not a redirect
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('TEAM ROUTING REQUIRED');
    expect(String(hookSpecificOutput.additionalContext)).toContain('Spawning agent');
  });

  it('injects team-routing redirect when Agent called without teammate name during active team session', () => {
    const sessionId = 'session-3323-agent';
    writeJson(
      join(tempDir, '.omc', 'state', 'sessions', sessionId, 'team-state.json'),
      {
        active: true,
        session_id: sessionId,
        team_name: 'native-team-compat',
      },
    );

    const output = runPreToolEnforcer({
      tool_name: 'Agent',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix type errors',
        prompt: 'Fix all type errors in src/auth/',
      },
      cwd: tempDir,
      session_id: sessionId,
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    const context = String(hookSpecificOutput.additionalContext);
    expect(output.continue).toBe(true);
    expect(context).toContain('TEAM ROUTING REQUIRED');
    expect(context).toContain('native-team-compat');
    expect(context).toContain('name="worker-N"');
    expect(context).toContain('TeamCreate and TeamDelete are removed');
    expect(context).not.toContain('verify CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS');
    expect(context).not.toContain('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS');
    expect(context).not.toContain('Restart Claude Code');
  });

  it('does NOT inject team-routing redirect when Agent called WITH teammate name', () => {
    const sessionId = 'session-3323-agent-named';
    writeJson(
      join(tempDir, '.omc', 'state', 'sessions', sessionId, 'team-state.json'),
      {
        active: true,
        session_id: sessionId,
        team_name: 'native-team-compat',
      },
    );

    const output = runPreToolEnforcer({
      tool_name: 'Agent',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        name: 'worker-1',
        description: 'Fix type errors',
        prompt: 'Fix all type errors in src/auth/',
      },
      cwd: tempDir,
      session_id: sessionId,
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    const context = String(hookSpecificOutput.additionalContext);
    expect(output.continue).toBe(true);
    expect(context).not.toContain('TEAM ROUTING REQUIRED');
    expect(context).toContain('Spawning agent');
  });

  it('keeps team skill guidance on the Claude Code 2.1.x implicit team contract', () => {
    const skillSource = [
      readFileSync(join(process.cwd(), 'skills', 'team', 'SKILL.md'), 'utf-8'),
      readFileSync(join(process.cwd(), 'skills', 'team', 'reference.md'), 'utf-8'),
    ].join('\n');

    expect(skillSource).toContain('implicit Claude Code team');
    expect(skillSource).toContain('Agent/Task');
    expect(skillSource).toContain('name="worker-N"');
    expect(skillSource).toContain('Do **not** call `TeamCreate`');
    expect(skillSource).toContain('no `TeamDelete`');
    expect(skillSource.split('\n').filter((line) => /call\s+`?TeamCreate/i.test(line) && !/not.*call\s+`?TeamCreate/i.test(line))).toEqual([]);
    expect(skillSource).not.toMatch(/TeamCreate\s*\(/);
    expect(skillSource).not.toMatch(/TeamDelete\s*\(/);
    expect(skillSource).not.toContain('If `TeamCreate` is not available');
    expect(skillSource).not.toContain('Restart Claude Code');
  });

  it('does NOT inject team-routing redirect when no team state is active', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix type errors',
        prompt: 'Fix all type errors in src/auth/',
      },
      cwd: tempDir,
      session_id: 'session-no-team',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('TEAM ROUTING REQUIRED');
    expect(String(hookSpecificOutput.additionalContext)).toContain('Spawning agent');
  });

  it('suppresses built-in TaskCreate task-list operation chatter', () => {
    const output = runPreToolEnforcer({
      tool_name: 'TaskCreate',
      toolInput: {
        title: 'Inspect hook behavior',
        status: 'pending',
      },
      cwd: tempDir,
      session_id: 'session-taskcreate-builtin',
    });

    expect(output).toEqual({ continue: true, suppressOutput: true });
  });

  it('suppresses built-in TaskUpdate task-list operation chatter', () => {
    const output = runPreToolEnforcer({
      tool_name: 'TaskUpdate',
      toolInput: {
        id: 'task-1',
        status: 'in_progress',
      },
      cwd: tempDir,
      session_id: 'session-taskupdate-builtin',
    });

    expect(output).toEqual({ continue: true, suppressOutput: true });
  });

  it('preserves Agent spawn warnings for real subagent delegation', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Agent',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix type errors',
        prompt: 'Fix all type errors in src/auth/',
      },
      cwd: tempDir,
      session_id: 'session-agent-spawn',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).toContain('Spawning agent: oh-my-claudecode:executor');
  });

  it('reads team state from legacy path when session_id is absent', () => {
    writeJson(join(tempDir, '.omc', 'state', 'team-state.json'), {
      active: true,
      team_name: 'legacy-team',
    });

    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix something',
        prompt: 'Fix it',
      },
      cwd: tempDir,
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookSpecificOutput.additionalContext).toContain('TEAM ROUTING REQUIRED');
    expect(hookSpecificOutput.additionalContext).toContain('legacy-team');
  });

  it('routes Task calls from canonical team state when coarse team-state drifts away', () => {
    const sessionId = 'session-canonical-team';
    const canonicalTeamDir = join(tempDir, '.omc', 'state', 'team', 'canonical-team');
    writeJson(join(canonicalTeamDir, 'manifest.json'), {
      name: 'canonical-team',
      task: 'Canonical team task',
      leader: {
        session_id: sessionId,
        worker_id: 'leader-fixed',
        role: 'leader',
      },
      created_at: new Date().toISOString(),
      leader_cwd: tempDir,
      team_state_root: join(tempDir, '.omc', 'state'),
    });
    writeJson(join(canonicalTeamDir, 'phase-state.json'), {
      current_phase: 'executing',
      updated_at: new Date().toISOString(),
    });

    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix type errors',
        prompt: 'Fix all type errors in src/auth/',
      },
      cwd: tempDir,
      session_id: sessionId,
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookSpecificOutput.additionalContext).toContain('TEAM ROUTING REQUIRED');
    expect(hookSpecificOutput.additionalContext).toContain('canonical-team');
  });

  it('respects session isolation — ignores team state from different session', () => {
    writeJson(
      join(tempDir, '.omc', 'state', 'sessions', 'other-session', 'team-state.json'),
      {
        active: true,
        session_id: 'other-session',
        team_name: 'other-team',
      },
    );

    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Fix something',
        prompt: 'Fix it',
      },
      cwd: tempDir,
      session_id: 'my-session',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('TEAM ROUTING REQUIRED');
  });

  it('keeps known tool messages unchanged (Bash, Read)', () => {
    const bash = runPreToolEnforcer({
      tool_name: 'Bash',
      cwd: tempDir,
    });
    const bashOutput = bash.hookSpecificOutput as Record<string, unknown>;
    expect(bashOutput.additionalContext).toBe(
      'Use parallel execution for independent tasks. Use run_in_background for long operations (npm install, builds, tests).',
    );

    const read = runPreToolEnforcer({
      tool_name: 'Read',
      cwd: tempDir,
    });
    const readOutput = read.hookSpecificOutput as Record<string, unknown>;
    expect(readOutput.additionalContext).toBe(
      'Read multiple files in parallel when possible for faster analysis.',
    );
  });

  it('suppresses routine pre-tool reminders when OMC_QUIET=1', () => {
    const bash = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Bash',
        cwd: tempDir,
      },
      { OMC_QUIET: '1' },
    );

    expect(bash).toEqual({ continue: true, suppressOutput: true });

    const read = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Read',
        cwd: tempDir,
      },
      { OMC_QUIET: '1' },
    );

    expect(read).toEqual({ continue: true, suppressOutput: true });
  });

  it('keeps active-mode and team-routing enforcement visible when OMC_QUIET is enabled', () => {
    const sessionId = 'session-1646';
    writeJson(
      join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'),
      {
        active: true,
        session_id: sessionId,
      },
    );
    writeJson(
      join(tempDir, '.omc', 'state', 'sessions', sessionId, 'team-state.json'),
      {
        active: true,
        session_id: sessionId,
        team_name: 'quiet-team',
      },
    );

    const modeOutput = runPreToolEnforcerWithEnv(
      {
        tool_name: 'ToolSearch',
        cwd: tempDir,
        session_id: sessionId,
      },
      { OMC_QUIET: '2' },
    );

    expect(String((modeOutput.hookSpecificOutput as Record<string, unknown>).additionalContext))
      .toContain('The boulder never stops');

    const taskOutput = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Task',
        toolInput: {
          subagent_type: 'oh-my-claudecode:executor',
          description: 'Fix type errors',
          prompt: 'Fix all type errors in src/auth/',
        },
        cwd: tempDir,
        session_id: sessionId,
      },
      { OMC_QUIET: '2' },
    );

    expect(String((taskOutput.hookSpecificOutput as Record<string, unknown>).additionalContext))
      .toContain('TEAM ROUTING REQUIRED');
  });

  it('suppresses routine agent spawn chatter at OMC_QUIET=2 but not enforcement', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Task',
        toolInput: {
          subagent_type: 'oh-my-claudecode:executor',
          description: 'Fix type errors',
          prompt: 'Fix all type errors in src/auth/',
        },
        cwd: tempDir,
        session_id: 'session-1646-quiet',
      },
      { OMC_QUIET: '2' },
    );

    expect(output).toEqual({ continue: true, suppressOutput: true });
  });

  it('warns without blocking when Task prompt uses fallback or workaround language', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Implement a fallback',
        prompt: 'Add a workaround if the normal architecture is hard.',
      },
      cwd: tempDir,
      session_id: 'session-slop-warning',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    const context = String(hookSpecificOutput.additionalContext);
    expect(output.continue).toBe(true);
    expect(hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(context).toContain('[SLOP WARNING]');
    expect(context).toContain('Do not make potential slop');
    expect(context).toContain('consult the architect');
    expect(context).toContain('ask the user to confirm constraints');
    expect(context).toContain('Spawning agent');
    expect(hookSpecificOutput).not.toHaveProperty('permissionDecision');
  });

  it('keeps slop warning visible even when routine reminders are quieted', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Bash',
        toolInput: {
          command: 'node scripts/add-fallback-workaround.mjs',
        },
        cwd: tempDir,
        session_id: 'session-slop-warning-quiet',
      },
      { OMC_QUIET: '2' },
    );

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    const context = String(hookSpecificOutput.additionalContext);
    expect(output.continue).toBe(true);
    expect(context).toContain('[SLOP WARNING]');
    expect(context).not.toContain('Use parallel execution');
  });

  it('does not warn for documentation edits that describe workaround terms as nouns', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Write',
      toolInput: {
        file_path: join(tempDir, 'docs', 'troubleshooting.md'),
        content: [
          '# Troubleshooting',
          '',
          'Document workaround for a specific bug in the troubleshooting guide.',
          'This section explains when the workaround term appears in instructions.',
        ].join('\n'),
      },
      cwd: tempDir,
      session_id: 'session-slop-doc-text',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('[SLOP WARNING]');
  });

  it('does not warn for self-referential pre-tool enforcer edits that document the rule', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Edit',
      toolInput: {
        file_path: 'scripts/pre-tool-enforcer.mjs',
        old_string: 'const SLOP_FALLBACK_LANGUAGE_PATTERN = /fallback|workaround/i;',
        new_string: [
          '// The fallback/workaround detector should avoid warning on rule documentation.',
          'const SLOP_FALLBACK_LANGUAGE_PATTERN = /fallback|workaround/i;',
        ].join('\n'),
      },
      cwd: tempDir,
      session_id: 'session-slop-self-reference',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('[SLOP WARNING]');
  });

  it('still warns for action-shaped fallback narration outside documentation contexts', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Implement fallback routing',
        prompt: 'Please implement a fallback layer for the flaky API.',
      },
      cwd: tempDir,
      session_id: 'session-slop-action-shaped',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).toContain('[SLOP WARNING]');
  });

  it('warns for natural work-around phrasing with direct noun objects', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Skip architecture for flaky API failures',
        prompt: 'Please work around flaky API failures by skipping the normal architecture.',
      },
      cwd: tempDir,
      session_id: 'session-slop-work-around-noun-object',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).toContain('[SLOP WARNING]');
  });

  it('warns for fall back on cached responses phrasing', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Add API fallback',
        prompt: 'If the API fails, fall back on cached responses.',
      },
      cwd: tempDir,
      session_id: 'session-slop-fall-back-on',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).toContain('[SLOP WARNING]');
  });

  it('warns for single-word fallback to cached responses phrasing', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Add API fallback',
        prompt: 'If the API fails, fallback to cached responses.',
      },
      cwd: tempDir,
      session_id: 'session-slop-fallback-to',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).toContain('[SLOP WARNING]');
  });

  it('does not treat markdown headings alone as documentation context for Task prompts', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Implement fallback routing',
        prompt: [
          '## Implementation',
          '',
          'Please implement a fallback layer and explain why.',
        ].join('\n'),
      },
      cwd: tempDir,
      session_id: 'session-slop-markdown-task',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).toContain('[SLOP WARNING]');
  });

  it('does not warn for documentation edits that quote action-shaped work-around wording', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Write',
      toolInput: {
        file_path: join(tempDir, 'docs', 'architecture-notes.md'),
        content: [
          '# Architecture notes',
          '',
          'Explain why the phrase "Please work around flaky API failures" should be reviewed carefully.',
        ].join('\n'),
      },
      cwd: tempDir,
      session_id: 'session-slop-doc-action-shaped',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('[SLOP WARNING]');
  });

  it('does not warn for read-only search tools that mention fallback as the query', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Grep',
      toolInput: {
        pattern: 'fallback|workaround',
      },
      cwd: tempDir,
      session_id: 'session-slop-search',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('[SLOP WARNING]');
    expect(String(hookSpecificOutput.additionalContext)).toContain('Combine searches in parallel');
  });

  it('does not warn for benign technical fallback descriptions from issue #2939', () => {
    const benignPrompts = [
      'Preserve the fail-soft fallback value when LAST_INSERT_ID() returns 0 after a failed INSERT.',
      'Describe the fallback to default config when the project config file is missing.',
      'Add a workaround for commit cf9703f so the regression note links to the upstream change.',
      'Keep the memory workaround note, but do not change runtime behavior.',
    ];

    for (const [index, prompt] of benignPrompts.entries()) {
      const output = runPreToolEnforcer({
        tool_name: 'Task',
        toolInput: {
          subagent_type: 'oh-my-claudecode:executor',
          description: 'Handle benign fallback documentation',
          prompt,
        },
        cwd: tempDir,
        session_id: `session-slop-benign-${index}`,
      });

      const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
      expect(output.continue).toBe(true);
      expect(String(hookSpecificOutput.additionalContext)).not.toContain('[SLOP WARNING]');
    }
  });

  it('warns when benign and risky fallback phrasing coexist in one segment', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Preserve benign fallback and reject risky routing fallback',
        prompt: 'Preserve the fail-soft fallback value, and fallback to weaker model if the preferred agent is unavailable.',
      },
      cwd: tempDir,
      session_id: 'session-slop-mixed-benign-risky',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).toContain('[SLOP WARNING]');
  });

  it('does not warn when fallback/workaround phrases only appear in quoted or code contexts', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Review quoted technical phrases',
        prompt: [
          'Review the quoted phrase "fallback to default config" in the migration notes.',
          'The code sample says `workaround the requirement`, but do not implement that behavior.',
          '```ts',
          'const message = "fallback to weaker model";',
          '```',
        ].join('\n'),
      },
      cwd: tempDir,
      session_id: 'session-slop-quoted-code',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('[SLOP WARNING]');
  });

  it('does not warn for primary-path extra/additional naming from issue #3012', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Edit',
      toolInput: {
        file_path: join(tempDir, 'token.go'),
        old_string: 'type tokenRequest struct {}',
        new_string: [
          'type extraSecretFetch struct {',
          '\tpath string',
          '}',
          '',
          'type tokenRequest struct {',
          '\textraSecrets []extraSecretFetch',
          '}',
          '',
          '// Fetch additional SM paths as part of the primary dual-secret design.',
          'func fetchTokenSecrets(extraSecrets []extraSecretFetch) {}',
        ].join('\n'),
      },
      cwd: tempDir,
      session_id: 'session-slop-extra-additional-primary-path',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('[SLOP WARNING]');
  });

  it('does not warn for Task prompts that describe extra/additional primary-path fields', () => {
    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Implement primary dual-secret token fetch',
        prompt: [
          'Implement the primary dual-secret path using extraSecretFetch.',
          'The request type should include extraSecrets []extraSecretFetch.',
          'Comments may describe additional SM paths because both paths are intentional.',
        ].join('\n'),
      },
      cwd: tempDir,
      session_id: 'session-slop-task-extra-additional-primary-path',
    });

    const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(String(hookSpecificOutput.additionalContext)).not.toContain('[SLOP WARNING]');
  });

  it('still warns for real SLOP intent from issue #2939', () => {
    const slopPrompts = [
      'If the preferred agent is unavailable, fallback to weaker model to keep going.',
      'Please workaround the requirement instead of implementing the requested workflow.',
    ];

    for (const [index, prompt] of slopPrompts.entries()) {
      const output = runPreToolEnforcer({
        tool_name: 'Task',
        toolInput: {
          subagent_type: 'oh-my-claudecode:executor',
          description: 'Implement risky fallback',
          prompt,
        },
        cwd: tempDir,
        session_id: `session-slop-real-${index}`,
      });

      const hookSpecificOutput = output.hookSpecificOutput as Record<string, unknown>;
      expect(output.continue).toBe(true);
      expect(String(hookSpecificOutput.additionalContext)).toContain('[SLOP WARNING]');
    }
  });

  it('does not block a Task spawn when the transcript reports a high context window', () => {
    const transcriptPath = join(tempDir, 'transcript.jsonl');
    writeTranscriptWithContext(transcriptPath, 1000, 900); // 90%

    const output = runPreToolEnforcer({
      tool_name: 'Task',
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'Implement feature',
        prompt: 'Add a small helper.',
      },
      cwd: tempDir,
      transcript_path: transcriptPath,
      session_id: 'session-a2-task-context',
    });

    expect(output.decision).toBeUndefined();
    expect(output.continue).toBe(true);
    expect((output.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBeUndefined();
  });

  it('ignores OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD after the preflight gate removal', () => {
    const transcriptPath = join(tempDir, 'transcript.jsonl');
    writeTranscriptWithContext(transcriptPath, 1000, 900); // 90%

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Task',
        toolInput: {
          subagent_type: 'oh-my-claudecode:executor',
          description: 'Implement feature',
          prompt: 'Add a small helper.',
        },
        cwd: tempDir,
        transcript_path: transcriptPath,
        session_id: 'session-retired-preflight-env',
      },
      { OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD: '10' },
    );

    expect(output.decision).toBeUndefined();
    expect(output.continue).toBe(true);
    expect((output.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBeUndefined();
  });

  it('allows a Read when transcript context is high', () => {
    const transcriptPath = join(tempDir, 'transcript.jsonl');
    writeTranscriptWithContext(transcriptPath, 1000, 900); // 90%

    const output = runPreToolEnforcer({
      tool_name: 'Read',
      cwd: tempDir,
      transcript_path: transcriptPath,
      session_id: 'session-1373',
    });

    expect(output.continue).toBe(true);
    expect(output.decision).toBeUndefined();
  });

  it('clears awaiting confirmation from session-scoped mode state when a skill is invoked', () => {
    const sessionId = 'session-confirm';
    const sessionStateDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(sessionStateDir, { recursive: true });
    writeJson(join(sessionStateDir, 'ralph-state.json'), {
      active: true,
      awaiting_confirmation: true,
      session_id: sessionId,
    });
    writeJson(join(sessionStateDir, 'ultrawork-state.json'), {
      active: true,
      awaiting_confirmation: true,
      session_id: sessionId,
    });

    const output = runPreToolEnforcer({
      tool_name: 'Skill',
      toolInput: {
        skill: 'oh-my-claudecode:ralph',
      },
      cwd: tempDir,
      session_id: sessionId,
    });

    expect(output.continue).toBe(true);
    expect((output.hookSpecificOutput as Record<string, unknown>).additionalContext).toContain(
      'The boulder never stops',
    );
    expect(
      JSON.parse(readFileSync(join(sessionStateDir, 'ralph-state.json'), 'utf-8')).awaiting_confirmation,
    ).toBeUndefined();
    expect(
      JSON.parse(readFileSync(join(sessionStateDir, 'ultrawork-state.json'), 'utf-8')).awaiting_confirmation,
    ).toBe(true);
  });

  it.each(['ralph', 'oh-my-claudecode:ralph', 'omc:ralph'])(
    'clears awaiting confirmation when the skill is invoked as %s',
    (skill) => {
      const sessionId = `session-confirm-${skill.replace(/[^a-z]/g, '-')}`;
      const sessionStateDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
      writeJson(join(sessionStateDir, 'ralph-state.json'), {
        active: true,
        awaiting_confirmation: true,
        session_id: sessionId,
      });

      runPreToolEnforcer({
        tool_name: 'Skill',
        toolInput: { skill },
        cwd: tempDir,
        session_id: sessionId,
      });

      expect(
        JSON.parse(readFileSync(join(sessionStateDir, 'ralph-state.json'), 'utf-8')).awaiting_confirmation,
      ).toBeUndefined();
    },
  );

  it('keeps awaiting confirmation when another plugin skill with the same name is invoked', () => {
    const sessionId = 'session-confirm-other-plugin';
    const sessionStateDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
    writeJson(join(sessionStateDir, 'ralph-state.json'), {
      active: true,
      awaiting_confirmation: true,
      session_id: sessionId,
    });

    runPreToolEnforcer({
      tool_name: 'Skill',
      toolInput: { skill: 'other:ralph' },
      cwd: tempDir,
      session_id: sessionId,
    });

    expect(
      JSON.parse(readFileSync(join(sessionStateDir, 'ralph-state.json'), 'utf-8')).awaiting_confirmation,
    ).toBe(true);
  });

  it('leaves a shared mode state tagged with another session byte-for-byte unchanged', () => {
    const sessionId = 'session-confirm-shared';
    const sharedStatePath = join(tempDir, '.omc', 'state', 'ralph-state.json');
    writeJson(sharedStatePath, {
      active: true,
      awaiting_confirmation: true,
      session_id: 'session-owned-elsewhere',
    });
    const before = readFileSync(sharedStatePath, 'utf-8');

    runPreToolEnforcer({
      tool_name: 'Skill',
      toolInput: { skill: 'oh-my-claudecode:ralph' },
      cwd: tempDir,
      session_id: sessionId,
    });

    expect(readFileSync(sharedStatePath, 'utf-8')).toBe(before);
  });

  // === Model routing / forceInherit tests (issue #1868 catch-22) ===

  it('allows tier alias "sonnet" through when OMC_SUBAGENT_MODEL is set and forceInherit is enabled', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:architect', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-alias',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
      },
    );

    // Tier alias + OMC_SUBAGENT_MODEL configured → allow through
    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  // --- ANTHROPIC_DEFAULT_*_MODEL resolution (eliminates mandatory OMC_SUBAGENT_MODEL) ---

  it('allows tier alias "sonnet" via ANTHROPIC_DEFAULT_SONNET_MODEL without OMC_SUBAGENT_MODEL', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:architect', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-default-sonnet',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'global.anthropic.claude-sonnet-4-6',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('allows tier alias "opus" via ANTHROPIC_DEFAULT_OPUS_MODEL without OMC_SUBAGENT_MODEL', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:architect', model: 'opus' },
        cwd: tempDir,
        session_id: 'session-tier-default-opus',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'global.anthropic.claude-opus-4-6-v1',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('allows tier alias "haiku" via ANTHROPIC_DEFAULT_HAIKU_MODEL without OMC_SUBAGENT_MODEL', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'haiku' },
        cwd: tempDir,
        session_id: 'session-tier-default-haiku',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'global.anthropic.claude-haiku-4-5-20251001-v1:0',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('allows tier alias "fable" via ANTHROPIC_DEFAULT_FABLE_MODEL without OMC_SUBAGENT_MODEL (issue #3246)', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:architect', model: 'fable' },
        cwd: tempDir,
        session_id: 'session-tier-default-fable',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'global.anthropic.claude-fable-5-v1',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('resolves tier alias "fable" via CLAUDE_CODE_BEDROCK_FABLE_MODEL (issue #3246)', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'fable' },
        cwd: tempDir,
        session_id: 'session-tier-fable-cc-bedrock-env',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        CLAUDE_CODE_BEDROCK_FABLE_MODEL: 'us.anthropic.claude-fable-5-v1:0',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('blocks tier alias "fable" when no fable model env is configured (issue #3246)', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:architect', model: 'fable' },
        cwd: tempDir,
        session_id: 'session-tier-fable-no-env',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_FABLE_MODEL: '',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  it.each([
    ['sonnet', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'glm-5.1:cloud', 'session-tier-proxy-sonnet'],
    ['opus', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'glm-5.1:cloud', 'session-tier-proxy-opus'],
    ['haiku', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'glm-5.1:cloud', 'session-tier-proxy-haiku'],
  ])('allows tier alias %s via proxy ANTHROPIC_DEFAULT_*_MODEL when non-Claude routing is active', (tier, envKey, proxyModel, sessionId) => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: tier },
        cwd: tempDir,
        session_id: sessionId,
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_MODEL: 'glm-5.1:cloud',
        [envKey]: proxyModel,
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('blocks tier alias when proxy ANTHROPIC_DEFAULT_*_MODEL is only whitespace', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-proxy-empty',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_SONNET_MODEL: '   ',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  it('preserves provider-specific validation for CLAUDE_CODE_BEDROCK_*_MODEL in proxy mode', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-proxy-invalid-bedrock-var',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        CLAUDE_CODE_BEDROCK_SONNET_MODEL: 'glm-5.1:cloud',
        ANTHROPIC_DEFAULT_SONNET_MODEL: '',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  it('allows proxy ANTHROPIC_DEFAULT_*_MODEL in config force-inherit mode when no normal Claude model is active', () => {
    const configDir = join(tempDir, '.omc');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ routing: { forceInherit: true } }));

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-config-proxy-default',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.1:cloud',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('rejects proxy ANTHROPIC_DEFAULT_*_MODEL when env force-inherit runs under a normal Claude active model', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-env-force-normal-claude-proxy-default',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_MODEL: 'claude-sonnet-4-5',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.1:cloud',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  it('OMC_SUBAGENT_MODEL takes priority over ANTHROPIC_DEFAULT_*_MODEL when both set', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:architect', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-priority',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.claude-sonnet-4-5-v1:0',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('accepts ANTHROPIC_DEFAULT_*_MODEL with [1m] suffix — CC handles [1m] correctly for explicit tier alias calls', () => {
    // Live-tested 2026-04-16: `claude -p --model sonnet` succeeds when
    // ANTHROPIC_DEFAULT_SONNET_MODEL=global.anthropic.claude-sonnet-4-6[1m].
    // CC resolves [1m]-suffixed values correctly for explicit model= calls;
    // only the inheritance path (stripping [1m] from session model) is broken.
    // resolveTierAliasToSafeModel uses isProviderSpecificModelId (not isSubagentSafeModelId)
    // so [1m]-suffixed provider IDs are valid routing targets.
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-default-lm',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'global.anthropic.claude-sonnet-4-6[1m]',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('resolves via CLAUDE_CODE_BEDROCK_SONNET_MODEL as sole configured env var', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-cc-bedrock-env',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        CLAUDE_CODE_BEDROCK_SONNET_MODEL: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('OMC_MODEL_MEDIUM is not used as routing proof; ANTHROPIC_DEFAULT_SONNET_MODEL resolves the alias', () => {
    // OMC_MODEL_* is excluded from the resolution chain because CC itself does not read it
    // for tier-alias routing. ANTHROPIC_DEFAULT_SONNET_MODEL (even with [1m]) is accepted
    // since CC handles that suffix correctly for explicit model= calls.
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-omc-model-fallback',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        OMC_MODEL_MEDIUM: 'global.anthropic.claude-sonnet-4-6',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'global.anthropic.claude-sonnet-4-6[1m]',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('blocks tier alias when only OMC_MODEL_* is set (not a CC-side routing proof)', () => {
    // OMC_MODEL_* proves OMC-bridge routing, not CC model resolution. Without a CC-native
    // var (ANTHROPIC_DEFAULT_* or CLAUDE_CODE_BEDROCK_*), CC cannot route the tier alias
    // and the downstream Agent/Task call would fail — so the hook must deny.
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-omc-model-only',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        OMC_MODEL_MEDIUM: 'global.anthropic.claude-sonnet-4-6',
        ANTHROPIC_DEFAULT_SONNET_MODEL: '',
        CLAUDE_CODE_BEDROCK_SONNET_MODEL: '',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  it('blocks tier alias when NO safe model env is configured at all', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:architect', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-alias-no-env',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_SONNET_MODEL: '',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  it('agent-definition deny works via ANTHROPIC_DEFAULT_*_MODEL without OMC_SUBAGENT_MODEL', () => {
    const pluginRoot = join(tempDir, 'bare-model-default-env');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, 'critic.md'),
      '---\nname: critic\nmodel: claude-opus-4-6\n---\nPlugin critic body.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-agent-def-default-env',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'global.anthropic.claude-opus-4-6-v1',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBe('deny');
    expect(hookOutput.permissionDecisionReason as string).toContain('[MODEL ROUTING]');
    expect(hookOutput.permissionDecisionReason as string).toContain('claude-opus-4-6');
  });

  it('blocks tier alias when OMC_SUBAGENT_MODEL is itself a bare Anthropic model ID', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'sonnet' },
        cwd: tempDir,
        session_id: 'session-tier-alias-bare',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'claude-sonnet-4-6',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  it('blocks tier alias when OMC_SUBAGENT_MODEL has a [1m] extended-context suffix', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'opus' },
        cwd: tempDir,
        session_id: 'session-tier-alias-lm',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6[1m]',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });


  it('still blocks bare Anthropic model ID even when OMC_SUBAGENT_MODEL is set', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'oh-my-claudecode:executor', model: 'claude-sonnet-4-6' },
        cwd: tempDir,
        session_id: 'session-bare-anthropic',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  // === Agent definition model routing (issue: subagent_type bare-model-id on Bedrock) ===

  it('denies Agent call when a discovered plugin agent definition has a bare Anthropic model ID', () => {
    const pluginRoot = join(tempDir, 'bare-model-plugin-agent');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, 'critic.md'),
      '---\nname: critic\nmodel: claude-opus-4-6\n---\nPlugin critic body.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-agent-def-model',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBe('deny');
    expect(hookOutput.permissionDecisionReason as string).toContain('[MODEL ROUTING]');
    expect(hookOutput.permissionDecisionReason as string).toContain('claude-opus-4-6');
  });

  it('denies Task call when a discovered plugin agent definition has a bare Anthropic model ID', () => {
    const pluginRoot = join(tempDir, 'bare-model-plugin-task');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, 'executor.md'),
      '---\nname: executor\nmodel: claude-sonnet-4-6\n---\nPlugin executor body.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Task',
        toolInput: {
          subagent_type: 'oh-my-claudecode:executor',
          description: 'Implement feature',
          prompt: 'Do the thing',
        },
        cwd: tempDir,
        session_id: 'session-task-def-model',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBe('deny');
    expect(hookOutput.permissionDecisionReason as string).toContain('[MODEL ROUTING]');
  });

  it('deny message includes the bare model from a plugin definition and suggests the tier alias', () => {
    const pluginRoot = join(tempDir, 'bare-model-plugin-message');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, 'critic.md'),
      '---\nname: critic\nmodel: claude-opus-4-6\n---\nPlugin critic body.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-deny-message',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    const reason = (output.hookSpecificOutput as Record<string, unknown>).permissionDecisionReason as string;
    expect(reason).toContain('claude-opus-4-6');
    expect(reason).toContain('opus'); // tier alias suggestion
    expect(reason).toContain('global.anthropic.claude-sonnet-4-6'); // resolved safe model in guidance
  });

  it('allows tier alias with OMC_SUBAGENT_MODEL set (escape hatch for denied subagent_type calls)', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          model: 'opus',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-tier-alias-escape',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('still blocks tier alias when OMC_SUBAGENT_MODEL is not configured', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          model: 'opus',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-tier-alias-no-subagent-model',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: '',
      },
    );

    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecision as string).toBe('deny');
    expect(hookOutput.permissionDecisionReason as string).toContain('MODEL ROUTING');
  });

  it('does NOT deny subagent_type call when forceInherit is disabled', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-no-force-inherit',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'false',
        OMC_SUBAGENT_MODEL: '',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('does not deny shipped agent definitions that use routable tier aliases in frontmatter', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-shipped-tier-alias',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6-v1:0',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('does not throw or deny when subagent_type is a non-string value', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 42 as unknown as string,
          description: 'Some task',
          prompt: 'Do something',
        },
        cwd: tempDir,
        session_id: 'session-non-string-subagent-type',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('treats path-traversal subagent_type as unknown agent and does not deny', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:../docs/CLAUDE',
          description: 'Some task',
          prompt: 'Do something',
        },
        cwd: tempDir,
        session_id: 'session-path-traversal',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('falls back to script-relative agents dir when CLAUDE_PLUGIN_ROOT points to a non-existent path and allows shipped tier aliases', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-stale-plugin-root',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: '/nonexistent/path/that/does/not/exist',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('falls back to script-relative agents dir when CLAUDE_PLUGIN_ROOT/agents exists but lacks the specific agent file, and allows shipped tier aliases', () => {
    // CLAUDE_PLUGIN_ROOT/agents/ exists (non-empty check passes) but does not contain critic.md
    const pluginRoot = join(tempDir, 'partial-plugin');
    const pluginAgentsDir = join(pluginRoot, 'agents');
    mkdirSync(pluginAgentsDir, { recursive: true });
    // Write a different agent file so the dir exists but critic.md is absent
    writeFileSync(join(pluginAgentsDir, 'other-agent.md'), '---\nname: other\n---\nBody.');

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:critic',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-partial-plugin',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('does not deny when model: appears inside a body --- block (not real frontmatter)', () => {
    // File starts with normal text, then a horizontal-rule --- section containing model:
    const pluginRoot = join(tempDir, 'fake-plugin-body-hr');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, 'body-hr-agent.md'),
      'Some introductory text.\n\n---\nmodel: claude-opus-4-6\n---\n\nMore body text.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:body-hr-agent',
          description: 'Some task',
          prompt: 'Do something',
        },
        cwd: tempDir,
        session_id: 'session-body-hr-model',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    // A mid-body --- block is not frontmatter; must not trigger a deny
    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('does not deny when model: appears only in the agent body (not frontmatter)', () => {
    // Frontmatter has no model key; body text contains "model: claude-opus-4-6"
    const pluginRoot = join(tempDir, 'fake-plugin-body');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, 'body-model-agent.md'),
      '---\nname: body-model-agent\n---\nThis agent can spawn sub-agents.\nmodel: claude-opus-4-6 is sometimes used in the body text.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:body-model-agent',
          description: 'Some task',
          prompt: 'Do something',
        },
        cwd: tempDir,
        session_id: 'session-body-model',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    // model: in the body must not trigger a deny — frontmatter has no model field
    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('strips surrounding quotes from quoted YAML model values and still denies bare Anthropic IDs', () => {
    // Create a temporary agent definition with a quoted model scalar
    const pluginRoot = join(tempDir, 'fake-plugin');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, 'quoted-model-agent.md'),
      '---\nname: quoted-model-agent\nmodel: "claude-opus-4-6"\n---\nAgent body.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:quoted-model-agent',
          description: 'Review spec',
          prompt: 'Review this spec',
        },
        cwd: tempDir,
        session_id: 'session-quoted-model',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    // Quoted model "claude-opus-4-6" must be stripped of quotes before the safety check
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBe('deny');
    expect(hookOutput.permissionDecisionReason as string).toContain('[MODEL ROUTING]');
    expect(hookOutput.permissionDecisionReason as string).toContain('claude-opus-4-6');
  });

  it('allows a valid provider-specific model ID written with YAML quotes', () => {
    // Same setup but model is a valid Bedrock ID — should NOT be denied
    const pluginRoot = join(tempDir, 'fake-plugin-2');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, 'bedrock-quoted-agent.md'),
      '---\nname: bedrock-quoted-agent\nmodel: "global.anthropic.claude-sonnet-4-6"\n---\nAgent body.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:bedrock-quoted-agent',
          description: 'Do something',
          prompt: 'Do it',
        },
        cwd: tempDir,
        session_id: 'session-bedrock-quoted',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('strips UTF-8 BOM before frontmatter parsing so agent-definition model check still fires', () => {
    const pluginRoot = join(tempDir, 'fake-plugin-bom');
    const agentsDir = join(pluginRoot, 'agents');
    mkdirSync(agentsDir, { recursive: true });
    // Write agent file with BOM prefix (\uFEFF)
    writeFileSync(
      join(agentsDir, 'bom-agent.md'),
      '\uFEFF---\nname: bom-agent\nmodel: claude-opus-4-6\n---\nAgent body with BOM.',
    );

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:bom-agent',
          description: 'BOM test',
          prompt: 'Test BOM handling',
        },
        cwd: tempDir,
        session_id: 'session-bom-test',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
    );

    // BOM must be stripped so the frontmatter regex matches and the bare
    // Anthropic model ID triggers a deny — not silently bypassed.
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBe('deny');
    expect(hookOutput.permissionDecisionReason as string).toContain('[MODEL ROUTING]');
    expect(hookOutput.permissionDecisionReason as string).toContain('bom-agent');
  });

  it('does NOT deny Agent call without subagent_type in forceInherit mode (normal inheritance unchanged)', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          description: 'Some task',
          prompt: 'Do something',
        },
        cwd: tempDir,
        session_id: 'session-no-subagent-type',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

  it('does NOT deny when subagent_type refers to an unknown agent (no definition file)', () => {
    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Agent',
        toolInput: {
          subagent_type: 'oh-my-claudecode:nonexistent-agent-xyz',
          description: 'Some task',
          prompt: 'Do something',
        },
        cwd: tempDir,
        session_id: 'session-unknown-agent',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_SUBAGENT_MODEL: 'global.anthropic.claude-sonnet-4-6',
      },
    );

    expect(output.continue).toBe(true);
    expect(JSON.stringify(output)).not.toContain('MODEL ROUTING');
  });

    it('does not write skill-active-state for unknown custom skills', () => {
    const sessionId = 'session-1581';

    const output = runPreToolEnforcer({
      tool_name: 'Skill',
      toolInput: {
        skill: 'phase-resume',
      },
      cwd: tempDir,
      session_id: sessionId,
    });

    expect(output).toEqual({ continue: true, suppressOutput: true });
    expect(
      existsSync(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'skill-active-state.json')),
    ).toBe(false);
  });
});

// === Force-agent-delegation tests (issue #3095) ===

describe('pre-tool-enforcer force-agent-delegation enforcement', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-fad-');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeDelegationConfig(rules: Array<Record<string, unknown>>, enforce = true): void {
    writeJson(join(tempDir, '.omc', 'config.json'), {
      routing: {
        forceDelegation: { enforce, rules },
      },
    });
  }

  it('does nothing when force-delegation config is absent (default off)', () => {
    for (let i = 0; i < 5; i++) {
      const output = runPreToolEnforcer({
        tool_name: 'Read',
        toolInput: { file_path: `${tempDir}/file-${i}.ts` },
        cwd: tempDir,
        session_id: 'session-fad-no-config',
      });
      expect(output.continue).toBe(true);
      const hookOutput = (output.hookSpecificOutput as Record<string, unknown>) || {};
      expect(hookOutput.permissionDecision).toBeUndefined();
    }
  });

  it('does nothing when enforce: false even if rules are defined', () => {
    writeDelegationConfig(
      [{ pattern: 'Read', threshold: { count: 2, windowSeconds: 60 } }],
      false,
    );
    for (let i = 0; i < 5; i++) {
      const output = runPreToolEnforcer({
        tool_name: 'Read',
        toolInput: { file_path: `${tempDir}/file-${i}.ts` },
        cwd: tempDir,
        session_id: 'session-fad-disabled',
      });
      expect(output.continue).toBe(true);
      const hookOutput = (output.hookSpecificOutput as Record<string, unknown>) || {};
      expect(hookOutput.permissionDecision).toBeUndefined();
    }
  });

  it('allows tool calls under the configured threshold', () => {
    writeDelegationConfig([
      { pattern: 'Read', threshold: { count: 5, windowSeconds: 60 } },
    ]);
    for (let i = 0; i < 4; i++) {
      const output = runPreToolEnforcer({
        tool_name: 'Read',
        toolInput: { file_path: `${tempDir}/file-${i}.ts` },
        cwd: tempDir,
        session_id: 'session-fad-under',
      });
      const hookOutput = (output.hookSpecificOutput as Record<string, unknown>) || {};
      expect(hookOutput.permissionDecision).toBeUndefined();
    }
  });

  it('blocks the call that crosses the threshold and surfaces the configured deny message', () => {
    const denyMessage =
      'Too many Reads — spawn Agent(subagent_type=\'oh-my-claudecode:explore\', model=\'haiku\'). Bypass: ALLOW_RAW_READ=1.';
    writeDelegationConfig([
      {
        pattern: 'Read',
        threshold: { count: 3, windowSeconds: 60 },
        denyMessage,
        bypassEnv: 'ALLOW_RAW_READ',
      },
    ]);

    let lastOutput: Record<string, unknown> = {};
    for (let i = 0; i < 3; i++) {
      lastOutput = runPreToolEnforcer({
        tool_name: 'Read',
        toolInput: { file_path: `${tempDir}/file-${i}.ts` },
        cwd: tempDir,
        session_id: 'session-fad-block',
      });
    }

    const hookOutput = lastOutput.hookSpecificOutput as Record<string, unknown>;
    expect(lastOutput.continue).toBe(true);
    expect(hookOutput.hookEventName).toBe('PreToolUse');
    expect(hookOutput.permissionDecision).toBe('deny');
    expect(hookOutput.permissionDecisionReason).toBe(denyMessage);
  });

  it('respects the per-rule bypass env var', () => {
    writeDelegationConfig([
      {
        pattern: 'Read',
        threshold: { count: 2, windowSeconds: 60 },
        bypassEnv: 'ALLOW_RAW_READ',
      },
    ]);

    for (let i = 0; i < 5; i++) {
      const output = runPreToolEnforcerWithEnv(
        {
          tool_name: 'Read',
          toolInput: { file_path: `${tempDir}/file-${i}.ts` },
          cwd: tempDir,
          session_id: 'session-fad-bypass',
        },
        { ALLOW_RAW_READ: '1' },
      );
      const hookOutput = (output.hookSpecificOutput as Record<string, unknown>) || {};
      expect(hookOutput.permissionDecision).toBeUndefined();
    }
  });

  it('matches only the configured pattern and ignores other tools', () => {
    writeDelegationConfig([
      { pattern: 'Read', threshold: { count: 2, windowSeconds: 60 } },
    ]);

    for (let i = 0; i < 5; i++) {
      const output = runPreToolEnforcer({
        tool_name: 'Bash',
        toolInput: { command: `echo ${i}` },
        cwd: tempDir,
        session_id: 'session-fad-other-tool',
      });
      const hookOutput = (output.hookSpecificOutput as Record<string, unknown>) || {};
      expect(hookOutput.permissionDecision).toBeUndefined();
    }
  });

  it('supports alternation patterns for Read|Grep|Glob', () => {
    writeDelegationConfig([
      {
        pattern: 'Read|Grep|Glob',
        threshold: { count: 3, windowSeconds: 60 },
        denyMessage: 'Investigation budget exhausted — delegate to explore agent.',
      },
    ]);

    runPreToolEnforcer({ tool_name: 'Read', cwd: tempDir, session_id: 'session-fad-alt' });
    runPreToolEnforcer({ tool_name: 'Grep', cwd: tempDir, session_id: 'session-fad-alt', toolInput: { pattern: 'foo' } });
    const third = runPreToolEnforcer({
      tool_name: 'Glob',
      cwd: tempDir,
      session_id: 'session-fad-alt',
      toolInput: { pattern: '**/*.ts' },
    });

    const hookOutput = third.hookSpecificOutput as Record<string, unknown>;
    expect(hookOutput.permissionDecision).toBe('deny');
    expect(String(hookOutput.permissionDecisionReason)).toContain('Investigation budget');
  });
});

describe('pre-tool-enforcer agents.<name>.model injection (issue #3242)', () => {
  let tempDir: string;
  let xdgConfigHome: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-agent-model-');
    xdgConfigHome = join(tempDir, 'xdg-config');
    mkdirSync(join(xdgConfigHome, 'claude-omc'), { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeUserConfig(jsonc: string): void {
    writeFileSync(join(xdgConfigHome, 'claude-omc', 'config.jsonc'), jsonc);
  }

  function writeProjectConfig(jsonc: string): void {
    const dir = join(tempDir, '.claude');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'omc.jsonc'), jsonc);
  }

  function run(input: Record<string, unknown>, env: Record<string, string> = {}): Record<string, unknown> {
    return runPreToolEnforcerWithEnv(
      { cwd: tempDir, ...input },
      { XDG_CONFIG_HOME: xdgConfigHome, OMC_ROUTING_FORCE_INHERIT: 'false', ...env },
    );
  }

  function updatedModel(output: Record<string, unknown>): unknown {
    const hookOutput = output.hookSpecificOutput as Record<string, unknown> | undefined;
    const updatedInput = hookOutput?.updatedInput as Record<string, unknown> | undefined;
    return updatedInput?.model;
  }

  it('injects configured model via updatedInput for native Task calls without a model param', () => {
    writeUserConfig('{ "agents": { "explore": { "model": "sonnet" } } }');
    const output = run({
      tool_name: 'Task',
      toolInput: { subagent_type: 'oh-my-claudecode:explore', prompt: 'x', description: 'find files' },
      session_id: 'session-3242-inject',
    });
    expect(updatedModel(output)).toBe('sonnet');
  });

  it('does not inject when no per-agent override is configured', () => {
    writeUserConfig('{ "agents": {} }');
    const output = run({
      tool_name: 'Task',
      toolInput: { subagent_type: 'oh-my-claudecode:architect', prompt: 'x', description: 'design' },
      session_id: 'session-3242-noop',
    });
    expect(updatedModel(output)).toBeUndefined();
  });

  it('preserves an explicit model param and does not inject', () => {
    writeUserConfig('{ "agents": { "explore": { "model": "sonnet" } } }');
    const output = run({
      tool_name: 'Task',
      toolInput: { subagent_type: 'oh-my-claudecode:explore', model: 'opus', prompt: 'x', description: 'd' },
      session_id: 'session-3242-explicit',
    });
    expect(updatedModel(output)).toBeUndefined();
  });

  it('normalizes full Claude model IDs to a CC tier alias', () => {
    writeUserConfig('{ "agents": { "executor": { "model": "claude-opus-4-6" } } }');
    const output = run({
      tool_name: 'Task',
      toolInput: { subagent_type: 'oh-my-claudecode:executor', prompt: 'x', description: 'd' },
      session_id: 'session-3242-normalize',
    });
    expect(updatedModel(output)).toBe('opus');
  });

  it('lets project config override user config', () => {
    writeUserConfig('{ "agents": { "explore": { "model": "haiku" } } }');
    writeProjectConfig('{ "agents": { "explore": { "model": "sonnet" } } }');
    const output = run({
      tool_name: 'Task',
      toolInput: { subagent_type: 'oh-my-claudecode:explore', prompt: 'x', description: 'd' },
      session_id: 'session-3242-precedence',
    });
    expect(updatedModel(output)).toBe('sonnet');
  });

  it('resolves deprecated subagent aliases to the canonical config key', () => {
    writeUserConfig('{ "agents": { "codeReviewer": { "model": "opus" } } }');
    const output = run({
      tool_name: 'Task',
      toolInput: { subagent_type: 'oh-my-claudecode:reviewer', prompt: 'x', description: 'd' },
      session_id: 'session-3242-alias',
    });
    expect(updatedModel(output)).toBe('opus');
  });

  it('injects the model of the profile selected by OMC_MODEL_PROFILE', () => {
    writeUserConfig('{ "modelProfiles": { "eco": { "agents": { "executor": { "model": "haiku" } } } } }');
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-profile-env',
      },
      { OMC_MODEL_PROFILE: 'eco' },
    );
    expect(updatedModel(output)).toBe('haiku');
  });

  it('falls back to the agents override when OMC_MODEL_PROFILE names no profile', () => {
    writeUserConfig('{ "agents": { "executor": { "model": "opus" } }, "modelProfiles": { "eco": { "agents": { "executor": { "model": "haiku" } } } } }');
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-profile-unknown',
      },
      { OMC_MODEL_PROFILE: 'missing' },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  it('keeps the profile model over the agents override of the project file', () => {
    writeUserConfig('{ "modelProfiles": { "eco": { "agents": { "executor": { "model": "haiku" } } } } }');
    writeProjectConfig('{ "agents": { "executor": { "model": "opus" } } }');
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-profile-precedence',
      },
      { OMC_MODEL_PROFILE: 'eco' },
    );
    expect(updatedModel(output)).toBe('haiku');
  });

  it('does not inject under forceInherit even when an override is configured', () => {
    writeUserConfig('{ "agents": { "explore": { "model": "sonnet" } } }');
    const output = run(
      {
        tool_name: 'Task',
        toolInput: { subagent_type: 'oh-my-claudecode:explore', prompt: 'x', description: 'd' },
        session_id: 'session-3242-force-inherit',
      },
      { OMC_ROUTING_FORCE_INHERIT: 'true' },
    );
    expect(updatedModel(output)).toBeUndefined();
  });

  it('still injects the configured model when the advisory message is throttled (suppressOutput)', () => {
    writeUserConfig('{ "agents": { "explore": { "model": "sonnet" } } }');
    const input = {
      tool_name: 'Task',
      toolInput: { subagent_type: 'oh-my-claudecode:explore', prompt: 'x', description: 'find files' },
      session_id: 'session-3242-throttle',
    };
    // Pin the throttle clock so the second identical call lands inside the cooldown
    // window and is advisory-throttled.
    const throttleEnv = {
      OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: '5000',
      OMC_PRE_TOOL_ADVISORY_NOW_MS: '1000',
    };

    const first = run(input, throttleEnv);
    const throttled = run(input, throttleEnv);

    // First call: advisory emitted alongside the injection.
    expect(updatedModel(first)).toBe('sonnet');
    // Second identical call: advisory suppressed, but the model injection MUST survive.
    expect(throttled.suppressOutput).toBe(true);
    expect(throttled.hookSpecificOutput).toBeDefined();
    expect(updatedModel(throttled)).toBe('sonnet');
  });
});
describe('pre-tool-enforcer routing.modelAliases for Task and Agent calls', () => {
  let tempDir: string;
  let xdgConfigHome: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-model-alias-');
    xdgConfigHome = join(tempDir, 'xdg-config');
    mkdirSync(join(xdgConfigHome, 'claude-omc'), { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeProjectConfig(jsonc: string): void {
    const dir = join(tempDir, '.claude');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'omc.jsonc'), jsonc);
  }

  function writeProjectAgent(fileName: string, content: string): void {
    const dir = join(tempDir, '.claude', 'agents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fileName), content);
  }

  function run(input: Record<string, unknown>, env: Record<string, string | undefined> = {}): Record<string, unknown> {
    return runPreToolEnforcerWithEnv(
      { cwd: tempDir, ...input },
      { XDG_CONFIG_HOME: xdgConfigHome, OMC_ROUTING_FORCE_INHERIT: 'false', ...env },
    );
  }

  function updatedModel(output: Record<string, unknown>): unknown {
    const hookOutput = output.hookSpecificOutput as Record<string, unknown> | undefined;
    const updatedInput = hookOutput?.updatedInput as Record<string, unknown> | undefined;
    return updatedInput?.model;
  }

  // agents/executor.md declares model: sonnet, so the alias of the sonnet group applies to it.
  it.each(['Task', 'Agent'])('applies the env alias to a %s call that names no model', (toolName) => {
    const output = run(
      { tool_name: toolName, toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' }, session_id: 'session-alias-env' },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  it('applies the alias from the project file when no env var is set', () => {
    writeProjectConfig('{ "routing": { "modelAliases": { "sonnet": "haiku" } } }');
    const output = run({
      tool_name: 'Agent',
      toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
      session_id: 'session-alias-file',
    });
    expect(updatedModel(output)).toBe('haiku');
  });

  it('lets the env var win over the project file', () => {
    writeProjectConfig('{ "routing": { "modelAliases": { "sonnet": "haiku" } } }');
    const output = run(
      {
        tool_name: 'Task',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-precedence',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  it('keeps an explicit model over the alias', () => {
    const output = run(
      {
        tool_name: 'Task',
        toolInput: { subagent_type: 'executor', model: 'haiku', prompt: 'x', description: 'd' },
        session_id: 'session-alias-explicit',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBeUndefined();
  });

  it('sets no model for an alias of inherit, even when the session model is known', () => {
    const output = run(
      {
        tool_name: 'Task',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-inherit',
      },
      { OMC_MODEL_ALIAS_SONNET: 'inherit', CLAUDE_MODEL: 'claude-opus-4-6' },
    );
    expect(updatedModel(output)).toBeUndefined();
  });

  // With routing.forceInherit unset, a session model that is not Claude's (CLAUDE_MODEL or ANTHROPIC_MODEL) keeps the call on its definition.
  it('keeps the definition model for a non-Claude session model when forceInherit is not set', () => {
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-gateway-model',
      },
      { OMC_ROUTING_FORCE_INHERIT: undefined, OMC_MODEL_ALIAS_SONNET: 'opus', ANTHROPIC_MODEL: 'gpt-5-mini' },
    );
    expect((output.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe('deny');
    expect(updatedModel(output)).toBeUndefined();
  });

  it('applies the alias for a Claude session model when forceInherit is not set', () => {
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-claude-model',
      },
      { OMC_ROUTING_FORCE_INHERIT: undefined, OMC_MODEL_ALIAS_SONNET: 'opus', CLAUDE_MODEL: 'claude-sonnet-5' },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  // The session model that counts is the first non-blank of CLAUDE_MODEL and ANTHROPIC_MODEL: a Claude one there settles it.
  it('applies the alias when CLAUDE_MODEL is a Claude model, even with a non-Claude ANTHROPIC_MODEL', () => {
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-first-model',
      },
      { OMC_ROUTING_FORCE_INHERIT: undefined, OMC_MODEL_ALIAS_SONNET: 'opus', CLAUDE_MODEL: 'claude-sonnet-5', ANTHROPIC_MODEL: 'gpt-5-mini' },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  // On Bedrock and Vertex the session is on the provider, so a model name that is not Claude's does not switch the automatic forceInherit.
  it.each([
    ['Bedrock', { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_BEDROCK_OPUS_MODEL: 'global.anthropic.claude-opus-4-6-v1:0' }],
    ['Vertex', { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_DEFAULT_OPUS_MODEL: 'vertex_ai/claude-opus-4-6' }],
  ])('applies the alias on %s with a session model that is not Claude\'s', (_label, provider) => {
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-cloud-flag',
      },
      { OMC_ROUTING_FORCE_INHERIT: undefined, OMC_MODEL_ALIAS_SONNET: 'opus', ANTHROPIC_MODEL: 'gpt-5-mini', ...provider },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  // A provider-specific session model ID names the provider itself, so it is not a model that is not Claude's either.
  it('applies the alias to a Bedrock session model ID without the Bedrock flag', () => {
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-cloud-id',
      },
      {
        OMC_ROUTING_FORCE_INHERIT: undefined,
        OMC_MODEL_ALIAS_SONNET: 'opus',
        ANTHROPIC_MODEL: 'global.anthropic.claude-sonnet-4-6-v1:0',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'global.anthropic.claude-opus-4-6-v1:0',
      },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  // A project agent whose frontmatter name is the subagent type is that agent, so the group alias does not apply to it.
  it.each([
    ['a plain name', 'name: executor'],
    ['a single-quoted name', "name: 'executor'"],
    ['a double-quoted name with a trailing comment', 'name: "executor" # own agent'],
  ])('keeps a project agent declared by frontmatter name (%s) off the group alias', (_label, nameLine) => {
    writeProjectAgent('reviewer.md', `---\n${nameLine}\nmodel: haiku\n---\nBody\n`);
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-frontmatter-name',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBeUndefined();
  });

  it('applies the group alias when the project agent file declares another name', () => {
    writeProjectAgent('reviewer.md', '---\nname: reviewer\nmodel: haiku\n---\nBody\n');
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-other-name',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  it('keeps a project agent in a subdirectory of .claude/agents off the group alias', () => {
    const dir = join(tempDir, '.claude', 'agents', 'team');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'executor.md'), '---\nmodel: haiku\n---\nBody\n');
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-subdir-agent',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBeUndefined();
  });

  it('keeps a project agent declared by frontmatter name in a subdirectory off the group alias', () => {
    const dir = join(tempDir, '.claude', 'agents', 'team');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'reviewer.md'), '---\nname: executor\nmodel: haiku\n---\nBody\n');
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-subdir-name',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBeUndefined();
  });

  it('keeps an agent in an ancestor of the working directory, up to the repository root, off the group alias', () => {
    mkdirSync(join(tempDir, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(tempDir, '.claude', 'agents', 'executor.md'), '---\nmodel: haiku\n---\nBody\n');
    const cwd = join(tempDir, 'pkg', 'app');
    mkdirSync(cwd, { recursive: true });
    const output = run(
      {
        cwd,
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-ancestor-agent',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBeUndefined();
  });

  it('does not count an agent above the repository root', () => {
    const outer = mkdtempSync(join(tmpdir(), 'pre-tool-enforcer-outer-'));
    try {
      const repo = join(outer, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
      mkdirSync(join(outer, '.claude', 'agents'), { recursive: true });
      writeFileSync(join(outer, '.claude', 'agents', 'executor.md'), '---\nmodel: haiku\n---\nBody\n');
      const output = run(
        {
          cwd: repo,
          tool_name: 'Agent',
          toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
          session_id: 'session-alias-above-root',
        },
        { OMC_MODEL_ALIAS_SONNET: 'opus' },
      );
      expect(updatedModel(output)).toBe('opus');
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it('ends the search at a directory symlink loop in .claude/agents', () => {
    const agentsDir = join(tempDir, '.claude', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    symlinkSync(agentsDir, join(agentsDir, 'loop'), 'dir');
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-symlink-loop',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus' },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  // opusplan, default and best are Claude's names: a session model with one of them keeps the group alias.
  it.each(['opusplan', 'default', 'best', 'sonnet[1m]'])('applies the group alias when the session model is %s', (model) => {
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: `session-alias-claude-name-${model}`,
      },
      { OMC_ROUTING_FORCE_INHERIT: undefined, OMC_MODEL_ALIAS_SONNET: 'opus', ANTHROPIC_MODEL: model },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  // Preloaded into the hook process: a stat of a path that is not on disk resolves to the entry of its directory that differs only in case,
  // as on a case-insensitive file system (macOS, Windows).
  const CASE_INSENSITIVE_STAT_PRELOAD = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const statSyncExact = fs.statSync;',
    'fs.statSync = function statSyncCaseInsensitive(file, ...rest) {',
    '  try {',
    '    return statSyncExact.call(fs, file, ...rest);',
    '  } catch (error) {',
    "    if (error.code !== 'ENOENT' || typeof file !== 'string') throw error;",
    '    const dir = path.dirname(file);',
    '    const base = path.basename(file).toLowerCase();',
    '    const hit = fs.readdirSync(dir).find((name) => name.toLowerCase() === base);',
    '    if (hit === undefined) throw error;',
    '    return statSyncExact.call(fs, path.join(dir, hit), ...rest);',
    '  }',
    '};',
    'syncBuiltinESMExports();',
  ].join('\n');

  it('does not take an Executor.md without a name for the executor agent on a case-insensitive file system', () => {
    mkdirSync(join(tempDir, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(tempDir, '.claude', 'agents', 'Executor.md'), 'Body without a name\n');
    const preload = join(tempDir, 'case-insensitive-stat.mjs');
    writeFileSync(preload, CASE_INSENSITIVE_STAT_PRELOAD);
    const output = run(
      {
        tool_name: 'Agent',
        toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
        session_id: 'session-alias-case-insensitive',
      },
      { OMC_MODEL_ALIAS_SONNET: 'opus', NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` },
    );
    expect(updatedModel(output)).toBe('opus');
  });

  it('changes nothing when no alias is set', () => {
    const output = run({
      tool_name: 'Task',
      toolInput: { subagent_type: 'executor', prompt: 'x', description: 'd' },
      session_id: 'session-alias-unset',
    });
    expect(updatedModel(output)).toBeUndefined();
  });
});

describe('pre-tool-enforcer skill vs agent namespace guard (issue #3667)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-skill-agent-');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function runTask(
    subagentType: unknown,
    toolName = 'Task',
    extraInput: Record<string, unknown> = {},
    env: Record<string, string> = {},
  ): Record<string, unknown> {
    return runPreToolEnforcerWithEnv(
      {
        tool_name: toolName,
        cwd: tempDir,
        session_id: 'session-3667',
        transcript_path: '',
        toolInput: {
          subagent_type: subagentType,
          description: 'Some task',
          prompt: 'Do something',
          ...extraInput,
        },
      },
      env,
    );
  }

  function denyReason(output: Record<string, unknown>): string {
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
    return String(hookOutput.permissionDecisionReason ?? '');
  }

  it('denies Task call whose subagent_type names a bundled skill (oh-my-claudecode:ai-slop-cleaner)', () => {
    const output = runTask('oh-my-claudecode:ai-slop-cleaner');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBe('deny');
    expect(hookOutput.permissionDecisionReason as string).toContain('[SKILL vs AGENT]');
    expect(hookOutput.permissionDecisionReason as string).toContain('ai-slop-cleaner');
    // Names the correct tool and identifier — no generic "Agent type not found".
    expect(hookOutput.permissionDecisionReason as string).toContain(
      'Skill(skill="oh-my-claudecode:ai-slop-cleaner")',
    );
    // Forbids closest-match substitution (code-simplifier is the attractive wrong answer).
    expect(hookOutput.permissionDecisionReason as string).toContain('closest match');
    expect(hookOutput.permissionDecisionReason as string).not.toContain('code-simplifier');
  });

  it('denies Agent call with a bare bundled skill identifier and suggests the canonical namespaced identifier', () => {
    const output = runTask('ai-slop-cleaner', 'Agent');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(hookOutput.permissionDecision).toBe('deny');
    // Recovery must be unambiguous: always the plugin-namespaced form, never a
    // bare skill name that could resolve to a different project/user skill.
    expect(denyReason(output)).toContain('Skill(skill="oh-my-claudecode:ai-slop-cleaner")');
    expect(denyReason(output)).not.toContain('Skill(skill="ai-slop-cleaner")');
  });

  it('recognizes the omc: namespace alias and suggests the canonical oh-my-claudecode: identifier', () => {
    const output = runTask('omc:ai-slop-cleaner');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(hookOutput.permissionDecision).toBe('deny');
    expect(denyReason(output)).toContain('Skill(skill="oh-my-claudecode:ai-slop-cleaner")');
  });

  it('denies skill-as-agent even when an explicit model is present (guard precedes model routing)', () => {
    const output = runTask('oh-my-claudecode:ai-slop-cleaner', 'Task', { model: 'sonnet' });
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(hookOutput.permissionDecision).toBe('deny');
    expect(denyReason(output)).toContain('[SKILL vs AGENT]');
  });

  it('denies skill-as-agent even under force-inherit routing', () => {
    const output = runTask('oh-my-claudecode:ai-slop-cleaner', 'Task', {}, { OMC_ROUTING_FORCE_INHERIT: 'true' });
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(hookOutput.permissionDecision).toBe('deny');
    expect(denyReason(output)).toContain('[SKILL vs AGENT]');
  });

  it('maps a skill alias to its primary name in the Skill-tool identifier', () => {
    const output = runTask('oh-my-claudecode:cancel-ralph');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(hookOutput.permissionDecision).toBe('deny');
    expect(denyReason(output)).toContain('alias of "cancel"');
    expect(denyReason(output)).toContain('Skill(skill="oh-my-claudecode:cancel")');
  });

  it('recognizes the renamed plan skill dir through its registered name omc-plan', () => {
    const output = runTask('oh-my-claudecode:plan');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(hookOutput.permissionDecision).toBe('deny');
    expect(denyReason(output)).toContain('omc-plan');
    expect(denyReason(output)).toContain('Skill(skill="oh-my-claudecode:omc-plan")');
  });


  it('does NOT deny a real agent identifier (code-simplifier passes through)', () => {
    const output = runTask('oh-my-claudecode:code-simplifier');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('[SKILL vs AGENT]');
  });

  it('does NOT deny a genuinely unknown agent identifier', () => {
    const output = runTask('oh-my-claudecode:nonexistent-agent-xyz');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('[SKILL vs AGENT]');
  });

  it('does NOT fuzzy-match a typo to a skill (no unsafe closest-match substitution)', () => {
    const output = runTask('oh-my-claudecode:ai-slop-cleanr');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('[SKILL vs AGENT]');
  });

  it('lets a plugin agent with the same name as a skill win the collision (namespaced call)', () => {
    const pluginRoot = join(tempDir, 'plugin');
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    mkdirSync(join(pluginRoot, 'skills', 'wiki'), { recursive: true });
    writeFileSync(join(pluginRoot, 'agents', 'wiki.md'), '---\nname: wiki\n---\nagent body\n');
    writeFileSync(join(pluginRoot, 'skills', 'wiki', 'SKILL.md'), '---\nname: wiki\n---\nskill body\n');

    const output = runPreToolEnforcerWithEnv(
      {
        tool_name: 'Task',
        cwd: tempDir,
        session_id: 'session-3667-collision',
        transcript_path: '',
        toolInput: {
          subagent_type: 'oh-my-claudecode:wiki',
          description: 'Some task',
          prompt: 'Do something',
        },
      },
      { CLAUDE_PLUGIN_ROOT: pluginRoot },
    );
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('[SKILL vs AGENT]');
  });

  it('lets a project agent with the same name as a skill win the collision (bare call)', () => {
    mkdirSync(join(tempDir, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(tempDir, '.claude', 'agents', 'wiki.md'), '---\nname: wiki\n---\nagent body\n');

    const output = runTask('wiki');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(output.continue).toBe(true);
    expect(hookOutput.permissionDecision).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('[SKILL vs AGENT]');
  });

  it('denies a bare bundled skill name when no agent definition resolves it anywhere', () => {
    // tempDir has no .claude/agents and no user-config agents; wiki resolves only as a skill.
    const output = runTask('wiki');
    const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

    expect(hookOutput.permissionDecision).toBe('deny');
    expect(denyReason(output)).toContain('Skill(skill="oh-my-claudecode:wiki")');
  });

  it('does NOT deny non-string or empty subagent_type values', () => {
    const numeric = runTask(42 as unknown as string);
    const empty = runTask('   ');
    expect(numeric.hookSpecificOutput as Record<string, unknown>).not.toHaveProperty('permissionDecision');
    expect(empty.hookSpecificOutput as Record<string, unknown>).not.toHaveProperty('permissionDecision');
  });
  it.each(['remember', 'verify', 'debug'])(
    'denies the namespaced %s skill for a non-skininthegamebros user (USER_TYPE != ant)',
    (skill) => {
      const output = runTask(`oh-my-claudecode:${skill}`, 'Task', {}, { USER_TYPE: '' });
      expect(output.continue).toBe(true);
      expect((output.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      if (skill === 'remember') {
        expect(denyReason(output)).toContain('skill-router');
        expect(denyReason(output)).toContain('--load remember');
        expect(denyReason(output)).not.toContain('Skill(skill="oh-my-claudecode:remember")');
      } else {
        expect(denyReason(output)).toContain(`Skill(skill="oh-my-claudecode:${skill}")`);
      }
    },
  );

  it.each(['remember', 'verify', 'debug'])(
    'denies the %s skill for a skininthegamebros user (USER_TYPE=ant)',
    (hiddenSkill) => {
      const output = runTask(`oh-my-claudecode:${hiddenSkill}`, 'Task', {}, { USER_TYPE: 'ant' });
      const hookOutput = output.hookSpecificOutput as Record<string, unknown>;

      expect(hookOutput.permissionDecision).toBe('deny');
      if (hiddenSkill === 'remember') {
        expect(denyReason(output)).toContain('--load remember');
        expect(denyReason(output)).not.toContain('Skill(skill="oh-my-claudecode:remember")');
      } else {
        expect(denyReason(output)).toContain(`Skill(skill="oh-my-claudecode:${hiddenSkill}")`);
      }
    },
  );

  it('denies every visible skill for a non-skininthegamebros user', () => {
    const visible = runTask('oh-my-claudecode:plan', 'Task', {}, { USER_TYPE: '' });
    const remember = runTask('oh-my-claudecode:remember', 'Task', {}, { USER_TYPE: '' });

    expect((visible.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
    expect(denyReason(visible)).toContain('Skill(skill="oh-my-claudecode:omc-plan")');
    expect((remember.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
  });
  describe('case-insensitive identifier folding (Windows/macOS semantics, issue #3667)', () => {
    it('does NOT suggest a runtime-hidden skill when a case-variant identifier resolves its directory (case-insensitive-faithful harness)', () => {
      // Simulate a case-insensitive filesystem: the plugin root holds the
      // hidden skill at the case-variant path `skills/Remember/SKILL.md`,
      // exactly as a case-insensitive fs would resolve `skills/remember`.
      const pluginRoot = join(tempDir, 'ci-plugin');
      mkdirSync(join(pluginRoot, 'skills', 'Remember'), { recursive: true });
      writeFileSync(
        join(pluginRoot, 'skills', 'Remember', 'SKILL.md'),
        '---\nname: remember\n---\nhidden skill body\n',
      );

      const run = (subagentType: string, env: Record<string, string>) =>
        runPreToolEnforcerWithEnv(
          {
            tool_name: 'Task',
            cwd: tempDir,
            session_id: 'session-3667-ci',
            transcript_path: '',
            toolInput: { subagent_type: subagentType, description: 'd', prompt: 'p' },
          },
          { CLAUDE_PLUGIN_ROOT: pluginRoot, USER_TYPE: '', ...env },
        );

      const nonAnt = run('oh-my-claudecode:Remember', {});
      const nonAntLower = run('oh-my-claudecode:remember', {});
      const ant = run('oh-my-claudecode:Remember', { USER_TYPE: 'ant' });

      expect((nonAnt.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(nonAnt)).toContain('Skill(skill="oh-my-claudecode:remember")');
      expect((nonAntLower.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      // Canonical lowercase output spelling is preserved for every user.
      expect((ant.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(ant)).toContain('Skill(skill="oh-my-claudecode:remember")');
    });

    it.each([
      ['oh-my-claudecode:Plan', 'oh-my-claudecode:omc-plan'],
      ['oh-my-claudecode:AI-Slop-Cleaner', 'oh-my-claudecode:ai-slop-cleaner'],
      ['oh-my-claudecode:Cancel-Ralph', 'oh-my-claudecode:cancel'],
    ])('denies mixed-case %s with the canonical namespaced identifier %s', (input, expected) => {
      const output = runTask(input, 'Task', {}, { USER_TYPE: '' });
      const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
      expect(hookOutput.permissionDecision).toBe('deny');
      expect(denyReason(output)).toContain(`Skill(skill="${expected}")`);
    });

    it('denies mixed-case oh-my-claudecode:PSM through skill-router', () => {
      const output = runTask('oh-my-claudecode:PSM', 'Task', {}, { USER_TYPE: '' });
      const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
      expect(hookOutput.permissionDecision).toBe('deny');
      expect(denyReason(output)).toContain('--load project-session-manager');
      expect(denyReason(output)).toContain('skill-router');
      expect(denyReason(output)).not.toContain('Skill(skill="oh-my-claudecode:project-session-manager")');
    });

    it.each(['Remember', 'VERIFY', 'Debug'])(
      'denies the mixed-case visible %s skill for a non-ant user',
      (skill) => {
        const output = runTask(`oh-my-claudecode:${skill}`, 'Task', {}, { USER_TYPE: '' });
        expect((output.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
        if (skill.toLowerCase() === 'remember') {
          expect(denyReason(output)).toContain('--load remember');
          expect(denyReason(output)).not.toContain('Skill(skill="oh-my-claudecode:remember")');
        } else {
          expect(denyReason(output)).toContain(`Skill(skill="oh-my-claudecode:${skill.toLowerCase()}")`);
        }
      },
    );

    it('recognizes case-variant namespace aliases (OMC: / OH-MY-CLAUDECODE:)', () => {
      const omcUpper = runTask('OMC:ai-slop-cleaner', 'Task', {}, { USER_TYPE: '' });
      const fullUpper = runTask('OH-MY-CLAUDECODE:Remember', 'Task', {}, { USER_TYPE: '' });

      expect((omcUpper.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(omcUpper)).toContain('Skill(skill="oh-my-claudecode:ai-slop-cleaner")');
      expect((fullUpper.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(fullUpper)).toContain('--load remember');
      expect(denyReason(fullUpper)).not.toContain('Skill(skill="oh-my-claudecode:remember")');
    });

    it('applies case folding before explicit-model and force-inherit routing', () => {
      const withModel = runTask('oh-my-claudecode:Plan', 'Task', { model: 'sonnet' }, { USER_TYPE: '' });
      expect((withModel.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(withModel)).toContain('Skill(skill="oh-my-claudecode:omc-plan")');

      const forceInheritVisible = runTask(
        'oh-my-claudecode:Plan',
        'Task',
        {},
        { USER_TYPE: '', OMC_ROUTING_FORCE_INHERIT: 'true' },
      );
      expect((forceInheritVisible.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(forceInheritVisible)).toContain('Skill(skill="oh-my-claudecode:omc-plan")');

      const forceInheritRemember = runTask(
        'oh-my-claudecode:Remember',
        'Task',
        {},
        { USER_TYPE: '', OMC_ROUTING_FORCE_INHERIT: 'true' },
      );
      expect((forceInheritRemember.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(forceInheritRemember)).toContain('--load remember');
    });
  });
  describe('native/session-defined bare agent boundary (issue #3667 P1)', () => {
    it.each(['plan', 'Plan', 'general-purpose'])(
      'does NOT deny the bare %s identifier (native Claude agents are not file-discoverable)',
      (nativeAgent) => {
        const output = runTask(nativeAgent, 'Task', {}, { USER_TYPE: '' });
        expect((output.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBeUndefined();
        expect(JSON.stringify(output)).not.toContain('[SKILL vs AGENT]');
      },
    );

    it('denies the plugin-namespaced plan identifier while preserving bare plan', () => {
      const namespaced = runTask('oh-my-claudecode:plan', 'Task', {}, { USER_TYPE: '' });
      const omcAlias = runTask('omc:plan', 'Task', {}, { USER_TYPE: '' });
      const bare = runTask('plan', 'Task', {}, { USER_TYPE: '' });

      expect((namespaced.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(namespaced)).toContain('Skill(skill="oh-my-claudecode:omc-plan")');
      expect((omcAlias.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
      expect(denyReason(omcAlias)).toContain('Skill(skill="oh-my-claudecode:omc-plan")');
      expect((bare.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBeUndefined();
    });

    it('still denies bare canonical-registry skill claims (omc-plan, ai-slop-cleaner)', () => {
      for (const [input, expected] of [
        ['omc-plan', 'oh-my-claudecode:omc-plan'],
        ['ai-slop-cleaner', 'oh-my-claudecode:ai-slop-cleaner'],
      ] as const) {
        const output = runTask(input, 'Task', {}, { USER_TYPE: '' });
        const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
        expect(hookOutput.permissionDecision).toBe('deny');
        expect(denyReason(output)).toContain(`Skill(skill="${expected}")`);
      }
    });

    it('keeps plugin/project agent collisions winning over skills for bare names', () => {
      // Project agent named `wiki` (also a canonical skill claim) must win.
      mkdirSync(join(tempDir, '.claude', 'agents'), { recursive: true });
      writeFileSync(join(tempDir, '.claude', 'agents', 'wiki.md'), '---\nname: wiki\n---\nagent body\n');
      const output = runTask('wiki', 'Task', {}, { USER_TYPE: '' });
      expect((output.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBeUndefined();
      expect(JSON.stringify(output)).not.toContain('[SKILL vs AGENT]');
    });
  });
});

describe('pre-tool-enforcer session-scoped agent tracking (issue #3732)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-session-tracking-');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function spawnAdvisory(sessionId: string): Record<string, unknown> {
    return runPreToolEnforcer({
      tool_name: 'Task',
      cwd: tempDir,
      session_id: sessionId,
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'issue #3732 regression',
      },
    });
  }

  it('reports running agents from the session-scoped tracking file', () => {
    const sessionId = 'session-3732-scoped';
    writeJson(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'subagent-tracking-state.json'), {
      agents: [
        { agent_id: 'a1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
        { agent_id: 'a2', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 203,
      total_completed: 185,
      total_failed: 0,
      last_updated: new Date().toISOString(),
    });

    const output = spawnAdvisory(sessionId);
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    expect(advisory).toContain('Active agents: 2');
  });

  it('prefers session-scoped state over a stale legacy file', () => {
    const sessionId = 'session-3732-precedence';
    writeJson(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'subagent-tracking-state.json'), {
      agents: [
        { agent_id: 'a1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 203,
      total_completed: 185,
      total_failed: 0,
      last_updated: new Date().toISOString(),
    });
    // Stale legacy file with contradictory counters (the 160-vs-203 symptom).
    writeJson(join(tempDir, '.omc', 'state', 'subagent-tracking.json'), {
      agents: [],
      total_spawned: 160,
      total_completed: 0,
      total_failed: 0,
      last_updated: new Date(0).toISOString(),
    });

    const output = spawnAdvisory(sessionId);
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    expect(advisory).toContain('Active agents: 1');
  });

  it('falls back to the legacy file when no session-scoped state exists', () => {
    const sessionId = 'session-3732-legacy';
    writeJson(join(tempDir, '.omc', 'state', 'subagent-tracking.json'), {
      agents: [
        { agent_id: 'b1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 7,
      total_completed: 2,
      total_failed: 0,
      last_updated: new Date().toISOString(),
    });

    const output = spawnAdvisory(sessionId);
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    expect(advisory).toContain('Active agents: 1');
  });
  it('falls back to the canonical resolver legacy name when no session-scoped or plain legacy file exists', () => {
    const sessionId = 'session-3732-canonical-legacy';
    // The canonical resolver's legacy read path is
    // .omc/state/subagent-tracking-state.json (normalized name), distinct from
    // the pre-Wave-A plain subagent-tracking.json. The read must route through
    // resolveSessionStatePathsForHook and honor this name too.
    writeJson(join(tempDir, '.omc', 'state', 'subagent-tracking-state.json'), {
      agents: [
        { agent_id: 'c1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 11,
      total_completed: 10,
      total_failed: 0,
      last_updated: new Date().toISOString(),
    });

    const output = spawnAdvisory(sessionId);
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    expect(advisory).toContain('Active agents: 1');
  });

  it('resolves the session-scoped tracking read through OMC_STATE_DIR centralized state', () => {
    const sessionId = 'session-3732-centralized';
    const centralRoot = mkdtempSync(join(tmpdir(), 'pre-tool-enforcer-central-'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    let output: Record<string, unknown>;
    try {
      process.env.OMC_STATE_DIR = centralRoot;
      clearWorktreeCache();
      const stateRoot = getOmcRoot(centralRoot);
      writeJson(join(stateRoot, 'state', 'sessions', sessionId, 'subagent-tracking-state.json'), {
      session_id: sessionId,
        agents: [
          { agent_id: 'z1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
        ],
        total_spawned: 4,
        total_completed: 3,
        total_failed: 0,
        last_updated: new Date().toISOString(),
      });

      output = runPreToolEnforcerWithEnv(
        {
          tool_name: 'Task',
          cwd: centralRoot,
          session_id: sessionId,
          toolInput: {
            subagent_type: 'oh-my-claudecode:executor',
            description: 'issue #3732 centralized regression',
          },
        },
        { OMC_STATE_DIR: centralRoot },
      );
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      clearWorktreeCache();
    rmSync(centralRoot, { recursive: true, force: true });
    }

    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    // The canonical resolver (not manual join(stateDir, ...)) routes the read
    // into the centralized state root; a manual stateDir join would miss it.
    expect(advisory).toContain('Active agents: 1');
  });

  it('rejects invalid session ids before scoped resolution (no escaped read)', () => {
    // A payload with a path-traversal id must not reach the escaped
    // .omc/state/evil/ location: only the safe legacy roots may be probed.
    // Under the pre-fix code the unvalidated id flowed into the inline
    // resolver fallback, join()-normalized `sessions/../evil` into `state/evil`,
    // and reported counters from the unrelated file below.
    writeJson(join(tempDir, '.omc', 'state', 'evil', 'subagent-tracking-state.json'), {
      agents: [
        { agent_id: 'x1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
        { agent_id: 'x2', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 99,
      last_updated: new Date().toISOString(),
    });
    writeJson(join(tempDir, '.omc', 'state', 'subagent-tracking.json'), {
      agents: [
        { agent_id: 'l1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 7,
      last_updated: new Date().toISOString(),
    });

    const output = spawnAdvisory('../evil');
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    // Safe legacy roots still work for invalid ids...
    expect(advisory).toContain('Active agents: 1');
    // ...but the escaped session-scoped file is never read.
    expect(advisory).not.toContain('Active agents: 2');
  });

  it('skips a malformed session-scoped candidate and falls back to the legacy file', () => {
    const sessionId = 'session-3732-malformed';
    // Parseable but shape-corrupt: `agents` is not an array. This candidate
    // must be skipped locally so the legacy fallback still resolves and the
    // hook keeps running instead of aborting into suppressOutput.
    writeJson(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'subagent-tracking-state.json'), {
      agents: 'corrupt',
    });
    writeJson(join(tempDir, '.omc', 'state', 'subagent-tracking.json'), {
      agents: [
        { agent_id: 'l1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 7,
      last_updated: new Date().toISOString(),
    });

    const output = spawnAdvisory(sessionId);
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    expect(advisory).toContain('Active agents: 1');
  });

  it('does not let a malformed scoped canonical file suppress the canonical legacy file', () => {
    const sessionId = 'session-3732-malformed-scoped-canonical';
    // The session-scoped canonical file exists but is shape-corrupt; the
    // canonical legacy file for the SAME state name holds the valid data. The
    // resolver's effective read points at the (malformed) scoped file, so the
    // legacy file must still be probed explicitly instead of being skipped.
    writeJson(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'subagent-tracking-state.json'), {
      agents: 'corrupt',
    });
    writeJson(join(tempDir, '.omc', 'state', 'subagent-tracking-state.json'), {
      agents: [
        { agent_id: 'c1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 11,
      last_updated: new Date().toISOString(),
    });

    const output = spawnAdvisory(sessionId);
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    expect(advisory).toContain('Active agents: 1');
  });

  it('reads the canonical legacy file when no session id is observable', () => {
    // No session_id in the payload: the canonical legacy
    // subagent-tracking-state.json must still be probed (the suffixed state
    // name the pre-fix reader used normalizes to a nonexistent
    // `-state.json` name and silently skipped it).
    writeJson(join(tempDir, '.omc', 'state', 'subagent-tracking-state.json'), {
      agents: [
        { agent_id: 'c1', agent_type: 'oh-my-claudecode:executor', status: 'running' },
      ],
      total_spawned: 11,
      last_updated: new Date().toISOString(),
    });

    const output = runPreToolEnforcer({
      tool_name: 'Task',
      cwd: tempDir,
      toolInput: {
        subagent_type: 'oh-my-claudecode:executor',
        description: 'issue #3732 no-session regression',
      },
    });
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    expect(advisory).toContain('Active agents: 1');
  });

  it('survives all-malformed tracking candidates with a zero count', () => {
    const sessionId = 'session-3732-all-malformed';
    writeJson(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'subagent-tracking-state.json'), {
      agents: 'corrupt',
    });
    writeJson(join(tempDir, '.omc', 'state', 'subagent-tracking.json'), {
      agents: { agent_id: 'nope' },
      total_spawned: 42,
    });

    const output = spawnAdvisory(sessionId);
    expect(output.continue).toBe(true);
    // The spawn advisory still flows (no abort into the broad catch's
    // suppressOutput-only path), with a zero agent count.
    const advisory = (output.hookSpecificOutput as Record<string, unknown>).additionalContext as string;
    expect(advisory).toContain('Spawning agent:');
    expect(advisory).not.toContain('Active agents:');
  });
});

describe('pre-tool-enforcer read budget enforcement (issue #4054)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-read-budget-');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeFileWithLines(name: string, lines: number): string {
    const filePath = join(tempDir, name);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join('\n')}\n`);
    return filePath;
  }

  function writeReadBudgetConfig(readBudget: Record<string, unknown>): void {
    writeJson(join(tempDir, '.omc', 'config.json'), { context: { readBudget } });
  }

  function readFullFile(filePath: string, session: string, env: Record<string, string> = {}) {
    return runPreToolEnforcerWithEnv(
      {
        tool_name: 'Read',
        toolInput: { file_path: filePath },
        cwd: tempDir,
        session_id: session,
      },
      env,
    );
  }

  function hookOutputOf(output: Record<string, unknown>): Record<string, unknown> {
    return (output.hookSpecificOutput as Record<string, unknown>) || {};
  }

  it('a user config without a context section does not hide the readBudget of the project config', () => {
    writeJson(join(tempDir, '.test-home', '.claude', '.omc-config.json'), { routing: { forceInherit: false } });
    writeReadBudgetConfig({ maxLines: 50 });
    const filePath = writeFileWithLines('big.ts', 400);

    const first = readFullFile(filePath, 'session-rb-user-config');
    expect(first.continue).toBe(true);
    expect(String(hookOutputOf(first).additionalContext)).toContain('[OMC READ BUDGET]');
  });

  it('warns on the first unbounded read of an oversized file and denies the next one', () => {
    writeReadBudgetConfig({ maxLines: 50 });
    const filePath = writeFileWithLines('big.ts', 400);

    const first = readFullFile(filePath, 'session-rb-warn');
    const firstHook = hookOutputOf(first);
    expect(first.continue).toBe(true);
    expect(firstHook.permissionDecision).toBeUndefined();
    expect(String(firstHook.additionalContext)).toContain('[OMC READ BUDGET]');
    expect(String(firstHook.additionalContext)).toContain('400 lines');
    expect(String(firstHook.additionalContext)).toContain('lsp_document_symbols');

    const second = readFullFile(filePath, 'session-rb-warn');
    const secondHook = hookOutputOf(second);
    expect(secondHook.hookEventName).toBe('PreToolUse');
    expect(secondHook.permissionDecision).toBe('deny');
    expect(String(secondHook.permissionDecisionReason)).toContain('Denied');
    expect(String(secondHook.permissionDecisionReason)).toContain('budget 50');
    expect(String(secondHook.permissionDecisionReason)).toContain('ast_grep_search');
  });

  it('allows a targeted read of the same oversized file', () => {
    writeReadBudgetConfig({ maxLines: 50 });
    const filePath = writeFileWithLines('big.ts', 400);

    for (const toolInput of [
      { file_path: filePath, offset: 1, limit: 100 },
      { file_path: filePath, limit: 20 },
      { file_path: filePath, offset: 300 },
    ]) {
      const output = runPreToolEnforcer({
        tool_name: 'Read',
        toolInput,
        cwd: tempDir,
        session_id: 'session-rb-targeted',
      });
      const hook = hookOutputOf(output);
      expect(hook.permissionDecision).toBeUndefined();
      expect(String(hook.additionalContext || '')).not.toContain('READ BUDGET');
    }
  });

  it('ignores files at or under the budget', () => {
    writeReadBudgetConfig({ maxLines: 50 });
    const exact = writeFileWithLines('exact.ts', 50);
    const small = writeFileWithLines('small.ts', 10);

    for (const filePath of [exact, small]) {
      const hook = hookOutputOf(readFullFile(filePath, 'session-rb-small'));
      expect(hook.permissionDecision).toBeUndefined();
      expect(String(hook.additionalContext || '')).not.toContain('READ BUDGET');
    }
  });

  it('ignores paths matched by the allowlist', () => {
    writeReadBudgetConfig({ maxLines: 50, allowPaths: ['docs/**', 'CHANGELOG.md'] });
    const doc = writeFileWithLines('docs/adr/0001-decision.md', 400);
    const changelog = writeFileWithLines('CHANGELOG.md', 900);

    for (const filePath of [doc, changelog]) {
      const hook = hookOutputOf(readFullFile(filePath, 'session-rb-allow'));
      expect(hook.permissionDecision).toBeUndefined();
      expect(String(hook.additionalContext || '')).not.toContain('READ BUDGET');
    }
  });

  it('denies immediately in deny mode and never denies in warn mode', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const filePath = writeFileWithLines('big.ts', 400);
    const denied = hookOutputOf(readFullFile(filePath, 'session-rb-deny'));
    expect(denied.permissionDecision).toBe('deny');

    writeReadBudgetConfig({ maxLines: 50, mode: 'warn' });
    for (let i = 0; i < 3; i++) {
      const hook = hookOutputOf(readFullFile(filePath, 'session-rb-warn-only'));
      expect(hook.permissionDecision).toBeUndefined();
      expect(String(hook.additionalContext)).toContain('[OMC READ BUDGET]');
    }
  });

  it('honours the off switch and the env threshold override', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const filePath = writeFileWithLines('big.ts', 400);

    const off = hookOutputOf(readFullFile(filePath, 'session-rb-off', { OMC_READ_BUDGET: 'off' }));
    expect(off.permissionDecision).toBeUndefined();
    expect(String(off.additionalContext || '')).not.toContain('READ BUDGET');

    const raised = hookOutputOf(
      readFullFile(filePath, 'session-rb-env', { OMC_READ_BUDGET_MAX_LINES: '1000' }),
    );
    expect(raised.permissionDecision).toBeUndefined();
  });

  it('respects enabled: false', () => {
    writeReadBudgetConfig({ enabled: false, maxLines: 50, mode: 'deny' });
    const filePath = writeFileWithLines('big.ts', 400);
    const hook = hookOutputOf(readFullFile(filePath, 'session-rb-disabled'));
    expect(hook.permissionDecision).toBeUndefined();
  });

  it('redirects a full read of a large source file to its skeleton behind OMC_READ_SKELETON', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const filePath = join(tempDir, 'big.ts');
    const lines: string[] = [];
    for (let f = 1; f <= 40; f++) {
      lines.push(`export function fn${f}(a: number): number {`);
      for (let i = 0; i < 72; i++) lines.push(`  const v${i} = a + ${i};`);
      lines.push('  return a;', '}', '');
    }
    const source = `${lines.join('\n')}\n`;
    writeFileSync(filePath, source);

    const first = hookOutputOf(readFullFile(filePath, 'session-rb-skel', { OMC_READ_SKELETON: '1' }));
    expect(first.permissionDecision).toBeUndefined();
    const skeletonPath = String((first.updatedInput as Record<string, unknown>).file_path);
    expect(skeletonPath).toMatch(/[\\/]skeleton[\\/][0-9a-f]{12}\.ts$/);
    const skeleton = readFileSync(skeletonPath, 'utf-8');
    expect(Buffer.byteLength(skeleton, 'utf8')).toBeLessThanOrEqual(Buffer.byteLength(source, 'utf8') / 4);
    for (let f = 1; f <= 40; f++) {
      expect(skeleton).toContain(`export function fn${f}(a: number): number {`);
    }

    const second = hookOutputOf(readFullFile(filePath, 'session-rb-skel', { OMC_READ_SKELETON: '1' }));
    expect(second.permissionDecision).toBeUndefined();
    expect(second.updatedInput).toBeDefined();
  });

  describe('OMC_READ_SKELETON with a file that must not be shown in skeleton form', () => {
    const skeletonSource = (): string => {
      const lines: string[] = [];
      for (let f = 1; f <= 10; f++) {
        lines.push(`export function fn${f}(a: number): number {`);
        for (let i = 0; i < 72; i++) lines.push(`  const v${i} = a + ${i};`);
        lines.push('  return a;', '}', '');
      }
      return `${lines.join('\n')}\n`;
    };

    it('gives no skeleton for a file that a Read deny rule covers, and gates it instead', () => {
      writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
      mkdirSync(join(tempDir, '.claude'), { recursive: true });
      writeFileSync(join(tempDir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(big.ts)'] } }));
      const filePath = join(tempDir, 'big.ts');
      writeFileSync(filePath, skeletonSource());

      const out = hookOutputOf(readFullFile(filePath, 'session-rb-skel-deny', { OMC_READ_SKELETON: '1' }));
      expect(out.updatedInput).toBeUndefined();
      expect(out.permissionDecision).toBe('deny');
    });

    it('gives no skeleton for a file outside the working directory', () => {
      writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
      const outside = mkdtempSync(join(tmpdir(), 'pre-tool-enforcer-outside-'));
      try {
        const filePath = join(outside, 'big.ts');
        writeFileSync(filePath, skeletonSource());

        const out = hookOutputOf(readFullFile(filePath, 'session-rb-skel-outside', { OMC_READ_SKELETON: '1' }));
        expect(out.updatedInput).toBeUndefined();
        expect(out.permissionDecision).toBe('deny');
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it('gives no skeleton for a file a root settings rule covers when the session works in a subdirectory', () => {
      const sub = join(tempDir, 'src');
      mkdirSync(sub, { recursive: true });
      writeJson(join(sub, '.omc', 'config.json'), { context: { readBudget: { maxLines: 50, mode: 'deny' } } });
      mkdirSync(join(tempDir, '.claude'), { recursive: true });
      writeFileSync(join(tempDir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(src/big.ts)'] } }));
      const filePath = join(sub, 'big.ts');
      writeFileSync(filePath, skeletonSource());

      const out = hookOutputOf(
        runPreToolEnforcerWithEnv(
          { tool_name: 'Read', toolInput: { file_path: filePath }, cwd: sub, session_id: 'session-rb-skel-sub' },
          { OMC_READ_SKELETON: '1' },
        ),
      );
      expect(out.updatedInput).toBeUndefined();
      expect(out.permissionDecision).toBe('deny');
    });

    it('gives no skeleton while an organization policy source exists, and gates it instead', () => {
      writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
      const configDir = join(tempDir, '.test-home', '.claude');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'remote-settings.json'), '{}');
      const filePath = join(tempDir, 'big.ts');
      writeFileSync(filePath, skeletonSource());

      const out = hookOutputOf(readFullFile(filePath, 'session-rb-skel-org', { OMC_READ_SKELETON: '1' }));
      expect(out.updatedInput).toBeUndefined();
      expect(out.permissionDecision).toBe('deny');
    });

    it('gives no skeleton in auto mode, and gates it instead', () => {
      writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
      const filePath = join(tempDir, 'big.ts');
      writeFileSync(filePath, skeletonSource());

      const out = hookOutputOf(
        runPreToolEnforcerWithEnv(
          { tool_name: 'Read', toolInput: { file_path: filePath }, cwd: tempDir, session_id: 'session-rb-skel-auto', permission_mode: 'auto' },
          { OMC_READ_SKELETON: '1' },
        ),
      );
      expect(out.updatedInput).toBeUndefined();
      expect(out.permissionDecision).toBe('deny');
    });

    it('gives no skeleton in auto mode while an organization policy source exists', () => {
      writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
      const configDir = join(tempDir, '.test-home', '.claude');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'remote-settings.json'), '{}');
      const filePath = join(tempDir, 'big.ts');
      writeFileSync(filePath, skeletonSource());

      const out = hookOutputOf(
        runPreToolEnforcerWithEnv(
          { tool_name: 'Read', toolInput: { file_path: filePath }, cwd: tempDir, session_id: 'session-rb-skel-auto-org', permission_mode: 'auto' },
          { OMC_READ_SKELETON: '1' },
        ),
      );
      expect(out.updatedInput).toBeUndefined();
      expect(out.permissionDecision).toBe('deny');
    });
  });

  it('gates a bare cat but allows piped, redirected, and ranged shell reads', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const filePath = writeFileWithLines('big.ts', 400);

    const bareCat = runPreToolEnforcer({
      tool_name: 'Bash',
      toolInput: { command: `cat ${filePath}` },
      cwd: tempDir,
      session_id: 'session-rb-cat',
    });
    expect(hookOutputOf(bareCat).permissionDecision).toBe('deny');

    for (const command of [
      `cat ${filePath} | grep line`,
      `cat ${filePath} > /tmp/out.txt`,
      `sed -n '1,200p' ${filePath}`,
      `wc -l ${filePath}`,
    ]) {
      const output = runPreToolEnforcer({
        tool_name: 'Bash',
        toolInput: { command },
        cwd: tempDir,
        session_id: 'session-rb-cat-allowed',
      });
      expect(hookOutputOf(output).permissionDecision).toBeUndefined();
    }
  });

  it('ignores missing files and non-read tools', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const missing = hookOutputOf(readFullFile(join(tempDir, 'nope.ts'), 'session-rb-missing'));
    expect(missing.permissionDecision).toBeUndefined();

    const filePath = writeFileWithLines('big.ts', 400);
    const write = runPreToolEnforcer({
      tool_name: 'Write',
      toolInput: { file_path: filePath, content: 'x' },
      cwd: tempDir,
      session_id: 'session-rb-write',
    });
    expect(hookOutputOf(write).permissionDecision).toBeUndefined();
  });

  it('applies the 1500-line default when no config is present', () => {
    const under = writeFileWithLines('under.ts', 1200);
    const over = writeFileWithLines('over.ts', 1600);

    expect(hookOutputOf(readFullFile(under, 'session-rb-default')).additionalContext || '').not.toContain(
      'READ BUDGET',
    );
    expect(String(hookOutputOf(readFullFile(over, 'session-rb-default')).additionalContext)).toContain(
      'budget 1500',
    );
  });
});

describe('pre-tool-enforcer task list status prefix', () => {
  const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
  let tempDir: string;
  let logDir: string;

  beforeEach(() => {
    tempDir = makeGitTemp('pte-task-list-');
    logDir = join(tempDir, 'task-list-logs');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const switchOn = () => ({ OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: logDir });
  const saveList = (sid: string, items: Array<{ content: string; status: string }>, agentId?: string) =>
    L.recordListCall(
      { session_id: sid, tool_name: LIST_TOOL, tool_input: { items }, ...(agentId ? { agent_id: agentId } : {}) },
      switchOn(),
    );
  const bashInput = (sid: string, extra: Record<string, unknown> = {}) => ({
    session_id: sid,
    cwd: tempDir,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    ...extra,
  });
  const advisoryOf = (output: Record<string, unknown>) =>
    String((output.hookSpecificOutput as Record<string, unknown> | undefined)?.additionalContext ?? '');

  it('starts the advisory with the counts of the main list when the switch is on', () => {
    const sid = 'pte-task-list-main';
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'in_progress' },
      { content: 'Gamma', status: 'pending' },
    ]);

    const output = runPreToolEnforcerWithEnv(bashInput(sid), switchOn());

    expect(advisoryOf(output).startsWith('[1 active, 1 pending] ')).toBe(true);
  });

  it('counts the list of the subagent that made the call, not the main list', () => {
    const sid = 'pte-task-list-agent';
    saveList(sid, [
      { content: 'Alpha', status: 'in_progress' },
      { content: 'Beta', status: 'pending' },
    ]);
    saveList(sid, [{ content: 'Sub', status: 'pending' }], 'a1');

    const output = runPreToolEnforcerWithEnv(bashInput(sid, { agent_id: 'a1' }), switchOn());

    // The subagent list call auto-starts its first pending task, so it has one active task.
    expect(advisoryOf(output).startsWith('[1 active, 0 pending] ')).toBe(true);
  });

  it('adds no counts without the switch, even when a list exists', () => {
    const sid = 'pte-task-list-off';
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }]);

    const output = runPreToolEnforcerWithEnv(bashInput(sid), { OMC_TASK_LIST: '' });

    expect(advisoryOf(output)).toContain('Use parallel execution for independent tasks');
    expect(advisoryOf(output)).not.toMatch(/\[\d+ active, \d+ pending\] /);
  });

  it('stays silent for Bash under OMC_QUIET=1, as before', () => {
    const sid = 'pte-task-list-quiet';
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);

    const output = runPreToolEnforcerWithEnv(bashInput(sid), { ...switchOn(), OMC_QUIET: '1' });

    expect(advisoryOf(output)).toBe('');
  });
});

describe('pre-tool-enforcer observation timeline in the read gate (OMC_READ_GATE_HISTORY)', () => {
  let tempDir: string;
  const HISTORY_ON = { OMC_OBSERVATIONS: '1', OMC_READ_GATE_HISTORY: '1' };
  const HISTORY_OFF = { OMC_OBSERVATIONS: '', OMC_READ_GATE_HISTORY: '' };
  // The hook makes no image copy on a host with an organization policy source (see png-resize.test.ts).
  const { orgPolicyPresent } = createRequire(import.meta.url)('../../scripts/provider/lib/settings.cjs');
  const copyOff = orgPolicyPresent(join(tmpdir(), 'omc-pte-no-config'), { ...process.env, CLAUDE_CODE_MANAGED_SETTINGS_PATH: '', OMC_PROVIDER_MANAGED_SETTINGS_FILE: '' });

  beforeEach(() => {
    tempDir = makeGitTemp('pre-tool-enforcer-read-history-');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeLines(name: string, lines: number, width = 0): string {
    const filePath = join(tempDir, name);
    mkdirSync(dirname(filePath), { recursive: true });
    const pad = width > 0 ? 'x'.repeat(width) : '';
    writeFileSync(filePath, `${Array.from({ length: lines }, (_, i) => `line ${i + 1}${pad}`).join('\n')}\n`);
    return filePath;
  }

  function writeReadBudgetConfig(readBudget: Record<string, unknown>): void {
    writeJson(join(tempDir, '.omc', 'config.json'), { context: { readBudget } });
  }

  // The hook resolves the state root of a git project to <project>/.omc, the root the tests seed.
  function seed(rows: Array<{ title: string; file: string; ts: number }>): number[] {
    const db = openEvents(join(tempDir, '.omc'))!;
    try {
      return rows.map((row) =>
        insertObservation(db, 'seed-session', row.ts, {
          type: 'decision',
          title: row.title,
          narrative: 'narrative',
          files: row.file,
          concepts: 'concept',
        }),
      );
    } finally {
      closeEvents(db);
    }
  }

  function memIdsOf(ids: number[]): string[] {
    const reference = eventsDbPath(join(tempDir, '.omc'));
    return ids.map((id) => memRowId('observation', reference, id));
  }

  function readWith(filePath: string, session: string, env: Record<string, string> = HISTORY_ON) {
    return runPreToolEnforcerWithEnv(
      { tool_name: 'Read', toolInput: { file_path: filePath }, cwd: tempDir, session_id: session },
      env,
    );
  }

  function hookOutputOf(output: Record<string, unknown>): Record<string, unknown> {
    return (output.hookSpecificOutput as Record<string, unknown>) || {};
  }

  it('puts the observations of an oversized file into the warning and the denial', () => {
    writeReadBudgetConfig({ maxLines: 50 });
    const filePath = writeLines('src/big.ts', 400);
    const real = realpathSync(filePath);
    const now = Date.now();
    const ids = seed([
      { title: 'Split the parser', file: real, ts: now + 1000 },
      { title: 'Fixed the lexer crash', file: real, ts: now + 2000 },
      { title: 'Renamed the token type', file: real, ts: now + 3000 },
    ]);
    const memIds = memIdsOf(ids);

    const first = hookOutputOf(readWith(filePath, 'session-hist-warn'));
    expect(first.permissionDecision).toBeUndefined();
    const warning = String(first.additionalContext);
    expect(warning).toContain('[OMC READ BUDGET]');
    expect(warning).toContain('Split the parser');
    expect(warning).toContain('Fixed the lexer crash');
    expect(warning).toContain('Renamed the token type');
    expect(warning.indexOf('Renamed the token type')).toBeLessThan(warning.indexOf('Split the parser'));
    expect(warning).toContain('mem_get ids=[');
    for (const id of memIds) expect(warning).toContain(id);

    const second = hookOutputOf(readWith(filePath, 'session-hist-warn'));
    expect(second.permissionDecision).toBe('deny');
    const denial = String(second.permissionDecisionReason);
    expect(denial).toContain('Renamed the token type');
    expect(denial).toContain('Split the parser');
    for (const id of memIds) expect(denial).toContain(id);
  });

  it('leaves the timeline out once the file changed after its newest observation', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const filePath = writeLines('src/big.ts', 400);
    seed([{ title: 'Split the parser', file: realpathSync(filePath), ts: Date.now() }]);
    const later = new Date(Date.now() + 120_000);
    utimesSync(filePath, later, later);

    const hook = hookOutputOf(readWith(filePath, 'session-hist-stale'));
    expect(hook.permissionDecision).toBe('deny');
    expect(String(hook.permissionDecisionReason)).not.toContain('Split the parser');
    expect(String(hook.permissionDecisionReason)).not.toContain('mem_get');
  });

  it('matches the relative spelling from the project root when the hook runs in a subdirectory', () => {
    const filePath = writeLines('packages/api/src/index.ts', 200, 99);
    seed([
      { title: 'Routed the index', file: 'packages/api/src/index.ts', ts: Date.now() + 1000 },
      { title: 'Other package index', file: 'src/index.ts', ts: Date.now() + 2000 },
    ]);

    const hook = hookOutputOf(
      runPreToolEnforcerWithEnv(
        { tool_name: 'Read', toolInput: { file_path: filePath }, cwd: join(tempDir, 'packages', 'api'), session_id: 'session-hist-subdir' },
        HISTORY_ON,
      ),
    );
    expect(String(hook.additionalContext)).toContain('Routed the index');
    expect(String(hook.additionalContext)).not.toContain('Other package index');
  });

  it('stays silent without the switch', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const filePath = writeLines('src/big.ts', 400);
    seed([{ title: 'Split the parser', file: realpathSync(filePath), ts: Date.now() + 1000 }]);

    const off = hookOutputOf(readWith(filePath, 'session-hist-off', HISTORY_OFF));
    expect(off.permissionDecision).toBe('deny');
    expect(String(off.permissionDecisionReason)).not.toContain('Split the parser');
  });

  it('keeps the timeline out of a targeted read of a file that would get it as context', () => {
    const filePath = writeLines('src/medium.ts', 200, 99);
    seed([{ title: 'Cached the index', file: realpathSync(filePath), ts: Date.now() + 1000 }]);

    // The file is above HISTORY_CONTEXT_MIN_BYTES and below the budget, so only the targeted-range rule keeps the timeline out.
    const targeted = hookOutputOf(
      runPreToolEnforcerWithEnv(
        { tool_name: 'Read', toolInput: { file_path: filePath, offset: 1, limit: 20 }, cwd: tempDir, session_id: 'session-hist-targeted' },
        HISTORY_ON,
      ),
    );
    expect(targeted.permissionDecision).toBeUndefined();
    expect(String(targeted.additionalContext ?? '')).not.toContain('Cached the index');
  });

  it('reads as before when the observation store is missing', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const filePath = writeLines('src/big.ts', 400);

    const hook = hookOutputOf(readWith(filePath, 'session-hist-nostore'));
    expect(hook.permissionDecision).toBe('deny');
    expect(String(hook.permissionDecisionReason)).not.toContain('Observations of this file');
  });

  it('adds the timeline of a smaller file once per session and never to subagent reads', () => {
    const filePath = writeLines('src/medium.ts', 200, 99);
    seed([{ title: 'Cached the index', file: realpathSync(filePath), ts: Date.now() + 1000 }]);

    const first = hookOutputOf(readWith(filePath, 'session-hist-ctx'));
    expect(first.permissionDecision).toBeUndefined();
    expect(String(first.additionalContext)).toContain('Cached the index');

    const second = hookOutputOf(readWith(filePath, 'session-hist-ctx'));
    expect(String(second.additionalContext ?? '')).not.toContain('Cached the index');

    const other = hookOutputOf(readWith(filePath, 'session-hist-ctx-2'));
    expect(String(other.additionalContext)).toContain('Cached the index');

    const subagent = hookOutputOf(
      runPreToolEnforcerWithEnv(
        { tool_name: 'Read', toolInput: { file_path: filePath }, cwd: tempDir, session_id: 'session-hist-sub', agent_id: 'agent-1' },
        HISTORY_ON,
      ),
    );
    expect(String(subagent.additionalContext ?? '')).not.toContain('Cached the index');
  });

  it.skipIf(copyOff)('gives a large PNG its downscaled copy and the timeline in one output (OMC_IMAGE_DOWNSCALE)', () => {
    // Random pixels keep the file above the size that gets a timeline and below the read budget; the longer side is above the downscale bound.
    const filePath = join(tempDir, 'wide.png');
    writeFileSync(filePath, encodePng({ width: 900, height: 8, data: new Uint8Array(randomBytes(900 * 8 * 4)) }));
    seed([{ title: 'Captured the chart', file: realpathSync(filePath), ts: Date.now() + 1000 }]);

    const hook = hookOutputOf(readWith(filePath, 'session-hist-image', {
      ...HISTORY_ON,
      OMC_IMAGE_DOWNSCALE: '1',
      OMC_IMAGE_MAX_PX: '',
      OMC_JEV_COMPACT_PRIVATE_PATHS: '',
      CLAUDE_PROJECT_DIR: '',
      CLAUDE_CODE_MANAGED_SETTINGS_PATH: '',
      OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(tempDir, 'managed-settings.json'),
    }));

    expect(String((hook.updatedInput as { file_path?: string } | undefined)?.file_path)).toMatch(/[\\/]state[\\/]images[\\/][0-9a-f]{12}\.png$/);
    expect(String(hook.additionalContext)).toContain('[OMC IMAGE DOWNSCALE]');
    expect(String(hook.additionalContext)).toContain('Captured the chart');
  });

  it('adds nothing for a file under 8 KB', () => {
    const filePath = writeLines('src/tiny.ts', 20);
    seed([{ title: 'Tiny fix', file: realpathSync(filePath), ts: Date.now() + 1000 }]);

    const hook = hookOutputOf(readWith(filePath, 'session-hist-tiny'));
    expect(String(hook.additionalContext ?? '')).not.toContain('Tiny fix');
  });

  it('puts the timeline next to the skeleton of a large source file', () => {
    writeReadBudgetConfig({ maxLines: 50, mode: 'deny' });
    const filePath = join(tempDir, 'src', 'skeleton.ts');
    mkdirSync(dirname(filePath), { recursive: true });
    const lines: string[] = [];
    for (let f = 1; f <= 40; f++) {
      lines.push(`export function fn${f}(a: number): number {`);
      for (let i = 0; i < 72; i++) lines.push(`  const v${i} = a + ${i};`);
      lines.push('  return a;', '}', '');
    }
    writeFileSync(filePath, `${lines.join('\n')}\n`);
    seed([{ title: 'Split the parser', file: realpathSync(filePath), ts: Date.now() + 1000 }]);

    const hook = hookOutputOf(readWith(filePath, 'session-hist-skel', { ...HISTORY_ON, OMC_READ_SKELETON: '1' }));
    expect(hook.permissionDecision).toBeUndefined();
    expect(hook.updatedInput).toBeDefined();
    expect(String(hook.additionalContext)).toContain('[OMC READ SKELETON]');
    expect(String(hook.additionalContext)).toContain('Split the parser');
  });
});

// A Skill call writes skill-active-state.json only for a skill with protection, and the Stop hook blocks only on that file.
// Retired names keep no state, so their calls must write nothing.
describe('pre-tool-enforcer Skill activation for retired names', () => {
  function stateFilesUnder(dir: string): string[] {
    return readdirSync(dir, { recursive: true, encoding: 'utf-8' }).filter((entry) => entry.endsWith('skill-active-state.json'));
  }

  // Each activation makes a git repository in the temporary directory; afterEach removes them.
  const stubProjects: string[] = [];
  afterEach(() => {
    for (const dir of stubProjects.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function activateSkill(skill: string): string {
    const project = makeGitTemp('pte-skill-stub-');
    stubProjects.push(project);
    runPreToolEnforcer({
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_input: { skill },
      session_id: 'pte-skill-stub',
      cwd: project,
    });
    return project;
  }

  it('control: a skill with medium protection writes the active state the Stop hook reads', () => {
    expect(stateFilesUnder(activateSkill('oh-my-claudecode:plan'))).not.toEqual([]);
  });

  it.each(['ultrawork', 'ultraqa', 'sciomc', 'writer-memory', 'ccg', 'deep-dive', 'learner', 'mcp-setup', 'merge-readiness', 'omc-reference', 'omc-teams'])(
    'retired %s writes no active state',
    (name) => {
      expect(stateFilesUnder(activateSkill(`oh-my-claudecode:${name}`))).toEqual([]);
    },
  );
});
