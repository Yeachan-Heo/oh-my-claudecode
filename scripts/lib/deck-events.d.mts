/** Types of the Stream Deck pending-action helpers (scripts/lib/deck-events.mjs). */

export const DECK_KINDS: readonly ['permission', 'question', 'idle'];

export type DeckKind = (typeof DECK_KINDS)[number];

export interface DeckEntry {
  id: string;
  kind: DeckKind;
  session_id: string;
  tool_name: string | null;
  question: string | null;
  cmux: Record<string, string>;
  host_pid: number;
  created_at: string;
}

/** deck.enabled in .omc-config.json; off when unset or unreadable. */
export function deckEnabled(): boolean;

/** The entry file of a session, or null for an id that is not safe as a file name. */
export function deckEntryPath(sessionId: string): string | null;

/** The entry of a session, or null when there is none or it cannot be read. */
export function readDeckEntry(sessionId: string): DeckEntry | null;

/** Every CMUX_* variable of an environment, by name. */
export function cmuxVariables(env: NodeJS.ProcessEnv): Record<string, string>;

/** Writes the entry of a session while deck.enabled is on; null when the switch is off. */
export function writeDeckEntry(input: {
  sessionId: string;
  kind: DeckKind;
  toolName?: string | null;
  question?: string | null;
  env?: NodeJS.ProcessEnv;
}): DeckEntry | null;

/** Removes the entry of a session. True when a file was removed. */
export function clearDeckEntry(sessionId: string): boolean;

/** The pending action a hook event names, or null for any other event. */
export function deckEventForHook(data: Record<string, unknown> | null | undefined): { kind: 'permission' | 'idle'; toolName: string | null } | null;
