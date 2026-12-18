import { join } from 'node:path';
import { Command } from 'commander';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { ChatObserver, replayEvents } from '../../features/chat-observer/observer.js';
import { windowOptionsFromEnv } from '../../features/chat-observer/constants.js';
import { loadContacts, type Contacts } from '../../features/chat-observer/contacts.js';
import { ChatRegistry } from '../../features/chat-observer/projects.js';
import { wikiHandler } from '../../features/chat-observer/ingest.js';
import { extractNotes } from '../../features/chat-observer/extract.js';
import { renderWindow } from '../../features/chat-observer/render.js';
import { readReplayFile } from '../../features/chat-observer/sources/replay.js';
import type { ChatWindow } from '../../features/chat-observer/windows.js';

/** The chat observer is off unless OMC_OBSERVER is exactly 1. */
export function observerEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_OBSERVER === '1';
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

interface ObserveOptions {
  replay?: string;
  dryRun?: boolean;
  root: string;
  includeDirect?: boolean;
  chat: string[];
}

function fail(message: string, code: number): void {
  console.error(`Error: ${message}`);
  process.exitCode = code;
}

/** Prints one window for a dry run: no model call and no wiki write. */
function printWindow(window: ChatWindow, contacts: Contacts): void {
  console.log(`--- ${window.chatName}${window.thread ? ' (thread)' : ''}, conversation ${window.conversation}, ${window.lines.length} lines`);
  console.log(renderWindow(window, contacts));
}

async function runReplay(options: ObserveOptions & { replay: string }): Promise<void> {
  const stateRoot = getOmcRoot(options.root);
  const contacts = loadContacts(join(stateRoot, 'observer', 'contacts.json'));
  const handle = options.dryRun
    ? async (window: ChatWindow) => printWindow(window, contacts)
    : wikiHandler({
      root: options.root,
      sourceId: 'replay',
      registry: new ChatRegistry(join(stateRoot, 'observer', 'chats.json')),
      contacts,
      extract: window => extractNotes(window, contacts),
    });
  const observer = new ChatObserver({
    sourceId: 'replay',
    windows: windowOptionsFromEnv(),
    includeDirect: options.includeDirect ?? false,
    onlyChats: options.chat,
    handle,
    log: message => console.error(message),
  });
  await replayEvents(readReplayFile(options.replay), observer);
}

/**
 * `omc observe`: reads chat groups and writes what they decided into the wiki of the project. The commands run only
 * with OMC_OBSERVER=1.
 *
 *   omc observe --replay <file.jsonl> [--dry-run] [--include-direct] [--chat <id>]...
 */
export function observeCommand(): Command {
  const command = new Command('observe');
  command.description('Turn chat groups into wiki notes (off unless OMC_OBSERVER=1)');
  command
    .option('--replay <file>', 'replay a JSONL file of chat events instead of a live source')
    .option('--dry-run', 'print the windows without calling the model or writing the wiki')
    .option('--root <dir>', 'project whose wiki receives the notes', process.cwd())
    .option('--include-direct', 'keep one-to-one chats too')
    .option('--chat <id>', 'keep only this chat (repeatable)', collect, [])
    .action(async (options: ObserveOptions) => {
      if (!observerEnabled(process.env)) {
        fail('omc observe needs OMC_OBSERVER=1 (the chat observer is off by default).', 2);
        return;
      }
      if (!options.replay) {
        fail('pass --replay <file.jsonl> (live sources are added with the source commands).', 2);
        return;
      }
      try {
        await runReplay({ ...options, replay: options.replay });
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), 1);
      }
    });
  return command;
}
