// Types of lib/vision.cjs for the TypeScript tools that call it (src/tools/vision).

export type VisionMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

// An image block in the Anthropic Messages form, with the bytes base64 encoded.
export interface VisionImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: VisionMediaType; data: string };
}

export interface DescribeOptions {
  env?: Record<string, string | undefined>;
  // The name of an extra model with vision true; undefined takes the first one of the profile.
  model?: string;
  // A question about the image; undefined asks for a description.
  question?: string;
}

// Text answer of the profile's vision model for one image (at most 6000 characters). Throws when the profile or the call fails.
export function describeWithProfile(image: VisionImageBlock, options?: DescribeOptions): Promise<string>;
