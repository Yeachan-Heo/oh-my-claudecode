/**
 * Batch of new source messages, the procedure a model follows over it, and the check of its answer.
 *
 * The procedure follows loopx docs/product/use-cases/office-operations/personal-follow-through.md (Apache-2.0):
 * only the owner's own promises are proposed, quoted or third-party text is not, and a date that is not stated
 * is never invented. The checks here do not trust the model: a source must name a message of this batch from the
 * owner, and a due date must be a real calendar date.
 */
import type { Inbox } from "./inbox.js";
import { type FollowThroughPolicy } from "./store.js";
/** Messages read per batch; a longer backlog is read over several runs. */
export declare const BATCH_LIMIT = 50;
export interface BatchMessage {
    source: string;
    sender: string;
    /** True when the sender's platform id equals followThrough.ownerId. */
    fromOwner: boolean;
    text: string;
    ts: string;
}
export interface Batch {
    messages: BatchMessage[];
    /** Inbox id of the last message read; the cursor moves here once the batch is consumed. */
    lastId: number;
}
export interface Proposal {
    source: string;
    text: string;
    due: string | null;
}
export interface ParsedAnswer {
    proposals: Proposal[];
    /** Entries the checks refused: unknown source, not the owner, empty text or a bad date. */
    rejected: number;
}
export declare const PROCEDURE: string;
/**
 * Reads the batch after `cursor` without changing the inbox. A row of a chat that is no longer in `sources` is not
 * returned, but the cursor counts it: `lastId` is the last row read, so the next batch starts after it.
 */
export declare function readBatch(inbox: Inbox, policy: FollowThroughPolicy, cursor: number): Batch;
/**
 * Refuses to read the inbox without an owner, or with sources of several platforms: `ownerId` is one platform's id,
 * so the owner of another platform could never be recognised.
 */
export declare function requireOwnerPlatform(policy: FollowThroughPolicy): void;
export declare function buildPrompt(messages: readonly BatchMessage[]): string;
/**
 * Reads the model's answer. The answer is the first JSON object in the text; an answer without one is refused as a
 * whole, while a single bad entry is counted as rejected and the rest are kept.
 */
export declare function parseAnswer(output: string, messages: readonly BatchMessage[]): ParsedAnswer;
/**
 * The program and arguments that start `claude` on a platform. The npm install on Windows is a `claude.cmd` shim that
 * only cmd.exe runs, so there the call goes through cmd.exe as launch.ts does.
 */
export declare function claudeInvocation(platform: NodeJS.Platform, comspec: string): {
    command: string;
    args: string[];
    verbatim: boolean;
};
/**
 * Runs `claude -p` with the prompt on stdin and returns its stdout. The model gets no tools, no MCP servers and no
 * settings, and the OMC hooks are off in the child, because the prompt carries other people's messages. The exit code
 * is reported, never stderr.
 */
export declare function runClaude(prompt: string, timeoutMs?: number): Promise<string>;
