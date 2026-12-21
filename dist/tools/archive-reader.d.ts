export declare const MAX_ARCHIVE_BYTES: number;
export declare const MAX_ENTRY_BYTES: number;
export declare const MAX_ENTRY_COUNT = 8192;
export declare const MAX_PATH_DEPTH = 48;
export declare const INFLATE_TIMEOUT_MS = 20000;
export type ArchiveFormat = 'zip';
/** One entry of an archive. `read` returns the bytes of a file entry. */
export interface ArchiveEntry {
    path: string;
    isDirectory: boolean;
    size: number;
    read(): Promise<Uint8Array>;
}
/** An opened archive. `entries` holds the explicit entries; parent directories are implied by their paths. */
export interface OpenArchive {
    format: ArchiveFormat;
    entries: Map<string, ArchiveEntry>;
    close(): Promise<void>;
}
export interface ArchiveNode {
    name: string;
    path: string;
    isDirectory: boolean;
    size: number;
}
/**
 * Normalizes an entry path to '/'-separated parts without '.' or empty parts. A path that is absolute or climbs out
 * with '..' is refused. The empty string is the archive root.
 */
export declare function normalizeEntryPath(raw: string): string;
/** The node at `path` (a file, a directory listed in the archive, or a directory implied by its entries). */
export declare function findArchiveNode(archive: OpenArchive, path: string): ArchiveNode | undefined;
/** The children of a directory, sorted by name. `dir` is a normalized path ('' for the root). */
export declare function listArchiveDirectory(archive: OpenArchive, dir: string): ArchiveNode[];
/**
 * Opens an archive by its file name. A zip is read from its central directory only, and an entry's bytes are read on
 * demand.
 */
export declare function openArchive(path: string): Promise<OpenArchive>;
