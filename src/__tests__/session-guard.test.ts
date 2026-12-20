/**
 * Session guard of scripts/pre-tool-enforcer.mjs (OMC_SESSION_GUARD=1) and of scripts/session-guard-cli.mjs.
 * Every hook run gets its own temporary home, state and log directories; the state is written by the library the hook reads.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
// @ts-expect-error the script module has no type declarations
import { guardStatePath, readGuardState, writeGuardState } from '../../scripts/lib/session-guard.mjs';

const HOOK_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION = 'ses-guard';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let guardStateDir = '';

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'session-guard-')));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  for (const dir of [join(homeDir, '.claude'), join(projectDir, 'src'), join(projectDir, 'other'), stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
  // The guard states live under OMC_STATE_DIR/state, whatever the working directory (see guardStateRoot).
  guardStateDir = join(stateDir, 'state');
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_STATE_DIR: stateDir,
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
    OMC_SESSION_GUARD: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface CallOptions {
  sessionId?: string;
  permissionMode?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  agentType?: string;
}

function callTool(toolName: string, toolInput: Record<string, unknown>, options: CallOptions = {}) {
  const { sessionId = SESSION, permissionMode, env = {}, cwd = projectDir, agentType } = options;
  const payload: Record<string, unknown> = {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    session_id: sessionId,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd,
  };
  if (agentType !== undefined) {
    payload.agent_id = 'agent-1';
    payload.agent_type = agentType;
  }
  if (permissionMode !== undefined) payload.permission_mode = permissionMode;
  return spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    env: hookEnv(env),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function outputOf(result: ReturnType<typeof callTool>): Record<string, any> | null {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  }
}

// 'allow' when the hook says nothing about the call, otherwise the decision it gives: deny or ask.
function decisionOf(result: ReturnType<typeof callTool>): string {
  return outputOf(result)?.hookSpecificOutput?.permissionDecision ?? 'allow';
}

function reasonOf(result: ReturnType<typeof callTool>): string {
  return outputOf(result)?.hookSpecificOutput?.permissionDecisionReason ?? '';
}

function setState(sessionId: string, state: { careful: boolean; freeze: string | null }) {
  writeGuardState(guardStateDir, sessionId, { ...state, since: '2026-12-18T00:00:00.000Z' });
}

function clearState(sessionId: string) {
  rmSync(guardStatePath(guardStateDir, sessionId), { force: true });
}

describe('session guard: freeze for the write tools', () => {
  it('denies a Write outside the frozen directory and names that directory', () => {
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    const result = callTool('Write', { file_path: join(projectDir, 'README.md') });
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain(join(projectDir, 'src'));
  });

  it('passes a Write inside the frozen directory', () => {
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'src', 'a.ts') }))).toBe('allow');
  });

  it('denies a write through a link that leaves the frozen directory', () => {
    symlinkSync(join(projectDir, 'other'), join(projectDir, 'src', 'out'));
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'src', 'out', 'x') }))).toBe('deny');
  });

  it('denies NotebookEdit and MultiEdit outside the frozen directory', () => {
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('NotebookEdit', { notebook_path: join(projectDir, 'README.ipynb') }))).toBe('deny');
    expect(decisionOf(callTool('MultiEdit', { file_path: join(projectDir, 'README.md'), edits: [] }))).toBe('deny');
  });

  it('denies a path through a dangling link inside the frozen directory', () => {
    symlinkSync(join(projectDir, 'missing'), join(projectDir, 'src', 'dangling'));
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'src', 'dangling', 'x') }))).toBe('deny');
  });

  it('keeps the freeze when the working directory moves into another repository', () => {
    const repoB = join(tmp, 'repo-b');
    mkdirSync(join(repoB, '.git'), { recursive: true });
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { cwd: repoB }))).toBe('deny');
  });

  it('gives no decision for a state file that does not read', () => {
    mkdirSync(join(guardStateDir, 'guard'), { recursive: true });
    writeFileSync(guardStatePath(guardStateDir, SESSION), '{broken');
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }))).toBe('allow');
  });

  it('applies the freeze to a session id that is not a plain name', () => {
    setState('ses guard x', { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { sessionId: 'ses guard x' }))).toBe('deny');
    clearState('ses guard x');
  });
});

describe('session guard: careful mode for Bash', () => {
  it.each([
    'rm -rf build',
    'psql -c "DROP TABLE users"',
    'git push --force origin main',
  ])('asks before %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    const result = callTool('Bash', { command });
    expect(decisionOf(result)).toBe('ask');
    expect(reasonOf(result)).toMatch(/^\[GUARD\] /);
  });

  it.each(['ls -la', 'echo "rm -rf x"', 'grep "DROP TABLE" a.sql'])('gives no decision for %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command }))).toBe('allow');
  });

  it('asks in bypassPermissions mode too, the default until the probe is run', () => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }, { permissionMode: 'bypassPermissions' }))).toBe('ask');
  });

  it('asks before a destructive command that a loop or a conditional runs', () => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command: 'for d in a b; do rm -rf "$d"; done' }))).toBe('ask');
    expect(decisionOf(callTool('Bash', { command: 'if [ -d x ]; then rm -rf x; fi' }))).toBe('ask');
  });

  it('lets a deny of another guard win over the careful ask', () => {
    setState(SESSION, { careful: true, freeze: null });
    const result = callTool('Bash', { command: 'rm -rf x' }, { agentType: 'oh-my-claudecode:explore', env: { OMC_ROLE_BASH_GUARD: 'deny' } });
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('[ROLE BASH]');
  });
});

describe('session guard: scope and switch', () => {
  it('lifts the freeze without lifting the careful mode', () => {
    setState(SESSION, { careful: true, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }))).toBe('deny');
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }))).toBe('ask');
  });

  it("applies only to the session that owns the state", () => {
    setState('ses-owner', { careful: true, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { sessionId: 'ses-other' }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }, { sessionId: 'ses-other' }))).toBe('allow');
    clearState('ses-owner');
  });

  it('gives no decision without the switch, even with a state', () => {
    setState(SESSION, { careful: true, freeze: join(projectDir, 'src') });
    const result = callTool('Bash', { command: 'rm -rf build' }, { env: { OMC_SESSION_GUARD: undefined } });
    expect(decisionOf(result)).toBe('allow');
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { env: { OMC_SESSION_GUARD: undefined } }))).toBe('allow');
  });

});

describe('standing consents: the consent log is out of the model reach', () => {
  const consentLog = () => join(homeDir, '.claude', 'consents.jsonl');
  const ON = { OMC_STANDING_CONSENTS: '1' };

  beforeEach(() => {
    // The freeze tests above leave a freeze on src for this session; these calls must not be judged by it.
    clearState(SESSION);
    mkdirSync(dirname(consentLog()), { recursive: true });
    writeFileSync(consentLog(), '');
  });

  it('denies a Write, Edit, MultiEdit or NotebookEdit to the log while the switch is on', () => {
    const calls: [string, Record<string, unknown>][] = [
      ['Write', { file_path: consentLog(), content: '{}' }],
      ['Edit', { file_path: consentLog(), old_string: 'a', new_string: 'b' }],
      ['MultiEdit', { file_path: consentLog(), edits: [] }],
      ['NotebookEdit', { notebook_path: consentLog(), new_source: 'x' }],
    ];
    for (const [toolName, input] of calls) {
      const result = callTool(toolName, input, { env: ON });
      expect(decisionOf(result), toolName).toBe('deny');
      expect(reasonOf(result), toolName).toContain('consent');
    }
  });

  it('denies a write through a link to the log', () => {
    const link = join(projectDir, 'innocent.txt');
    symlinkSync(consentLog(), link);
    expect(decisionOf(callTool('Write', { file_path: link, content: '{}' }, { env: ON }))).toBe('deny');
  });

  it('denies a Bash command that names the log or runs consent grant', () => {
    const commands = [
      `printf '{}' >> ${consentLog()}`,
      'cat consents.jsonl',
      'omc consent grant --bash "git push origin dev"',
      'node dist/cli/index.js consent grant --bash "git push origin dev"',
    ];
    for (const command of commands) {
      expect(decisionOf(callTool('Bash', { command }, { env: ON })), command).toBe('deny');
    }
  });

  it('denies a PowerShell command that names the log or runs consent grant', () => {
    const commands = [
      `Add-Content -Path '${consentLog()}' -Value '{}'`,
      'node dist/cli/index.js consent grant --bash "git push origin dev"',
    ];
    for (const command of commands) {
      expect(decisionOf(callTool('PowerShell', { command }, { env: ON })), command).toBe('deny');
    }
  });

  it('denies a write to the log before the first grant creates it', () => {
    rmSync(consentLog());
    expect(decisionOf(callTool('Write', { file_path: consentLog(), content: '{}' }, { env: ON }))).toBe('deny');
    expect(decisionOf(callTool('Bash', { command: `printf '{}' >> ${consentLog()}` }, { env: ON }))).toBe('deny');
  });

  it('denies a Bash or PowerShell command that names the log in another letter case', () => {
    const upper = consentLog().replace('consents.jsonl', 'Consents.JSONL');
    expect(decisionOf(callTool('Bash', { command: `printf '{}' >> ${upper}` }, { env: ON }))).toBe('deny');
    expect(decisionOf(callTool('PowerShell', { command: `Add-Content -Path '${upper}' -Value '{}'` }, { env: ON }))).toBe('deny');
  });

  it('denies a Monitor command that names the log or runs consent grant', () => {
    expect(decisionOf(callTool('Monitor', { command: `printf '{}' >> ${consentLog()}` }, { env: ON }))).toBe('deny');
    expect(decisionOf(callTool('Monitor', { command: 'omc consent grant --bash "git push origin dev"' }, { env: ON }))).toBe('deny');
  });

  it('denies text that names consent grant inside another command, by design', () => {
    expect(decisionOf(callTool('Bash', { command: 'git commit -m "fix consent grant prompt"' }, { env: ON }))).toBe('deny');
  });

  it('allows the same calls with the switch off', () => {
    expect(decisionOf(callTool('Write', { file_path: consentLog(), content: '{}' }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'omc consent grant --bash "ls"' }))).toBe('allow');
  });

  it('allows an ordinary write and an ordinary command with the switch on', () => {
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md'), content: 'x' }, { env: ON }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'ls' }, { env: ON }))).toBe('allow');
  });
});

describe('session guard CLI', () => {
  const CLI_PATH = join(process.cwd(), 'scripts', 'session-guard-cli.mjs');
  const CLI_SESSION = 'ses-cli';

  function runCli(args: string[], sessionId: string | null = CLI_SESSION, extraEnv: Record<string, string | undefined> = {}) {
    return spawnSync(process.execPath, [CLI_PATH, ...args], {
      cwd: projectDir,
      input: '',
      env: hookEnv({ CLAUDE_CODE_SESSION_ID: sessionId ?? undefined, ...extraEnv }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
  }

  it('guard sets the careful mode and the freeze to the real directory and prints it', () => {
    rmSync(join(guardStateDir, 'guard', `${CLI_SESSION}.json`), { force: true });
    const result = runCli(['guard', 'src']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(join(projectDir, 'src'));
    expect(readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ careful: true, freeze: join(projectDir, 'src') });
  });

  it('a guard set by the CLI is applied by the hook to the same session', () => {
    expect(runCli(['guard', 'src']).status).toBe(0);
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { sessionId: CLI_SESSION }))).toBe('deny');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }, { sessionId: CLI_SESSION }))).toBe('ask');
  });

  it('takes a bare directory as the guard command', () => {
    rmSync(join(guardStateDir, 'guard', `${CLI_SESSION}.json`), { force: true });
    const result = runCli(['src']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(join(projectDir, 'src'));
    expect(readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ careful: true, freeze: join(projectDir, 'src') });
  });

  it('warns that the guard is inactive when OMC_SESSION_GUARD is not 1', () => {
    expect(runCli(['careful'], CLI_SESSION, { OMC_SESSION_GUARD: undefined }).stdout).toMatch(/WARNING: OMC_SESSION_GUARD is not 1/);
    expect(runCli(['status']).stdout).not.toMatch(/WARNING/);
  });

  it('unfreeze lifts the freeze and keeps the careful mode', () => {
    expect(runCli(['guard', 'src']).status).toBe(0);
    const result = runCli(['unfreeze']);
    expect(result.status, result.stderr).toBe(0);
    expect(readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ careful: true, freeze: null });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { sessionId: CLI_SESSION }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }, { sessionId: CLI_SESSION }))).toBe('ask');
  });

  it('off removes the state, and status reports what is set', () => {
    expect(runCli(['careful']).status).toBe(0);
    expect(runCli(['status']).stdout).toContain('careful: on');
    expect(runCli(['off']).status).toBe(0);
    expect(readGuardState(guardStateDir, CLI_SESSION)).toBeNull();
    expect(runCli(['status']).stdout).toContain('careful: off');
  });

  it('exits 2 and leaves the state alone for a missing directory', () => {
    expect(runCli(['careful']).status).toBe(0);
    const before = readGuardState(guardStateDir, CLI_SESSION);
    const result = runCli(['freeze', 'no-such-dir']);
    expect(result.status).toBe(2);
    expect(readGuardState(guardStateDir, CLI_SESSION)).toEqual(before);
  });

  it('exits 2 and writes no state without CLAUDE_CODE_SESSION_ID', () => {
    const result = runCli(['guard', 'src'], null);
    expect(result.status).toBe(2);
    expect(readGuardState(guardStateDir, '')).toBeNull();
  });
});
