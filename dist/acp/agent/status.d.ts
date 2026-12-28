export interface AcpAgentStatus {
    schema_version: '1.0';
    kind: 'acp';
    status: 'enabled' | 'disabled';
    supported: true;
    enabled: boolean;
    protocol: {
        name: 'ACP';
        version: number;
        json_rpc: true;
    };
}
export interface AcpAgentCheck {
    name: string;
    ok: boolean;
    detail: string;
}
/** The envelope editor probes and CI read. supported and json_rpc are true: the agent does serve JSON-RPC. */
export declare function acpAgentStatus(env?: NodeJS.ProcessEnv): AcpAgentStatus;
/**
 * What the agent needs before a session can run: the SDK loads, the claude binary is on PATH, and
 * a login exists. The login check looks for an API key, the credentials file or the macOS Keychain login, and prints none of them.
 */
export declare function acpAgentChecks(env?: NodeJS.ProcessEnv): Promise<AcpAgentCheck[]>;
