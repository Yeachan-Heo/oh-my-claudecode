/**
 * The data of the memory palace page: wiki pages and claims, project memory, the notepad, the inbox candidates, the
 * open conflicts, the utility conclusions and the git history. Read-only; nothing is written here.
 *
 * The git history is read with argument arrays and no shell, with a 10 second timeout and an 8 MiB output limit.
 * Author names are included only when the people graph is asked for; e-mail addresses are never read.
 */
import type { CustomNote, HotPath, UserDirective } from '../../hooks/project-memory/types.js';
import { type OpenConflict } from '../../lib/memory-guard/open-conflicts.js';
import type { UtilitySubject } from '../../lib/memory-utility/reducer.js';
export interface PalacePage {
    filename: string;
    title: string;
    category: string;
    tags: string[];
    confidence: string;
    lifecycle: string;
    created: string;
    updated: string;
    sources: string[];
    conflict_with: string[];
    content: string;
}
export interface PalaceClaim {
    id: string;
    subject: string;
    claim_kind: string;
    lifecycle: string;
    text: string;
    attribution: string | null;
    evidence: string[];
    recorded_at: string;
}
export interface PalaceCandidate {
    id: string;
    time: string;
    session: string;
    text: string;
    trigger: string;
}
export interface PalaceCommit {
    hash: string;
    date: string;
    subject: string;
    files: string[];
    /** Present only in the people view. */
    author?: string;
}
export interface PalaceDiff {
    hash: string;
    subject: string;
    patch: string;
}
export interface PalaceHistory {
    available: boolean;
    /** False when the patches could not be read: the commits are still listed and `diffs` is empty. */
    patchesAvailable: boolean;
    commits: PalaceCommit[];
    diffs: PalaceDiff[];
}
export interface PalacePerson {
    name: string;
    commits: number;
    files: Array<{
        path: string;
        commits: number;
    }>;
    claims: string[];
    pages: string[];
}
export interface PalaceCochange {
    a: string;
    b: string;
    commits: number;
}
export interface PalaceData {
    generatedAt: string;
    pages: PalacePage[];
    claims: PalaceClaim[];
    projectMemory: {
        notes: CustomNote[];
        directives: UserDirective[];
        hotPaths: HotPath[];
    } | null;
    notepad: string | null;
    /** Null when OMC_MEMORY_CAPTURE is off: the inbox is then not read at all. */
    candidates: PalaceCandidate[] | null;
    conflicts: OpenConflict[];
    utility: UtilitySubject[];
    history: PalaceHistory;
    /** Null unless the people graph was asked for. */
    people: {
        persons: PalacePerson[];
        cochanges: PalaceCochange[];
    } | null;
}
export interface PalaceOptions {
    people: boolean;
}
/**
 * The commits and the last patches. Not a repository, or no commits: unavailable, with nothing in it. A failed patch
 * read (a patch above the output limit, or the timeout) keeps the commits and leaves the patches out.
 */
export declare function readGitHistory(root: string, people: boolean): PalaceHistory;
/** Everything the palace shows, read from the project at `root`. */
export declare function collectPalaceData(root: string, options: PalaceOptions): Promise<PalaceData>;
