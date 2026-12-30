/**
 * The contract between the generate_image tool and a provider adapter. An adapter sends one request for one prompt and
 * returns the images it got back as base64 data.
 */
import type { ImageOptions } from './options.js';
export interface InlineImage {
    /** The image bytes, base64 encoded. */
    data: string;
    mimeType: string;
}
export interface ProviderCall {
    model: string;
    apiKey: string;
    /** The base URL with no trailing slash: the configured one or the provider's default. */
    baseUrl: string;
    prompt: string;
    /** The source images of an edit. Empty for a new image. */
    inputImages: InlineImage[];
    options: ImageOptions;
}
export interface ProviderResult {
    images: InlineImage[];
    /** Prose the provider wrote with the images. It is untrusted: the tool frames it before it reaches the model. */
    text?: string;
}
export interface ImageProvider {
    /** The base URL used when OMC_IMAGE_BASE_URL is not set. */
    readonly defaultBaseUrl: string;
    /** Refuses an option value this provider cannot send. Runs before any input is read or any request is made. */
    checkOptions?(options: ImageOptions): void;
    /** Runs the request. `signal` ends it when the call times out. */
    generate(call: ProviderCall, signal: AbortSignal): Promise<ProviderResult>;
}
