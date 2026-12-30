/**
 * Entry points of the memory utility hooks. scripts/memory-utility-posttool.mjs and scripts/memory-recall.mjs load the
 * bundle dist/hooks/memory-utility-bridge.cjs, built by scripts/build-memory-utility-bridge.mjs. Both functions are
 * fail-open: an error leaves the tool result and the prompt as they are.
 */
import { type PostToolEvent } from './record.js';
export interface PostToolInput extends PostToolEvent {
    /** The payload's cwd: the observations and the recall state go to its memory utility root, as memory_feedback and the CLI read them. */
    cwd: string;
}
export declare function recordPostToolEvent(input: PostToolInput): Promise<void>;
export declare function recordOwnerCorrectionEvent(input: {
    cwd: string;
    sessionId: string;
    prompt: string;
}): void;
