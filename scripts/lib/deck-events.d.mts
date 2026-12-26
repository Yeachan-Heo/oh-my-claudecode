/** Types of the Stream Deck pending-action helpers (scripts/lib/deck-events.mjs). */

export const DECK_KINDS: readonly ['permission', 'question', 'idle'];

export type DeckKind = (typeof DECK_KINDS)[number];

export interface DeckEntry {
  id: string;
  kind: DeckKind;
  session_id: string;
  tool_name: string | null;
  tool_use_id: string | null;
  question: string | null;
  cmux: Record<string, string>;
  host_pid: number;
  created_at: string;
  tool_input_digest?: string | null;
  answered_at?: string;
}

/** deck.enabled in .omc-config.json; off when unset or unreadable. */
export function deckEnabled(): boolean;

/** The entry file of a session, or null for an id that is not safe as a file name. */
export function deckEntryPath(sessionId: string): string | null;

/** The entry of a session, or null when there is none or it cannot be read. */
export function readDeckEntry(sessionId: string): DeckEntry | null;

/** The CMUX_SURFACE_ID and CMUX_WORKSPACE_ID of an environment; no other variable is kept. */
export function cmuxVariables(env: NodeJS.ProcessEnv): Record<string, string>;

/** True when a parsed entry has the shape the readers rely on. */
export function isDeckEntry(value: unknown): value is DeckEntry;

/** Text as compared on a screen: secrets masked (stored literals with whitespace equivalence, line wraps included), whitespace runs collapsed, ends trimmed. The stored question is masked by the same rule. Pass `literals: false` to skip stored-secret literal masking. */
export function deckMatchText(text: string, options?: { literals?: boolean }): string;

/** Writes the entry of a session while deck.enabled is on; null when the switch is off or a question cannot be masked because the secret store is unreadable. The file mode is 0600. */
export function writeDeckEntry(input: {
  sessionId: string;
  kind: DeckKind;
  toolName?: string | null;
  toolUseId?: string | null;
  toolInput?: unknown;
  question?: string | null;
  env?: NodeJS.ProcessEnv;
}): DeckEntry | null;

/**
 * Removes the entry of a session. Without `tool` it always removes it; with `tool` only when that finished tool run
 * answers the entry. True when a file was removed.
 */
export function clearDeckEntry(
  sessionId: string,
  tool?: { toolUseId?: string | null; toolName?: string | null; toolInput?: unknown } | null,
): boolean;

export interface DeckClaim {
  path: string;
  claimPath: string;
  entry: unknown;
}

export function claimDeckEntry(sessionId: string): DeckClaim | null;
export function releaseDeckEntry(claim: DeckClaim): void;
export function consumeDeckEntry(claim: DeckClaim): void;
/** Marks a claimed question as answered and puts it back; the next reply refuses it while the host still waits. */
export function answerDeckEntry(claim: DeckClaim): void;

/** The pending action a hook event names, or null for any other event. */
export function deckEventForHook(
  data: Record<string, unknown> | null | undefined,
): { kind: 'permission' | 'idle'; toolName: string | null; toolUseId: string | null; toolInput: unknown } | null;
