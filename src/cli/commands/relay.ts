/**
 * `omc relay` commands: serve the signed receiver, show the outbox counts, and
 * send the queued deliveries now. Each function returns its exit code; the CLI
 * sets process.exitCode from it.
 */
import { Command } from "commander";
import { integerOption } from "../utils/integer-option.js";
import { isOffRecordEgress } from "../../../scripts/lib/off-record-gate.mjs";
import { drainOutbox, outboxStatus } from "../../notifications/outbox.js";
import { createRelayServer, RELAY_DEFAULT_PORT } from "../../relay/server.js";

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
  console.log(JSON.stringify(outboxStatus(), null, 2));
  return 0;
}

export async function relayFlushCommand(): Promise<number> {
  // The refusal of `omc notify send`: an off-record session sends nothing, its queue included.
  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    console.error("omc relay flush is off: this session is off-record (omc: off-record), so nothing is sent.");
    return 2;
  }
  console.log(JSON.stringify(await drainOutbox(), null, 2));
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
    .action(async () => {
      process.exitCode = await relayFlushCommand();
    });

  return relay;
}
