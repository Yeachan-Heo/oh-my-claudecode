/**
 * `omc relay` commands: serve the signed receiver, show the outbox counts, and
 * send the queued deliveries now. Each function returns its exit code; the CLI
 * sets process.exitCode from it.
 */
import { Command, Option } from "commander";
import { readFileSync, statSync } from "node:fs";
import { integerOption } from "../utils/integer-option.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { isOffRecordEgress } from "../../../scripts/lib/off-record-gate.mjs";
import { drainOutbox, outboxStatus } from "../../notifications/outbox.js";
import { chatOutboxEnabled, chatQueueStatus, runChatOutbox } from "../../notifications/chat-outbox.js";
import { createRelayServer, RELAY_DEFAULT_PORT } from "../../relay/server.js";
import { connectorSecretFile, createRelayConnector, type ConnectorPlatforms } from "../../relay/connector.js";
import { enrollRelay } from "../../relay/enroll.js";
import { readRelaySecret, relaySecretFile } from "../../relay/secret-file.js";

export interface RelayServeOptions {
  host?: string;
  port?: number;
  secretEnv?: string;
}

/**
 * Serves until SIGINT or SIGTERM. Refuses to start without the secret named by
 * secretEnv, for any host: a receiver with no secret cannot verify a delivery.
 */
