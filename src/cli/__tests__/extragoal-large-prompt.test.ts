import { afterAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseAskArgs } from '../ask.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER = pathToFileURL(join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const REVIEW_TIMEOUT_MS = 120_000;
// The CLI reads its settings from CLAUDE_CONFIG_DIR. The spawned runs use this empty directory, not the developer's.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), 'omc-extragoal-large-config-'));
afterAll(() => rmSync(CONFIG_DIR, { recursive: true, force: true }));
// A Windows command line holds 32 767 characters (CreateProcess); cmd.exe runs a line of at most 8 191.
const WINDOWS_COMMAND_LINE_LIMIT = 32_767;
const CMD_EXE_LINE_LIMIT = 8_191;
// Four files of about 12 000 bytes: the diff is about 48 000 bytes, above the Windows command-line limit, and each file is under
// the 24 000-character per-file diff budget of the gate.
const LARGE_FILES = 4;
const ROWS_PER_FILE = 275;

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function git(cwd: string, ...args: string[]): void {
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
}

function largeFile(index: number): string {
  return Array.from({ length: ROWS_PER_FILE }, (_, row) => `file ${index} row ${String(row).padStart(3, '0')} ${'x'.repeat(28)}`)
    .join('\n') + '\n';
}

// `main` with one commit; `feature` adds the large files in one commit, so the review diff holds all of them.
function makeRepo(root: string): void {
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), 'base\n', 'utf8');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  git(root, 'checkout', '-q', '-b', 'feature');
  mkdirSync(join(root, 'src'), { recursive: true });
  for (let i = 0; i < LARGE_FILES; i += 1) {
    writeFileSync(join(root, 'src', `large-${i}.txt`), largeFile(i), 'utf8');
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'add large files');
}

// Fake reviewer: reads the prompt from stdin and answers GO with a citation the gate accepts. FAKE_PROMPT_COPY keeps the prompt it
// read and FAKE_ARGV_FILE its argument list. FAKE_ENV_FILE records whether OMC_ASK_ORIGINAL_TASK is set. On Windows the script sits beside a .cmd shim, as an npm bin does.
function writeFakeProvider(dir: string, provider: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const script = join(binDir, provider);
  writeFileSync(script, [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    'const argv = process.argv.slice(2);',
    "if (argv[0] === '--version') { process.stdout.write('fake\\n'); process.exit(0); }",
    "let prompt = '';",
    "try { prompt = fs.readFileSync(0, 'utf8'); } catch { prompt = ''; }",
    "if (process.env.FAKE_PROMPT_COPY) fs.writeFileSync(process.env.FAKE_PROMPT_COPY, prompt);",
    "if (process.env.FAKE_ARGV_FILE) fs.writeFileSync(process.env.FAKE_ARGV_FILE, JSON.stringify(argv));",
    "if (process.env.FAKE_ENV_FILE) fs.writeFileSync(process.env.FAKE_ENV_FILE, 'OMC_ASK_ORIGINAL_TASK' in process.env ? 'set' : 'unset');",
    "const token = (prompt.match(/INPUT TOKEN: (\\S+)/) || [])[1] || 'missing';",
    "process.stdout.write(['TOKEN: ' + token, 'VERDICT: GO', 'SOURCE: src/large-0.txt:1', 'SUMMARY: reviewed'].join('\\n') + '\\n');",
    '',
  ].join('\n'), 'utf8');
  chmodSync(script, 0o755);
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, `${provider}.cmd`), [
      '@ECHO off',
      'SETLOCAL',
      'SET "dp0=%~dp0"',
      `node "%dp0%\\${provider}" %*`,
      '',
    ].join('\r\n'), 'utf8');
  }
  return binDir;
}

function runCli(root: string, args: readonly string[], env: Record<string, string>): CliResult {
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CLAUDECODE: '', CLAUDE_CONFIG_DIR: CONFIG_DIR, ...env },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function review(root: string, binDir: string, env: Record<string, string>): CliResult {
  return runCli(root, ['extragoal', 'review', '--base', 'main', '--provider', 'codex'], {
    PATH: `${binDir}${delimiter}${process.env.PATH || ''}`,
    ...env,
  });
}

function withRepo<T>(fn: (root: string, binDir: string, scratch: string) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), 'omc-extragoal-large-bin-'));
  const root = mkdtempSync(join(tmpdir(), 'omc-extragoal-large-repo-'));
  try {
    makeRepo(root);
    return fn(root, writeFakeProvider(scratch, 'codex'), scratch);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe('omc extragoal review with a prompt over 32 000 characters', () => {
  it('sends the whole prompt to the reviewer on stdin and approves', () => {
    withRepo((root, binDir, scratch) => {
      const promptCopy = join(scratch, 'prompt.txt');
      const envFile = join(scratch, 'env.txt');
      const result = review(root, binDir, { FAKE_PROMPT_COPY: promptCopy, FAKE_ENV_FILE: envFile, OMC_ASK_ORIGINAL_TASK: 'caller task' });
      expect(result.status, result.stderr).toBe(0);
      // The reviewer runs without the original task, even when the caller has one: the prompt goes on stdin and ask drops the variable.
      expect(readFileSync(envFile, 'utf8')).toBe('unset');
      const prompt = readFileSync(promptCopy, 'utf8');
      expect(Buffer.byteLength(prompt)).toBeGreaterThan(WINDOWS_COMMAND_LINE_LIMIT);
      expect(prompt).toContain(`file ${LARGE_FILES - 1} row ${String(ROWS_PER_FILE - 1).padStart(3, '0')}`);
    });
  }, REVIEW_TIMEOUT_MS);

  it.runIf(process.platform === 'win32')('starts the reviewer through its .cmd shim with an argument list under the cmd.exe limit', () => {
    withRepo((root, binDir, scratch) => {
      const argvFile = join(scratch, 'argv.json');
      const result = review(root, binDir, { FAKE_ARGV_FILE: argvFile });
      expect(result.status, result.stderr).toBe(0);
      const argv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
      expect(argv.join(' ').length).toBeLessThan(CMD_EXE_LINE_LIMIT);
    });
  }, REVIEW_TIMEOUT_MS);
});

describe('omc ask --prompt-stdin', () => {
  it('takes the prompt from stdin and refuses prompt text beside it', () => {
    expect(parseAskArgs(['codex', '--read-only', '--prompt-stdin'])).toEqual({
      provider: 'codex',
      prompt: '',
      readOnly: true,
      promptFromStdin: true,
    });
    expect(() => parseAskArgs(['codex', '--prompt-stdin', 'extra text'])).toThrow(/--prompt-stdin takes the whole prompt from stdin/);
  });
});
