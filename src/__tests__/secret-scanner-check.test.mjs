/* global process, Buffer */
/**
 * Tests for the secret scanner hint: the `secret-scan-hint` command of scripts/omc-doctor.mjs, which deepinit and the doctor
 * print. The command runs as a process, so the tests see what a user sees: the recommendation, or nothing.
 *
 * Git runs with an empty global configuration, so a core.hooksPath set on the host cannot change what the fixtures see.
 * GIT_CEILING_DIRECTORIES stops git from finding a repository above the sandbox, so a fixture outside any repository stays
 * outside one even when TMPDIR lies inside a work tree.
 *
 * The hint is opt-in: it prints only with OMC_SECRET_HINT=1. The tests that expect the hint set it; the others see silence
 * either way, so they test the trace check and not the switch.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOCTOR = join(REPO_ROOT, 'scripts', 'omc-doctor.mjs');
const ON = { OMC_SECRET_HINT: '1' };

// A preload (--require) that refuses to read a file which is not a regular file, and reports it on stderr. The doctor reads
// through its own regular-file check, so the report appears only when a read of a special file is attempted.
const SPECIAL_READ_PRELOAD = `const fs = require('fs');
const readFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  let special = false;
  try {
    special = typeof file === 'string' && !fs.statSync(file).isFile();
  } catch {
    special = false;
  }
  if (special) {
    process.stderr.write('SPECIAL-READ ' + file + '\\n');
    throw new Error('special file');
  }
  return readFileSync.call(this, file, ...rest);
};
`;

// A preload that reports the platform as win32 and, for each spawn, the Windows executable-search variable the child gets and
// the timeout it is given. It forwards the call, so the command still runs.
const WIN32_PRELOAD = `Object.defineProperty(process, 'platform', { value: 'win32' });
const childProcess = require('child_process');
const spawnSync = childProcess.spawnSync;
childProcess.spawnSync = function (command, args, options) {
  const names = Object.keys(process.env).filter((key) => key.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH');
  process.stderr.write('SPAWN ' + JSON.stringify({ command, timeout: options && options.timeout, names, values: names.map((key) => process.env[key]) }) + '\\n');
  return spawnSync.call(this, command, args, options);
};
`;

// A preload that makes git print a --git-path directory relative to the top of the work tree, whatever the directory git runs in.
// The finding behind the subdirectory tests says git before 2.31 prints it that way; git 2.47 here prints it relative to the directory,
// so the preload stands in for the older git. It appends nothing: an absolute directory is printed as it is.
const GIT_TOP_RELATIVE_PRELOAD = `const childProcess = require('child_process');
const path = require('path');
const spawnSync = childProcess.spawnSync;
childProcess.spawnSync = function (command, args, options) {
  const result = spawnSync.call(this, command, args, options);
  if (command !== 'git' || args[0] !== '-C' || !args.includes('--git-path') || result.status !== 0) return result;
  const prefix = spawnSync('git', ['-C', args[1], 'rev-parse', '--show-prefix'], { encoding: 'utf8' }).stdout.trim();
  const lines = result.stdout.split('\\n');
  const at = args.includes('--show-toplevel') ? 1 : 0;
  if (!path.isAbsolute(lines[at])) lines[at] = path.posix.normalize(path.posix.join(prefix, lines[at]));
  result.stdout = lines.join('\\n');
  return result;
};
`;

let sandbox;
let savedEnv;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'secret-scan-test-'));
  writeFileSync(join(sandbox, 'empty.gitconfig'), '');
  savedEnv = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
  };
  process.env.GIT_CONFIG_GLOBAL = join(sandbox, 'empty.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CEILING_DIRECTORIES = sandbox;
  writeFileSync(join(sandbox, 'git-top-relative.cjs'), GIT_TOP_RELATIVE_PRELOAD);
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});

let counter = 0;
function freshDir() {
  const dir = join(sandbox, `case-${counter++}`);
  mkdirSync(dir);
  return dir;
}

function gitRepo() {
  const dir = freshDir();
  const init = spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  expect(init.status).toBe(0);
  return dir;
}

function write(dir, rel, text) {
  const file = join(dir, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function runHint(dir, env = {}) {
  const childEnv = { ...process.env, ...env };
  if (!('OMC_SECRET_HINT' in env)) delete childEnv.OMC_SECRET_HINT;
  return spawnSync(process.execPath, [DOCTOR, 'secret-scan-hint', dir], { encoding: 'utf8', env: childEnv });
}

// Runs the hint with git that prints --git-path relative to the top of the work tree (see GIT_TOP_RELATIVE_PRELOAD).
function runHintTopRelativeGit(dir) {
  const preload = join(sandbox, 'git-top-relative.cjs');
  return spawnSync(process.execPath, ['--require', preload, DOCTOR, 'secret-scan-hint', dir], { encoding: 'utf8', env: { ...process.env, ...ON } });
}

describe('secret-scan-hint command', () => {
  it('prints a hint that names detect-secrets and gitleaks, within 400 bytes, and exits 0', () => {
    const dir = gitRepo();
    const run = runHint(dir, ON);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('detect-secrets');
    expect(run.stdout).toContain('gitleaks');
    expect(Buffer.byteLength(run.stdout)).toBeLessThanOrEqual(400);
  });

  it('prints nothing when OMC_SECRET_HINT is unset, even without a scanner: the hint is opt-in', () => {
    const dir = gitRepo();
    const run = runHint(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('prints nothing when a scanner is named in .pre-commit-config.yaml', () => {
    const dir = gitRepo();
    write(dir, '.pre-commit-config.yaml', 'repo: https://github.com/gitleaks/gitleaks\n');
    const run = runHint(dir, ON);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('prints the hint when the pre-commit configuration names no scanner', () => {
    const dir = gitRepo();
    write(dir, '.pre-commit-config.yaml', 'repos: []\n');
    expect(runHint(dir, ON).stdout).toContain('gitleaks');
  });

  it('prints nothing when the pre-commit hook in core.hooksPath names a scanner', () => {
    const dir = gitRepo();
    spawnSync('git', ['-C', dir, 'config', 'core.hooksPath', '.githooks'], { encoding: 'utf8' });
    write(dir, '.githooks/pre-commit', 'gitleaks protect --staged\n');
    const run = runHint(dir, ON);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('prints nothing when .husky/pre-commit names a scanner', () => {
    const dir = gitRepo();
    write(dir, '.husky/pre-commit', 'npx secretlint --secretlintrc\n');
    expect(runHint(dir, ON).stdout).toBe('');
  });

  it('prints nothing when an empty .secrets.baseline is there: its name is the trace', () => {
    const dir = gitRepo();
    write(dir, '.secrets.baseline', '');
    expect(runHint(dir, ON).stdout).toBe('');
  });

  it('prints nothing when a .gitleaks.toml is there: its name is the trace', () => {
    const dir = gitRepo();
    write(dir, '.gitleaks.toml', '');
    expect(runHint(dir, ON).stdout).toBe('');
  });

  it('prints the hint when the default pre-commit hook runs no scanner', () => {
    const dir = gitRepo();
    write(dir, '.git/hooks/pre-commit', 'npm test\n');
    expect(runHint(dir, ON).stdout).toContain('detect-secrets');
  });

  it('prints nothing outside a git repository and exits 0', () => {
    const run = runHint(freshDir(), ON);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('prints nothing when OMC_SECRET_HINT=0, even without a scanner', () => {
    const dir = gitRepo();
    const run = runHint(dir, { OMC_SECRET_HINT: '0' });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('a pre-commit hook that is a link to /dev/zero is not read: the check finishes and the hint prints', () => {
    const dir = gitRepo();
    mkdirSync(join(dir, '.husky'));
    symlinkSync('/dev/zero', join(dir, '.husky', 'pre-commit'));
    const preload = join(sandbox, 'special-read.cjs');
    writeFileSync(preload, SPECIAL_READ_PRELOAD);
    const run = spawnSync(process.execPath, ['--require', preload, DOCTOR, 'secret-scan-hint', dir], {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, ...ON },
    });
    expect(run.error).toBeUndefined();
    expect(run.stderr).not.toContain('SPECIAL-READ');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('gitleaks');
  });

  it('on win32 the git child gets NoDefaultCurrentDirectoryInExePath=1 (no other case of it) and a 5000 ms timeout', () => {
    const dir = gitRepo();
    const preload = join(sandbox, 'win32.cjs');
    writeFileSync(preload, WIN32_PRELOAD);
    const run = spawnSync(process.execPath, ['--require', preload, DOCTOR, 'secret-scan-hint', dir], {
      encoding: 'utf8',
      env: { ...process.env, ...ON, nodefaultcurrentdirectoryinexepath: '0' },
    });
    const line = run.stderr.split('\n').find((text) => text.startsWith('SPAWN '));
    expect(line === undefined ? undefined : JSON.parse(line.slice('SPAWN '.length))).toEqual({
      command: 'git',
      timeout: 5000,
      names: ['NoDefaultCurrentDirectoryInExePath'],
      values: ['1'],
    });
  });

  it('finds the trace files at the top of the repository when the directory is a subdirectory', () => {
    const dir = gitRepo();
    write(dir, '.pre-commit-config.yaml', 'repo: https://github.com/gitleaks/gitleaks\n');
    write(dir, 'packages/app/.keep', '');
    const run = runHint(join(dir, 'packages', 'app'), ON);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('from a subdirectory, a relative core.hooksPath is resolved from the top: a scanner in that hooks directory is a trace', () => {
    const dir = gitRepo();
    spawnSync('git', ['-C', dir, 'config', 'core.hooksPath', '.githooks'], { encoding: 'utf8' });
    write(dir, '.githooks/pre-commit', 'gitleaks protect --staged\n');
    write(dir, 'packages/app/.keep', '');
    const run = runHintTopRelativeGit(join(dir, 'packages', 'app'));
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('from a subdirectory, the default hooks directory is resolved from the top: a scanner in .git/hooks/pre-commit is a trace', () => {
    const dir = gitRepo();
    write(dir, '.git/hooks/pre-commit', 'gitleaks protect --staged\n');
    write(dir, 'packages/app/.keep', '');
    const run = runHintTopRelativeGit(join(dir, 'packages', 'app'));
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('from a subdirectory, an absolute core.hooksPath is used as it is: a scanner in it is a trace', () => {
    const dir = gitRepo();
    const hooks = join(dir, 'abs-hooks');
    spawnSync('git', ['-C', dir, 'config', 'core.hooksPath', hooks], { encoding: 'utf8' });
    write(dir, 'abs-hooks/pre-commit', 'gitleaks protect --staged\n');
    write(dir, 'packages/app/.keep', '');
    const run = runHintTopRelativeGit(join(dir, 'packages', 'app'));
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('runs alone: a copy of the script in a directory without the rest of the package prints the hint', () => {
    const copy = join(sandbox, 'alone', 'scripts', 'omc-doctor.mjs');
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(DOCTOR, copy);
    const env = { ...process.env, ...ON };
    const run = spawnSync(process.execPath, [copy, 'secret-scan-hint', gitRepo()], { encoding: 'utf8', env });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('gitleaks');
  });
});
