/**
 * The GIF tools of the image group. make_gif writes an animated GIF from PNG frames or from one PNG spritesheet cut
 * into equal cells. Every file the tools read or write is inside the project.
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ToolDef } from '../../../mcp/tool-registry.js';
import { validateWorkingDirectory } from '../../../lib/worktree-paths.js';
import { resolveToolFile } from '../../tool-output.js';
import { IMAGE_MAX_BYTES } from '../guard.js';
import { encodeGif } from './encode.js';
import { decodePng } from './png.js';
import { type RgbaImage, splitSheet } from './rgba.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** A file of the project that the tool reads. Its real path must lie inside the project root. */
function readProjectFile(path: string): Buffer {
  const file = resolveToolFile(resolve(validateWorkingDirectory(), path), { insideProject: true });
  if (statSync(file).size > IMAGE_MAX_BYTES) throw new Error(`File is larger than 35 MiB: ${path}`);
  return readFileSync(file);
}

/**
 * The path of a file the tool writes, inside the project. Its folder is created; the real folder must lie inside the
 * project root, so a symlink that leads outside is refused.
 */
function projectOutputPath(path: string): string {
  const root = validateWorkingDirectory();
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Output path is outside the project root: ${path}`);
  }
  mkdirSync(dirname(target), { recursive: true });
  const folder = resolveToolFile(dirname(target), { insideProject: true });
  return join(folder, basename(target));
}

const makeGifShape = {
  frames: z.array(z.string()).optional().describe('PNG frame files in the project, all of one size, in play order'),
  spritesheet: z
    .string()
    .optional()
    .describe('one PNG sheet in the project, equal cells in a regular grid of cols by rows, read left to right'),
  cols: z.number().int().default(1).describe('columns of the spritesheet grid, default 1'),
  rows: z.number().int().default(1).describe('rows of the spritesheet grid, default 1'),
  frame_duration_ms: z
    .number()
    .int()
    .default(200)
    .describe('delay of each frame in milliseconds, default 200'),
  loop: z.number().int().default(0).describe('loop count, 0 repeats forever (default)'),
  out: z.string().describe('GIF file to write, a path inside the project; an existing file is replaced'),
};

const makeGifInput = z.object(makeGifShape);

async function makeGif(args: unknown): Promise<ToolResult> {
  try {
    const input = makeGifInput.safeParse(args);
    if (!input.success) {
      const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
      throw new Error(`Invalid arguments: ${details}`);
    }
    const { frames: framePaths, spritesheet, cols, rows, frame_duration_ms, loop, out } = input.data;
    let images: RgbaImage[];
    if (framePaths !== undefined && spritesheet === undefined) {
      images = framePaths.map((path) => decodePng(readProjectFile(path)));
    } else if (spritesheet !== undefined && framePaths === undefined) {
      images = splitSheet(decodePng(readProjectFile(spritesheet)), cols, rows);
    } else {
      throw new Error('Give exactly one of frames or spritesheet.');
    }
    const { width, height } = images[0];
    if (images.some((image) => image.width !== width || image.height !== height)) {
      throw new Error('Frames must all have the same size.');
    }
    const bytes = encodeGif(
      images.map((image) => ({ image, delayMs: frame_duration_ms })),
      loop,
    );
    writeFileSync(projectOutputPath(out), bytes);
    return ok(`Wrote ${out}: ${images.length} frames, ${bytes.length} bytes.`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

export const makeGifTool: ToolDef = {
  name: 'make_gif',
  description:
    'Write an animated GIF from PNG frames, or from one PNG spritesheet cut into equal cells. The file is written inside the project; an existing file at that path is replaced.',
  annotations: { destructiveHint: true },
  schema: makeGifShape,
  handler: makeGif,
};

/** The GIF tools of the image group, in registration order. */
export const gifTools: ToolDef[] = [makeGifTool];
