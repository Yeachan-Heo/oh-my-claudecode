/**
 * `omc webchat`: moves code context to a web chat by the clipboard and applies the answer.
 *
 *   omc webchat copy [--add f]... [--read f]... [--map] "instructions"
 *
 * Off unless OMC_WEBCHAT=1. Pasting into the chat and copying its answer stay manual.
 * The flow follows an idea from the copy-paste usage docs of aider (Apache-2.0); no code is taken.
 */

import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { probeGitTopLevel } from '../../lib/worktree-paths.js';
import { buildWebchatPack } from '../../features/webchat/pack.js';
import { copyClipboardText, readClipboardText } from '../../features/webchat/clipboard.js';
import { applyWebchatBlocks, parseWebchatBlocks } from '../../features/webchat/patch.js';
import { WebchatError } from '../../features/webchat/types.js';

export function webchatEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_WEBCHAT === '1';
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function repositoryRoot(cwd: string): string {
  const probe = probeGitTopLevel(cwd);
  if (probe.status !== 'ok') throw new WebchatError('omc webchat needs a git repository (run it inside one)');
  return probe.root;
}

/** Runs one subcommand: refuses while the switch is off, reports a failure with exit code 1. */
function guarded(action: () => void): void {
  if (!webchatEnabled()) {
    console.error('omc webchat is off. Set OMC_WEBCHAT=1 to enable it.');
    process.exitCode = 1;
    return;
  }
  try {
    action();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

export function webchatCommand(): Command {
  const cmd = new Command('webchat');
  cmd.description('Copy code context to a web chat and apply its answer (needs OMC_WEBCHAT=1)');

  cmd
    .command('copy')
    .description('Copy the listed files, an optional list of tracked files and the instructions to the clipboard')
    .option('--add <file>', 'file the answer may change (repeat for more files)', collect, [])
    .option('--read <file>', 'file given to the chat as context only (repeat for more files)', collect, [])
    .option('--map', 'include the list of tracked files (cut at OMC_WEBCHAT_MAP_BYTES, default 8000)', false)
    .argument('[instructions]', 'what the chat should do', '')
    .action((instructions: string, options: { add: string[]; read: string[]; map?: boolean }) => {
      guarded(() => {
        const root = repositoryRoot(process.cwd());
        const pack = buildWebchatPack({
          root,
          addFiles: options.add,
          readFiles: options.read,
          includeMap: options.map === true,
          instructions,
        });
        const method = copyClipboardText(pack, root);
        console.log(method === 'OSC 52' ? 'Sent code context to the terminal clipboard (OSC 52).' : 'Copied code context to clipboard');
      });
    });

  cmd
    .command('paste')
    .description('Apply the file blocks of a chat answer, read from the clipboard or from --from-file')
    .option('--dry-run', 'check the blocks and list the changes without writing', false)
    .option('--from-file <file>', 'read the answer from this file instead of the clipboard')
    .action((options: { dryRun?: boolean; fromFile?: string }) => {
      guarded(() => {
        const root = repositoryRoot(process.cwd());
        const answer = options.fromFile ? readFileSync(options.fromFile, 'utf-8') : readClipboardText(root);
        const blocks = parseWebchatBlocks(answer);
        if (blocks.length === 0) throw new WebchatError('no file block or SEARCH/REPLACE section found in the answer');
        const changes = applyWebchatBlocks(root, blocks, { dryRun: options.dryRun === true });
        for (const change of changes) console.log(`${change.action}: ${change.path}`);
        if (options.dryRun === true) console.log('Dry run: nothing was written.');
      });
    });

  return cmd;
}
