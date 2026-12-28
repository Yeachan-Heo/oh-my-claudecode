import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { stateClearTool } from '../state-tools.js';

// A busy mutation lock is simulated: a clear of a state file under busy.dir reports 'failed', as the real clear does while another
// process holds the lock. Everything else runs the real lock code.
const busy = vi.hoisted(() => ({ dir: undefined as string | undefined }));
vi.mock('../../lib/mode-state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/mode-state-io.js')>();
  return {
    ...actual,
    clearStateFileLockedIf: (...args: Parameters<typeof actual.clearStateFileLockedIf>) => {
      if (busy.dir !== undefined && args[0].startsWith(busy.dir)) return 'failed';
      return actual.clearStateFileLockedIf(...args);
    },
  };
});

const SESSION = 'sess-a';
const OTHER = 'sess-b';
const hookScript = resolve(process.cwd(), 'scripts', 'git-guardrails.mjs');
const suiteRoot = mkdtempSync(join(tmpdir(), 'omc-state-cross-root-'));
const saved = new Map<string, string | undefined>(
  ['HOME', 'OMC_STATE_DIR', 'OMC_GIT_GUARDRAILS'].map((name) => [name, process.env[name]]),
);
const previousCwd = process.cwd();

let sequence = 0;
let home: string;
let repo: string;

function restoreEnv(): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function makeGitRepo(path: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q', path]);
  return path;
}

function homeStatePath(id = SESSION): string {
  return join(home, '.omc', 'state', 'sessions', id, 'ralph-state.json');
}

function repoStatePath(id = SESSION): string {
  return join(repo, '.omc', 'state', 'sessions', id, 'ralph-state.json');
}

function writeState(path: string, state: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ active: true, ...state }));
}

function clearRalph(workingDirectory?: string, sessionId = SESSION) {
  return stateClearTool.handler({ mode: 'ralph', session_id: sessionId, ...(workingDirectory ? { workingDirectory } : {}) });
}

// Runs the git guardrail hook the way the agent does: a Bash payload on stdin, with the session and the directory of the command.
function runGuard(command: string, cwd: string): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const env = { ...process.env };
    delete env.OMC_GIT_GUARDRAILS;
    const child = spawn('node', [hookScript], { cwd, env, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stderr }));
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd, session_id: SESSION }));
  });
}

function textOf(result: { content: Array<{ text?: string }> }): string {
  return result.content.map((part) => part.text ?? '').join('\n');
}

beforeEach(() => {
  sequence += 1;
  // HOME is a plain, non-git directory; the repository is a sibling under the same temporary root.
  home = join(suiteRoot, `home-${sequence}`);
  mkdirSync(home, { recursive: true });
  repo = makeGitRepo(join(suiteRoot, `repo-${sequence}`));
  process.env.HOME = home;
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_GIT_GUARDRAILS;
  busy.dir = undefined;
  process.chdir(home);
  clearWorktreeCache();
});

afterEach(() => {
  process.chdir(previousCwd);
  restoreEnv();
  busy.dir = undefined;
  clearWorktreeCache();
});

afterAll(() => {
  rmSync(suiteRoot, { recursive: true, force: true });
});

