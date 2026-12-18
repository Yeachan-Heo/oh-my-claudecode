/**
 * Recognises the raster format of image bytes from their signature, so a reply is checked against the format that was
 * asked for. Ported from the signature check of the source tool (gjc image-gen.ts rasterSignature, MIT licence).
 */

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
