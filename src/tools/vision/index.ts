/**
 * vision_describe (group vision, OMC_ENABLE_TOOLS=vision): describes a PNG, JPEG, WebP or GIF image with the vision model of the
 * provider profile (OMC_VISION_MODEL names it, else the first extra model with vision true). The answer is text from outside the
 * session, so it comes back inside the untrusted frame. The image is checked by its bytes, not by its name.
 *
 * PDF pages are not handled: no page renderer is in the repository or its dependencies.
 */

import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { describeWithProfile, type VisionImageBlock, type VisionMediaType } from '../../../scripts/provider/lib/vision.cjs';
import { frameUntrusted, resolveToolFile } from '../tool-output.js';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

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
  path: z.string().describe('Path of the image file'),
  question: z.string().optional().describe('A question about the image; without it the tool describes the image'),
};

async function describeImageFile({ path, question }: { path: string; question?: string }): Promise<string> {
  const file = resolveToolFile(path, { insideProject: false });
  // The size is read before the file, so a large file is never loaded.
  const { size } = await stat(file);
  if (size > MAX_IMAGE_BYTES) throw new Error(`image too large: ${size} bytes, the limit is 20 MB`);
  const bytes = await readFile(file);
  const mediaType = imageMediaType(bytes);
  if (mediaType === null) {
    if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
      throw new Error('PDF pages are not supported: vision_describe has no page renderer');
    }
    throw new Error('not a PNG, JPEG, WebP or GIF image');
  }
  const image: VisionImageBlock = { type: 'image', source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') } };
  const answer = await describeWithProfile(image, { model: process.env.OMC_VISION_MODEL, question });
  return frameUntrusted(answer, { tool: 'vision_describe', source: 'vision-model' });
}

export const visionTools: ToolDef[] = [
  {
    name: 'vision_describe',
    description:
      'Describe a PNG, JPEG, WebP or GIF image (20 MB at most) with the vision model of the provider profile. ' +
      'The answer comes back inside an untrusted frame; a question about the image is optional.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: visionDescribeSchema,
    handler: async (args: unknown) => {
      try {
        const input = z.object(visionDescribeSchema).parse(args);
        const text = await describeImageFile(input);
        return { content: [{ type: 'text' as const, text }] };
      } catch (error) {
        return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  },
];
