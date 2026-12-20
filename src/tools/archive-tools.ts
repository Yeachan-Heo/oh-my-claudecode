/**
 * archive_read: lists and reads an archive without unpacking it to disk. The tool is in the opt-in group `archive`.
 */

import { z } from 'zod';
import { singleErrorBlock } from '../agents/prompt-helpers.js';
import { findArchiveNode, listArchiveDirectory, normalizeEntryPath, openArchive } from './archive-reader.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';
import type { ToolDefinition } from './types.js';

/** The most text one call returns, before the frame. */
const MAX_OUTPUT_BYTES = 32 * 1024;
/** Lines of one page. The page is kept below the output cap so the footer that names the next offset fits. */
const PAGE_BYTES = 31 * 1024;
/** A file whose first bytes hold a NUL byte is binary: only its size is returned. */
const BINARY_SCAN_BYTES = 8 * 1024;

const archiveShape = {
  path: z.string().describe('Archive file path'),
  entry: z.string().optional().describe('Path inside the archive (omit for the root)'),
  offset: z.number().int().min(0).optional().describe('First line or listing index (default 0)'),
  limit: z.number().int().min(1).optional().describe('Most lines or listing entries to return'),
};
const archiveInput = z.object(archiveShape);

export const archiveReadTool: ToolDefinition<typeof archiveShape> = {
  name: 'archive_read',
  description:
    'Lists and reads a zip, tar or tar.gz archive without unpacking it to disk. Without entry it lists the root; a directory lists its children; a file returns its text. Long output is paged: use the offset it names.',
  annotations: { readOnlyHint: true },
  schema: archiveShape,
  handler: async (rawArgs) => {
    const parsed = archiveInput.safeParse(rawArgs);
    if (!parsed.success) {
      return singleErrorBlock(`Invalid arguments: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    }
    const args = parsed.data;
    try {
      const archivePath = resolveToolFile(args.path, { insideProject: false });
      const archive = await openArchive(archivePath);
      try {
        const entryPath = normalizeEntryPath(args.entry ?? '');
        const node = findArchiveNode(archive, entryPath);
        if (!node) return singleErrorBlock(`Archive entry not found: ${args.entry ?? '/'}`);

        let lines: string[];
        if (node.isDirectory) {
          lines = listArchiveDirectory(archive, entryPath).map((child) =>
            child.isDirectory ? `${child.name}/` : `${child.name}  ${child.size} B`,
          );
        } else {
          const entry = archive.entries.get(entryPath);
          if (!entry) return singleErrorBlock(`Archive entry not found: ${args.entry ?? '/'}`);
          const bytes = await entry.read();
          if (isBinary(bytes)) {
            lines = [`Binary file, ${bytes.length} bytes; contents not shown.`];
          } else {
            lines = Buffer.from(bytes).toString('utf8').split('\n');
            if (lines[lines.length - 1] === '') lines.pop();
            lines = lines.map((line) => line.replace(/\r$/, ''));
          }
        }

        const page = pageLines(lines, args.offset ?? 0, args.limit);
        const footer = page.next === undefined ? '' : `\n[more: next offset ${page.next} of ${lines.length}]`;
        const text = frameUntrusted(capToolText(page.text + footer, MAX_OUTPUT_BYTES), {
          tool: 'archive_read',
          source: args.path,
        });
        return { content: [{ type: 'text' as const, text }] };
      } finally {
        await archive.close();
      }
    } catch (error) {
      return singleErrorBlock(error instanceof Error ? error.message : String(error));
    }
  },
};

function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, BINARY_SCAN_BYTES).includes(0);
}

/**
 * The lines from `offset`, at most `limit` of them and PAGE_BYTES of text. `next` is the index of the first line that
 * was not returned, or undefined when the page reaches the end. A line that does not fit a page by itself is cut, and
 * the page moves on past it.
 */
function pageLines(lines: string[], offset: number, limit: number | undefined): { text: string; next?: number } {
  const end = limit === undefined ? lines.length : Math.min(lines.length, offset + limit);
  const kept: string[] = [];
  let bytes = 0;
  let index = offset;
  while (index < end) {
    const line = lines[index];
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > PAGE_BYTES) {
      if (kept.length === 0) {
        kept.push(capToolText(line, PAGE_BYTES));
        index += 1;
      }
      break;
    }
    kept.push(line);
    bytes += size;
    index += 1;
  }
  return { text: kept.join('\n'), next: index < lines.length ? index : undefined };
}

export const archiveTools = [archiveReadTool];
