/**
 * Tests for post-tool-verifier.mjs failure detection
 * Covers issue #696: false positive "permission denied" from Claude Code temp CWD errors on macOS
 */

import { describe, it, expect } from 'vitest';
import { execFileSync, execSync, spawn } from 'child_process';
import { isAbsolute, join } from 'path';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, cpSync, utimesSync } from 'fs';
import { createHash, randomUUID } from 'crypto';
import { pathToFileURL } from 'url';
import { tmpdir } from 'os';
import process from 'process';
import { detectAnnouncedBackgroundLaunch, detectBashFailure, detectWriteFailure, isBackgroundToolInvocation, isClaudeCodeWriteSuccess, isNonZeroExitWithOutput, summarizeAgentResult } from '../../scripts/post-tool-verifier.mjs';
import { acquireStateFileLockAtPathSync, releaseStateFileLockSync } from '../../scripts/lib/state-lock.mjs';
import { claimAdvisoryMark, sweepSessionAdvisories } from '../../scripts/lib/advisory-marks.mjs';
import { memoryOmcRoot } from '../../scripts/lib/memory-root.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'post-tool-template-'));
const TEMPLATE_HOOK_PATH = join(TEMPLATE_ROOT, 'hooks', 'post-tool-use.mjs');
cpSync(join(process.cwd(), 'scripts', 'lib'), join(TEMPLATE_ROOT, 'hooks', 'lib'), { recursive: true });
cpSync(join(process.cwd(), 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
execFileSync('npx', ['tsx', '-e', `import { provisionStandaloneStateLockBridge } from './src/installer/index.ts'; provisionStandaloneStateLockBridge(${JSON.stringify(process.cwd())}, ${JSON.stringify(join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'))});`], { cwd: process.cwd(), stdio: 'inherit' });
process.on('exit', () => rmSync(TEMPLATE_ROOT, { recursive: true, force: true }));
const SCRIPT_PATH = join(process.cwd(), 'scripts', 'post-tool-verifier.mjs');
const SUBAGENT_TRACKER_PATH = join(process.cwd(), 'scripts', 'subagent-tracker.mjs');
const SUBAGENT_AGENT_TYPE = 'oh-my-claudecode:executor';
const PYTEST_RED_RUN_OUTPUT = [
  'Error: Exit code 1',
  '============================= test session starts ==============================',
  'platform linux -- Python 3.12.0, pytest-8.4.0',
  'collected 1 item',
  '',
  'tests/test_example.py F                                                   [100%]',
  '',
  '=================================== FAILURES ===================================',
  '___________________________________ test_red ___________________________________',
  '',
  '    def test_red():',
  '>       assert 1 == 2',
  'E       assert 1 == 2',
  '',
  'tests/test_example.py:3: AssertionError',
  '=========================== short test summary info ============================',
  'FAILED tests/test_example.py::test_red - assert 1 == 2',
  '============================== 1 failed in 0.12s ==============================',
].join('\n');

function runPostToolVerifier(input, env = {}) {
  return runHookScript(SCRIPT_PATH, input, env);
}

function scopedHookEnvironment(cwd, env) {
  const homeDir = mkdtempSync(join(tmpdir(), 'post-tool-verifier-home-'));
  if (cwd && cwd !== process.cwd() && !existsSync(join(cwd, '.git'))) {
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
  }

  const effectiveHome = env.HOME || homeDir;
  const childEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_QUIET: '0',
    OMC_STATE_DIR: '',
    CLAUDE_PLUGIN_ROOT: '',
    HOME: effectiveHome,
    USERPROFILE: env.USERPROFILE || effectiveHome,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR || join(effectiveHome, '.claude'),
    ...env,
  };

  return {
    childEnv,
    cleanup() {
      rmSync(homeDir, { recursive: true, force: true });
    },
  };
}

function runHookScript(scriptPath, input, env = {}) {
  const cwd = typeof input?.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
  const fixture = scopedHookEnvironment(cwd, env);
  try {
    const stdout = execSync(`node "${scriptPath}"`, {
      cwd,
      input: JSON.stringify(input),
      encoding: 'utf-8',
      timeout: 5000,
      env: fixture.childEnv,
    });
    return JSON.parse(stdout.trim());
  } finally {
    fixture.cleanup();
  }
}

// The SubagentStop hook as the host starts it when the agent stops. Its remember tags come from last_assistant_message.
function runSubagentStop(input, env = {}) {
  const fixture = scopedHookEnvironment(input.cwd, env);
  try {
    execFileSync(process.execPath, [SUBAGENT_TRACKER_PATH, 'stop'], {
      cwd: input.cwd,
      input: JSON.stringify({
        hook_event_name: 'SubagentStop',
        stop_hook_active: false,
        session_id: 'subagent-stop-remember',
        agent_id: 'subagent-stop-remember-agent',
        agent_type: SUBAGENT_AGENT_TYPE,
        ...input,
      }),
      encoding: 'utf-8',
      timeout: 30000,
      env: fixture.childEnv,
    });
  } finally {
    fixture.cleanup();
  }
}

// The same remember tags saved by each path: the stop hook of a subagent, and the template hook of the standalone install.
const REMEMBER_RUNS = {
  stop: { remember: (text, cwd) => runSubagentStop({ cwd, last_assistant_message: text, agent_id: randomUUID() }), source: SUBAGENT_AGENT_TYPE },
  template: {
    remember: (text, cwd) => runHookScript(TEMPLATE_HOOK_PATH, { tool_name: 'Task', tool_input: {}, tool_response: text, cwd }),
    source: 'Task',
  },
};

function withTempDir(fn) {
  const tempDir = mkdtempSync(join(tmpdir(), 'post-tool-verifier-'));
  try {
    return fn(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// A git repository and a separate home directory under one real temp directory, for runs under OMC_MEMORY=1.
async function withRepoAndHome(fn) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'post-tool-verifier-memory-')));
  try {
    const repo = join(base, 'repo');
    const home = join(base, 'home');
    mkdirSync(repo);
    mkdirSync(home);
    return await fn({ repo, home });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// Runs fn with these variables set in this process, then restores them. An undefined value unsets the variable.
async function withProcessEnv(vars, fn) {
  const saved = Object.keys(vars).map((name) => [name, process.env[name]]);
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// The notepad the template hook writes under OMC_MEMORY=1: the file of the memory location of the repository.
async function memoryNotepadOf(repo, home) {
  return withProcessEnv({ HOME: home, USERPROFILE: home }, async () => join(await memoryOmcRoot(repo), 'notepad.md'));
}

function skillStatePath(tempDir, sessionId) {
  return join(tempDir, '.omc', 'state', 'sessions', sessionId, 'skill-active-state.json');
}

function legacySkillStatePath(tempDir) {
  return join(tempDir, '.omc', 'state', 'skill-active-state.json');
}

function ralplanStatePath(tempDir, sessionId) {
  return join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralplan-state.json');
}

function writeSkillStateFixtures(tempDir, sessionId, skillName = 'plan') {
  mkdirSync(join(tempDir, '.omc', 'state', 'sessions', sessionId), { recursive: true });
  writeFileSync(
    skillStatePath(tempDir, sessionId),
    JSON.stringify({
      active: true,
      skill_name: skillName,
      session_id: sessionId,
      started_at: '2026-04-01T00:00:00.000Z',
      last_checked_at: '2026-04-01T00:00:00.000Z',
      reinforcement_count: 0,
      max_reinforcements: 5,
      stale_ttl_ms: 900000,
    }),
  );
  mkdirSync(join(tempDir, '.omc', 'state'), { recursive: true });
  writeFileSync(
    legacySkillStatePath(tempDir),
    JSON.stringify({
      active: true,
      skill_name: skillName,
    }),
  );
}

function writeRalplanStateFixture(tempDir, sessionId, overrides = {}) {
  mkdirSync(join(tempDir, '.omc', 'state', 'sessions', sessionId), { recursive: true });
  writeFileSync(
    ralplanStatePath(tempDir, sessionId),
    JSON.stringify({
      active: true,
      session_id: sessionId,
      current_phase: 'ralplan',
      started_at: '2026-04-01T00:00:00.000Z',
      ...overrides,
    }),
  );
}

describe('PostToolUse reminders and statistics: delegation notes, session without id, busy stats lock', () => {
  const contextOf = (output) => output.hookSpecificOutput?.additionalContext ?? '';
  const callHook = (tempDir, input) => runPostToolVerifier(
    { cwd: tempDir, ...input },
    { HOME: tempDir, USERPROFILE: tempDir, CLAUDE_CONFIG_DIR: join(tempDir, '.claude') },
  );
  const statsPathOf = (tempDir) => join(tempDir, '.claude', '.session-stats.json');

  it.each(['Agent', 'Task'])('names the many delegated tasks after a %s call', (toolName) => {
    withTempDir((tempDir) => {
      const texts = Array.from({ length: 6 }, (_, index) => contextOf(callHook(tempDir, {
        session_id: 'session-many-delegated',
        tool_name: toolName,
        tool_input: { subagent_type: 'explore', description: `task ${index}`, prompt: 'p' },
        tool_response: 'Agent completed: no issues found.',
      })));
      expect(texts.filter((text) => text.includes('Multiple tasks delegated'))).toHaveLength(1);
    });
  });

  it.each(['TaskCreate', 'TaskUpdate'])('does not name many delegated tasks after %s calls', (toolName) => {
    withTempDir((tempDir) => {
      const texts = Array.from({ length: 7 }, (_, index) => contextOf(callHook(tempDir, {
        session_id: 'session-task-list',
        tool_name: toolName,
        tool_input: { subject: `item ${index}`, description: 'd' },
        tool_response: { content: [{ type: 'text', text: `Task #${index} saved` }] },
      })));
      expect(texts.some((text) => text.includes('Multiple tasks delegated'))).toBe(false);
    });
  });

  it('shows the once-per-session reminder to each session that has no session id', () => {
    withTempDir((tempDir) => {
      const edit = () => contextOf(callHook(tempDir, {
        tool_name: 'Edit',
        tool_input: { file_path: join(tempDir, 'a.ts'), old_string: 'a', new_string: 'b' },
        tool_response: 'The file has been updated successfully.',
      }));
      expect(edit()).toContain('Code modified');
      expect(edit()).toContain('Code modified');
    });
  });

  it('shows the reminder once while another process holds the statistics lock, because the marks need no lock', () => {
    withTempDir((tempDir) => {
      mkdirSync(join(tempDir, '.claude'), { recursive: true });
      const lock = acquireStateFileLockAtPathSync(`${statsPathOf(tempDir)}.lock`, 50, true);
      expect(lock).toBeTruthy();
      const edit = () => callHook(tempDir, {
        session_id: 'session-busy-lock',
        tool_name: 'Edit',
        tool_input: { file_path: join(tempDir, 'a.ts'), old_string: 'a', new_string: 'b' },
        tool_response: 'The file has been updated successfully.',
      });
      let first;
      let second;
      try {
        first = edit();
        second = edit();
      } finally {
        releaseStateFileLockSync(lock);
      }
      expect(first.continue).toBe(true);
      expect(contextOf(first)).toContain('Code modified');
      expect(contextOf(second)).not.toContain('Code modified');
      const saved = JSON.parse(readFileSync(statsPathOf(tempDir), 'utf8'));
      expect(saved.sessions['session-busy-lock'].total_calls).toBe(2);
    });
  });
});

describe('session statistics keyed by payload ids (plain keys)', () => {
  const IDS = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
  // Runs one hook process per tool name, so the later calls read the statistics the earlier ones wrote.
  const recordCalls = (tempDir, sessionId, tools, extraEnv = {}) => {
    const configDir = join(tempDir, '.claude');
    mkdirSync(configDir, { recursive: true });
    const env = { HOME: tempDir, USERPROFILE: tempDir, CLAUDE_CONFIG_DIR: configDir, ...extraEnv };
    for (const toolName of tools) {
      runPostToolVerifier(
        { session_id: sessionId, cwd: tempDir, tool_name: toolName, tool_input: { file_path: join(tempDir, 'README.md') }, tool_response: 'ok' },
        env,
      );
    }
    return JSON.parse(readFileSync(join(configDir, '.session-stats.json'), 'utf8'));
  };

  it.each(IDS)('counts the calls of session %s and of its tools, read back from the file', (sessionId) => {
    withTempDir((tempDir) => {
      const tools = ['Read', '__proto__', 'Read', 'constructor', 'toString', 'hasOwnProperty'];
      const saved = recordCalls(tempDir, sessionId, tools);
      expect(Object.keys(saved.sessions)).toEqual([sessionId]);
      const session = saved.sessions[sessionId];
      expect(session.total_calls).toBe(6);
      expect(session.last_tool).toBe('hasOwnProperty');
      expect(Object.keys(session.tool_counts).sort()).toEqual(['Read', '__proto__', 'constructor', 'toString', 'hasOwnProperty'].sort());
      expect(session.tool_counts.Read).toBe(2);
      expect(session.tool_counts['__proto__']).toBe(1);
      expect(session.tool_counts.constructor).toBe(1);
      expect(session.tool_counts.toString).toBe(1);
      expect(session.tool_counts.hasOwnProperty).toBe(1);
    });
  });

  it.each(IDS)('counts a first call named __proto__ in a new session %s', (sessionId) => {
    withTempDir((tempDir) => {
      const saved = recordCalls(tempDir, sessionId, ['__proto__', 'Read']);
      const session = saved.sessions[sessionId];
      expect(session.total_calls).toBe(2);
      expect(session.tool_counts['__proto__']).toBe(1);
      expect(session.tool_counts.Read).toBe(1);
    });
  });

  it('records the project root (cwd of the hook payload) with the statistics of each session with OMC_TOOLPRUNE=propose', () => {
    withTempDir((tempDir) => {
      const saved = recordCalls(tempDir, 'session-in-project', ['Read'], { OMC_TOOLPRUNE: 'propose' });
      expect(saved.sessions['session-in-project']).toMatchObject({ project: tempDir, total_calls: 1 });
    });
  });

  it('keeps the project of a session whose later calls ran in a subdirectory after a cd (OMC_TOOLPRUNE=propose)', () => {
    withTempDir((tempDir) => {
      const configDir = join(tempDir, '.claude');
      mkdirSync(join(tempDir, 'src'), { recursive: true });
      const env = { HOME: tempDir, USERPROFILE: tempDir, CLAUDE_CONFIG_DIR: configDir, OMC_TOOLPRUNE: 'propose', CLAUDE_PROJECT_DIR: '' };
      const call = (cwd) => runPostToolVerifier({ session_id: 'session-moved', cwd, tool_name: 'Read', tool_input: { file_path: join(tempDir, 'README.md') }, tool_response: 'ok' }, env);
      call(tempDir);
      call(join(tempDir, 'src'));
      const saved = JSON.parse(readFileSync(join(configDir, '.session-stats.json'), 'utf8'));
      expect(saved.sessions['session-moved']).toMatchObject({ project: tempDir, total_calls: 2 });
    });
  });

  it('takes the project from CLAUDE_PROJECT_DIR when the hook runs in a subdirectory (OMC_TOOLPRUNE=propose)', () => {
    withTempDir((tempDir) => {
      const configDir = join(tempDir, '.claude');
      const sub = join(tempDir, 'src');
      mkdirSync(sub, { recursive: true });
      const env = { HOME: tempDir, USERPROFILE: tempDir, CLAUDE_CONFIG_DIR: configDir, OMC_TOOLPRUNE: 'propose', CLAUDE_PROJECT_DIR: tempDir };
      runPostToolVerifier({ session_id: 'session-sub-first', cwd: sub, tool_name: 'Read', tool_input: { file_path: join(tempDir, 'README.md') }, tool_response: 'ok' }, env);
      const saved = JSON.parse(readFileSync(join(configDir, '.session-stats.json'), 'utf8'));
      expect(saved.sessions['session-sub-first']).toMatchObject({ project: tempDir, total_calls: 1 });
    });
  });

  it('records the project root with the statistics of each session with OMC_TOOLPRUNE=apply too', () => {
    withTempDir((tempDir) => {
      const saved = recordCalls(tempDir, 'session-apply', ['Read'], { OMC_TOOLPRUNE: 'apply' });
      expect(saved.sessions['session-apply']).toMatchObject({ project: tempDir, total_calls: 1 });
    });
  });

  it.each(['off', 'garbage'])('writes no project path into the statistics with OMC_TOOLPRUNE=%s', (mode) => {
    withTempDir((tempDir) => {
      const saved = recordCalls(tempDir, `session-mode-${mode}`, ['Read'], { OMC_TOOLPRUNE: mode });
      expect(saved.sessions[`session-mode-${mode}`]).toMatchObject({ total_calls: 1 });
      expect(saved.sessions[`session-mode-${mode}`]).not.toHaveProperty('project');
    });
  });

  it('writes no project path into the statistics with OMC_TOOLPRUNE unset, whatever the runner exports', () => {
    withTempDir((tempDir) => {
      // An empty value replaces an inherited OMC_TOOLPRUNE in the child process, so the case does not depend on the runner's environment.
      const saved = recordCalls(tempDir, 'session-no-project', ['Read'], { OMC_TOOLPRUNE: '' });
      expect(saved.sessions['session-no-project']).toMatchObject({ total_calls: 1 });
      expect(saved.sessions['session-no-project']).not.toHaveProperty('project');
    });
  });

  it('starts a session whose entry in the file is not an object afresh, and keeps the other entries as they are', () => {
    withTempDir((tempDir) => {
      const configDir = join(tempDir, '.claude');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, '.session-stats.json'), JSON.stringify({ sessions: { broken: null, other: 7 } }));
      const saved = recordCalls(tempDir, 'broken', ['Read', 'Read']);
      expect(saved.sessions.broken).toMatchObject({ total_calls: 2, last_tool: 'Read', tool_counts: { Read: 2 } });
      expect(typeof saved.sessions.broken.started_at).toBe('number');
      expect(saved.sessions.other).toBe(7);
    });
  });
});

describe('session statistics retention', () => {
  it('keeps the current session while pruning accumulated historical sessions', () => {
    withTempDir((tempDir) => {
      const configDir = join(tempDir, '.claude');
      const statePath = join(configDir, '.session-stats.json');
      mkdirSync(configDir, { recursive: true });
      const sessions = Object.fromEntries(
        Array.from({ length: 150 }, (_, index) => [
          `historical-${index}`,
          {
            tool_counts: { Read: 1 },
            last_tool: 'Read',
            total_calls: 1,
            started_at: index + 1,
            updated_at: index + 1,
          },
        ]),
      );
      writeFileSync(statePath, JSON.stringify({ sessions }));

      runPostToolVerifier(
        {
          session_id: 'current-session',
          cwd: tempDir,
          tool_name: 'Read',
          tool_input: { file_path: join(tempDir, 'README.md') },
          tool_response: 'ok',
        },
        {
          HOME: tempDir,
          USERPROFILE: tempDir,
          CLAUDE_CONFIG_DIR: configDir,
        },
      );

      const retained = JSON.parse(readFileSync(statePath, 'utf8')).sessions;
      expect(Object.keys(retained)).toHaveLength(100);
      expect(retained['current-session'].tool_counts.Read).toBe(1);
      expect(retained['historical-149']).toBeDefined();
      expect(retained['historical-0']).toBeUndefined();
    });
  });

  it.each([
    { DISABLE_OMC: 'true', OMC_SKIP_HOOKS: '' },
    { DISABLE_OMC: '', OMC_SKIP_HOOKS: 'post-tool-use' },
  ])('does not rewrite statistics when disabled by %j', (env) => {
    withTempDir((tempDir) => {
      const configDir = join(tempDir, '.claude');
      const statePath = join(configDir, '.session-stats.json');
      mkdirSync(configDir, { recursive: true });
      const original = JSON.stringify({
        sessions: {
          existing: { tool_counts: { Read: 7 }, total_calls: 7, started_at: 1, updated_at: 2 },
        },
      });
      writeFileSync(statePath, original);

      expect(runPostToolVerifier(
        {
          session_id: 'current-session',
          cwd: tempDir,
          tool_name: 'Read',
          tool_input: { file_path: join(tempDir, 'README.md') },
          tool_response: 'ok',
        },
        {
          HOME: tempDir,
          USERPROFILE: tempDir,
          CLAUDE_CONFIG_DIR: configDir,
          ...env,
        },
      )).toEqual({ continue: true });
      expect(readFileSync(statePath, 'utf8')).toBe(original);
    });
  });

  it('does not initialize the state directory when disabled', () => {
    withTempDir((tempDir) => {
      const configDir = join(tempDir, 'missing-config');

      expect(runPostToolVerifier(
        { session_id: 'disabled-session', cwd: tempDir, tool_name: 'Read' },
        { CLAUDE_CONFIG_DIR: configDir, DISABLE_OMC: 'true' },
      )).toEqual({ continue: true });
      expect(existsSync(configDir)).toBe(false);
    });
  });
});

describe('detectBashFailure', () => {
  describe('Claude Code temp CWD false positives (issue #696)', () => {
    it('should not flag macOS temp CWD permission error as a failure', () => {
      const output = 'zsh:1: permission denied: /var/folders/xx/yyyyyyy/T/claude-abc123def-cwd';
      expect(detectBashFailure(output)).toBe(false);
    });

    it('should not flag temp CWD error with different session id', () => {
      const output = 'zsh:1: permission denied: /var/folders/ab/cdefgh/T/claude-xyz789-cwd';
      expect(detectBashFailure(output)).toBe(false);
    });

    it('should not flag temp CWD error with different zsh line numbers', () => {
      const output = 'zsh:42: permission denied: /var/folders/ab/cdefgh/T/claude-abc000-cwd';
      expect(detectBashFailure(output)).toBe(false);
    });

    it('should not flag output that contains only a temp CWD error line', () => {
      const output = [
        'some normal output',
        'zsh:1: permission denied: /var/folders/xx/yyyyy/T/claude-abc123-cwd',
        'more normal output',
      ].join('\n');
      expect(detectBashFailure(output)).toBe(false);
    });

    it('should still flag real permission denied errors not matching the temp CWD pattern', () => {
      const output = 'bash: /etc/shadow: permission denied';
      expect(detectBashFailure(output)).toBe(true);
    });

    it('should flag real permission denied even when temp CWD noise is also present', () => {
      const output = [
        'zsh:1: permission denied: /var/folders/xx/yyyyy/T/claude-abc123-cwd',
        'rm: /protected/file: permission denied',
      ].join('\n');
      expect(detectBashFailure(output)).toBe(true);
    });
  });

  describe('real error detection', () => {
    it('should detect "error:" pattern', () => {
      expect(detectBashFailure('error: file not found')).toBe(true);
    });

    it('should detect "failed" pattern when it is a failure summary line', () => {
      expect(detectBashFailure('Build failed')).toBe(true);
    });

    it('should detect "command not found"', () => {
      expect(detectBashFailure('zsh: command not found: foo')).toBe(true);
    });

    it('should detect Claude exit code failures', () => {
      expect(detectBashFailure('Error: Exit code 1')).toBe(true);
    });

    it('should detect textual exit code failures', () => {
      expect(detectBashFailure('exit code: 1')).toBe(true);
    });

    it('should detect "fatal:" pattern', () => {
      expect(detectBashFailure('fatal: not a git repository')).toBe(true);
    });

    it('should not flag successful pytest output containing failure words', () => {
      const output = [
        'tests/test_render.py::TestRender::test_ffmpeg_failure_raises PASSED',
        'tests/test_render.py::TestRender::test_qa_failure_propagates PASSED',
        '80 passed in 0.24s',
      ].join('\n');
      expect(detectBashFailure(output)).toBe(false);
    });

    it('should not flag successful grep output containing "Command failed" text', () => {
      const output = 'scripts/post-tool-verifier.mjs:683:        message = \'Command failed. Please investigate the error and fix before continuing.\'';
      expect(detectBashFailure(output)).toBe(false);
    });

    it('should not flag pytest red-phase output as a bash tool failure', () => {
      expect(detectBashFailure(PYTEST_RED_RUN_OUTPUT)).toBe(false);
    });

    it('should not flag successful output when the word "error" appears mid-line', () => {
      const output = [
        'frame=   15 fps=0.0 q=-0.0 size=       0kB time=00:00:00.50 bitrate=   0.8kbits/s speed=5.6x',
        'codec-side-data: some harmless error metric label',
        'video:4kB audio:0kB subtitle:0kB other streams:0kB global headers:0kB muxing overhead: 0.000000%',
      ].join('\n');
      expect(detectBashFailure(output)).toBe(false);
    });

    it('should return false for clean output', () => {
      expect(detectBashFailure('All tests passed')).toBe(false);
    });

    it('should ignore quoted error field string literals', () => {
      expect(detectBashFailure(`return { rateLimits: fallbackData, error: 'network', stale: true };`)).toBe(false);
    });

    it('should ignore severity metadata lines', () => {
      expect(detectBashFailure(`"severity": "error"`)).toBe(false);
    });

    it('should ignore quoted field names inside inert object literals', () => {
      expect(detectBashFailure(`{ "error": "rate limit", "severity": "warning" }`)).toBe(false);
    });

    it('should ignore zero-error summaries', () => {
      expect(detectBashFailure('totalErrors: 0, totalWarnings: 3')).toBe(false);
    });

    it('should still detect real stack traces and command failures', () => {
      const output = [
        'Error: build failed',
        '    at runBuild (/workspace/scripts/build.mjs:12:7)',
      ].join('\n');
      expect(detectBashFailure(output)).toBe(true);
    });

    it('should return false for empty output', () => {
      expect(detectBashFailure('')).toBe(false);
    });
  });
});

describe('isNonZeroExitWithOutput (issue #960)', () => {
  describe('should return true for non-zero exit with valid stdout', () => {
    it('gh pr checks with pending checks (exit code 8)', () => {
      const output = [
        'Error: Exit code 8',
        'Lint & Type Check  pass  47s  https://example.com/1',
        'Test               pending 0  https://example.com/2',
      ].join('\n');
      expect(isNonZeroExitWithOutput(output)).toBe(true);
    });

    it('generic non-zero exit with clean output', () => {
      const output = 'Error: Exit code 2\nSome valid output here';
      expect(isNonZeroExitWithOutput(output)).toBe(true);
    });

    it('exit code with multi-line valid output', () => {
      const output = [
        'Error: Exit code 1',
        'line 1: something',
        'line 2: something else',
        'line 3: all good',
      ].join('\n');
      expect(isNonZeroExitWithOutput(output)).toBe(true);
    });
  });

  describe('should return false for real failures', () => {
    it('exit code with error content in stdout', () => {
      const output = [
        'Error: Exit code 1',
        'FAIL src/test.js',
        'Test failed: expected 1 to equal 2',
      ].join('\n');
      expect(isNonZeroExitWithOutput(output)).toBe(false);
    });

    it('exit code with fatal error in stdout', () => {
      const output = 'Error: Exit code 128\nfatal: not a git repository';
      expect(isNonZeroExitWithOutput(output)).toBe(false);
    });

    it('exit code with permission denied in stdout', () => {
      const output = 'Error: Exit code 1\npermission denied: /etc/shadow';
      expect(isNonZeroExitWithOutput(output)).toBe(false);
    });

    it('exit code with "cannot" in stdout', () => {
      const output = 'Error: Exit code 1\ncannot find module "foo"';
      expect(isNonZeroExitWithOutput(output)).toBe(false);
    });
  });

  describe('should return false for non-matching cases', () => {
    it('exit code only, no stdout content', () => {
      expect(isNonZeroExitWithOutput('Error: Exit code 1')).toBe(false);
    });

    it('exit code with only whitespace after', () => {
      expect(isNonZeroExitWithOutput('Error: Exit code 1\n   \n  ')).toBe(false);
    });

    it('no exit code prefix at all', () => {
      expect(isNonZeroExitWithOutput('some normal output')).toBe(false);
    });

    it('keeps valid stdout classification when remaining lines are only non-actionable error metadata', () => {
      const output = [
        'Error: Exit code 8',
        '"severity": "error"',
        'totalErrors: 0',
      ].join('\n');
      expect(isNonZeroExitWithOutput(output)).toBe(false);
    });

    it('keeps quoted inert literals from being treated as real failure content', () => {
      const output = [
        'Error: Exit code 8',
        `return { error: 'network', totalErrors: 0 };`,
      ].join('\n');
      expect(isNonZeroExitWithOutput(output)).toBe(false);
    });

    it('empty string', () => {
      expect(isNonZeroExitWithOutput('')).toBe(false);
    });

    it('null/undefined', () => {
      expect(isNonZeroExitWithOutput(null)).toBe(false);
      expect(isNonZeroExitWithOutput(undefined)).toBe(false);
    });
  });
});

describe('isClaudeCodeWriteSuccess', () => {
  it('detects canonical edit success output', () => {
    expect(isClaudeCodeWriteSuccess('The file /tmp/doc.md has been updated successfully.')).toBe(true);
  });

  it('detects canonical write success output with location suffix', () => {
    expect(isClaudeCodeWriteSuccess('File created successfully at: /tmp/doc.md')).toBe(true);
  });

  it('detects file-state confirmation output', () => {
    expect(isClaudeCodeWriteSuccess('The file state is current in your context window.')).toBe(true);
  });

  it('ignores arbitrary markdown diagnostic prose without a success marker', () => {
    const content = [
      '## Example',
      '',
      '$ ls graphify-out',
      'No such file or directory',
    ].join('\n');
    expect(isClaudeCodeWriteSuccess(content)).toBe(false);
  });
});

describe('detectWriteFailure', () => {
  describe('Claude Code temp CWD false positives (issue #696)', () => {
    it('should not flag macOS temp CWD permission error as a write failure', () => {
      const output = 'zsh:1: permission denied: /var/folders/xx/yyyyyyy/T/claude-abc123def-cwd';
      expect(detectWriteFailure(output)).toBe(false);
    });

    it('should not flag temp CWD error alongside successful write output', () => {
      const output = [
        'zsh:1: permission denied: /var/folders/xx/yyyyy/T/claude-abc123-cwd',
        'File written successfully.',
      ].join('\n');
      expect(detectWriteFailure(output)).toBe(false);
    });

    it('should still flag real permission denied on write operations', () => {
      const output = 'Write failed: permission denied on /etc/hosts';
      expect(detectWriteFailure(output)).toBe(true);
    });
  });

  describe('real write failure detection', () => {
    it('should detect "error:" in output', () => {
      expect(detectWriteFailure('error: file not found')).toBe(true);
      expect(detectWriteFailure('Error: ENOENT')).toBe(true);
    });

    it('should detect "failed to" in output', () => {
      expect(detectWriteFailure('failed to write file')).toBe(true);
      expect(detectWriteFailure('Failed to create directory')).toBe(true);
    });

    it('should detect "write failed" in output', () => {
      expect(detectWriteFailure('write failed for /tmp/foo')).toBe(true);
    });

    it('should detect "operation failed" in output', () => {
      expect(detectWriteFailure('Operation failed')).toBe(true);
    });

    it('should detect "read-only" in output', () => {
      expect(detectWriteFailure('filesystem is read-only')).toBe(true);
    });

    it('should detect "no such file" in output', () => {
      expect(detectWriteFailure('no such file or directory')).toBe(true);
    });

    it('should detect "directory not found" in output', () => {
      expect(detectWriteFailure('Directory not found')).toBe(true);
    });

    it('should return false for clean output', () => {
      expect(detectWriteFailure('File written successfully')).toBe(false);
    });

    it('should still report diagnostic-looking markdown as a raw failure signal without a tool success guard', () => {
      const content = [
        '## Example',
        '',
        '$ ls graphify-out',
        'No such file or directory',
      ].join('\n');
      expect(detectWriteFailure(content)).toBe(true);
    });
  });

  describe('false positive prevention (issue #1005)', () => {
    it('should not flag file content containing error-handling code', () => {
      expect(detectWriteFailure('const [error, setError] = useState(null)')).toBe(false);
      expect(detectWriteFailure('} catch (err) { console.error(err) }')).toBe(false);
      expect(detectWriteFailure('<div className="error-banner">{error}</div>')).toBe(false);
      expect(detectWriteFailure('export class ApiError extends Error {}')).toBe(false);
    });

    it('should not flag file content containing "failed" in identifiers or i18n keys', () => {
      expect(detectWriteFailure('t.auth.failedOidc')).toBe(false);
      expect(detectWriteFailure('const loginFailed = true')).toBe(false);
      expect(detectWriteFailure('expect(result).toBe("failed")')).toBe(false);
      expect(detectWriteFailure('assertLoginFailed(response)')).toBe(false);
    });

    it('should not flag file content containing "not found" without "directory" prefix', () => {
      expect(detectWriteFailure('// User not found in database')).toBe(false);
      expect(detectWriteFailure('message: "Resource not found"')).toBe(false);
      expect(detectWriteFailure('<NotFound />')).toBe(false);
    });

    it('should not flag typical React/JSX error handling patterns', () => {
      const jsxContent = `
        const [error, setError] = useState<string | null>(null);
        if (error) return <ErrorBanner message={error} />;
        try { await login(); } catch (e) { setError(e.message); }
      `;
      expect(detectWriteFailure(jsxContent)).toBe(false);
    });

    it('should not flag test assertion code', () => {
      const testContent = `
        it('should handle errors', () => {
          expect(handleError).toThrow();
          expect(result.error).toBeNull();
          expect(status).not.toBe('failed');
        });
      `;
      expect(detectWriteFailure(testContent)).toBe(false);
    });

    it('should not flag inline error-like assertion strings inside edited tests', () => {
      expect(detectWriteFailure('expect(output).toContain("error: boom")')).toBe(false);
      expect(detectWriteFailure('await expect(run()).rejects.toThrow("Error: missing fixture")')).toBe(false);
    });

    it('should still detect real tool-level errors alongside code content', () => {
      expect(detectWriteFailure('error: EACCES writing to /etc/hosts')).toBe(true);
      expect(detectWriteFailure('failed to write file: permission denied')).toBe(true);
      expect(detectWriteFailure('no such file or directory: /missing/path')).toBe(true);
    });
  });
});

describe('agent output summarization / truncation (issue #1373)', () => {
  it('summarizes multi-line agent output into concise single-line context', () => {
    const output = [
      'Completed worker step A',
      '',
      'Updated src/foo.ts',
      'Updated src/bar.ts',
      'Tests: 12 passed',
    ].join('\n');

    const summary = summarizeAgentResult(output, 80);
    expect(summary).toContain('Completed worker step A');
    expect(summary).toContain('Updated src/foo.ts');
    expect(summary.length).toBeLessThanOrEqual(80);
  });

  it('adds truncation guidance for oversized TaskOutput responses', () => {
    const huge = `ok:${'x'.repeat(5000)}`;
    const out = runPostToolVerifier(
      {
        tool_name: 'TaskOutput',
        tool_response: huge,
        session_id: 's-1373',
        cwd: process.cwd(),
      },
      {
        OMC_AGENT_OUTPUT_ANALYSIS_LIMIT: '300',
        OMC_AGENT_OUTPUT_SUMMARY_LIMIT: '90',
      },
    );

    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput?.additionalContext).toContain('TaskOutput summary:');
    expect(out.hookSpecificOutput?.additionalContext).toContain('TaskOutput clipped');
    expect(out).not.toHaveProperty('suppressOutput');
  });

  it.each(['abc', '300junk', '1.5', '1e2', '0', '-1', ' 300 ', '01'])(
    'falls back to safe defaults for malformed agent output limits (%s)',
    malformedLimit => {
      const output = `important-result:${'x'.repeat(320)}`;
      const out = runPostToolVerifier(
        {
          tool_name: 'TaskOutput',
          tool_response: output,
          session_id: 'malformed-agent-output-limit',
          cwd: process.cwd(),
        },
        {
          OMC_AGENT_OUTPUT_ANALYSIS_LIMIT: malformedLimit,
          OMC_AGENT_OUTPUT_SUMMARY_LIMIT: malformedLimit,
        },
      );

      expect(out.hookSpecificOutput?.additionalContext).toContain(
        `TaskOutput summary: ${output}`,
      );
      expect(out.hookSpecificOutput?.additionalContext).not.toContain('TaskOutput clipped');
      expect(out.hookSpecificOutput?.additionalContext).not.toContain('[truncated]');
    },
  );
});

