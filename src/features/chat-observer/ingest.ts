import { ingestKnowledge } from '../../hooks/wiki/ingest.js';
import type { Contacts } from './contacts.js';
import type { ChatRegistry } from './projects.js';
import type { ChatWindow } from './windows.js';

export interface WikiHandlerOptions {
  /** Project root whose wiki receives the notes. */
  root: string;
  sourceId: string;
  registry: ChatRegistry;
  contacts: Contacts;
  /** Turns a window into notes, or null when there is nothing to keep. Throws when the model call failed. */
  extract: (window: ChatWindow, contacts: Contacts) => Promise<string | null>;
  /** Receives the warnings of a write, e.g. the unreadable list lines it replaced. */
  log: (message: string) => void;
}

/**
 * The handler of a handed-over window: the window becomes notes in the wiki page of its chat's project. The page is
 * titled with the project name, which does not change when the group is renamed, and carries the tags `chat` and the
 * chat slug. The notes name the dates of the first and last message, since the page is written when the window is read.
 */
export function wikiHandler(options: WikiHandlerOptions): (window: ChatWindow) => Promise<void> {
  return async (window) => {
    const first = window.lines[0];
    const last = window.lines[window.lines.length - 1];
    if (!first || !last) return;
    const from = new Date(first.ts).toISOString();
    const to = new Date(last.ts).toISOString();
    const { project, slug } = options.registry.projectFor(options.sourceId, window.chatId, window.chatName);
    const notes = await options.extract(window, options.contacts);
    if (!notes) return;
    const result = ingestKnowledge(options.root, {
      title: project,
      content: `Messages from ${from} to ${to}.\n\n${notes}`,
      category: 'reference',
      tags: ['chat', slug],
      sources: [`${options.sourceId}:${window.conversation}:${from}..${to}`],
    });
    if (result.warning) options.log(`Warning: ${result.updated[0]}: ${result.warning}`);
  };
}
