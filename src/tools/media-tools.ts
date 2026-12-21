/**
 * The media_frame tool: one frame of a video as a PNG under .omc/artifacts/media. The frame helpers are in
 * media-frames.ts, which the media understanding hook loads without this module's zod import.
 *
 * media_frame is registered only while OMC_MEDIA_UNDERSTANDING=1 (see opt-in-tools.ts).
 * Source of the frame-by-position behaviour: oh-my-pi prompts/system/video-attachment.md (MIT).
 */

import { join } from 'path';
import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { projectOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { extractFrame, parsePosition } from './media-frames.js';
import { resolveToolFile } from './tool-output.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const frameShape = {
  path: z.string().min(1).describe('The video file'),
  at: z.string().min(1).describe('A frame number (412), a time (1h5m42s) or seconds (12.5)'),
};
const frameInput = z.object(frameShape);

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const failed = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export const mediaFrameTool: ToolDef = {
  name: 'media_frame',
  description:
    'Write one frame of a video as a PNG under .omc/artifacts/media and return its path, to read with the Read tool. ' +
    'at is a frame number (412), a time (1h5m42s) or seconds (12.5).',
  annotations: { readOnlyHint: false },
  schema: frameShape,
  handler: async (args) => {
    const input = frameInput.safeParse(args);
    if (!input.success) return failed(`Invalid arguments: ${input.error.issues.map((issue) => issue.message).join('; ')}`);
    if (!parsePosition(input.data.at)) {
      return failed(`Invalid position "${input.data.at}": use a frame number (412), a time (1h5m42s) or seconds (12.5).`);
    }
    try {
      const file = resolveToolFile(input.data.path, { insideProject: false });
      const out = await extractFrame({
        file,
        at: input.data.at,
        outDir: join(projectOmcRoot(validateWorkingDirectory()), 'artifacts', 'media'),
      });
      return ok(`Frame written to ${out}. Read it with the Read tool.`);
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
  },
};
