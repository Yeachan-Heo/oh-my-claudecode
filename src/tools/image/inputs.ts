/**
 * The source images of an edit. Each value is either an https URL, which is downloaded (download.ts), or a file inside
 * the project. Both are checked against the size cap and the raster signature before they reach a provider.
 */

import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { IMAGE_MAX_BYTES } from './guard.js';
import { MIME_BY_RASTER_FORMAT, rasterFormatOf } from './bytes.js';
import { downloadImage } from './download.js';
import { resolveToolFile } from '../tool-output.js';
import type { InlineImage } from './types.js';

const URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Most source images of one call. OpenAI takes 16 reference images; the cap refuses more before any is read. */
const MAX_INPUT_IMAGES = 16;

/**
 * A project file as an inline image. A relative path is taken from the project root; `resolveToolFile` refuses a path
 * that lies outside the root.
 */
function loadProjectImage(path: string): InlineImage {
  const file = resolveToolFile(resolve(validateWorkingDirectory(), path), { insideProject: true });
  if (statSync(file).size > IMAGE_MAX_BYTES) throw new Error(`Input image is larger than 35 MiB: ${path}`);
  const bytes = readFileSync(file);
  const format = rasterFormatOf(bytes);
  if (!format) throw new Error(`Input image is not a png, jpeg, gif or webp image: ${path}`);
  return { data: bytes.toString('base64'), mimeType: MIME_BY_RASTER_FORMAT[format] };
}

/** The input images in the order they were given. Any value that is not a URL is a project file path. */
export async function resolveInputImages(values: string[], signal: AbortSignal): Promise<InlineImage[]> {
  if (values.length > MAX_INPUT_IMAGES) {
    throw new Error(`input_images takes at most ${MAX_INPUT_IMAGES} images, got ${values.length}.`);
  }
  const images: InlineImage[] = [];
  for (const value of values) {
    images.push(URL_PATTERN.test(value) ? await downloadImage(value, { signal }) : loadProjectImage(value));
  }
  return images;
}
