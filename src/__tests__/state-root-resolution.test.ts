/**
 * Regression tests for issue #2532: centralized OMC_STATE_DIR state-root resolution.
 *
 * Verifies that:
 *   1. Default behavior (no OMC_STATE_DIR) is unchanged — state lives in {dir}/.omc/
 *   2. session-start.mjs reads session state from the custom OMC_STATE_DIR location
 *   3. persistent-mode.mjs (stop hook) reads mode state from the custom OMC_STATE_DIR
 *      location and correctly blocks the stop when an active mode is present there
 *   4. pre-tool-enforcer.mjs (PreToolUse hook) reads team-state and writes
 *      skill-active-state through the centralized OMC_STATE_DIR location
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getOmcRoot, getProjectIdentifier, clearWorktreeCache, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { teamIdentityCwd, teamOmcRoot, teamStateRoot } from '../team/state-paths.js';

const NODE = process.execPath;
const REPO_ROOT = resolve(join(__dirname, '..', '..'));
const SESSION_START = join(REPO_ROOT, 'scripts', 'session-start.mjs');
const HOOK_RUNNER = join(REPO_ROOT, 'scripts', 'run.cjs');
const STOP_HOOK = join(REPO_ROOT, 'scripts', 'persistent-mode.mjs');
const PRE_TOOL_ENFORCER = join(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');

function buildHookEnv(extraEnv: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  // Remove OMC_STATE_DIR from parent env so only extraEnv controls it.
  delete env.OMC_STATE_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  return { ...env, ...extraEnv };
}

/** Run a hook script synchronously and return the parsed JSON output. */
function runHook(
  scriptPath: string,
  input: Record<string, unknown>,
  extraEnv: Record<string, string> = {},
): Record<string, unknown> {
  const raw = execFileSync(NODE, [scriptPath], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: buildHookEnv(extraEnv),
    timeout: 15000,
  }).trim();
  return JSON.parse(raw) as Record<string, unknown>;
}

/** Run a hook script through the installed hook runner path and return parsed JSON output. */
function runHookViaRunner(
  scriptPath: string,
  input: Record<string, unknown>,
  extraEnv: Record<string, string> = {},
): Record<string, unknown> {
  const raw = execFileSync(NODE, [HOOK_RUNNER, scriptPath], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: buildHookEnv(extraEnv),
    timeout: 15000,
  }).trim();
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Compute the centralized .omc root path for a given project dir and state dir.
 * Temporarily sets OMC_STATE_DIR so getOmcRoot() returns the centralized path.
 */
function getCentralizedOmcRoot(projectDir: string, stateDir: string): string {
  const prev = process.env.OMC_STATE_DIR;
  try {
    process.env.OMC_STATE_DIR = stateDir;
    clearWorktreeCache();
    return getOmcRoot(projectDir);
  } finally {
    if (prev === undefined) {
      delete process.env.OMC_STATE_DIR;
    } else {
      process.env.OMC_STATE_DIR = prev;
    }
    clearWorktreeCache();
  }
}

function writeWorkflowTombstone(
  omcRoot: string,
  sessionId: string,
  mode: 'ralph' | 'ultrawork',
): void {
  const sessionDir = join(omcRoot, 'state', 'sessions', sessionId);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, 'skill-active-state.json'),
    JSON.stringify({
      version: 2,
      active_skills: {
        [mode]: {
          skill_name: mode,
          started_at: '2026-04-26T00:00:00.000Z',
          completed_at: new Date().toISOString(),
          session_id: sessionId,
          mode_state_path: `${mode}-state.json`,
          initialized_mode: mode,
          initialized_state_path: join(omcRoot, 'state', `${mode}-state.json`),
          initialized_session_state_path: join(sessionDir, `${mode}-state.json`),
        },
      },
    }, null, 2),
  );
}

