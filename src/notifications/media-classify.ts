/**
 * Kind of a file that a chat channel saves, read from its first bytes. The name and the MIME type the platform gives
 * are not trusted: a file whose bytes match no signature here is refused before it is kept.
 */

import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { extname } from "node:path";

export type MediaKind = "png" | "jpeg" | "gif" | "webp" | "mp4" | "ogg" | "wav" | "pdf";

/** Most files taken from one message. */
export const INBOUND_MAX_FILES = 5;
export const MEGABYTE = 1024 * 1024;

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

/** The first `length` bytes of the file at `path`; fewer when the file is shorter. */
function readHead(path: string, length: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(length);
    const read = readSync(fd, head, 0, length, 0);
    return head.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** The kind of the file at `path`, read from its first bytes. */
export function readMediaKind(path: string): MediaKind | null {
  return classifyMedia(readHead(path, HEAD_BYTES));
}

/** What a saved document is: plain text, or an Office file (a zip container). */
export type DocumentKind = "text" | "office";

const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([".txt", ".log", ".md", ".csv", ".json", ".yaml", ".yml", ".xml"]);
const OFFICE_EXTENSIONS: ReadonlySet<string> = new Set([".docx", ".xlsx", ".pptx"]);
const ZIP_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
/** Bytes searched for a NUL byte: a binary file shows one near its start. */
const NUL_SEARCH_BYTES = 4096;

/**
 * The kind of the document `name` at `path`, read from its bytes. Text must decode as UTF-8 and have no NUL byte in its
 * first 4096 bytes; an Office file must start with the zip header. Null for any other name or content.
 */
export function readDocumentKind(path: string, name: string): DocumentKind | null {
  const ext = extname(name).toLowerCase();
  if (OFFICE_EXTENSIONS.has(ext)) return readHead(path, ZIP_HEADER.length).equals(ZIP_HEADER) ? "office" : null;
  if (!TEXT_EXTENSIONS.has(ext)) return null;
  const bytes = readFileSync(path);
  if (bytes.subarray(0, NUL_SEARCH_BYTES).includes(0)) return null;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "text";
  } catch {
    return null;
  }
}

/** Sent in place of a message's files when the session has no project folder to save them in. */
export const NO_PROJECT_REFUSAL = "File not taken: this session has no project folder.";

const UNAVAILABLE_REFUSAL = "File not taken: the download failed, please send it again.";
const UNRECOGNIZED_REFUSAL = "File not taken: this type is not supported. Send an image, MP4, PDF, text or Office file.";
const TOO_LARGE_PART = /^\[attachment: skipped: too large \(limit (\d+)\)\]$/;
const LEFT_OUT_PART = /^\[attachment: skipped (\d+)\]$/;

/**
 * One line for each reason a part of a message was not taken, each reason once, or null when no part was refused. The
 * parts are the ones renderInboundParts returns: an omitted attachment and a voice transcript are not refusals.
 */
export function fileRefusalText(parts: readonly string[]): string | null {
  const lines = new Set<string>();
  for (const part of parts) {
    const line = refusalLine(part);
    if (line !== null) lines.add(line);
  }
  return lines.size === 0 ? null : [...lines].join("\n");
}

function refusalLine(part: string): string | null {
  if (part === "[attachment: unavailable]") return UNAVAILABLE_REFUSAL;
  if (part === "[attachment: type not recognized]") return UNRECOGNIZED_REFUSAL;
  const tooLarge = TOO_LARGE_PART.exec(part);
  if (tooLarge !== null) return `File not taken: it is larger than ${Number(tooLarge[1]) / MEGABYTE} MB.`;
  const leftOut = LEFT_OUT_PART.exec(part);
  if (leftOut !== null) return `Only ${INBOUND_MAX_FILES} files per message are taken, ${leftOut[1]} left out.`;
  return null;
}
