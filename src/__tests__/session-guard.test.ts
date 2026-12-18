/**
 * Session guard of scripts/pre-tool-enforcer.mjs (OMC_SESSION_GUARD=1) and of scripts/session-guard-cli.mjs.
 * Every hook run gets its own temporary home, state and log directories; the state is written by the library the hook reads.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { writeGuardState } from '../../scripts/lib/session-guard.mjs';

const HOOK_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION = 'ses-guard';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let guardStateDir = '';

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'session-guard-')));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  for (const dir of [join(homeDir, '.claude'), join(projectDir, 'src'), join(projectDir, 'other'), stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
  // The hook keeps its state under the state root it resolves for the project; the tests write the same place.
  const previous = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = stateDir;
  try {
    guardStateDir = join(await resolveOmcStateRoot(projectDir), 'state');
  } finally {
    if (previous === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previous;
  }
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
}

function callTool(toolName: string, toolInput: Record<string, unknown>, options: CallOptions = {}) {
  const { sessionId = SESSION, permissionMode, env = {} } = options;
  const payload: Record<string, unknown> = {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    session_id: sessionId,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd: projectDir,
  };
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
  rmSync(join(guardStateDir, 'guard', `${sessionId}.json`), { force: true });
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
