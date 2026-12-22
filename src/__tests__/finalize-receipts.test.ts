import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { commandProblems, FINALIZE_LANES, isReceiptValid, pathspecOf, readReceipt, readReview, recordReview, repoState, runCheck } from '../../scripts/lib/finalize-receipts.mjs';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { proposeFinalizeCommands, readProjectFinalizeSection, stripJsonc, writeFinalizeSection } from '../../scripts/lib/finalize-config.mjs';
import { VALIDATION_LANES } from '../ultragoal/validation-policy.js';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

let TMP = '';

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-finalize-receipts-'));
});

afterAll(() => {
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' });
}

function makeRepo(name: string): string {
  const dir = join(TMP, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), 'start\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

// The receipt of one command in the state of its repository.
function receiptOf(repo: string, omcRoot: string, name: string) {
  return readReceipt(repoState(repo, omcRoot).dir, name);
}

function commit(dir: string, file: string): void {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, ['add', file]);
  git(dir, ['commit', '-q', '-m', `add ${file}`]);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Waits until the condition holds, polling for up to five seconds.
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
}

describe('finalize receipts: limits, lanes, run text, signals and the config', () => {
  it('a time limit above 2147483 seconds is refused, and 2147483 is accepted', () => {
    expect(commandProblems([{ name: 'unit', run: 'true', timeoutSec: 2147484 }])).toEqual([
      { name: 'unit', reason: expect.stringContaining('timeoutSec') },
    ]);
    expect(commandProblems([{ name: 'unit', run: 'true', timeoutSec: 2147483 }])).toEqual([]);
  });

  it('a lane that is not a validation lane is refused', () => {
    expect(commandProblems([{ name: 'unit', run: 'true', lane: 'units' }])).toEqual([
      { name: 'unit', reason: expect.stringContaining('lane') },
    ]);
  });

  it('the finalize lanes are the validation lanes', () => {
    expect([...FINALIZE_LANES]).toEqual([...VALIDATION_LANES]);
  });

  it('a receipt is not valid for a command whose run text changed', async () => {
    const repo = makeRepo('run-changed');
    const omcRoot = join(repo, '.omc');
    const receipt = await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    expect(receipt.exitCode).toBe(0);
    const state = repoState(repo, omcRoot);
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), state, { run: 'true' })).toBe(true);
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), state, { run: 'npm test' })).toBe(false);
  });

  it('SIGTERM during a run kills the command and its child, and the run rejects with no receipt', async () => {
    const repo = makeRepo('signal');
    const omcRoot = join(repo, '.omc');
    const pidFile = join(TMP, 'signal-child.pid');
    const pending = runCheck({ name: 'long', run: `sleep 60 & echo $! > ${pidFile}; wait` }, { cwd: repo, omcRoot });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
    process.emit('SIGTERM');
    await expect(pending).rejects.toThrow(/interrupted by SIGTERM/);
    const childPid = Number(readFileSync(pidFile, 'utf8'));
    await until(() => !processAlive(childPid));
    expect(processAlive(childPid)).toBe(false);
    expect(readReceipt(repoState(repo, omcRoot).dir, 'long')).toBeNull();
  });

  it('a config with a byte order mark is read like one without it', () => {
    const repo = makeRepo('bom');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'omc.jsonc'), `\uFEFF${JSON.stringify({ finalize: { commands: [{ name: 'unit', run: 'true', lane: 'unit' }] } })}`);
    expect(readProjectFinalizeSection(repo).commands).toEqual([{ name: 'unit', run: 'true', lane: 'unit' }]);
  });

  it('a config with an unknown lane is refused, and its message carries no control characters', () => {
    const repo = makeRepo('bad-config');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'omc.jsonc'), JSON.stringify({ finalize: { commands: [{ name: 'unit', run: 'true', lane: 'units' }], '\u001b]0;x\u0007': 1 } }));
    let message = '';
    try {
      readProjectFinalizeSection(repo);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('lane');
    expect(message).toContain('unknown key');
    expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });
});

