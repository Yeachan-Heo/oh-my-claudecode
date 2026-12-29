/**
 * The rules an instruction file carries: the high-priority explicit directives that are still active and
 * the notes a person wrote by hand. Learned notes stay out, because the file is committed and shared.
 */
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
export interface InstructionRule {
    /** Stable id: the directive id, or a hash of the note text. */
    id: string;
    /** One line of text with secrets masked. */
    text: string;
}
/**
 * Whether the memory can justify rules in an instruction file: it holds a directive (active or expired) or a manual
 * note. Without one, the rules it writes would be none.
 */
export declare function memoryHoldsRuleSource(memory: ProjectMemory): boolean;
/** The rules to write for `memory` at time `now`, in memory order, each id once. */
export declare function collectRules(memory: ProjectMemory | null, now: number): InstructionRule[];
/** The block lines for `rules`: one bullet per rule, marked with its id. */
export declare function renderRuleLines(rules: InstructionRule[]): string[];
