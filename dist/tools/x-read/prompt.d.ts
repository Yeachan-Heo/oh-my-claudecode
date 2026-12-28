/**
 * The instructions that tell the model which X tool calls to make and how to format the answer. The template is ported
 * from oh-my-pi crates/web/src/sites/x-read.md (MIT). The renderer follows `system_prompt` in
 * crates/web/src/sites/twitter.rs: `{{#if kind}}` blocks keep only the branch of the read, and `{{jsonStringify name}}`
 * writes a value as a JSON string.
 */
import type { XTarget } from './target.js';
/** The system message that goes with a read of `target`. */
export declare function xReadSystemPrompt(target: XTarget): string;
