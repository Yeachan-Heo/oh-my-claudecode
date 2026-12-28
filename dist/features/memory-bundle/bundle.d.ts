/** The OKF version the bundle declares in every index. */
export declare const BUNDLE_OKF_VERSION = "1";
/** Format tag of the one-file JSON form of a bundle. */
export declare const BUNDLE_JSON_FORMAT = "omc-memory-bundle-json/1";
export type ElementKind = 'note' | 'directive' | 'wiki' | 'skill' | 'notepad' | 'observation' | 'summary';
/** One element of the memory set: a note, a directive, a wiki page, a skill, the notepad, an observation or a summary. */
export interface BundleElement {
    kind: ElementKind;
    id: string;
    /** ISO time of the element (its own timestamp, or the file time). */
    updated: string;
    /** The text of the element. Its SHA-256 is `content_sha256`. */
    body: string;
    /** The fields needed to write the element back. */
    meta: Record<string, unknown>;
}
/** The folder of each kind. The notepad and the notes share `notes/`. */
export declare const KIND_DIR: Record<ElementKind, string>;
export declare const CONCEPT_DIRS: readonly string[];
export declare function sha256(text: string): string;
/** JSON with the keys of every object in sorted order, so equal values give equal text whatever order they were built in. */
export declare function canonicalJson(value: unknown): string;
/**
 * The version of an element: its body and meta. Two elements with the same version are the same element. The `revision` of a wiki page
 * counts the writes of one device (OMC_WIKI_HISTORY=1), so it is not part of the version.
 */
export declare function versionOf(element: Pick<BundleElement, 'body' | 'meta'>): string;
/** The file that marks a bundle folder while it is being written. An interrupted write leaves it, and lint refuses that bundle. */
export declare const STAGING_MARKER = "bundle.staging";
/** Whether a bundle path is a concept file: `<folder>/<name>.md` in a concept folder, not an index or the log. */
export declare function isConceptPath(path: string): boolean;
export declare function renderConcept(element: BundleElement, bundleId: string, at: string): string;
/**
 * The text of a bundle file as the bundle reads it. A file whose frontmatter line ends with CRLF was checked out with CRLF line endings, so its
 * lines are read as the LF text they were written as. A file whose frontmatter ends with LF keeps its bytes: a CRLF body from its source stays as it is.
 */
export declare function bundleText(text: string): string;
export interface ParsedDocument {
    data: Record<string, unknown>;
    body: string;
}
/** Parses a bundle document. Each value is JSON; a key with no value opens a block of two-space keys. Throws on any malformed line. */
export declare function parseDocument(text: string): ParsedDocument;
/**
 * The SHA-256 of the concept files, by path in sorted order, without their generated time: an export of an unchanged memory set has the
 * same digest. The root index holds it.
 */
export declare function corpusDigest(files: Map<string, string>): string;
/** The data of the root index, or null when it is missing or unreadable. */
export declare function rootIndexData(files: Map<string, string>): Record<string, unknown> | null;
/**
 * Writes the index of every concept folder, the root index (bundle id, corpus digest, `complete`) and the log, from the concept
 * files in `files`. The bundle id and `complete` come from the options, or else from the root index already present.
 */
export declare function refreshBundleIndex(files: Map<string, string>, options?: {
    bundleId?: string;
    complete?: boolean;
}): void;
/**
 * Writes the bundle into `dir`. A file whose content is unchanged (apart from its generated time) is not touched. Managed files
 * that are no longer in the bundle are removed.
 */
export declare function writeBundleDir(dir: string, files: Map<string, string>): {
    written: number;
    unchanged: number;
};
/** An entry of an earlier bundle that readBundleDir could not read, with the reason. */
export interface UnreadableEntry {
    path: string;
    reason: unknown;
}
/**
 * The warning for an entry of an earlier bundle that cannot be read: it is skipped and not carried. When `files` (the new bundle) is given and
 * writeBundleDir removes the entry's path because the new bundle does not hold it, the warning says it is removed from the bundle.
 */
export declare function unreadableEntryNote({ path, reason }: UnreadableEntry, files?: Map<string, string>): string;
/**
 * Every regular file under a bundle directory, by its path relative to the directory, with '/' separators. An entry that cannot be read throws,
 * unless `unreadable` is given: then it is reported there with its path and left out, and the read goes on.
 */
export declare function readBundleDir(dir: string, unreadable?: (path: string, reason: unknown) => void): Map<string, string>;
/** The one-file JSON form of a bundle: its files by path. */
export declare function bundleToJson(files: Map<string, string>): string;
/** Reads the one-file JSON form. Throws unless the format tag matches. */
export declare function bundleFromJson(text: string): Map<string, string>;
/** Reads the concept files of a bundle into elements. Throws on the first malformed concept. */
export declare function elementsOf(files: Map<string, string>): BundleElement[];
