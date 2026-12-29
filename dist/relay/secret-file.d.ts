/** The agent-side secret file written by `omc relay enroll`. */
export declare function relaySecretFile(): string;
/** The inbound cursor: the last connector sequence number the agent has handled. */
export declare function relayCursorFile(): string;
export declare function writeRelaySecret(file: string, secret: string): void;
/** The stored secret, or undefined when the file is missing or does not hold one. */
export declare function readRelaySecret(file?: string): string | undefined;
