import type { MigrationItem, MigrationPlanOptions } from './types.js';
/**
 * Instruction files. Project files come from the project scope, the Codex
 * user-level AGENTS.md from the user scope, as for commands and skills.
 */
export declare function planInstructionItems(options: MigrationPlanOptions): MigrationItem[];
