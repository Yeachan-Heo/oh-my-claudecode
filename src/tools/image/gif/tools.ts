/**
 * The GIF tools of the image group. make_gif writes an animated GIF from PNG frames or from one PNG spritesheet cut
 * into equal cells. gif_frames writes the frames of a GIF as PNG files and as one sheet. Every file the tools read or
 * write is inside the project.
 */

import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ToolDef } from '../../../mcp/tool-registry.js';
import { validateWorkingDirectory } from '../../../lib/worktree-paths.js';
import { resolveToolFile } from '../../tool-output.js';
import { IMAGE_MAX_BYTES } from '../guard.js';
import { decodeGif } from './decode.js';
import { encodeGif } from './encode.js';
import {
  GIF_MAX_DELAY_MS,
  GIF_MAX_FRAMES,
  GIF_MAX_LOOP,
  GIF_MIN_DELAY_MS,
  checkFrameCount,
  checkSide,
} from './limits.js';
import { decodePng, encodePng, pngSize } from './png.js';
import { type RgbaImage, gridFor, joinSheet, splitSheet } from './rgba.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

function invalidArguments(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): Error {
  const details = error.issues.map((issue) => `${issue.path.map(String).join('.') || 'input'}: ${issue.message}`);
  return new Error(`Invalid arguments: ${details.join('; ')}`);
}

/** A file of the project that the tool reads. Its real path must lie inside the project root. */
function readProjectFile(path: string): Buffer {
  const file = resolveToolFile(resolve(validateWorkingDirectory(), path), { insideProject: true });
  if (statSync(file).size > IMAGE_MAX_BYTES) throw new Error(`File is larger than 35 MiB: ${path}`);
  return readFileSync(file);
}

