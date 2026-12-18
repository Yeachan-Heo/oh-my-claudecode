/**
 * document_read: reads the text of a document file without unpacking it to disk, one page at a time. The tool is in the
 * opt-in group `document`. The read runs in the tool worker, with a time limit: a conversion by LibreOffice has its own
 * limit inside it.
 */

import { z } from 'zod';
import { singleErrorBlock } from '../agents/prompt-helpers.js';
import { DOCUMENT_EXTENSIONS, documentKindOf } from './document/extract.js';
import { readDocumentPage } from './document/read-page.js';
import { runInWorker } from './run-in-worker.js';
import { resolveToolFile, frameUntrusted } from './tool-output.js';
import type { ToolDefinition } from './types.js';

/** The time one read may take in the worker: the parts are inflated and parsed, and a legacy file is converted first. */
const DOCUMENT_TIMEOUT_MS = 180_000;

export const documentReadTool: ToolDefinition<{
  path: z.ZodString;
  offset: z.ZodOptional<z.ZodNumber>;
  limit: z.ZodOptional<z.ZodNumber>;
}> = {
  name: 'document_read',
  description:
    'Reads the text of a docx, xlsx, pptx, odt, ods, odp, epub, rtf, doc, xls or ppt file without unpacking it to disk. Headings and tables become Markdown, each sheet a table, each slide a section with its notes, each epub chapter a section in reading order. A doc, xls or ppt file is converted by LibreOffice (soffice on PATH) first. The text is read in units (paragraphs, table rows, slides, chapters): offset is the first unit, limit the most units. A page holds at most 40 KB and names the offset of the next one.',
  annotations: { readOnlyHint: true },
  schema: {
    path: z.string().describe(`Document file path (${DOCUMENT_EXTENSIONS})`),
    offset: z.number().int().min(0).optional().describe('First unit to read (0-based, default 0)'),
    limit: z.number().int().min(1).optional().describe('Most units to read (default: as many as fit in a page)'),
  },
  handler: async (args) => {
    try {
      const kind = documentKindOf(args.path);
      if (!kind) {
        return singleErrorBlock(`Unsupported document format: ${args.path}. Supported: ${DOCUMENT_EXTENSIONS}`);
      }
      const text = (await runInWorker(
        'document',
        {
          path: resolveToolFile(args.path, { insideProject: false }),
          kind,
          offset: args.offset ?? 0,
          limit: args.limit,
        },
        DOCUMENT_TIMEOUT_MS,
      )) as string;
      const framed = frameUntrusted(text, { tool: 'document_read', source: args.path });
      return { content: [{ type: 'text' as const, text: framed }] };
    } catch (error) {
      return singleErrorBlock(error instanceof Error ? error.message : String(error));
    }
  },
};

export const documentTools = [documentReadTool];
