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

/** The pixel size for an aspect ratio, used when image_size is not given. */
function sizeForAspectRatio(aspectRatio: ImageArgs['aspect_ratio']): string | undefined {
  switch (aspectRatio) {
    case '1:1':
      return '1024x1024';
    case '3:4':
    case '9:16':
      return '1024x1536';
    case '4:3':
    case '16:9':
      return '1536x1024';
    default:
      return undefined;
  }
}

export function resolveImageOptions(args: ImageArgs): ImageOptions {
  const outputFormat = args.output_format ?? 'webp';
  const count = args.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 10) throw new Error('count must be an integer from 1 to 10.');
  if (outputFormat === 'svg' && count !== 1) throw new Error('SVG output requires one image.');
  if (
    args.output_compression !== undefined &&
    (!Number.isInteger(args.output_compression) ||
      args.output_compression < 0 ||
      args.output_compression > 100 ||
      (outputFormat !== 'jpeg' && outputFormat !== 'webp'))
  ) {
    throw new Error('output_compression must be an integer from 0 to 100, and only for jpeg or webp.');
  }
  if (args.background === 'transparent' && outputFormat !== 'png' && outputFormat !== 'webp') {
    throw new Error('A transparent background requires png or webp output.');
  }
  if (
    args.frame_count !== undefined &&
    (outputFormat !== 'gif' || !Number.isInteger(args.frame_count) || args.frame_count < 2 || args.frame_count > 16)
  ) {
    throw new Error('frame_count must be an integer from 2 to 16, and only for gif output.');
  }
  if (
    args.frame_duration_ms !== undefined &&
    (outputFormat !== 'gif' ||
      !Number.isInteger(args.frame_duration_ms) ||
      args.frame_duration_ms < 20 ||
      args.frame_duration_ms > 655350)
  ) {
    throw new Error('frame_duration_ms must be an integer from 20 to 655350, and only for gif output.');
  }
  const size = args.image_size ?? sizeForAspectRatio(args.aspect_ratio);
  return {
    outputFormat,
    quality: args.quality ?? 'auto',
    count,
    ...(size ? { size } : {}),
    ...(args.aspect_ratio ? { aspectRatio: args.aspect_ratio } : {}),
    ...(args.image_size ? { imageSize: args.image_size } : {}),
    ...(args.background ? { background: args.background } : {}),
    ...(args.complexity ? { complexity: args.complexity } : {}),
    ...(args.output_compression !== undefined ? { outputCompression: args.output_compression } : {}),
    ...(args.frame_count !== undefined ? { frameCount: args.frame_count } : {}),
    ...(args.frame_duration_ms !== undefined ? { frameDurationMs: args.frame_duration_ms } : {}),
  };
}
