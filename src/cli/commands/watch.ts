import { Command } from 'commander';
import { deliverToTmuxPane, startAiCommentWatch } from '../../features/ai-comments/watch.js';
import { getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';
import { getCurrentTmuxPaneId } from '../../notifications/tmux.js';

interface WatchCommentsOptions {
  sink: string;
  pane?: string;
}

/**
 * `omc watch` command group. `omc watch comments` sends AI comments from repo
 * files to a session. Off unless OMC_WATCH=1.
 */
export function watchCommand(): Command {
  const watch = new Command('watch');
  watch.description('Watch repository files for AI comments');

  watch
    .command('comments')
    .description('Send AI!, AI? and AI comments from repo files to a session (requires OMC_WATCH=1)')
    .option('--sink <sink>', 'delivery sink: tmux', 'tmux')
    .option('--pane <id>', 'tmux pane id, for example %3 (default: the current pane)')
    .action((options: WatchCommentsOptions) => runWatchComments(options));

  return watch;
}

function runWatchComments(options: WatchCommentsOptions): void {
  if (process.env.OMC_WATCH !== '1') {
    console.error('omc watch comments is off. Set OMC_WATCH=1 to enable it.');
    process.exitCode = 1;
    return;
  }
  if (options.sink !== 'tmux') {
    console.error(`Unknown sink "${options.sink}". Supported sinks: tmux.`);
    process.exitCode = 1;
    return;
  }

  const paneId = options.pane ?? getCurrentTmuxPaneId();
  if (!paneId || !/^%\d+$/.test(paneId)) {
    console.error('No tmux pane to send to. Run inside tmux or pass --pane %<id>.');
    process.exitCode = 1;
    return;
  }

  const root = getGitTopLevel() ?? process.cwd();
  const handle = startAiCommentWatch({
    root,
    omcRoot: getOmcRoot(root),
    deliver: (prompt) => deliverToTmuxPane(paneId, prompt),
  });
  console.log(`Watching ${root} for AI comments; sending to tmux pane ${paneId}.`);

  const stop = () => {
    handle.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
