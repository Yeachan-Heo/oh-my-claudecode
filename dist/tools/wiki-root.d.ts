/**
 * Wiki root of a tool call. Kept apart from wiki-tools.ts so the tool modules that extend the wiki surface
 * (wiki-claims-tools.ts) can use it without importing wiki-tools.ts.
 */
import { ForeignWorkingDirectoryError } from '../lib/worktree-paths.js';
/**
 * Resolve the wiki root for a tool call, rejecting foreign-repository
 * workingDirectory values visibly (#3858). The rejection reaches the MCP
 * caller as isError. Canonical provided/trusted roots stay internal; the
 * error message uses the caller-supplied label and a basename-only trusted
 * root so host paths the caller did not supply are not disclosed.
 */
export declare function resolveWikiRoot(workingDirectory: string | undefined): {
    ok: true;
    root: string;
} | {
    ok: false;
    error: ForeignWorkingDirectoryError;
};
/**
 * The wiki root a memory write is judged and settled against. Unlike memoryRootOf, a linked worktree keeps its own wiki,
 * so the pages of that worktree are compared. A foreign-repository workingDirectory throws the error the wiki tools reply with.
 */
export declare function guardWikiRoot(workingDirectory: string | undefined): string;
