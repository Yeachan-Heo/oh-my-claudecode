import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(join(__dirname, '..', '..'));
const STARTER_PATH = join(REPO_ROOT, 'scripts', 'lib', 'windows-shim.mjs');
const SETTINGS_PATH = join(REPO_ROOT, 'scripts', 'provider', 'lib', 'settings.cjs');
const COMSPEC = 'C:\\Windows\\System32\\cmd.exe';

interface Invocation {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}
interface StarterModule {
  commandInvocation(
    program: string,
    args: string[],
    options?: { platform?: NodeJS.Platform; comspec?: string },
  ): Invocation;
  binScriptOf(shim: string): string | null;
  findWindowsCommand(name: string, pathValue?: string): string | null;
}
interface SettingsModule {
  installShims(profile: { shimNames: string[] }, env: Record<string, string>, options: { target: string }): string;
  starterCommand(
    program: string,
    args: string[],
    options: { platform: NodeJS.Platform; env: Record<string, string> },
  ): { file: string; args: string[] };
}

let starter: StarterModule;
let settings: SettingsModule;
let base: string;

beforeAll(async () => {
  starter = (await import(pathToFileURL(STARTER_PATH).href)) as StarterModule;
  settings = createRequire(SETTINGS_PATH)(SETTINGS_PATH) as SettingsModule;
});

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'windows-shim-')));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// The text cmd.exe reads outside double quotes: each quoted part is removed.
function outsideQuotes(line: string): string {
  return line.replace(/"[^"]*"/g, '');
}

describe('commandInvocation outside Windows', () => {
  it('starts every program as it is, a .cmd file included', () => {
    expect(starter.commandInvocation('/usr/bin/gofmt.cmd', ['a.go'], { platform: 'linux' })).toEqual({
      file: '/usr/bin/gofmt.cmd',
      args: ['a.go'],
      windowsVerbatimArguments: false,
    });
  });

  it('starts an executable as it is on Windows', () => {
    expect(starter.commandInvocation('C:\\tools\\gofmt.exe', ['C:\\p\\a.go'], { platform: 'win32' })).toEqual({
      file: 'C:\\tools\\gofmt.exe',
      args: ['C:\\p\\a.go'],
      windowsVerbatimArguments: false,
    });
  });
});

describe('commandInvocation for a .cmd or .bat file on Windows', () => {
  it('starts it through cmd.exe with every part quoted, and the line passed verbatim', () => {
    const invocation = starter.commandInvocation('C:\\tools\\gofmt.CMD', ['C:\\p\\a.go'], { platform: 'win32', comspec: COMSPEC });
    expect(invocation).toEqual({
      file: COMSPEC,
      args: ['/d', '/s', '/c', '""C:\\tools\\gofmt.CMD" "C:\\p\\a.go""'],
      windowsVerbatimArguments: true,
    });
  });

  it.each(['&', '^', ' '])('keeps a %s in a path inside the quotes, so cmd.exe reads it as text', (char) => {
    const program = `C:\\a${char}b\\tool.cmd`;
    const arg = `C:\\x${char}y.ts`;
    const invocation = starter.commandInvocation(program, [arg], { platform: 'win32', comspec: COMSPEC });
    const line = `"${program}" "${arg}"`;
    expect(invocation.args).toEqual(['/d', '/s', '/c', `"${line}"`]);
    expect(outsideQuotes(line)).not.toMatch(/[&|<>()^%!"]/);
  });

  it('keeps an & that is followed by a command inside the quotes, so no second command starts', () => {
    const arg = 'C:\\x\\a&calc.ts';
    const invocation = starter.commandInvocation('C:\\tools\\gofmt.cmd', [arg], { platform: 'win32', comspec: COMSPEC });
    const line = invocation.args[3].slice(1, -1);
    expect(line).toBe(`"C:\\tools\\gofmt.cmd" "${arg}"`);
    expect(outsideQuotes(line)).not.toMatch(/[&]/);
  });

  it.each(['%', '!', '"', '\n', '\r', '\0'])('refuses an argument with %j before cmd.exe starts', (char) => {
    expect(() => starter.commandInvocation('C:\\tools\\gofmt.cmd', [`C:\\p\\a${char}b.go`], { platform: 'win32', comspec: COMSPEC })).toThrow(
      'cannot pass',
    );
  });

  it.each(['%', '!', '"'])('refuses a program path with %j before cmd.exe starts', (char) => {
    expect(() => starter.commandInvocation(`C:\\t${char}\\gofmt.cmd`, ['a.go'], { platform: 'win32', comspec: COMSPEC })).toThrow('cannot pass');
  });

  it('starts a .bat file the same way', () => {
    const invocation = starter.commandInvocation('C:\\tools\\rubocop.bat', ['C:\\p\\a.rb'], { platform: 'win32', comspec: COMSPEC });
    expect(invocation.args).toEqual(['/d', '/s', '/c', '""C:\\tools\\rubocop.bat" "C:\\p\\a.rb""']);
  });
});

// npm's .cmd shim for a node bin, as cmd-shim writes it: the bin script is named with %dp0% relative to the shim.
function npmShim(binPath: string): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${binPath}" %*`,
    '',
  ].join('\r\n');
}

