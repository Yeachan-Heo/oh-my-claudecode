/**
 * The instruction file (AGENTS.md or CLAUDE.md) that carries the generated rules block: its target,
 * its safety checks and the marked block itself.
 */

import { existsSync } from 'fs';
import { join } from 'path';

export const INSTRUCTIONS_START = '<!-- omc:instructions:start -->';
export const INSTRUCTIONS_END = '<!-- omc:instructions:end -->';
export const INSTRUCTIONS_MAX_BYTES = 256 * 1024;
export const INSTRUCTION_TARGETS = ['AGENTS.md', 'CLAUDE.md'] as const;
export type InstructionTarget = (typeof INSTRUCTION_TARGETS)[number];

/** The first line of a private key block. A file that holds one is refused. */
export const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i;
const RULE_MARKER = /<!-- omc:([A-Za-z0-9_-]+) -->/;

/**
 * A refusal with the exit code of `omc instructions`: 2 for a wrong request or configuration, 3 for an
 * instruction file that cannot be edited safely, 1 for anything else.
 */
export class InstructionsError extends Error {
  readonly exitCode: 1 | 2 | 3;

  constructor(exitCode: 1 | 2 | 3, message: string) {
    super(message);
    this.name = 'InstructionsError';
    this.exitCode = exitCode;
  }
}

/** The text of an instruction file, or exit 3 when it is too large, not UTF-8 or holds a private key. */
export function checkInstructionBytes(bytes: Buffer): string {
  if (bytes.length > INSTRUCTIONS_MAX_BYTES) {
    throw new InstructionsError(3, 'instruction file is over 256 KiB; refusing to edit it');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new InstructionsError(3, 'instruction file is not UTF-8; refusing to edit it');
  }
  if (PRIVATE_KEY_BLOCK.test(text)) {
    throw new InstructionsError(3, 'instruction file holds a private key block; refusing to edit it');
  }
  return text;
}

/**
 * The file to edit: the one that was asked for, else AGENTS.md, or CLAUDE.md when only that one exists.
 */
export function chooseInstructionTarget(root: string, requested: string | undefined): InstructionTarget {
  if (requested !== undefined) {
    if (!(INSTRUCTION_TARGETS as readonly string[]).includes(requested)) {
      throw new InstructionsError(2, `--target must be one of ${INSTRUCTION_TARGETS.join(', ')}`);
    }
    return requested as InstructionTarget;
  }
  if (!existsSync(join(root, 'AGENTS.md')) && existsSync(join(root, 'CLAUDE.md'))) return 'CLAUDE.md';
  return 'AGENTS.md';
}

export interface BlockBounds {
  start: number;
  end: number;
}

/** The indexes of the start and end marker lines in `lines`, or null when the file has no block. */
export function blockBounds(lines: string[]): BlockBounds | null {
  const starts: number[] = [];
  const ends: number[] = [];
  lines.forEach((line, index) => {
    if (line.trim() === INSTRUCTIONS_START) starts.push(index);
    if (line.trim() === INSTRUCTIONS_END) ends.push(index);
  });
  if (starts.length === 0 && ends.length === 0) return null;
  if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) {
    throw new InstructionsError(3, 'instruction file has unpaired omc:instructions markers; refusing to edit it');
  }
  return { start: starts[0], end: ends[0] };
}

/** The lines between the block markers, or null when the file has no block. */
export function readInstructionBlock(content: string): string[] | null {
  const lines = content.split('\n');
  const bounds = blockBounds(lines);
  if (!bounds) return null;
  return lines.slice(bounds.start + 1, bounds.end);
}

/**
 * Refuses (exit 2) to replace a block that holds text when the memory has no directive and no manual note: the rules it
 * would write are none, so the block would be cleared. Expired directives count, since the memory still holds them.
 */
export function refuseClearingBlock(content: string, memoryHoldsRuleSource: boolean): void {
  if (memoryHoldsRuleSource) return;
  if (!(readInstructionBlock(content) ?? []).some((line) => line.trim() !== '')) return;
  throw new InstructionsError(
    2,
    'the rules block has text, but project memory holds no directive and no manual note, so the rules would be cleared. ' +
      'Add a directive or a manual note to project memory to keep them; to drop them on purpose, delete the block by hand.',
  );
}

/** The rule id a line is marked with, or null when it carries no marker. */
export function ruleIdOfLine(line: string): string | null {
  return RULE_MARKER.exec(line)?.[1] ?? null;
}

/** The rule ids marked in the block, in order. Empty when the file has no block. */
export function instructionBlockIds(content: string): string[] {
  const ids: string[] = [];
  for (const line of readInstructionBlock(content) ?? []) {
    const id = ruleIdOfLine(line);
    if (id !== null) ids.push(id);
  }
  return ids;
}

/**
 * The file with its block replaced by `lines`. A file without a block gets one at the end; an empty
 * `lines` leaves such a file as it is.
 */
export function applyInstructionBlock(content: string, lines: string[]): string {
  const split = content.split('\n');
  const bounds = blockBounds(split);
  if (bounds) {
    // The block keeps the line ends of its start marker; a CRLF line elsewhere in the file does not change them.
    const cr = split[bounds.start].endsWith('\r') ? '\r' : '';
    return [...split.slice(0, bounds.start + 1), ...lines.map((line) => line + cr), ...split.slice(bounds.end)].join('\n');
  }
  if (lines.length === 0) return content;
  // A CRLF file stays CRLF: the lines written here end with '\r' like the rest of the file.
  const cr = content.includes('\r\n') ? '\r' : '';
  const base = content === '' || content.endsWith('\n') ? content : `${content}${cr}\n`;
  const separator = base === '' ? '' : `${cr}\n`;
  return `${base}${separator}${[INSTRUCTIONS_START, ...lines, INSTRUCTIONS_END].map((line) => line + cr).join('\n')}\n`;
}
