import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..');

// A marketplace plugin install is a copy of the repository without node_modules.
describe('CLI bundle without node_modules', () => {
  let root: string;
  let cli: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-cli-standalone-'));
    cli = join(root, 'bridge', 'cli.cjs');
    execFileSync(process.execPath, ['scripts/build-cli.mjs', cli], { cwd: repoRoot, stdio: 'pipe' });
    copyFileSync(join(repoRoot, 'package.json'), join(root, 'package.json'));
    // The bundle loads some hook libraries from the package at startup.
    cpSync(join(repoRoot, 'scripts'), join(root, 'scripts'), { recursive: true });
  }, 120_000);

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each(['--help', 'team --help', 'doctor --help'])('runs omc %s', (args) => {
    const env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), NODE_PATH: '' };
    const out = execFileSync(process.execPath, [cli, ...args.split(' ')], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    expect(out).toContain('Usage:');
  }, 70_000);
});
