/**
 * render_mermaid: renders a Mermaid diagram to plain text for the terminal (opt-in group `mermaid`). The text comes from
 * beautiful-mermaid, run in the tool worker under a time limit, so a slow render cannot block the MCP server. The full
 * text is saved as an artifact under .omc/artifacts/mermaid/, and the result names that file on its last line. If the file
 * cannot be saved, the diagram is still returned, and the last line says so.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
/** Time limit of one render, in milliseconds. */
export declare const MERMAID_RENDER_TIMEOUT_MS = 15000;
declare const renderMermaidShape: {
    mermaid: z.ZodString;
    config: z.ZodOptional<z.ZodObject<{
        useAscii: z.ZodOptional<z.ZodBoolean>;
        paddingX: z.ZodOptional<z.ZodNumber>;
        paddingY: z.ZodOptional<z.ZodNumber>;
        boxBorderPadding: z.ZodOptional<z.ZodNumber>;
    }, "strip", z.ZodTypeAny, {
        useAscii?: boolean | undefined;
        paddingX?: number | undefined;
        paddingY?: number | undefined;
        boxBorderPadding?: number | undefined;
    }, {
        useAscii?: boolean | undefined;
        paddingX?: number | undefined;
        paddingY?: number | undefined;
        boxBorderPadding?: number | undefined;
    }>>;
};
type RendererResolver = (specifier: string) => string;
/** The render_mermaid tool with the given time limit. buildOptInTools registers it with the default limit. */
export declare function createRenderMermaidTool(timeoutMs?: number, resolveRenderer?: RendererResolver | null): ToolDefinition<typeof renderMermaidShape>;
export {};
