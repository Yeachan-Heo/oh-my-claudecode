/**
 * document_read: reads the text of a docx, xlsx, pptx, odt, ods or odp file without unpacking it to disk. The tool is
 * in the opt-in group `document`.
 */

import { z } from 'zod';
import { singleErrorBlock } from '../agents/prompt-helpers.js';
import { DOCUMENT_EXTENSIONS, documentKindOf, readDocumentUnits } from './document/extract.js';
import { renderUnits } from './document/units.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';
import type { ToolDefinition } from './types.js';

/** The most text one call returns, before the frame. */
const MAX_OUTPUT_BYTES = 32 * 1024;

export const documentReadTool: ToolDefinition<{
  path: z.ZodString;
}> = {
  name: 'document_read',
  description:
    'Reads the text of a docx, xlsx, pptx, odt, ods, odp, epub or rtf file without unpacking it to disk. Headings and tables become Markdown, each sheet a table, each slide a section with its notes, each epub chapter a section in reading order. A doc, xls or ppt file is converted by LibreOffice (soffice on PATH) first. Output is capped at 32 KB.',
  annotations: { readOnlyHint: true },
  schema: {
    path: z.string().describe(`Document file path (${DOCUMENT_EXTENSIONS})`),
  },
  handler: async (args) => {
    try {
      const kind = documentKindOf(args.path);
      if (!kind) {
        return singleErrorBlock(`Unsupported document format: ${args.path}. Supported: ${DOCUMENT_EXTENSIONS}`);
      }
      const doc = await readDocumentUnits(resolveToolFile(args.path, { insideProject: false }), kind);
      const text = capToolText(renderUnits(doc, 0, doc.units.length), MAX_OUTPUT_BYTES);
      const framed = frameUntrusted(text, { tool: 'document_read', source: args.path });
      return { content: [{ type: 'text' as const, text: framed }] };
    } catch (error) {
      return singleErrorBlock(error instanceof Error ? error.message : String(error));
    }
  },
};

export const documentTools = [documentReadTool];
