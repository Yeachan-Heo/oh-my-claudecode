/**
 * Input of generate_image. The shape is flat (ZodRawShape) so the shared converter (tools/zod-json-schema.ts) can
 * describe it. Number ranges are stated in the descriptions and checked by the handler (options.ts).
 */

import { z } from 'zod';

export const ASPECT_RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'] as const;
export const IMAGE_SIZES = ['1024x1024', '1536x1024', '1024x1536'] as const;
export const OUTPUT_FORMATS = ['png', 'jpeg', 'webp', 'gif'] as const;
export const QUALITIES = ['low', 'medium', 'high', 'auto'] as const;
export const BACKGROUNDS = ['transparent', 'opaque', 'auto'] as const;
export const COMPLEXITIES = ['low', 'medium', 'high'] as const;

export const imageShape = {
  subject: z.string().min(1).describe('Main subject'),
  action: z.string().optional().describe('What the subject is doing'),
  scene: z.string().optional().describe('Location or environment'),
  composition: z.string().optional().describe('Camera angle and framing'),
  lighting: z.string().optional().describe('Lighting setup'),
  style: z.string().optional().describe('Artistic style'),
  text: z.string().optional().describe('Text to render in the image'),
  input_images: z
    .array(z.string())
    .optional()
    .describe('Source images to edit: project file paths or https URLs, up to 35 MiB each and 16 per call'),
  changes: z.array(z.string()).optional().describe('Changes to make to the input images'),
  aspect_ratio: z.enum(ASPECT_RATIOS).optional().describe('1:1, 3:4, 4:3, 9:16 or 16:9'),
  image_size: z.enum(IMAGE_SIZES).optional().describe('1024x1024, 1536x1024 or 1024x1536; wins over aspect_ratio'),
  output_format: z.enum(OUTPUT_FORMATS).optional().describe('png, jpeg, webp (default) or gif'),
  quality: z.enum(QUALITIES).optional().describe('low, medium, high or auto'),
  background: z.enum(BACKGROUNDS).optional().describe('transparent (png or webp only), opaque or auto'),
  complexity: z.enum(COMPLEXITIES).optional().describe('low, medium or high'),
  count: z.number().int().optional().describe('Number of images, integer 1 to 10'),
  output_compression: z.number().int().optional().describe('jpeg or webp compression, integer 0 to 100'),
  frame_count: z.number().int().optional().describe('gif frames, integer 2 to 16'),
  frame_duration_ms: z.number().int().optional().describe('gif frame delay, integer 20 to 655350 ms'),
  gif: z
    .object({
      frame_count: z.number().int().min(2).max(16).default(9).describe('GIF frames, integer 2 to 16, default 9'),
      frame_duration_ms: z
        .number()
        .int()
        .min(20)
        .max(655350)
        .default(200)
        .describe('frame delay, integer 20 to 655350 ms, default 200'),
    })
    .optional()
    .describe('Animated GIF made from a sprite sheet of the frames; {} takes the defaults. Needs output_format unset.'),
};

export const imageInput = z.object(imageShape);

export type ImageArgs = z.infer<typeof imageInput>;
