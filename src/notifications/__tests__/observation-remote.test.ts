/**
 * Remote observation capture (OMC_OBS_REMOTE=1): a captured event is queued as a
 * kind "observation" delivery and, once the relay is up, stored by the relay
 * exactly once even when the same delivery is sent again.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainOutbox, outboxRoot, queueObservation } from "../outbox.js";
import { createRelayServer } from "../../relay/server.js";

const SECRET = "s3";

const event = {
  session: "s1",
  ts: 1_700_000_000_000,
  tool: "Bash",
  paths: null,
  command: "npm test",
  exit_code: 0,
  result_tail: "ok",
};

/** A loopback port that nothing listens on now. */
async function reservePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function queuedFiles(): string[] {
  const root = outboxRoot();
  return existsSync(root) ? readdirSync(root).filter((name) => name.endsWith(".json")) : [];
}

describe("remote observation capture", () => {
  let home: string;
  let previousHome: string | undefined;
  let relay: Server | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omc-obs-remote-"));
    previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = home;
    // The drain resolves the signing secret from the process environment.
    process.env.OMC_TEST_RELAY_SECRET = SECRET;
  });

  afterEach(async () => {
    if (relay) {
      relay.closeAllConnections();
      await new Promise<void>((resolve) => relay?.close(() => resolve()));
      relay = undefined;
    }
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    delete process.env.OMC_TEST_RELAY_SECRET;
    rmSync(home, { recursive: true, force: true });
  });

  it("queues the event as kind observation while the relay is down, then stores it once", async () => {
    const port = await reservePort();
    const env = {
      OMC_OBS_REMOTE: "1",
      OMC_OBS_REMOTE_URL: `http://127.0.0.1:${port}/ingest`,
      OMC_OBS_REMOTE_SECRET_ENV: "OMC_TEST_RELAY_SECRET",
      OMC_TEST_RELAY_SECRET: SECRET,
    };

    expect(queueObservation(event, env)).toBe(true);
    const [file] = queuedFiles();
    expect(queuedFiles()).toHaveLength(1);
    const queued = JSON.parse(readFileSync(join(outboxRoot(), file), "utf8"));
    expect(queued.kind).toBe("observation");

    const stored: unknown[] = [];
    relay = createRelayServer({ secret: SECRET, storeObservation: (stored_event) => stored.push(stored_event) });
    await new Promise<void>((resolve) => relay?.listen(port, "127.0.0.1", () => resolve()));

    const saved = readFileSync(join(outboxRoot(), file), "utf8");
    const report = await drainOutbox();
    expect(report).toMatchObject({ sent: 1, pending: 0 });
    expect(stored).toEqual([event]);

    // The same delivery sent again is acknowledged as a duplicate and not stored twice.
    writeFileSync(join(outboxRoot(), file), saved);
    await drainOutbox();
    expect(stored).toHaveLength(1);
    expect(queuedFiles()).toHaveLength(0);
  });

  it("queues nothing when the switch is off or the URL is not loopback http or https", () => {
    const secretEnv = { OMC_TEST_RELAY_SECRET: SECRET };
    expect(queueObservation(event, { ...secretEnv, OMC_OBS_REMOTE: "0" })).toBe(false);
    expect(
      queueObservation(event, {
        ...secretEnv,
        OMC_OBS_REMOTE: "1",
        OMC_OBS_REMOTE_URL: "http://10.0.0.5/ingest",
        OMC_OBS_REMOTE_SECRET_ENV: "OMC_TEST_RELAY_SECRET",
      }),
    ).toBe(false);
    expect(existsSync(outboxRoot())).toBe(false);
  });
});
