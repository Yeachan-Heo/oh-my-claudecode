import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buzzSettings, delay, nip10Parent, nip10Root, runBuzzInbound, sendBuzz } from "../../platforms/buzz.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";
import { getGlobalOmcStatePath } from "../../../utils/paths.js";

const SECRET = "3f0c9d2e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d";
const SELF = "1".repeat(64);
const ALICE = "2".repeat(64);
const HOME_CHANNEL = "chan-home";
const OTHER_CHANNEL = "chan-other";
const DM = "dm-1";

let omcHome = "";
beforeEach(() => {
  // The shared state file lives under OMC_HOME; each test gets its own directory.
  omcHome = mkdtempSync(join(homedir(), "omc-buzz-test-"));
  vi.stubEnv("OMC_HOME", omcHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(omcHome, { recursive: true, force: true });
});

interface FakeBuzz {
  dir: string;
  log: string;
  sent: string;
  path: string;
}

/**
 * A `buzz` executable in a temporary directory. It answers the subcommands the adapter uses from JSON files, records its
 * argv (and whether the key reached its environment) in a log, and stores stdin of `messages send` in a file.
 */
function fakeBuzz(
  options: { users?: unknown; dms?: unknown; messages?: Record<string, unknown>; failGet?: boolean; usersFailures?: number; limitCap?: number; rejectLimitAbove?: number } = {},
): FakeBuzz {
  const dir = mkdtempSync(join(tmpdir(), "omc-buzz-"));
  const log = join(dir, "argv.log");
  const sent = join(dir, "sent.txt");
  const users = join(dir, "users.json");
  const dms = join(dir, "dms.json");
  const usersCount = join(dir, "users-count.txt");
  writeFileSync(users, JSON.stringify(options.users ?? [{ pubkey: SELF, display_name: "omc" }]));
  writeFileSync(dms, JSON.stringify(options.dms ?? []));
  for (const [channel, events] of Object.entries(options.messages ?? {})) {
    writeFileSync(join(dir, `get-${channel}.json`), JSON.stringify(events));
  }
  const script = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
if (process.env.BUZZ_PRIVATE_KEY) appendFileSync(${JSON.stringify(log)}, "key-in-environment\\n");
const [command, subcommand] = args;
if (command === "users" && subcommand === "get") {
  const count = existsSync(${JSON.stringify(usersCount)}) ? Number(readFileSync(${JSON.stringify(usersCount)}, "utf-8")) : 0;
  writeFileSync(${JSON.stringify(usersCount)}, String(count + 1));
  if (count + 1 <= ${options.usersFailures ?? 0}) process.exit(1);
  process.stdout.write(readFileSync(${JSON.stringify(users)}));
} else if (command === "dms" && subcommand === "list") {
  process.stdout.write(readFileSync(${JSON.stringify(dms)}));
} else if (command === "messages" && subcommand === "get") {
  // Like the CLI: --limit is the page size, and a CLI that caps silently returns fewer events than asked for.
  const limit = Number(flag("--limit"));
  // refuse-<channel>.txt holds how many of the next calls to that channel are refused, whatever their limit.
  const refuseFile = ${JSON.stringify(dir)} + "/refuse-" + flag("--channel") + ".txt";
  const pending = existsSync(refuseFile) ? Number(readFileSync(refuseFile, "utf-8")) : 0;
  if (pending > 0) {
    writeFileSync(refuseFile, String(pending - 1));
    process.exit(1);
  }
  if (${options.failGet ?? false} || limit > ${options.rejectLimitAbove ?? Infinity}) process.exit(1);
  const file = ${JSON.stringify(dir)} + "/get-" + flag("--channel") + ".json";
  const events = existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : [];
  process.stdout.write(JSON.stringify(events.slice(0, Math.min(limit, ${options.limitCap ?? Infinity}))));
} else if (command === "messages" && subcommand === "send") {
  writeFileSync(${JSON.stringify(sent)}, readFileSync(0, "utf-8"));
  process.stdout.write('{"accepted":true,"event_id":"sent-1"}');
} else {
  process.exit(2);
}
`;
  const bin = join(dir, "buzz");
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { dir, log, sent, path: dir };
}

function env(fake: FakeBuzz, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${fake.path}:${process.env.PATH ?? ""}`,
    OMC_BUZZ_RELAY_URL: "https://relay.example",
    OMC_BUZZ_PRIVATE_KEY: SECRET,
    OMC_BUZZ_HOME_CHANNEL: HOME_CHANNEL,
    OMC_BUZZ_CHANNELS: OTHER_CHANNEL,
    ...extra,
  };
}

