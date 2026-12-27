import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Repro of the git guardrails snapshot gaps (zakres PR, linie 105-137). Each case runs the real hook process with a JSON payload on stdin.
// The command text is data: it is never executed. Exit 2 means the guard refused the command; the preserved-note is the context line on stdout.
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const GUARD = join(REPO_ROOT, 'scripts', 'git-guardrails.mjs');
const DENY_STATUS = 2;
const PRESERVED = 'Dirty worktree preserved';

let root: string;
let home: string;

function git(cwd: string, args: string[]): void {
  const r = spawnSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8', timeout: 20_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr)}`);
}

// A repository with one committed file; dirty adds a tracked change and an untracked file.
function makeRepo(name: string, dirty: boolean, untrackedBytes = 0): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'a.txt'), 'committed\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['-c', 'user.email=repro@example.invalid', '-c', 'user.name=repro', 'commit', '-q', '-m', 'init']);
  if (dirty) {
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    if (untrackedBytes > 0) writeFileSync(join(dir, 'untracked.txt'), 'u'.repeat(untrackedBytes));
  }
  return dir;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 's5960-n2-snap-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// The guard as the hook starts it. Only the variables a case sets are passed; nothing is inherited from the test process.
function runGuard(cwd: string, command: string, env: Record<string, string>) {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd, session_id: 'repro-s5960-n2' });
  return spawnSync(process.execPath, [GUARD], {
    input: payload,
    env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
}

// The additionalContext line the hook prints when it lets a command through with a snapshot note.
function contextNote(stdout: string): string {
  try {
    const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: unknown } };
    const note = parsed.hookSpecificOutput?.additionalContext;
    return typeof note === 'string' ? note : '';
  } catch {
    return '';
  }
}

// [D00916] preservedNote ma podawać, że kopia jest niepełna i czego brakuje.
describe('[D00916] the preserved note states an incomplete copy', () => {
  it('[D00916] note on an incomplete snapshot says the copy is incomplete and why', () => {
    const dir = makeRepo('d00916', true, 64);
    const r = runGuard(dir, 'git reset --hard', {
      OMC_GIT_GUARDRAILS: '0',
      OMC_PRESERVE_DIRTY: '1',
      OMC_PRESERVE_MAX_BYTES: '1',
    });
    const note = contextNote(String(r.stdout));
    expect(note, `a note with the preserved path must be printed, stdout: ${String(r.stdout)}`).toContain(PRESERVED);
    expect(note, `note must say the copy is incomplete: ${note}`).toMatch(/incomplete|niepe[łl]n/i);
  }, 30_000);
});

// [D00919] Decyzję o odmowie podjąć przed migawką: odmowana komenda nie zostawia kopii.
describe('[D00919] refusal is decided before the snapshot', () => {
  it('[D00919] a refused command leaves no preserved snapshot', () => {
    const dir = makeRepo('d00919', true);
    const r = runGuard(dir, 'git reset --hard', { OMC_GIT_GUARDRAILS: '1', OMC_PRESERVE_DIRTY: '1' });
    expect(r.status, `the command must be refused, stderr: ${String(r.stderr)}`).toBe(DENY_STATUS);
    expect(String(r.stderr), 'a refused command writes no snapshot, so the refusal names none').not.toContain(PRESERVED);
  }, 30_000);
});

// [D00905, D00915, D00918] Cel migawki to repozytorium, które polecenie niszczące faktycznie zmienia.
describe('[D00905, D00915, D00918] snapshot target follows the destructive command', () => {
  it('[D00905] a destructive command after git push in the same line is snapshotted', () => {
    const dir = makeRepo('d00905', true);
    const r = runGuard(dir, 'git push origin HEAD && git reset --hard', { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1' });
    expect(contextNote(String(r.stdout)), `reset after push must be snapshotted, stdout: ${String(r.stdout)}`).toContain(PRESERVED);
  }, 30_000);

  it('[D00915] a destructive command inside bash -c is snapshotted', () => {
    const dir = makeRepo('d00915', true);
    const r = runGuard(dir, "bash -c 'git reset --hard'", { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1' });
    expect(contextNote(String(r.stdout)), `bash -c reset must be snapshotted, stdout: ${String(r.stdout)}`).toContain(PRESERVED);
  }, 30_000);

  it('[D00918] a destructive command after cd is snapshotted in the directory it acts on', () => {
    const clean = makeRepo('d00918-root', false);
    const sub = makeRepo('d00918-sub', true);
    const r = runGuard(clean, `cd ${sub} && git reset --hard`, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1' });
    expect(contextNote(String(r.stdout)), `reset in ${sub} must be snapshotted, stdout: ${String(r.stdout)}`).toContain(PRESERVED);
  }, 30_000);
});
