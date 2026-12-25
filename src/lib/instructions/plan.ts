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

/** A block line without the '\r' that ends it in a CRLF file, so the comparison and the diff see the same text. */
const stripCr = (line: string): string => line.replace(/\r$/, '');

export function planInstructionFile(current: string, rules: InstructionRule[]): InstructionPlan {
  const after = applyInstructionBlock(current, renderRuleLines(rules));
  const before = (readInstructionBlock(current) ?? []).map(stripCr);
  const next = (readInstructionBlock(after) ?? []).map(stripCr);
  return {
    after,
    added: next.filter((line) => !before.includes(line)),
    removed: before.filter((line) => !next.includes(line)),
  };
}
