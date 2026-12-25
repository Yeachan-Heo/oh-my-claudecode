/* global process, URL */
// starterCommand (scripts/provider/lib/settings.cjs): the program and arguments that spawn starts for a claude or omc command.
// The platform and the PATH are parameters, so the Windows branch runs on any host. The .cmd shim is the text npm writes for a package bin.
import { afterAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const require = createRequire(import.meta.url);
const { starterCommand } = require(fileURLToPath(new URL('../../../scripts/provider/lib/settings.cjs', import.meta.url)));

const root = realpathSync(mkdtempSync(join(tmpdir(), 'starter-command-')));
const binDir = join(root, 'npm-bin');
const script = join(root, 'pkg', 'bin', 'claude.js');
const exeDir = join(root, 'exe-bin');
// The text cmd-shim writes for a package bin: the script is named relative to the shim's directory (%dp0%).
const SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  ')',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\pkg\\bin\\claude.js" %*',
].join('\r\n') + '\r\n';

mkdirSync(binDir, { recursive: true });
mkdirSync(join(root, 'pkg', 'bin'), { recursive: true });
writeFileSync(script, '');
writeFileSync(join(binDir, 'claude.cmd'), SHIM);
mkdirSync(exeDir, { recursive: true });
writeFileSync(join(exeDir, 'claude.exe'), '');

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('starterCommand', () => {
  it('a bare name on the PATH of a .cmd npm shim starts the package script with node', () => {
    const started = starterCommand('claude', ['-p', 'hi'], { platform: 'win32', env: { PATH: binDir } });
    expect(started).toEqual({ file: process.execPath, args: [script, '-p', 'hi'] });
  });

  it('a path to the .cmd shim is read the same way', () => {
    const started = starterCommand(join(binDir, 'claude.cmd'), ['x'], { platform: 'win32', env: {} });
    expect(started).toEqual({ file: process.execPath, args: [script, 'x'] });
  });

  it('a .exe is returned unchanged, found by name on the PATH or given as a path', () => {
    expect(starterCommand('claude', ['x'], { platform: 'win32', env: { PATH: exeDir } })).toEqual({ file: join(exeDir, 'claude.exe'), args: ['x'] });
    expect(starterCommand(join(exeDir, 'claude.exe'), ['x'], { platform: 'win32', env: {} })).toEqual({ file: join(exeDir, 'claude.exe'), args: ['x'] });
  });

  it('off Windows the program and arguments are returned unchanged, even for a .cmd name', () => {
    expect(starterCommand('claude.cmd', ['x'], { platform: 'linux', env: { PATH: binDir } })).toEqual({ file: 'claude.cmd', args: ['x'] });
  });

  it('a .cmd that cannot be read is an error that names the file', () => {
    // A directory with the .cmd name: reading it fails (EISDIR) on any host, the file is named in the error.
    const unreadable = join(root, 'unreadable.cmd');
    mkdirSync(unreadable);
    expect(() => starterCommand(unreadable, [], { platform: 'win32', env: {} })).toThrow(/cannot read the command shim/);
    expect(() => starterCommand(unreadable, [], { platform: 'win32', env: {} })).toThrow(unreadable);
  });

  it('a .cmd that names no JavaScript script is an error that names the file', () => {
    const noScript = join(binDir, 'nojs.cmd');
    writeFileSync(noScript, '@ECHO off\r\n"%dp0%\\nojs.bat" %*\r\n');
    expect(() => starterCommand(noScript, ['x'], { platform: 'win32', env: {} })).toThrow(/names no JavaScript script/);
    expect(() => starterCommand(noScript, ['x'], { platform: 'win32', env: {} })).toThrow(noScript);
  });

  it('a .cmd shim that names an existing .exe starts that .exe with the arguments', () => {
    writeFileSync(join(binDir, 'native.exe'), '');
    writeFileSync(join(binDir, 'native.cmd'), '@ECHO off\r\n"%dp0%\\native.exe" %*\r\n');
    expect(starterCommand(join(binDir, 'native.cmd'), ['x'], { platform: 'win32', env: {} })).toEqual({ file: join(binDir, 'native.exe'), args: ['x'] });
  });

  it('a .cmd shim that names only node.exe is refused, node.exe is not the program the shim starts', () => {
    writeFileSync(join(binDir, 'node.exe'), '');
    writeFileSync(join(binDir, 'nodeonly.cmd'), '@ECHO off\r\n"%dp0%\\node.exe" %*\r\n');
    expect(() => starterCommand(join(binDir, 'nodeonly.cmd'), [], { platform: 'win32', env: {} })).toThrow(/names no JavaScript script or executable/);
  });
});