describe('finalize receipts', () => {
  it('a command that exits 0 writes a receipt that is valid for the current HEAD', async () => {
    const repo = makeRepo('ok');
    const omcRoot = join(repo, '.omc');
    const receipt = await runCheck({ name: 'unit', run: 'true', lane: 'unit' }, { cwd: repo, omcRoot });
    expect(receipt.exitCode).toBe(0);
    expect(receipt.timedOut).toBe(false);
    expect(receiptOf(repo, omcRoot, 'unit')).toMatchObject({ name: 'unit', exitCode: 0 });
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot), { run: 'true' })).toBe(true);
  });

  it('a receipt stops being valid after a new commit', async () => {
    const repo = makeRepo('new-commit');
    const omcRoot = join(repo, '.omc');
    await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    commit(repo, 'next.txt');
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot), { run: 'true' })).toBe(false);
  });

  it('a command over its time limit kills its child process and is recorded as timed out', async () => {
    const repo = makeRepo('timeout');
    const omcRoot = join(repo, '.omc');
    const pidFile = join(TMP, 'timeout-child.pid');
    const run = `sleep 60 & echo $! > ${pidFile}; wait`;
    const started = Date.now();
    const receipt = await runCheck({ name: 'slow', run, timeoutSec: 1 }, { cwd: repo, omcRoot });
    expect(Date.now() - started).toBeLessThan(20000);
    expect(receipt.timedOut).toBe(true);
    expect(receipt.exitCode).toBeNull();
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'slow'), repoState(repo, omcRoot), { run })).toBe(false);
    const childPid = Number(readFileSync(pidFile, 'utf8'));
    expect(childPid).toBeGreaterThan(0);
    await until(() => !processAlive(childPid));
    expect(processAlive(childPid)).toBe(false);
  });

  it('an untracked state directory that is not ignored does not invalidate the receipt', async () => {
    const repo = makeRepo('state-dir');
    const omcRoot = join(repo, '.omc');
    await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    mkdirSync(join(omcRoot, 'state'), { recursive: true });
    writeFileSync(join(omcRoot, 'state', 'marker.json'), '{}\n');
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot), { run: 'true' })).toBe(true);
  });

  it('an uncommitted file outside the state directory invalidates the receipt', async () => {
    const repo = makeRepo('dirty');
    const omcRoot = join(repo, '.omc');
    await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    writeFileSync(join(repo, 'README.md'), 'changed\n');
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot), { run: 'true' })).toBe(false);
  });

  it('a command that leaves an untracked file outside the state directory records a change of the tree, and the receipt is not valid', async () => {
    const repo = makeRepo('tree-changed');
    const omcRoot = join(repo, '.omc');
    const receipt = await runCheck({ name: 'build', run: 'echo output > generated.txt' }, { cwd: repo, omcRoot });
    expect(receipt).toMatchObject({ exitCode: 0, changed: 'tree' });
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'build'), repoState(repo, omcRoot), { run: 'echo output > generated.txt' })).toBe(false);
  });

  it('a command that commits records a change of HEAD against the commit it started on, and the receipt is not valid', async () => {
    const repo = makeRepo('head-moved');
    const omcRoot = join(repo, '.omc');
    const start = git(repo, ['rev-parse', 'HEAD']).trim();
    const receipt = await runCheck(
      { name: 'commit', run: 'git -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m moved' },
      { cwd: repo, omcRoot },
    );
    expect(receipt).toMatchObject({ exitCode: 0, changed: 'head', head: start });
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'commit'), repoState(repo, omcRoot), { run: 'git -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m moved' })).toBe(false);
  });

  it('a receipt that cannot be written rejects with a readable error instead of throwing from the exit of the command', async () => {
    const repo = makeRepo('receipt-blocked');
    const omcRoot = join(repo, '.omc');
    const dir = repoState(repo, omcRoot).dir;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'receipts'), 'a file where the receipts directory belongs\n');
    await expect(runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot })).rejects.toThrow(/could not write the receipt of unit/);
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot), { run: 'true' })).toBe(false);
  });

  it('receipts are written under the state root they are given, not under the repository', async () => {
    const repo = makeRepo('central');
    const omcRoot = join(TMP, 'central-state', 'project-id');
    await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    expect(existsSync(join(repoState(repo, omcRoot).dir, 'receipts', 'unit.json'))).toBe(true);
    expect(existsSync(join(repo, '.omc'))).toBe(false);
  });
});