describe('commandInvocation for a package bin shim on Windows', () => {
  // A package bin's shim as npm writes it, beside node_modules/<name>/<file>. The package name is the manifest's name.
  function installBin(
    dir: string,
    manifest: Record<string, unknown>,
    file = 'bin/prettier.cjs',
    text = 'process.exitCode = 0;\n',
  ): { shim: string; script: string } {
    const name = String(manifest.name);
    const script = join(dir, 'node_modules', name, file);
    write(join(dir, 'node_modules', name, 'package.json'), JSON.stringify(manifest));
    write(script, text);
    const shim = join(dir, 'node_modules', '.bin', `${name.split('/').at(-1)}.cmd`);
    write(shim, npmShim(`..\\${name.replaceAll('/', '\\')}\\${file.replaceAll('/', '\\')}`));
    return { shim, script };
  }

  it('starts the bin script through node, not through cmd.exe', () => {
    const { shim, script } = installBin(base, { name: 'prettier', bin: { prettier: './bin/prettier.cjs' } });
    expect(starter.commandInvocation(shim, ['C:\\p\\a.ts'], { platform: 'win32', comspec: COMSPEC })).toEqual({
      file: process.execPath,
      args: [script, 'C:\\p\\a.ts'],
      windowsVerbatimArguments: false,
    });
  });

  it('starts a bin given as a single string in the bin field through node', () => {
    const { shim, script } = installBin(base, { name: 'prettier', bin: './bin/prettier.cjs' });
    expect(starter.commandInvocation(shim, ['a.ts'], { platform: 'win32' }).args).toEqual([script, 'a.ts']);
  });

  it('runs a bin in a directory whose name holds &, %, ^ and a space through node, since cmd.exe is not used', () => {
    const dir = join(base, 'a&b %c^d e');
    const { shim, script } = installBin(dir, { name: 'prettier', bin: { prettier: './bin/prettier.cjs' } });
    expect(starter.commandInvocation(shim, [join(dir, 'x&y %z^ w.ts')], { platform: 'win32' })).toEqual({
      file: process.execPath,
      args: [script, join(dir, 'x&y %z^ w.ts')],
      windowsVerbatimArguments: false,
    });
  });

  it('starts a shim whose script is not named by a bin field through cmd.exe', () => {
    const { shim } = installBin(base, { name: 'prettier' });
    expect(starter.commandInvocation(shim, ['a.ts'], { platform: 'win32', comspec: COMSPEC }).file).toBe(COMSPEC);
  });

  // oxfmt and biome ship their bin without an extension: the first line of the file decides how it runs.
  it.each([
    ['oxfmt', 'oxfmt'],
    ['@biomejs/biome', 'biome'],
  ])('starts the extensionless bin of %s through node, when its first line is a node shebang', (pkg, bin) => {
    const { shim, script } = installBin(base, { name: pkg, bin: { [bin]: `./bin/${bin}` } }, `bin/${bin}`, '#!/usr/bin/env node\nprocess.exitCode = 0;\n');
    expect(starter.commandInvocation(shim, ['format', 'a.ts'], { platform: 'win32', comspec: COMSPEC })).toEqual({
      file: process.execPath,
      args: [script, 'format', 'a.ts'],
      windowsVerbatimArguments: false,
    });
  });

  it('starts an extensionless bin whose first line is not a node shebang through cmd.exe', () => {
    const { shim } = installBin(base, { name: 'oxfmt', bin: { oxfmt: './bin/oxfmt' } }, 'bin/oxfmt', '#!/bin/sh\nexit 0\n');
    expect(starter.commandInvocation(shim, ['a.ts'], { platform: 'win32', comspec: COMSPEC }).file).toBe(COMSPEC);
  });

  it('starts an extensionless bin whose shebang names another interpreter, such as ts-node, through cmd.exe', () => {
    const { shim } = installBin(base, { name: 'ts-node', bin: { 'ts-node': './bin/ts-node' } }, 'bin/ts-node', '#!/usr/bin/env ts-node\nprocess.exitCode = 0;\n');
    expect(starter.commandInvocation(shim, ['a.ts'], { platform: 'win32', comspec: COMSPEC }).file).toBe(COMSPEC);
  });

  it('starts an extensionless bin whose node shebang has a flag through cmd.exe', () => {
    const { shim } = installBin(base, { name: 'tool', bin: { tool: './bin/tool' } }, 'bin/tool', '#!/usr/bin/env -S node --no-warnings\nprocess.exitCode = 0;\n');
    expect(starter.commandInvocation(shim, ['a.ts'], { platform: 'win32', comspec: COMSPEC }).file).toBe(COMSPEC);
  });

  it('reads a shim that names its script with %~dp0 through binScriptOf', () => {
    const { shim, script } = installBin(base, { name: 'prettier', bin: { prettier: './bin/prettier.cjs' } });
    write(shim, '@ECHO off\r\n"%~dp0\\..\\prettier\\bin\\prettier.cjs" %*\r\n');
    expect(starter.binScriptOf(shim)).toBe(script);
  });

  it('reads the bin script a shim names through binScriptOf', () => {
    const { shim, script } = installBin(base, { name: 'prettier', bin: { prettier: './bin/prettier.cjs' } });
    expect(starter.binScriptOf(shim)).toBe(script);
  });
});

