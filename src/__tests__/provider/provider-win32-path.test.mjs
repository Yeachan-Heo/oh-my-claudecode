/* global process, URL */
// Reproduces the Windows PATH defect of scripts/provider/lib/settings.cjs (resolveClaudeBinary): PATH is split on ":" only
// (Windows separates with ";" and a drive letter contains ":"), and the claude file is searched without .exe and .cmd.
// Windows only.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp } from '../provider/_helpers.mjs';

const require = createRequire(import.meta.url);
const { resolveClaudeBinary } = require(fileURLToPath(new URL('../../../scripts/provider/lib/settings.cjs', import.meta.url)));

describe.runIf(process.platform === 'win32')('provider claude binary search on Windows', () => {
  let tmp;
  beforeAll(() => { tmp = makeTmp('win32-win32-path-'); });
  afterAll(() => tmp.cleanup());

  it('claude.exe in a PATH directory is found when PATH is ";"-separated and contains drive letters', () => {
    const bin = join(tmp.dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'claude.exe'), 'not a real claude\n');
    const env = { PATH: `${bin};C:\\Windows\\System32`, HOME: tmp.home, CLAUDE_CONFIG_DIR: join(tmp.dir, 'claude-config') };
    expect(resolveClaudeBinary({}, env, null)).toBe(join(bin, 'claude.exe'));
  });
});

// The binary search with the platform faked: resolveClaudeBinary and childBinary read process.platform on each call; starterCommand takes it as a parameter.
// Shim files are written with mode 0o755: resolveClaudeBinary requires X_OK, and this suite also runs on Linux.
describe('claude binary search on a Windows PATH with the platform faked (any host)', () => {
  const { delimiter } = require('node:path');
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { starterCommand } = require(fileURLToPath(new URL('../../../scripts/provider/lib/settings.cjs', import.meta.url)));
  const { childBinary } = require(fileURLToPath(new URL('../../../scripts/provider/lib/claude-child.cjs', import.meta.url)));
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  // An npm shim that names no JavaScript script: the starter refuses it and names the file in the error.
  const SHIM_WITHOUT_SCRIPT = '@ECHO off\r\n"%dp0%\\nojs.bat" %*\r\n';
  let root;
  let cwdBefore;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'win32-path-search-')));
    cwdBefore = process.cwd();
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    process.chdir(cwdBefore);
    rmSync(root, { recursive: true, force: true });
  });

  it('resolveClaudeBinary finds claude.cmd in a quoted PATH entry and does not search the relative entry "."', () => {
    const bin = join(root, 'npm bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude.cmd'), SHIM_WITHOUT_SCRIPT, { mode: 0o755 });
    const cwd = join(root, 'cwd');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'claude.cmd'), SHIM_WITHOUT_SCRIPT, { mode: 0o755 });
    process.chdir(cwd);
    const config = { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') };
    expect(resolveClaudeBinary({}, { ...config, PATH: [`"${bin}"`, '.'].join(delimiter) }, null)).toBe(join(bin, 'claude.cmd'));
    expect(resolveClaudeBinary({}, { ...config, PATH: '.' }, null), 'a relative PATH entry is skipped by windowsPathDirs, not by the file mode').toBeNull();
  });

  it('starterCommand on win32 searches the quoted PATH entry and not the relative entry "."', () => {
    const bin = join(root, 'npm bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude.cmd'), SHIM_WITHOUT_SCRIPT, { mode: 0o755 });
    const cwd = join(root, 'cwd');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'claude.cmd'), SHIM_WITHOUT_SCRIPT, { mode: 0o755 });
    process.chdir(cwd);
    expect(() => starterCommand('claude', ['x'], { platform: 'win32', env: { PATH: [`"${bin}"`, '.'].join(delimiter) } })).toThrow(join(bin, 'claude.cmd'));
    expect(starterCommand('claude', ['x'], { platform: 'win32', env: { PATH: '.' } }), 'the file in the relative entry is not started').toEqual({ file: 'claude', args: ['x'] });
  });

  it('childBinary on win32: a bare claude file in a PATH directory is not the program, claude.cmd there is', () => {
    const bare = join(root, 'bare');
    mkdirSync(bare);
    writeFileSync(join(bare, 'claude'), '#!/bin/sh\n');
    expect(childBinary({ PATH: bare }), 'the extensionless file is not chosen').not.toBe(join(bare, 'claude'));
    const cmd = join(root, 'cmd');
    mkdirSync(cmd);
    writeFileSync(join(cmd, 'claude.cmd'), SHIM_WITHOUT_SCRIPT);
    expect(childBinary({ PATH: cmd })).toBe(join(cmd, 'claude.cmd'));
  });

  it('childBinary on win32 with a quoted PATH entry and "." finds claude.cmd in the quoted entry, not in the cwd', () => {
    const bin = join(root, 'npm bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude.cmd'), SHIM_WITHOUT_SCRIPT);
    const cwd = join(root, 'cwd');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'claude.cmd'), SHIM_WITHOUT_SCRIPT);
    process.chdir(cwd);
    expect(childBinary({ PATH: [`"${bin}"`, '.'].join(delimiter) })).toBe(join(bin, 'claude.cmd'));
  });

  it('starterCommand on win32 starts a .exe in a later PATH directory before a .cmd in an earlier one', () => {
    const cmdDir = join(root, 'cmd');
    const exeDir = join(root, 'exe');
    mkdirSync(cmdDir);
    mkdirSync(exeDir);
    writeFileSync(join(cmdDir, 'claude.cmd'), SHIM_WITHOUT_SCRIPT);
    writeFileSync(join(exeDir, 'claude.exe'), 'not a real claude\n');
    expect(starterCommand('claude', ['x'], { platform: 'win32', env: { PATH: [cmdDir, exeDir].join(delimiter) } })).toEqual({ file: join(exeDir, 'claude.exe'), args: ['x'] });
  });
});
