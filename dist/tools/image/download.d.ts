/**
 * Downloads an image from an https URL, for the input images of an edit.
 *
 * Each address is checked with validatePublicHttpUrl (src/utils/ssrf-guard.ts) before its request, and at every
 * redirect. The request then connects only to the addresses that passed the check: its lookup returns only those, so the
 * name is not resolved a second time between the check and the connection.
 */
import { type AddressResolver } from '../../utils/ssrf-guard.js';
import type { InlineImage } from './types.js';
export interface DownloadOptions {
    signal?: AbortSignal;
    /** Resolves a host name for the address check. The default is the system resolver. */
    resolver?: AddressResolver;
    /** The most bytes this image may take: the bytes left of a call's total input budget. The default is IMAGE_MAX_BYTES. */
    maxBytes?: number;
}
/**
 * An image that a provider reply names by URL: a base64 data URL is decoded here, anything else is downloaded with the
 * checks of downloadImage.
 */
export declare function imageFromUrl(url: string, options?: DownloadOptions): Promise<InlineImage>;
/** The image at `url` as base64 data. Its MIME type comes from its bytes, not from the reply headers. */
export declare function downloadImage(url: string, options?: DownloadOptions): Promise<InlineImage>;