/** The path of a project entry that the tool writes. The entry itself must lie inside the project root. */
function projectEntry(path: string): { root: string; target: string } {
  const root = validateWorkingDirectory();
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Output path is outside the project root: ${path}`);
  }
  return { root, target };
}

/** Whether an entry exists at the path, a dangling symbolic link included. */
function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The real path of a folder inside the project, created when missing. The missing part is made under the real path of
 * the nearest existing entry, which must lie inside the project root, so no folder is created through a symbolic link.
 */
function projectDir(dir: string): string {
  let existing = dir;
  while (!pathExists(existing)) existing = dirname(existing);
  const real = join(resolveToolFile(existing, { insideProject: true }), relative(existing, dir));
  mkdirSync(real, { recursive: true });
  return real;
}

/**
 * The path of a file the tool writes, inside the project. Its folder is created, and the real folder must lie inside
 * the project root, so a symlink that leads outside is refused.
 */
function projectOutputFile(path: string): string {
  const { target } = projectEntry(path);
  return join(projectDir(dirname(target)), basename(target));
}

/** The real path of a folder the tool writes into, created when missing, inside the project root. */
function projectOutputDir(path: string): string {
  const { target } = projectEntry(path);
  return projectDir(target);
}

/**
 * Decodes a PNG of the project. Its size is read from the header first, so a cell over the side limit is refused before
 * its pixels are decoded. A grid of cols by rows gives cells of the size splitSheet cuts.
 */
function decodeProjectPng(bytes: Uint8Array, cols: number, rows: number): RgbaImage {
  const size = pngSize(bytes);
  if (size) checkSide(Math.floor(size.width / cols), Math.floor(size.height / rows));
  return decodePng(bytes);
}

/** A symbolic link at the path, dangling or not: writing through it would change a file outside the project. */
function isSymbolicLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Writes a file the tool owns. A symbolic link at its path is refused instead of followed, and so is a file with another
 * name (a hard link), because either would change a file outside the project. The file is opened without following a
 * link, so a link put in place after the check above is refused too.
 */
function writeOutput(file: string, bytes: Uint8Array): void {
  if (isSymbolicLink(file)) throw new Error(`Output file is a symbolic link: ${basename(file)}`);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0));
  try {
    if (fstatSync(fd).nlink > 1) throw new Error(`Output file has more than one name: ${basename(file)}`);
    ftruncateSync(fd, 0);
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

const makeGifShape = {
  frames: z.array(z.string()).optional().describe('PNG frame files in the project, all of one size, in play order'),
  spritesheet: z
    .string()
    .optional()
    .describe('one PNG sheet in the project, equal cells in a regular grid of cols by rows, read left to right'),
  cols: z.number().int().min(1).max(GIF_MAX_FRAMES).default(1).describe('columns of the spritesheet grid, default 1'),
  rows: z.number().int().min(1).max(GIF_MAX_FRAMES).default(1).describe('rows of the spritesheet grid, default 1'),
  frame_duration_ms: z
    .number()
    .int()
    .min(GIF_MIN_DELAY_MS)
    .max(GIF_MAX_DELAY_MS)
    .default(200)
    .describe('delay of each frame in milliseconds, 20 to 655350, default 200'),
  loop: z.number().int().min(0).max(GIF_MAX_LOOP).default(0).describe('loop count, 0 repeats forever (default), up to 65535'),
  out: z.string().describe('GIF file to write, a path inside the project; an existing file is replaced'),
};

const makeGifInput = z.object(makeGifShape);

async function makeGif(args: unknown): Promise<ToolResult> {
  try {
    const input = makeGifInput.safeParse(args);
    if (!input.success) throw invalidArguments(input.error);
    const { frames: framePaths, spritesheet, cols, rows, frame_duration_ms, loop, out } = input.data;
    let images: RgbaImage[];
    if (framePaths !== undefined && spritesheet === undefined) {
      checkFrameCount(framePaths.length);
      images = framePaths.map((path) => decodeProjectPng(readProjectFile(path), 1, 1));
    } else if (spritesheet !== undefined && framePaths === undefined) {
      checkFrameCount(cols * rows);
      images = splitSheet(decodeProjectPng(readProjectFile(spritesheet), cols, rows), cols, rows);
      if (images[0].width === 0 || images[0].height === 0) throw new Error('The spritesheet is smaller than its grid.');
    } else {
      throw new Error('Give exactly one of frames or spritesheet.');
    }
    const { width, height } = images[0];
    if (images.some((image) => image.width !== width || image.height !== height)) {
      throw new Error('Frames must all have the same size.');
    }
    checkSide(width, height);
    const bytes = encodeGif(
      images.map((image) => ({ image, delayMs: frame_duration_ms })),
      loop,
    );
    writeOutput(projectOutputFile(out), bytes);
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

const gifFramesShape = {
  path: z.string().describe('GIF file in the project'),
  out_dir: z
    .string()
    .describe('folder inside the project for the frames; created when missing, existing frame files are replaced'),
};

const gifFramesInput = z.object(gifFramesShape);

async function gifFrames(args: unknown): Promise<ToolResult> {
  try {
    const input = gifFramesInput.safeParse(args);
    if (!input.success) throw invalidArguments(input.error);
    const gif = decodeGif(readProjectFile(input.data.path));
    checkSide(gif.width, gif.height);
    checkFrameCount(gif.frames.length);
    const frames = gif.frames.map((frame) => frame.image);
    const dir = projectOutputDir(input.data.out_dir);
    // Every name is checked before the first write, so a link among them leaves no half-written set of frames.
    for (const name of [...frames.map((_, index) => `frame-${index + 1}.png`), 'sheet.png']) {
      if (isSymbolicLink(join(dir, name))) throw new Error(`Output file is a symbolic link: ${name}`);
    }
    frames.forEach((frame, index) => writeOutput(join(dir, `frame-${index + 1}.png`), encodePng(frame)));
    const { cols, rows } = gridFor(frames.length);
    writeOutput(join(dir, 'sheet.png'), encodePng(joinSheet(frames, cols, rows)));
    return ok(`Wrote ${frames.length} frames and sheet.png (${cols} by ${rows} cells) to ${input.data.out_dir}.`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

export const gifFramesTool: ToolDef = {
  name: 'gif_frames',
  description:
    'Split a GIF in the project into PNG frames (frame-1.png, frame-2.png, ...) and one sheet of the frames (sheet.png) in a folder inside the project.',
  annotations: { destructiveHint: true },
  schema: gifFramesShape,
  handler: gifFrames,
};

/** The GIF tools of the image group, in registration order. */
export const gifTools: ToolDef[] = [makeGifTool, gifFramesTool];
