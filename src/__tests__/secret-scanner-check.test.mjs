/* global process, Buffer */
/**
 * Tests for the secret scanner hint: the `secret-scan-hint` command of scripts/omc-doctor.mjs, which deepinit and the doctor
 * print. The command runs as a process, so the tests see what a user sees: the recommendation, or nothing.
 *
 * Git runs with an empty global configuration, so a core.hooksPath set on the host cannot change what the fixtures see.
 * GIT_CEILING_DIRECTORIES stops git from finding a repository above the sandbox, so a fixture outside any repository stays
 * outside one even when TMPDIR lies inside a work tree.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOCTOR = join(REPO_ROOT, 'scripts', 'omc-doctor.mjs');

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

describe('secret-scan-hint command', () => {
  it('prints a hint that names detect-secrets and gitleaks, within 400 bytes, and exits 0', () => {
    const dir = gitRepo();
    const run = runHint(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('detect-secrets');
    expect(run.stdout).toContain('gitleaks');
    expect(Buffer.byteLength(run.stdout)).toBeLessThanOrEqual(400);
  });

  it('prints nothing when a scanner is named in .pre-commit-config.yaml', () => {
    const dir = gitRepo();
    write(dir, '.pre-commit-config.yaml', 'repo: https://github.com/gitleaks/gitleaks\n');
    const run = runHint(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('prints the hint when the pre-commit configuration names no scanner', () => {
    const dir = gitRepo();
    write(dir, '.pre-commit-config.yaml', 'repos: []\n');
    expect(runHint(dir).stdout).toContain('gitleaks');
  });

  it('prints nothing when the pre-commit hook in core.hooksPath names a scanner', () => {
    const dir = gitRepo();
    spawnSync('git', ['-C', dir, 'config', 'core.hooksPath', '.githooks'], { encoding: 'utf8' });
    write(dir, '.githooks/pre-commit', 'gitleaks protect --staged\n');
    const run = runHint(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('prints nothing when .husky/pre-commit names a scanner', () => {
    const dir = gitRepo();
    write(dir, '.husky/pre-commit', 'npx secretlint --secretlintrc\n');
    expect(runHint(dir).stdout).toBe('');
  });

  it('prints nothing when an empty .secrets.baseline is there: its name is the trace', () => {
    const dir = gitRepo();
    write(dir, '.secrets.baseline', '');
    expect(runHint(dir).stdout).toBe('');
  });

  it('prints nothing when a .gitleaks.toml is there: its name is the trace', () => {
    const dir = gitRepo();
    write(dir, '.gitleaks.toml', '');
    expect(runHint(dir).stdout).toBe('');
  });

  it('prints the hint when the default pre-commit hook runs no scanner', () => {
    const dir = gitRepo();
    write(dir, '.git/hooks/pre-commit', 'npm test\n');
    expect(runHint(dir).stdout).toContain('detect-secrets');
  });

  it('prints nothing outside a git repository and exits 0', () => {
    const run = runHint(freshDir());
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('prints nothing when OMC_SECRET_HINT=0, even without a scanner', () => {
    const dir = gitRepo();
    const run = runHint(dir, { OMC_SECRET_HINT: '0' });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('runs alone: a copy of the script in a directory without the rest of the package prints the hint', () => {
    const copy = join(sandbox, 'alone', 'scripts', 'omc-doctor.mjs');
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(DOCTOR, copy);
    const env = { ...process.env };
    delete env.OMC_SECRET_HINT;
    const run = spawnSync(process.execPath, [copy, 'secret-scan-hint', gitRepo()], { encoding: 'utf8', env });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('gitleaks');
  });
});
