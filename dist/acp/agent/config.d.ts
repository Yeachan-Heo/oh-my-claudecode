/** The ACP protocol version this agent speaks. */
export declare const ACP_PROTOCOL_VERSION = 1;
export declare function isAcpAgentEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function assertAcpAgentEnabled(env?: NodeJS.ProcessEnv): void;
/** The bearer token omc serve requires on every /v1 request. */
export declare function serveToken(env?: NodeJS.ProcessEnv): string | undefined;
