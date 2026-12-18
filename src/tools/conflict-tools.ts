/**
 * Git merge-conflict tools of the opt-in `conflict` group (OMC_ENABLE_TOOLS=conflict): conflict_list numbers the blocks
 * of a file at each call, and conflict_resolve replaces one block, after a check that it still has the hash that
 * conflict_list reported.
 */

import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { z } from 'zod';
import { scanConflictLines, type ConflictBlock } from '../../scripts/lib/conflict-scan.mjs';
import { resolveToolFile } from './tool-output.js';

/** Files larger than this are scanned only up to this many bytes, and the output says so. */
const SCAN_MAX_BYTES = 10 * 1024 * 1024;

type ConflictToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const text = (value: string): ConflictToolResult => ({ content: [{ type: 'text', text: value }] });
const fail = (value: string): ConflictToolResult => ({ content: [{ type: 'text', text: value }], isError: true });

/** The lines of a text with the carriage return of each CRLF line removed: markers are matched without it. */
function scanLines(content: string): string[] {
  return content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

/** The first SCAN_MAX_BYTES of a regular file as text. `truncated` when the file is larger. */
function readScanText(file: string, size: number): { content: string; truncated: boolean } {
  const length = Math.min(size, SCAN_MAX_BYTES);
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, 0);
    return { content: buffer.subarray(0, read).toString('utf8'), truncated: size > SCAN_MAX_BYTES };
  } finally {
    closeSync(fd);
  }
}

/** The first 8 hex digits of the SHA-256 of a block's lines, markers included. The same block gives the same hash. */
function blockHash(lines: readonly string[], block: ConflictBlock): string {
  return createHash('sha256').update(lines.slice(block.startLine - 1, block.endLine).join('\n')).digest('hex').slice(0, 8);
}

const conflictListSchema = {
  path: z.string().min(1).describe('File to scan for conflict markers'),
};

export const conflictListTool = {
  name: 'conflict_list',
  description: 'List the git merge-conflict blocks of a file: number, line range, side sizes and a hash for conflict_resolve. Scans the first 10 MB.',
  annotations: { readOnlyHint: true },
  schema: conflictListSchema,
  handler: async (args: { path: string }): Promise<ConflictToolResult> => {
    try {
      const file = resolveToolFile(args.path, { insideProject: false });
      const stat = statSync(file);
      if (!stat.isFile()) return fail(`${args.path} is not a regular file.`);
      const scanned = readScanText(file, stat.size);
      const lines = scanLines(scanned.content);
      const blocks = scanConflictLines(lines, 1);
      const out: string[] = [];
      if (blocks.length === 0) {
        out.push('No conflicts');
      } else {
        const word = blocks.length === 1 ? 'conflict' : 'conflicts';
        out.push(`${blocks.length} unresolved ${word} in ${args.path}`);
        blocks.forEach((block, index) => {
          const base = block.baseLines ? block.baseLines.length : 'none';
          out.push(
            `#${index + 1} L${block.startLine}-${block.endLine} ours=${block.oursLines.length} base=${base} theirs=${block.theirsLines.length} hash=${blockHash(lines, block)}`,
          );
        });
      }
      if (scanned.truncated) out.push('note: file scan hit the 10 MB cap; more conflicts may exist beyond it.');
      return text(out.join('\n'));
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const conflictTools = [conflictListTool];