// A native bin's shim as npm writes it: the .exe sits beside node_modules/<name>. `shimLine` is the line that names the .exe.
function installNativeShim(dir: string, shimLine: string): { shim: string; exe: string } {
  const exe = join(dir, 'node_modules', 'claude', 'claude.exe');
  write(exe, '');
  const shim = join(dir, 'node_modules', '.bin', 'claude.cmd');
  write(shim, `@ECHO off\r\n${shimLine}\r\n`);
  return { shim, exe };
}

describe('commandInvocation for a native .exe shim on Windows', () => {
  it('starts the .exe as it is when its line passes only %*', () => {
    const { shim, exe } = installNativeShim(base, '"%dp0%\\..\\claude\\claude.exe" %*');
    expect(starter.commandInvocation(shim, ['C:\\p\\a.ts'], { platform: 'win32', comspec: COMSPEC })).toEqual({
      file: exe,
      args: ['C:\\p\\a.ts'],
      windowsVerbatimArguments: false,
    });
  });

  it('keeps the cmd.exe route when fixed arguments stand before %*, so the shim still passes them', () => {
    const { shim } = installNativeShim(base, '"%dp0%\\..\\claude\\claude.exe" --print %*');
    const invocation = starter.commandInvocation(shim, ['a.ts'], { platform: 'win32', comspec: COMSPEC });
    expect(invocation.file).toBe(COMSPEC);
    expect(invocation.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(invocation.args[3]).toContain(shim);
  });

  it('keeps the cmd.exe route when text follows %* on the line', () => {
    const { shim } = installNativeShim(base, '"%dp0%\\..\\claude\\claude.exe" %* & pause');
    expect(starter.commandInvocation(shim, ['a.ts'], { platform: 'win32', comspec: COMSPEC }).file).toBe(COMSPEC);
  });
});

describe('starterCommand (settings.cjs) for a native .exe shim on Windows', () => {
  it('starts the .exe with the arguments when its line passes only %*', () => {
    const { shim, exe } = installNativeShim(base, '"%dp0%\\..\\claude\\claude.exe" %*');
    expect(settings.starterCommand(shim, ['x'], { platform: 'win32', env: {} })).toEqual({ file: exe, args: ['x'] });
  });

  it('refuses a shim whose line has fixed arguments before %*, since running the .exe directly would drop them', () => {
    const { shim } = installNativeShim(base, '"%dp0%\\..\\claude\\claude.exe" --print %*');
    expect(() => settings.starterCommand(shim, ['x'], { platform: 'win32', env: {} })).toThrow(/names no JavaScript script or executable/);
  });
});

describe('installShims writes claude.cmd in the UTF-8 code page', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  function withPlatform<T>(value: NodeJS.Platform, fn: () => T): T {
    Object.defineProperty(process, 'platform', { value });
    try {
      return fn();
    } finally {
      if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
    }
  }

  it('sets chcp 65001 before the first non-ASCII byte, so cmd.exe reads a target path with Polish letters', () => {
    const target = join(base, 'zażółć gęślą', 'provider-worker.cjs');
    write(target, '');
    const shims = withPlatform('win32', () =>
      settings.installShims({ shimNames: [] }, { OMC_PROVIDER_SHIM_DIR: join(base, 'shims') }, { target }),
    );
    const bytes = readFileSync(join(shims, 'claude.cmd'));
    const text = bytes.toString('utf8');
    expect(text.split('\r\n').slice(0, 2)).toEqual(['@echo off', 'chcp 65001 >nul']);
    expect(text).toContain(`"${realpathSync.native(target)}"`);
    expect(bytes.indexOf('chcp 65001')).toBeLessThan(bytes.findIndex((byte) => byte > 0x7f));
  });
});

