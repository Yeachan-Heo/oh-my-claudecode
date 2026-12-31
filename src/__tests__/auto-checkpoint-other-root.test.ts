import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const AUTO_CHECKPOINT = fileURLToPath(new URL('../../scripts/lib/auto-checkpoint.mjs', import.meta.url));

interface AutoCheckpoint {
  onTurn(options: { sessionId: string; prompt: string; cwd: string; stateDir: string }): Promise<void>;
  onPreTool(options: { sessionId: string; toolName: string; cwd: string; stateDir: string }): Promise<string | undefined>;
}

const SWITCHES = ['OMC_AUTO_COMMIT', 'OMC_AUTO_COMMIT_DIRTY', 'OMC_AUTO_CHECKPOINT', 'OMC_SKIP_HOOKS'];
const saved: Record<string, string | undefined> = {};
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-checkpoint-other-root-')));
  for (const name of SWITCHES) saved[name] = process.env[name];
  process.env.OMC_AUTO_COMMIT = '1';
  // Checkpoints are off: this test covers the turn commit, and no snapshot needs the built checkpoint module.
  process.env.OMC_AUTO_CHECKPOINT = '0';
  delete process.env.OMC_AUTO_COMMIT_DIRTY;
  delete process.env.OMC_SKIP_HOOKS;
});

afterEach(() => {
  for (const name of SWITCHES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(root, { recursive: true, force: true });
});

async function loadAutoCheckpoint(): Promise<AutoCheckpoint> {
  return (await import(pathToFileURL(AUTO_CHECKPOINT).href)) as AutoCheckpoint;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function repo(prefix: string, file: string): string {
  const dir = mkdtempSync(join(root, prefix));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'user.name', 't']);
  git(dir, ['config', 'user.email', 't@t']);
  writeFileSync(join(dir, file), 'base\n');
  git(dir, ['add', file]);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

describe('auto commits: the user files of the turn repository', () => {
  it('leaves another repository of the session alone and saves the user files of the turn repository at its own first write', async () => {
    const { onPreTool, onTurn } = await loadAutoCheckpoint();
    const turnRepo = repo('turn-', 'a.txt');
    const otherRepo = repo('other-', 'b.txt');
    writeFileSync(join(turnRepo, 'a.txt'), 'user edit\n');
    writeFileSync(join(otherRepo, 'b.txt'), 'user b\n');
    const headTurn = git(turnRepo, ['rev-parse', 'HEAD']);
    const headOther = git(otherRepo, ['rev-parse', 'HEAD']);
    const stateDir = join(root, 'state');

    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: turnRepo, stateDir });
    // The first write of the turn runs in another repository, which shares the session state (a worktree, a link, a cd).
    await onPreTool({ sessionId: 's1', toolName: 'Write', cwd: otherRepo, stateDir });

    expect(git(otherRepo, ['rev-parse', 'HEAD'])).toBe(headOther);
    expect(git(otherRepo, ['status', '--porcelain'])).toContain('M b.txt');
    expect(git(turnRepo, ['rev-parse', 'HEAD'])).toBe(headTurn);
    expect(JSON.parse(readFileSync(join(stateDir, 'sessions', 's1', 'auto-checkpoint.json'), 'utf8')).saved).toBe(false);

    // The first write in the turn repository saves the user's edit apart, before the agent's change of the turn.
    await onPreTool({ sessionId: 's1', toolName: 'Write', cwd: turnRepo, stateDir });

    expect(git(turnRepo, ['log', '-1', '--format=%s'])).toBe('chore(omc): save uncommitted changes');
    expect(git(turnRepo, ['show', 'HEAD:a.txt'])).toBe('user edit');
    expect(git(turnRepo, ['status', '--porcelain'])).toBe('');
  });
});
