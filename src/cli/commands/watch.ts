import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { deliverToChannelInbox } from '../../features/ai-comments/channel-inbox.js';
import { deliverToTmuxPane, startAiCommentWatch } from '../../features/ai-comments/watch.js';
import { getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';
import { getCurrentTmuxPaneId } from '../../notifications/tmux.js';

interface WatchCommentsOptions {
  sink: string;
  pane?: string;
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
    .description('Send AI!, AI? and AI comments from repo files to a session (requires OMC_WATCH=1)')
    .option('--sink <sink>', 'delivery sink: tmux or channel (channel requires OMC_CHANNEL=1)', 'tmux')
    .option('--pane <id>', 'tmux pane id, for example %3 (default: the current pane)')
    .option('--print-mcp-config', 'print the .mcp.json entry for the omc-channel server (requires OMC_CHANNEL=1)')
    .action((options: WatchCommentsOptions) => runWatchComments(options));

  return watch;
}

function runWatchComments(options: WatchCommentsOptions): void {
  if (options.printMcpConfig) {
    if (!requireEnv('OMC_CHANNEL', 'omc watch comments --print-mcp-config is off. Set OMC_CHANNEL=1 to enable it.')) {
      return;
    }
    console.log(JSON.stringify(channelMcpConfig(), null, 2));
    return;
  }

  if (!requireEnv('OMC_WATCH', 'omc watch comments is off. Set OMC_WATCH=1 to enable it.')) return;
  if (options.sink !== 'tmux' && options.sink !== 'channel') {
    console.error(`Unknown sink "${options.sink}". Supported sinks: tmux, channel.`);
    process.exitCode = 1;
    return;
  }

  const root = getGitTopLevel() ?? process.cwd();
  const omcRoot = getOmcRoot(root);

  let deliver: Parameters<typeof startAiCommentWatch>[0]['deliver'];
  let target: string;
  if (options.sink === 'channel') {
    if (!requireEnv('OMC_CHANNEL', 'The channel sink is off. Set OMC_CHANNEL=1 to enable it.')) return;
    deliver = (delivery) => deliverToChannelInbox(omcRoot, delivery);
    target = 'the omc-channel server';
  } else {
    const paneId = options.pane ?? getCurrentTmuxPaneId();
    if (!paneId || !/^%\d+$/.test(paneId)) {
      console.error('No tmux pane to send to. Run inside tmux or pass --pane %<id>.');
      process.exitCode = 1;
      return;
    }
    deliver = ({ prompt }) => deliverToTmuxPane(paneId, prompt);
    target = `tmux pane ${paneId}`;
  }

  const handle = startAiCommentWatch({ root, omcRoot, deliver });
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

/** The .mcp.json entry for the omc-channel server bundle that sits next to the running CLI. */
function channelMcpConfig(): { mcpServers: Record<string, { command: string; args: string[] }> } {
  const bundle = join(dirname(realpathSync(process.argv[1])), 'channel-mcp.cjs');
  return { mcpServers: { 'omc-channel': { command: process.execPath, args: [bundle] } } };
}
