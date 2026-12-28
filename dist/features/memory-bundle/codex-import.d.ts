/** Sections per model call. */
export declare const CODEX_PACK_SECTIONS = 8;
export declare const CODEX_DEFAULT_MAX_CALLS = 32;
export declare const CODEX_TOKEN_BUDGET = 512000;
/** The first line of every prompt of a condensing call. The transcript extraction skips transcripts that start with it. */
export declare const CODEX_PROMPT_LINE = "[OMC MEMORY IMPORT]";
export interface CodexSection {
    /** 1-based number in the folder, as the preview prints it. */
    number: number;
    source: string;
    title: string;
    /** The heading without case, punctuation and spacing differences: variants of one heading share it. */
    heading: string;
    /** How many sections of the same file have this heading up to this one, so this one is 1 for the first. */
    occurrence: number;
    text: string;
    tokens: number;
}
/** The estimate used for every token figure: a quarter of the characters, rounded up. */
export declare function estimateTokens(text: string): number;
/** The sections of a Codex memory folder, numbered in order. A file without headings is one section of its own. */
export declare function codexSections(dir: string): CodexSection[];
/** The preview: one line per section and a total. Writes nothing. */
export declare function previewCodexMemory(dir: string): {
    sections: CodexSection[];
    tokens: number;
};
export interface CodexImportOptions {
    projectRoot: string;
    dir: string;
    /** Section numbers to import; all sections when absent. */
    sections?: number[];
    condense?: boolean;
    maxCalls?: number;
    retry?: boolean;
    cancel?: boolean;
    /** Plan only: writes nothing and calls no model. */
    dryRun?: boolean;
    env?: NodeJS.ProcessEnv;
}
export interface CodexImportReport {
    mode: 'verbatim' | 'condensed' | 'cancelled';
    written: number;
    unchanged: number;
    calls: number;
    /** Set when a job stopped before its last pack: `call limit` or `token budget`. */
    stopped?: 'call limit' | 'token budget';
    jobId?: string;
    /** Dry run only: the sections that would be stored. */
    wouldWrite?: number;
    /** Dry run only: the packs that would be sent to the model. */
    wouldCall?: number;
}
/**
 * Imports the Codex memory folder into the project. Returns the report. A condensing job stops at the call limit or the token budget
 * and reports why; `retry` continues the same job without calling the packs already done.
 */
export declare function importCodexMemory(options: CodexImportOptions): Promise<CodexImportReport>;
