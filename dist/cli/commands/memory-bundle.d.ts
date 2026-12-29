import type { Command } from 'commander';
export interface MemoryExportOptions {
    project?: string;
    out?: string;
    jsonFile?: string;
}
/** `omc memory export --out <dir>` or `--json-file <file>`: writes the memory set as a bundle with a new bundle id. */
export declare function memoryExportCommand(options: MemoryExportOptions): Promise<number>;
export interface MemoryLintOptions {
    strict?: boolean;
    json?: boolean;
}
/** `omc memory lint <dir|file>`: exit 0 clean, 1 warnings, 2 critical issues (or any issue with --strict). */
export declare function memoryLintCommand(target: string, options?: MemoryLintOptions): Promise<number>;
export interface MemoryImportOptions {
    project?: string;
    dryRun?: boolean;
    prune?: boolean;
}
export interface MemoryImportFromOptions {
    project?: string;
    env?: NodeJS.ProcessEnv;
    dryRun?: boolean;
    /** claude-auto: a source directory under the projects directory or the autoMemoryDirectory. */
    source?: string;
    /** claude-auto: every project's auto memory. */
    all?: boolean;
    /** mem0, supermemory: the label of the account the records come from. */
    sourceAccount?: string;
    /** mem0: the user id. */
    user?: string;
    /** supermemory: the namespace. */
    namespace?: string;
    /** supermemory: import documents instead of memories. */
    documents?: boolean;
    /** mem0, supermemory: stop after this many records. */
    maxRecords?: number;
    /** mem0, supermemory: the deadline of one request in milliseconds. */
    timeoutMs?: number;
    /** mem0, supermemory: the provider origin; tests point it at a local server. */
    baseUrl?: string;
    /** codex: the folder with MEMORY.md, memory_summary.md and rollout_summaries/. */
    dir?: string;
    /** codex: print the sections and the token estimate; write nothing. */
    preview?: boolean;
    /** codex: the section numbers to import, as "1,3". */
    sections?: string;
    /** codex: condense the sections with a model call per pack of 8. */
    condense?: boolean;
    /** codex: the call limit of a condensing job (default 32). */
    maxCalls?: number;
    /** codex: resume the condensing job; the packs already done are not called again. */
    retry?: boolean;
    /** codex: cancel the condensing job; a later run needs --retry. */
    cancel?: boolean;
    /** gbrain: send the pages; without it only the preview runs. */
    apply?: boolean;
    /** gbrain: pages taken in this run (default 50). */
    limit?: number;
    /** gbrain: only pages of this type. */
    type?: string;
    /** gbrain: only pages whose slug starts with this. */
    slugPrefix?: string;
}
/**
 * `omc memory import --from claude-auto|watch`: imports host memory files as wiki pages. Sources are read only; a repeat import stores
 * nothing new.
 */
export declare function memoryImportFromCommand(from: string, options?: MemoryImportFromOptions): Promise<number>;
/** `omc memory import <dir|file>`: lints first, then writes the elements that differ; --dry-run only plans, --prune removes stale ones. */
export declare function memoryImportCommand(target: string, options?: MemoryImportOptions): Promise<number>;
export interface MemorySyncOptions {
    project?: string;
    /** The shared folder: exactly one of `dir` and `git` is given. */
    dir?: string;
    /** A git remote name of the project, or an address. */
    git?: string;
    push?: boolean;
    pull?: boolean;
    yes?: boolean;
    allowProjectRemote?: boolean;
    allowNonPrivate?: boolean;
}
/**
 * `omc memory sync --dir <folder> [--push|--pull]` or `omc memory sync --git <remote> [--yes]`. Without a flag both directions run for --dir.
 * Exit 1 for a usage error, 2 when a bundle was rejected, 3 when approval is needed for --git.
 */
export declare function memorySyncCommand(options: MemorySyncOptions): Promise<number>;
export interface MemorySyncStatusOptions {
    project?: string;
    json?: boolean;
}
/** `omc memory sync-status [--json]`: the state of the git sync, read locally. It makes no network exchange and works before the first sync. */
export declare function memorySyncStatusCommand(options: MemorySyncStatusOptions): number;
/** Registers `omc memory export|lint|import` under the memory command. */
export declare function registerMemoryBundleCommands(memoryCmd: Command): void;
