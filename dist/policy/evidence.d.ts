/**
 * Evidence for the policy checks: the settings files and the MCP server definitions that Claude Code reads for this
 * repository, each with the path that names it in a finding (`ocPath`, `<source>:<dotted path>`).
 *
 * Sources, highest precedence first: managed settings (`managed-settings.d/*.json` in reverse name order, then
 * `managed-settings.json`), local (`.claude/settings.local.json`), project (`.claude/settings.json`), user
 * (`<config dir>/settings.json`). MCP servers come from `.mcp.json` (project), `~/.claude.json` (the local scope under
 * the project's key, and the user scope at the top level) and `managed-mcp.json`. The managed locations are the
 * platform ones documented in managed-settings.md.
 *
 * A file that exists but is not valid JSON makes the evidence unreadable: `collectEvidence` throws `PolicyEvidenceError`
 * and names the file. A missing file is no source.
 */
export declare class PolicyEvidenceError extends Error {
}
export type JsonObject = Record<string, unknown>;
/** Settings of one source. `label` is the `<source>` part of an `ocPath`, such as `settings.local`. */
export interface SettingsSource {
    label: string;
    file: string;
    data: JsonObject;
}
/** One MCP server definition as written. `label` is `mcp-json`, `claude-json.local`, `claude-json.user` or `managed-mcp`. */
export interface McpServerEvidence {
    name: string;
    label: string;
    file: string;
    config: JsonObject;
    ocPath: string;
}
export interface PolicyEvidence {
    /** The repository directory the evidence was read for. */
    cwd: string;
    /** Settings sources, highest precedence first. */
    settings: SettingsSource[];
    mcpServers: McpServerEvidence[];
}
export interface EvidenceOptions {
    /** Repository directory; the current directory by default. */
    cwd?: string;
    /** Claude Code configuration directory; `getClaudeConfigDir()` by default. */
    claudeConfigDir?: string;
    /** Path of `.claude.json`; `~/.claude.json` by default. */
    claudeJsonPath?: string;
    /** Directory of the managed settings; the platform location by default. */
    managedRoot?: string;
}
/** The platform directory of the managed settings (managed-settings.md). */
export declare function defaultManagedRoot(): string;
/** Reads every policy input for `cwd`. Throws `PolicyEvidenceError` for an unreadable file. */
export declare function collectEvidence(options?: EvidenceOptions): PolicyEvidence;
/** The value at a dotted path inside a settings object, or undefined. */
export declare function valueAt(data: unknown, path: readonly string[]): unknown;
/** The value a setting takes under Claude Code's precedence, with the source that sets it. */
export declare function effectiveSetting(evidence: PolicyEvidence, path: readonly string[]): {
    value: unknown;
    source: SettingsSource;
} | null;
/** Every source that sets a path, highest precedence first (for lists that merge across sources). */
export declare function settingValues(evidence: PolicyEvidence, path: readonly string[]): {
    value: unknown;
    source: SettingsSource;
}[];
/** The `ocPath` of a dotted setting in a source: `<source label>:<dotted path>`. */
export declare function ocPathOf(source: {
    label: string;
}, path: readonly string[]): string;
