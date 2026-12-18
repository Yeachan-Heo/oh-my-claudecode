import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchCommand } from '../commands/watch.js';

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

  it('prints an omc-channel entry in .mcp.json form when OMC_CHANNEL=1', async () => {
    process.env.OMC_CHANNEL = '1';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await watchCommand().parseAsync(['comments', '--print-mcp-config'], { from: 'user' });
    expect(process.exitCode).toBeUndefined();
    const printed = JSON.parse(String(log.mock.calls[0][0])) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(printed.mcpServers['omc-channel'].args[0]).toMatch(/channel-mcp\.cjs$/);
    // The entry starts the inbox source, so a session launched from it still gets the AI comments.
    expect(printed.mcpServers['omc-channel'].env).toEqual({ OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: 'inbox' });
  });
});