describe('OMC_STATE_DIR state-root resolution (issue #2532)', () => {
  let tempDir: string;
  let fakeProject: string;
  let fakeStateDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    tempDir = mkdtempSync(join(tmpdir(), 'omc-state-root-'));
    fakeProject = join(tempDir, 'project');
    fakeStateDir = join(tempDir, 'centralized-state');
    mkdirSync(fakeProject, { recursive: true });
    // Hook probes require valid Git metadata rather than an empty .git dir.
    execFileSync('git', ['init'], { cwd: fakeProject, stdio: 'pipe' });
    mkdirSync(fakeStateDir, { recursive: true });
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    delete process.env.OMC_STATE_DIR;
    clearWorktreeCache();
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // 1. Default state dir (no OMC_STATE_DIR)
  // ────────────────────────────────────────────────────────────────────────────

  it('session-start reads ralph state from default .omc path when OMC_STATE_DIR is not set', () => {
    const sessionId = 'test-session-default';
    const stateDir = join(fakeProject, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'ralph-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        prompt: 'Default-path task',
        iteration: 1,
        max_iterations: 5,
      }),
    );

    const output = runHook(SESSION_START, {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      cwd: fakeProject,
    });

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('[RALPH LOOP RESTORED]');
  });

  it('session-start ignores tombstoned stale ralph restore state after cancel', () => {
    const sessionId = 'test-session-tombstoned-ralph';
    const omcRoot = join(fakeProject, '.omc');
    const stateDir = join(omcRoot, 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'ralph-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        prompt: 'Tombstoned task must not restore',
        iteration: 12,
        max_iterations: 100,
      }),
    );
    writeWorkflowTombstone(omcRoot, sessionId, 'ralph');

    const output = runHook(SESSION_START, {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      cwd: fakeProject,
    });

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toContain('[RALPH LOOP RESTORED]');
    expect(context).not.toContain('Tombstoned task must not restore');
  });

  it('session-start ignores tombstoned stale ultrawork restore state after cancel', () => {
    const sessionId = 'test-session-tombstoned-ultrawork';
    const omcRoot = join(fakeProject, '.omc');
    const stateDir = join(omcRoot, 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'ultrawork-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        started_at: '2026-04-26T00:00:00.000Z',
        original_prompt: 'Tombstoned ultrawork must not restore',
      }),
    );
    writeWorkflowTombstone(omcRoot, sessionId, 'ultrawork');

    const output = runHook(SESSION_START, {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      cwd: fakeProject,
    });

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toContain('[ULTRAWORK MODE RESTORED]');
    expect(context).not.toContain('Tombstoned ultrawork must not restore');
  });

  it('session-start through run.cjs does not clean prior active state without durable abandonment evidence', () => {
    const priorSessionId = 'prior-runner-session';
    const currentSessionId = 'current-runner-session';

    const priorStateDir = join(fakeProject, '.omc', 'state', 'sessions', priorSessionId);
    mkdirSync(priorStateDir, { recursive: true });
    writeFileSync(
      join(priorStateDir, 'ralph-state.json'),
      JSON.stringify({
        active: true,
        session_id: priorSessionId,
        prompt: 'Runner-created prior session state must survive',
        iteration: 1,
        max_iterations: 5,
      }),
    );

    runHookViaRunner(SESSION_START, {
      hook_event_name: 'SessionStart',
      session_id: priorSessionId,
      transcript_path: join(fakeProject, '.claude', 'projects', 'prior.jsonl'),
      source: 'startup',
      model: 'claude-sonnet-4-6',
      cwd: fakeProject,
    });

    const markerPath = join(priorStateDir, 'session-started.json');
    expect(existsSync(markerPath)).toBe(true);
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as Record<string, unknown>;
    expect(marker.session_id).toBe(priorSessionId);
    expect(marker.ppid).toBeUndefined();

    runHookViaRunner(SESSION_START, {
      hook_event_name: 'SessionStart',
      session_id: currentSessionId,
      transcript_path: join(fakeProject, '.claude', 'projects', 'current.jsonl'),
      source: 'startup',
      model: 'claude-sonnet-4-6',
      cwd: fakeProject,
    });

    expect(existsSync(join(priorStateDir, 'ralph-state.json'))).toBe(true);
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(join(fakeProject, '.omc', 'state', 'sessions', currentSessionId, 'session-started.json'))).toBe(true);
  });

  // ────────────────────────────────────────────────────────────────────────────
  // 2. Custom OMC_STATE_DIR — session-start
  // ────────────────────────────────────────────────────────────────────────────

  it('session-start reads ralph state from centralized path when OMC_STATE_DIR is set', () => {
    const sessionId = 'test-session-centralized';
    const centralizedOmcRoot = getCentralizedOmcRoot(fakeProject, fakeStateDir);
    const stateDir = join(centralizedOmcRoot, 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'ralph-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        prompt: 'Centralized-state task',
        iteration: 2,
        max_iterations: 10,
      }),
    );

    const output = runHook(
      SESSION_START,
      { hook_event_name: 'SessionStart', session_id: sessionId, cwd: fakeProject },
      { OMC_STATE_DIR: fakeStateDir },
    );

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('[RALPH LOOP RESTORED]');
    expect(context).toContain('Centralized-state task');
  });

  it('session-start does not restore retired ultrawork state from centralized paths', () => {
    const sessionId = 'test-session-uw-central';
    const centralizedOmcRoot = getCentralizedOmcRoot(fakeProject, fakeStateDir);
    const stateDir = join(centralizedOmcRoot, 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'ultrawork-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        started_at: '2026-01-01T00:00:00.000Z',
        original_prompt: 'Centralized ultrawork task',
      }),
    );

    const output = runHook(
      SESSION_START,
      { hook_event_name: 'SessionStart', session_id: sessionId, cwd: fakeProject },
      { OMC_STATE_DIR: fakeStateDir },
    );

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toContain('[ULTRAWORK MODE RESTORED]');
    expect(context).not.toContain('Centralized ultrawork task');
  });

  it('session-start does NOT restore state when OMC_STATE_DIR is set but state is only in default .omc', () => {
    const sessionId = 'test-session-only-default';
    // Place state ONLY in the default .omc location
    const defaultStateDir = join(fakeProject, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(defaultStateDir, { recursive: true });
    writeFileSync(
      join(defaultStateDir, 'ralph-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        prompt: 'Should not restore from default when OMC_STATE_DIR is set',
        iteration: 1,
        max_iterations: 5,
      }),
    );

    // Run with OMC_STATE_DIR pointing elsewhere — centralized location is empty
    const output = runHook(
      SESSION_START,
      { hook_event_name: 'SessionStart', session_id: sessionId, cwd: fakeProject },
      { OMC_STATE_DIR: fakeStateDir },
    );

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toContain('[RALPH LOOP RESTORED]');
  });

  // ────────────────────────────────────────────────────────────────────────────
  // 3. Custom OMC_STATE_DIR — stop hook (persistent-mode.mjs)
  // ────────────────────────────────────────────────────────────────────────────

  it('stop hook blocks when active ralph state is in default .omc path (baseline)', () => {
    const sessionId = 'test-stop-default';
    const stateDir = join(fakeProject, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'ralph-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        prompt: 'Stop hook baseline task',
        iteration: 1,
        max_iterations: 5,
        started_at: new Date().toISOString(),
        last_checked_at: new Date().toISOString(),
      }),
    );

    const output = runHook(STOP_HOOK, {
      hook_event_name: 'Stop',
      session_id: sessionId,
      cwd: fakeProject,
    });

    expect(output.decision).toBe('block');
    expect(String(output.reason)).toContain('[RALPH LOOP');
  });

  it('stop hook blocks when active ralph state is in centralized OMC_STATE_DIR path', () => {
    const sessionId = 'test-stop-centralized';
    const centralizedOmcRoot = getCentralizedOmcRoot(fakeProject, fakeStateDir);
    const stateDir = join(centralizedOmcRoot, 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'ralph-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        prompt: 'Stop hook centralized task',
        iteration: 1,
        max_iterations: 5,
        started_at: new Date().toISOString(),
        last_checked_at: new Date().toISOString(),
      }),
    );

    // No .omc in fakeProject — active state ONLY in centralized dir
    const output = runHook(
      STOP_HOOK,
      { hook_event_name: 'Stop', session_id: sessionId, cwd: fakeProject },
      { OMC_STATE_DIR: fakeStateDir },
    );

    expect(output.decision).toBe('block');
    expect(String(output.reason)).toContain('[RALPH LOOP');
  });

  it('stop hook does NOT block when OMC_STATE_DIR is set but state is only in default .omc', () => {
    const sessionId = 'test-stop-mismatch';
    // Place active state in default location only
    const defaultStateDir = join(fakeProject, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(defaultStateDir, { recursive: true });
    writeFileSync(
      join(defaultStateDir, 'ralph-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        prompt: 'Should be invisible to centralized hook',
        iteration: 1,
        max_iterations: 5,
      }),
    );

    // Run stop hook with OMC_STATE_DIR — centralized path is empty → no block
    const output = runHook(
      STOP_HOOK,
      { hook_event_name: 'Stop', session_id: sessionId, cwd: fakeProject },
      { OMC_STATE_DIR: fakeStateDir },
    );

    expect(output.decision).not.toBe('block');
  });

  // ────────────────────────────────────────────────────────────────────────────
  // 4. pre-tool-enforcer.mjs (PreToolUse hook) — follow-up to #2532
  //    Scenario: enforcer must read team-state and write skill-active-state
  //    from the same centralized OMC_STATE_DIR location as sibling hooks.
  // ────────────────────────────────────────────────────────────────────────────

  it('pre-tool-enforcer injects [TEAM ROUTING REQUIRED] when team-state lives in default .omc (baseline)', () => {
    const sessionId = 'test-pte-team-default';
    const stateDir = join(fakeProject, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'team-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        team_name: 'alpha',
        current_phase: 'team-exec',
      }),
    );

    const output = runHook(PRE_TOOL_ENFORCER, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Task',
      tool_input: { subagent_type: 'executor', description: 'sample task' },
      session_id: sessionId,
      cwd: fakeProject,
    });

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('[TEAM ROUTING REQUIRED]');
    expect(context).toContain('alpha');
  });

  it('pre-tool-enforcer injects [TEAM ROUTING REQUIRED] when team-state lives in centralized OMC_STATE_DIR', () => {
    const sessionId = 'test-pte-team-central';
    const centralizedOmcRoot = getCentralizedOmcRoot(fakeProject, fakeStateDir);
    const stateDir = join(centralizedOmcRoot, 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'team-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        team_name: 'beta',
        current_phase: 'team-exec',
      }),
    );

    // No .omc in fakeProject — active team-state ONLY in centralized dir
    const output = runHook(
      PRE_TOOL_ENFORCER,
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: { subagent_type: 'executor', description: 'sample task' },
        session_id: sessionId,
        cwd: fakeProject,
      },
      { OMC_STATE_DIR: fakeStateDir },
    );

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('[TEAM ROUTING REQUIRED]');
    expect(context).toContain('beta');
  });

  it('pre-tool-enforcer ignores stale team-state in default .omc when OMC_STATE_DIR is set', () => {
    const sessionId = 'test-pte-team-mismatch';
    // Place active team-state in default location only
    const stateDir = join(fakeProject, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'team-state.json'),
      JSON.stringify({
        active: true,
        session_id: sessionId,
        team_name: 'gamma',
        current_phase: 'team-exec',
      }),
    );

    // Run with OMC_STATE_DIR pointing elsewhere — centralized path is empty → no redirect
    const output = runHook(
      PRE_TOOL_ENFORCER,
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Task',
        tool_input: { subagent_type: 'executor', description: 'sample task' },
        session_id: sessionId,
        cwd: fakeProject,
      },
      { OMC_STATE_DIR: fakeStateDir },
    );

    const context = (output as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toContain('[TEAM ROUTING REQUIRED]');
  });

  it('pre-tool-enforcer writes skill-active-state into the centralized OMC_STATE_DIR path', () => {
    const sessionId = 'test-pte-skill-central';
    const centralizedOmcRoot = getCentralizedOmcRoot(fakeProject, fakeStateDir);

    runHook(
      PRE_TOOL_ENFORCER,
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Skill',
        // `skill` needs a non-'none' protection level. The OMC-prefixed `skill`
        // slash-command maps to 'light' protection, which triggers the write.
        tool_input: { skill: 'oh-my-claudecode:skill' },
        session_id: sessionId,
        cwd: fakeProject,
      },
      { OMC_STATE_DIR: fakeStateDir },
    );

    const centralizedPath = join(
      centralizedOmcRoot,
      'state',
      'sessions',
      sessionId,
      'skill-active-state.json',
    );
    const defaultPath = join(
      fakeProject,
      '.omc',
      'state',
      'sessions',
      sessionId,
      'skill-active-state.json',
    );
    expect(existsSync(centralizedPath)).toBe(true);
    expect(existsSync(defaultPath)).toBe(false);
  });

  it('anchors git-less directories at one stable home state root', () => {
    const fakeHome = join(tempDir, 'home');
    const firstCwd = join(fakeHome, 'workspace', 'first');
    const secondCwd = join(fakeHome, 'workspace', 'second', 'nested');
    mkdirSync(firstCwd, { recursive: true });
    mkdirSync(secondCwd, { recursive: true });

    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousCwd = process.cwd();
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      clearWorktreeCache();
      const expected = join(fakeHome, '.omc');
      process.chdir(firstCwd);
      expect(getOmcRoot()).toBe(expected);
      process.chdir(secondCwd);
      expect(getOmcRoot()).toBe(expected);
      expect(existsSync(join(firstCwd, '.omc'))).toBe(false);
      expect(existsSync(join(secondCwd, '.omc'))).toBe(false);
    } finally {
      process.chdir(previousCwd);
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      clearWorktreeCache();
    }
  });

  it('does not implicitly adopt an existing git-less state root', () => {
    const fakeHome = join(tempDir, 'home');
    const project = join(fakeHome, 'workspace', 'project');
    const nestedCwd = join(project, 'deep', 'path');
    mkdirSync(join(project, '.omc'), { recursive: true });
    mkdirSync(nestedCwd, { recursive: true });

    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousCwd = process.cwd();
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      clearWorktreeCache();
      process.chdir(nestedCwd);
      expect(getOmcRoot()).toBe(join(fakeHome, '.omc'));
    } finally {
      process.chdir(previousCwd);
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      clearWorktreeCache();
    }
  });

  it('does not reuse state roots under protected home directories', () => {
    const fakeHome = join(tempDir, 'home');
    const sensitiveCwd = join(fakeHome, '.ssh', 'nested');
    mkdirSync(join(fakeHome, '.ssh', '.omc'), { recursive: true });
    mkdirSync(sensitiveCwd, { recursive: true });

    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      clearWorktreeCache();
      expect(getOmcRoot(sensitiveCwd)).toBe(join(fakeHome, '.omc'));
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      clearWorktreeCache();
    }
  });

  it('honors an explicit workingDirectory when both directories are git-less', () => {
    const fakeHome = join(tempDir, 'home');
    const currentCwd = join(fakeHome, 'current');
    const requestedCwd = join(currentCwd, 'requested');
    mkdirSync(currentCwd, { recursive: true });
    mkdirSync(requestedCwd, { recursive: true });

    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const originalCwd = process.cwd();
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.chdir(currentCwd);
    try {
      clearWorktreeCache();
      expect(validateWorkingDirectory(requestedCwd)).toBe(realpathSync(requestedCwd));
    } finally {
      process.chdir(originalCwd);
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      clearWorktreeCache();
    }
  });
});

