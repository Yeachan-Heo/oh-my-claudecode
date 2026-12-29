/** The state file of the owner probe: under the OMC state directory, next to secrets/. */
export declare function probeFile(): string;
/**
 * Records the capabilities the client declared at initialize (the standalone server calls this under OMC_SECRETS_PROBE=1).
 * The file is mode 0600 and holds no secret.
 */
export declare function recordClientCapabilities(capabilities: unknown, now?: number): void;
