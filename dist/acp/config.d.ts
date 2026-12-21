export interface AcpAgentSpec {
    command: string;
    args: string[];
    /** Extra environment variable names passed to the adapter on top of the base allowlist. */
    envAllow: string[];
}
export type PermissionPolicyName = 'approve-reads' | 'deny' | 'approve-all' | 'ask';
export interface AcpConfig {
    agents: Record<string, AcpAgentSpec>;
    permissions: PermissionPolicyName;
    /** deny: a request that needs a human answer is refused instead of failing the turn. */
    nonInteractivePermissions?: 'deny';
}
/** The capability is off unless OMC_ACP is exactly "1". */
export declare function isAcpEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function assertAcpEnabled(env?: NodeJS.ProcessEnv): void;
export declare function loadAcpConfig(cwd: string): AcpConfig;
export declare function resolveAgentSpec(config: AcpConfig, alias: string): AcpAgentSpec;
