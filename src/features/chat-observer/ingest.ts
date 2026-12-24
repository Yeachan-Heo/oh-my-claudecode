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
  /** Turns a window into notes, or null when there is nothing to keep. */
  extract: (window: ChatWindow, contacts: Contacts) => Promise<string | null>;
}

/**
 * The handler of a handed-over window: the window becomes notes in the wiki page of its chat's project. The page is
 * titled with the project name, which does not change when the group is renamed, and carries the tags `chat` and the
 * chat slug.
 */
export function wikiHandler(options: WikiHandlerOptions): (window: ChatWindow) => Promise<void> {
  return async (window) => {
    const { project, slug } = options.registry.projectFor(options.sourceId, window.chatId, window.chatName);
    const notes = await options.extract(window, options.contacts);
    if (!notes) return;
    ingestKnowledge(options.root, {
      title: project,
      content: notes,
      category: 'reference',
      tags: ['chat', slug],
      sources: [`${options.sourceId}:${window.conversation}:${window.openedAt}`],
    });
  };
}
