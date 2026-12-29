/**
 * Stateless term codec for MCP payload filtering.
 *
 * Each configured term that occurs in a text is replaced with
 * `[[x:<hex of its UTF-8 bytes>]]`. The token carries the original bytes, so
 * a client that sends the token back gets the exact text restored without a
 * session map. Tokens whose content matches no configured term are left as
 * they are.
 *
 * Adapted from the MCP model-payload filtering design in qwen-code
 * (Apache-2.0, docs/design/mcp-payload-filter.md).
 */
export type Term = string | string[];
export interface TermMatcher {
    /** Matches every occurrence of a configured term (case-insensitive). */
    readonly occurrence: RegExp;
    /** Matches a complete decoded token content. */
    readonly whole: RegExp;
}
/**
 * Words of the MCP messages: keys (`tools`, `content`, `inputSchema`), discriminator values (`text`, `image`) and JSON Schema
 * words. A key that is one of these words is never rewritten, so the client still finds it. A term inside one of them is
 * reported when the config loads (config.ts); a value that equals one is still filtered.
 */
export declare const MCP_PROTOCOL_WORDS: readonly string[];
/** Returns null when there are no terms, so callers can pass text through. */
export declare function createTermMatcher(terms: Term[]): TermMatcher | null;
/** Encodes the terms of an ordinary text. */
export declare function encodeString(text: string, matcher: TermMatcher): string;
/** Encodes the terms of a regular expression, escaping the delimiters of each token it generates so the regex still matches. */
export declare function encodeRegexString(text: string, matcher: TermMatcher): string;
export declare function decodeString(text: string, matcher: TermMatcher): string;
/** Decodes the tokens of a regular expression written by encodeRegexString, with their escaped delimiters. */
export declare function decodeRegexString(text: string, matcher: TermMatcher): string;
/** Encodes the terms of a local JSON Pointer $ref / $dynamicRef alongside the keys it names. */
export declare function encodeRefString(text: string, matcher: TermMatcher): string;
/** Decodes the terms of a local JSON Pointer $ref / $dynamicRef written by encodeRefString. */
export declare function decodeRefString(text: string, matcher: TermMatcher): string;
/**
 * Encodes every string in a payload, including object keys, except a protocol key. A base64 string under `blob` of a resource
 * content, or under `data` of an image or audio block, is kept whole; an object there is filtered like any other value.
 */
export declare function encodeValue(value: unknown, matcher: TermMatcher): unknown;
/** Decodes every string in a payload, including object keys, except a protocol key (see encodeValue). */
export declare function decodeValue(value: unknown, matcher: TermMatcher): unknown;
