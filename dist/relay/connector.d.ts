/**
 * Relay connector (`omc relay connector serve`). It runs where the platform accounts are: it holds the platform tokens,
 * sends the agent's notifications, and buffers the replies it reads from the platforms. It only makes outgoing
 * connections; the agent polls it under /relay with a bearer secret that enrollment issued once.
 *
 *   GET  /relay/capabilities                       supported operations
 *   POST /relay/enroll         {token}             one-time: returns {secret}; refused once a secret exists
 *   POST /relay/send           {platform, target, text, idempotency_key, buttons?}
 *   GET  /relay/inbound?after=<seq>&wait=<s>       buffered replies after a sequence number, with the buffer id
 */
import { type Server } from "node:http";
import type { DiscordBotNotificationConfig, NotificationResult, SlackBotNotificationConfig, TelegramNotificationConfig } from "../notifications/types.js";
import { type InboundBuffer } from "./inbound-buffer.js";
/** The connector's stored secret file under its state directory. */
export declare function connectorSecretFile(stateDir: string): string;
export interface ConnectorPlatforms {
    telegram?: TelegramNotificationConfig;
    discord?: DiscordBotNotificationConfig;
    slack?: SlackBotNotificationConfig;
}
export interface ConnectorButton {
    text: string;
    data: string;
}
/** What the connector sends: the text, and the buttons when the platform supports them. */
export interface ConnectorMessage {
    text: string;
    buttons?: ConnectorButton[];
}
/** The platform senders. The defaults call the notification dispatcher with the connector's own tokens. */
export interface ConnectorSenders {
    telegram(config: TelegramNotificationConfig, message: ConnectorMessage): Promise<NotificationResult>;
    discord(config: DiscordBotNotificationConfig, message: ConnectorMessage): Promise<NotificationResult>;
    slack(config: SlackBotNotificationConfig, message: ConnectorMessage): Promise<NotificationResult>;
}
export interface RelayConnectorOptions {
    platforms: ConnectorPlatforms;
    /** Holds the connector secret and the inbound buffer; the files are created 0600. */
    stateDir: string;
    /** One-time token for the first enrollment; the agent gets the secret for it once. */
    enrollToken?: string;
    senders?: ConnectorSenders;
}
export interface RelayConnector {
    server: Server;
    buffer: InboundBuffer;
    listen(host: string, port: number): Promise<void>;
    /** Polls the platforms into the buffer until the signal aborts. */
    startSources(signal: AbortSignal, log: (message: string) => void): Promise<void>;
    stop(): Promise<void>;
}
export declare const defaultConnectorSenders: ConnectorSenders;
/** Creates the connector: the HTTP surface, the secret, and the inbound buffer. Nothing listens until listen(). */
export declare function createRelayConnector(options: RelayConnectorOptions): Promise<RelayConnector>;
