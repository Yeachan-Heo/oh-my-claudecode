/**
 * The x_read tool: an X or Twitter URL (a post with its thread, a profile, a search, a hashtag or a user search) read
 * through the hosted x_search tool of xAI. Registered only with the `x` group (OMC_ENABLE_TOOLS, see opt-in-tools.ts).
 * The reply is text from outside, so it is cut to a byte cap and framed as untrusted.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
/** The tools of the x group, in registration order. */
export declare const xReadTools: ToolDef[];