describe('findWindowsCommand', () => {
  it('finds a name that ends in a command extension as it is, and still adds one to a bare name', () => {
    const folder = join(base, 'tools');
    write(join(folder, 'tool.cmd'), '@echo off\r\n');
    write(join(folder, 'Loud.BAT'), '');
    expect(starter.findWindowsCommand('tool.cmd', folder)).toBe(join(folder, 'tool.cmd'));
    expect(starter.findWindowsCommand('Loud.BAT', folder)).toBe(join(folder, 'Loud.BAT'));
    expect(starter.findWindowsCommand('tool', folder)).toBe(join(folder, 'tool.cmd'));
  });

  it('takes a name as it is in every PATH entry before an entry that only adds an extension to it', () => {
    const first = join(base, 'first');
    const second = join(base, 'second');
    write(join(first, 'tool.cmd.exe'), '');
    write(join(second, 'tool.cmd'), '');
    expect(starter.findWindowsCommand('tool.cmd', [first, second].join(delimiter))).toBe(join(second, 'tool.cmd'));
  });
});

// Runs only on Windows: the real cmd.exe reads a .cmd file whose path holds &, ^ and a space, and a second command written into
// the path does not start. The path holds "md ub5-marker", which would create a folder in the working directory if cmd.exe ran it.
describe.skipIf(process.platform !== 'win32')('commandInvocation with the real cmd.exe', () => {
  it('runs a .cmd file in a path with &, ^ and a space, and no command written in the path starts', () => {
    const dir = join(base, 'q&md ub5-marker^ x');
    mkdirSync(dir);
    writeFileSync(join(dir, 'tool.cmd'), '@echo off\r\n>"%~dp0out.txt" echo %1\r\n');
    const file = join(dir, 'a.go');
    const invocation = starter.commandInvocation(join(dir, 'tool.cmd'), [file]);
    const run = spawnSync(invocation.file, invocation.args, {
      cwd: base,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      windowsHide: true,
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, 'out.txt'), 'utf8')).toContain(file);
    expect(existsSync(join(base, 'ub5-marker'))).toBe(false);
  });
});