describe('agent completion summary with a running agent without agent_type', () => {
  it('keeps the Completed and Failed parts when a running agent has no agent_type', () => {
    withTempDir((tempDir) => {
      mkdirSync(join(tempDir, '.omc', 'state'), { recursive: true });
      writeFileSync(
        join(tempDir, '.omc', 'state', 'subagent-tracking.json'),
        JSON.stringify({
          agents: [
            { agent_id: 'agent-without-type', status: 'running' },
            { agent_id: 'agent-with-type', agent_type: 'oh-my-claudecode:executor', status: 'running' },
          ],
          total_completed: 2,
          total_failed: 1,
        }),
      );

      const out = runPostToolVerifier({
        tool_name: 'Task',
        tool_input: {},
        tool_response: 'ok',
        session_id: 'agent-type-missing',
        cwd: tempDir,
      });

      const context = out.hookSpecificOutput?.additionalContext ?? '';
      expect(context).toContain('Running: 2 [unknown, executor]');
      expect(context).toContain('Completed: 2');
      expect(context).toContain('Failed: 1');
    });
  });
});

describe('post-tool hook regression coverage (issue #2615)', () => {
  it('prefers canonical edit success output over embedded markdown diagnostics', () => {
    const out = runPostToolVerifier({
      tool_name: 'Edit',
      tool_response: [
        'The file /tmp/doc.md has been updated successfully.',
        '',
        '## Example',
        '',
        '$ ls graphify-out',
        'No such file or directory',
      ].join('\n'),
      session_id: 'issue-2792-edit',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Code modified.');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Edit operation failed');
  });

  it('prefers exact Claude Code edit success output over embedded diagnostics', () => {
    const out = runPostToolVerifier({
      tool_name: 'Edit',
      tool_response: [
        'The file has been updated successfully.',
        '',
        'diagnostic fixture: Error: failed to write',
        'No such file or directory',
      ].join('\n'),
      session_id: 'issue-2876-exact-edit-success',
      cwd: process.cwd(),
    });

    expect(isClaudeCodeWriteSuccess('The file has been updated successfully.')).toBe(true);
    expect(out.hookSpecificOutput?.additionalContext).toContain('Code modified.');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Edit operation failed');
  });

  it('keeps exact edit failure text classified as an Edit failure', () => {
    const out = runPostToolVerifier({
      tool_name: 'Edit',
      tool_response: 'Error: failed to edit file',
      session_id: 'issue-2876-edit-failure',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Edit operation failed');
  });

  it('prefers canonical write success output over serialized tool output with diagnostics', () => {
    const out = runPostToolVerifier({
      tool_name: 'Write',
      tool_response: [
        'File created successfully at: /tmp/doc.md',
        '{"stdout":"No such file or directory","exitCode":1}',
      ].join('\n'),
      session_id: 'issue-2792-write',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('File written.');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Write operation failed');
  });

  it('does not treat inline error-like strings in Edit output as an edit failure', () => {
    const out = runPostToolVerifier({
      tool_name: 'Edit',
      tool_response: 'expect(output).toContain("error: boom")',
      session_id: 'issue-2615-edit',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Code modified.');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Edit operation failed');
  });

  it('does not treat pytest red runs as bash tool failures during TDD workflows', () => {
    const out = runPostToolVerifier({
      tool_name: 'Bash',
      tool_response: PYTEST_RED_RUN_OUTPUT,
      session_id: 'issue-2615-bash',
      cwd: process.cwd(),
    });

    expect(out).toEqual({ continue: true });
  });
});

describe('post-tool hook structured Write/Edit envelopes (issue #2840)', () => {
  it('trusts real Edit success envelopes before scanning embedded source fields', () => {
    const out = runPostToolVerifier({
      tool_name: 'Edit',
      tool_response: {
        filePath: '/tmp/issue-2840-edit.ts',
        oldString: 'throw new Error("old fixture")',
        newString: 'expect(output).toContain("error: boom")',
        originalFile: 'error: fixture prose\nfailed to write fixture',
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['-throw new Error("old fixture")', '+expect(output).toContain("error: boom")'],
          },
        ],
      },
      session_id: 'issue-2840-edit-envelope',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Code modified.');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Edit operation failed');
  });

  it.each(['create', 'update'])('trusts real Write %s success envelopes before scanning content', type => {
    const out = runPostToolVerifier({
      tool_name: 'Write',
      tool_response: {
        type,
        filePath: `/tmp/issue-2840-${type}.ts`,
        content: 'const message = "error: fixture only";\n// failed to write appears in content',
      },
      session_id: `issue-2840-write-${type}-envelope`,
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('File written.');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Write operation failed');
  });

  it('trusts Write success envelopes with payload JSON containing error and failure keys', () => {
    const out = runPostToolVerifier({
      tool_name: 'Write',
      tool_response: {
        type: 'create',
        filePath: '/tmp/issue-2841-write-payload.ts',
        content: {
          error: 'payload fixture key, not tool status',
          failure: 'payload fixture key, not tool status',
          nested: {
            failedReason: 'payload fixture key, not tool status',
          },
        },
      },
      session_id: 'issue-2841-write-payload-keys-success',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('File written.');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Write operation failed');
  });

  it('trusts Edit success envelopes with payload fields containing error and failure keys', () => {
    const out = runPostToolVerifier({
      tool_name: 'Edit',
      tool_response: {
        filePath: '/tmp/issue-2841-edit-payload.ts',
        oldString: '{"error":"old payload fixture","failure":"old payload fixture"}',
        newString: '{"error":"new payload fixture","failure":"new payload fixture"}',
        originalFile: '{"error":"original payload fixture","failure":"original payload fixture"}',
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: [
              { error: '-payload fixture key, not tool status' },
              { failure: '+payload fixture key, not tool status' },
            ],
          },
        ],
      },
      session_id: 'issue-2841-edit-payload-keys-success',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Code modified.');
    expect(out.hookSpecificOutput?.additionalContext).not.toContain('Edit operation failed');
  });

  it.each(['message', 'output', 'stdout', 'stderr'])(
    'does not trust Write-shaped envelopes with %s failure status text',
    field => {
      const out = runPostToolVerifier({
        tool_name: 'Write',
        tool_response: {
          type: 'create',
          filePath: `/tmp/issue-2841-write-${field}.ts`,
          [field]: 'error: failed to write',
          content: { error: 'payload key remains ignored' },
        },
        session_id: `issue-2841-write-${field}-status-failure`,
        cwd: process.cwd(),
      });

      expect(out.hookSpecificOutput?.additionalContext).toContain('Write operation failed');
    },
  );

  it.each(['message', 'output', 'stdout', 'stderr'])(
    'does not trust Edit-shaped envelopes with %s failure status text',
    field => {
      const out = runPostToolVerifier({
        tool_name: 'Edit',
        tool_response: {
          filePath: `/tmp/issue-2841-edit-${field}.ts`,
          [field]: 'error: failed to edit',
          oldString: '{"error":"payload fixture"}',
          newString: '{"failure":"payload fixture"}',
          originalFile: '{"error":"payload fixture","failure":"payload fixture"}',
          structuredPatch: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: [
                { error: '-payload fixture key, not tool status' },
                { failure: '+payload fixture key, not tool status' },
              ],
            },
          ],
        },
        session_id: `issue-2841-edit-${field}-status-failure`,
        cwd: process.cwd(),
      });

      expect(out.hookSpecificOutput?.additionalContext).toContain('Edit operation failed');
    },
  );

  it('does not trust Write-shaped envelopes with explicit failure fields', () => {
    const out = runPostToolVerifier({
      tool_name: 'Write',
      tool_response: {
        type: 'create',
        filePath: '/tmp/issue-2841-write.ts',
        error: 'failed to write',
        content: 'File content that would otherwise be valid.',
      },
      session_id: 'issue-2841-write-envelope-error',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Write operation failed');
  });

  it('does not trust nested Write-shaped envelopes with explicit failure fields', () => {
    const out = runPostToolVerifier({
      tool_name: 'Write',
      tool_response: {
        result: {
          type: 'update',
          filePath: '/tmp/issue-2841-nested-write.ts',
          failure: 'operation failed',
          content: 'File content that would otherwise be valid.',
        },
      },
      session_id: 'issue-2841-nested-write-envelope-failure',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Write operation failed');
  });

  it('does not trust Edit-shaped envelopes with explicit error fields', () => {
    const out = runPostToolVerifier({
      tool_name: 'Edit',
      tool_response: {
        filePath: '/tmp/issue-2841-edit.ts',
        error: 'failed to edit',
        oldString: 'const before = true;',
        newString: 'const after = true;',
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['-const before = true;', '+const after = true;'],
          },
        ],
      },
      session_id: 'issue-2841-edit-envelope-error',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Edit operation failed');
  });

  it('does not trust nested Edit-shaped envelopes with explicit failure fields', () => {
    const out = runPostToolVerifier({
      tool_name: 'Edit',
      tool_response: {
        data: {
          filePath: '/tmp/issue-2841-nested-edit.ts',
          failure: 'operation failed',
          oldString: 'const before = true;',
          newString: 'const after = true;',
          structuredPatch: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: ['-const before = true;', '+const after = true;'],
            },
          ],
        },
      },
      session_id: 'issue-2841-nested-edit-envelope-failure',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Edit operation failed');
  });

  it('keeps plain string Write failure detection unchanged', () => {
    const out = runPostToolVerifier({
      tool_name: 'Write',
      tool_response: 'error: failed to write file',
      session_id: 'issue-2840-string-write-failure',
      cwd: process.cwd(),
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Write operation failed');
  });
});

describe('a refused edit_file call does not count as an edit for discipline', () => {
  const EDIT_FILE = 'mcp__plugin_oh-my-claudecode_t__edit_file';
  const EDIT_INPUT = '[src/a.ts#QX]\n+ export const b = 2;\n';
  // The discipline counts the hook wrote under the temp home; an empty object when the hook wrote none.
  const disciplineCounts = (home) => {
    const found = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const child = join(dir, entry.name);
        if (entry.isDirectory()) walk(child);
        else if (entry.name === 'discipline.json') found.push(child);
      }
    };
    walk(home);
    return found.length === 0 ? {} : JSON.parse(readFileSync(found[0], 'utf8'));
  };
  const runEditFile = (home, toolResponse) => runPostToolVerifier(
    { tool_name: EDIT_FILE, tool_input: { input: EDIT_INPUT }, tool_response: toolResponse, session_id: 'edit-file-refused-count', cwd: home },
    { HOME: home, USERPROFILE: home, OMC_DISCIPLINE: '1' },
  );

  it('a refused edit_file call leaves the edit count alone, and an accepted one counts', () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'post-tool-verifier-edit-file-')));
    try {
      runEditFile(home, { content: [{ type: 'text', text: 'path: src/a.ts: the text does not match' }], isError: true });
      expect(disciplineCounts(home).lastEditSeq).toBeUndefined();
      runEditFile(home, { content: [{ type: 'text', text: '[src/a.ts#QX]\nfirstChangedLine: 1' }] });
      expect(disciplineCounts(home).lastEditSeq).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('OMC_QUIET hook message suppression (issue #1646)', () => {
  it('suppresses routine success/advice messages at OMC_QUIET=1 while keeping failures', () => {
    const edit = runPostToolVerifier(
      {
        tool_name: 'Edit',
        tool_response: 'File updated successfully',
        session_id: 'quiet-1',
        cwd: process.cwd(),
      },
      { OMC_QUIET: '1' },
    );

    expect(edit).toEqual({ continue: true });

    const grep = runPostToolVerifier(
      {
        tool_name: 'Grep',
        tool_response: '0',
        session_id: 'quiet-1',
        cwd: process.cwd(),
      },
      { OMC_QUIET: '1' },
    );

    expect(grep).toEqual({ continue: true });

    const writeFailure = runPostToolVerifier(
      {
        tool_name: 'Write',
        tool_response: 'Write failed: permission denied on /etc/hosts',
        session_id: 'quiet-1',
        cwd: process.cwd(),
      },
      { OMC_QUIET: '1' },
    );

    expect(writeFailure.hookSpecificOutput?.additionalContext)
      .toContain('Write operation failed');
  });

  it('keeps important warnings at OMC_QUIET=2 but suppresses routine task summaries', () => {
    const nonZero = runPostToolVerifier(
      {
        tool_name: 'Bash',
        tool_response: 'Error: Exit code 8\nLint pass\nTest pending',
        session_id: 'quiet-2',
        cwd: process.cwd(),
      },
      { OMC_QUIET: '2' },
    );

    expect(nonZero.hookSpecificOutput?.additionalContext)
      .toContain('produced valid output');

    const taskSummary = withTempDir((tempDir) => {
      mkdirSync(join(tempDir, '.omc', 'state'), { recursive: true });
      writeFileSync(
        join(tempDir, '.omc', 'state', 'subagent-tracking.json'),
        JSON.stringify({
          agents: [{ status: 'running', agent_type: 'oh-my-claudecode:executor' }],
          total_completed: 1,
          total_failed: 0,
        }),
      );

      return runPostToolVerifier(
        {
          tool_name: 'TaskOutput',
          tool_response: 'Completed worker step A\nUpdated src/foo.ts\nTests: 12 passed',
          session_id: 'quiet-2',
          cwd: tempDir,
        },
        { OMC_QUIET: '2' },
      );
    });

    expect(taskSummary).toEqual({ continue: true });
  });
});

describe('Skill active state cleanup on PostToolUse (issue #2103)', () => {
  it('clears session and legacy skill-active-state files for Skill completion in post-tool-verifier', () => {
    withTempDir((tempDir) => {
      const sessionId = 'skill-clear-script';
      writeSkillStateFixtures(tempDir, sessionId, 'plan');

      const out = runPostToolVerifier({
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:plan' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: tempDir,
      });

      expect(out).toEqual({ continue: true });
      expect(existsSync(skillStatePath(tempDir, sessionId))).toBe(false);
      expect(existsSync(legacySkillStatePath(tempDir))).toBe(false);
    });
  });

  it('does not clear parent-owned skill-active-state for nested child Skill completion in post-tool-verifier', () => {
    withTempDir((tempDir) => {
      const sessionId = 'skill-nested-script';
      writeSkillStateFixtures(tempDir, sessionId, 'omc-setup');

      const out = runPostToolVerifier({
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:mcp-setup' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: tempDir,
      });

      expect(out).toEqual({ continue: true });
      expect(existsSync(skillStatePath(tempDir, sessionId))).toBe(true);
      expect(existsSync(legacySkillStatePath(tempDir))).toBe(true);
    });
  });

  it('clears session and legacy skill-active-state files for the template post-tool hook path', () => {
    withTempDir((tempDir) => {
      const sessionId = 'skill-clear-template';
      writeSkillStateFixtures(tempDir, sessionId, 'plan');

      const out = runHookScript(TEMPLATE_HOOK_PATH, {
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:plan' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: tempDir,
      });

      expect(out).toEqual({ continue: true, suppressOutput: true });
      expect(existsSync(skillStatePath(tempDir, sessionId))).toBe(false);
      expect(existsSync(legacySkillStatePath(tempDir))).toBe(false);
    });
  });

  it('activates only ralph state for the template post-tool hook path', () => {
    withTempDir((tempDir) => {
      const sessionId = 'ralph-template-no-ultrawork';
      // Redirect HOME so the template hook's shared-home global fallback write
      // (~/.omc/state/ralph-state.json) lands in the sandbox instead of the
      // real home. Leaving it in the real home leaks active ralph state into
      // other suites (e.g. cancel-integration's broad-clear location count).
      const homeDir = join(tempDir, 'home');
      mkdirSync(homeDir, { recursive: true });
      const out = runHookScript(TEMPLATE_HOOK_PATH, {
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:ralph' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: tempDir,
      }, { HOME: homeDir });

      expect(out).toEqual({ continue: true, suppressOutput: true });
      const stateDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
      expect(existsSync(join(stateDir, 'ralph-state.json'))).toBe(true);
      expect(existsSync(join(stateDir, 'ultrawork-state.json'))).toBe(false);
    });
  });

  it('deactivates ralplan state when the ralplan skill completes in post-tool-verifier', () => {
    withTempDir((tempDir) => {
      const sessionId = 'ralplan-complete-script';
      writeRalplanStateFixture(tempDir, sessionId);

      const out = runPostToolVerifier({
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:ralplan' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: tempDir,
      });

      expect(out).toEqual({ continue: true });

      const state = JSON.parse(readFileSync(ralplanStatePath(tempDir, sessionId), 'utf-8'));
      expect(state.active).toBe(false);
      expect(state.current_phase).toBe('complete');
      expect(state.deactivated_reason).toBe('skill_completed');
      expect(typeof state.completed_at).toBe('string');
    });
  });

  it('deactivates ralplan state when the consensus plan alias completes in the template hook path', () => {
    withTempDir((tempDir) => {
      const sessionId = 'ralplan-complete-template';
      writeRalplanStateFixture(tempDir, sessionId);

      const out = runHookScript(TEMPLATE_HOOK_PATH, {
        tool_name: 'Skill',
        tool_input: {
          skill: 'oh-my-claudecode:plan',
          args: '--consensus issue #2368',
        },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: tempDir,
      });

      expect(out).toEqual({ continue: true, suppressOutput: true });

      const state = JSON.parse(readFileSync(ralplanStatePath(tempDir, sessionId), 'utf-8'));
      expect(state.active).toBe(false);
      expect(state.current_phase).toBe('complete');
      expect(state.deactivated_reason).toBe('skill_completed');
      expect(typeof state.completed_at).toBe('string');
    });
  });

  it('clears skill-active-state when deep-interview Skill completes', () => {
    withTempDir((tempDir) => {
      const sessionId = 'deep-interview-complete-01';
      writeSkillStateFixtures(tempDir, sessionId, 'deep-interview');

      const out = runPostToolVerifier({
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:deep-interview' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: tempDir,
      });

      expect(out).toEqual({ continue: true });
      expect(existsSync(skillStatePath(tempDir, sessionId))).toBe(false);
      expect(existsSync(legacySkillStatePath(tempDir))).toBe(false);
    });
  });

  it('clears skill-active-state when self-improve Skill completes', () => {
    withTempDir((tempDir) => {
      const sessionId = 'self-improve-complete-01';
      writeSkillStateFixtures(tempDir, sessionId, 'self-improve');

      const out = runPostToolVerifier({
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:self-improve' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: tempDir,
      });

      expect(out).toEqual({ continue: true });
      expect(existsSync(skillStatePath(tempDir, sessionId))).toBe(false);
      expect(existsSync(legacySkillStatePath(tempDir))).toBe(false);
    });
  });
});

describe('skill and ralplan state live in the state root of the project', () => {
  it('clears the skill state and deactivates the ralplan state under OMC_STATE_DIR', async () => {
    await withRepoAndHome(async ({ repo, home }) => {
      const stateDir = join(home, 'omc-state');
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      const omcRoot = await withProcessEnv({ OMC_STATE_DIR: stateDir, CLAUDE_PLUGIN_ROOT: '' }, () => resolveOmcStateRoot(repo));
      expect(omcRoot.startsWith(stateDir)).toBe(true);

      const sessionId = 'skill-state-dir-ralplan';
      const sessionDir = join(omcRoot, 'state', 'sessions', sessionId);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'skill-active-state.json'), JSON.stringify({ active: true, skill_name: 'ralplan', session_id: sessionId }));
      writeFileSync(join(sessionDir, 'ralplan-state.json'), JSON.stringify({ active: true, session_id: sessionId, current_phase: 'ralplan' }));

      runPostToolVerifier({
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:ralplan' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: repo,
      }, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), OMC_STATE_DIR: stateDir });

      expect(existsSync(join(sessionDir, 'skill-active-state.json'))).toBe(false);
      const ralplan = JSON.parse(readFileSync(join(sessionDir, 'ralplan-state.json'), 'utf-8'));
      expect(ralplan.active).toBe(false);
      expect(ralplan.current_phase).toBe('complete');
    });
  });

  it('clears the skill state in the repository .omc when a workspace marker sits in HOME', async () => {
    await withRepoAndHome(async ({ repo, home }) => {
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      writeFileSync(join(home, '.omc-workspace'), '{}');
      const sessionId = 'skill-home-marker';
      writeSkillStateFixtures(repo, sessionId, 'deep-interview');

      runPostToolVerifier({
        tool_name: 'Skill',
        tool_input: { skill: 'oh-my-claudecode:deep-interview' },
        tool_response: { ok: true },
        session_id: sessionId,
        cwd: repo,
      }, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude') });

      expect(existsSync(skillStatePath(repo, sessionId))).toBe(false);
      expect(existsSync(legacySkillStatePath(repo))).toBe(false);
    });
  });
});

describe('background operation detection (issue #3578)', () => {
  const TRIGGER_WORDS = ['started', 'running', 'background', 'async', 'task_id', 'spawned'];

  describe('isBackgroundToolInvocation', () => {
    it('is true only when run_in_background is exactly true', () => {
      expect(isBackgroundToolInvocation({ run_in_background: true })).toBe(true);
      expect(isBackgroundToolInvocation({ run_in_background: false })).toBe(false);
      expect(isBackgroundToolInvocation({ run_in_background: 'true' })).toBe(false);
      expect(isBackgroundToolInvocation({ command: 'echo running' })).toBe(false);
    });

    it('fails safe on malformed or missing tool_input', () => {
      expect(isBackgroundToolInvocation(undefined)).toBe(false);
      expect(isBackgroundToolInvocation(null)).toBe(false);
      expect(isBackgroundToolInvocation('run_in_background')).toBe(false);
      expect(isBackgroundToolInvocation([{ run_in_background: true }])).toBe(false);
      expect(isBackgroundToolInvocation(42)).toBe(false);
    });
  });

  describe('detectAnnouncedBackgroundLaunch', () => {
    it('matches the harness announcement only at the start of output', () => {
      expect(detectAnnouncedBackgroundLaunch('Async agent launched successfully\nagentId: a8de3dd')).toBe(true);
      expect(detectAnnouncedBackgroundLaunch('  Background task launched\n')).toBe(true);
      expect(detectAnnouncedBackgroundLaunch('Background task resumed')).toBe(true);
    });

    it('does not match the phrase quoted elsewhere in the output', () => {
      expect(
        detectAnnouncedBackgroundLaunch('Report: the parser checks for Async agent launched strings.'),
      ).toBe(false);
    });

    it('is case-sensitive by design', () => {
      expect(detectAnnouncedBackgroundLaunch('async agent launched successfully')).toBe(false);
    });

    it('fails safe on non-string output', () => {
      expect(detectAnnouncedBackgroundLaunch(undefined)).toBe(false);
      expect(detectAnnouncedBackgroundLaunch(null)).toBe(false);
      expect(detectAnnouncedBackgroundLaunch({ text: 'Async agent launched' })).toBe(false);
    });
  });

  describe('foreground Bash never reports a background operation', () => {
    for (const word of TRIGGER_WORDS) {
      it(`does not fire when foreground output contains "${word}"`, () => {
        const out = runPostToolVerifier({
          tool_name: 'Bash',
          tool_input: { command: 'echo demo' },
          tool_response: `the service is ${word} normally`,
          session_id: `bg-fp-${word}`,
        });

        expect(out).toEqual({ continue: true });
      });
    }

    it('does not fire when foreground output contains every trigger word at once', () => {
      const out = runPostToolVerifier({
        tool_name: 'Bash',
        tool_input: { command: 'cat notes.txt' },
        tool_response: TRIGGER_WORDS.join(' '),
        session_id: 'bg-fp-all',
      });

      expect(out).toEqual({ continue: true });
    });

    it('does not fire for the reported repro payload', () => {
      const out = runPostToolVerifier({
        tool_name: 'Bash',
        tool_input: { command: 'echo "the service is running"' },
        tool_response: 'the service is running',
        session_id: 'bg-fp-repro',
      });

      expect(out).toEqual({ continue: true });
    });
  });

  describe('genuine background invocations still fire', () => {
    it('fires for Bash with run_in_background=true', () => {
      const out = runPostToolVerifier({
        tool_name: 'Bash',
        tool_input: { command: 'sleep 100', run_in_background: true },
        tool_response: 'ok',
        session_id: 'bg-real-bash',
      });

      expect(out.hookSpecificOutput.additionalContext).toContain('Background operation detected');
    });

    it('fires for Task with run_in_background=true', () => {
      const out = runPostToolVerifier({
        tool_name: 'Task',
        tool_input: { description: 'explore', run_in_background: true },
        tool_response: 'ok',
        session_id: 'bg-real-task',
      });

      expect(out.hookSpecificOutput.additionalContext).toContain('Background task launched');
      // TaskOutput was removed in CC 2.1.277; the advice must not name it.
      expect(out.hookSpecificOutput.additionalContext).not.toContain('TaskOutput');
    });

    it('fires for a Task output leading with the launch announcement', () => {
      const out = runPostToolVerifier({
        tool_name: 'Task',
        tool_input: { description: 'explore' },
        tool_response: 'Async agent launched successfully\nagentId: a8de3dd',
        session_id: 'bg-real-announce',
      });

      expect(out.hookSpecificOutput.additionalContext).toContain('Background task launched');
    });

    it('does not fire for a foreground Task result that merely quotes the announcement', () => {
      const out = runPostToolVerifier({
        tool_name: 'Task',
        tool_input: { description: 'investigate' },
        tool_response: 'Investigation report: the parser matches "Async agent launched" text.',
        session_id: 'bg-fg-task-quote',
      });

      expect(out).toEqual({ continue: true });
    });
  });

  describe('malformed tool_input fails safely', () => {
    for (const [label, toolInput] of [
      ['missing', undefined],
      ['null', null],
      ['string', 'run_in_background=true'],
      ['array', [{ run_in_background: true }]],
    ]) {
      it(`does not fire and still continues for ${label} tool_input`, () => {
        const payload = {
          tool_name: 'Bash',
          tool_response: TRIGGER_WORDS.join(' '),
          session_id: `bg-malformed-${label}`,
        };
        if (toolInput !== undefined) payload.tool_input = toolInput;

        const out = runPostToolVerifier(payload);

        expect(out).toEqual({ continue: true });
      });
    }
  });
});

describe('headings inside <remember> notes in the template hook', () => {
  it('a regular <remember> tag from the template hook is framed as untrusted agent output', () => {
    withTempDir((tempDir) => {
      execFileSync(process.execPath, [TEMPLATE_HOOK_PATH], {
        input: JSON.stringify({
          hook_event_name: 'PostToolUse',
          session_id: 'template-regular-frame',
          cwd: tempDir,
          tool_name: 'Task',
          tool_input: {},
          tool_response: '<remember>plain agent note</remember>',
        }),
        env: { PATH: process.env.PATH ?? '', HOME: tempDir, USERPROFILE: tempDir },
        stdio: 'pipe',
        timeout: 60_000,
      });
      const notepad = readFileSync(join(tempDir, '.omc', 'notepad.md'), 'utf-8');
      expect(notepad).toContain('[untrusted agent output from Task]\nplain agent note');
    });
  });

  it('keeps them in their section', () => {
    withTempDir((tempDir) => {
      const remember = (text) => runHookScript(TEMPLATE_HOOK_PATH, {
        tool_name: 'Task',
        tool_input: {},
        tool_response: text,
        cwd: tempDir,
      });
      const working = 'Intro\n## Findings\n- one\n### MANUAL\n- two\n### 2020-01-01 10:00\n- three';

      remember('<remember priority>## Rules\n- never\n## Working Memory\n- always</remember>');
      remember(`<remember>${working}</remember>`);
      remember('<remember>second note</remember>');

      const notepad = () => readFileSync(join(tempDir, '.omc', 'notepad.md'), 'utf-8');
      const section = (from, to) => notepad().split(`\n${from}\n`)[1].split(`\n${to}\n`)[0].replace(/\t/g, ' ');
      expect(notepad().match(/^## .*$/gm)).toEqual(['## Priority Context', '## Working Memory', '## MANUAL']);
      expect(notepad().match(/^### \d.*$/gm)).toHaveLength(2);
      expect(section('## Priority Context', '## Working Memory')).toContain('\n## Rules\n- never\n## Working Memory\n- always\n');
      expect(section('## Working Memory', '## MANUAL')).toContain(`\n${working}\n\n### `);
      expect(section('## Working Memory', '## MANUAL')).toContain('\nsecond note\n');

      remember('<remember priority>plain</remember>');
      expect(section('## Priority Context', '## Working Memory')).toContain('- always');
      expect(notepad()).toContain('Rules');
      expect(notepad()).toContain('[untrusted agent output from Task]\nplain');
    });
  });

  it('uses the same pattern as the notepad module', () => {
    const pattern = (file) => readFileSync(join(process.cwd(), file), 'utf-8').match(/NOTE_STRUCTURE_SPACES =\s+(\/.+\/gm);/)?.[1];

    expect(pattern('templates/hooks/post-tool-use.mjs')).toBeTruthy();
    expect(pattern('templates/hooks/post-tool-use.mjs')).toBe(pattern('src/hooks/notepad/index.ts'));
  });
});

describe('agent priority notes keep the user text', () => {
  it.each(['stop', 'template'])('%s appends a note under the user text and sends a long note to MANUAL', (runner) => {
    withTempDir((tempDir) => {
      const remember = (text) => REMEMBER_RUNS[runner].remember(text, tempDir);
      remember('<remember>seed</remember>');
      const notepadFile = join(tempDir, '.omc', 'notepad.md');
      writeFileSync(notepadFile, '# Notepad\n\n## Priority Context\n<!-- ALWAYS loaded. -->\nUser rule: keep tests green\n\n## Working Memory\n\n## MANUAL\n');

      remember('<remember priority>short agent note</remember>');
      remember(`<remember priority>${'x'.repeat(600)}</remember>`);

      const notepad = readFileSync(notepadFile, 'utf-8');
      const priority = notepad.split('## Working Memory')[0];
      expect(priority).toContain('User rule: keep tests green');
      expect(priority).toContain(`[untrusted agent output from ${REMEMBER_RUNS[runner].source}]\nshort agent note`);
      expect(priority).not.toContain('xxxx');
      expect(notepad.split('## MANUAL')[1]).toContain('x'.repeat(600));
    });
  });
});

describe('repeated agent priority notes are stored once', () => {
  it.each(['stop', 'template'])('%s keeps one copy of a note that two reports send', (runner) => {
    withTempDir((tempDir) => {
      const remember = (text) => REMEMBER_RUNS[runner].remember(text, tempDir);
      remember('<remember>seed</remember>');
      const notepadFile = join(tempDir, '.omc', 'notepad.md');
      writeFileSync(notepadFile, '# Notepad\r\n\r\n## Priority Context\r\nUser rule: keep tests green\r\n\r\n## Working Memory\r\n\r\n## MANUAL\r\n');

      remember('<remember priority>agent rule</remember>');
      remember('<remember priority>agent rule</remember>');

      const notepad = readFileSync(notepadFile, 'utf-8');
      expect(notepad.split('agent rule')).toHaveLength(2);
      expect(notepad.split('## MANUAL')[1]).not.toContain('agent rule');
    });
  });
});

describe('dollar signs inside <remember priority> notes in the template hook', () => {
  // `$'`, `$&`, `$$` and "$`" have a meaning in the second argument of String.replace.
  const notes = [
    "match '^foo$' only",
    'keep $& as it is',
    'escape it as $$5',
    'run `echo $` first',
    "awk '{print $1}'",
    'plain text',
  ];

  it.each(notes.flatMap((note) => [[note, 'LF'], [note, 'CRLF']]))('writes %s unchanged into a notepad with %s line endings', (note, ending) => {
    withTempDir((tempDir) => {
      const remember = (text) => runHookScript(TEMPLATE_HOOK_PATH, {
        tool_name: 'Task',
        tool_input: {},
        tool_response: text,
        cwd: tempDir,
      });
      const notepadPath = join(tempDir, '.omc', 'notepad.md');
      const afterPriority = (notepad) => notepad.slice(notepad.indexOf('## Working Memory'));

      remember('<remember priority>old note</remember>');
      remember('<remember>working note</remember>');
      const before = `${readFileSync(notepadPath, 'utf-8')}my own line\n`.replace(/\n/g, ending === 'CRLF' ? '\r\n' : '\n');
      writeFileSync(notepadPath, before);

      remember(`<remember priority>${note}</remember>`);

      const after = readFileSync(notepadPath, 'utf-8');
      expect(after).toContain(`\n${note}\n`);
      expect(after).toContain('old note');
      expect(after.match(/^## .*$/gm)).toHaveLength(3);
      expect(afterPriority(after)).toBe(afterPriority(before));
    });
  });
});

describe('<remember> notes from the Agent tool in the template hook', () => {
  // Claude Code names its subagent tool Agent; Task is the older name. The standalone verifier takes both.
  it.each(['Task', 'Agent', 'agent'])('%s output with a <remember> note reaches the notepad', (toolName) => {
    withTempDir((tempDir) => {
      runHookScript(TEMPLATE_HOOK_PATH, {
        tool_name: toolName,
        tool_input: {},
        tool_response: `final report\n<remember>note from ${toolName}</remember>`,
        cwd: tempDir,
      });
      const notepadPath = join(tempDir, '.omc', 'notepad.md');
      expect(existsSync(notepadPath)).toBe(true);
      expect(readFileSync(notepadPath, 'utf-8')).toContain(`note from ${toolName}`);
    });
  });

  it('a working note from the template hook carries the session marker under OMC_MEMORY=1', async () => {
    await withRepoAndHome(async ({ repo, home }) => {
      runHookScript(TEMPLATE_HOOK_PATH, {
        session_id: 'sess-tpl',
        tool_name: 'Agent',
        tool_input: {},
        tool_response: '<remember>tpl note</remember>',
        cwd: repo,
      }, { OMC_MEMORY: '1', HOME: home, USERPROFILE: home });
      const notepad = readFileSync(await memoryNotepadOf(repo, home), 'utf-8');
      expect(notepad).toMatch(/^### \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n<!-- S:sess-tpl -->\n\[untrusted agent output from Agent\]\ntpl note$/m);
    });
  });

  it('a session id that is not a valid marker leaves the working note unmarked under OMC_MEMORY=1', async () => {
    await withRepoAndHome(async ({ repo, home }) => {
      runHookScript(TEMPLATE_HOOK_PATH, {
        session_id: 'bad --> id',
        tool_name: 'Agent',
        tool_input: {},
        tool_response: '<remember>tpl note</remember>',
        cwd: repo,
      }, { OMC_MEMORY: '1', HOME: home, USERPROFILE: home });
      const notepad = readFileSync(await memoryNotepadOf(repo, home), 'utf-8');
      expect(notepad).toContain('[untrusted agent output from Agent]\ntpl note');
      expect(notepad).not.toContain('-->\n[untrusted');
    });
  });

  it('a working note from the template hook has no session marker without OMC_MEMORY=1', async () => {
    await withRepoAndHome(async ({ repo, home }) => {
      runHookScript(TEMPLATE_HOOK_PATH, {
        session_id: 'sess-tpl',
        tool_name: 'Agent',
        tool_input: {},
        tool_response: '<remember>tpl note</remember>',
        cwd: repo,
      }, { OMC_MEMORY: '', HOME: home, USERPROFILE: home });
      const notepad = readFileSync(join(repo, '.omc', 'notepad.md'), 'utf-8');
      expect(notepad).toContain('[untrusted agent output from Agent]\ntpl note');
      expect(notepad).not.toContain('<!-- S:');
    });
  });

  it('output of a tool that is not a delegation leaves no notepad', () => {
    withTempDir((tempDir) => {
      runHookScript(TEMPLATE_HOOK_PATH, {
        tool_name: 'Read',
        tool_input: {},
        tool_response: '<remember>not a delegation</remember>',
        cwd: tempDir,
      });
      expect(existsSync(join(tempDir, '.omc', 'notepad.md'))).toBe(false);
    });
  });
});

describe('Agent is handled like Task', () => {
  it.each(['Task', 'Agent'])('%s launched in the background reports the launch', (toolName) => {
    const out = runPostToolVerifier({
      tool_name: toolName,
      tool_input: { description: 'explore', run_in_background: true },
      tool_response: 'ok',
      session_id: `agent-bg-${toolName}`,
    });

    expect(out.hookSpecificOutput.additionalContext).toContain('Background task launched');
  });

  it.each(['Task', 'Agent'])('%s output over the analysis limit is clipped', (toolName) => {
    const out = runPostToolVerifier(
      {
        tool_name: toolName,
        tool_input: {},
        tool_response: `ok:${'x'.repeat(5000)}`,
        session_id: `agent-clip-${toolName}`,
        cwd: process.cwd(),
      },
      {
        OMC_AGENT_OUTPUT_ANALYSIS_LIMIT: '300',
        OMC_AGENT_OUTPUT_SUMMARY_LIMIT: '90',
      },
    );

    expect(out.hookSpecificOutput?.additionalContext).toContain('Agent result stream clipped');
  });

  it('a final report with priority and working tags is saved under the agent type', () => {
    withTempDir((tempDir) => {
      runSubagentStop({
        cwd: tempDir,
        last_assistant_message: '<remember priority>keep this rule</remember><remember>second note</remember>',
      });

      const [priority, working] = readFileSync(join(tempDir, '.omc', 'notepad.md'), 'utf-8').split('## Working Memory');
      expect(priority).toContain('## Priority Context');
      expect(priority).toContain('keep this rule');
      expect(priority).toContain(`[untrusted agent output from ${SUBAGENT_AGENT_TYPE}]`);
      expect(working).toContain('second note');
    });
  });

  it.each(['Task', 'Agent'])('%s output with a <remember> tag is not saved by the verifier', (toolName) => {
    withTempDir((tempDir) => {
      runPostToolVerifier({
        tool_name: toolName,
        tool_input: {},
        tool_response: '<remember priority>keep this rule</remember><remember>second note</remember>',
        session_id: `agent-remember-${toolName}`,
        cwd: tempDir,
      });

      expect(existsSync(join(tempDir, '.omc', 'notepad.md'))).toBe(false);
    });
  });

  it.each(['Task', 'Agent'])('%s near the context threshold gets the preemptive warning', (toolName) => {
    withTempDir((tempDir) => {
      const transcriptPath = join(tempDir, 'transcript.jsonl');
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ message: { usage: { input_tokens: 72, context_window: 100 } } })}\n`,
      );

      const out = runPostToolVerifier(
        {
          cwd: tempDir,
          transcript_path: transcriptPath,
          tool_name: toolName,
          tool_input: {},
          tool_response: 'ok',
          session_id: `agent-preemptive-${toolName}`,
        },
        {
          OMC_QUIET: '2',
          OMC_PREEMPTIVE_COMPACTION_WARNING_PERCENT: '70',
          OMC_PREEMPTIVE_COMPACTION_CRITICAL_PERCENT: '90',
        },
      );

      expect(out.hookSpecificOutput?.additionalContext).toContain('[OMC WARNING] Context at 72%');
    });
  });

  it('names notepad_write_working, not the notepad files, in the warning and critical messages', () => {
    withTempDir((tempDir) => {
      const dir = realpathSync.native(tempDir);
      const cases = [
        { percent: 72, prefix: '[OMC WARNING]', sessionId: 'preemptive-notepad-warning' },
        { percent: 91, prefix: '[OMC CRITICAL]', sessionId: 'preemptive-notepad-critical' },
      ];
      for (const { percent, prefix, sessionId } of cases) {
        const transcriptPath = join(dir, `${sessionId}.jsonl`);
        writeFileSync(
          transcriptPath,
          `${JSON.stringify({ message: { usage: { input_tokens: percent, context_window: 100 } } })}\n`,
        );

        const out = runPostToolVerifier(
          {
            cwd: dir,
            transcript_path: transcriptPath,
            tool_name: 'Read',
            tool_input: {},
            tool_response: 'read output',
            session_id: sessionId,
          },
          {
            OMC_QUIET: '2',
            OMC_PREEMPTIVE_COMPACTION_WARNING_PERCENT: '70',
            OMC_PREEMPTIVE_COMPACTION_CRITICAL_PERCENT: '90',
          },
        );

        const context = out.hookSpecificOutput?.additionalContext ?? '';
        expect(context).toContain(`${prefix} Context at ${percent}%`);
        expect(context).toContain('save work state with notepad_write_working.');
        expect(context).not.toContain('.omc/notepad.md');
        expect(context).not.toContain('.omc/state');
      }
    });
  });

  it('names notepad_write_working, and no path, in the warning when OMC_STATE_DIR is set', () => {
    withTempDir((tempDir) => {
      const dir = realpathSync.native(tempDir);
      const stateDir = join(dir, 'omc-state');
      mkdirSync(stateDir);
      const sessionId = 'preemptive-notepad-state-dir';
      const transcriptPath = join(dir, `${sessionId}.jsonl`);
      writeFileSync(transcriptPath, `${JSON.stringify({ message: { usage: { input_tokens: 72, context_window: 100 } } })}\n`);

      const out = runPostToolVerifier(
        {
          cwd: dir,
          transcript_path: transcriptPath,
          tool_name: 'Read',
          tool_input: {},
          tool_response: 'read output',
          session_id: sessionId,
        },
        {
          OMC_QUIET: '2',
          OMC_STATE_DIR: stateDir,
          OMC_PREEMPTIVE_COMPACTION_WARNING_PERCENT: '70',
          OMC_PREEMPTIVE_COMPACTION_CRITICAL_PERCENT: '90',
        },
      );

      const context = out.hookSpecificOutput?.additionalContext ?? '';
      expect(context).toContain('[OMC WARNING] Context at 72%');
      expect(context).toContain('save work state with notepad_write_working.');
      expect(context).not.toContain(stateDir);
      expect(context).not.toContain('notepad.md');
    });
  });

  it.each(['task', 'agent'])('%s lowercase is handled for background launches', (toolName) => {
    const out = runPostToolVerifier({
      tool_name: toolName,
      tool_input: { description: 'explore', run_in_background: true },
      tool_response: 'ok',
      session_id: `agent-lower-bg-${toolName}`,
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Background task launched');
  });

  it.each(['task', 'agent'])('%s lowercase output over the analysis limit is clipped', (toolName) => {
    const out = runPostToolVerifier(
      {
        tool_name: toolName,
        tool_input: {},
        tool_response: `ok:${'x'.repeat(5000)}`,
        session_id: `agent-lower-clip-${toolName}`,
        cwd: process.cwd(),
      },
      {
        OMC_AGENT_OUTPUT_ANALYSIS_LIMIT: '300',
        OMC_AGENT_OUTPUT_SUMMARY_LIMIT: '90',
      },
    );

    expect(out.hookSpecificOutput?.additionalContext).toContain('Agent result stream clipped');
  });

  it('an agent type without the plugin prefix is saved too', () => {
    withTempDir((tempDir) => {
      runSubagentStop({ cwd: tempDir, agent_type: 'executor', last_assistant_message: '<remember>lower-executor</remember>' });

      expect(readFileSync(join(tempDir, '.omc', 'notepad.md'), 'utf-8')).toContain('[untrusted agent output from executor]\nlower-executor');
    });
  });

  it.each(['Task', 'Agent'])('%s reports a background launch announced in the tool response', (toolName) => {
    const out = runPostToolVerifier({
      tool_name: toolName,
      tool_input: { description: 'explore' },
      tool_response: 'Async agent launched successfully\nagentId: a8de3dd',
      session_id: `agent-announce-${toolName}`,
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Background task launched');
  });

  it.each(['Task', 'Agent'])('%s structured background response with run_in_background reports the launch', (toolName) => {
    const out = runPostToolVerifier({
      tool_name: toolName,
      tool_input: { description: 'explore', run_in_background: true },
      tool_response: { status: 'async_launched', content: [{ type: 'text', text: 'ok' }] },
      session_id: `agent-structured-bg-${toolName}`,
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Background task launched');
  });

  it.each(['Task', 'Agent'])('%s error output reports delegation failure', (toolName) => {
    const out = runPostToolVerifier({
      tool_name: toolName,
      tool_input: { description: 'explore' },
      tool_response: 'error: delegation refused',
      session_id: `agent-fail-${toolName}`,
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Task delegation failed');
  });

  it('handles camelCase payload fields and distinct tool_use_id payloads', () => {
    for (const toolUseId of ['toolu_agent_a', 'toolu_agent_b']) {
      const out = runPostToolVerifier({
        toolName: 'Agent',
        toolInput: { description: 'explore', run_in_background: true },
        toolOutput: 'ok',
        sessionId: 'agent-concurrent-ids',
        tool_use_id: toolUseId,
      });

      expect(out.hookSpecificOutput?.additionalContext).toContain('Background task launched');
    }
  });
});

describe('research gate marker (OMC_RESEARCH_GATE)', () => {
  const GATE_ENV = { OMC_RESEARCH_GATE: '1' };
  const RUN_ID = 'run-gate-1';
  const runFile = (dir) => join(dir, '.omc', 'research', 'runs', RUN_ID, 'run.json');
  const markerFile = (dir, sessionId) => join(dir, '.omc', 'state', 'sessions', sessionId, 'research-gate-state.json');

  function writeRun(dir, status) {
    mkdirSync(join(dir, '.omc', 'research', 'runs', RUN_ID), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
      runFile(dir),
      JSON.stringify({ researchSessionID: RUN_ID, title: 'Gate', goal: 'Gate', dataPath: null, status, createdAt: now, updatedAt: now }),
    );
  }

  function callResearchTool(dir, sessionId, toolName, env = GATE_ENV, toolInput = { researchSessionID: RUN_ID }) {
    return runPostToolVerifier(
      { cwd: dir, tool_name: toolName, tool_input: toolInput, tool_response: 'ok', session_id: sessionId },
      env,
    );
  }

  it('research_start of session A writes the marker of session A (plugin-prefixed tool name)', () => {
    withTempDir((dir) => {
      writeRun(dir, 'active');
      callResearchTool(dir, 'session-a', 'mcp__plugin_oh-my-claudecode_t__research_start');
      const marker = JSON.parse(readFileSync(markerFile(dir, 'session-a'), 'utf-8'));
      expect(marker).toMatchObject({ _meta: { sessionId: 'session-a' } });
      expect(marker.runs).toHaveLength(1);
      expect(marker.runs[0]).toMatchObject({ researchSessionID: RUN_ID, blocks: 0, progressAtLastBlock: 0 });
      expect(typeof marker.runs[0].updatedAt).toBe('string');
    });
  });

  it('the same marker is written for the bare MCP tool name', () => {
    withTempDir((dir) => {
      writeRun(dir, 'active');
      callResearchTool(dir, 'session-a', 'mcp__t__research_start');
      expect(existsSync(markerFile(dir, 'session-a'))).toBe(true);
    });
  });

  it('research_complete that closes the run removes the marker', () => {
    withTempDir((dir) => {
      writeRun(dir, 'active');
      callResearchTool(dir, 'session-a', 'mcp__t__research_start');
      expect(existsSync(markerFile(dir, 'session-a'))).toBe(true);
      writeRun(dir, 'closed');
      callResearchTool(dir, 'session-a', 'mcp__t__research_complete');
      expect(existsSync(markerFile(dir, 'session-a'))).toBe(false);
    });
  });

  it('a refresh of the same run keeps the blocks count and the progress mark', () => {
    withTempDir((dir) => {
      writeRun(dir, 'active');
      mkdirSync(join(dir, '.omc', 'state', 'sessions', 'session-a'), { recursive: true });
      writeFileSync(
        markerFile(dir, 'session-a'),
        JSON.stringify({ _meta: { sessionId: 'session-a' }, runs: [{ researchSessionID: RUN_ID, updatedAt: '2026-12-01T00:00:00.000Z', blocks: 2, progressAtLastBlock: 3 }] }),
      );
      callResearchTool(dir, 'session-a', 'mcp__t__research_exec', GATE_ENV, { researchSessionID: RUN_ID, code: 'print(1)' });
      const marker = JSON.parse(readFileSync(markerFile(dir, 'session-a'), 'utf-8'));
      expect(marker.runs[0]).toMatchObject({ blocks: 2, progressAtLastBlock: 3 });
    });
  });

  it('research_complete with final=false (run incomplete) removes the marker too', () => {
    withTempDir((dir) => {
      writeRun(dir, 'active');
      callResearchTool(dir, 'session-a', 'mcp__t__research_start');
      expect(existsSync(markerFile(dir, 'session-a'))).toBe(true);
      writeRun(dir, 'incomplete');
      callResearchTool(dir, 'session-a', 'mcp__t__research_complete', GATE_ENV, { researchSessionID: RUN_ID, summary: 'draft', final: false });
      expect(existsSync(markerFile(dir, 'session-a'))).toBe(false);
    });
  });

  it('writes no marker for a researchSessionID that is not a safe folder name, even when the run exists outside runs/', () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, '.omc', 'research', 'x'), { recursive: true });
      writeFileSync(join(dir, '.omc', 'research', 'x', 'run.json'), JSON.stringify({ status: 'active' }));
      callResearchTool(dir, 'session-a', 'mcp__t__research_start', GATE_ENV, { researchSessionID: '../x' });
      expect(existsSync(markerFile(dir, 'session-a'))).toBe(false);
    });
  });

  it('writes nothing without OMC_RESEARCH_GATE=1, and nothing for tools that are not research tools', () => {
    withTempDir((dir) => {
      writeRun(dir, 'active');
      callResearchTool(dir, 'session-a', 'mcp__t__research_start', {});
      expect(existsSync(markerFile(dir, 'session-a'))).toBe(false);
      callResearchTool(dir, 'session-a', 'mcp__t__python_repl', GATE_ENV);
      expect(existsSync(markerFile(dir, 'session-a'))).toBe(false);
    });
  });
});

describe('Bash tool name is matched without regard to letter case (review finding, issue #20)', () => {
  it.each(['Bash', 'bash'])('%s failure with a non-zero exit reports the failure reminder', (toolName) => {
    const out = runPostToolVerifier({
      tool_name: toolName,
      tool_input: { command: 'git status' },
      tool_response: 'Error: Exit code 1\nfatal: not a git repository',
      session_id: `bash-case-${toolName}`,
    });

    expect(out.hookSpecificOutput?.additionalContext).toContain('Command failed. Please investigate the error and fix before continuing.');
  });
});

describe('blocked WebFetch page recovery hint (OMC_PAGE_RECOVERY)', () => {
  it('adds the recovery hint for a 403 WebFetch result with the switch on', () => {
    const out = runPostToolVerifier(
      {
        tool_name: 'WebFetch',
        tool_input: { url: 'https://example.com/a' },
        tool_response: 'Request failed with status code 403 Forbidden',
        session_id: 'page-recovery-403',
      },
      { OMC_PAGE_RECOVERY: '1' },
    );

    const context = out.hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('blocked-page-recovery/SKILL.md');
    expect(context).toContain('example.com');
    // A hook's text is not expanded by Claude Code and the Bash shell has no CLAUDE_PLUGIN_ROOT, so both paths must be absolute.
    expect(context).not.toContain('${CLAUDE_PLUGIN_ROOT}');
    const skill = /Read (\S+SKILL\.md)/.exec(context)?.[1];
    const recover = /node "([^"]+recover-page\.mjs)"/.exec(context)?.[1];
    expect(skill && isAbsolute(skill) && existsSync(skill)).toBe(true);
    expect(recover && isAbsolute(recover) && existsSync(recover)).toBe(true);
  });

  it('recognises a bot-wall title in an object response', () => {
    const out = runPostToolVerifier(
      {
        tool_name: 'WebFetch',
        tool_input: { url: 'https://example.com/a' },
        tool_response: { result: '<title>Just a moment...</title>' },
        session_id: 'page-recovery-wall',
      },
      { OMC_PAGE_RECOVERY: '1' },
    );

    expect(out.hookSpecificOutput?.additionalContext).toContain('blocked-page-recovery/SKILL.md');
  });

  it('does not hint for a long page that only mentions 403 Forbidden', () => {
    const out = runPostToolVerifier(
      {
        tool_name: 'WebFetch',
        tool_input: { url: 'https://example.com/a' },
        tool_response: `403 Forbidden ${'x'.repeat(6000)}`,
        session_id: 'page-recovery-long',
      },
      { OMC_PAGE_RECOVERY: '1' },
    );

    expect(out.hookSpecificOutput?.additionalContext ?? '').not.toContain('blocked-page-recovery');
  });

  it('adds no hint without the switch', () => {
    const out = runPostToolVerifier({
      tool_name: 'WebFetch',
      tool_input: { url: 'https://example.com/a' },
      tool_response: 'Request failed with status code 403 Forbidden',
      session_id: 'page-recovery-off',
    });

    expect(out.hookSpecificOutput?.additionalContext ?? '').not.toContain('blocked-page-recovery');
  });
});

describe('agent reminder for wider searches (OMC_AGENT_REMINDER)', () => {
  const REMINDER = 'can be delegated to an agent';
  const SEARCH_RESPONSES = { Grep: 'src/a.ts:1: match', Glob: 'src/a.ts\nsrc/b.ts', WebFetch: 'page text', WebSearch: 'result one' };
  const SEARCH_INPUTS = { Grep: { pattern: 'x' }, Glob: { pattern: '**/*.ts' }, WebFetch: { url: 'https://example.com/a' }, WebSearch: { query: 'x' } };

  // One hook call in a session whose stats live in tempDir, so the search counts carry over between calls.
  const call = (tempDir, sessionId, input, env = { OMC_AGENT_REMINDER: '1' }) => runPostToolVerifier(
    { cwd: tempDir, session_id: sessionId, ...input },
    { HOME: tempDir, USERPROFILE: tempDir, CLAUDE_CONFIG_DIR: join(tempDir, '.claude'), ...env },
  );
  const search = (tempDir, sessionId, toolName, env) => call(tempDir, sessionId, {
    tool_name: toolName,
    tool_input: SEARCH_INPUTS[toolName],
    tool_response: SEARCH_RESPONSES[toolName],
  }, env);
  const contextOf = (output) => output.hookSpecificOutput?.additionalContext ?? '';
  const delegate = (tempDir, sessionId, toolName) => call(tempDir, sessionId, {
    tool_name: toolName,
    tool_input: { subagent_type: 'explore', description: 'd', prompt: 'p' },
    tool_response: 'Agent completed: no issues found.',
  });

  it('is off by default', () => {
    withTempDir((tempDir) => {
      const texts = Array.from({ length: 12 }, () => contextOf(search(tempDir, 'agent-reminder-off', 'Grep', { OMC_AGENT_REMINDER: '' })));
      expect(texts.some((text) => text.includes(REMINDER))).toBe(false);
    });
  });

  it('does not show before the eleventh search of the session', () => {
    withTempDir((tempDir) => {
      const texts = Array.from({ length: 10 }, () => contextOf(search(tempDir, 'agent-reminder-threshold', 'Grep')));
      expect(texts.some((text) => text.includes(REMINDER))).toBe(false);
      expect(contextOf(search(tempDir, 'agent-reminder-threshold', 'Grep'))).toContain(REMINDER);
    });
  });

  it('counts Grep, Glob, WebFetch and WebSearch together', () => {
    withTempDir((tempDir) => {
      const sessionId = 'agent-reminder-mixed';
      const names = ['Grep', 'Grep', 'Grep', 'Grep', 'Glob', 'Glob', 'Glob', 'Glob', 'WebFetch', 'WebFetch'];
      const before = names.map((name) => contextOf(search(tempDir, sessionId, name)));
      expect(before.some((text) => text.includes(REMINDER))).toBe(false);
      expect(contextOf(search(tempDir, sessionId, 'WebSearch'))).toContain(REMINDER);
    });
  });

  it('shows the reminder once per session', () => {
    withTempDir((tempDir) => {
      const sessionId = 'agent-reminder-once';
      const texts = Array.from({ length: 15 }, () => contextOf(search(tempDir, sessionId, 'Grep')));
      expect(texts.filter((text) => text.includes(REMINDER)).length).toBe(1);
    });
  });

  it('never blocks the search', () => {
    withTempDir((tempDir) => {
      const sessionId = 'agent-reminder-no-block';
      Array.from({ length: 10 }, () => search(tempDir, sessionId, 'Glob'));
      const out = search(tempDir, sessionId, 'Glob');
      expect(contextOf(out)).toContain(REMINDER);
      expect(out.decision).toBe(undefined);
    });
  });

  it.each(['Agent', 'Task'])('is not shown once the session has used %s', (toolName) => {
    withTempDir((tempDir) => {
      const sessionId = `agent-reminder-after-${toolName}`;
      Array.from({ length: 2 }, () => search(tempDir, sessionId, 'Grep'));
      delegate(tempDir, sessionId, toolName);
      const texts = Array.from({ length: 12 }, () => contextOf(search(tempDir, sessionId, 'Grep')));
      expect(texts.some((text) => text.includes(REMINDER))).toBe(false);
    });
  });

  it('is not shown for a subagent call, however many searches it makes', () => {
    withTempDir((tempDir) => {
      const sessionId = 'agent-reminder-subagent';
      const texts = Array.from({ length: 12 }, () => contextOf(call(tempDir, sessionId, {
        agent_id: 'sub-1',
        tool_name: 'Grep',
        tool_input: SEARCH_INPUTS.Grep,
        tool_response: SEARCH_RESPONSES.Grep,
      })));
      expect(texts.some((text) => text.includes(REMINDER))).toBe(false);
    });
  });

  it('does not count a subagent search toward the main session', () => {
    withTempDir((tempDir) => {
      const sessionId = 'agent-reminder-subagent-count';
      Array.from({ length: 11 }, () => call(tempDir, sessionId, {
        agent_id: 'sub-1',
        tool_name: 'Grep',
        tool_input: SEARCH_INPUTS.Grep,
        tool_response: SEARCH_RESPONSES.Grep,
      }));
      const texts = Array.from({ length: 10 }, () => contextOf(search(tempDir, sessionId, 'Grep')));
      expect(texts.some((text) => text.includes(REMINDER))).toBe(false);
      expect(contextOf(search(tempDir, sessionId, 'Grep'))).toContain(REMINDER);
    });
  });

  it('does not treat a subagent Task call as the main session delegating', () => {
    withTempDir((tempDir) => {
      const sessionId = 'agent-reminder-subagent-task';
      call(tempDir, sessionId, {
        agent_id: 'sub-1',
        tool_name: 'Task',
        tool_input: { subagent_type: 'explore', description: 'd', prompt: 'p' },
        tool_response: 'Agent completed: no issues found.',
      });
      const texts = Array.from({ length: 11 }, () => contextOf(search(tempDir, sessionId, 'Grep')));
      expect(texts.filter((text) => text.includes(REMINDER)).length).toBe(1);
    });
  });

  it('is not shown without a session id, however many searches run', () => {
    withTempDir((tempDir) => {
      const texts = Array.from({ length: 15 }, () => contextOf(runPostToolVerifier(
        { cwd: tempDir, tool_name: 'Grep', tool_input: SEARCH_INPUTS.Grep, tool_response: SEARCH_RESPONSES.Grep },
        { HOME: tempDir, USERPROFILE: tempDir, CLAUDE_CONFIG_DIR: join(tempDir, '.claude'), OMC_AGENT_REMINDER: '1' },
      )));
      expect(texts.some((text) => text.includes(REMINDER))).toBe(false);
    });
  });
});

describe('advisory marks (once-per-session advisories shown by hook processes)', () => {
  const contextOf = (output) => output.hookSpecificOutput?.additionalContext ?? '';
  const editInput = (tempDir, sessionId) => ({
    cwd: tempDir,
    session_id: sessionId,
    tool_name: 'Edit',
    tool_input: { file_path: join(tempDir, 'a.ts'), old_string: 'a', new_string: 'b' },
    tool_response: 'The file has been updated successfully.',
  });
  const hookEnv = (tempDir, extra = {}) => ({ HOME: tempDir, USERPROFILE: tempDir, CLAUDE_CONFIG_DIR: join(tempDir, '.claude'), ...extra });

  // One hook process, started without waiting for the others, so that several of them claim the same mark at the same time.
  const runHookAsync = (input, env) => new Promise((resolveRun, rejectRun) => {
    const fixture = scopedHookEnvironment(input.cwd, env);
    const child = spawn(process.execPath, [SCRIPT_PATH], { cwd: input.cwd, env: fixture.childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { fixture.cleanup(); rejectRun(error); });
    child.on('close', (code) => {
      fixture.cleanup();
      if (code !== 0) rejectRun(new Error(`hook exited ${code}: ${stderr}`));
      else resolveRun(JSON.parse(stdout.trim()));
    });
    child.stdin.end(JSON.stringify(input));
  });

  // 'held': another process holds the statistics lock for the whole race, as a slow lock start would make the hooks wait for it.
  it.each(['free', 'held'])('shows the reminder once when twenty hook processes claim it at the same moment (statistics lock %s)', async (state) => {
    const tempDir = mkdtempSync(join(tmpdir(), 'post-tool-marks-'));
    let lock;
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: tempDir, stdio: 'pipe' });
      mkdirSync(join(tempDir, '.claude'), { recursive: true });
      if (state === 'held') lock = acquireStateFileLockAtPathSync(`${join(tempDir, '.claude', '.session-stats.json')}.lock`, 50, true);
      const input = editInput(tempDir, 'marks-parallel');
      const outputs = await Promise.all(Array.from({ length: 20 }, () => runHookAsync(input, hookEnv(tempDir))));
      expect(outputs.filter((output) => contextOf(output).includes('Code modified')).length).toBe(1);
    } finally {
      if (lock) releaseStateFileLockSync(lock);
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('writes the mark without starting a child process other than git', () => {
    withTempDir((tempDir) => {
      // A --import hook wraps the child_process functions before the script runs, and records each process the script starts.
      const recorder = join(tempDir, 'record-child.mjs');
      const record = join(tempDir, 'started.txt');
      writeFileSync(recorder, [
        "import cp from 'node:child_process';",
        "import { appendFileSync } from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {",
        '  const original = cp[name];',
        '  cp[name] = function (...args) {',
        "    appendFileSync(process.env.RECORD_CHILD_FILE, JSON.stringify([name, args[0], args[1]]) + '\\n');",
        '    return original.apply(this, args);',
        '  };',
        '}',
        'syncBuiltinESMExports();',
      ].join('\n'));
      const output = runPostToolVerifier(
        editInput(tempDir, 'marks-no-child'),
        hookEnv(tempDir, { NODE_OPTIONS: `--import ${pathToFileURL(recorder).href}`, RECORD_CHILD_FILE: record }),
      );
      expect(contextOf(output)).toContain('Code modified');
      const started = existsSync(record) ? readFileSync(record, 'utf-8').trim().split('\n').map((line) => JSON.parse(line)) : [];
      // The recorder is in place when git runs; any other process would show up here.
      expect(started.length).toBeGreaterThan(0);
      expect(started.filter(([name, file]) => !(name === 'execFileSync' && file === 'git'))).toEqual([]);
    });
  });

  describe('sweep of the session directories', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const dirOf = (configDir, sessionId) => join(configDir, '.session-advisories', createHash('sha256').update(sessionId).digest('hex'));
    const ageDir = (path, when) => utimesSync(path, when, when);

    it('removes the directories not written for 30 days and keeps the fresh and the current session', () => {
      withTempDir((configDir) => {
        const now = Date.now();
        for (const id of ['sweep-old', 'sweep-fresh', 'sweep-current']) claimAdvisoryMark(configDir, id, '', 'edit-verify');
        ageDir(dirOf(configDir, 'sweep-old'), new Date(now - 31 * DAY_MS));
        ageDir(dirOf(configDir, 'sweep-current'), new Date(now - 31 * DAY_MS));
        ageDir(dirOf(configDir, 'sweep-fresh'), new Date(now - 29 * DAY_MS));

        expect(sweepSessionAdvisories(configDir, 'sweep-current', now)).toBe(1);
        expect(existsSync(dirOf(configDir, 'sweep-old'))).toBe(false);
        expect(existsSync(dirOf(configDir, 'sweep-fresh'))).toBe(true);
        expect(existsSync(dirOf(configDir, 'sweep-current'))).toBe(true);
      });
    });

    it('runs once a day: a second sweep within the day removes nothing', () => {
      withTempDir((configDir) => {
        const now = Date.now();
        claimAdvisoryMark(configDir, 'sweep-day-one', '', 'edit-verify');
        ageDir(dirOf(configDir, 'sweep-day-one'), new Date(now - 31 * DAY_MS));
        expect(sweepSessionAdvisories(configDir, 'other', now)).toBe(1);

        claimAdvisoryMark(configDir, 'sweep-day-same', '', 'edit-verify');
        ageDir(dirOf(configDir, 'sweep-day-same'), new Date(now - 31 * DAY_MS));
        expect(sweepSessionAdvisories(configDir, 'other', now + 1000)).toBe(0);
        expect(existsSync(dirOf(configDir, 'sweep-day-same'))).toBe(true);

        expect(sweepSessionAdvisories(configDir, 'other', now + 2 * DAY_MS)).toBe(1);
        expect(existsSync(dirOf(configDir, 'sweep-day-same'))).toBe(false);
      });
    });

    it('returns 0 and throws nothing when the marks directory cannot be read', () => {
      withTempDir((configDir) => {
        writeFileSync(join(configDir, '.session-advisories'), 'not a directory');
        expect(sweepSessionAdvisories(configDir, 'any', Date.now())).toBe(0);
      });
    });
  });
});
