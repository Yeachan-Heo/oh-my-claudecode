import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { commandLaunch, runCommand, secretCommand, valueFromFile } from '../../cli/commands/secret.js';

let home: string;
let savedEnv: Record<string, string | undefined>;
let logged: string[];
let errors: string[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-cli-'));
  savedEnv = { OMC_HOME: process.env.OMC_HOME, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };
  process.env.OMC_HOME = join(home, 'omc');
  process.env.OMC_ENABLE_TOOLS = 'secrets';
  logged = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  await secretCommand().parseAsync(['node', 'secret', ...args], { from: 'node' });
}

describe('omc secret', () => {
  it('reports that the secrets group is off, with exit code 1 and no stack trace', async () => {
    delete process.env.OMC_ENABLE_TOOLS;
    await run(['list']);
    expect(errors.join('\n')).toMatch(/OMC_ENABLE_TOOLS=secrets/);
    expect(errors.join('\n')).not.toMatch(/\n\s+at /);
    expect(process.exitCode).toBe(1);
  });

  it('set --value-file stores the value, and list prints the name and updatedAt but not the value', async () => {
    const file = join(home, 'value.txt');
    writeFileSync(file, 'sk-live-98765\n');
    await run(['set', 'STRIPE_KEY', '--kind', 'env', '--host', 'api.stripe.com', '--value-file', file]);
    logged = [];
    await run(['list']);
    const output = logged.join('\n');
    expect(output).toContain('STRIPE_KEY');
    expect(output).toContain('api.stripe.com');
    expect(output).toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(output).not.toContain('sk-live-98765');
  });

  it('set without --value-file on a non-terminal input reports the error and names --value-file', async () => {
    await run(['set', 'STRIPE_KEY']);
    expect(errors.join('\n')).toMatch(/--value-file/);
    expect(process.exitCode).toBe(1);
  });

  it('list shows the pending requests with their hosts and reason, and prints no control character of the reason', async () => {
    store.requestSecret(store.secretsDir(), { name: 'PENDING_KEY', reason: 'deploy\u001b[2J token', allowedHosts: ['api.example.com'] });
    logged = [];
    await run(['list']);
    const output = logged.join('\n');
    expect(output).toContain('PENDING_KEY');
    expect(output).toContain('api.example.com');
    expect(output).toContain('deploy');
    expect(output).not.toContain('\u001b');
  });

  it('delete removes the entry', async () => {
    const file = join(home, 'value.txt');
    writeFileSync(file, 'v-123456\n');
    await run(['set', 'ABC_KEY', '--kind', 'env', '--value-file', file]);
    await run(['delete', 'ABC_KEY']);
    logged = [];
    await run(['list']);
    expect(logged.join('\n')).not.toContain('ABC_KEY');
  });

  it('set --value-file drops a UTF-8 byte order mark and refuses UTF-16 text', () => {
    const bom = join(home, 'bom.txt');
    writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('sk-bom-123456\n')]));
    expect(valueFromFile(bom)).toBe('sk-bom-123456');
    const utf16 = join(home, 'utf16.txt');
    writeFileSync(utf16, Buffer.from('\uFEFFsk-utf16-123456\n', 'utf16le'));
    expect(() => valueFromFile(utf16)).toThrow(/UTF-8/);
  });

  it('list prints the bidi, format and line separator characters of a request reason as ?', async () => {
    store.requestSecret(store.secretsDir(), { name: 'BIDI_KEY', reason: 'pay\u202eexe\u2028next\u009b2J', allowedHosts: ['api.example.com'] });
    logged = [];
    await run(['list']);
    const output = logged.join('\n');
    expect(output).toContain('BIDI_KEY');
    expect(output).not.toMatch(/[\u202e\u2028\u009b]/);
  });
});

