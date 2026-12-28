import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeCheck } from '../cli/commands/finalize.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { evaluateFinalize, evaluateFinalizeFromReceipts } from '../../scripts/lib/finalize-verdict.mjs';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { recordReview, repoState, runCheck } from '../../scripts/lib/finalize-receipts.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

const CONFIG = {
  commands: [
    { name: 'unit', run: 'true', lane: 'unit' },
    { name: 'types', run: 'true', lane: 'types-lint' },
  ],
};

let TMP = '';
let STUB_BIN = '';
let GH_LOG = '';
const ORIGINAL_PATH = process.env.PATH ?? '';

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-finalize-verdict-'));
  STUB_BIN = join(TMP, 'stub-bin');
  mkdirSync(STUB_BIN, { recursive: true });
  GH_LOG = join(TMP, 'gh-calls.log');
  // A gh stub: it logs each call and prints GH_STUB_JSON (or fails when GH_STUB_FAIL=1).
  writeFileSync(join(STUB_BIN, 'gh'), '#!/bin/sh\necho "$*" >> "$GH_STUB_LOG"\nif [ "$GH_STUB_FAIL" = "1" ]; then exit 1; fi\nprintf %s "$GH_STUB_JSON"\n');
  chmodSync(join(STUB_BIN, 'gh'), 0o755);
});

