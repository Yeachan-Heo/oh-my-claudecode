import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelCommand } from '../commands/channel.js';

// The bundle is looked up beside a module directory: the test points it at its own temporary directory, so the
// result does not depend on whether the package has been built.
const bundle = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../mcp/channel-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../mcp/channel-config.js')>();
  return { ...actual, channelServerEntry: (sources: readonly string[]) => actual.channelServerEntry(sources, bundle.dir) };
});

interface ChannelConfig {
  mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
}

describe('omc channel', () => {
  let dir: string;
  let argvFile: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-cli-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    mkdirSync(join(dir, 'empty'));
    writeFileSync(join(dir, 'channel-mcp.cjs'), '');
    bundle.dir = dir;
    argvFile = join(dir, 'argv.txt');
    // The fake claude writes its arguments, one per line, to ARGV_OUT.
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$ARGV_OUT"\n', { mode: 0o755 });
    for (const key of ['OMC_CHANNEL', 'OMC_STATE_DIR', 'PATH', 'ARGV_OUT']) saved[key] = process.env[key];
    process.env.OMC_STATE_DIR = join(dir, 'state');
    process.env.PATH = bin;
    process.env.ARGV_OUT = argvFile;
    delete process.env.OMC_CHANNEL;
    process.exitCode = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('refuses to launch unless OMC_CHANNEL=1', async () => {
    await channelCommand().parseAsync(['launch', '--sources', 'fake'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OMC_CHANNEL=1'));
    expect(() => readFileSync(argvFile)).toThrow();
  });

  it('writes the MCP config with mode 0600 and starts claude with the dev channel and the session arguments', async () => {
    process.env.OMC_CHANNEL = '1';
    await channelCommand().parseAsync(['launch', '--sources', 'fake', '--', '--model', 'sonnet'], { from: 'user' });

    const argv = readFileSync(argvFile, 'utf8').trim().split('\n');
    expect(argv.slice(0, 3)).toEqual([
      '--mcp-config',
      expect.any(String),
      '--dangerously-load-development-channels=server:omc-channel',
    ]);
    expect(argv.slice(3)).toEqual(['--model', 'sonnet']);

    const configPath = argv[1];
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as ChannelConfig;
    expect(config.mcpServers['omc-channel']).toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/channel-mcp\.cjs$/)],
      env: { OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: 'fake' },
    });
    expect(process.exitCode).toBe(0);
  });

  it('passes a prompt given after -- to claude as its own argument, not as a channel server', async () => {
    process.env.OMC_CHANNEL = '1';
    await channelCommand().parseAsync(['launch', '--sources', 'fake', '--', 'napraw testy'], { from: 'user' });
    const argv = readFileSync(argvFile, 'utf8').trim().split('\n');
    expect(argv.slice(3)).toEqual(['napraw testy']);
  });

  describe('on Windows', () => {
    /** Launches as win32. COMSPEC is a shell script that records its arguments to ARGV_OUT, as the fake claude does. */
    async function launchOnWindows(args: string[]): Promise<void> {
      const comspec = join(dir, 'fake-cmd.sh');
      writeFileSync(comspec, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$ARGV_OUT"\n', { mode: 0o755 });
      process.env.COMSPEC = comspec;
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        await channelCommand().parseAsync(['launch', '--sources', 'fake', '--', ...args], { from: 'user' });
      } finally {
        if (platform) Object.defineProperty(process, 'platform', platform);
        delete process.env.COMSPEC;
      }
    }

    it('never runs claude directly on Windows, even when a claude on PATH would be found', async () => {
      process.env.OMC_CHANNEL = '1';
      // A claude on PATH records a direct start in its own file; the cmd.exe fake writes its arguments to ARGV_OUT.
      writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\n: > "$ARGV_OUT.direct"\n', { mode: 0o755 });
      await launchOnWindows(['--model', 'sonnet', 'run the tests']);

      expect(existsSync(`${argvFile}.direct`)).toBe(false);
      const argv = readFileSync(argvFile, 'utf8').trim().split('\n');
      expect(argv.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(argv[3]).toMatch(/^claude --mcp-config /);
      expect(argv[3]).toContain(' --dangerously-load-development-channels=server:omc-channel');
      expect(argv[3]).toMatch(/ --model sonnet "run the tests"$/);
      expect(process.exitCode).toBe(0);
    });

    it('names the path holding a % sign in the refusal', async () => {
      process.env.OMC_CHANNEL = '1';
      // The MCP config is written under OMC_STATE_DIR, so its path holds the % sign.
      process.env.OMC_STATE_DIR = join(dir, 'state-90%');
      process.env.PATH = join(dir, 'empty');
      await launchOnWindows([]);

      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringMatching(/^Cannot start claude: an argument ".*state-90%.*mcp-config.json" has a line break/),
      );
      expect(() => readFileSync(argvFile)).toThrow();
    });

    it('starts claude through cmd.exe, which looks it up on PATH', async () => {
      process.env.OMC_CHANNEL = '1';
      process.env.PATH = join(dir, 'empty');
      await launchOnWindows(['--model', 'sonnet']);

      const argv = readFileSync(argvFile, 'utf8').trim().split('\n');
      expect(argv.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(argv[3]).toMatch(/^claude --mcp-config /);
      expect(argv[3]).toContain(' --dangerously-load-development-channels=server:omc-channel --model sonnet');
      expect(process.exitCode).toBe(0);
    });

    it.each([
      ['a percent sign', 'coverage 90%'],
      ['a line break', 'line 1\nline 2'],
      ['a space and a final backslash', 'dir with space\\'],
      ['a backslash before a quote', 'say \\"no\\"'],
      ['a final backslash in an argument quoted for cmd.exe', 'C:\\kopie(1)\\'],
    ])('refuses an argument with %s before starting claude.cmd', async (_kind, prompt) => {
      process.env.OMC_CHANNEL = '1';
      process.env.PATH = join(dir, 'empty');
      await launchOnWindows([prompt]);

      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Cannot start claude: an argument'));
      expect(() => readFileSync(argvFile)).toThrow();
    });
  });

  it('starts only the inbox source when --sources is not given', async () => {
    process.env.OMC_CHANNEL = '1';
    await channelCommand().parseAsync(['launch'], { from: 'user' });
    const configPath = readFileSync(argvFile, 'utf8').trim().split('\n')[1];
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as ChannelConfig;
    expect(config.mcpServers['omc-channel'].env.OMC_CHANNEL_SOURCES).toBe('inbox');
  });

  it('prints the MCP config without OMC_CHANNEL, which launch adds to its private config', async () => {
    process.env.OMC_CHANNEL = '1';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await channelCommand().parseAsync(['print-config', '--sources', 'fake,inbox'], { from: 'user' });
    const printed = JSON.parse(String(log.mock.calls[0][0])) as ChannelConfig;
    expect(printed.mcpServers['omc-channel'].env).toEqual({ OMC_CHANNEL_SOURCES: 'fake,inbox' });
    expect(() => readFileSync(argvFile)).toThrow();
  });

  it('reports a missing claude binary and exits with 1', async () => {
    process.env.OMC_CHANNEL = '1';
    process.env.PATH = join(dir, 'empty');
    await channelCommand().parseAsync(['launch', '--sources', 'fake'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('claude'));
  });
});
