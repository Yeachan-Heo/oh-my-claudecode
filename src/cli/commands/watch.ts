import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';

interface WatchCommentsOptions {
  sink: string;
  pane?: string;
  includeCommitted?: boolean;
  printMcpConfig?: boolean;
}

/**
 * `omc watch` command group. `omc watch comments` sends AI comments from repo
 * files to a session. Off unless OMC_WATCH=1; the channel sink and the
 * printed MCP config also need OMC_CHANNEL=1.
 */
export function watchCommand(): Command {
  const watch = new Command('watch');
  watch.description('Watch repository files for AI comments');

  watch
    .command('comments')
    .description(
      'Send AI!, AI? and AI comments from repo files to a session (requires OMC_WATCH=1). Only comments on lines that differ from HEAD are sent; --include-committed also sends comments that git pull, checkout or merge brought in.',
    )
    .option('--sink <sink>', 'delivery sink: tmux or channel (channel requires OMC_CHANNEL=1)', 'tmux')
    .option('--pane <id>', 'tmux pane id, for example %3; required with the tmux sink (own pane refused); a shell pane is refused')
    .option('--include-committed', 'also send comments on lines a commit holds (pulled, checked out or merged in)')
    .option('--print-mcp-config', 'print the .mcp.json entry for the omc-channel server (requires OMC_CHANNEL=1)')
    .action((options: WatchCommentsOptions) => runWatchComments(options));

  return watch;
}

async function runWatchComments(options: WatchCommentsOptions): Promise<void> {
  if (options.printMcpConfig) {
    if (!requireEnv('OMC_CHANNEL', 'omc watch comments --print-mcp-config is off. Set OMC_CHANNEL=1 to enable it.')) {
      return;
    }
    const config = channelMcpConfig(runningModuleDir());
    if (config === null) {
      console.error('The omc-channel bundle (bridge/channel-mcp.cjs) is missing from this installation.');
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(config, null, 2));
    return;
  }

  if (!requireEnv('OMC_WATCH', 'omc watch comments is off. Set OMC_WATCH=1 to enable it.')) return;
  if (options.sink !== 'tmux' && options.sink !== 'channel') {
    console.error(`Unknown sink "${options.sink}". Supported sinks: tmux, channel.`);
    process.exitCode = 1;
    return;
  }

  // The watcher and its sinks load on this command only: the reply listener they reach is not needed by any other command.
  const { deliverToChannelInbox } = await import('../../features/ai-comments/channel-inbox.js');
  const { deliverToTmuxPane, startAiCommentWatch } = await import('../../features/ai-comments/watch.js');
  const top = getGitTopLevel();
  if (top === null) {
    console.error('omc watch comments needs a git repository: run it inside one.');
    process.exitCode = 1;
    return;
  }
  const root = top;
  const omcRoot = getOmcRoot(root);

  let deliver: Parameters<typeof startAiCommentWatch>[0]['deliver'];
  let target: string;
  if (options.sink === 'channel') {
    if (!requireEnv('OMC_CHANNEL', 'The channel sink is off. Set OMC_CHANNEL=1 to enable it.')) return;
    deliver = (delivery) => deliverToChannelInbox(omcRoot, delivery);
    target = 'the omc-channel server';
  } else {
    // There is no default target: the pane is the one named by --pane.
    const paneId = options.pane;
    if (!paneId || !/^%\d+$/.test(paneId)) {
      console.error('No tmux pane to send to. Pass --pane %<id> of the pane that runs the agent.');
      process.exitCode = 1;
      return;
    }
    // The watcher's own pane (TMUX_PANE) is refused even when it is named: typing into it would type into the watcher.
    if (paneId === process.env.TMUX_PANE?.trim()) {
      console.error(`omc watch comments: pane ${paneId} is the watcher's own pane; nothing was sent. Pass --pane %<id> of the pane that runs the agent.`);
      process.exitCode = 1;
      return;
    }
    deliver = ({ prompt }) => deliverToTmuxPane(paneId, prompt);
    target = `tmux pane ${paneId}`;
  }

  let fatal = false;
  const handle = startAiCommentWatch({
    root,
    omcRoot,
    deliver,
    includeCommitted: options.includeCommitted === true,
    onFatal: () => {
      fatal = true;
      process.exitCode = 1;
    },
  });
  // A watch that stopped while it started (out of inotify watches) covers nothing: it must not say that it watches.
  if (fatal) {
    handle.close();
    return;
  }
  console.log(`Watching ${root} for AI comments; sending to ${target}.`);

  const stop = () => {
    handle.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

function requireEnv(name: string, message: string): boolean {
  if (process.env[name] === '1') return true;
  console.error(message);
  process.exitCode = 1;
  return false;
}

/** Directory of the running module: __dirname in the esbuild bundle (bridge/cli.cjs), the file URL in dist/ and src/. */
function runningModuleDir(): string {
  return typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
}

/**
 * The .mcp.json entry for the omc-channel server, or null when its bundle is missing. The bundle is
 * bridge/channel-mcp.cjs of the package: beside the module in the esbuild bundle, and in the bridge/ of an
 * ancestor from dist/ or src/. argv[1] is the bin shim (bin/oh-my-claudecode.js), so it is not used.
 */
export function channelMcpConfig(
  moduleDir: string,
): { mcpServers: Record<string, { command: string; args: string[] }> } | null {
  const bundle = [
    join(moduleDir, 'channel-mcp.cjs'),
    join(moduleDir, '..', 'bridge', 'channel-mcp.cjs'),
    join(moduleDir, '..', '..', 'bridge', 'channel-mcp.cjs'),
    join(moduleDir, '..', '..', '..', 'bridge', 'channel-mcp.cjs'),
  ].find((path) => existsSync(path));
  if (bundle === undefined) return null;
  return { mcpServers: { 'omc-channel': { command: process.execPath, args: [bundle] } } };
}
