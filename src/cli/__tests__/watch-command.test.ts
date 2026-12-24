import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelMcpConfig, watchCommand } from '../commands/watch.js';

vi.mock('../../features/ai-comments/watch.js', () => ({
  deliverToTmuxPane: vi.fn(() => true),
  startAiCommentWatch: vi.fn(() => ({ close: vi.fn() })),
}));

// The module dir the command reads the omc-channel bundle from. Unset, it is the real one: bridge/ is a build output.
const channelModuleDir = vi.hoisted(() => ({ dir: undefined as string | undefined }));

vi.mock('../../mcp/channel-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../mcp/channel-config.js')>();
  return { ...actual, runningModuleDir: () => channelModuleDir.dir ?? actual.runningModuleDir() };
});

describe('omc watch comments', () => {
  let previousWatch: string | undefined;
  let previousChannel: string | undefined;
  let previousTmuxPane: string | undefined;
  let previousTmux: string | undefined;

  beforeEach(() => {
    previousWatch = process.env.OMC_WATCH;
    previousChannel = process.env.OMC_CHANNEL;
    previousTmuxPane = process.env.TMUX_PANE;
    previousTmux = process.env.TMUX;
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
    if (previousTmuxPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = previousTmuxPane;
    if (previousTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = previousTmux;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('refuses its own pane without --pane: types nothing and names --pane', async () => {
    const watch = await import('../../features/ai-comments/watch.js');
    vi.mocked(watch.startAiCommentWatch).mockClear();
    vi.mocked(watch.deliverToTmuxPane).mockClear();
    process.env.OMC_WATCH = '1';
    // Inside tmux: the pane of the watcher is TMUX_PANE, the pane the current code would type into.
    process.env.TMUX = '/tmp/tmux-1000/default,1234,0';
    process.env.TMUX_PANE = '%4';

    await watchCommand().parseAsync(['comments'], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--pane'));
    expect(watch.startAiCommentWatch).not.toHaveBeenCalled();
    expect(watch.deliverToTmuxPane).not.toHaveBeenCalled();
  });

  it('refuses the own pane even when --pane names it, and types nothing', async () => {
    const watch = await import('../../features/ai-comments/watch.js');
    vi.mocked(watch.startAiCommentWatch).mockClear();
    process.env.OMC_WATCH = '1';
    process.env.TMUX_PANE = '%4';

    await watchCommand().parseAsync(['comments', '--pane', '%4'], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("is the watcher's own pane"));
    expect(watch.startAiCommentWatch).not.toHaveBeenCalled();
  });

  it('sends to the pane named by --pane when it is not the own pane', async () => {
    const watch = await import('../../features/ai-comments/watch.js');
    vi.mocked(watch.startAiCommentWatch).mockClear();
    process.env.OMC_WATCH = '1';
    process.env.TMUX_PANE = '%4';

    await watchCommand().parseAsync(['comments', '--pane', '%7'], { from: 'user' });

    expect(process.exitCode).toBeUndefined();
    expect(watch.startAiCommentWatch).toHaveBeenCalledTimes(1);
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

  it('never prints a bundle path that does not exist, even when argv[1] is the bin shim', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-channel-argv-'));
    const savedArgv = process.argv;
    try {
      // The bin shim is argv[1] for the normal installs. Nothing sits beside it, so a path built from argv[1] does not exist.
      const shim = join(dir, 'bin', 'oh-my-claudecode.js');
      mkdirSync(dirname(shim), { recursive: true });
      writeFileSync(shim, '');
      process.argv = [process.execPath, shim];
      process.env.OMC_CHANNEL = '1';
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await watchCommand().parseAsync(['comments', '--print-mcp-config'], { from: 'user' });

      if (log.mock.calls.length === 0) {
        // No bundle in this checkout (bridge/ comes from the build): the command refuses with a message.
        expect(process.exitCode).toBe(1);
        return;
      }
      const printed = JSON.parse(String(log.mock.calls[0][0])) as {
        mcpServers: Record<string, { args: string[] }>;
      };
      expect(existsSync(printed.mcpServers['omc-channel'].args[0])).toBe(true);
    } finally {
      process.argv = savedArgv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('channelMcpConfig', () => {
  let dir: string;
  let savedArgv: string[];
  let savedChannel: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-config-'));
    savedArgv = process.argv;
    savedChannel = process.env.OMC_CHANNEL;
  });

  afterEach(() => {
    process.argv = savedArgv;
    channelModuleDir.dir = undefined;
    if (savedChannel === undefined) delete process.env.OMC_CHANNEL;
    else process.env.OMC_CHANNEL = savedChannel;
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
      mcpServers: {
        'omc-channel': {
          command: process.execPath,
          args: [bundle],
          env: { OMC_CHANNEL_SOURCES: 'inbox' },
        },
      },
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

  it('prints an omc-channel entry in .mcp.json form when OMC_CHANNEL=1', async () => {
    // The bundle is a stand-in in the temporary dir, so the test does not depend on the build of bridge/.
    const bundle = writeBundle(join(dir, 'channel-mcp.cjs'));
    channelModuleDir.dir = dir;
    process.env.OMC_CHANNEL = '1';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await watchCommand().parseAsync(['comments', '--print-mcp-config'], { from: 'user' });
    expect(process.exitCode).toBeUndefined();
    const printed = JSON.parse(String(log.mock.calls[0][0])) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(printed.mcpServers['omc-channel'].args).toEqual([bundle]);
    // The entry starts the inbox source. It does not set OMC_CHANNEL: the shell that starts Claude Code does, so the
    // project's .mcp.json does not start the inbox in every session.
    expect(printed.mcpServers['omc-channel'].env).toEqual({ OMC_CHANNEL_SOURCES: 'inbox' });
  });
});
