/**
 * Checks the numeric and combined options of a generate_image call and turns them into the options the providers use.
 * The rules follow the Images API options that the source tool checks (gajae-code image-gen.ts resolveOpenAIImageOptions and
 * resolveOpenAIImageSize, MIT licence): the same limits, and the same combinations that the API refuses.
 */
import type { ImageArgs } from './schema.js';
export type ImageOutputFormat = NonNullable<ImageArgs['output_format']>;
export type ImageQuality = NonNullable<ImageArgs['quality']>;
export interface ImageOptions {
    outputFormat: ImageOutputFormat;
    quality: ImageQuality;
    count: number;
    /** The Images API size: image_size, or the size of aspect_ratio. */
    size?: string;
    /** The requested ratio and size class as given, for providers that take them by name. */
    aspectRatio?: NonNullable<ImageArgs['aspect_ratio']>;
    imageSize?: NonNullable<ImageArgs['image_size']>;
    background?: NonNullable<ImageArgs['background']>;
    complexity?: NonNullable<ImageArgs['complexity']>;
    outputCompression?: number;
    frameCount?: number;
    frameDurationMs?: number;
}
export declare function resolveImageOptions(args: ImageArgs): ImageOptions;
