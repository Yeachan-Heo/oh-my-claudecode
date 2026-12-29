/**
 * Kind of a file that a chat channel saves, read from its first bytes. The name and the MIME type the platform gives
 * are not trusted: a file whose bytes match no signature here is refused before it is kept.
 */
export type MediaKind = "png" | "jpeg" | "gif" | "webp" | "mp4" | "ogg" | "wav" | "pdf";
/** The kind of the bytes at the start of a file, or null when no signature matches. */
export declare function classifyMedia(head: Buffer): MediaKind | null;
/** The kind of the file at `path`, read from its first bytes. */
export declare function readMediaKind(path: string): MediaKind | null;
