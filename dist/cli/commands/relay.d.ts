/**
 * `omc relay` commands: serve the signed receiver, show the outbox counts, and
 * send the queued deliveries now. Each function returns its exit code; the CLI
 * sets process.exitCode from it.
 */
import { Command } from "commander";
import { type ConnectorPlatforms } from "../../relay/connector.js";
export interface RelayServeOptions {
    host?: string;
    port?: number;
    secretEnv?: string;
}
/**
 * Serves until SIGINT or SIGTERM. Refuses to start without the secret named by
 * secretEnv, for any host: a receiver with no secret cannot verify a delivery.
 */
export declare function relayServeCommand(options: RelayServeOptions, env?: NodeJS.ProcessEnv): Promise<number>;
export declare function relayStatusCommand(): number;
export declare function relayFlushCommand(): Promise<number>;
export interface RelayEnrollOptions {
    url: string;
    token: string;
    secretFile?: string;
}
/** Trades the connector's one-time token for the secret and stores it in the 0600 secret file. */
export declare function relayEnrollCommand(options: RelayEnrollOptions): Promise<number>;
export interface ConnectorServeOptions {
    /** 0600 JSON file with the platform configs under the names of .omc-config.json: telegram, discord-bot, slack-bot */
    config: string;
    host?: string;
    port?: number;
    stateDir?: string;
    /** Name of the environment variable that holds the one-time enrollment token */
    enrollTokenEnv?: string;
}
/** Reads the connector's platform configs. The file must not be readable by anyone but its owner. */
export declare function readConnectorPlatforms(file: string): ConnectorPlatforms;
/** Serves until SIGINT or SIGTERM, and polls the platforms into the connector buffer while it runs. */
export declare function connectorServeCommand(options: ConnectorServeOptions, env?: NodeJS.ProcessEnv): Promise<number>;
export declare function relayCommand(): Command;
