/**
 * Limits and the handling of text that comes from an image provider: the size caps, the masking of keys, the cut to
 * 4096 characters and the untrusted frame. Ported from the limits and the prose handling of the source tool (gajae-code
 * packages/coding-agent/src/tools/image-gen.ts, MIT licence).
 */
/** A provider reply larger than this is refused (64 MiB). */
export declare const PROVIDER_BODY_MAX_BYTES: number;
/** An image downloaded from a URL, or read from a file, larger than this is refused (35 MiB). */
export declare const IMAGE_MAX_BYTES: number;
/** The input images of one call, together by their bytes: at most this many (64 MiB). */
export declare const IMAGE_INPUTS_MAX_BYTES: number;
export declare const IMAGE_TOTAL_TOO_LARGE_MESSAGE = "The input images of one call exceed the total of 64 MiB.";
/** A download may follow this many redirects; the next one is an error. */
export declare const IMAGE_MAX_REDIRECTS = 5;
/** Provider prose is cut to this many characters before it is framed. */
export declare const PROVIDER_TEXT_MAX_CHARS = 4096;
export declare const PROVIDER_OVERSIZED_MESSAGE = "Provider image response exceeded the supported size.";
/**
 * Removes the ANSI sequences and the control characters from `text`, masks the literal key, then masks the key shapes.
 * Every text from a provider goes through this, so a key the provider echoes back does not reach the model, and a
 * control sequence does not reach the model or the terminal.
 */
export declare function redactProviderText(text: string, apiKey: string | undefined): string;
/** The head of `text`, at most `max` code units long, without a surrogate pair cut in two. */
export declare function cutHead(text: string, max: number): string;
/**
 * Cuts provider prose to PROVIDER_TEXT_MAX_CHARS, keeping its head and its tail, with a marker in the middle. Neither
 * end of the cut splits a surrogate pair.
 */
export declare function cutProviderText(text: string): string;
/**
 * The provider's prose as text for the model: masked, cut, then framed as untrusted data. The frame is added last, so
 * the cut never removes it.
 */
export declare function frameProviderText(text: string, apiKey: string | undefined, source: string): string;
