/**
 * Evidence descriptors (OMC_WIKI_CLAIMS=1): what a claim rests on, one JSON file each under .omc/wiki/evidence/.
 *
 * A file descriptor stores the sha256 of the file. A read compares it with the file as it is now, so a changed
 * file shows as drift. A file of up to 1 MiB is also copied to evidence/files/<id>/, so the bytes that were
 * checked stay on disk, except a file with a secret-looking name (.env, *.pem, *.key, credentials, ...) and any
 * file whose privacyTier is private: those are hashed but not copied. Only file evidence is hashed: no text is
 * extracted from it, and no OCR is run. The lines and quote of a descriptor are free text, stored as given:
 * they are not checked against the file, and the drift check hashes the whole file.
 */
import { type ClaimConfidence } from './claims.js';
import type { WikiPage } from './types.js';
/** Files up to this size are copied next to their descriptor; larger ones keep only the descriptor. */
export declare const MAX_COPY_BYTES: number;
export declare const EVIDENCE_KINDS: readonly ["file", "url", "session", "command", "page"];
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export declare const PRIVACY_TIERS: readonly ["public", "internal", "private"];
export type PrivacyTier = (typeof PRIVACY_TIERS)[number];
export interface EvidenceLines {
    from: number;
    to: number;
}
export interface EvidenceDescriptor {
    id: string;
    kind: EvidenceKind;
    /** file: the path relative to the project root */
    path?: string;
    /** url, session, command, page: what the evidence refers to */
    ref?: string;
    /** file: sha256 of the file bytes when the evidence was attached or last reconciled */
    sha256?: string;
    attribution?: string;
    lines?: EvidenceLines;
    /** Quote from the source that the claim relies on */
    quote?: string;
    weight?: number;
    confidence?: ClaimConfidence;
    privacyTier: PrivacyTier;
    /** Copy of the file, relative to the evidence directory: files/<id>/<name> */
    copied?: string;
    attachedAt: string;
    reconciledAt?: string;
}
export interface EvidenceAttachInput {
    kind: EvidenceKind;
    path?: string;
    ref?: string;
    attribution?: string;
    lines?: EvidenceLines;
    quote?: string;
    weight?: number;
    confidence?: ClaimConfidence;
    privacyTier?: PrivacyTier;
}
/** The check of one descriptor against the file it names. not-hashed: the kind has no file to compare. */
export interface EvidenceState {
    state: 'ok' | 'drift' | 'missing' | 'not-hashed';
}
export interface EvidenceReconcileEntry {
    id: string;
    path: string;
    state: 'drift' | 'missing';
    /** True when the stored hash was replaced by the current one (never on a dry run) */
    updated: boolean;
}
/** Attach a piece of evidence. A file is hashed and, up to MAX_COPY_BYTES, copied. */
export declare function attachEvidence(root: string, input: EvidenceAttachInput): EvidenceDescriptor;
/** Read one descriptor by id. Null when it does not exist or cannot be parsed. */
export declare function readEvidence(root: string, id: string): EvidenceDescriptor | null;
/** Every readable descriptor of a wiki root, sorted by id. */
export declare function listEvidence(root: string): EvidenceDescriptor[];
/** Compare a descriptor with the file it names as it is now. */
export declare function evidenceState(root: string, descriptor: EvidenceDescriptor): EvidenceState;
/**
 * List the file evidence that drifted or went missing. Without dryRun the stored hash of a drifted file is
 * replaced by the current one, and its copy is refreshed (or removed when the file is now over MAX_COPY_BYTES).
 */
export declare function reconcileEvidence(root: string, dryRun: boolean): EvidenceReconcileEntry[];
/** The file a source names, hashed or not; undefined for any other source. */
export declare function fileSourcePath(source: string): string | undefined;
/**
 * The path of a file source in the form it is stored: `/` separators, no line range, no control characters, relative to
 * the project root when it is inside the project. A path outside the project keeps its cleaned form.
 */
export declare function normalizeFileSourcePath(root: string, raw: string): string;
/** Whether a file source names a regular file inside the project now. Only the path is checked, not the content. */
export declare function isProjectFile(root: string, path: string): boolean;
/** The identity of a source: a file source is its normalized path, any other source is itself. */
export declare function sourceKey(root: string, source: string): string;
/**
 * The sources a page keeps after a merge. Existing entries are kept (a file source in its normalized form, with its stored
 * hash), so an entry does not disappear because its file is gone. Only a source named in `removeSources` is taken off.
 * An incoming file source with a hash replaces the stored one for the same file; an incoming one without a hash does not
 * replace a stored hash. `removed` lists the sources taken off; `missing` lists the kept file sources whose file is not a
 * project file now.
 */
export declare function mergeStoredSources(root: string, existing: readonly string[], incoming: readonly string[], removeSources: readonly string[]): {
    sources: string[];
    removed: string[];
    missing: string[];
};
/** The paths of the file sources in `sources` that are stored without a hash. */
export declare function unhashedFilePaths(sources: readonly string[]): string[];
/**
 * The file sources as a page stores them: each names its file by the normalized path and carries the current hash of that
 * file. A file that cannot be read (missing, outside the project, not a regular file) is stored without a hash and listed
 * in `unhashed`, so nothing is checked for it later. A source with an empty path is dropped; one file gives one entry.
 */
export declare function recordFileSources(root: string, sources: readonly string[]): {
    sources: string[];
    unhashed: string[];
};
/** Checks the file sources of the pages one tool call reads. Each line names a source whose file changed or is gone. */
export type SourceCheck = (sources: readonly string[]) => string[];
/**
 * A checker for the file sources of the pages a tool call reads. A source without a stored hash gives no line, so older
 * pages read as they did before. A file is hashed once per checker, however many pages name it.
 */
export declare function staleSourceChecker(root: string): SourceCheck;
/** The check lines of a page. A withdrawn page gives none, because it is not served as current. */
export declare function pageStaleLines(page: WikiPage, check: SourceCheck): string[];
/**
 * The check lines of a wiki page read as a file. Only a page file in the wiki directory of `root` gives lines (the directory
 * follows OMC_STATE_DIR); any other path gives none.
 */
export declare function staleLinesForPageFile(root: string, pageFile: string): string[];
