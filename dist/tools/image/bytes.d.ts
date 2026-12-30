/**
 * Recognises the raster format of image bytes from their signature, so a reply is checked against the format that was
 * asked for. Ported from the signature check of the source tool (gajae-code image-gen.ts rasterSignature, MIT licence).
 */
import type { InlineImage } from './types.js';
export type RasterFormat = 'png' | 'jpeg' | 'gif' | 'webp';
/** The raster format of `bytes`, or undefined when the signature is none of PNG, JPEG, GIF or WebP. */
export declare function rasterFormatOf(bytes: Uint8Array): RasterFormat | undefined;
/** The file extension for a MIME type. Unknown types are saved as png. */
export declare function extensionForMime(mimeType: string): string;
export declare const MIME_BY_RASTER_FORMAT: Record<RasterFormat, string>;
/**
 * A base64 image from a provider reply. Its MIME type comes from its bytes. With `expected` the bytes must have that
 * format's signature, so a reply that is another format is an error.
 */
export declare function inlineImageOf(data: string, expected?: RasterFormat): InlineImage;
