/**
 * Index pointers for a task prompt: up to three definitions that the request most likely means, as one block of text for
 * the model to read. The rules follow the issue-code-pointers guide of loom (Apache-2.0): the request is the text of the
 * prompt without its task wrapper and without sentences about the way of working; secrets are redacted; a prompt that
 * asks for no action, a low-confidence match and a close second candidate give no block. The block only points at
 * definitions; it never tells the model to edit anything. Off unless OMC_CODE_POINTERS=1 (prompt hook) or
 * OMC_CODE_POINTERS_AGENTS=1 (subagent prompts).
 */
export declare const POINTER_HEADER = "Index pointers for this prompt, candidates: Read a line range to check one, search if none fits:";
/** Time limit of one pointer block, in milliseconds. Past it, the prompt goes on without a block. */
export declare const POINTER_DEADLINE_MS = 2500;
/**
 * Most names of the repository that a pointer block lists. A larger repository gets no block: its listing and stat-s run
 * synchronously, so a limit on the deadline alone would not bound the hook.
 */
export declare const POINTER_MAX_FILES = 20000;
export declare function codePointersEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function codePointersAgentsEnabled(env?: NodeJS.ProcessEnv): boolean;
/** The request in the prompt: wrappers and working-style sentences removed, secrets redacted, cut to 2000 characters. */
export declare function promptQuery(prompt: string): string;
/**
 * The pointer block for a prompt, or '' when there is none. Refreshes the index first, so it may parse changed files.
 * Throws when the project is not a git repository; pointerBlockWithin turns that into no block.
 */
export declare function pointerBlock(root: string, prompt: string, maxFiles?: number, signal?: AbortSignal): Promise<string>;
/**
 * pointerBlock with a time limit. Any failure, or a block that is not ready within deadlineMs, gives ''. The elapsed time is
 * checked as well as the timer: a refresh that only uses synchronous work (git ls-files, the database) never yields to the
 * timer, so it would otherwise finish first and be used after the deadline. At the limit the work is aborted: no further
 * parse batch starts and a batch running in a worker is terminated. Batches already stored stay in the index.
 */
export declare function pointerBlockWithin(root: string, prompt: string, deadlineMs?: number, maxFiles?: number): Promise<string>;
