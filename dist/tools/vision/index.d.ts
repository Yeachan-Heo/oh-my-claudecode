/**
 * vision_describe (group vision, OMC_ENABLE_TOOLS=vision): describes a PNG, JPEG, WebP or GIF image, or the pages named in `pages`
 * of a PDF, with the vision model of the provider profile (OMC_VISION_MODEL names it, else the first extra model with vision true).
 * The pages are copied into a new PDF with pdf-lib (an optional dependency) and sent as one document. The answer is text from
 * outside the session, so it comes back inside the untrusted frame. The file is checked by its bytes, not by its name.
 */
import type { ToolDef } from '../../mcp/tool-registry.js';
import { type VisionMediaType } from '../../../scripts/provider/lib/vision.cjs';
export declare function imageMediaType(bytes: Buffer): VisionMediaType | null;
export declare const visionTools: ToolDef[];
