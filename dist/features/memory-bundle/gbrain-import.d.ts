import { type GbrainCommandRunner } from '../memory-publish/gbrain.js';
/** Pages taken per run when `--limit` is not given. */
export declare const GBRAIN_IMPORT_DEFAULT_LIMIT = 50;
/** A longer page is cut here with a visible `[truncated]` line, so one huge page cannot crowd out the others. */
export declare const GBRAIN_IMPORT_MAX_CHARS = 16000;
export interface GbrainImportOptions {
    projectRoot: string;
    bin: string;
    /** The publish prefix: pages under it are this project's own exports and are never read. */
    ownPrefix: string;
    apply: boolean;
    /** Pages taken in this run; undefined takes every new page. */
    limit?: number;
    type?: string;
    slugPrefix?: string;
    run?: GbrainCommandRunner;
}
export interface GbrainImportReport {
    /** Rows of the listing, complete or not. */
    listed: number;
    /** Pages under the publish prefix. */
    own: number;
    /** Pages taken in by an earlier run and not changed since. */
    known: number;
    /** Pages this run would take in (a preview) or took in (`apply`) that were not taken in before. */
    fresh: number;
    wikiPagesWritten: number;
    skippedEmpty: number;
    /** Pages whose `gbrain get` failed; they are not recorded, so a later run tries them again. */
    failed: number;
    /** Pages not written: both the title and `<title> (<slug>)` are held by pages of another origin. Recorded, so they are not retried. */
    titleTaken: number;
}
/** Lists the gbrain pages and, with `apply`, takes in the new ones up to the limit. A preview writes nothing. */
export declare function importGbrainPages(options: GbrainImportOptions): Promise<GbrainImportReport>;
