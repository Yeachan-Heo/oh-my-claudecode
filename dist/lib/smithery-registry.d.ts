/**
 * Smithery MCP registry client: keyword search and server details.
 *
 * Ported from gajae-code packages/coding-agent/src/runtime-mcp/smithery-registry.ts (MIT).
 * Requests carry a 15 s timeout, responses are capped at 2 MB, and the API key
 * (when given) is sent only as an Authorization Bearer header.
 */
type SmitherySearchEntry = {
    id?: string;
    qualifiedName?: string;
    namespace?: string;
    slug?: string;
    displayName?: string;
    description?: string;
    score?: number;
    useCount?: number;
    homepage?: string;
    verified?: boolean;
    isDeployed?: boolean;
    createdAt?: string;
};
export type SmitheryConnection = {
    type?: 'http' | 'stdio';
    deploymentUrl?: string;
    configSchema?: SmitheryConfigSchema;
};
type SmitheryConfigSchema = {
    type?: string;
    required?: string[];
    properties?: Record<string, SmitheryConfigProperty>;
};
type SmitheryConfigProperty = {
    type?: string;
    description?: string;
    default?: unknown;
    enum?: unknown[];
    format?: string;
};
type SmitheryServerDetails = {
    qualifiedName?: string;
    displayName?: string;
    description?: string;
    remote?: boolean;
    connections?: SmitheryConnection[];
    tools?: unknown;
};
export type SmitheryInputType = 'string' | 'number' | 'boolean';
export interface SmitheryRequiredInput {
    key: string;
    label: string;
    type: SmitheryInputType;
    required: boolean;
    defaultValue?: string;
    description?: string;
    enumValues?: string[];
    sensitive: boolean;
}
/** A server entry in the shape the OMC MCP registry stores: a stdio launch through the Smithery CLI. */
export type SmitheryServerConfig = {
    command: string;
    args: string[];
};
export interface SmitherySearchResult {
    id: string;
    name: string;
    score?: number;
    useCount: number;
    display: {
        displayName: string;
        description: string;
        useCount: number;
        verified: boolean;
        deployed: boolean;
        transport: string;
        connectionType: string;
        createdAt?: string;
        homepage?: string;
        tools: Array<{
            name: string;
            description?: string;
            params: string[];
        }>;
    };
    sourceType: 'remote' | 'package';
    config: SmitheryServerConfig;
    warnings: string[];
    requiredInputs: SmitheryRequiredInput[];
}
export interface SmitherySearchOptions {
    limit?: number;
    apiKey?: string;
    /** Called with the identity and message of an entry whose details could not be read; the entry is skipped. */
    onDetailError?: (identity: string, message: string) => void;
}
export declare class SmitheryRegistryError extends Error {
    readonly status: number;
    constructor(message: string, status: number);
}
/** True for `@owner/server` or `owner/server` whose two segments pass serverPathSegments. */
export declare function isValidSmitheryQualifiedName(value: string): boolean;
/** True for a URL value whose userinfo has a password, with or without a user name: `scheme://user:password@host` or `scheme://:password@host`. Such a value is a secret under any key. */
export declare function hasUrlPassword(value: string): boolean;
export declare function getSchemaInputs(schema: SmitheryConfigSchema | undefined): SmitheryRequiredInput[];
/** Stdio entry that passes the given input values to the Smithery CLI as its --config JSON. */
export declare function buildSmitheryStdioConfig(qualifiedName: string, configValues: Record<string, string | number | boolean>): SmitheryServerConfig;
/** Registry name for a qualified server name: `@scope/Name x` becomes `scope-name-x`. */
export declare function toConfigName(qualifiedName: string): string;
/** Builds one search result, or null when the server has no usable connection. */
export declare function toSearchResult(entry: SmitherySearchEntry & {
    id: string;
}, details: SmitheryServerDetails): SmitherySearchResult | null;
/** One server by its qualified name (`@owner/server`), or null when the registry has no usable server under it. */
export declare function getSmitheryServer(qualifiedName: string, options?: {
    apiKey?: string;
}): Promise<SmitherySearchResult | null>;
/** Keyword search over up to three result pages, sorted by useCount (highest first). */
export declare function searchSmitheryRegistry(keyword: string, options?: SmitherySearchOptions): Promise<SmitherySearchResult[]>;
export {};
