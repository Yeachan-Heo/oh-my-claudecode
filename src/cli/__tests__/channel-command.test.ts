import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelCommand } from '../commands/channel.js';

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
    expect(argv.slice(0, 4)).toEqual([
      '--mcp-config',
      expect.any(String),
      '--dangerously-load-development-channels',
      'server:omc-channel',
    ]);
    expect(argv.slice(4)).toEqual(['--model', 'sonnet']);

    const configPath = argv[1];
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as ChannelConfig;
    expect(config.mcpServers['omc-channel']).toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/channel-mcp\.cjs$/)],
      env: { OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: 'fake' },
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('starts only the inbox source when --sources is not given', async () => {
    process.env.OMC_CHANNEL = '1';
    await channelCommand().parseAsync(['launch'], { from: 'user' });
    const configPath = readFileSync(argvFile, 'utf8').trim().split('\n')[1];
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as ChannelConfig;
    expect(config.mcpServers['omc-channel'].env.OMC_CHANNEL_SOURCES).toBe('inbox');
  });

  it('prints the same MCP config without starting claude', async () => {
    process.env.OMC_CHANNEL = '1';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await channelCommand().parseAsync(['print-config', '--sources', 'fake,inbox'], { from: 'user' });
    const printed = JSON.parse(String(log.mock.calls[0][0])) as ChannelConfig;
    expect(printed.mcpServers['omc-channel'].env).toEqual({ OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: 'fake,inbox' });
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
