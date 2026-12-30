/**
 * generate_image: an image from a prompt through the provider that OMC_IMAGE_PROVIDER names. It is registered only with
 * the `image` group (OMC_ENABLE_TOOLS, see tools/opt-in-tools.ts). Each image is saved under .omc/artifacts/images and
 * the path is returned, so the image itself never goes into the model context.
 */
import type { ToolDef } from '../../mcp/tool-registry.js';
export declare const generateImageTool: ToolDef;
/** The image tools of the `image` group, in registration order. */
export declare const imageTools: ToolDef[];
