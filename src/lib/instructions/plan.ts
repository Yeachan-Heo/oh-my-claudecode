/**
 * The change the rules make to an instruction file. Pure: no file or network access.
 */

import { applyInstructionBlock, readInstructionBlock } from './file.js';
import { renderRuleLines, type InstructionRule } from './rules.js';

export interface InstructionPlan {
  /** The file with the block written. Equal to the input when nothing changes. */
  after: string;
  /** Block lines the change adds. */
  added: string[];
  /** Block lines the change removes. */
  removed: string[];
}

export function planInstructionFile(current: string, rules: InstructionRule[]): InstructionPlan {
  const after = applyInstructionBlock(current, renderRuleLines(rules));
  const before = readInstructionBlock(current) ?? [];
  const next = readInstructionBlock(after) ?? [];
  return {
    after,
    added: next.filter((line) => !before.includes(line)),
    removed: before.filter((line) => !next.includes(line)),
  };
}
