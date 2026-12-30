/**
 * `omc deck status --json` and `omc deck reply <session> --id <id> --key <key>`: the Stream Deck side of the pending-action
 * entries that the hooks write (scripts/lib/deck-events.mjs). Scope and the reply checks: docs/STREAMDECK.md.
 */
import { type DeckKind } from '../../../scripts/lib/deck-events.mjs';
export declare const DECK_HELP = "Usage: omc deck <status|reply>\n  omc deck status --json\n  omc deck reply <session> --id <id> --key <1-4|enter|esc|shift+tab>\nNeeds deck.enabled in .omc-config.json. See docs/STREAMDECK.md.";
export type CoordinatorAction = 'submit_answer' | 'decide_permission';
export interface DeckStatusRow {
    session: string;
    id: string;
    kind: DeckKind;
    tool_name: string | null;
    question: string | null;
    created_at: string;
    /** False for a session with no cmux surface: the reply path cannot reach it. */
    reachable: boolean;
    /** The coordinator tool that answers this action, for a session in the coordinator registry. */
    coordinator: CoordinatorAction | null;
}
export interface DeckReplyResult {
    exitCode: number;
    message: string;
}
/** Every pending action on disk, oldest first. Nothing is listed while deck.enabled is off. */
export declare function deckStatus(): DeckStatusRow[];
/**
 * Sends one key to the cmux surface of a pending action, after five checks. Every refusal is exit code 2 and sends no key.
 * A refusal at check 4 for a stale entry removes the entry. A successful send removes the entry it answered, except a
 * question, which is marked answered. A coordinator session is refused before the checks. A missing
 * cmux binary is exit code 1. The entry is claimed before the checks, so a reply that runs at the same time finds no entry
 * and sends nothing; every other outcome returns the entry to its file.
 */
export declare function deckReply(session: string, options: {
    id: string;
    key: string;
}, env?: NodeJS.ProcessEnv): Promise<DeckReplyResult>;
/** `omc deck status|reply`. Returns the exit code. */
export declare function deckCommand(subcommand: string | undefined, args?: string[]): Promise<number>;
