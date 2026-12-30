export declare const MAX_ARCHIVE_BYTES: number;
export declare const MAX_ENTRY_BYTES: number;
/** The tar container, after gunzip. A plain tar file is bounded by MAX_ARCHIVE_BYTES only. */
export declare const MAX_TAR_CONTAINER_BYTES: number;
export declare const MAX_ENTRY_COUNT = 8192;
export declare const MAX_PATH_DEPTH = 48;
export declare const INFLATE_TIMEOUT_MS = 20000;
export type ArchiveFormat = 'zip' | 'tar' | 'tar.gz';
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
 * Opens an archive by its file name. A zip is read from its central directory only. A tar is read from its headers,
 * and an entry's bytes are read from the file when the entry is read. A tar.gz file over MAX_TAR_GZ_FILE_BYTES is
 * refused before it is read. A tar.gz is inflated in the tool worker on each call, up to MAX_TAR_CONTAINER_BYTES, and
 * its entries are read from the inflated buffer.
 */
export declare function openArchive(path: string): Promise<OpenArchive>;
/**
 * Opens a zip by its file name, whatever the extension: a .docx, .xlsx or .pptx file is a zip package too. The entries
 * are read on demand, as in openArchive.
 */
export declare function openZip(path: string): Promise<OpenArchive>;
