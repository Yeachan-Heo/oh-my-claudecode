import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Repro of the pre-tool-enforcer ultragoal gap (zakres PR, linie 105-137, D03670). The hook runs as a real process with a JSON payload on stdin.
// The control case shows that the state location is the one the hook reads: a state that names the session blocks the call.
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const ENFORCER = join(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const BLOCK_TEXT = 'ULTRAGOAL /GOAL REQUIRED';
const OBJECTIVE = 'repro objective from the repository state';

let root: string;
let home: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 's5960-n2-ug-'));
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

function makeRepo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

// The enforcer as the hook starts it, for a Bash call in the session that the payload names.
function runEnforcer(repo: string, sessionId: string) {
  const payload = JSON.stringify({
    session_id: sessionId,
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: 'echo repro' },
  });
  return spawnSync(process.execPath, [ENFORCER], {
    input: payload,
    env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
}

const SESSION = 'repro-s5960-n2-session';

describe('[D03670] ultragoal state without a session id does not block the session', () => {
  it('[D03670] control: a state naming this session blocks the call (state location is read)', () => {
    const repo = makeRepo('d03670-control');
    writeUltragoalState(repo, SESSION);
    const r = runEnforcer(repo, SESSION);
    expect(`${String(r.stdout)}${String(r.stderr)}`, 'state naming the session must block').toContain(BLOCK_TEXT);
  }, 30_000);

  it('[D03670] a repository state with no session id does not block a session that it does not name', () => {
    const repo = makeRepo('d03670-repo-state');
    writeUltragoalState(repo, null);
    const r = runEnforcer(repo, SESSION);
    expect(`${String(r.stdout)}${String(r.stderr)}`, 'session-less state must not block').not.toContain(BLOCK_TEXT);
  }, 30_000);
});
