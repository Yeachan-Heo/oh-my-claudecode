import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { isReceiptValid, readReceipt, repoState, runCheck } from '../../scripts/lib/finalize-receipts.mjs';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { proposeFinalizeCommands, readProjectFinalizeSection, writeFinalizeSection } from '../../scripts/lib/finalize-config.mjs';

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

describe('finalize receipts', () => {
  it('a command that exits 0 writes a receipt that is valid for the current HEAD', async () => {
    const repo = makeRepo('ok');
    const omcRoot = join(repo, '.omc');
    const receipt = await runCheck({ name: 'unit', run: 'true', lane: 'unit' }, { cwd: repo, omcRoot });
    expect(receipt.exitCode).toBe(0);
    expect(receipt.timedOut).toBe(false);
    expect(receiptOf(repo, omcRoot, 'unit')).toMatchObject({ name: 'unit', exitCode: 0 });
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot))).toBe(true);
  });

  it('a receipt stops being valid after a new commit', async () => {
    const repo = makeRepo('new-commit');
    const omcRoot = join(repo, '.omc');
    await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    commit(repo, 'next.txt');
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot))).toBe(false);
  });

  it('a command over its time limit is killed with its child and recorded as timed out', async () => {
    const repo = makeRepo('timeout');
    const omcRoot = join(repo, '.omc');
    const started = Date.now();
    const receipt = await runCheck({ name: 'slow', run: 'sleep 60', timeoutSec: 1 }, { cwd: repo, omcRoot });
    expect(Date.now() - started).toBeLessThan(20000);
    expect(receipt.timedOut).toBe(true);
    expect(receipt.exitCode).toBeNull();
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'slow'), repoState(repo, omcRoot))).toBe(false);
  });

  it('an untracked state directory that is not ignored does not invalidate the receipt', async () => {
    const repo = makeRepo('state-dir');
    const omcRoot = join(repo, '.omc');
    await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    mkdirSync(join(omcRoot, 'state'), { recursive: true });
    writeFileSync(join(omcRoot, 'state', 'marker.json'), '{}\n');
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot))).toBe(true);
  });

  it('an uncommitted file outside the state directory invalidates the receipt', async () => {
    const repo = makeRepo('dirty');
    const omcRoot = join(repo, '.omc');
    await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    writeFileSync(join(repo, 'README.md'), 'changed\n');
    expect(isReceiptValid(receiptOf(repo, omcRoot, 'unit'), repoState(repo, omcRoot))).toBe(false);
  });

  it('receipts are written under the state root they are given, not under the repository', async () => {
    const repo = makeRepo('central');
    const omcRoot = join(TMP, 'central-state', 'project-id');
    await runCheck({ name: 'unit', run: 'true' }, { cwd: repo, omcRoot });
    expect(existsSync(join(repoState(repo, omcRoot).dir, 'receipts', 'unit.json'))).toBe(true);
    expect(existsSync(join(repo, '.omc'))).toBe(false);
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
