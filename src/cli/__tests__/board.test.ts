import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
// The CLI runs from the project directory, so the tsx loader is given as an absolute URL.
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx/esm')).href;
const SPAWN_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 300_000;

let root: string;
let project: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-board-cli-'));
  project = join(root, 'project');
  home = join(root, 'home');
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  // HOME and the state dir point into the temporary tree, so no real user state is read or written.
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OMC_STATE_DIR', '');
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'pipe', windowsHide: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** One CLI process: `omc board <args>` with OMC_BOARD=1 unless `enabled` is false. */
function runBoard(args: string[], enabled = true) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, OMC_STATE_DIR: '' };
  delete env.OMC_BOARD;
  if (enabled) env.OMC_BOARD = '1';
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, 'board', ...args], {
    cwd: project,
    env,
    encoding: 'utf-8',
    timeout: SPAWN_TIMEOUT_MS,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function addTask(subject: string): string {
  const added = runBoard(['add', subject, '--json']);
  expect(added.status).toBe(0);
  return String(JSON.parse(added.stdout).id);
}

function claimToken(taskId: string, worker: string): string {
  const claimed = runBoard(['claim', taskId, '--as', worker, '--json']);
  expect(claimed.status).toBe(0);
  return (JSON.parse(claimed.stdout) as { token: string }).token;
}

describe('omc board (CLI)', () => {
  it('without OMC_BOARD=1 the command does not exist and writes nothing', () => {
    const result = runBoard(['add', 'nothing'], false);

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/unknown command/);
    expect(existsSync(getOmcRoot(project))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('the full path add, claim, done works in separate processes', () => {
    const taskId = addTask('write the notes');
    const token = claimToken(taskId, 'w1');

    const done = runBoard(['done', taskId, '--token', token]);
    expect(done.status).toBe(0);
    expect(done.stdout).toContain('submitted, not verified');

    const listed = runBoard(['list', '--json']);
    expect(listed.status).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([expect.objectContaining({ id: taskId, status: 'completed' })]);
  }, TEST_TIMEOUT_MS);

  it('a token appears only in the claim output', () => {
    const taskId = addTask('keep the secret');
    const claimed = runBoard(['claim', taskId, '--as', 'w1']);
    expect(claimed.status).toBe(0);
    const token = /token: (\S+)/.exec(claimed.stdout)?.[1];
    expect(token).toBeTruthy();

    const renewed = runBoard(['renew', taskId, '--token', token as string]);
    expect(renewed.status).toBe(0);
    expect(renewed.stdout).not.toContain(token as string);

    const listedText = runBoard(['list']);
    expect(listedText.stdout).not.toContain(token as string);
    const listedJson = runBoard(['list', '--json']);
    expect(listedJson.stdout).not.toContain(token as string);

    const done = runBoard(['done', taskId, '--token', token as string, '--json']);
    expect(done.status).toBe(0);
    expect(done.stdout).not.toContain(token as string);
  }, TEST_TIMEOUT_MS);

  it('--verify "npm test && rm x" is refused', () => {
    const refused = runBoard(['add', 'risky', '--verify', 'npm test && rm x']);
    expect(refused.status).toBe(1);

    expect(JSON.parse(runBoard(['list', '--json']).stdout)).toEqual([]);

    const accepted = runBoard(['add', 'checked', '--verify', 'npm test', '--json']);
    expect(accepted.status).toBe(0);
  }, TEST_TIMEOUT_MS);

  it('unknown id and wrong token give exit 1', () => {
    const taskId = addTask('guarded');
    const token = claimToken(taskId, 'w1');

    expect(runBoard(['done', '99', '--token', token]).status).toBe(1);
    expect(runBoard(['done', taskId, '--token', 'not-the-token']).status).toBe(1);
    expect(runBoard(['release', taskId, '--token', 'not-the-token']).status).toBe(1);

    expect(runBoard(['done', taskId, '--token', token]).status).toBe(0);
  }, TEST_TIMEOUT_MS);
});
