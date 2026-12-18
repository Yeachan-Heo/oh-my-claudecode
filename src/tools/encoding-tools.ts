/**
 * Encoding-preserving text tools (OMC_ENABLE_TOOLS=encoding). text_read shows a text file in its own encoding, with a
 * header line and numbered lines. text_edit replaces text in such a file and writes the same encoding back. Edit
 * refuses a file that is not UTF-8; text_edit is the fallback for it.
 */

import { readFileSync, statSync } from 'fs';
import { z } from 'zod';
import { decodeTextFile } from './encoding/detect.js';
import { capToolText, resolveToolFile } from './tool-output.js';

const TEXT_READ_MAX_LINES = 2000;
const TEXT_READ_MAX_BYTES = 100_000;

const fail = (text: string) => ({ content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true });

const textReadSchema = {
  path: z.string().describe('File to read, absolute or relative to the project'),
  offset: z.number().int().min(1).optional().describe('First line to show, 1-based (default 1)'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(TEXT_READ_MAX_LINES)
    .optional()
    .describe('Number of lines to show, at most 2000 (default 2000)'),
  encoding: z.string().optional().describe('Encoding name, for example Shift_JIS or windows-1251; skips detection'),
};

const textReadArgs = z.object(textReadSchema);

export const textReadTool = {
  name: 'text_read',
  description:
    'Read a text file in any encoding. Detects the encoding (byte order mark, then valid UTF-8, then a guess that needs confidence 0.6 or more), shows a header line (encoding, eol, bom, confidence), then numbered lines like Read. Pass encoding to skip detection. Use text_edit to change the file without changing its encoding.',
  annotations: { readOnlyHint: true },
  schema: textReadSchema,
  handler: async (args: unknown) => {
    const parsed = textReadArgs.safeParse(args ?? {});
    if (!parsed.success) return fail(`invalid arguments: ${parsed.error.message}`);
    const { path, offset = 1, limit = TEXT_READ_MAX_LINES, encoding } = parsed.data;
    try {
      const real = resolveToolFile(path, { insideProject: false });
      if (!statSync(real).isFile()) return fail(`not a regular file: ${path}`);
      const file = decodeTextFile(readFileSync(real), encoding);
      const lines = file.text === '' ? [] : file.text.replace(/\r?\n$/, '').split(/\r?\n/);
      if (offset > lines.length && offset > 1) return fail(`offset ${offset} is past the last line (${lines.length}).`);
      const shown = lines.slice(offset - 1, offset - 1 + limit);
      const range = shown.length > 0 ? `${offset}-${offset + shown.length - 1}` : '0';
      const header =
        `encoding=${file.encoding} eol=${file.eol} bom=${file.bom.length > 0 ? 'yes' : 'no'} ` +
        `confidence=${file.confidence.toFixed(2)} lines=${range} of ${lines.length}`;
      const body = shown.map((line, i) => `${offset + i}\t${line}`);
      return { content: [{ type: 'text' as const, text: capToolText([header, ...body].join('\n'), TEXT_READ_MAX_BYTES) }] };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};
