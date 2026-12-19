import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelMcpConfig, watchCommand } from '../commands/watch.js';

describe('omc watch comments', () => {
  let previousWatch: string | undefined;
  let previousChannel: string | undefined;

  beforeEach(() => {
    previousWatch = process.env.OMC_WATCH;
    previousChannel = process.env.OMC_CHANNEL;
    delete process.env.OMC_WATCH;
    delete process.env.OMC_CHANNEL;
    process.exitCode = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    if (previousWatch === undefined) delete process.env.OMC_WATCH;
    else process.env.OMC_WATCH = previousWatch;
    if (previousChannel === undefined) delete process.env.OMC_CHANNEL;
    else process.env.OMC_CHANNEL = previousChannel;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('refuses to start unless OMC_WATCH=1', async () => {
    await watchCommand().parseAsync(['comments'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OMC_WATCH=1'));
  });

  it('rejects a pane id that is not a tmux pane', async () => {
    process.env.OMC_WATCH = '1';
    await watchCommand().parseAsync(['comments', '--pane', 'herdr-7'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('tmux pane'));
  });

  it('rejects an unknown sink', async () => {
    process.env.OMC_WATCH = '1';
    await watchCommand().parseAsync(['comments', '--sink', 'smoke', '--pane', '%1'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown sink'));
  });

  it('refuses the channel sink unless OMC_CHANNEL=1', async () => {
    process.env.OMC_WATCH = '1';
    await watchCommand().parseAsync(['comments', '--sink', 'channel'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OMC_CHANNEL=1'));
  });

  it('refuses to print the MCP config unless OMC_CHANNEL=1', async () => {
    await watchCommand().parseAsync(['comments', '--print-mcp-config'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OMC_CHANNEL=1'));
  });

});

describe('channelMcpConfig', () => {
  let dir: string;
  let savedArgv: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-config-'));
    savedArgv = process.argv;
  });

  afterEach(() => {
    process.argv = savedArgv;
    rmSync(dir, { recursive: true, force: true });
  });

  function writeBundle(path: string): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    return path;
  }

  it('finds the bundle beside the esbuild bundle bridge/cli.cjs', () => {
    // The bin shim (bin/oh-my-claudecode.js) is argv[1] for the normal installs; it must not decide the path.
    const shim = join(dir, 'bin', 'oh-my-claudecode.js');
    mkdirSync(dirname(shim), { recursive: true });
    writeFileSync(shim, '');
    process.argv = [process.execPath, shim];
    const bundle = writeBundle(join(dir, 'bridge', 'channel-mcp.cjs'));

    expect(channelMcpConfig(join(dir, 'bridge'))).toEqual({
      mcpServers: { 'omc-channel': { command: process.execPath, args: [bundle] } },
    });
  });

  it('finds the bundle in the package bridge/ from dist/ (three levels below the package root)', () => {
    const bundle = writeBundle(join(dir, 'bridge', 'channel-mcp.cjs'));
    writeBundle(join(dir, 'dist', 'cli', 'commands', 'placeholder.js'));

    expect(channelMcpConfig(join(dir, 'dist', 'cli', 'commands'))?.mcpServers['omc-channel'].args).toEqual([bundle]);
  });

  it('returns null when the bundle is missing', () => {
    writeBundle(join(dir, 'dist', 'cli', 'commands', 'placeholder.js'));

    expect(channelMcpConfig(join(dir, 'dist', 'cli', 'commands'))).toBeNull();
  });
});
