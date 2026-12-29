import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildProviderArgs } from '../../scripts/lib/provider-args.mjs';
import { commandInvocation, findWindowsCommand } from '../../scripts/lib/windows-shim.mjs';

// Runs on every platform: the argument building and the Windows invocation are pure functions of their inputs (platform is passed).
const CMD = 'C:\\Windows\\system32\\cmd.exe';
const SHIM = 'C:\\tools\\cursor-agent.cmd';
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ask-windows-args-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('omc ask provider invocation on Windows', () => {
  it('cursor takes the prompt as one argv value', () => {
    expect(buildProviderArgs('cursor', 'hello & echo x').at(-1)).toBe('hello & echo x');
  });

  it('a .cmd provider without a package bin script starts through cmd.exe with every argument quoted', () => {
    const args = buildProviderArgs('cursor', 'hello & echo x');
    const invocation = commandInvocation(SHIM, args, { platform: 'win32', comspec: CMD });
    const line = '"C:\\tools\\cursor-agent.cmd" "--print" "--force" "--trust" "--sandbox" "disabled" "hello & echo x"';
    expect(invocation).toEqual({ file: CMD, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true });
  });

  it('a prompt cmd.exe cannot carry unchanged is refused before anything starts', () => {
    const args = buildProviderArgs('cursor', 'say "hi"');
    expect(() => commandInvocation(SHIM, args, { platform: 'win32', comspec: CMD })).toThrow('cannot pass an argument through cmd.exe: it holds a double quote');
  });

  it('doubles the backslashes that end an argument, so the closing quote is not read as escaped', () => {
    const invocation = commandInvocation(SHIM, ['--prompt-file', 'C:\\work\\'], { platform: 'win32', comspec: CMD });
    const line = '"C:\\tools\\cursor-agent.cmd" "--prompt-file" "C:\\work\\\\"';
    expect(invocation).toEqual({ file: CMD, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true });
  });

  it('an .exe provider starts as it is, with the prompt unchanged', () => {
    const args = buildProviderArgs('cursor', 'hello & echo x');
    expect(commandInvocation('C:\\tools\\cursor-agent.exe', args, { platform: 'win32' })).toEqual({
      file: 'C:\\tools\\cursor-agent.exe',
      args,
      windowsVerbatimArguments: false,
    });
  });

  it('off Windows the command is started as it is', () => {
    const args = buildProviderArgs('cursor', 'hello & echo x');
    expect(commandInvocation('cursor-agent', args, { platform: 'linux' })).toEqual({
      file: 'cursor-agent',
      args,
      windowsVerbatimArguments: false,
    });
  });

  it('findWindowsCommand finds .com and .bat files, and a PATH entry wrapped in double quotes', () => {
    const dirBat = join(root, 'bat-only');
    const dirQuoted = join(root, 'quoted dir');
    mkdirSync(dirBat, { recursive: true });
    mkdirSync(dirQuoted, { recursive: true });
    writeFileSync(join(dirBat, 'legacy-tool.bat'), '@echo off\r\n');
    writeFileSync(join(dirQuoted, 'legacy-tool.com'), '');
    expect(findWindowsCommand('legacy-tool', dirBat)).toBe(join(dirBat, 'legacy-tool.bat'));
    expect(findWindowsCommand('legacy-tool', `"${dirQuoted}"`)).toBe(join(dirQuoted, 'legacy-tool.com'));
  });

  it('findWindowsCommand takes .exe before .cmd and skips relative PATH entries', () => {
    const dirCmd = join(root, 'cmd-only');
    const dirBoth = join(root, 'both');
    mkdirSync(dirCmd, { recursive: true });
    mkdirSync(dirBoth, { recursive: true });
    writeFileSync(join(dirCmd, 'cursor-agent.cmd'), '@echo off\r\n');
    writeFileSync(join(dirBoth, 'cursor-agent.cmd'), '@echo off\r\n');
    writeFileSync(join(dirBoth, 'cursor-agent.exe'), '');
    expect(findWindowsCommand('cursor-agent', dirCmd)).toBe(join(dirCmd, 'cursor-agent.cmd'));
    expect(findWindowsCommand('cursor-agent', [dirCmd, dirBoth].join(delimiter))).toBe(join(dirCmd, 'cursor-agent.cmd'));
    expect(findWindowsCommand('cursor-agent', [dirBoth, dirCmd].join(delimiter))).toBe(join(dirBoth, 'cursor-agent.exe'));
    expect(findWindowsCommand('cursor-agent', ['relative', ''].join(delimiter))).toBeNull();
    expect(findWindowsCommand('missing-tool', dirBoth)).toBeNull();
  });
});
