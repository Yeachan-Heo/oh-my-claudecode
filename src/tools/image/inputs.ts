/**
 * The source images of an edit. Each value is either an https URL, which is downloaded (download.ts), or a file inside
 * the project. Both are checked against the size cap and the raster signature before they reach a provider.
 */

import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { IMAGE_INPUTS_MAX_BYTES, IMAGE_MAX_BYTES, IMAGE_TOTAL_TOO_LARGE_MESSAGE } from './guard.js';
import { MIME_BY_RASTER_FORMAT, rasterFormatOf } from './bytes.js';
import { downloadImage } from './download.js';
import { resolveToolFile } from '../tool-output.js';
import type { InlineImage } from './types.js';

const URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Most source images of one call. OpenAI takes 16 reference images; the cap refuses more before any is read. */
const MAX_INPUT_IMAGES = 16;

/**
 * A project file as an inline image. A relative path is taken from the project root; `resolveToolFile` refuses a path
 * that lies outside the root. The path must be a regular file (a directory is refused here, not at the read). Its size is
 * checked against the image cap and against the bytes left of the call's total before it is read.
 */
function loadProjectImage(path: string, bytesLeft: number): InlineImage {
  const file = resolveToolFile(resolve(validateWorkingDirectory(), path), { insideProject: true });
  const stat = statSync(file);
  if (!stat.isFile()) throw new Error(`Input image is not a regular file: ${path}`);
  const size = stat.size;
  if (size > IMAGE_MAX_BYTES) throw new Error(`Input image is larger than 35 MiB: ${path}`);
  if (size > bytesLeft) throw new Error(IMAGE_TOTAL_TOO_LARGE_MESSAGE);
  const bytes = readFileSync(file);
  const format = rasterFormatOf(bytes);
  if (!format) throw new Error(`Input image is not a png, jpeg, gif or webp image: ${path}`);
  return { data: bytes.toString('base64'), mimeType: MIME_BY_RASTER_FORMAT[format] };
}

/**
 * The input images in the order they were given. Any value that is not a URL is a project file path. Together they are at
 * most IMAGE_INPUTS_MAX_BYTES: each one is checked against the bytes left before it is read.
 */
export async function resolveInputImages(values: string[], signal: AbortSignal): Promise<InlineImage[]> {
  if (values.length > MAX_INPUT_IMAGES) {
    throw new Error(`input_images takes at most ${MAX_INPUT_IMAGES} images, got ${values.length}.`);
  }
  const images: InlineImage[] = [];
  let bytesLeft = IMAGE_INPUTS_MAX_BYTES;
  for (const value of values) {
    const image = URL_PATTERN.test(value)
      ? await downloadImage(value, { signal, maxBytes: bytesLeft })
      : loadProjectImage(value, bytesLeft);
    bytesLeft -= Buffer.byteLength(image.data, 'base64');
    images.push(image);
  }
  return images;
}
