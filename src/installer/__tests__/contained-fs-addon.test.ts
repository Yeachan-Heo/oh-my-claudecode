import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { containedFsRepairCommand } from '../../graph/runtime/native-contained-fs.js';
import { ensureContainedFsAddon } from '../contained-fs-addon.js';

const REPO = process.cwd();

describe('ensureContainedFsAddon', () => {
  let root = '';
  const savedPath = process.env.PATH;
  const savedNodeOptions = process.env.NODE_OPTIONS;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cfa-'));
  });

  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
    rmSync(root, { recursive: true, force: true });
  });

  // A package with the stub postinstall script: its run leaves a marker file.
  function stubPackage(): { pkg: string; marker: string } {
    const pkg = join(root, 'pkg');
    mkdirSync(join(pkg, 'scripts'), { recursive: true });
    const marker = join(pkg, 'ran');
    writeFileSync(join(pkg, 'scripts', 'postinstall-contained-fs.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`);
    return { pkg, marker };
  }

  // A package with the real postinstall and build scripts. A fake clang is first on PATH; it records that it ran and fails.
  // NODE_OPTIONS preloads a module that reports darwin to the child processes, so the real darwin path runs on Linux.
  function realPackage(git: boolean): { pkg: string; clangRan: string } {
    const pkg = join(root, 'pkg');
    mkdirSync(join(pkg, 'native'), { recursive: true });
    cpSync(join(REPO, 'scripts'), join(pkg, 'scripts'), { recursive: true });
    copyFileSync(join(REPO, 'native', 'contained-fs.c'), join(pkg, 'native', 'contained-fs.c'));
    if (git) mkdirSync(join(pkg, '.git'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'clang'), '#!/bin/sh\ntouch "$(dirname "$0")/clang-ran"\necho "fake clang: refusing to build" >&2\nexit 1\n');
    chmodSync(join(bin, 'clang'), 0o755);
    const preload = join(root, 'darwin-platform.mjs');
    writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "darwin" });\n');
    process.env.PATH = `${bin}:${savedPath ?? ''}`;
    process.env.NODE_OPTIONS = `${savedNodeOptions ?? ''} --import ${pathToFileURL(preload).href}`.trim();
    return { pkg, clangRan: join(bin, 'clang-ran') };
  }

  it('runs nothing when the addon is already there', () => {
    const { pkg, marker } = stubPackage();
    mkdirSync(join(pkg, 'native'), { recursive: true });
    writeFileSync(join(pkg, 'native', 'contained-fs-darwin-arm64.node'), '');
    const logs: string[] = [];
    ensureContainedFsAddon(pkg, (m) => logs.push(m), 'darwin', 'arm64');
    expect(existsSync(marker)).toBe(false);
    expect(logs).toEqual([]);
  });

  it('runs nothing off darwin', () => {
    const { pkg, marker } = stubPackage();
    const logs: string[] = [];
    ensureContainedFsAddon(pkg, (m) => logs.push(m), 'linux', 'x64');
    expect(existsSync(marker)).toBe(false);
    expect(logs).toEqual([]);
  });

  it('runs the real postinstall script on darwin and reports the repair command when the build fails', () => {
    const { pkg, clangRan } = realPackage(false);
    const logs: string[] = [];
    expect(() => ensureContainedFsAddon(pkg, (m) => logs.push(m), 'darwin', 'arm64')).not.toThrow();
    expect(existsSync(clangRan)).toBe(true);
    expect(existsSync(join(pkg, 'native', 'contained-fs-darwin-arm64.node'))).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(containedFsRepairCommand());
  });

  it('builds in a checkout that has .git: the repair run does not stop at the .git check', () => {
    const { pkg, clangRan } = realPackage(true);
    const logs: string[] = [];
    ensureContainedFsAddon(pkg, (m) => logs.push(m), 'darwin', 'arm64');
    expect(existsSync(clangRan)).toBe(true);
    expect(logs).toHaveLength(1);
  });
});
