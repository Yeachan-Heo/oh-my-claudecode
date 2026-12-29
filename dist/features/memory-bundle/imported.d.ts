export interface ImportItem {
    /** Identity of this version of the item. */
    key: string;
    /** The title of the page; a title taken by another source gets a number. */
    title: string;
    tags: string[];
    content: string;
    /** The source recorded in the page, as `import:<provider>:<short digest>`. A source owns the pages it wrote. */
    source: string;
    confidence?: 'high' | 'medium' | 'low';
}
export interface StoreResult {
    written: number;
    unchanged: number;
}
/** SHA-256 of a text after the normalisation the imports share: no byte-order mark, LF line ends, outer whitespace removed. */
export declare function normalizedDigest(text: string): string;
/** The text an import keys, stores or sends: with OMC_PRIVATE_TAGS=1 its private blocks are removed first. */
export declare function importText(text: string, env?: NodeJS.ProcessEnv): string;
/** The key last stored for each source of a provider. */
export declare function importedVersions(projectRoot: string, provider: string): Map<string, string>;
/** Whether this version of the item is the one last stored for its source. */
export declare function isImported(versions: Map<string, string>, item: Pick<ImportItem, 'key' | 'source'>): boolean;
/** Stores the items whose version is new as wiki pages, and records the key of each stored version. */
export declare function storeImported(projectRoot: string, provider: string, items: ImportItem[]): StoreResult;
