/**
 * vision_describe (group vision, OMC_ENABLE_TOOLS=vision): describes a PNG, JPEG, WebP or GIF image, or the pages named in `pages`
 * of a PDF, with the vision model of the provider profile (OMC_VISION_MODEL names it, else the first extra model with vision true).
 * The pages are copied into a new PDF with pdf-lib (an optional dependency) and sent as one document. The answer is text from
 * outside the session, so it comes back inside the untrusted frame. The file is checked by its bytes, not by its name.
 */

import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { describePdfPages, describeWithProfile, type VisionImageBlock, type VisionMediaType } from '../../../scripts/provider/lib/vision.cjs';
import { frameUntrusted, resolveToolFile } from '../tool-output.js';

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const PDF_SIGNATURE = Buffer.from('%PDF-', 'latin1');

// The media type of the bytes of a PNG, JPEG, WebP or GIF image; null for anything else.
export function imageMediaType(bytes: Buffer): VisionMediaType | null {
  if (bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) return 'image/jpeg';
  const gifHead = bytes.subarray(0, 6).toString('latin1');
  if (gifHead === 'GIF87a' || gifHead === 'GIF89a') return 'image/gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const visionDescribeSchema = {
  path: z.string().describe('Path of the image or PDF file'),
  question: z.string().optional().describe('A question about the image or the pages; without it the tool describes them'),
  pages: z
    .string()
    .optional()
    .describe('Pages of a PDF, 1-based, like "1-3,5" (20 pages at most); required for a PDF and refused for an image'),
};

async function describeFile({ path, question, pages }: { path: string; question?: string; pages?: string }): Promise<string> {
  const file = resolveToolFile(path, { insideProject: false });
  // The size is read before the file, so a large file is never loaded.
  const { size } = await stat(file);
  if (size > MAX_FILE_BYTES) throw new Error(`file too large: ${size} bytes, the limit is 20 MB`);
  const bytes = await readFile(file);
  const model = process.env.OMC_VISION_MODEL;
  if (bytes.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)) {
    if (pages === undefined) throw new Error('a PDF needs pages, like "1-3": vision_describe describes the pages it names');
    const answer = await describePdfPages(bytes, pages, { model, question });
    return frameUntrusted(answer, { tool: 'vision_describe', source: 'vision-model' });
  }
  if (pages !== undefined) throw new Error('pages apply to PDF files only');
  const mediaType = imageMediaType(bytes);
  if (mediaType === null) throw new Error('not a PNG, JPEG, WebP or GIF image');
  const image: VisionImageBlock = { type: 'image', source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') } };
  const answer = await describeWithProfile(image, { model, question });
  return frameUntrusted(answer, { tool: 'vision_describe', source: 'vision-model' });
}

export const visionTools: ToolDef[] = [
  {
    name: 'vision_describe',
    description:
      'Describe a PNG, JPEG, WebP or GIF image (20 MB at most), or the pages named in `pages` of a PDF (20 pages at most), ' +
      'with the vision model of the provider profile. The answer comes back inside an untrusted frame; a question is optional.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: visionDescribeSchema,
    handler: async (args: unknown) => {
      try {
        const input = z.object(visionDescribeSchema).parse(args);
        const text = await describeFile(input);
        return { content: [{ type: 'text' as const, text }] };
      } catch (error) {
        return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  },
];
