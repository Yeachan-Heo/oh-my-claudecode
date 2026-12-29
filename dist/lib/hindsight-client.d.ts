/**
 * Client of a Hindsight memory server (its HTTP API), used by the hindsight tools. Plain fetch, with a timeout and a cap
 * on the reply size. The server and the bank come from the OMC_HINDSIGHT_* variables. Error text is redacted before a
 * caller shows it (redactHindsightText).
 */
/** A non-2xx reply. `excerpt` is already redacted; a tool frames it as untrusted before showing it. */
export declare class HindsightHttpError extends Error {
    readonly status: number;
    readonly excerpt: string;
    constructor(status: number, excerpt: string);
}
export interface HindsightConfig {
    /** The base URL without a trailing slash. */
    baseUrl: string;
    apiKey: string | undefined;
    bank: string;
    timeoutMs: number;
}
/** The settings of the server, read from the environment. `root` is the project that the default bank is taken from. */
export declare function loadHindsightConfig(root: string): HindsightConfig;
/**
 * Masks the secret shapes in `text` and the literal value of OMC_HINDSIGHT_API_KEY. Every error text that a tool returns
 * goes through this, so a key the server echoes back does not reach the model.
 */
export declare function redactHindsightText(text: string): string;
/** Stores one memory in the bank. */
export declare function retainMemory(config: HindsightConfig, content: string, context?: string): Promise<void>;
/** The texts of the memories that match `query`, in the order the server returns them. */
export declare function recallMemories(config: HindsightConfig, query: string): Promise<string[]>;
/** The server's answer to `query`, drawn from the bank. */
export declare function reflect(config: HindsightConfig, query: string, context?: string): Promise<string>;
