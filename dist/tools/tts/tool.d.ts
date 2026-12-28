/**
 * tts: speech audio for a text, written to a file in the project. It is registered only with the `tts` group
 * (OMC_ENABLE_TOOLS, see tools/opt-in-tools.ts). The audio never goes into the model context; the reply names the file.
 */
import type { ToolDef } from '../../mcp/tool-registry.js';
export declare const ttsTool: ToolDef;
/** The tts tools of the `tts` group, in registration order. */
export declare const ttsTools: ToolDef[];
