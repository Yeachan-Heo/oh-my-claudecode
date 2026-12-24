// Types of lib/vision.cjs for the TypeScript tools that call it (src/tools/vision).

export type VisionMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

// An image block in the Anthropic Messages form, with the bytes base64 encoded.
export interface VisionImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: VisionMediaType; data: string };
}

// A PDF document block in the Anthropic Messages form, with the bytes base64 encoded.
export interface VisionDocumentBlock {
  type: 'document';
  source: { type: 'base64'; media_type: 'application/pdf'; data: string };
}

export interface DescribeOptions {
  env?: Record<string, string | undefined>;
  // The name of an extra model with vision true; undefined takes the first one of the profile.
  model?: string;
  // A question about the image; undefined asks for a description.
  question?: string;
}

// Text answer of the profile's vision model for one image or PDF document block (at most 6000 characters). Throws when the profile or the
// call fails.
export function describeWithProfile(block: VisionImageBlock | VisionDocumentBlock, options?: DescribeOptions): Promise<string>;

// Text answer of the profile's vision model for the pages of a PDF: `pages` names them ("1-3,5"), undefined takes every page. At most 20
// pages go in one request. Throws when pdf-lib is not installed, the pages are not valid, or the call fails.
export function describePdfPages(pdf: Uint8Array, pages: string | undefined, options?: DescribeOptions): Promise<string>;
