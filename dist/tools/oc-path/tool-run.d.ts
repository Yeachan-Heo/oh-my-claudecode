/**
 * The work of the `oc_path` tool: load a file, then validate, find, resolve or set one value. oc-path-tools.ts imports
 * this module on the first call, so the parsers and their dependencies (yaml, markdown-it, jsonc-parser) load only when
 * the path group is used.
 */
export interface OcPathInput {
    readonly action: "resolve" | "find" | "set" | "validate";
    readonly address: string;
    readonly value?: string;
    readonly dryRun?: boolean;
    readonly valueJson?: boolean;
}
type ToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
    isError?: boolean;
};
/** Runs one action of the tool. The caller has checked the action and address types. */
export declare function runOcPath(input: OcPathInput): ToolResult;
export {};