describe('state_clear of ralph state named at another repository', () => {
  it('#5589: one call clears the start directory and the repository when each copy names its own project', async () => {
    writeState(homeStatePath(), { session_id: SESSION, project_path: home });
    writeState(repoStatePath(), { session_id: SESSION, project_path: repo });

    const result = await clearRalph(repo);

    expect(result.isError).toBeFalsy();
    expect(existsSync(repoStatePath())).toBe(false);
    expect(existsSync(homeStatePath())).toBe(false);
  });

  it('#5589: clears the project_path root without an explicit workingDirectory', async () => {
    writeState(homeStatePath(), { session_id: SESSION, project_path: repo });
    writeState(repoStatePath(), { session_id: SESSION, project_path: repo });

    const result = await clearRalph();

    expect(result.isError).toBeFalsy();
    expect(existsSync(repoStatePath())).toBe(false);
    expect(existsSync(homeStatePath())).toBe(false);
  });

  it('refuses a session without its own state at home that names a foreign id, and leaves the foreign file', async () => {
    writeState(homeStatePath(OTHER), { session_id: OTHER, project_path: home });
    writeState(repoStatePath('sess-foreign'), { session_id: 'sess-foreign', project_path: repo });

    const result = await clearRalph(repo, 'sess-foreign');

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('belongs to a different repository');
    expect(existsSync(repoStatePath('sess-foreign'))).toBe(true);
    expect(existsSync(homeStatePath(OTHER))).toBe(true);
  });

  it('refuses when the home state of this session names another project, and keeps both files', async () => {
    const elsewhere = join(suiteRoot, `elsewhere-${sequence}`);
    writeState(homeStatePath(), { session_id: SESSION, project_path: elsewhere });
    writeState(repoStatePath(), { session_id: SESSION, project_path: repo });

    const result = await clearRalph(repo);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('belongs to a different repository');
    expect(existsSync(repoStatePath())).toBe(true);
    expect(existsSync(homeStatePath())).toBe(true);
  });

  it('keeps a foreign ownerless state and another session state, and clears this session copy in the repository', async () => {
    writeState(homeStatePath(), { session_id: SESSION, project_path: home });
    const ownerless = join(repo, '.omc', 'state', 'ralph-state.json');
    writeState(ownerless, { project_path: repo });
    writeState(repoStatePath(OTHER), { session_id: OTHER, project_path: repo });
    writeState(repoStatePath(), { session_id: SESSION, project_path: repo });

    const result = await clearRalph(repo);

    expect(result.isError).toBeFalsy();
    expect(existsSync(repoStatePath())).toBe(false);
    expect(existsSync(ownerless)).toBe(true);
    expect(existsSync(repoStatePath(OTHER))).toBe(true);
    expect(existsSync(homeStatePath())).toBe(false);
  });

  it('refuses when the repository holds no copy of this session, and leaves the home state', async () => {
    writeState(homeStatePath(), { session_id: SESSION, project_path: home });
    const ownerless = join(repo, '.omc', 'state', 'ralph-state.json');
    writeState(ownerless, { project_path: repo });
    writeState(repoStatePath(OTHER), { session_id: OTHER, project_path: repo });

    const result = await clearRalph(repo);

    expect(result.isError).toBe(true);
    expect(existsSync(ownerless)).toBe(true);
    expect(existsSync(repoStatePath(OTHER))).toBe(true);
    expect(existsSync(homeStatePath())).toBe(true);
  });

  it('clears a repository copy whose project_path is a subdirectory of the repository', async () => {
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    writeState(homeStatePath(), { session_id: SESSION, project_path: home });
    writeState(repoStatePath(), { session_id: SESSION, project_path: sub });

    const result = await clearRalph(repo);

    expect(result.isError).toBeFalsy();
    expect(existsSync(repoStatePath())).toBe(false);
    expect(existsSync(homeStatePath())).toBe(false);
  });

  it('clears a repository copy whose project_path is a symlink to the repository', async () => {
    const link = join(suiteRoot, `link-${sequence}`);
    symlinkSync(repo, link);
    writeState(homeStatePath(), { session_id: SESSION, project_path: home });
    writeState(repoStatePath(), { session_id: SESSION, project_path: link });

    const result = await clearRalph(repo);

    expect(result.isError).toBeFalsy();
    expect(existsSync(repoStatePath())).toBe(false);
    expect(existsSync(homeStatePath())).toBe(false);
  });

  it('keeps both states when the repository copy is locked by another process', async () => {
    writeState(homeStatePath(), { session_id: SESSION, project_path: home });
    writeState(repoStatePath(), { session_id: SESSION, project_path: repo });
    busy.dir = realpathSync(repo);

    const result = await clearRalph(repo);

    expect(result.isError).toBe(true);
    expect(existsSync(repoStatePath())).toBe(true);
    expect(existsSync(homeStatePath())).toBe(true);
  });

  it('refuses mode team across repositories and touches no state', async () => {
    writeState(homeStatePath(), { session_id: SESSION, project_path: home });
    writeState(repoStatePath(), { session_id: SESSION, project_path: repo });

    const result = await stateClearTool.handler({ mode: 'team', session_id: SESSION, workingDirectory: repo });

    expect(result.isError).toBe(true);
    expect(existsSync(repoStatePath())).toBe(true);
    expect(existsSync(homeStatePath())).toBe(true);
  });

  it('git push is blocked while the repository copy is active and allowed after the cross-directory clear', async () => {
    writeState(homeStatePath(), { session_id: SESSION, project_path: home });
    writeState(repoStatePath(), { session_id: SESSION, project_path: repo });

    const before = await runGuard('git push origin main', repo);
    expect(before.code).toBe(2);
    expect(before.stderr).toContain('unattended ralph run is active');

    const cleared = await clearRalph(repo);
    expect(cleared.isError).toBeFalsy();

    const after = await runGuard('git push origin main', repo);
    expect(after.code).toBe(0);
  });
});
