/* global process, Buffer */
/**
 * Tests for the secret scanner hint: scripts/lib/secret-scanner-check.mjs (the trace check) and the
 * `secret-scan-hint` command of scripts/omc-doctor.mjs (the text that deepinit and the doctor print).
 *
 * Git runs with an empty global configuration, so a core.hooksPath set on the host cannot change what
 * the fixtures see.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { checkSecretScanner } from '../../scripts/lib/secret-scanner-check.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOCTOR = join(REPO_ROOT, 'scripts', 'omc-doctor.mjs');

let sandbox;
let savedEnv;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'secret-scan-test-'));
  writeFileSync(join(sandbox, 'empty.gitconfig'), '');
  savedEnv = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = join(sandbox, 'empty.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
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

describe('checkSecretScanner', () => {
  it('reports no scanner in an empty repository', () => {
    const dir = gitRepo();
    expect(checkSecretScanner(dir)).toEqual({ repo: true, present: false, evidence: [] });
  });

  it('finds a scanner named in .pre-commit-config.yaml', () => {
    const dir = gitRepo();
    write(dir, '.pre-commit-config.yaml', 'repos:\n  - repo: https://github.com/gitleaks/gitleaks\n    hooks:\n      - id: gitleaks\n');
    const result = checkSecretScanner(dir);
    expect(result.present).toBe(true);
    expect(result.evidence).toContain('.pre-commit-config.yaml:gitleaks');
  });

  it('reads the pre-commit hook in core.hooksPath', () => {
    const dir = gitRepo();
    spawnSync('git', ['-C', dir, 'config', 'core.hooksPath', '.githooks'], { encoding: 'utf8' });
    write(dir, '.githooks/pre-commit', 'gitleaks protect --staged\n');
    const result = checkSecretScanner(dir);
    expect(result.present).toBe(true);
    expect(result.evidence).toContain('.githooks/pre-commit:gitleaks');
  });

  it('reads .husky/pre-commit', () => {
    const dir = gitRepo();
    write(dir, '.husky/pre-commit', 'npx secretlint --secretlintrc\n');
    const result = checkSecretScanner(dir);
    expect(result.present).toBe(true);
    expect(result.evidence).toContain('.husky/pre-commit:secretlint');
  });

  it('counts an empty .secrets.baseline as a trace', () => {
    const dir = gitRepo();
    write(dir, '.secrets.baseline', '');
    const result = checkSecretScanner(dir);
    expect(result.present).toBe(true);
    expect(result.evidence).toContain('.secrets.baseline');
  });

  it('does not count a hook that runs no scanner', () => {
    const dir = gitRepo();
    write(dir, '.git/hooks/pre-commit', 'npm test\n');
    expect(checkSecretScanner(dir)).toEqual({ repo: true, present: false, evidence: [] });
  });

  it('reports no repository for a directory without git', () => {
    const dir = freshDir();
    expect(checkSecretScanner(dir)).toEqual({ repo: false, present: false, evidence: [] });
  });
});

describe('secret-scan-hint command', () => {
  it('prints a hint that names detect-secrets and gitleaks, within 400 bytes, and exits 0', () => {
    const dir = gitRepo();
    const run = runHint(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('detect-secrets');
    expect(run.stdout).toContain('gitleaks');
    expect(Buffer.byteLength(run.stdout)).toBeLessThanOrEqual(400);
  });

  it('prints nothing when a scanner is present', () => {
    const dir = gitRepo();
    write(dir, '.pre-commit-config.yaml', 'repo: https://github.com/gitleaks/gitleaks\n');
    const run = runHint(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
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
