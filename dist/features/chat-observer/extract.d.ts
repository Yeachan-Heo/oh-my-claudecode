import type { Contacts } from './contacts.js';
import type { ChatWindow } from './windows.js';
/**
 * Turns one window into notes with a one-shot `claude -p` child (scripts/provider/lib/claude-child.cjs): no tools, no
 * hooks, no session on disk. The window is untrusted text, so the prompt says so, and every secret shape is masked
 * before the model sees it and before the answer is stored.
 */
export declare const EXTRACT_MODEL = "haiku";
export declare const EXTRACT_ROLE: string;
export interface ChildCall {
    env: NodeJS.ProcessEnv;
    role: string;
    model: string;
    prompt: string;
    maxTurns: number;
}
export interface ChildResult {
    code: number | null;
    signal?: string | null;
    stdout: string;
    stderr?: string;
    timedOut: boolean;
    error: string | null;
}
export type RunChild = (call: ChildCall) => Promise<ChildResult>;
/**
 * The claude-child.cjs script of the package. The source runs from src/features/chat-observer, dist from
 * dist/features/chat-observer and the CJS bundle from bridge/, so the package root is the first of the three levels
 * above `here` that holds the script.
 */
export declare function claudeChildPath(here?: string): string;
/** The real child: loaded only when a window is extracted, so importing this module starts nothing. */
export declare const runClaudeChildCall: RunChild;
/** The window as the model reads it, with secrets masked. */
export declare function transcriptOf(window: ChatWindow, contacts: Contacts): string;
/**
 * The notes in the answer of `claude --output-format json`: null when the model answered NONE. A call that failed,
 * or an answer that is not a result, throws with the reason, so the window is not taken for an empty one.
 */
export declare function parseAnswer(result: ChildResult): string | null;
/** Notes for one window, or null when the model found nothing to keep. Throws when the model call failed. */
export declare function extractNotes(window: ChatWindow, contacts: Contacts, run?: RunChild, env?: NodeJS.ProcessEnv): Promise<string | null>;
