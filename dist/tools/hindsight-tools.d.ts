/**
 * Hindsight memory tools: hindsight_recall, hindsight_retain and hindsight_reflect over the memory server that
 * OMC_HINDSIGHT_URL names. They are registered only with the `hindsight` group (OMC_ENABLE_TOOLS, see opt-in-tools.ts).
 * The handlers get raw arguments from the server, so each one checks them against its schema first.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
/** The three tools of the hindsight group, in registration order. */
export declare const hindsightTools: ToolDef[];