afterAll(() => {
  process.env.PATH = ORIGINAL_PATH;
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.PATH = ORIGINAL_PATH;
  process.env.GH_STUB_LOG = GH_LOG;
  delete process.env.GH_STUB_JSON;
  delete process.env.GH_STUB_FAIL;
  rmSync(GH_LOG, { force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }).trim();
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

function commit(dir: string, file: string): void {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, ['add', file]);
  git(dir, ['commit', '-q', '-m', `add ${file}`]);
}

function withGhStub<T>(json: string | undefined, fn: () => T): T {
  process.env.PATH = `${STUB_BIN}:${ORIGINAL_PATH}`;
  if (json !== undefined) process.env.GH_STUB_JSON = json;
  try {
    return fn();
  } finally {
    process.env.PATH = ORIGINAL_PATH;
    delete process.env.GH_STUB_JSON;
  }
}

async function passAll(repo: string, omcRoot: string, commands = CONFIG.commands): Promise<void> {
  for (const command of commands) await runCheck(command, { cwd: repo, omcRoot });
}

describe('finalize verdict', () => {
  it('is NOT_CONFIGURED without finalize commands', () => {
    const repo = makeRepo('not-configured');
    const result = evaluateFinalize(repo, { omcRoot: join(repo, '.omc'), config: {}, network: false });
    expect(result.verdict).toBe('NOT_CONFIGURED');
  });

  it('is COMPLETE when every command has a receipt for HEAD, and the hook variant agrees', async () => {
    const repo = makeRepo('complete');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot);
    const cli = evaluateFinalize(repo, { omcRoot, config: CONFIG, network: false });
    const hook = evaluateFinalizeFromReceipts(repo, { omcRoot, config: CONFIG });
    expect(cli).toMatchObject({ verdict: 'COMPLETE', reasons: [] });
    expect(hook).toEqual(cli);
  });

  it('is BLOCKED after a new commit and names the commands without a receipt', async () => {
    const repo = makeRepo('new-commit');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot);
    commit(repo, 'next.txt');
    const result = evaluateFinalizeFromReceipts(repo, { omcRoot, config: CONFIG });
    expect(result.verdict).toBe('BLOCKED');
    expect(result.missing).toEqual(['unit', 'types']);
    expect(result.reasons.join('\n')).toContain('command unit has no valid receipt for HEAD');
  });

  it('two repositories that share one state root keep their own receipts', async () => {
    const first = makeRepo('shared-first');
    const second = makeRepo('shared-second');
    commit(second, 'second.txt');
    const omcRoot = join(TMP, 'shared-omc');
    const config = { commands: [CONFIG.commands[0]] };
    await runCheck(CONFIG.commands[0], { cwd: first, omcRoot });
    await runCheck(CONFIG.commands[0], { cwd: second, omcRoot });
    expect(evaluateFinalizeFromReceipts(first, { omcRoot, config }).verdict).toBe('COMPLETE');
    expect(evaluateFinalizeFromReceipts(second, { omcRoot, config }).verdict).toBe('COMPLETE');
  });

  it('a command without a lane is required whatever lanes are selected', async () => {
    const repo = makeRepo('unlaned');
    const omcRoot = join(repo, '.omc');
    const config = { commands: [CONFIG.commands[0], { name: 'build', run: 'true' }] };
    await passAll(repo, omcRoot, [CONFIG.commands[0]]);
    const result = evaluateFinalizeFromReceipts(repo, { omcRoot, config, lanes: ['unit'] });
    expect(result.verdict).toBe('BLOCKED');
    expect(result.missing).toEqual(['build']);
  });

  it('one evaluation runs git status at most once, however many commands it checks', async () => {
    const repo = makeRepo('git-calls');
    const omcRoot = join(repo, '.omc');
    const commands = [0, 1, 2, 3].map((index) => ({ name: `check${index}`, run: 'true', lane: 'unit' }));
    await passAll(repo, omcRoot, commands);
    const shimDir = join(TMP, 'git-shim');
    mkdirSync(shimDir, { recursive: true });
    const log = join(TMP, 'git-calls.log');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nsub=""; expect=0; for a in "$@"; do if [ "$expect" = 1 ]; then expect=0; continue; fi; case "$a" in -c) expect=1;; -*) ;; *) sub="$a"; break;; esac; done; echo "$sub" >> "${log}"\nexec "${realGit}" "$@"\n`);
    chmodSync(join(shimDir, 'git'), 0o755);
    rmSync(log, { force: true });
    process.env.PATH = `${shimDir}:${ORIGINAL_PATH}`;
    try {
      expect(evaluateFinalizeFromReceipts(repo, { omcRoot, config: { commands } }).verdict).toBe('COMPLETE');
    } finally {
      process.env.PATH = ORIGINAL_PATH;
    }
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.filter((call) => call === 'status')).toHaveLength(1);
  });

  it('lanes select the commands that must pass; without lanes every command must pass', async () => {
    const repo = makeRepo('lanes');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot, [CONFIG.commands[0]]);
    expect(evaluateFinalizeFromReceipts(repo, { omcRoot, config: CONFIG, lanes: ['unit'] }).verdict).toBe('COMPLETE');
    const everything = evaluateFinalizeFromReceipts(repo, { omcRoot, config: CONFIG });
    expect(everything.verdict).toBe('BLOCKED');
    expect(everything.missing).toEqual(['types']);
  });

  it('is BLOCKED on a detached HEAD', async () => {
    const repo = makeRepo('detached');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot);
    git(repo, ['checkout', '-q', '--detach']);
    const result = evaluateFinalizeFromReceipts(repo, { omcRoot, config: CONFIG });
    expect(result.verdict).toBe('BLOCKED');
    expect(result.reasons.join('\n')).toContain('detached');
  });

  it('requirePr: a PR whose head is another commit is BLOCKED with a PR reason', async () => {
    const repo = makeRepo('pr-other-head');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot);
    const config = { ...CONFIG, requirePr: true };
    const result = withGhStub('{"number":7,"state":"OPEN","headRefOid":"0000000000000000000000000000000000000000"}', () => evaluateFinalize(repo, { omcRoot, config, network: true }));
    expect(result.verdict).toBe('BLOCKED');
    expect(result.reasons.join('\n')).toContain('pull request #7');
  });

  it('requirePr: an open PR for HEAD completes, and the hook then reads that PR receipt without calling gh', async () => {
    const repo = makeRepo('pr-match');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot);
    const config = { ...CONFIG, requirePr: true };
    const head = git(repo, ['rev-parse', 'HEAD']);
    const cli = withGhStub(`{"number":9,"state":"OPEN","headRefOid":"${head}"}`, () => evaluateFinalize(repo, { omcRoot, config, network: true }));
    expect(cli.verdict).toBe('COMPLETE');
    expect(readFileSync(GH_LOG, 'utf8')).toContain('pr view');
    rmSync(GH_LOG, { force: true });
    const hook = withGhStub(undefined, () => evaluateFinalizeFromReceipts(repo, { omcRoot, config }));
    expect(hook.verdict).toBe('COMPLETE');
    expect(existsSync(GH_LOG)).toBe(false);
  });

  it('requireReview: no review is BLOCKED, APPROVE completes, COMMENT blocks, OWNER_CONFIRMATION_REQUIRED is reported as such', async () => {
    const repo = makeRepo('review');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot);
    const config = { ...CONFIG, requireReview: true };
    const head = git(repo, ['rev-parse', 'HEAD']);
    expect(evaluateFinalizeFromReceipts(repo, { omcRoot, config }).verdict).toBe('BLOCKED');
    recordReview(repoState(repo, omcRoot).dir, { head, verdict: 'COMMENT', evidence: 'nits', source: 'test' });
    expect(evaluateFinalizeFromReceipts(repo, { omcRoot, config }).verdict).toBe('BLOCKED');
    recordReview(repoState(repo, omcRoot).dir, { head, verdict: 'APPROVE', evidence: 'clean', source: 'test' });
    expect(evaluateFinalizeFromReceipts(repo, { omcRoot, config }).verdict).toBe('COMPLETE');
    recordReview(repoState(repo, omcRoot).dir, { head, verdict: 'OWNER_CONFIRMATION_REQUIRED', evidence: 'policy call', source: 'test' });
    expect(evaluateFinalizeFromReceipts(repo, { omcRoot, config }).verdict).toBe('OWNER_CONFIRMATION_REQUIRED');
  });
});

describe('a command entry that cannot run blocks the verdict, and names the problem', () => {
  it.each([
    ['an unsafe name', [{ name: 'ci/unit', run: 'true' }], /plain identifier/],
    ['no run', [{ name: 'unit' }], /non-empty run/],
    ['a null entry', [null], /is not an object/],
    ['a name listed twice', [{ name: 'unit', run: 'true' }, { name: 'unit', run: 'true' }], /listed twice/],
  ])('%s', (label, commands, message) => {
    const repo = makeRepo(`invalid-${label.replace(/\W+/g, '-')}`);
    const omcRoot = join(repo, '.omc');
    const result = evaluateFinalizeFromReceipts(repo, { omcRoot, config: { commands } });
    expect(result.verdict).toBe('BLOCKED');
    expect(result.reasons.join('\n')).toMatch(message);
  });
});

describe('a malformed finalize section blocks; it is never read as NOT_CONFIGURED', () => {
  it.each([
    ['commands is a string', { commands: 'npm test' }, /finalize\.commands must be an array/],
    ['requirePr is a string', { ...CONFIG, requirePr: 'false' }, /finalize\.requirePr must be a boolean/],
    ['a misspelt key', { ...CONFIG, requirePR: true }, /finalize has an unknown key requirePR/],
  ])('%s', (label, config, message) => {
    const repo = makeRepo(`malformed-${label.replace(/\W+/g, '-')}`);
    const result = evaluateFinalizeFromReceipts(repo, { omcRoot: join(repo, '.omc'), config });
    expect(result.verdict).toBe('BLOCKED');
    expect(result.reasons.join('\n')).toMatch(message);
  });
});

describe('a pull request receipt is cleared when the network check does not see it open at HEAD', () => {
  it('a PR that is closed after an open check stops counting, so the hook blocks again', async () => {
    const repo = makeRepo('pr-closed');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot);
    const config = { ...CONFIG, requirePr: true };
    const head = git(repo, ['rev-parse', 'HEAD']);
    const receiptFile = join(repoState(repo, omcRoot).dir, 'pr.json');
    expect(withGhStub(`{"number":9,"state":"OPEN","headRefOid":"${head}"}`, () => evaluateFinalize(repo, { omcRoot, config, network: true })).verdict).toBe('COMPLETE');
    expect(existsSync(receiptFile)).toBe(true);
    const closed = withGhStub(`{"number":9,"state":"CLOSED","headRefOid":"${head}"}`, () => evaluateFinalize(repo, { omcRoot, config, network: true }));
    expect(closed.verdict).toBe('BLOCKED');
    expect(closed.reasons.join('\n')).toContain('is CLOSED');
    expect(existsSync(receiptFile)).toBe(false);
    expect(evaluateFinalizeFromReceipts(repo, { omcRoot, config }).verdict).toBe('BLOCKED');
  });

  it('a gh call that fails also clears an OPEN receipt', async () => {
    const repo = makeRepo('pr-gh-fails');
    const omcRoot = join(repo, '.omc');
    await passAll(repo, omcRoot);
    const config = { ...CONFIG, requirePr: true };
    const head = git(repo, ['rev-parse', 'HEAD']);
    const receiptFile = join(repoState(repo, omcRoot).dir, 'pr.json');
    withGhStub(`{"number":9,"state":"OPEN","headRefOid":"${head}"}`, () => evaluateFinalize(repo, { omcRoot, config, network: true }));
    expect(existsSync(receiptFile)).toBe(true);
    process.env.GH_STUB_FAIL = '1';
    try {
      const failed = withGhStub(undefined, () => evaluateFinalize(repo, { omcRoot, config, network: true }));
      expect(failed.verdict).toBe('BLOCKED');
    } finally {
      delete process.env.GH_STUB_FAIL;
    }
    expect(existsSync(receiptFile)).toBe(false);
    expect(evaluateFinalizeFromReceipts(repo, { omcRoot, config }).verdict).toBe('BLOCKED');
  });
});

describe('omc finalize check', () => {
  it('exits 0 only for COMPLETE and 1 for everything else', async () => {
    const repo = makeRepo('check');
    const omcRoot = join(repo, '.omc');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'omc.jsonc'), JSON.stringify({ finalize: CONFIG }));
    git(repo, ['add', '.claude/omc.jsonc']);
    git(repo, ['commit', '-q', '-m', 'finalize section']);
    const lines: string[] = [];
    expect(finalizeCheck({ cwd: repo, out: (line: string) => lines.push(line) })).toBe(1);
    await passAll(repo, omcRoot);
    expect(finalizeCheck({ cwd: repo, out: () => undefined })).toBe(0);
    commit(repo, 'after.txt');
    expect(finalizeCheck({ cwd: repo, lanes: ['unit'], json: true, out: () => undefined })).toBe(1);
  });

  it('exits 1 with the init hint when the section is missing', () => {
    const repo = makeRepo('check-none');
    const lines: string[] = [];
    expect(finalizeCheck({ cwd: repo, out: (line: string) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('omc finalize init');
  });
});
