export interface NovaWord {
    text: string;
    /** Seconds of audio from the start of the socket. */
    start: number;
    end: number;
}
export interface NovaResult {
    /** Seconds of audio from the start of the socket. The result covers [start, end). */
    start: number;
    end: number;
    isFinal: boolean;
    /** Empty when the span has no words. */
    words: NovaWord[];
}
export interface Words {
    hear(mulaw: Uint8Array): void;
    /** Asks for the audio heard so far to be made final. The answer is a final result that ends at that audio. */
    finalize(): void;
    close(): void;
}
export interface WordEvents {
    result(result: NovaResult): void;
    /** Once, and nothing after it. */
    failed(reason: string): void;
}
export type OpenWords = (language: string, events: WordEvents) => Words;
export interface NovaOptions {
    /** Address without the path. Tests point this at a local server. */
    baseUrl?: string;
    /** Every parsed message from the socket, for live checks. */
    onMessage?: (message: Record<string, unknown>) => void;
}
/** Nova-3 words for `apiKey`. The language is `pl-PL`; only its primary part goes to Nova-3 as `language`. */
export declare function novaWords(apiKey: string, options?: NovaOptions): OpenWords;
