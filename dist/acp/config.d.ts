export interface AcpAgentSpec {
    command: string;
    args: string[];
    /** Extra environment variable names passed to the adapter on top of the base allowlist. */
    envAllow: string[];
    /**
     * Where the spec came from. Only a built-in adapter ('default') may receive a provider key from the secrets store; a spec read from
     * the project's config ('project') never does.
     */
    origin: 'default' | 'user' | 'project';
}
export type PermissionPolicyName = 'approve-reads' | 'deny' | 'approve-all' | 'ask';
export interface AcpConfig {
    /** The aliases that can run: the defaults, the user config, and the project's aliases when the project is trusted. */
    agents: Record<string, AcpAgentSpec>;
    /** The aliases the project .omc/config.json defines, trusted or not. */
    projectAliases: string[];
    permissions: PermissionPolicyName;
    /** deny: a request that needs a human answer is refused instead of failing the turn. */
    nonInteractivePermissions?: 'deny';
}
/** The capability is off unless OMC_ACP is exactly "1". */
export declare function isAcpEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function assertAcpEnabled(env?: NodeJS.ProcessEnv): void;
export declare function loadAcpConfig(cwd: string): AcpConfig;
export declare function resolveAgentSpec(config: AcpConfig, alias: string): AcpAgentSpec;
/**
 * Under disableExternalLLM (OMC_SECURITY=strict, the security config, or the project file of `cwd`), every alias but claude is an
 * external provider. `cwd` is the directory the agent runs in (`--cwd`), so its project file counts.
 */
export declare function externalAliasBlocked(alias: string, cwd?: string): boolean;
export declare function assertAgentAllowed(alias: string, cwd?: string): void;
