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
/** A file whose first bytes hold a NUL byte is binary: only its size is returned. */
const BINARY_SCAN_BYTES = 8 * 1024;

export const archiveReadTool: ToolDefinition<{
  path: z.ZodString;
  entry: z.ZodOptional<z.ZodString>;
}> = {
  name: 'archive_read',
  description:
    'Lists and reads a zip, tar or tar.gz archive without unpacking it to disk. Without entry it lists the root; a directory lists its children; a file returns its text.',
  annotations: { readOnlyHint: true },
  schema: {
    path: z.string().describe('Archive file path'),
    entry: z.string().optional().describe('Path inside the archive (omit for the root)'),
  },
  handler: async (args) => {
    try {
      const archivePath = resolveToolFile(args.path, { insideProject: false });
      const archive = await openArchive(archivePath);
      try {
        const entryPath = normalizeEntryPath(args.entry ?? '');
        const node = findArchiveNode(archive, entryPath);
        if (!node) return singleErrorBlock(`Archive entry not found: ${args.entry ?? '/'}`);

        let body: string;
        if (node.isDirectory) {
          body = listArchiveDirectory(archive, entryPath)
            .map((child) => (child.isDirectory ? `${child.name}/` : `${child.name}  ${child.size} B`))
            .join('\n');
        } else {
          const entry = archive.entries.get(entryPath);
          if (!entry) return singleErrorBlock(`Archive entry not found: ${args.entry ?? '/'}`);
          const bytes = await entry.read();
          body = isBinary(bytes)
            ? `Binary file, ${bytes.length} bytes; contents not shown.`
            : Buffer.from(bytes).toString('utf8');
        }
        const text = frameUntrusted(capToolText(body, MAX_OUTPUT_BYTES), { tool: 'archive_read', source: args.path });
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

export const archiveTools = [archiveReadTool];
