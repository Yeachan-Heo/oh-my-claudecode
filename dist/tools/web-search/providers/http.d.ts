/**
 * The HTTP step every provider shares, and the readers of the JSON a provider returns. The body is untrusted, so the
 * readers take `unknown` and return only what has the expected shape.
 */
import { type FetchInit, type ProviderContext, type WebProviderId } from '../types.js';
/**
 * Sends one request and returns the parsed JSON body. A network error, a timeout, a redirect, a status outside 2xx or a
 * body that is not JSON is a WebSearchError. A redirect is not followed, so the request never reaches another address
 * than the one that was checked. The text of an error is masked and bounded: a key value never appears in it.
 */
export declare function requestJson(provider: WebProviderId, ctx: ProviderContext, url: string, init: FetchInit): Promise<unknown>;
/** The value at a path of object keys and array indexes, or undefined when a step does not exist. */
export declare function pathOf(value: unknown, path: readonly (string | number)[]): unknown;
/** The array at a path, or an empty list when the path does not hold an array. */
export declare function listAt(value: unknown, path: readonly (string | number)[]): unknown[];
