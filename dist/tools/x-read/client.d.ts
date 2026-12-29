/**
 * Client of the xAI Responses API for the hosted x_search tool, used by x_read and x_search.
 * Plain fetch with a 60 s timeout unless the call sets another, and a 4 MiB cap on the reply. The key comes from
 * OMC_X_API_KEY or XAI_API_KEY, the model from OMC_X_MODEL and the base URL from OMC_X_BASE_URL. Ported from oh-my-pi crates/web/src/sites/twitter.rs
 * (MIT): the request body (`open`) and the choice of the final answer (`answer`).
 */
export declare const DEFAULT_X_MODEL = "grok-4.5";
export declare const DEFAULT_X_BASE_URL = "https://api.x.ai/v1";
export interface XSearchCall {
    input: unknown;
    tools: unknown[];
    model: string;
    /** Milliseconds before the call gives up. Defaults to 60 s. */
    timeoutMs?: number;
}
/** The model that x_read and x_search use: OMC_X_MODEL, or the default. */
export declare function xModel(): string;
/** One POST to `<base>/responses` with the hosted x_search tool. Resolves to the parsed reply. */
export declare function callXSearch(call: XSearchCall): Promise<unknown>;
/** The post and profile counts that the hosted tool reports for the reply. */
export declare function fetchedCounts(reply: unknown): {
    posts: number;
    profiles: number;
};
/**
 * The text of the answer the model gives to the user. When some messages have a phase, only the final_answer ones are
 * kept (the rest is the hosted tool's relay). Without phases, the last message, the messages with a citation and the
 * long ones are kept. Undefined when nothing is left.
 */
export declare function answer(reply: unknown): string | undefined;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function arr(value: unknown, key: string): unknown[];
