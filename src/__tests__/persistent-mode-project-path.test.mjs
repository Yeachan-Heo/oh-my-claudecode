/* global process */
// The project of a state is the worktree root it was written in (scripts/persistent-mode.mjs): a Stop run from a subdirectory of the
// project continues its loop, and a loop of another worktree of the same repository does not. The hook-integrity guard of
// scripts/pre-tool-enforcer.mjs refuses a Bash command that removes the baseline or its whole .omc directory, and allows a command that
// only reads a file under .omc. Both hooks run for real.
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import process from 'node:process';
import { integrityStateDir } from '../../scripts/lib/hook-integrity.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PERSISTENT_MODE = join(REPO_ROOT, 'scripts', 'persistent-mode.mjs');
const PRE_TOOL_ENFORCER = join(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const SESSION_ID = 'project-path-session';
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'omc test',
  GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
  GIT_COMMITTER_NAME: 'omc test',
  GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
};

const created = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

// A scratch directory with a home inside it, and no state of its own.
function makeScratch() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-project-path-')));
  created.push(dir);
  const home = join(dir, 'home');
  mkdirSync(join(home, 'config'), { recursive: true });
  return { dir, home };
}

// A git repository with one commit, and a linked worktree of it. The worktree and the repository are two projects.
function makeRepository() {
  const scratch = makeScratch();
  const project = join(scratch.dir, 'project');
  const worktree = join(scratch.dir, 'worktree');
  mkdirSync(project, { recursive: true });
  const gitEnv = { PATH: process.env.PATH, HOME: scratch.home, USERPROFILE: scratch.home, ...GIT_IDENTITY };
  execFileSync('git', ['init', '-q', project], { env: gitEnv });
  execFileSync('git', ['commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'init'], { cwd: project, env: gitEnv });
  execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: project, env: gitEnv });
  return { ...scratch, project, worktree };
}

// A running ralph loop of SESSION_ID in the state root `stateRoot`, for the project at `projectPath`.
function writeRalphLoop(stateRoot, projectPath) {
  const dir = join(stateRoot, 'state', 'sessions', SESSION_ID);
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({
    active: true,
    session_id: SESSION_ID,
    project_path: projectPath,
    started_at: now,
    last_checked_at: now,
    iteration: 1,
    max_iterations: 100,
    prompt: 'finish the report',
  }));
}

// One Stop of the session, run in `cwd` the way Claude Code runs it: the directory is also in the hook input.
function runStop(home, cwd) {
  return spawnSync(process.execPath, [PERSISTENT_MODE], {
    cwd,
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: SESSION_ID, cwd, stop_hook_active: false }),
    encoding: 'utf8',
    timeout: 60000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, 'config'),
      OMC_STATE_DIR: '',
      OMC_PERSISTENT_MODE_TIMEOUT_MS: '8000',
    },
  });
}

function stopDecision(result) {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()).decision;
}

describe('persistent-mode: a state belongs to the worktree root it was written in', () => {
  it('a loop started at the project root continues a Stop run at the root', () => {
    const repo = makeRepository();
    writeRalphLoop(join(repo.project, '.omc'), repo.project);
    const result = runStop(repo.home, repo.project);
    expect(stopDecision(result)).toBe('block');
    expect(result.stdout).toContain('RALPH LOOP');
  }, 90000);

  it('a loop started at the project root continues a Stop run from a subdirectory of the project', () => {
    const repo = makeRepository();
    const sub = join(repo.project, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    writeRalphLoop(join(repo.project, '.omc'), repo.project);
    const result = runStop(repo.home, sub);
    expect(stopDecision(result)).toBe('block');
    expect(result.stdout).toContain('RALPH LOOP');
  }, 90000);

  it('a loop of another worktree of the same repository does not continue a Stop run in this worktree', () => {
    const repo = makeRepository();
    writeRalphLoop(join(repo.worktree, '.omc'), repo.project);
    const result = runStop(repo.home, repo.worktree);
    expect(stopDecision(result)).toBeUndefined();
    expect(result.stdout).not.toContain('RALPH LOOP');
  }, 90000);
});

// The state directory of the default install, <home>/.omc, as the checker names it for a home. HOME is set while the checker reads it.
function stateDirOf(home) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMC_STATE_DIR: process.env.OMC_STATE_DIR };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.OMC_STATE_DIR;
  try {
    return integrityStateDir();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function runBashGuard(home, command) {
  return spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
    cwd: home,
    encoding: 'utf8',
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: home, session_id: SESSION_ID }),
    timeout: 20000,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OMC_STATE_DIR: '', OMC_HOOK_INTEGRITY: 'enforce' },
  });
}

describe('pre-tool-enforcer: the hook-integrity guard refuses the removal of the directory that holds the baseline', () => {
  it.each([
    'rm -rf "$HOME"/.omc',
    'rm -rf "${HOME}/.omc"',
    'rm -rf $HOME/.omc/*',
  ])('refuses a Bash command that removes the whole .omc directory: %s', (command) => {
    const { home } = makeScratch();
    const run = runBashGuard(home, command);
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(run.stdout).toContain('hook-integrity: the baseline');
  }, 30000);

  it('refuses a Bash command that removes the directory that holds the baseline by its path', () => {
    const { home } = makeScratch();
    const run = runBashGuard(home, `rm -rf ${stateDirOf(home)}`);
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(run.stdout).toContain('hook-integrity: the baseline');
  }, 30000);

  it('allows a Bash command that reads a file under .omc when its redirect target is a variable', () => {
    const { home } = makeScratch();
    const run = runBashGuard(home, `cat ${join(stateDirOf(home), 'notes.txt')} > "$OUT"`);
    expect(run.stdout).not.toContain('hook-integrity: the baseline');
  }, 30000);
});
