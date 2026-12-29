/**
 * The source images of an edit. Each value is either an https URL, which is downloaded (download.ts), or a file inside
 * the project. Both are checked against the size cap and the raster signature before they reach a provider.
 */
import type { InlineImage } from './types.js';
/**
 * The input images in the order they were given. Any value that is not a URL is a project file path. Together they are at
 * most IMAGE_INPUTS_MAX_BYTES: each one is checked against the bytes left before it is read.
 */
export declare function resolveInputImages(values: string[], signal: AbortSignal): Promise<InlineImage[]>;