function chatEvent(id: string, pubkey: string, tags: string[][], content = "hello"): Record<string, unknown> {
  return { id, pubkey, kind: 9, created_at: 1_700_000_000, content, tags };
}

const addressedToSelf = [["p", SELF]];

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "Session is idle",
  timestamp: "2026-12-18T00:00:00.000Z",
};

/** Run the inbound loop for a number of sweeps over every watched channel, then stop. */
async function runSweeps(
  fakeEnv: NodeJS.ProcessEnv,
  sweeps: number,
  onMessage: (message: InboundMessage) => void,
  log = (_: string) => {},
  run: typeof runBuzzInbound = runBuzzInbound,
) {
  const settings = buzzSettings(fakeEnv);
  if (!settings) throw new Error("test settings missing");
  const controller = new AbortController();
  let slept = 0;
  await run({
    settings,
    onMessage,
    signal: controller.signal,
    log,
    env: fakeEnv,
    sleep: async () => {
      slept += 1;
      if (slept >= sweeps) controller.abort();
    },
  });
}

/** The adapter module as a separate process sees it: a fresh instance with none of this process's memory. */
async function freshBuzz() {
  vi.resetModules();
  return import("../../platforms/buzz.js");
}

function collect(): { messages: InboundMessage[]; onMessage: (message: InboundMessage) => void } {
  const messages: InboundMessage[] = [];
  return { messages, onMessage: (message) => messages.push(message) };
}

describe("buzz settings and NIP-10 tags", () => {
  it("is off without the relay URL or the private key, and reads the watched channels", () => {
    expect(buzzSettings({ OMC_BUZZ_RELAY_URL: "https://relay.example" })).toBeNull();
    expect(buzzSettings({ OMC_BUZZ_PRIVATE_KEY: SECRET })).toBeNull();
    expect(buzzSettings(env(fakeBuzz(), { OMC_BUZZ_CHANNELS: " a , b " }))).toMatchObject({
      relayUrl: "https://relay.example",
      privateKey: SECRET,
      homeChannel: HOME_CHANNEL,
      channels: ["a", "b"],
    });
  });

  it("reads the root and the direct parent of a reply, and treats a lone reply tag as the root", () => {
    const reply = { tags: [["e", "root-1", "", "root"], ["e", "parent-1", "", "reply"]] };
    expect(nip10Root(reply)).toBe("root-1");
    expect(nip10Parent(reply)).toBe("parent-1");
    const starter = { tags: [["e", "start-1", "", "reply"]] };
    expect(nip10Root(starter)).toBe("start-1");
    expect(nip10Parent(starter)).toBe("start-1");
    expect(nip10Root({ tags: [] })).toBeUndefined();
    expect(nip10Parent({ tags: [] })).toBeUndefined();
  });
});