describe('omc secret proxy command', () => {
  const fixed = (path: string) => () => path;

  it('runs a Windows .cmd shim through cmd.exe, with each argument quoted for cmd', () => {
    expect(commandLaunch(['npm', 'run', 'build'], 'win32', fixed('C:\\Program Files\\nodejs\\npm.cmd'), { ComSpec: 'C:\\Windows\\system32\\cmd.exe' })).toEqual({
      command: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\npm.cmd" run build"'],
      windowsVerbatimArguments: true,
    });
  });

  it('runs a Windows .exe directly, with its arguments unchanged', () => {
    expect(commandLaunch(['node', '-v'], 'win32', fixed('C:\\tools\\node.exe'))).toEqual({
      command: 'C:\\tools\\node.exe',
      args: ['-v'],
    });
  });

  it('runs the command as given outside Windows, without resolving it', () => {
    const resolve = (): string => {
      throw new Error('not resolved');
    };
    expect(commandLaunch(['npm', '-v'], 'linux', resolve)).toEqual({ command: 'npm', args: ['-v'] });
  });

  it('refuses an empty command', () => {
    expect(() => commandLaunch([], 'linux', fixed('x'))).toThrow('needs a command after --');
    expect(() => commandLaunch(['  '], 'win32', fixed('x'))).toThrow('needs a command after --');
  });

  it('runs an absolute or relative path as given on Windows, without a PATH lookup', () => {
    const noLookup = (): string => {
      throw new Error('a path is not looked up on PATH');
    };
    expect(commandLaunch(['C:/tools/node.exe', '-v'], 'win32', noLookup)).toEqual({ command: 'C:\\tools\\node.exe', args: ['-v'] });
    expect(commandLaunch(['.\\bin\\tool.exe'], 'win32', noLookup)).toEqual({ command: 'bin\\tool.exe', args: [] });
    expect(commandLaunch(['../evil'], 'win32', noLookup)).toEqual({ command: '..\\evil', args: [] });
  });

  it('looks up a bare name with + on PATH, such as g++', () => {
    const resolve = vi.fn((name: string) => `C:\\mingw\\bin\\${name}.exe`);
    expect(commandLaunch(['g++', '-v'], 'win32', resolve)).toEqual({ command: 'C:\\mingw\\bin\\g++.exe', args: ['-v'] });
    expect(resolve).toHaveBeenCalledWith('g++');
  });

  it('starts cmd.exe from ComSpec, or from SystemRoot when ComSpec is unset, and never from the project directory', () => {
    const npm = fixed('C:\\Program Files\\nodejs\\npm.cmd');
    expect(commandLaunch(['npm', '-v'], 'win32', npm, { ComSpec: 'D:\\Win\\system32\\cmd.exe' }).command).toBe('D:\\Win\\system32\\cmd.exe');
    expect(commandLaunch(['npm', '-v'], 'win32', npm, { SystemRoot: 'D:\\Win' }).command).toBe('D:\\Win\\System32\\cmd.exe');
  });

  it('refuses a % in an argument of a .cmd command, since cmd.exe would expand it even inside quotes', () => {
    expect(() => commandLaunch(['npm', 'run', 'x', 'https://h/a%20b'], 'win32', fixed('C:\\nodejs\\npm.cmd'), {})).toThrow('cmd.exe would expand the %');
  });

  it('quotes an argument with a space and a trailing backslash so that the closing quote is not read as escaped', () => {
    expect(commandLaunch(['tool.cmd', 'C:\\My Dir\\'], 'win32', fixed('C:\\bin\\tool.cmd'), {})).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '"C:\\bin\\tool.cmd "C:\\My Dir\\\\""'],
      windowsVerbatimArguments: true,
    });
  });

  it.skipIf(process.platform === 'win32')('passes SIGTERM to the command and removes its listeners once it has exited', async () => {
    const on = vi.spyOn(process, 'on');
    const pending = runCommand({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }, process.env);
    const forward = on.mock.calls.find((call) => call[0] === 'SIGTERM')?.[1] as unknown as (signal: NodeJS.Signals) => void;
    expect(forward).toBeTypeOf('function');
    forward('SIGTERM');
    // A command ended by a signal resolves with 128, as the exit code of a shell does.
    await expect(pending).resolves.toBe(128);
    expect(process.listeners('SIGTERM')).not.toContain(forward);
  });
});