describe('finalize command names and the commands they run', () => {
  it('refuses a command name with a slash, and writes no receipt for it', async () => {
    const repo = makeRepo('name-slash');
    const omcRoot = join(repo, '.omc');
    await expect(runCheck({ name: 'ci/unit', run: 'true' }, { cwd: repo, omcRoot })).rejects.toThrow(/plain identifier/);
    expect(existsSync(join(repoState(repo, omcRoot).dir, 'receipts', 'ci', 'unit.json'))).toBe(false);
  });

  it('refuses a name that climbs out of receipts/, and leaves the stored review alone', async () => {
    const repo = makeRepo('name-traversal');
    const omcRoot = join(repo, '.omc');
    const dir = repoState(repo, omcRoot).dir;
    recordReview(dir, { head: git(repo, ['rev-parse', 'HEAD']).trim(), verdict: 'APPROVE', evidence: 'reviewed', source: 'manual' });
    await expect(runCheck({ name: '../review', run: 'true' }, { cwd: repo, omcRoot })).rejects.toThrow(/plain identifier/);
    expect(readReview(dir)).toMatchObject({ verdict: 'APPROVE' });
  });

  it('refuses a name longer than 64 characters before anything is spawned, and writes no receipt for it', async () => {
    const repo = makeRepo('name-long');
    const omcRoot = join(repo, '.omc');
    const name = 'a'.repeat(65);
    await expect(runCheck({ name, run: 'true' }, { cwd: repo, omcRoot })).rejects.toThrow(/longer than 64 characters/);
    expect(existsSync(join(repoState(repo, omcRoot).dir, 'receipts', `${name}.json`))).toBe(false);
  });

  it('accepts a name of exactly 64 characters', () => {
    expect(commandProblems([{ name: 'a'.repeat(64), run: 'true' }])).toEqual([]);
    expect(commandProblems([{ name: 'a'.repeat(65), run: 'true' }])).toEqual([{ name: 'a'.repeat(65), reason: expect.stringContaining('longer than 64') }]);
  });

  it('refuses a key of a command entry that is not name, run, lane or timeoutSec, and names the key', () => {
    expect(commandProblems([{ name: 'unit', run: 'true', timeoutsec: 30 }])).toEqual([
      { name: 'unit', reason: expect.stringContaining('"timeoutsec"') },
    ]);
    expect(commandProblems([{ name: 'unit', run: 'true', laneName: 'unit' }])).toEqual([
      { name: 'unit', reason: expect.stringContaining('"laneName"') },
    ]);
    expect(commandProblems([{ name: 'unit', run: 'true', lane: 'unit', timeoutSec: 30 }])).toEqual([]);
  });

  it('refuses an entry without a run before anything is spawned', async () => {
    const repo = makeRepo('no-run');
    await expect(runCheck({ name: 'unit' }, { cwd: repo, omcRoot: join(repo, '.omc') })).rejects.toThrow(/non-empty run/);
  });
});

