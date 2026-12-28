/**
 * The write guard (OMC_MEMORY_GUARD=1): judges a memory write and applies the
 * conflict policy. A conflict flags both sides (manual_review), or the older side is
 * replaced (newest_wins). Every entry point returns null when the guard is off.
 */
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { type WriteInput, type WriteJudgement } from './verdict.js';
import { type ConflictPolicy } from './config.js';
export interface GuardDecision {
    judgement: WriteJudgement;
    policy: ConflictPolicy;
    kind: WriteInput['kind'];
    /** The stored text of each conflicting note, so the reply can show the text newest_wins removed. */
    withText: Map<string, string>;
}
/**
 * Judge a write against the stored memory. `memory` is the project memory to compare with (undefined loads
 * it from memoryRoot, the root of the notes and directives); `exclude` is the id of an item that is being written and must not be compared with itself.
 * Throws when the policy cannot be applied: newest_wins replaces a wiki page only with OMC_WIKI_HISTORY=1.
 */
export declare function judgeMemoryWrite(root: string, memoryRoot: string, input: WriteInput, memory?: ProjectMemory | null, exclude?: string): Promise<GuardDecision | null>;
/** The line a tool result ends with for a write that is not clear. Empty for clear or when the guard is off. */
export declare function guardLine(decision: GuardDecision | null): string;
/** Set the conflict flags of a wiki page. MUST NOT be called while the project memory lock is held by the same caller. */
export declare function flagWikiPage(root: string, filename: string, others: string[]): void;
/**
 * Write-path settlement for a new wiki page (wiki_ingest, wiki_add). `filename` is the page just written.
 * Memory items are changed under their own lock, taken after the wiki lock is released.
 */
export declare function settleWikiWrite(root: string, memoryRoot: string, filename: string, decision: GuardDecision | null): Promise<void>;
/**
 * Write-path settlement for a note or directive that is already in `memory` (the caller holds the project
 * memory lock and saves the memory afterwards). Wiki sides are changed under the wiki lock.
 */
export declare function settleMemoryWrite(root: string, memory: ProjectMemory, newId: string, decision: GuardDecision | null): void;
/**
 * Judge the notes and directives of `next` that are new or changed against `previous` (project memory
 * written as a whole). Each one is settled in `next`, which the caller saves.
 * Every refusal happens before any settlement: the changed items are all judged first, then settled, so a
 * refused write leaves the wiki pages and the memory as they were.
 */
export declare function settleChangedMemoryItems(root: string, memoryRoot: string, previous: ProjectMemory | null, next: ProjectMemory): Promise<GuardDecision[]>;