/**
 * Regression tests for issue #4033: the inline state-root fallback in
 * scripts/lib/state-root.mjs classifies "not a git repository" by matching
 * git's English stderr. Without LC_ALL=C on the spawn, a non-English shell makes
 * probeGitRoot() throw instead of returning null, and every caller that awaits
 * it dies silently. state-root.cjs runs no git itself; it delegates to the .mjs.
 *
 * The locale is exercised through a fake `git` on PATH rather than a real
 * system locale, so the test reproduces the failure on any host regardless of
 * which locales happen to be installed.
 */
describe('state-root inline fallback — locale independence (#4033)', () => {
  const STATE_ROOT_MJS = join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs');
  const STATE_ROOT_CJS = join(REPO_ROOT, 'scripts', 'lib', 'state-root.cjs');
  const STATE_ROOT_COPIES = [STATE_ROOT_MJS, STATE_ROOT_CJS];

  let shimDir: string;
  let workDir: string;

  beforeEach(() => {
    shimDir = mkdtempSync(join(tmpdir(), 'omc-4033-shim-'));
    workDir = mkdtempSync(join(tmpdir(), 'omc-4033-work-'));
    // A git that localizes its failure exactly the way real git does: the
    // English message only when the C locale is forced, a translated one
    // otherwise. Exit status 128 in both cases.
    const shim = join(shimDir, 'git');
    writeFileSync(
      shim,
      [
        '#!/bin/sh',
        'if [ "$LC_ALL" = "C" ]; then',
        '  echo "fatal: not a git repository (or any of the parent directories): .git" >&2',
        'else',
        '  echo "fatal: (현재 폴더 또는 상위 폴더 중 일부가) 깃 저장소가 아닙니다: .git" >&2',
        'fi',
        'exit 128',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
  });

  afterEach(() => {
    rmSync(shimDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  it('state-root.mjs forces LC_ALL=C on every git spawn', () => {
    const source = readFileSync(STATE_ROOT_MJS, 'utf-8');
    const spawns = source.match(/execFileSync\('git',/g) ?? [];
    expect(spawns.length).toBeGreaterThan(0);
    // every spawn carries the env; none may be added later without it
    expect((source.match(/env: gitEnv\(\)/g) ?? []).length).toBe(spawns.length);
    expect(source).toContain("LC_ALL: 'C'");
  });

  it('state-root.cjs runs no git itself and answers with the result of state-root.mjs', () => {
    const source = readFileSync(STATE_ROOT_CJS, 'utf-8');
    expect(source).not.toMatch(/child_process|execFileSync|execSync|spawnSync|spawn\(/);
    expect(source).toContain("'state-root.mjs'");
  });

  it.each(STATE_ROOT_COPIES)('%s resolves a non-git dir under a localized git', (copy) => {
    const isCjs = copy.endsWith('.cjs');
    const loader = isCjs
      ? `const { resolveOmcStateRoot } = require(${JSON.stringify(copy)});`
      : `const { resolveOmcStateRoot } = await import(${JSON.stringify(copy)});`;
    // Under the localized shim the whole probe must still classify the
    // directory as non-git and fall back to the home root, not throw.
    const program = isCjs
      ? `${loader}\nresolveOmcStateRoot(${JSON.stringify(workDir)}).then((r) => { console.log(r); }, (e) => { console.error('THREW: ' + e.message); process.exit(3); });`
      : `${loader}\nconst r = await resolveOmcStateRoot(${JSON.stringify(workDir)});\nconsole.log(r);`;

    const out = execFileSync(NODE, [`--input-type=${isCjs ? 'commonjs' : 'module'}`, '-e', program], {
      encoding: 'utf-8',
      env: {
        ...buildHookEnv(),
        PATH: `${shimDir}:${process.env.PATH ?? ''}`,
        HOME: workDir,
        USERPROFILE: workDir,
        LC_ALL: 'ko_KR.UTF-8',
        LANG: 'ko_KR.UTF-8',
        OMC_DISABLE_MULTIREPO: '1',
      },
      timeout: 15000,
    }).trim();

    expect(out).toBe(join(workDir, '.omc'));
  });
});

/**
 * A team started from a subdirectory of a repository belongs to the repository
 * root: its identity and state root equal those of a team started from the root.
 * Linked worktrees and foreign repositories stay separate identities. All repos
 * are real git repositories under a temporary directory.
 */
describe('team state anchored at the repository root', () => {
  const STATE_ROOT_CJS = join(REPO_ROOT, 'scripts', 'lib', 'state-root.cjs');
  let tempDir: string;
  let repo: string;
  let sub: string;
  let linked: string;
  let foreign: string;
  let plain: string;
  let previousStateDir: string | undefined;

  const git = (cwd: string, args: string[]): void => {
    execFileSync('git', args, { cwd, stdio: 'pipe' });
  };

  beforeEach(() => {
    previousStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-team-anchor-')));
    repo = join(tempDir, 'repo');
    sub = join(repo, 'pkg', 'inner');
    linked = join(tempDir, 'linked');
    foreign = join(tempDir, 'foreign');
    plain = join(tempDir, 'plain');
    mkdirSync(sub, { recursive: true });
    mkdirSync(foreign, { recursive: true });
    mkdirSync(plain, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=omc-test', '-c', 'user.email=omc-test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['worktree', 'add', '-q', '-b', 'linked-branch', linked]);
    git(foreign, ['init', '-q']);
    clearWorktreeCache();
  });

  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('gives a subdirectory and the root one identity and one state root', () => {
    expect(teamIdentityCwd(sub)).toBe(realpathSync(repo));
    expect(teamIdentityCwd(sub)).toBe(teamIdentityCwd(repo));
    expect(teamOmcRoot(sub)).toBe(join(realpathSync(repo), '.omc'));
    expect(teamOmcRoot(repo)).toBe(teamOmcRoot(sub));
    expect(teamStateRoot(sub, 'alpha')).toBe(join(realpathSync(repo), '.omc', 'state', 'team', 'alpha'));
    expect(teamStateRoot(repo, 'alpha')).toBe(teamStateRoot(sub, 'alpha'));
  });

  it('keeps linked worktrees, foreign repositories and plain directories as separate identities', () => {
    expect(teamIdentityCwd(linked)).toBe(realpathSync(linked));
    expect(teamIdentityCwd(linked)).not.toBe(teamIdentityCwd(repo));
    expect(teamIdentityCwd(foreign)).toBe(realpathSync(foreign));
    expect(teamIdentityCwd(foreign)).not.toBe(teamIdentityCwd(repo));
    expect(teamIdentityCwd(plain)).toBe(realpathSync(plain));
  });

  it('gives a subdirectory and the root one OMC_STATE_DIR root', () => {
    const stateDir = join(tempDir, 'central');
    process.env.OMC_STATE_DIR = stateDir;
    clearWorktreeCache();
    expect(teamOmcRoot(repo).startsWith(stateDir)).toBe(true);
    expect(teamOmcRoot(sub)).toBe(teamOmcRoot(repo));
  });

  it('state-root.cjs inline fallback resolves a subdirectory, the root and a linked worktree as the TypeScript root does', () => {
    const extraEnv = {};
    const program = `require(${JSON.stringify(STATE_ROOT_CJS)}).resolveOmcStateRoot(process.argv[1]).then((r) => console.log(r), (e) => { console.error(e.message); process.exit(3); });`;
    const run = (dir: string): string => execFileSync(NODE, ['-e', program, dir], {
      encoding: 'utf-8',
      env: { ...buildHookEnv(), HOME: tempDir, USERPROFILE: tempDir, ...extraEnv },
      timeout: 15000,
    }).trim();
    expect(run(sub)).toBe(join(realpathSync(repo), '.omc'));
    expect(run(repo)).toBe(join(realpathSync(repo), '.omc'));
    expect(run(linked)).toBe(join(realpathSync(linked), '.omc'));
  });

  it('state-root.cjs dist branch takes the anchor and getOmcRoot from dist/lib/worktree-paths.js', () => {
    // The fake plugin ships its own dist/lib/worktree-paths.js, so no build is needed. The inline fallback would answer
    // repo/.omc, so the expected value below can only come from the dist branch.
    const plugin = join(tempDir, 'plugin');
    const anchor = join(tempDir, 'dist-anchor');
    mkdirSync(join(plugin, 'dist', 'lib'), { recursive: true });
    // The anchor comes from getWorktreeRoot (no OMC_STATE_DIR) or getGitTopLevel (with it), whichever state-root.mjs reads.
    writeFileSync(join(plugin, 'dist', 'lib', 'worktree-paths.js'), [
      `exports.getWorktreeRoot = () => ${JSON.stringify(anchor)};`,
      `exports.getGitTopLevel = () => ${JSON.stringify(anchor)};`,
      "exports.getOmcRoot = (root) => require('node:path').join(root, 'omc-via-dist');",
      '',
    ].join('\n'));
    const program = `require(${JSON.stringify(STATE_ROOT_CJS)}).resolveOmcStateRoot(process.argv[1]).then((r) => console.log(r), (e) => { console.error(e.message); process.exit(3); });`;
    const out = execFileSync(NODE, ['-e', program, sub], {
      encoding: 'utf-8',
      env: { ...buildHookEnv(), HOME: tempDir, USERPROFILE: tempDir, CLAUDE_PLUGIN_ROOT: plugin },
      timeout: 15000,
    }).trim();
    expect(out).toBe(join(anchor, 'omc-via-dist'));
  });
});

/**
 * A linked worktree without an origin takes the identity of its primary checkout on git before 2.31, which has no
 * --path-format=absolute. The TypeScript resolver and state-root.mjs must name the same centralized state directory.
 */
describe.skipIf(process.platform === 'win32')('linked worktree identity on git without --path-format', () => {
  const STATE_ROOT_MJS = join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs');
  const MJS_PROGRAM = `const { repositoryIdentifierOfRoot } = await import(${JSON.stringify(STATE_ROOT_MJS)});\nconsole.log(repositoryIdentifierOfRoot(process.argv[1]));`;
  const GIT_IDENTITY_ENV = {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@test.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@test.com',
  };
  let tempDir: string;
  let primary: string;
  let linked: string;
  let previousPath: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousPath = process.env.PATH;
    previousStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-old-git-identity-')));
    primary = join(tempDir, 'primary');
    linked = join(tempDir, 'linked');
    mkdirSync(primary, { recursive: true });
    const gitEnv = { ...process.env, ...GIT_IDENTITY_ENV };
    execFileSync('git', ['init', '-q'], { cwd: primary, stdio: 'pipe' });
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: primary, stdio: 'pipe', env: gitEnv });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'linked-branch', linked], { cwd: primary, stdio: 'pipe', env: gitEnv });
    // A git wrapper first on PATH: it echoes --path-format=absolute as an unknown option, as git before 2.31 does, and runs
    // git without that flag. The real git is looked up before PATH changes.
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
    const binDir = join(tempDir, 'old-git-bin');
    mkdirSync(binDir);
    writeFileSync(
      join(binDir, 'git'),
      [
        '#!/bin/sh',
        'left=$#',
        'while [ "$left" -gt 0 ]; do',
        '  arg=$1',
        '  shift',
        '  left=$((left - 1))',
        '  if [ "$arg" = "--path-format=absolute" ]; then',
        '    echo "unknown option: --path-format=absolute"',
        '  else',
        '    set -- "$@" "$arg"',
        '  fi',
        'done',
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`;
    clearWorktreeCache();
  });

  afterEach(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('gives a linked worktree the identity of its primary checkout in TypeScript and in state-root.mjs', () => {
    const expected = getProjectIdentifier(primary);
    expect(getProjectIdentifier(linked)).toBe(expected);
    const identityOf = (dir: string): string => execFileSync(NODE, ['--input-type=module', '-e', MJS_PROGRAM, dir], {
      encoding: 'utf-8',
      env: buildHookEnv(),
      timeout: 15000,
    }).trim();
    expect(identityOf(linked)).toBe(expected);
    expect(identityOf(primary)).toBe(expected);
  });

  it('names one centralized state root for the primary checkout and its linked worktree', () => {
    const env = { ...process.env, OMC_STATE_DIR: join(tempDir, 'central') };
    expect(getOmcRoot(linked, env)).toBe(getOmcRoot(primary, env));
    expect(getOmcRoot(linked, env).startsWith(join(tempDir, 'central'))).toBe(true);
  });
});

/**
 * The project identity of a repository is one value in getProjectIdentifier (src/lib/worktree-paths.ts), in repositoryIdentifierOfRoot
 * (state-root.mjs) and in projectIdentifier (provider-task-log.cjs), for a plain checkout, a linked worktree, a linked worktree whose
 * git directory is reached through a symlink, a symlink to a checkout, a checkout with an origin and a submodule.
 */
describe.skipIf(process.platform === 'win32')('project identity across the TypeScript, state-root.mjs and provider-task-log.cjs resolvers', () => {
  const STATE_ROOT_MJS = join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs');
  const PROVIDER_TASK_LOG = join(REPO_ROOT, 'scripts', 'provider', 'provider-task-log.cjs');
  const MJS_PROGRAM = `const { repositoryIdentifierOfRoot } = await import(${JSON.stringify(STATE_ROOT_MJS)});\nconsole.log(repositoryIdentifierOfRoot(process.argv[1]));`;
  const CJS_PROGRAM = `console.log(require(${JSON.stringify(PROVIDER_TASK_LOG)}).projectIdentifier(process.argv[1], null, process.env, {}));`;
  const GIT_IDENTITY_ENV = {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@test.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@test.com',
  };
  let tempDir: string;

  beforeEach(() => {
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-identity-layouts-')));
    clearWorktreeCache();
  });

  afterEach(() => {
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const git = (args: string[], cwd: string): void => {
    execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, ...GIT_IDENTITY_ENV } });
  };
  const makeRepo = (name: string): string => {
    const repo = join(tempDir, name);
    mkdirSync(repo, { recursive: true });
    git(['init', '-q'], repo);
    git(['commit', '-q', '--allow-empty', '-m', 'init'], repo);
    return repo;
  };
  // The identity of one directory from each resolver: TypeScript, state-root.mjs, provider-task-log.cjs.
  const identityOf = (dir: string): string => {
    const ts = getProjectIdentifier(dir);
    const mjs = execFileSync(NODE, ['--input-type=module', '-e', MJS_PROGRAM, dir], {
      encoding: 'utf-8',
      env: buildHookEnv(),
      timeout: 15000,
    }).trim();
    const cjs = execFileSync(NODE, ['-e', CJS_PROGRAM, dir], {
      encoding: 'utf-8',
      env: buildHookEnv(),
      timeout: 15000,
    }).trim();
    expect(mjs, `state-root.mjs names ${dir}`).toBe(ts);
    expect(cjs, `provider-task-log.cjs names ${dir}`).toBe(ts);
    return ts;
  };

  it('gives a plain checkout one identity in the three resolvers', () => {
    expect(identityOf(makeRepo('primary'))).toMatch(/^primary-[0-9a-f]{16}$/);
  });

  it('gives a checkout with an origin one identity, the hash of the origin URL', () => {
    const primary = makeRepo('primary');
    git(['remote', 'add', 'origin', 'https://example.com/acme/repo.git'], primary);
    const linked = join(tempDir, 'linked');
    git(['worktree', 'add', '-q', '-b', 'linked-branch', linked], primary);
    expect(identityOf(linked)).toBe(identityOf(primary));
  });

  it('gives a linked worktree the identity of its primary checkout', () => {
    const primary = makeRepo('primary');
    const linked = join(tempDir, 'linked');
    git(['worktree', 'add', '-q', '-b', 'linked-branch', linked], primary);
    expect(identityOf(linked)).toBe(identityOf(primary));
  });

  it('gives a linked worktree whose git directory is reached through a symlink the identity of its primary checkout', () => {
    const primary = makeRepo('primary');
    const alias = join(tempDir, 'alias');
    symlinkSync(primary, alias, 'dir');
    const linked = join(tempDir, 'linked');
    git(['worktree', 'add', '-q', '-b', 'linked-branch', linked], primary);
    // The worktree names its git directory through the symlink, as a `.git` file written from a symlinked path does.
    writeFileSync(join(linked, '.git'), `gitdir: ${join(alias, '.git', 'worktrees', 'linked')}\n`);
    expect(identityOf(linked)).toBe(identityOf(primary));
  });

  it('gives a symlink to a checkout the identity of the checkout', () => {
    const primary = makeRepo('primary');
    const alias = join(tempDir, 'alias');
    symlinkSync(primary, alias, 'dir');
    expect(identityOf(alias)).toBe(identityOf(primary));
  });

  it('gives a submodule its own identity, apart from the superproject', () => {
    const library = makeRepo('library');
    const superproject = makeRepo('super');
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'sub'], superproject);
    git(['commit', '-q', '-m', 'add submodule'], superproject);
    const submodule = join(superproject, 'sub');
    expect(identityOf(submodule)).toMatch(/^sub-[0-9a-f]{16}$/);
    expect(identityOf(submodule)).not.toBe(identityOf(superproject));
  });
});

/**
 * OMC_STATE_TMP_ROOTS_SENSITIVE=1 makes subdirectories of /tmp and /private/tmp sensitive for a workspace marker
 * (isSensitiveStateLocation in src/lib/worktree-paths.ts). The hook copy state-root.mjs reads the switch, and state-root.cjs
 * delegates to it, so a hook that runs without a built dist picks the state root the CLI picks.
 */
describe.skipIf(process.platform === 'win32')('state root with OMC_STATE_TMP_ROOTS_SENSITIVE', () => {
  const STATE_ROOT_MJS = join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs');
  const STATE_ROOT_CJS = join(REPO_ROOT, 'scripts', 'lib', 'state-root.cjs');
  const MJS_PROGRAM = `const { resolveOmcStateRoot } = await import(${JSON.stringify(STATE_ROOT_MJS)});\nconsole.log(await resolveOmcStateRoot(process.argv[1]));`;
  const CJS_PROGRAM = `require(${JSON.stringify(STATE_ROOT_CJS)}).resolveOmcStateRoot(process.argv[1]).then((r) => console.log(r), (e) => { console.error(e.message); process.exit(3); });`;
  let tempDir: string;
  let workspace: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousTmpdir: string | undefined;
  let previousSwitch: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousTmpdir = process.env.TMPDIR;
    previousSwitch = process.env.OMC_STATE_TMP_ROOTS_SENSITIVE;
    previousStateDir = process.env.OMC_STATE_DIR;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-tmp-roots-home-')));
    mkdirSync(join(tempDir, 'tmp'), { recursive: true });
    // The workspace lies under /tmp itself, not under the TMPDIR root: only the switch decides whether it is sensitive.
    workspace = realpathSync(mkdtempSync(join('/tmp', 'omc-tmp-roots-ws-')));
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.TMPDIR = join(tempDir, 'tmp');
    delete process.env.OMC_STATE_DIR;
    clearWorktreeCache();
  });

  afterEach(() => {
    const restore = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('HOME', previousHome);
    restore('USERPROFILE', previousUserProfile);
    restore('TMPDIR', previousTmpdir);
    restore('OMC_STATE_TMP_ROOTS_SENSITIVE', previousSwitch);
    restore('OMC_STATE_DIR', previousStateDir);
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  /** The state root of the workspace as the TypeScript resolver, the .mjs hook copy and the .cjs hook copy give it. */
  const resolveAllRoots = (switchValue: string | undefined): { ts: string; mjs: string; cjs: string } => {
    restoreSwitch(switchValue);
    clearWorktreeCache();
    const ts = getOmcRoot(workspace);
    const env = buildHookEnv();
    const mjs = execFileSync(NODE, ['--input-type=module', '-e', MJS_PROGRAM, workspace], { encoding: 'utf-8', env, timeout: 15000 }).trim();
    const cjs = execFileSync(NODE, ['-e', CJS_PROGRAM, workspace], { encoding: 'utf-8', env, timeout: 15000 }).trim();
    return { ts, mjs, cjs };
  };

  const restoreSwitch = (switchValue: string | undefined): void => {
    if (switchValue === undefined) delete process.env.OMC_STATE_TMP_ROOTS_SENSITIVE;
    else process.env.OMC_STATE_TMP_ROOTS_SENSITIVE = switchValue;
  };

  it('without the switch, a workspace under /tmp keeps its own .omc in all three resolvers', () => {
    expect(resolveAllRoots(undefined)).toEqual({
      ts: join(workspace, '.omc'),
      mjs: join(workspace, '.omc'),
      cjs: join(workspace, '.omc'),
    });
  });

  it('with OMC_STATE_TMP_ROOTS_SENSITIVE=1, all three resolvers fall back to the home root', () => {
    expect(resolveAllRoots('1')).toEqual({
      ts: join(tempDir, '.omc'),
      mjs: join(tempDir, '.omc'),
      cjs: join(tempDir, '.omc'),
    });
  });
});

/**
 * The $HOME stop of the workspace walk (findWorkspaceRoot in scripts/lib/state-root.mjs): the walk ends at $HOME before a marker
 * there is read, and $HOME is compared as the canonical resolver compares it, with the case and slash kind ignored on Windows.
 */
describe.skipIf(process.platform === 'win32')('workspace walk stops at $HOME', () => {
  const STATE_ROOT_MJS = join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs');
  const FIND_PROGRAM = `const { findWorkspaceRoot } = await import(${JSON.stringify(STATE_ROOT_MJS)});\nconsole.log(findWorkspaceRoot(process.argv[1]) ?? '');`;
  // The platform is reported as Windows, so the case-folded $HOME comparison runs on this host's filesystem.
  const WINDOWS_FIND_PROGRAM = `Object.defineProperty(process, 'platform', { value: 'win32' });\n${FIND_PROGRAM}`;
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousDisableMultirepo: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousDisableMultirepo = process.env.OMC_DISABLE_MULTIREPO;
    // A caller's disabled walk must not reach the child: every case below expects the walk to run.
    process.env.OMC_DISABLE_MULTIREPO = '1';
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-home-stop-')));
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousDisableMultirepo === undefined) delete process.env.OMC_DISABLE_MULTIREPO;
    else process.env.OMC_DISABLE_MULTIREPO = previousDisableMultirepo;
    rmSync(tempDir, { recursive: true, force: true });
  });

  const findFrom = (program: string, start: string, home: string): string => {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // An inherited OMC_DISABLE_MULTIREPO would turn the walk off and make these assertions test nothing.
    const env = buildHookEnv();
    delete env.OMC_DISABLE_MULTIREPO;
    return execFileSync(NODE, ['--input-type=module', '-e', program, start], {
      encoding: 'utf-8',
      env,
      timeout: 15000,
    }).trim();
  };

  it('keeps a workspace below HOME as the workspace root', () => {
    const home = join(tempDir, 'home');
    const workspace = join(home, 'work');
    const repo = join(workspace, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    expect(findFrom(FIND_PROGRAM, repo, home)).toBe(workspace);
  });

  it('does not take a marker in HOME as an anchor when HOME is spelled in another case on Windows', () => {
    const home = join(tempDir, 'home');
    const repo = join(home, 'code', 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(home, '.omc-workspace'), '{}');
    // Only 'home' exists on disk, so the real path of the HOME spelled 'HOME' is that spelling and only the folded compare can match it.
    expect(findFrom(WINDOWS_FIND_PROGRAM, repo, join(tempDir, 'HOME'))).toBe('');
  });
});

/**
 * The hook and the provider journal name the same .omc root as the TypeScript resolver: the superproject's for a submodule,
 * the centralized root under OMC_STATE_DIR, no anchor from a marker in $HOME, and USERPROFILE as the home directory on Windows.
 */
describe('hook and provider state root', () => {
  const POST_TOOL_VERIFIER = join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs');
  const PROVIDER_TASK_LOG = join(REPO_ROOT, 'scripts', 'provider', 'provider-task-log.cjs');
  let tempDir: string;
  let previousStateDir: string | undefined;

  const git = (cwd: string, args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=omc-test', '-c', 'user.email=omc-test@example.invalid', ...args], { cwd, stdio: 'pipe' });
  };

  const initRepo = (dir: string): void => {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'init']);
  };

  // Writes the skill state that a Skill call finishes under omcRoot, runs the PostToolUse hook on that completion and returns the state file.
  const completeSkill = (omcRoot: string, cwd: string, sessionId: string, env: Record<string, string>): string => {
    const statePath = join(omcRoot, 'state', 'sessions', sessionId, 'skill-active-state.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify({ skill_name: 'plan', active: true }));
    execFileSync(NODE, [POST_TOOL_VERIFIER], {
      input: JSON.stringify({ session_id: sessionId, cwd, tool_name: 'Skill', tool_input: { skill: 'plan' }, tool_response: 'ok' }),
      encoding: 'utf-8',
      env: buildHookEnv({ HOME: tempDir, USERPROFILE: tempDir, CLAUDE_CONFIG_DIR: join(tempDir, '.claude'), ...env }),
      timeout: 15000,
    });
    return statePath;
  };

  beforeEach(() => {
    previousStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-hook-root-')));
  });

  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('a Skill completion in a submodule clears the state in the superproject .omc', () => {
    const source = join(tempDir, 'source');
    const parent = join(tempDir, 'parent');
    initRepo(source);
    initRepo(parent);
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'mysub']);
    const statePath = completeSkill(join(parent, '.omc'), join(parent, 'mysub'), 'hook-submodule', {});
    expect(existsSync(statePath)).toBe(false);
  });

  it('a .omc-workspace marker in HOME does not anchor a repository below HOME', () => {
    const home = join(tempDir, 'home');
    const repo = join(home, 'code', 'repo');
    initRepo(repo);
    writeFileSync(join(home, '.omc-workspace'), '{}');
    const statePath = completeSkill(join(repo, '.omc'), repo, 'hook-home-marker', { HOME: home, USERPROFILE: home });
    expect(existsSync(statePath)).toBe(false);
  });

  it('a Skill completion uses the centralized root when OMC_STATE_DIR is set', () => {
    const repo = join(tempDir, 'repo');
    const central = join(tempDir, 'central');
    initRepo(repo);
    const statePath = completeSkill(getCentralizedOmcRoot(repo, central), repo, 'hook-central', { OMC_STATE_DIR: central });
    expect(existsSync(statePath)).toBe(false);
  });

  describe.skipIf(process.platform === 'win32')('provider task journal', () => {
    const TASK_ID = 'state-root-task';
    const TEAM = 'ptask-state-root';
    const BASE = 'a'.repeat(40);
    const OTHER = 'b'.repeat(40);
    const TIP = 'c'.repeat(40);
    let fixtureDir: string;
    let home: string;
    let userProfile: string;
    let project: string;
    let profilesFile: string;
    let fakeGit: string;
    let windowsPlatform: string;
    let userOmcDir: (homeDir: string) => string;

    beforeAll(async () => {
      // The home .omc of the state-root module the journal mirrors (userOmcDir), loaded by path so the .mjs stays out of the type check.
      const stateRootPath = join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs');
      ({ userOmcDir } = await import(pathToFileURL(stateRootPath).href));
    });

    // The worker branch is at TIP, BASE (the worktree baseCommit) is its ancestor and the merge-base with HEAD is OTHER, so the row's
    // base_sha is BASE when the state root holds worktrees.json and OTHER when it does not.
    const writeWorktrees = (omcRoot: string): void => {
      const file = join(omcRoot, 'state', 'team', TEAM, 'worktrees.json');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify([{ workerName: 'executor', baseCommit: BASE }]));
    };

    // Runs the journal for the task; preload, when given, runs first with process.platform reported as Windows.
    const rowOf = (preload?: string): { base_sha: string | null } => {
      const args = preload ? ['-r', preload, PROVIDER_TASK_LOG, TASK_ID] : [PROVIDER_TASK_LOG, TASK_ID];
      const out = execFileSync(NODE, args, {
        cwd: project,
        encoding: 'utf-8',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          USERPROFILE: userProfile,
          OMC_PROVIDER_PROFILES_FILE: profilesFile,
          OMC_PROVIDER_TASK_GIT_BIN: fakeGit,
        },
        timeout: 30000,
      });
      return JSON.parse(out) as { base_sha: string | null };
    };

    beforeEach(() => {
      fixtureDir = join(tempDir, 'provider');
      home = join(fixtureDir, 'home');
      userProfile = join(fixtureDir, 'user-profile');
      project = join(fixtureDir, 'work', 'project');
      const state = join(fixtureDir, 'state');
      mkdirSync(home, { recursive: true });
      mkdirSync(userProfile, { recursive: true });
      mkdirSync(project, { recursive: true });
      mkdirSync(join(state, 'tasks'), { recursive: true });

      const keyFile = join(fixtureDir, 'fake.key');
      writeFileSync(keyFile, 'FAKE-KEY-0123456789\n', { mode: 0o600 });
      profilesFile = join(fixtureDir, 'providers.json');
      const acme = {
        baseUrl: 'https://llm.acme.example/anthropic',
        apiKey: { file: keyFile },
        shimNames: [],
        stateDir: state,
        models: {
          opus: { id: 'acme-large[1m]' },
          sonnet: { id: 'acme-large[1m]' },
          haiku: { id: 'acme-small[1m]' },
          default: 'sonnet',
        },
        modelIdPrefixes: ['acme-'],
        roles: ['executor'],
        limits: { maxSessions: 6 },
      };
      writeFileSync(profilesFile, JSON.stringify({ defaultProfile: 'acme', profiles: { acme } }));
      writeFileSync(join(state, 'tasks', `${TASK_ID}.json`), JSON.stringify({
        id: TASK_ID,
        team: TEAM,
        start: new Date(Date.now() - 60_000).toISOString(),
        cwd: project,
        verdict: { status: 'success' },
      }));
      writeFileSync(join(state, 'workers.jsonl'), `${JSON.stringify({
        ts: new Date(Date.now() - 60_000).toISOString(),
        point: 'team-worker',
        team: TEAM,
        name: `${TEAM}/executor`,
        session_id: 'state-root-session',
        started_with: { model: 'acme-small[1m]' },
      })}\n`);

      // Answers the git calls of the journal for this fixture only; every other call exits 1, which the journal reads as no data.
      fakeGit = join(fixtureDir, 'fake-git.cjs');
      writeFileSync(fakeGit, [
        `#!${process.execPath}`,
        'const args = process.argv.slice(2);',
        `const BASE = '${BASE}';`,
        `const OTHER = '${OTHER}';`,
        `const TIP = '${TIP}';`,
        'const answer = (text) => { console.log(text); process.exit(0); };',
        "if (args[0] === 'rev-parse' && args.includes('--verify')) {",
        '  const ref = args[args.length - 1];',
        '  if (ref === `${BASE}^{commit}`) answer(BASE);',
        "  if (ref.startsWith('refs/heads/')) answer(TIP);",
        '}',
        "if (args[0] === 'merge-base') {",
        "  if (args[1] === '--is-ancestor') process.exit(0);",
        '  answer(OTHER);',
        '}',
        'process.exit(1);',
      ].join('\n') + '\n', { mode: 0o755 });

      windowsPlatform = join(fixtureDir, 'windows-platform.cjs');
      writeFileSync(windowsPlatform, "Object.defineProperty(process, 'platform', { value: 'win32' });\n");
    });

    it('takes the home of a Windows run from USERPROFILE, not from HOME', () => {
      writeWorktrees(userOmcDir(userProfile));
      expect(rowOf(windowsPlatform).base_sha).toBe(BASE.slice(0, 12));
    });

    it('takes the home of a POSIX run from HOME', () => {
      writeWorktrees(userOmcDir(home));
      expect(rowOf().base_sha).toBe(BASE.slice(0, 12));
    });
  });
});
