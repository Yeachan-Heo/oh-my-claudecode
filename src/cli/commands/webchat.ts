/**
 * `omc webchat`: moves code context to a web chat by the clipboard and applies the answer.
 *
 *   omc webchat copy [--add f]... [--read f]... [--map] "instructions"
 *   omc webchat paste [--dry-run] [--from-file f]
 *   omc webchat run [--add f]... [--read f]... [--map] "instructions"
 *
 * Off unless OMC_WEBCHAT=1. Pasting into the chat and copying its answer stay manual.
 * The flow follows an idea from the copy-paste usage docs of aider (Apache-2.0); no code is taken.
 */

import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { probeGitTopLevel } from '../../lib/worktree-paths.js';
import { buildWebchatPack } from '../../features/webchat/pack.js';
import { copyClipboardText, readClipboardText } from '../../features/webchat/clipboard.js';
import { applyWebchatBlocks, parseWebchatAnswer, skippedMessage } from '../../features/webchat/patch.js';
import { fileSignature, runWebchatLoop } from '../../features/webchat/run.js';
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
async function guarded(action: () => void | Promise<void>): Promise<void> {
  if (!webchatEnabled()) {
    console.error('omc webchat is off. Set OMC_WEBCHAT=1 to enable it.');
    process.exitCode = 1;
    return;
  }
  try {
    await action();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

interface PackOptions {
  add: string[];
  read: string[];
  map?: boolean;
}

/**
 * The listed paths as the repository root sees them. A path is read as the shell gives it: relative to the directory the command runs in
 * (or absolute), so `util.ts` in a subdirectory names that directory's file, not the root's.
 */
function rootRelative(root: string, cwd: string, files: string[]): string[] {
  return files.map((file) => relative(root, resolve(cwd, file)).split(sep).join('/'));
}

function packOf(root: string, words: string[], options: PackOptions) {
  const cwd = process.cwd();
  return {
    root,
    addFiles: rootRelative(root, cwd, options.add),
    readFiles: rootRelative(root, cwd, options.read),
    includeMap: options.map === true,
    instructions: words.join(' '),
  };
}

/**
 * Lines of an input: read from the start, handed out one per call; null once the input has ended.
 * On a terminal a line typed before a call is dropped, so a stray Enter cannot answer a prompt the user has not seen yet.
 */
export function stdinLines(
  input: Readable,
  interactive: boolean,
): { next(): Promise<string | null>; closed(): boolean; close(): void } {
  const reader = createInterface({ input, terminal: interactive });
  const queued: string[] = [];
  const waiting: Array<(line: string | null) => void> = [];
  let ended = false;
  reader.on('line', (line) => {
    const resolve = waiting.shift();
    if (resolve) resolve(line);
    else queued.push(line);
  });
  reader.on('close', () => {
    ended = true;
    for (const resolve of waiting.splice(0)) resolve(null);
  });
  return {
    next: () => {
      if (interactive) queued.length = 0;
      if (queued.length > 0) return Promise.resolve(queued.shift() as string);
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => waiting.push(resolve));
    },
    // True once the input has ended, or Ctrl-C on a terminal closed it (readline closes on Ctrl-C when no SIGINT listener is set).
    // Lines still queued on a pipe are answers the run has not read yet, so the input is closed only once they are used up.
    closed: () => ended && (interactive || queued.length === 0),
    close: () => reader.close(),
  };
}

function addPackOptions(cmd: Command): Command {
  return cmd
    .option('--add <file>', 'file the answer may change; a relative path is from the current directory (repeat for more files)', collect, [])
    .option('--read <file>', 'file given to the chat as context only; a relative path is from the current directory (repeat for more files)', collect, [])
    .option('--map', 'include the list of tracked files (cut at OMC_WEBCHAT_MAP_BYTES, default 8000)', false)
    .argument('[instructions...]', 'what the chat should do; unquoted words are joined by spaces');
}

export function webchatCommand(): Command {
  const cmd = new Command('webchat');
  cmd.description('Copy code context to a web chat and apply its answer (needs OMC_WEBCHAT=1)');

  addPackOptions(
    cmd
      .command('copy')
      .description('Copy the listed files, an optional list of tracked files and the instructions to the clipboard'),
  ).action(async (words: string[] = [], options: PackOptions) => {
    await guarded(() => {
      const root = repositoryRoot(process.cwd());
      const pack = buildWebchatPack(packOf(root, words, options));
      const method = copyClipboardText(pack, root);
      console.log(method === 'OSC 52' ? 'Sent code context to the terminal clipboard (OSC 52).' : 'Copied code context to clipboard');
    });
  });

  cmd
    .command('paste')
    .description('Apply the file blocks of a chat answer, read from the clipboard or from --from-file')
    .option('--dry-run', 'check the blocks and list the changes without writing', false)
    .option('--from-file <file>', 'read the answer from this file instead of the clipboard')
    .action(async (options: { dryRun?: boolean; fromFile?: string }) => {
      await guarded(() => {
        const root = repositoryRoot(process.cwd());
        const answer = options.fromFile ? readFileSync(options.fromFile, 'utf-8') : readClipboardText(root);
        const { blocks, skipped } = parseWebchatAnswer(answer, { root });
        for (const skip of skipped) console.error(`Warning: ${skippedMessage(skip)}`);
        if (blocks.length === 0) throw new WebchatError('no file block or SEARCH/REPLACE section found in the answer');
        const changes = applyWebchatBlocks(root, blocks, { dryRun: options.dryRun === true });
        for (const change of changes) console.log(`${change.action}: ${change.path}`);
        if (options.dryRun === true) console.log('Dry run: nothing was written.');
      });
    });

  addPackOptions(
    cmd
      .command('run')
      .description('Keep the clipboard in step with the chat: copy the context, then apply each answer after an Enter'),
  ).action(async (words: string[] = [], options: PackOptions) => {
    await guarded(async () => {
      const root = repositoryRoot(process.cwd());
      const env = process.env;
      const listed = rootRelative(root, process.cwd(), [...options.add, ...options.read]);
      const lines = stdinLines(process.stdin, Boolean(process.stdin.isTTY));
      try {
        await runWebchatLoop(
          root,
          {
            buildPack: () => buildWebchatPack({ ...packOf(root, words, options), env }),
            copyClipboard: (text) => copyClipboardText(text, root, env),
            readClipboard: () => readClipboardText(root, env),
            fileSignature: () => fileSignature(root, listed),
            nextLine: () => lines.next(),
            closed: () => lines.closed(),
            log: (line) => console.log(line),
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          },
        );
      } finally {
        lines.close();
      }
    });
  });

  return cmd;
}