export async function relayServeCommand(
  options: RelayServeOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (options.secretEnv === undefined || options.secretEnv === "") {
    console.error("relay serve: --secret-env is required; the receiver does not start without a secret");
    return 1;
  }
  const secret = env[options.secretEnv];
  if (secret === undefined || secret.trim() === "") {
    console.error(`relay serve: the variable named by --secret-env (${options.secretEnv}) is not set`);
    return 1;
  }

  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? RELAY_DEFAULT_PORT;
  const server = createRelayServer({ secret });
  return new Promise<number>((resolve) => {
    server.once("error", (error: Error) => {
      console.error(`relay serve: ${error.message}`);
      resolve(1);
    });
    server.listen(port, host, () => {
      console.log(`relay serve: listening on ${host}:${port}`);
      const stop = (): void => {
        server.closeAllConnections();
        server.close(() => resolve(0));
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  });
}

export function relayStatusCommand(): number {
  const status = outboxStatus();
  // The chat queue shows only with OMC_NOTIFY_OUTBOX=1, so the output without it is unchanged.
  console.log(JSON.stringify(chatOutboxEnabled() ? { ...status, chat: chatQueueStatus() } : status, null, 2));
  return 0;
}

export async function relayFlushCommand(): Promise<number> {
  // The refusal of `omc notify send`: an off-record session sends nothing, its queue included.
  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    console.error("omc relay flush is off: this session is off-record (omc: off-record), so nothing is sent.");
    return 2;
  }
  const report = await drainOutbox();
  const chat = chatOutboxEnabled() ? await runChatOutbox({ once: true }) : undefined;
  console.log(JSON.stringify(chat === undefined ? report : { ...report, chat }, null, 2));
  return 0;
}

/** The hidden `relay flush --chat-worker`: runs the chat queue worker until its queue is empty. */
export async function relayChatWorkerCommand(): Promise<number> {
  await runChatOutbox();
  return 0;
}

export interface RelayEnrollOptions {
  url: string;
  token: string;
  secretFile?: string;
}

/** Trades the connector's one-time token for the secret and stores it in the 0600 secret file. */
export async function relayEnrollCommand(options: RelayEnrollOptions): Promise<number> {
  try {
    const result = await enrollRelay({
      url: options.url,
      token: options.token,
      secretFile: options.secretFile ?? relaySecretFile(),
    });
    if (!result.enrolled) {
      console.error(`relay enroll: refused by the connector (HTTP ${result.status})`);
      return 1;
    }
    console.log("relay enroll: the secret is stored in the 0600 relay secret file");
    return 0;
  } catch (error) {
    console.error(`relay enroll: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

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
export function readConnectorPlatforms(file: string): ConnectorPlatforms {
  // Windows does not report owner-only modes, so the bits say nothing about who can read the file there.
  const mode = statSync(file).mode & 0o777;
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    throw new Error(`${file} must be readable only by its owner (mode 0600)`);
  }
  const raw = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
  const telegram = raw.telegram as ConnectorPlatforms["telegram"];
  return {
    // A chat id written without quotes is a JSON number; the reply filters compare text, so it is read as text.
    telegram: telegram && typeof telegram.chatId === "number" ? { ...telegram, chatId: String(telegram.chatId) } : telegram,
    discord: raw["discord-bot"] as ConnectorPlatforms["discord"],
    slack: raw["slack-bot"] as ConnectorPlatforms["slack"],
  };
}

/** Serves until SIGINT or SIGTERM, and polls the platforms into the connector buffer while it runs. */
export async function connectorServeCommand(options: ConnectorServeOptions, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let platforms: ConnectorPlatforms;
  try {
    platforms = readConnectorPlatforms(options.config);
  } catch (error) {
    console.error(`relay connector serve: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const stateDir = options.stateDir ?? getGlobalOmcStatePath("relay-connector");
  // The one-time token is needed only until the connector holds its secret; a restart after enrollment does not carry it.
  let enrollToken: string | undefined;
  if (readRelaySecret(connectorSecretFile(stateDir)) === undefined) {
    // Without a secret or a token every route refuses, and only a restart could change that.
    if (!options.enrollTokenEnv) {
      console.error("relay connector serve: no secret is stored yet; pass --enroll-token-env so that an agent can enroll");
      return 1;
    }
    enrollToken = env[options.enrollTokenEnv];
    if (enrollToken === undefined || enrollToken.trim() === "") {
      console.error(`relay connector serve: ${options.enrollTokenEnv} is unset or blank; put the one-time enrollment token in it`);
      return 1;
    }
  }
  const connector = await createRelayConnector({
    platforms,
    stateDir,
    enrollToken,
  });
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? RELAY_DEFAULT_PORT;
  try {
    await connector.listen(host, port);
  } catch (error) {
    console.error(`relay connector serve: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
    connector.server.closeAllConnections();
    connector.server.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(`relay connector serve: listening on ${host}:${port}`);
  await connector.startSources(controller.signal, (message) => console.error(message));
  return 0;
}

export function relayCommand(): Command {
  const relay = new Command("relay");
  relay.description("Signed webhook relay: serve deliveries, show the outbox, flush it");

  relay
    .command("serve")
    .description("Accept signed deliveries on POST /ingest; the secret is read from the variable named by --secret-env")
    .option("--host <addr>", "address to bind", "127.0.0.1")
    .option("--port <n>", "port to bind", integerOption(0, 65535), RELAY_DEFAULT_PORT)
    .option("--secret-env <name>", "name of the environment variable that holds the shared secret")
    .action(async (options: RelayServeOptions) => {
      process.exitCode = await relayServeCommand(options);
    });

  relay
    .command("status")
    .description("Show the counts of queued, corrupt and expired deliveries")
    .action(() => {
      process.exitCode = relayStatusCommand();
    });

  relay
    .command("flush")
    .description("Send the queued deliveries now")
    .addOption(new Option("--chat-worker", "Run the chat queue worker (started by OMC, not by hand)").hideHelp())
    .action(async (options: { chatWorker?: boolean }) => {
      process.exitCode = options.chatWorker ? await relayChatWorkerCommand() : await relayFlushCommand();
    });

  relay
    .command("enroll")
    .description("Exchange the connector's one-time token for the secret, stored in the 0600 relay secret file")
    .requiredOption("--url <url>", "connector base URL (https, or http on loopback)")
    .requiredOption("--token <token>", "the one-time token the connector was started with")
    .action(async (options: { url: string; token: string }) => {
      process.exitCode = await relayEnrollCommand(options);
    });

  const connector = relay.command("connector").description("Run the connector on the machine that holds the platform tokens");
  connector
    .command("serve")
    .description("Serve the relay API and poll the platforms; platform tokens are read from the 0600 config file")
    .requiredOption("--config <file>", "0600 JSON file with telegram, discord-bot and slack-bot configs")
    .option("--host <addr>", "address to bind", "127.0.0.1")
    .option("--port <n>", "port to bind", integerOption(0, 65535), RELAY_DEFAULT_PORT)
    .option("--state-dir <dir>", "directory for the connector secret and buffer")
    .option("--enroll-token-env <name>", "name of the environment variable that holds the one-time enrollment token")
    .action(async (options: ConnectorServeOptions) => {
      process.exitCode = await connectorServeCommand(options);
    });

  return relay;
}
