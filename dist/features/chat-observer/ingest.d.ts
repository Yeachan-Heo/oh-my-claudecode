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
}
/**
 * The handler of a handed-over window: the window becomes notes in the wiki page of its chat's project. The page is
 * titled with the project name, which does not change when the group is renamed, and carries the tags `chat` and the
 * chat slug. The notes name the dates of the first and last message, since the page is written when the window is read.
 */
export declare function wikiHandler(options: WikiHandlerOptions): (window: ChatWindow) => Promise<void>;