describe('git calls and the commands they run ignore repository variables of the environment', () => {
  it('reads the state of the repository at its own path, whatever GIT_DIR says', () => {
    const repo = makeRepo('git-env');
    const omcRoot = join(repo, '.omc');
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(TMP, 'no-such-git-dir');
    try {
      expect(repoState(repo, omcRoot).head).toBe(head);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it('a finalize command runs without the repository variables of the environment', async () => {
    const repo = makeRepo('git-env-command');
    const omcRoot = join(repo, '.omc');
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(TMP, 'no-such-git-dir');
    try {
      const receipt = await runCheck({ name: 'gitcheck', run: 'git rev-parse --verify -q HEAD >/dev/null' }, { cwd: repo, omcRoot });
      expect(receipt.exitCode).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe('the state directory is excluded from the clean check by a git pathspec on every platform', () => {
  it('turns a relative path with Windows separators into a pathspec with forward slashes, whatever the host system', () => {
    expect(pathspecOf('.omc\\state')).toBe('.omc/state');
    expect(pathspecOf('..\\repo\\.omc')).toBe('../repo/.omc');
    expect(pathspecOf('.omc/state')).toBe('.omc/state');
  });
});

describe('project config reader', () => {
  it('stripJsonc keeps the text of a string literal, including a comma before a bracket inside it', () => {
    const text = `{ "run": "grep -E 'foo{1,}' a.ts && echo [a,]", "lanes": [1, 2,], /* gone */ "tail": [3, /* c */ ] }`;
    expect(JSON.parse(stripJsonc(text))).toEqual({ run: "grep -E 'foo{1,}' a.ts && echo [a,]", lanes: [1, 2], tail: [3] });
  });

  it('finds the project config at the repository top-level when read from a subdirectory', () => {
    const repo = makeRepo('config-subdir');
    const section = { commands: [{ name: 'unit', run: 'npm run test', lane: 'unit' }], requirePr: false, requireReview: false };
    writeFinalizeSection(repo, section);
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    expect(readProjectFinalizeSection(sub)).toEqual(section);
  });

  it('a malformed project config throws with its path instead of reading as no section', () => {
    const repo = makeRepo('config-malformed');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'omc.jsonc'), '{ "finalize": ');
    expect(() => readProjectFinalizeSection(repo)).toThrow(/omc\.jsonc cannot be read/);
  });

  it.each([
    ['commands is a string', { commands: 'npm test' }, /finalize\.commands must be an array/],
    ['commands is an object', { commands: { unit: { run: 'npm test' } } }, /finalize\.commands must be an array/],
    ['requirePr is a string', { commands: [{ name: 'unit', run: 'true' }], requirePr: 'false' }, /finalize\.requirePr must be a boolean/],
    ['requireReview is a number', { commands: [{ name: 'unit', run: 'true' }], requireReview: 1 }, /finalize\.requireReview must be a boolean/],
    ['a key is misspelt', { commands: [{ name: 'unit', run: 'true' }], requirePR: true }, /finalize has an unknown key requirePR/],
    ['a command has no run', { commands: [{ name: 'unit' }] }, /non-empty run/],
  ])('a malformed finalize section throws with its path (%s) instead of reading as no section', (label, section, message) => {
    const repo = makeRepo(`config-malformed-${label.replace(/\W+/g, '-')}`);
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'omc.jsonc'), JSON.stringify({ finalize: section }));
    expect(() => readProjectFinalizeSection(repo)).toThrow(message);
  });
});

describe('finalize init proposal and project section', () => {
  it('proposes the test, lint, typecheck and build scripts with their lanes', () => {
    const proposal = proposeFinalizeCommands({ scripts: { test: 'vitest', lint: 'eslint .', typecheck: 'tsc --noEmit', build: 'tsc' } });
    expect(proposal).toEqual([
      { name: 'unit', run: 'npm run test', lane: 'unit' },
      { name: 'lint', run: 'npm run lint', lane: 'types-lint' },
      { name: 'typecheck', run: 'npm run typecheck', lane: 'types-lint' },
      { name: 'build', run: 'npm run build' },
    ]);
  });

  it('writes the finalize section to the project config and refuses to replace an existing one', () => {
    const repo = makeRepo('init');
    const section = { commands: [{ name: 'unit', run: 'npm run test', lane: 'unit' }], requirePr: false, requireReview: false };
    writeFinalizeSection(repo, section);
    expect(readProjectFinalizeSection(repo)).toEqual(section);
    expect(readFileSync(join(repo, '.claude', 'omc.jsonc'), 'utf8')).toContain('"finalize"');
    expect(() => writeFinalizeSection(repo, section)).toThrow(/already has a finalize section/);
  });
});
