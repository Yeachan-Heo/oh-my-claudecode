/**
 * The memory blacklist (OMC_MEMORY_GUARD=1): patterns that no memory write may contain.
 *
 * Entries live in .omc/memory/blacklist.json of the repository: every worktree of one repository shares the list.
 * A substring entry matches without regard to case;
 * a regex entry is compiled case-insensitively. memory_blacklist add runs safe-regex on it (memory-guard-tools.ts), so a regex entry
 * that can take exponential time is refused when it is added; the hook and the write checks only compile it. safe-regex is a heuristic: it refuses nested repetition and too many
 * quantifiers, but some overlapping alternations under a repetition (for example (a|aa)+$) pass it,
 * so a regex entry can still run slowly. The pattern length is capped at MAX_REGEX_LENGTH.
 */
export type BlacklistKind = 'substring' | 'regex';
export interface BlacklistEntry {
    /** bl-<8 hex digits> of the kind and the pattern */
    id: string;
    pattern: string;
    kind: BlacklistKind;
    reason: string;
    /** ISO time the entry was added */
    createdAt: string;
}
/** Longest regex pattern accepted; the limit used by loom's conflict rules. */
export declare const MAX_REGEX_LENGTH = 256;
/**
 * The root every worktree of one repository shares: the top level of the main worktree, found from the git common dir.
 * A root that is not a worktree of a normal repository (a submodule, a directory outside git) stands for itself.
 * The answer is kept per directory for the life of the process once git has answered, so git runs once for each directory.
 * A failed or slow git lookup returns root and is not kept: the next check asks git again.
 */
export declare function blacklistRootOf(root: string): string;
/** The blacklist file of the repository `root` belongs to: one list for all of its worktrees. */
export declare function blacklistPath(root: string): string;
export declare function readBlacklist(root: string): BlacklistEntry[];
/** Throws when the pattern cannot be used as a blacklist entry of this kind. */
export declare function validatePattern(pattern: string, kind: BlacklistKind): void;
/** True when the text contains what the entry names. */
export declare function blacklistMatches(entry: BlacklistEntry, text: string): boolean;
/** Add an entry, or return the existing one with the same kind and pattern. */
export declare function addBlacklistEntry(root: string, input: {
    pattern: string;
    kind: BlacklistKind;
    reason: string;
}): BlacklistEntry;
/** Remove an entry. True when one was removed. */
export declare function removeBlacklistEntry(root: string, id: string): boolean;
/**
 * Throws `BLACKLISTED:<id>` when any of the texts matches an entry. Only with the guard on;
 * every write through the memory tools and every restore (lifecycle undo and merge) calls it. Hooks that write
 * notes directly (the <remember> tags) do not.
 */
export declare function assertNotBlacklisted(root: string, texts: string[]): void;
/**
 * Throws `BLACKLISTED:<id>` when a string value or an object key anywhere in `value` matches an entry.
 * Values are matched as text, not as the JSON that holds them, so an escaped quote or a newline still matches.
 * The message names the field and the way out. Only with the guard on.
 * A path and text that the stored memory `previous` already holds are not new, so they do not refuse the write; every new or
 * changed text does, and so does a text the caller writes into an auto-filled field such as a script name or a hot path.
 */
export declare function assertNoBlacklistedField(root: string, value: unknown, previous?: unknown): void;
