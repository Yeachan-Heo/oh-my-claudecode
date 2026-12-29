/**
 * Settings of the image tool, read from the environment when a call runs: the provider, its model, the key and an
 * optional base URL. A missing or wrong setting is an error that names the variable.
 */
export declare const IMAGE_PROVIDERS: readonly ["openai", "gemini", "openrouter", "alibaba"];
export type ImageProviderName = (typeof IMAGE_PROVIDERS)[number];
export interface ImageConfig {
    provider: ImageProviderName;
    model: string;
    apiKey: string;
    /** The base URL from OMC_IMAGE_BASE_URL without a trailing slash, or undefined for the provider's default. */
    baseUrl: string | undefined;
}
export declare function loadImageConfig(): ImageConfig;
