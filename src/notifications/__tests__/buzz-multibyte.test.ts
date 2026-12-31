import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: spawnMock,
}));

import { runBuzzInbound, type BuzzSettings } from "../platforms/buzz.js";

const SELF = "a".repeat(64);
const OTHER = "b".repeat(64);
const HOME_CHANNEL = "chan-home";
/** Multi-byte characters: 2-byte (Polish letters), 3-byte (CJK, check mark) and 4-byte (emoji) sequences. */
const TEXT = "Zażółć gęślą jaźń ✓ 日本語 🙂 koniec";

const SETTINGS: BuzzSettings = {
  relayUrl: "wss://relay.example",
  privateKey: "c".repeat(64),
  homeChannel: HOME_CHANNEL,
  channels: [],
};

/** The stdout of the fake CLI for one call: a profile, an empty DM list, or the messages get reply that carries TEXT. */
function output(args: string[]): Buffer {
  if (args[0] === "users") return Buffer.from(JSON.stringify([{ pubkey: SELF }]));
  if (args[0] === "dms") return Buffer.from("[]");
  const event = { id: "e1", kind: 9, pubkey: OTHER, content: TEXT, created_at: Math.floor(Date.now() / 1000), tags: [["p", SELF]] };
  return Buffer.from(JSON.stringify([event]));
}

/** Each fake CLI call writes its stdout one byte at a time, so every multi-byte character is cut across chunks. */
function installCli(): void {
  spawnMock.mockImplementation((_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    const ended = Promise.all([once(child.stdout, "end"), once(child.stderr, "end")]);
    void ended.then(() => child.emit("close", 0));
    const bytes = output(args);
    setImmediate(() => {
      for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
      child.stdout.end();
      child.stderr.end();
    });
    return child;
  });
}

describe("Buzz CLI output with multi-byte characters", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omc-buzz-multibyte-"));
    previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    spawnMock.mockReset();
    rmSync(home, { recursive: true, force: true });
  });

  it("delivers a message whose multi-byte characters are split across stdout chunks without corruption", async () => {
    installCli();
    const received: string[] = [];
    const controller = new AbortController();

    await runBuzzInbound({
      settings: SETTINGS,
      onMessage: (message) => {
        received.push(message.text);
      },
      signal: controller.signal,
      log: () => {},
      env: {},
      // The first sweep is the only one: aborting at the pause after it ends the loop.
      sleep: async () => controller.abort(),
    });

    expect(received).toEqual([TEXT]);
  });
});
