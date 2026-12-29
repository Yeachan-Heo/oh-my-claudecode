/**
 * The instruction file (AGENTS.md or CLAUDE.md) that carries the generated rules block: its target,
 * its safety checks and the marked block itself.
 */
export declare const INSTRUCTIONS_START = "<!-- omc:instructions:start -->";
export declare const INSTRUCTIONS_END = "<!-- omc:instructions:end -->";
export declare const INSTRUCTIONS_MAX_BYTES: number;
export declare const INSTRUCTION_TARGETS: readonly ["AGENTS.md", "CLAUDE.md"];
export type InstructionTarget = (typeof INSTRUCTION_TARGETS)[number];
/**
 * A refusal with the exit code of `omc instructions`: 2 for a wrong request or configuration, 3 for an
 * instruction file that cannot be edited safely, 1 for anything else.
 */
export declare class InstructionsError extends Error {
    readonly exitCode: 1 | 2 | 3;
    constructor(exitCode: 1 | 2 | 3, message: string);
}
/** The text of an instruction file, or exit 3 when it is too large, not UTF-8 or holds a private key. */
export declare function checkInstructionBytes(bytes: Buffer): string;
/**
 * The file to edit: the one that was asked for, else AGENTS.md, or CLAUDE.md when only that one exists.
 */
export declare function chooseInstructionTarget(root: string, requested: string | undefined): InstructionTarget;
export interface BlockBounds {
    start: number;
    end: number;
}
/** The indexes of the start and end marker lines in `lines`, or null when the file has no block. */
export declare function blockBounds(lines: string[]): BlockBounds | null;
/** The lines between the block markers, or null when the file has no block. */
export declare function readInstructionBlock(content: string): string[] | null;
/**
 * Refuses (exit 2) to replace a block that holds text when the memory has no directive and no manual note: the rules it
 * would write are none, so the block would be cleared. Expired directives count, since the memory still holds them.
 */
export declare function refuseClearingBlock(content: string, memoryHoldsRuleSource: boolean): void;
/** The rule id a line is marked with, or null when it carries no marker. */
export declare function ruleIdOfLine(line: string): string | null;
/** The rule ids marked in the block, in order. Empty when the file has no block. */
export declare function instructionBlockIds(content: string): string[];
/**
 * The file with its block replaced by `lines`. A file without a block gets one at the end; an empty
 * `lines` leaves such a file as it is.
 */
export declare function applyInstructionBlock(content: string, lines: string[]): string;
