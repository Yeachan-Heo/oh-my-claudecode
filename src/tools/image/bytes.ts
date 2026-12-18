/**
 * Recognises the raster format of image bytes from their signature, so a reply is checked against the format that was
 * asked for. Ported from the signature check of the source tool (gajae-code image-gen.ts rasterSignature, MIT licence).
 */

import type { InlineImage } from './types.js';

export type RasterFormat = 'png' | 'jpeg' | 'gif' | 'webp';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

/** The raster format of `bytes`, or undefined when the signature is none of PNG, JPEG, GIF or WebP. */
export function rasterFormatOf(bytes: Uint8Array): RasterFormat | undefined {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(bytes, [...Buffer.from('GIF87a', 'ascii')]) || startsWith(bytes, [...Buffer.from('GIF89a', 'ascii')])) {
    return 'gif';
  }
  if (startsWith(bytes, [...Buffer.from('RIFF', 'ascii')]) && startsWith(bytes, [...Buffer.from('WEBP', 'ascii')], 8)) {
    return 'webp';
  }
  return undefined;
}

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** The file extension for a MIME type. Unknown types are saved as png. */
export function extensionForMime(mimeType: string): string {
  return EXTENSION_BY_MIME[mimeType] ?? 'png';
}

export const MIME_BY_RASTER_FORMAT: Record<RasterFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/**
 * A base64 image from a provider reply. Its MIME type comes from its bytes. With `expected` the bytes must have that
 * format's signature, so a reply that is another format is an error.
 */
export function inlineImageOf(data: string, expected?: RasterFormat): InlineImage {
  const detected = rasterFormatOf(Buffer.from(data, 'base64'));
  if (!detected) throw new Error('Provider returned bytes that are not an image.');
  if (expected && detected !== expected) throw new Error(`Provider returned a ${detected} image, not ${expected}.`);
  return { data, mimeType: MIME_BY_RASTER_FORMAT[detected] };
}
