import type { PublishSink } from './drain.js';
/** Most pages one call publishes from the command line. The queue has no such limit: it publishes entry by entry. */
export declare const OBSIDIAN_MAX_PAGES = 100;
export interface ObsidianPage {
    /** Wiki filename such as `auth.md`, or a note key. */
    key: string;
    title: string;
    /** The project name, not its path. */
    project: string;
    /** Folder of the project under the source folder, so two projects with one page name stay apart. Absent: the source folder itself. */
    projectFolder?: string;
    body: string;
    tags: string[];
    sources: string[];
    created: string;
}
export interface ObsidianPublishResult {
    created: string[];
    skipped: string[];
}
/**
 * Writes the pages as notes under `<vault>/OMC/<source>/`. Each page is created, or skipped when its note already exists. Throws before
 * writing anything when the vault or the folder is not one this export may write into.
 */
export declare function publishObsidianPages(vault: string, source: string, pages: ObsidianPage[]): ObsidianPublishResult;
/** The queue sink: each queued entry becomes one note. A vault that is refused stops the sink; the entries stay queued. */
export declare function createObsidianSink(options: {
    vault: string;
    source: string;
}): PublishSink;
