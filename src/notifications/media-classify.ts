/**
 * Kind of a file that a chat channel saves, read from its first bytes. The name and the MIME type the platform gives
 * are not trusted: a file whose bytes match no signature here is refused before it is kept.
 */

import { closeSync, openSync, readSync } from "node:fs";

export type MediaKind = "png" | "jpeg" | "gif" | "webp" | "mp4" | "ogg" | "wav" | "pdf";

/** Bytes read from the start of a file: the longest signature here needs 12. */
const HEAD_BYTES = 12;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The kind of the bytes at the start of a file, or null when no signature matches. */
export function classifyMedia(head: Buffer): MediaKind | null {
  const at = (offset: number, text: string): boolean =>
    head.length >= offset + text.length && head.subarray(offset, offset + text.length).toString("latin1") === text;
  if (head.length >= PNG_SIGNATURE.length && head.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return "png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "webp";
  if (at(0, "RIFF") && at(8, "WAVE")) return "wav";
  if (at(4, "ftyp")) return "mp4";
  if (at(0, "OggS")) return "ogg";
  if (at(0, "%PDF-")) return "pdf";
  return null;
}

/** The kind of the file at `path`, read from its first bytes. */
export function readMediaKind(path: string): MediaKind | null {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, head, 0, HEAD_BYTES, 0);
    return classifyMedia(head.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}