describe("buzz send", () => {
  it("publishes the message from stdin and returns the event id from the receipt", async () => {
    const fake = fakeBuzz();
    const result = await sendBuzz(payload, env(fake));
    expect(result).toEqual({ platform: "buzz", success: true, messageId: "sent-1" });
    expect(readFileSync(fake.log, "utf-8")).toContain("messages send --channel chan-home --content -");
    expect(readFileSync(fake.sent, "utf-8")).toBe("Session is idle");
  });

  it("never passes the private key in argv or logs it, while the child process gets it in its environment", async () => {
    const fake = fakeBuzz();
    await sendBuzz(payload, env(fake));
    const log = readFileSync(fake.log, "utf-8");
    expect(log).not.toContain(SECRET);
    expect(log).toContain("key-in-environment");
  });

  it("replies under the thread root of an event that the listener delivered in another process", async () => {
    const fake = fakeBuzz({ messages: { [HOME_CHANNEL]: [chatEvent("ev-thread", ALICE, [...addressedToSelf, ["e", "root-9", "", "root"], ["e", "parent-9", "", "reply"]])] } });
    const fakeEnv = env(fake);
    const { messages, onMessage } = collect();
    await runSweeps(fakeEnv, 1, onMessage);
    expect(messages).toHaveLength(1);
    const hook = await freshBuzz();
    await hook.sendBuzz({ ...payload, replyThread: "ev-thread" }, fakeEnv);
    expect(readFileSync(fake.log, "utf-8")).toContain("messages send --channel chan-home --content - --reply-to root-9");
  });

  it("leaves the reply anchor out when it is not an event id of this adapter", async () => {
    const fake = fakeBuzz();
    const result = await sendBuzz({ ...payload, replyThread: "1234567890" }, env(fake));
    expect(result.success).toBe(true);
    const log = readFileSync(fake.log, "utf-8");
    expect(log).toContain("messages send --channel chan-home --content -");
    expect(log).not.toContain("--reply-to");
  });

  it("keeps a sent message a success when its state cannot be written, and sends it only once", async () => {
    const fake = fakeBuzz();
    // A directory where the state file goes makes the state write fail after the relay has accepted the message.
    mkdirSync(getGlobalOmcStatePath("notify", "buzz-state.json"), { recursive: true });
    const warnings: string[] = [];
    const result = await sendBuzz(payload, env(fake), (message) => warnings.push(message));
    expect(result).toEqual({ platform: "buzz", success: true, messageId: "sent-1" });
    expect(readFileSync(fake.log, "utf-8").split("\n").filter((line) => line.startsWith("messages send"))).toHaveLength(1);
    expect(warnings.filter((message) => message.startsWith("WARN: buzz could not save the sent event id"))).toHaveLength(1);
  });

  it("creates the state directory owner-only before the first state write", async () => {
    const fake = fakeBuzz();
    await sendBuzz(payload, env(fake));
    expect(statSync(getGlobalOmcStatePath("notify")).mode & 0o777).toBe(0o700);
  });

  it("reports an error without a home channel, and when the CLI cannot start", async () => {
    const fake = fakeBuzz();
    const noHome = await sendBuzz(payload, env(fake, { OMC_BUZZ_HOME_CHANNEL: "" }));
    expect(noHome.success).toBe(false);
    const missing = await sendBuzz(payload, { ...env(fake), PATH: "/nonexistent-buzz-dir" });
    expect(missing.success).toBe(false);
    expect(missing.error).not.toContain(SECRET);
  });
});

