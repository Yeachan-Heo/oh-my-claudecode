/**
 * LSP Server Configurations
 *
 * Defines known language servers and their configurations.
 * Supports auto-detection and installation hints.
 */
export interface LspServerConfig {
    name: string;
    command: string;
    args: string[];
    extensions: string[];
    installHint: string;
    initializationOptions?: Record<string, unknown>;
    initializeTimeoutMs?: number;
}
export declare function findTypeScriptPackageRoot(workspaceRoot: string): string | null;
export declare function getTypeScriptServerForWorkspace(workspaceRoot: string): LspServerConfig;
/**
 * Known LSP servers and their configurations
 */
export declare const LSP_SERVERS: Record<string, LspServerConfig>;
/** Resolve the supported Python language server. Only exact basedpyright opts in. */
export declare function resolvePythonServer(): LspServerConfig;
/**
 * Check if a command exists in PATH
 */
export declare function commandExists(command: string): boolean;
/** Non-blocking variant of commandExists for async callers such as the shared daemon. */
export declare function commandExistsAsync(command: string): Promise<boolean>;
/**
 * Get the LSP server config for a file based on its extension.
 * When workspaceRoot is provided, TypeScript files prefer a project-local
 * native TypeScript 7 language server (`tsc --lsp --stdio`) when available.
 */
export declare function getServerForFile(filePath: string, workspaceRoot?: string): LspServerConfig | null;
/**
 * Get all available servers (installed and not installed)
 */
export declare function getAllServers(): Promise<Array<LspServerConfig & {
    installed: boolean;
}>>;
/**
 * Get the appropriate server for a language
 */
export declare function getServerForLanguage(language: string): LspServerConfig | null;
