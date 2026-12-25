import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The hook runs as a real process with a JSON payload on stdin. The control case shows that the state location is the one
// the hook reads: a state that names the session blocks the call.
const REPO_ROOT = resolve(__dirname, '..', '..');
const ENFORCER = join(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const BLOCK_TEXT = 'ULTRAGOAL /GOAL REQUIRED';
const OBJECTIVE = 'pre-tool session state objective';
const SESSION = 'pre-tool-session';
// The plan-phase write guard denies with a PreToolUse deny decision.
const DENY_PATTERN = /"permissionDecision":\s*"deny"/;

let root: string;
let home: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pre-tool-session-state-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// An active ultragoal state in the project, with or without the session id that names its owner.
function writeUltragoalState(repo: string, sessionId: string | null): void {
  const stateDir = join(repo, '.omc', 'state');
  mkdirSync(stateDir, { recursive: true });
  const now = new Date().toISOString();
  const state: Record<string, unknown> = {
    active: true,
    current_phase: 'executing',
    project_path: repo,
    objective: OBJECTIVE,
    started_at: now,
    updated_at: now,
  };
  if (sessionId !== null) state.session_id = sessionId;
  writeFileSync(join(stateDir, 'ultragoal-state.json'), JSON.stringify(state));
}

// An active ralplan state in the project, with or without the session id that names its owner.
function writeRalplanState(repo: string, sessionId: string | null): void {
  const stateDir = join(repo, '.omc', 'state');
  mkdirSync(stateDir, { recursive: true });
  const now = new Date().toISOString();
  const state: Record<string, unknown> = { active: true, started_at: now, updated_at: now };
  if (sessionId !== null) state.session_id = sessionId;
  writeFileSync(join(stateDir, 'ralplan-state.json'), JSON.stringify(state));
}

function makeRepo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  if (init.status !== 0) throw new Error(`git init failed: ${String(init.stderr)}`);
  return dir;
}

function hookEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...extra };
}

// The enforcer as the hook starts it, for a Bash call in the session that the payload names.
function runEnforcer(repo: string, sessionId: string) {
  const payload = JSON.stringify({
    session_id: sessionId,
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: 'echo session-state' },
  });
  return spawnSync(process.execPath, [ENFORCER], {
    input: payload,
    env: hookEnv(),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
}

// The enforcer for a Write call with the plan-phase write guard on.
function runWriteEnforcer(repo: string, sessionId: string) {
  const payload = JSON.stringify({
    session_id: sessionId,
    cwd: repo,
    tool_name: 'Write',
    tool_input: { file_path: join(repo, 'notes.md'), content: 'session-state' },
  });
  return spawnSync(process.execPath, [ENFORCER], {
    input: payload,
    env: hookEnv({ OMC_PLAN_PHASE_WRITE_GUARD: '1' }),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
}

function outputOf(r: ReturnType<typeof runEnforcer>): string {
  return `${String(r.stdout)}${String(r.stderr)}`;
}

describe('ultragoal state and session id', () => {
  it('a state naming this session blocks the call', () => {
    const repo = makeRepo('control');
    writeUltragoalState(repo, SESSION);
    const r = runEnforcer(repo, SESSION);
    expect(outputOf(r), 'state naming the session must block').toContain(BLOCK_TEXT);
  }, 30_000);

  it('a repository state with no session id does not block a session that it does not name', () => {
    const repo = makeRepo('repo-state');
    writeUltragoalState(repo, null);
    const r = runEnforcer(repo, SESSION);
    expect(outputOf(r), 'session-less state must not block').not.toContain(BLOCK_TEXT);
  }, 30_000);
});

describe('plan-phase write guard and session id', () => {
  it('a shared ralplan state with no session id does not deny a Write', () => {
    const repo = makeRepo('ralplan-no-session');
    writeRalplanState(repo, null);
    const r = runWriteEnforcer(repo, SESSION);
    expect(outputOf(r), 'session-less shared ralplan state must not deny').not.toMatch(DENY_PATTERN);
  }, 30_000);

  it('a shared ralplan state naming this session denies a Write', () => {
    const repo = makeRepo('ralplan-session');
    writeRalplanState(repo, SESSION);
    const r = runWriteEnforcer(repo, SESSION);
    expect(outputOf(r), 'ralplan state naming the session must deny').toMatch(DENY_PATTERN);
  }, 30_000);
});
