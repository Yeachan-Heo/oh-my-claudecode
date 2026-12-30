export type ImportProvider = 'mem0' | 'supermemory';
export interface ProviderImportOptions {
    projectRoot: string;
    provider: ImportProvider;
    /** A label for the account; records with the same ID from two accounts are kept apart. */
    sourceAccount: string;
    /** Mem0: the user id. Supermemory: the namespace. */
    scope: string;
    documents?: boolean;
    apiKey: string;
    maxRecords?: number;
    timeoutMs?: number;
    /** The provider's origin. Tests point it at a local server. */
    baseUrl?: string;
    fetcher?: typeof fetch;
    dryRun?: boolean;
}
export interface ProviderImportReport {
    fetched: number;
    skipped: number;
    written: number;
    unchanged: number;
    wouldWrite: number;
}
/** Checks the options before any request is sent. Throws with the reason. */
export declare function validateProviderImport(options: Pick<ProviderImportOptions, 'provider' | 'sourceAccount' | 'scope' | 'documents' | 'apiKey' | 'maxRecords' | 'timeoutMs'>): void;
/**
 * Imports the memories of the account and scope into the project as wiki pages. A record whose ID, account and text were imported
 * before is counted as unchanged. A dry run fetches and reports, and writes nothing.
 */
export declare function importProviderMemories(options: ProviderImportOptions): Promise<ProviderImportReport>;
