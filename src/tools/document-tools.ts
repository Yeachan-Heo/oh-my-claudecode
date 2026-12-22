/**
 * document_read: reads the text of a docx, xlsx or pptx file without unpacking it to disk. The tool is in the opt-in
 * group `document`.
 */

import { z } from 'zod';
import { singleErrorBlock } from '../agents/prompt-helpers.js';
import { openZip } from './archive-reader.js';
import { readOoxml, withoutControls, type OoxmlKind } from './document/ooxml.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';
import type { ToolDefinition } from './types.js';

/** The most text one call returns, before the frame. */
const MAX_OUTPUT_BYTES = 32 * 1024;
/** The most of an error message that is returned. A message can carry text of the document, such as a sheet name. */
const MAX_ERROR_BYTES = 1024;

export const documentReadTool: ToolDefinition<{
  path: z.ZodString;
}> = {
  name: 'document_read',
  description:
    'Reads the text of a docx, xlsx or pptx file without unpacking it to disk. Headings and tables become Markdown, each sheet a table, each slide a section with its notes. Dates and times in sheets are written as ISO 8601. Output is capped at 32 KB; a read that reaches the cap ends with a note.',
  annotations: { readOnlyHint: true },
  schema: {
    path: z.string().describe('Document file path (.docx, .xlsx or .pptx)'),
  },
  handler: async (args) => {
    try {
      const kind = kindOf(args.path);
      if (!kind) {
        return singleErrorBlock(`Unsupported document format: ${args.path}. Supported: .docx, .xlsx, .pptx`);
      }
      const archive = await openZip(resolveToolFile(args.path, { insideProject: false }));
      try {
        const text = await readOoxml(archive, kind, MAX_OUTPUT_BYTES);
        const framed = frameUntrusted(capToolText(text, MAX_OUTPUT_BYTES), {
          tool: 'document_read',
          source: args.path,
        });
        return { content: [{ type: 'text' as const, text: framed }] };
      } finally {
        await archive.close();
      }
    } catch (error) {
      // The message can carry text of the document, so it is cut and framed like the text of a read.
      const message = withoutControls(error instanceof Error ? error.message : String(error));
      const framed = frameUntrusted(capToolText(message, MAX_ERROR_BYTES), {
        tool: 'document_read',
        source: args.path,
      });
      return singleErrorBlock(framed);
    }
  },
};

function kindOf(path: string): OoxmlKind | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith('.docx')) return 'docx';
  if (lower.endsWith('.xlsx')) return 'xlsx';
  if (lower.endsWith('.pptx')) return 'pptx';
  return undefined;
}

export const documentTools = [documentReadTool];
