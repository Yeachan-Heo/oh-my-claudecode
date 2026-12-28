/**
 * The change the rules make to an instruction file. Pure: no file or network access.
 */
import { type InstructionRule } from './rules.js';
export interface InstructionPlan {
    /** The file with the block written. Equal to the input when nothing changes. */
    after: string;
    /** Block lines the change adds. */
    added: string[];
    /** Block lines the change removes. */
    removed: string[];
}
export declare function planInstructionFile(current: string, rules: InstructionRule[]): InstructionPlan;
