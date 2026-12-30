import { afterAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const REVIEW_TIMEOUT_MS = 120_000;
// The CLI reads its settings from CLAUDE_CONFIG_DIR. The spawned runs use this empty directory, not the developer's.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), 'omc-extragoal-config-'));
afterAll(() => rmSync(CONFIG_DIR, { recursive: true, force: true }));

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', '-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function writeRepoFile(root: string, relative: string, content: string): void {
  const path = join(root, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

// A repository without .gitignore: `main` with one commit, `feature` with one commit that adds src/a.txt.
function makeRepo(root = mkdtempSync(join(tmpdir(), 'omc-extragoal-'))): string {
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  writeRepoFile(root, 'README.md', 'base\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  git(root, 'checkout', '-q', '-b', 'feature');
  writeRepoFile(root, 'src/a.txt', 'line one\nline two\nline three\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'feature work');
  return root;
}

// Fake provider binary: answers according to FAKE_MODE (or FAKE_SEQUENCE, one mode per call) and records each call.
// The prompt arrives on stdin (multi-line) or as the last argument; the token is read from the INPUT TOKEN line.
function writeFakeProvider(dir: string, provider: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, provider);
  writeFileSync(binPath, [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    'const env = process.env;',
    'const argv = process.argv.slice(2);',
    "if (argv[0] === '--version') { process.stdout.write('fake\\n'); process.exit(0); }",
    'let stdin = "";',
    "try { stdin = fs.readFileSync(0, 'utf8'); } catch { stdin = ''; }",
    'const prompt = stdin.length > 0 ? stdin : String(argv[argv.length - 1] ?? "");',
    "if (env.FAKE_CALLS) fs.appendFileSync(env.FAKE_CALLS, 'call\\n');",
    "if (env.FAKE_PROMPT_BYTES) fs.writeFileSync(env.FAKE_PROMPT_BYTES, String(Buffer.byteLength(prompt)));",
    "if (env.FAKE_PROMPT_COPY) fs.writeFileSync(env.FAKE_PROMPT_COPY, prompt);",
    "let mode = env.FAKE_MODE || 'go';",
    'if (env.FAKE_SEQUENCE) {',
    "  const seq = env.FAKE_SEQUENCE.split(',');",
    '  let n = 0;',
    "  try { n = Number(fs.readFileSync(env.FAKE_COUNTER, 'utf8')) || 0; } catch { n = 0; }",
    '  mode = seq[Math.min(n, seq.length - 1)];',
    "  fs.writeFileSync(env.FAKE_COUNTER, String(n + 1));",
    '}',
    "if (mode === 'write') fs.writeFileSync(require('path').join(process.cwd(), 'notes.txt'), 'written by reviewer\\n');",
    "if (mode === 'fail') { process.stderr.write('fake auth error: not logged in'); process.exit(1); }",
    'const token = (prompt.match(/INPUT TOKEN: (\\S+)/) || [])[1] || "missing";',
    "const lines = [];",
    "if (mode === 'garbage') lines.push('Analyzing the diff now.');",
    "else if (mode === 'notoken') lines.push('VERDICT: GO', 'SUMMARY: fine', 'SOURCE: src/a.txt:1');",
    "else {",
    "  lines.push(`TOKEN: ${token}`);",
    "  if (mode === 'stop') lines.push('VERDICT: STOP', 'CONCERN 1: HIGH the first line is wrong', 'SOURCE: src/a.txt:1');",
    "  else if (mode === 'go-high') lines.push('VERDICT: GO', 'CONCERN 1: HIGH a claim', 'SOURCE: src/a.txt:1');",
    "  else if (mode === 'go-nosource') lines.push('VERDICT: GO');",
    "  else if (mode === 'go-high-colon') lines.push('VERDICT: GO', 'CONCERN 1: HIGH: a claim', 'SOURCE: src/a.txt:1');",
    "  else if (mode === 'go-unweighted') lines.push('VERDICT: GO', 'CONCERN 1: a claim without a weight', 'SOURCE: src/a.txt:1');",
    "  else if (mode === 'go-source') lines.push('VERDICT: GO', 'SOURCE: ' + env.FAKE_SOURCE);",
    "  else if (mode === 'go-exit1') lines.push('VERDICT: GO', 'SOURCE: src/a.txt:1');",
    "  else lines.push('VERDICT: GO', 'SOURCE: src/a.txt:1');",
    "  lines.push('SUMMARY: reviewed');",
    '}',
    "process.stdout.write(lines.join('\\n') + '\\n');",
    "if (mode === 'go-exit1') process.exitCode = 1;",
    "process.stderr.write('fake stderr 1\\nfake stderr 2\\nfake stderr 3\\n');",
    '',
  ].join('\n'), 'utf8');
  chmodSync(binPath, 0o755);
  return binDir;
}

function runCli(root: string, args: readonly string[], env: Record<string, string> = {}): CliResult {
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CLAUDECODE: '', CLAUDE_CONFIG_DIR: CONFIG_DIR, ...env },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function reviewEnv(binDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: `${binDir}${delimiter}${process.env.PATH || ''}`, ...extra };
}

function readState(root: string): { round: number; rounds: Array<{ round: number | null; status: string; code: number; concerns: Array<{ id: string; fixed?: string }>; head: string }> } {
  // The state is read through `omc extragoal status`, so the tests do not depend on where the state file is kept.
  return JSON.parse(runCli(root, ['extragoal', 'status']).stdout);
}

// One disposition per concern of every counted round: fixed with the current HEAD. The file lives outside the repository,
// as a user's file would: a file in the tree would itself make the work tree dirty.
function writeDispositions(root: string): string {
  const head = git(root, 'rev-parse', 'HEAD');
  const state = readState(root);
  const entries = state.rounds.flatMap((r) => r.concerns.map((c) => ({ id: c.id, fixed: head })));
  const path = join(mkdtempSync(join(tmpdir(), 'omc-extragoal-disp-')), 'dispositions.json');
  writeFileSync(path, JSON.stringify(entries), 'utf8');
  return path;
}

// The one round-state file of the repository under test. Its directory is the one the gate keeps (getOmcRoot, state/extragoal).
function stateFile(root: string): string {
  const dir = join(getOmcRoot(root), 'state', 'extragoal');
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.json'));
  if (files.length !== 1) throw new Error(`expected one round-state file, found ${files.length}`);
  return join(dir, files[0]);
}

function review(root: string, binDir: string, extraArgs: string[] = [], env: Record<string, string> = {}): CliResult {
  return runCli(root, ['extragoal', 'review', '--base', 'main', '--provider', 'codex', ...extraArgs], reviewEnv(binDir, env));
}

function withRepo<T>(fn: (root: string, binDir: string, scratch: string) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), 'omc-extragoal-bin-'));
  const root = makeRepo();
  try {
    return fn(root, writeFakeProvider(scratch, 'codex'), scratch);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe('omc extragoal review', () => {
  it('exits 0 on GO with a valid citation and records round 1', () => {
    withRepo((root, binDir) => {
      const result = review(root, binDir, [], { FAKE_MODE: 'go' });
      expect(result.status).toBe(0);
      const state = readState(root);
      expect(state.round).toBe(1);
      expect(state.rounds[0]).toMatchObject({ round: 1, status: 'ok', code: 0 });
    });
  }, REVIEW_TIMEOUT_MS);

  it('exits 10 on STOP and records the concern with an id', () => {
    withRepo((root, binDir) => {
      const result = review(root, binDir, [], { FAKE_MODE: 'stop' });
      expect(result.status).toBe(10);
      const state = readState(root);
      expect(state.round).toBe(1);
      expect(state.rounds[0]).toMatchObject({ round: 1, status: 'stop', code: 10 });
      expect(state.rounds[0].concerns).toEqual([expect.objectContaining({ id: 'R1-1' })]);
    });
  }, REVIEW_TIMEOUT_MS);

  it.each([
    ['notoken', 'no TOKEN line'],
    ['go-nosource', 'GO without SOURCE'],
    ['go-high', 'GO with a HIGH concern'],
    ['go-high-colon', 'GO with a HIGH concern written as HIGH:'],
    ['go-unweighted', 'GO with a concern that has no weight'],
  ])('exits 11 for an invalid verdict (%s: %s) without using a round', (mode) => {
    withRepo((root, binDir) => {
      const result = review(root, binDir, [], { FAKE_MODE: mode });
      expect(result.status).toBe(11);
      expect(readState(root).round).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses the default branch with exit 2 and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      git(root, 'checkout', '-q', 'main');
      const calls = join(scratch, 'calls.txt');
      const result = review(root, binDir, [], { FAKE_CALLS: calls, FAKE_MODE: 'go' });
      expect(result.status).toBe(2);
      expect(existsSync(calls)).toBe(false);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses an uncommitted change with exit 2 but ignores the round state under .omc/state/', () => {
    withRepo((root, binDir) => {
      writeRepoFile(root, 'scratch.txt', 'uncommitted\n');
      expect(review(root, binDir, [], { FAKE_MODE: 'go' }).status).toBe(2);
      rmSync(join(root, 'scratch.txt'));
      writeRepoFile(root, '.omc/state/notes.txt', 'state of a previous run\n');
      expect(review(root, binDir, [], { FAKE_MODE: 'go' }).status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses the same-family provider claude without --allow-same-family', () => {
    withRepo((root, binDir, scratch) => {
      writeFakeProvider(scratch, 'claude');
      const calls = join(scratch, 'calls.txt');
      const result = runCli(root, ['extragoal', 'review', '--base', 'main', '--provider', 'claude'], reviewEnv(binDir, { FAKE_CALLS: calls }));
      expect(result.status).toBe(2);
      expect(existsSync(calls)).toBe(false);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses a provider outside the read-only list, with or without --allow-same-family, and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      const calls = join(scratch, 'calls.txt');
      const result = runCli(root, ['extragoal', 'review', '--base', 'main', '--provider', 'grok'], reviewEnv(binDir, { FAKE_CALLS: calls }));
      expect(result.status).toBe(2);
      expect(existsSync(calls)).toBe(false);
      const withFlag = runCli(root, ['extragoal', 'review', '--base', 'main', '--provider', 'grok', '--allow-same-family'], reviewEnv(binDir, { FAKE_CALLS: calls }));
      expect(withFlag.status).toBe(2);
      expect(withFlag.stderr).toMatch(/has no read-only mode/);
      expect(existsSync(calls)).toBe(false);
    });
  }, REVIEW_TIMEOUT_MS);

  it('runs rounds 1 to 3 with dispositions, then exits 13 on the fourth review', () => {
    withRepo((root, binDir, scratch) => {
      const sequence = { FAKE_SEQUENCE: 'stop,stop,stop,go', FAKE_COUNTER: join(scratch, 'counter.txt') };
      expect(review(root, binDir, [], sequence).status).toBe(10);
      expect(review(root, binDir, ['--dispositions', writeDispositions(root)], sequence).status).toBe(10);
      expect(review(root, binDir, ['--dispositions', writeDispositions(root)], sequence).status).toBe(10);
      expect(review(root, binDir, ['--dispositions', writeDispositions(root)], sequence).status).toBe(13);
      expect(readState(root).round).toBe(3);
    });
  }, REVIEW_TIMEOUT_MS * 2);

  it('requires --dispositions from round 2 on and exits 2 without it', () => {
    withRepo((root, binDir, scratch) => {
      const sequence = { FAKE_SEQUENCE: 'stop,go', FAKE_COUNTER: join(scratch, 'counter.txt') };
      expect(review(root, binDir, [], sequence).status).toBe(10);
      expect(review(root, binDir, [], sequence).status).toBe(2);
      expect(review(root, binDir, ['--dispositions', writeDispositions(root)], sequence).status).toBe(0);
      expect(readState(root).round).toBe(2);
    });
  }, REVIEW_TIMEOUT_MS * 2);

  it('exits 11 and records no round when the reviewer changes the tree before GO', () => {
    withRepo((root, binDir) => {
      expect(review(root, binDir, [], { FAKE_MODE: 'write' }).status).toBe(11);
      const state = readState(root);
      expect(state.round).toBe(0);
      expect(state.rounds[0]).toMatchObject({ round: null, status: 'stale', code: 11 });
    });
  }, REVIEW_TIMEOUT_MS);

  it('exits 12 on a PEM key in the diff and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      writeRepoFile(root, 'src/key.txt', '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'key');
      const calls = join(scratch, 'calls.txt');
      const result = review(root, binDir, [], { FAKE_CALLS: calls, FAKE_MODE: 'go' });
      expect(result.status).toBe(12);
      expect(existsSync(calls)).toBe(false);
    });
  }, REVIEW_TIMEOUT_MS);

  it('does not treat NODE_ENV=production in the diff as a secret', () => {
    withRepo((root, binDir) => {
      writeRepoFile(root, 'src/env.txt', 'NODE_ENV=production\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'env');
      expect(review(root, binDir, [], { FAKE_MODE: 'go' }).status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses a 300 KB diff with exit 14, names the omitted file, and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      const big = Array.from({ length: 30_000 }, (_, i) => `row ${i} ${'x'.repeat(4)}`).join('\n') + '\n';
      writeRepoFile(root, 'src/big.txt', big);
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'big');
      const calls = join(scratch, 'calls.txt');
      const result = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_CALLS: calls });
      expect(result.status).toBe(14);
      expect(result.stderr).toContain('src/big.txt');
      expect(existsSync(calls)).toBe(false);
      expect(readState(root).rounds).toEqual([]);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses a branch with one file over the per-file diff budget and approves once OMC_PROVIDER_ADVISOR_CAP_DIFF_FILE raises it', () => {
    withRepo((root, binDir, scratch) => {
      writeRepoFile(root, 'src/wide.txt', Array.from({ length: 2_000 }, (_, i) => `wide row ${i} ${'y'.repeat(8)}`).join('\n') + '\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'wide');
      const calls = join(scratch, 'calls.txt');
      const refused = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_CALLS: calls });
      expect(refused.status).toBe(14);
      expect(refused.stderr).toContain('src/wide.txt');
      expect(existsSync(calls)).toBe(false);
      const approved = review(root, binDir, [], { FAKE_MODE: 'go', OMC_PROVIDER_ADVISOR_CAP_DIFF_FILE: '100000' });
      expect(approved.status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS * 2);

  it('approves a branch that deletes a file, the deletion being shown under its name', () => {
    withRepo((root, binDir) => {
      git(root, 'rm', '-q', 'README.md');
      git(root, 'commit', '-q', '-m', 'drop readme');
      expect(review(root, binDir, [], { FAKE_MODE: 'go' }).status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('approves a branch whose changed files have a space or non-ASCII letters in the name', () => {
    withRepo((root, binDir) => {
      writeRepoFile(root, 'docs/My Notes.md', 'notes\n');
      writeRepoFile(root, 'src/zażółć.ts', 'export const z = 1;\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'names');
      expect(review(root, binDir, [], { FAKE_MODE: 'go' }).status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  // The rename sits on top of main, so the diff against main holds the rename alone.
  function commitRenameOnFeature(root: string, from: string, to: string, content: string): void {
    git(root, 'checkout', '-q', 'main');
    writeRepoFile(root, from, content);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'plain file');
    git(root, 'checkout', '-q', 'feature');
    git(root, 'merge', '-q', '--no-edit', 'main');
    git(root, 'mv', from, to);
    git(root, 'commit', '-q', '-m', 'rename');
  }

  it('approves a rename with no content change, the file being shown as a deletion and an addition with lines', () => {
    withRepo((root, binDir, scratch) => {
      commitRenameOnFeature(root, 'src/plain.txt', 'src/moved.txt', 'alpha\nbeta\ngamma\n');
      const promptCopy = join(scratch, 'prompt-rename.txt');
      expect(review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy }).status).toBe(0);
      expect(readFileSync(promptCopy, 'utf8')).toContain('src/moved.txt');
    });
  }, REVIEW_TIMEOUT_MS);

  it('shows a rename to a non-ASCII name under its decoded name', () => {
    withRepo((root, binDir, scratch) => {
      commitRenameOnFeature(root, 'src/plain.txt', 'src/zażółć.txt', 'alpha\nbeta\ngamma\n');
      const promptCopy = join(scratch, 'prompt-rename-utf8.txt');
      expect(review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy }).status).toBe(0);
      expect(readFileSync(promptCopy, 'utf8')).toContain('src/zażółć.txt');
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses with exit 14 a tracked file under .omc/artifacts, names it, and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      writeRepoFile(root, '.omc/artifacts/ask/x.sh', 'echo unreviewed\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'tracked artifact');
      const calls = join(scratch, 'calls-artifact.txt');
      const result = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_CALLS: calls });
      expect(result.status).toBe(14);
      expect(result.stderr).toContain('.omc/artifacts/ask/x.sh');
      expect(existsSync(calls)).toBe(false);
    });
  }, REVIEW_TIMEOUT_MS);

  it('numbers the lines after a blank context line correctly when diff.suppressBlankEmpty is set', () => {
    withRepo((root, binDir, scratch) => {
      git(root, 'checkout', '-q', 'main');
      writeRepoFile(root, 'src/blank.txt', 'alpha\n\nbeta\ngamma\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'blank base');
      git(root, 'checkout', '-q', 'feature');
      git(root, 'merge', '-q', '--no-edit', 'main');
      git(root, 'config', 'diff.suppressBlankEmpty', 'true');
      writeRepoFile(root, 'src/blank.txt', 'alpha\n\nbeta\nGAMMA\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'change after blank');
      const promptCopy = join(scratch, 'prompt-blank.txt');
      expect(review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy }).status).toBe(0);
      // GAMMA is line 4 of the new file; a dropped blank context line would number it 3.
      expect(readFileSync(promptCopy, 'utf8')).toMatch(/^\s*4\b.*GAMMA/m);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses with exit 14, not a configuration error, a branch whose prompt is over 100000 bytes after the input cap', () => {
    withRepo((root, binDir, scratch) => {
      // Each file is under the per-file character budget; together they are under the character cap but over 100000 bytes.
      for (const name of ['one', 'two', 'three']) writeRepoFile(root, `docs/${name}.md`, `${'あ'.repeat(20_000)}\n`);
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'cjk documents');
      const calls = join(scratch, 'calls-bytes.txt');
      const result = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_CALLS: calls });
      expect(result.status).toBe(14);
      expect(result.stderr).toMatch(/100000 bytes|100 KB/);
      expect(existsSync(calls)).toBe(false);
    });
  }, REVIEW_TIMEOUT_MS);

  it('shows a mode-only change with its header to the reviewer, and does not refuse it', () => {
    withRepo((root, binDir, scratch) => {
      // README.md has no hunk when only its mode changes; src/a.txt, added by the branch, carries the line the verdict cites.
      chmodSync(join(root, 'README.md'), 0o755);
      git(root, 'add', 'README.md');
      git(root, 'commit', '-q', '-m', 'make the readme executable');
      const promptCopy = join(scratch, 'prompt-mode.txt');
      expect(review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy }).status).toBe(0);
      expect(readFileSync(promptCopy, 'utf8')).toMatch(/=== diff file README\.md ===\ndiff --git a\/README\.md b\/README\.md\nold mode 100644\nnew mode 100755/);
    });
  }, REVIEW_TIMEOUT_MS);

  it('shows an empty new file with its header to the reviewer, and does not refuse it', () => {
    withRepo((root, binDir, scratch) => {
      writeRepoFile(root, 'empty.txt', '');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'empty file');
      const promptCopy = join(scratch, 'prompt-empty.txt');
      expect(review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy }).status).toBe(0);
      expect(readFileSync(promptCopy, 'utf8')).toMatch(/=== diff file empty\.txt ===\ndiff --git a\/empty\.txt b\/empty\.txt\nnew file mode 100644/);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses with exit 14 a committed binary file, names it, and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      writeFileSync(join(root, 'assets.bin'), Buffer.from([0x89, 0x50, 0x00, 0x4e, 0x47]));
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'binary');
      const calls = join(scratch, 'calls-binary.txt');
      const result = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_CALLS: calls });
      expect(result.status).toBe(14);
      expect(result.stderr).toContain('assets.bin');
      expect(existsSync(calls)).toBe(false);
    });
  }, REVIEW_TIMEOUT_MS);

  it('shows a committed project skill under .omc/skills to the reviewer', () => {
    withRepo((root, binDir, scratch) => {
      writeRepoFile(root, '.omc/skills/deploy/SKILL.md', '# Deploy\nrun the release\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'skill');
      const promptCopy = join(scratch, 'prompt-skill.txt');
      expect(review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy }).status).toBe(0);
      expect(readFileSync(promptCopy, 'utf8')).toContain('.omc/skills/deploy/SKILL.md');
    });
  }, REVIEW_TIMEOUT_MS);

  it('keeps the rounds of two repositories under one .omc-workspace marker apart', () => {
    // The marker is honoured only outside the temp directory (a sensitive root), so the workspace lives in the repository tree.
    const workspace = mkdtempSync(join(REPO_ROOT, 'omc-extragoal-ws-'));
    const scratch = mkdtempSync(join(tmpdir(), 'omc-extragoal-bin-'));
    try {
      writeFileSync(join(workspace, '.omc-workspace'), '', 'utf8');
      const api = makeRepo(join(workspace, 'api'));
      const web = makeRepo(join(workspace, 'web'));
      const binDir = writeFakeProvider(scratch, 'codex');
      expect(review(api, binDir, [], { FAKE_MODE: 'stop' }).status).toBe(10);
      // The marker is in effect: the round state lives under the workspace's .omc, and the repository has no state of its own.
      expect(existsSync(join(workspace, '.omc', 'state', 'extragoal'))).toBe(true);
      expect(existsSync(join(api, '.omc', 'state'))).toBe(false);
      expect(review(web, binDir, [], { FAKE_MODE: 'stop' }).status).toBe(10);
      expect(readState(web)).toMatchObject({ round: 1 });
      expect(readState(api)).toMatchObject({ round: 1 });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  }, REVIEW_TIMEOUT_MS * 2);

  it('explains a failed provider run and prints its stderr, though the advisor wrote an artifact', () => {
    withRepo((root, binDir) => {
      const result = review(root, binDir, [], { FAKE_MODE: 'fail' });
      expect(result.status).toBe(11);
      expect(result.stderr).toMatch(/provider codex produced no answer \(exit status 1\)/);
      expect(result.stderr).toContain('fake auth error: not logged in');
    });
  }, REVIEW_TIMEOUT_MS);

  it('does not approve when the provider exits non-zero after writing a GO answer', () => {
    withRepo((root, binDir) => {
      const result = review(root, binDir, [], { FAKE_MODE: 'go-exit1' });
      expect(result.status).toBe(11);
      expect(result.stderr).toMatch(/provider codex produced no answer \(exit status 1\)/);
      expect(readState(root).round).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('approves a branch whose only change is a mode change, citing the header line of the file', () => {
    withRepo((root, binDir) => {
      git(root, 'checkout', '-q', '-b', 'mode-only', 'main');
      chmodSync(join(root, 'README.md'), 0o755);
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'make the readme executable');
      expect(review(root, binDir, [], { FAKE_MODE: 'go-source', FAKE_SOURCE: 'README.md:1' }).status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('approves a branch whose only change deletes a file, citing a line of the deleted content', () => {
    withRepo((root, binDir) => {
      git(root, 'checkout', '-q', '-b', 'delete-only', 'main');
      git(root, 'rm', '-q', 'README.md');
      git(root, 'commit', '-q', '-m', 'delete the readme');
      expect(review(root, binDir, [], { FAKE_MODE: 'go-source', FAKE_SOURCE: 'README.md:1' }).status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('approves a branch whose only new file is empty, citing its header line', () => {
    withRepo((root, binDir) => {
      git(root, 'checkout', '-q', '-b', 'empty-only', 'main');
      writeRepoFile(root, 'empty.txt', '');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'add an empty file');
      expect(review(root, binDir, [], { FAKE_MODE: 'go-source', FAKE_SOURCE: 'empty.txt:1' }).status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('shows a file named like a section suffix under its own name, and approves a citation to it', () => {
    withRepo((root, binDir) => {
      git(root, 'checkout', '-q', '-b', 'suffix-name', 'main');
      writeRepoFile(root, 'notes (deleted)', 'alpha\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'add notes');
      expect(review(root, binDir, [], { FAKE_MODE: 'go-source', FAKE_SOURCE: 'notes (deleted):1' }).status).toBe(0);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses a round state that is not valid JSON with exit 2, and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      expect(review(root, binDir, [], { FAKE_MODE: 'stop' }).status).toBe(10);
      writeFileSync(stateFile(root), '{"round": 1, "rounds": [', 'utf8');
      const promptCopy = join(scratch, 'prompt-corrupt.txt');
      const result = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/round state unreadable/);
      expect(existsSync(promptCopy)).toBe(false);
      expect(runCli(root, ['extragoal', 'status']).status).toBe(2);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses a round state with a round that has no concerns list, with exit 2, and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      expect(review(root, binDir, [], { FAKE_MODE: 'stop' }).status).toBe(10);
      writeFileSync(stateFile(root), '{"branch":"feature","base":"main","round":1,"rounds":[{"round":1,"status":"stop"}]}', 'utf8');
      const promptCopy = join(scratch, 'prompt-no-concerns.txt');
      const result = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/without a concerns list/);
      expect(existsSync(promptCopy)).toBe(false);
      expect(runCli(root, ['extragoal', 'status']).status).toBe(2);
    });
  }, REVIEW_TIMEOUT_MS);

  it('refuses a review while another review of the branch holds the state lock, and calls no provider', () => {
    withRepo((root, binDir, scratch) => {
      expect(review(root, binDir, [], { FAKE_MODE: 'stop' }).status).toBe(10);
      const lock = acquireFileLockSync(lockPathFor(stateFile(root)));
      if (!lock) throw new Error('the test could not take the state lock');
      try {
        const promptCopy = join(scratch, 'prompt-locked.txt');
        const result = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_PROMPT_COPY: promptCopy });
        expect(result.status).toBe(2);
        expect(result.stderr).toMatch(/another review of this branch/);
        expect(existsSync(promptCopy)).toBe(false);
        expect(readState(root).round).toBe(1);
      } finally {
        releaseFileLockSync(lock);
      }
    });
  }, REVIEW_TIMEOUT_MS);

  it('counts the rounds of one branch whatever spelling --base has', () => {
    withRepo((root, binDir, scratch) => {
      const sequence = { FAKE_SEQUENCE: 'stop,go', FAKE_COUNTER: join(scratch, 'counter.txt') };
      expect(review(root, binDir, [], sequence).status).toBe(10);
      writeRepoFile(root, 'src/a.txt', 'line one\nline two fixed\nline three\n');
      git(root, 'add', 'src/a.txt');
      git(root, 'commit', '-q', '-m', 'address concern');
      const second = runCli(root, ['extragoal', 'review', '--base', 'refs/heads/main', '--provider', 'codex', '--dispositions', writeDispositions(root)], reviewEnv(binDir, sequence));
      expect(second.status).toBe(0);
      expect(readState(root)).toMatchObject({ round: 2 });
    });
  }, REVIEW_TIMEOUT_MS * 2);

  it('prints the state with omc extragoal status', () => {
    withRepo((root, binDir) => {
      review(root, binDir, [], { FAKE_MODE: 'stop' });
      const result = runCli(root, ['extragoal', 'status']);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ branch: 'feature', base: 'main', round: 1 });
    });
  }, REVIEW_TIMEOUT_MS);
});

describe('omc extragoal review, later rounds and secrets', () => {
  it('takes round 2 after a fix commit and passes the previous concern as a fixed disposition', () => {
    withRepo((root, binDir, scratch) => {
      const promptCopy = join(scratch, 'prompt-round-2.txt');
      const sequence = { FAKE_SEQUENCE: 'stop,go', FAKE_COUNTER: join(scratch, 'counter.txt'), FAKE_PROMPT_COPY: promptCopy };
      expect(review(root, binDir, [], sequence).status).toBe(10);
      writeRepoFile(root, 'src/a.txt', 'line one\nline two fixed\nline three\n');
      // Only the fix is staged: round 1 left the gate's own artifacts under .omc, which a branch must not track.
      git(root, 'add', 'src/a.txt');
      git(root, 'commit', '-q', '-m', 'address concern');
      const head = git(root, 'rev-parse', 'HEAD');
      expect(review(root, binDir, ['--dispositions', writeDispositions(root)], sequence).status).toBe(0);
      expect(readState(root).round).toBe(2);
      expect(readFileSync(promptCopy, 'utf8')).toContain(`R1-1 fixed in ${head}`);
    });
  }, REVIEW_TIMEOUT_MS * 2);

  it('refuses with exit 12 when the diff holds a secret, calls no provider, and has no waiver', () => {
    withRepo((root, binDir, scratch) => {
      writeRepoFile(root, 'src/key.txt', '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'key');
      const calls = join(scratch, 'calls.txt');
      const result = review(root, binDir, [], { FAKE_MODE: 'go', FAKE_CALLS: calls });
      expect(result.status).toBe(12);
      expect(result.stderr).toContain('secret-like text');
      expect(existsSync(calls)).toBe(false);
      expect(review(root, binDir, ['--waive-secrets'], { FAKE_MODE: 'go', FAKE_CALLS: calls }).status).toBe(2);
    });
  }, REVIEW_TIMEOUT_MS);
});

describe('extragoal skill', () => {
  const skillPath = join(REPO_ROOT, 'skills', 'extragoal', 'SKILL.md');

  it('stays within 6000 bytes and is invoked by the user only', () => {
    const source = readFileSync(skillPath, 'utf8');
    expect(Buffer.byteLength(source)).toBeLessThanOrEqual(6000);
    expect(source).toMatch(/^disable-model-invocation: true$/m);
  });

  it('tells plugin-only installs how to run the gate, as the ultragoal skill does', () => {
    expect(readFileSync(skillPath, 'utf8')).toMatch(/CLAUDE_PLUGIN_ROOT/);
  });

  it('says on the skill and in the help how the gate handles Windows', () => {
    expect(readFileSync(skillPath, 'utf8')).toMatch(/Windows/);
    expect(runCli(REPO_ROOT, ['extragoal', 'help']).stdout).toMatch(/Windows/);
  });
});
