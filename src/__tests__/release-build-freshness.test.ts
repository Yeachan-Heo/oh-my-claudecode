import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = join(__dirname, '..', '..');
const CHECK_SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'check-release-build-freshness.mjs');
const roots: string[] = [];

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function commit(root: string, message: string): string {
  git(root, ['add', '-f', '-A']);
  git(root, ['commit', '--quiet', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

function createFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'omc-release-build-freshness-'));
  roots.push(root);
  git(root, ['init', '--quiet']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.test']);
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'dist/\nbridge/\n');
  writeFileSync(join(root, 'docs', 'CLAUDE.md'), '<!-- OMC:START -->\nfixture\n<!-- OMC:END -->\n');
  writeFileSync(join(root, 'source.txt'), 'v1\n');
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'fixture-plugin',
    version: '1.0.0',
    type: 'module',
    main: './dist/index.js',
    bin: { fixture: './bridge/cli.cjs' },
    files: ['dist', 'bridge/claude-md-coordinator.cjs'],
    scripts: { build: 'node build.mjs' },
  }, null, 2)}\n`);
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), `${JSON.stringify({
    name: 'fixture-plugin',
    version: '1.0.0',
  }, null, 2)}\n`);
  writeFileSync(join(root, 'build.mjs'), `import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const source = readFileSync('source.txt', 'utf8').trim();
const digest = createHash('sha256').update(readFileSync('docs/CLAUDE.md')).digest('hex');
mkdirSync('dist', { recursive: true });
mkdirSync('bridge', { recursive: true });
writeFileSync('dist/index.js', "export { marker } from './runtime.js';\\n");
writeFileSync('dist/runtime.js', \`export const marker = \${JSON.stringify(source)};\\n\`);
writeFileSync('bridge/cli.cjs', "module.exports = require('./claude-md-coordinator.cjs');\\n");
writeFileSync('bridge/claude-md-coordinator.cjs', \`#!/usr/bin/env node\\nif (process.argv.includes('--handshake')) process.stdout.write(JSON.stringify({ schemaVersion: 1, engineVersion: \${JSON.stringify(version)}, sourceSha256: \${JSON.stringify(digest)} }));\\n\`);
`);
  execFileSync(process.execPath, ['build.mjs'], { cwd: root, stdio: 'pipe' });
  commit(root, 'fixture release build');
  return root;
}

function run(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [CHECK_SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe('release build freshness check', () => {
  it('passes when the committed plugin runtime closure matches a fresh build', () => {
    const root = createFixture();
    const head = git(root, ['rev-parse', 'HEAD']).trim();
    const result = run(root, '--commit', head);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('release build freshness verified');
    expect(result.stdout).toContain('match a fresh build');
  });

  it('fails with the differing files and fix command when the committed build is stale', () => {
    const root = createFixture();
    writeFileSync(join(root, 'source.txt'), 'v2\n');
    const head = commit(root, 'source change without refreshing build');
    const result = run(root, '--commit', head);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('dist/runtime.js');
    expect(result.stderr).toContain('npm run build');
    expect(result.stderr).toContain('npm run plugin:shipping:stage');
    expect(readFileSync(join(root, 'dist', 'runtime.js'), 'utf8')).toContain('v2');
  });

  it('fails when a fresh closure file is missing from the committed tree', () => {
    const root = createFixture();
    git(root, ['rm', '--quiet', 'dist/runtime.js']);
    const head = commit(root, 'missing committed generated file');
    const result = run(root, '--commit', head);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('missing: dist/runtime.js');
    expect(result.stderr).toContain('npm run plugin:shipping:stage');
  });

  it('rejects a commit other than the checked-out HEAD before building', () => {
    const root = createFixture();
    const previous = git(root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(root, 'source.txt'), 'v2\n');
    commit(root, 'newer commit');
    writeFileSync(join(root, 'dist', 'runtime.js'), 'not rebuilt\n');
    const result = run(root, '--commit', previous);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`does not match --commit ${previous}`);
    expect(readFileSync(join(root, 'dist', 'runtime.js'), 'utf8')).toBe('not rebuilt\n');
  });

  it.each([
    ['a modified source file', 'source.txt'],
    ['an untracked source file', 'extra.txt'],
  ])('rejects a checkout with %s before building', (_label, file) => {
    const root = createFixture();
    writeFileSync(join(root, file), 'uncommitted\n');
    writeFileSync(join(root, 'dist', 'runtime.js'), 'not rebuilt\n');
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('requires a clean source checkout');
    expect(readFileSync(join(root, 'dist', 'runtime.js'), 'utf8')).toBe('not rebuilt\n');
  });

  it('allows uncommitted changes that are limited to generated files', () => {
    const root = createFixture();
    writeFileSync(join(root, 'dist', 'runtime.js'), 'local build output\n');
    const result = run(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('release build freshness verified');
  });

  it('rejects a failed build even when matching files are committed', () => {
    const root = createFixture();
    writeFileSync(join(root, 'build.mjs'), 'process.exit(3);\n');
    const head = commit(root, 'break the build');
    const result = run(root, '--commit', head);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm run build failed with exit 3');
    expect(result.stdout).not.toContain('release build freshness verified');
  });

  it('rejects a committed runtime file that the build no longer produces', () => {
    const root = createFixture();
    const script = readFileSync(join(root, 'build.mjs'), 'utf8');
    writeFileSync(
      join(root, 'build.mjs'),
      script.split('\n').filter(line => !line.includes("'dist/runtime.js'")).join('\n'),
    );
    const head = commit(root, 'stop building a required file');
    const result = run(root, '--commit', head);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is missing: dist/index.js -> ./runtime.js');
    expect(result.stdout).not.toContain('release build freshness verified');
  });

  it('keeps hand-written files in bridge/', () => {
    const root = createFixture();
    writeFileSync(join(root, 'bridge', 'run-mcp-server.sh'), '#!/bin/sh\n');
    const head = commit(root, 'add hand-written launcher');
    const result = run(root, '--commit', head);
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, 'bridge', 'run-mcp-server.sh'), 'utf8')).toBe('#!/bin/sh\n');
  });

  it('passes again after the refreshed closure is committed', () => {
    const root = createFixture();
    writeFileSync(join(root, 'source.txt'), 'v2\n');
    execFileSync(process.execPath, ['build.mjs'], { cwd: root, stdio: 'pipe' });
    const head = commit(root, 'source and refreshed build');
    const result = run(root, '--commit', head);
    expect(result.status).toBe(0);
  });
});
