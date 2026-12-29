/**
 * The desktop tools, registered only when OMC_DESKTOP=1 is set when the server loads (off by default). The AT-SPI backend
 * is built per call, so loading this module starts no process.
 */
export declare const desktopToolsEnabled: (env?: Record<string, string | undefined>) => boolean;
/** The two desktop tools over the AT-SPI backend and one engine shared by the server. */
export declare const desktopTools: [import("../types.js").ToolDefinition<{
    window: import("zod").ZodString;
    maxDepth: import("zod").ZodOptional<import("zod").ZodNumber>;
}>, import("../types.js").ToolDefinition<{
    token: import("zod").ZodString;
    action: import("zod").ZodEnum<["invoke", "focus", "set_text", "click", "key"]>;
    text: import("zod").ZodOptional<import("zod").ZodString>;
    keys: import("zod").ZodOptional<import("zod").ZodString>;
    foreground: import("zod").ZodOptional<import("zod").ZodBoolean>;
}>];