describe("buzz send with a CLI that exits without reading its input", () => {
  it("reports a failed send instead of an unhandled pipe error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-buzz-exit-"));
    const path = join(dir, "buzz");
    writeFileSync(path, "#!/bin/sh\nexit 3\n");
    chmodSync(path, 0o755);
    const result = await sendBuzz(
      { ...payload, message: "x".repeat(1024 * 1024) },
      { ...env(fakeBuzz()), PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` },
    );
    expect(result.success).toBe(false);
  });
});

describe("buzz inbound", () => {
  it("delivers a channel message that addresses this identity by p-tag, with the sender and ids", async () => {
    const fake = fakeBuzz({ messages: { [HOME_CHANNEL]: [chatEvent("ev-1", ALICE, addressedToSelf, "run the tests")] } });
    const { messages, onMessage } = collect();
    await runSweeps(env(fake), 1, onMessage);
    expect(messages).toEqual([
      expect.objectContaining({
        platform: "buzz",
        chat: HOME_CHANNEL,
        senderId: ALICE,
        sender: ALICE,
        messageId: "ev-1",
        text: "run the tests",
        thread: undefined,
        replyTo: undefined,
      }),
    ]);
  });

  it("drops a channel message that does not address this identity, and the identity's own messages", async () => {
    const fake = fakeBuzz({
      messages: {
        [HOME_CHANNEL]: [chatEvent("ev-plain", ALICE, []), chatEvent("ev-own", SELF, addressedToSelf)],
      },
    });
    const { messages, onMessage } = collect();
    await runSweeps(env(fake), 1, onMessage);
    expect(messages).toHaveLength(0);
  });

  it("delivers every direct message, without an address", async () => {
    const fake = fakeBuzz({ dms: [{ dm_id: DM }], messages: { [DM]: [chatEvent("ev-dm", ALICE, [], "hi there")] } });
    const { messages, onMessage } = collect();
    await runSweeps(env(fake), 1, onMessage);
    expect(messages).toEqual([expect.objectContaining({ chat: DM, messageId: "ev-dm", text: "hi there" })]);
  });

  it("delivers an event once across sweeps, by event id", async () => {
    const fake = fakeBuzz({ messages: { [HOME_CHANNEL]: [chatEvent("ev-repeat", ALICE, addressedToSelf)] } });
    const { messages, onMessage } = collect();
    await runSweeps(env(fake), 3, onMessage);
    expect(messages.filter((message) => message.messageId === "ev-repeat")).toHaveLength(1);
  });

  it("delivers a reply to a message the adapter sent, with the replied-to id", async () => {
    const fake = fakeBuzz({ messages: { [HOME_CHANNEL]: [chatEvent("ev-answer", ALICE, [["e", "sent-1", "", "reply"]], "yes")] } });
    const fakeEnv = env(fake);
    await sendBuzz(payload, fakeEnv);
    const { messages, onMessage } = collect();
    await runSweeps(fakeEnv, 1, onMessage);
    expect(messages).toEqual([expect.objectContaining({ messageId: "ev-answer", replyTo: "sent-1", text: "yes" })]);
  });

  it("delivers a reply to a notification that another process sent", async () => {
    const fake = fakeBuzz({ messages: { [HOME_CHANNEL]: [chatEvent("ev-answer-2", ALICE, [["e", "sent-1", "", "reply"]], "yes")] } });
    const fakeEnv = env(fake);
    await sendBuzz(payload, fakeEnv);
    const listener = await freshBuzz();
    const { messages, onMessage } = collect();
    await runSweeps(fakeEnv, 1, onMessage, undefined, listener.runBuzzInbound);
    expect(messages).toEqual([expect.objectContaining({ messageId: "ev-answer-2", replyTo: "sent-1", text: "yes" })]);
  });

  it("logs a failed poll and keeps running without delivering anything", async () => {
    const fake = fakeBuzz({ failGet: true });
    const logs: string[] = [];
    const { messages, onMessage } = collect();
    await runSweeps(env(fake), 1, onMessage, (line) => logs.push(line));
    expect(messages).toHaveLength(0);
    expect(logs.some((line) => line.startsWith("WARN: buzz messages get failed"))).toBe(true);
  });
});

describe("buzz listener resilience", () => {
  it("keeps trying the identity lookup until the relay answers", async () => {
    const fake = fakeBuzz({
      usersFailures: 2,
      messages: { [HOME_CHANNEL]: [chatEvent("ev-late", ALICE, addressedToSelf, "after the outage")] },
    });
    const logs: string[] = [];
    const { messages, onMessage } = collect();
    // Three pauses: one after each failed lookup, then one after the first sweep, which ends the run.
    await runSweeps(env(fake), 3, onMessage, (line) => logs.push(line));
    expect(logs.filter((line) => line.startsWith("WARN: buzz identity lookup failed"))).toHaveLength(2);
    expect(messages).toEqual([expect.objectContaining({ messageId: "ev-late" })]);
  });

  it("does not let a sender's future timestamp move the cursor past later messages", async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const fake = fakeBuzz({
      messages: { [HOME_CHANNEL]: [{ ...chatEvent("ev-future", ALICE, addressedToSelf), created_at: future }] },
    });
    await runSweeps(env(fake), 2, () => {});
    const sinces = readFileSync(fake.log, "utf-8")
      .split("\n")
      .filter((line) => line.includes("messages get --channel chan-home"))
      .map((line) => Number(/--since (\d+)/.exec(line)?.[1]));
    expect(sinces).toHaveLength(2);
    const now = Math.floor(Date.now() / 1000);
    expect(sinces[1]).toBeLessThanOrEqual(now);
    expect(sinces[1]).toBeGreaterThanOrEqual(now - 300);
  });

  it("never asks for messages from before the daemon started, also before any cursor is stored", async () => {
    const before = Math.floor(Date.now() / 1000);
    const fake = fakeBuzz({
      messages: { [HOME_CHANNEL]: [chatEvent("ev-first", ALICE, addressedToSelf)] },
    });
    await runSweeps(env(fake), 2, () => {});
    const sinces = readFileSync(fake.log, "utf-8")
      .split("\n")
      .filter((line) => line.includes("messages get --channel chan-home"))
      .map((line) => Number(/--since (\d+)/.exec(line)?.[1]));
    expect(sinces).toHaveLength(2);
    expect(sinces.every((since) => since >= before)).toBe(true);
  });

  it("removes the abort listener once a wait is over", async () => {
    const controller = new AbortController();
    for (let i = 0; i < 5; i += 1) await delay(1, controller.signal);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

describe("buzz restart", () => {
  it("delivers a message sent while the listener was down once, and does not repeat what the last run delivered", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const before = { ...chatEvent("ev-before", ALICE, addressedToSelf, "before the restart"), created_at: nowSec };
    // Stamped 30 s ago: sent while the listener was down, and before the restarted listener starts.
    const duringStamp = nowSec - 30;
    const during = { ...chatEvent("ev-during", ALICE, addressedToSelf, "sent during the restart"), created_at: duringStamp };
    const fake = fakeBuzz({ messages: { [HOME_CHANNEL]: [before] } });
    const fakeEnv = env(fake);

    const first = collect();
    await runSweeps(fakeEnv, 1, first.onMessage);
    expect(first.messages.map((message) => message.messageId)).toEqual(["ev-before"]);

    // The relay now holds the earlier message and the one sent during the restart; the next run reads both.
    writeFileSync(join(fake.dir, `get-${HOME_CHANNEL}.json`), JSON.stringify([before, during]));
    const second = collect();
    const restarted = await freshBuzz();
    await runSweeps(fakeEnv, 1, second.onMessage, undefined, restarted.runBuzzInbound);
    expect(second.messages.map((message) => message.messageId)).toEqual(["ev-during"]);

    const third = collect();
    const again = await freshBuzz();
    await runSweeps(fakeEnv, 1, third.onMessage, undefined, again.runBuzzInbound);
    expect(third.messages).toEqual([]);

    const sinces = readFileSync(fake.log, "utf-8")
      .split("\n")
      .filter((line) => line.includes("messages get --channel chan-home"))
      .map((line) => Number(/--since (\d+)/.exec(line)?.[1]));
    expect(sinces).toHaveLength(3);
    // The restarted run reaches back past the stored cursor's overlap, so the message sent during the restart is in its window.
    expect(sinces[1]).toBeLessThanOrEqual(duringStamp);
  });
});

describe("buzz backlog after a restart", () => {
  /** Events addressed to this identity, all stamped 30 s ago: sent while the listener was down, inside the resume window. */
  function backlog(count: number): Record<string, unknown>[] {
    const stamp = Math.floor(Date.now() / 1000) - 30;
    return Array.from({ length: count }, (_, i) => ({
      ...chatEvent(`backlog-${i}`, ALICE, addressedToSelf, `message ${i}`),
      created_at: stamp,
    }));
  }

  /** The --limit of each `messages get` call on the home channel, in the order the CLI was called. */
  function homeLimits(fake: FakeBuzz): number[] {
    return readFileSync(fake.log, "utf-8")
      .split("\n")
      .filter((line) => line.includes("messages get --channel chan-home"))
      .map((line) => Number(/--limit (\d+)/.exec(line)?.[1]));
  }

  it("fetches a backlog longer than the live limit of 50 in one resume call, and delivers all of it", async () => {
    const fake = fakeBuzz();
    const fakeEnv = env(fake);
    await runSweeps(fakeEnv, 1, () => {});
    writeFileSync(join(fake.dir, `get-${HOME_CHANNEL}.json`), JSON.stringify(backlog(120)));

    const logs: string[] = [];
    const resumed = collect();
    const restarted = await freshBuzz();
    await runSweeps(fakeEnv, 1, resumed.onMessage, (message) => logs.push(message), restarted.runBuzzInbound);

    expect(resumed.messages).toHaveLength(120);
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home returned 120 events"))).toHaveLength(1);
    expect(homeLimits(fake)).toEqual([50, 500]);
  });

  /** Makes the next `count` `messages get` calls on the home channel fail, whatever their limit. */
  function refuseNextReads(fake: FakeBuzz, count: number): void {
    writeFileSync(join(fake.dir, `refuse-${HOME_CHANNEL}.txt`), String(count));
  }

  it("retries a refused resume on the next sweep with the resume limit, and delivers the whole backlog", async () => {
    const fake = fakeBuzz();
    const fakeEnv = env(fake);
    await runSweeps(fakeEnv, 1, () => {});
    writeFileSync(join(fake.dir, `get-${HOME_CHANNEL}.json`), JSON.stringify(backlog(120)));
    refuseNextReads(fake, 1);

    const logs: string[] = [];
    const resumed = collect();
    const restarted = await freshBuzz();
    await runSweeps(fakeEnv, 2, resumed.onMessage, (message) => logs.push(message), restarted.runBuzzInbound);

    // The first run reads with 50; the resume with 500 is refused once, and the next sweep reads with 500 again.
    expect(homeLimits(fake)).toEqual([50, 500, 500]);
    expect(resumed.messages).toHaveLength(120);
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home failed"))).toHaveLength(1);
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home returned 120 events"))).toHaveLength(1);
  }, 30_000);

  it("reads with the live limit after three resumes refused in a row, and resumes again when that read is refused too", async () => {
    const fake = fakeBuzz({ rejectLimitAbove: 50 });
    const fakeEnv = env(fake);
    await runSweeps(fakeEnv, 1, () => {});
    writeFileSync(join(fake.dir, `get-${HOME_CHANNEL}.json`), JSON.stringify(backlog(120)));

    const logs: string[] = [];
    const resumed = collect();
    const restarted = await freshBuzz();
    await runSweeps(fakeEnv, 4, resumed.onMessage, (message) => logs.push(message), restarted.runBuzzInbound);

    // The first run reads with 50. The resume with 500 is refused three times, then the read with 50 succeeds.
    expect(homeLimits(fake)).toEqual([50, 500, 500, 500, 50]);
    expect(resumed.messages.map((message) => message.messageId)).toEqual(backlog(120).slice(0, 50).map((event) => event.id));
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home failed"))).toHaveLength(3);
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home refused 3 times"))).toHaveLength(1);
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home returned 50 events"))).toHaveLength(1);
  }, 30_000);

  it("keeps resuming the channel when the read with the live limit is refused too", async () => {
    const fake = fakeBuzz();
    const fakeEnv = env(fake);
    await runSweeps(fakeEnv, 1, () => {});
    writeFileSync(join(fake.dir, `get-${HOME_CHANNEL}.json`), JSON.stringify(backlog(120)));
    // Refused: three reads with 500, then the first read with 50.
    refuseNextReads(fake, 4);

    const logs: string[] = [];
    const resumed = collect();
    const restarted = await freshBuzz();
    await runSweeps(fakeEnv, 5, resumed.onMessage, (message) => logs.push(message), restarted.runBuzzInbound);

    expect(homeLimits(fake)).toEqual([50, 500, 500, 500, 50, 50]);
    expect(resumed.messages.map((message) => message.messageId)).toEqual(backlog(120).slice(0, 50).map((event) => event.id));
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home failed"))).toHaveLength(4);
    // The read with 50 is logged on each sweep it is used: after three refusals, and again after the fourth.
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home refused"))).toHaveLength(2);
    // Every read of the restarted run reaches back from the stored cursor, so the channel was still in its resume.
    const sinces = readFileSync(fake.log, "utf-8")
      .split("\n")
      .filter((line) => line.includes("messages get --channel chan-home"))
      .map((line) => Number(/--since (\d+)/.exec(line)?.[1]))
      .slice(1);
    expect(sinces).toHaveLength(5);
    expect(new Set(sinces).size).toBe(1);
  }, 30_000);

  it("warns when the CLI returns fewer events than the resume limit but at least the live limit, since the backlog may be cut", async () => {
    const fake = fakeBuzz({ limitCap: 100 });
    const fakeEnv = env(fake);
    await runSweeps(fakeEnv, 1, () => {});
    writeFileSync(join(fake.dir, `get-${HOME_CHANNEL}.json`), JSON.stringify(backlog(120)));

    const logs: string[] = [];
    const resumed = collect();
    const restarted = await freshBuzz();
    await runSweeps(fakeEnv, 1, resumed.onMessage, (message) => logs.push(message), restarted.runBuzzInbound);

    expect(resumed.messages).toHaveLength(100);
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home returned 100 events"))).toHaveLength(1);
    expect(homeLimits(fake)).toEqual([50, 500]);
  });

  it("logs a WARN when the resume returns as many events as its limit, because the rest of the backlog is not fetched", async () => {
    const fake = fakeBuzz();
    const fakeEnv = env(fake);
    await runSweeps(fakeEnv, 1, () => {});
    writeFileSync(join(fake.dir, `get-${HOME_CHANNEL}.json`), JSON.stringify(backlog(500)));

    const logs: string[] = [];
    const resumed = collect();
    const restarted = await freshBuzz();
    await runSweeps(fakeEnv, 1, resumed.onMessage, (message) => logs.push(message), restarted.runBuzzInbound);

    expect(resumed.messages).toHaveLength(500);
    expect(logs.filter((message) => message.startsWith("WARN: buzz resume of chan-home returned 500 events"))).toHaveLength(1);
    expect(homeLimits(fake)).toEqual([50, 500]);
  }, 30_000);
});

describe("buzz registration", () => {
  it("is a built-in adapter whose switch is OMC_BUZZ", () => {
    expect(platformAdapter("buzz")?.id).toBe("buzz");
    expect(isAdapterActivated("buzz", { OMC_BUZZ: "1" })).toBe(true);
    expect(isAdapterActivated("buzz", { OMC_BUZZ: "0" })).toBe(false);
  });
});
