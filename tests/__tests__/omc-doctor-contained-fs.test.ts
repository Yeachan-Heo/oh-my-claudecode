/**
 * omc-doctor contained-fs (#5325): reports whether native/contained-fs-<platform>-<arch>.node exists in the package the script belongs to,
 * and the build command for that package when it does not.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = join(import.meta.dirname, '../../scripts/omc-doctor.mjs');
const BINARY = `contained-fs-${process.platform}-${process.arch}.node`;
const roots: string[] = [];

function installedPackage(name = 'oh-my-claude-sisyphus') {
  const root = mkdtempSync(join(tmpdir(), 'omc-doctor-cfs-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'native'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name }));
  copyFileSync(SCRIPT, join(root, 'scripts', 'omc-doctor.mjs'));
  return root;
}

function run(root: string) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'omc-doctor.mjs'), 'contained-fs'], { cwd: tmpdir(), encoding: 'utf-8' });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The build script skips every platform but darwin unless it gets --force (scripts/build-contained-fs.mjs).
const FORCE = process.platform === 'darwin' ? '' : ' --force';

describe('omc-doctor contained-fs', () => {
  it('reports a missing module and the build command of that package', () => {
    const root = installedPackage();
    const result = run(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      `contained-fs: missing at ${join(root, 'native', BINARY)}\nTo build it, run: node "${join(root, 'scripts', 'build-contained-fs.mjs')}"${FORCE}\n`,
    );
  });

  it('reports a built module as present', () => {
    const root = installedPackage();
    writeFileSync(join(root, 'native', BINARY), '');
    const result = run(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`contained-fs: present at ${join(root, 'native', BINARY)}\n`);
  });

  it('checks only the OMC package, not another package.json above the script', () => {
    const root = installedPackage('something-else');
    const result = run(root);
    expect(result.stdout).not.toContain(join(root, 'native'));
  });
});
