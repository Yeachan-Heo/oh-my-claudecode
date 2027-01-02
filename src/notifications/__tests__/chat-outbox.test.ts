/**
 * Chat outbox (src/notifications/chat-outbox.ts): the queue of alerts and replies that a chat did not accept, and its worker.
 * Each test runs under a temporary OMC_HOME and CLAUDE_CONFIG_DIR. fetch is a fake, and the clock and the sleep are injected,
 * so a wait of seconds takes no real time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chatOutboxEnabled,
  chatQueueStatus,
  dropQueuedChats,
  enqueueChat,
  hasQueuedReplies,
  queueFailedChats,
  runChatOutbox,
  type ChatEnqueueInput,
  type ChatEntry,
} from "../chat-outbox.js";
import { outboxRoot } from "../outbox.js";
import type { NotificationConfig, NotificationPayload, NotificationResult } from "../types.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Older than the 10-minute late threshold of an alert. */
const LATE_MS = 11 * 60 * 1000;
/** The note an alert gets when it is sent late; the text before its clock time. */
const LATE_NOTE = "Delayed message";

const secretStore = vi.hoisted(() => ({ current: null as null | { literals: string[]; notice: string; withheld: string } }));
vi.mock("../../../scripts/lib/secret-literals.mjs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    loadSecretLiterals: (...args: unknown[]) =>
      secretStore.current ?? (actual.loadSecretLiterals as (...rest: unknown[]) => unknown)(...args),
  };
});

// While `current` is set, every atomic write of the queue fails the way a full disk does; `only` fails the writes of one file.
const failWrites = vi.hoisted(() => ({ current: false, only: undefined as string | undefined }));
vi.mock("../../lib/atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: unknown[]) => {
      if (failWrites.current || args[0] === failWrites.only) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return (actual.atomicWriteFileSync as (...rest: unknown[]) => unknown)(...args);
    },
  };
});

// The worker's log lines are captured here: the real reply listener log lives in the user's state directory.
const logs = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../reply-listener.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    logReplyListener: (line: string) => {
      logs.lines.push(line);
    },
  };
});

interface Call {
  url: string;
  auth: string | undefined;
  body: string;
  /** The fake clock when the request was made. */
  at: number;
}

type Responder = (call: Call, index: number) => Response | Promise<Response>;

let home: string;
let configDir: string;
let chatDir: string;
let clock: number;
let calls: Call[];
let sleeps: number[];
let respond: Responder;
let restoreEnv: () => void;

const ok = (body = "{}"): Response => new Response(body, { status: 200 });
const status = (code: number, body = "{}"): Response => new Response(body, { status: code });
const iso = (ms: number): string => new Date(ms).toISOString();
const isOwned = (key: string): boolean => key.startsWith("OMC_") || key === "CLAUDE_CONFIG_DIR";

/** Removes the OMC_* variables and CLAUDE_CONFIG_DIR, so the config and the switches are the test's own. Returns the restore. */
function isolateEnv(): () => void {
  const saved = Object.entries(process.env).filter(([key]) => isOwned(key));
  for (const [key] of saved) delete process.env[key];
  return () => {
    for (const key of Object.keys(process.env)) if (isOwned(key)) delete process.env[key];
    for (const [key, value] of saved) process.env[key] = value;
  };
}

/** The file of the notifications config, which the chat sender reads on every send. */
function writeConfig(notifications: Record<string, unknown>, profiles?: Record<string, unknown>): void {
  const raw: Record<string, unknown> = { notifications: { enabled: true, ...notifications } };
  if (profiles !== undefined) raw.notificationProfiles = profiles;
  writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify(raw));
}

const discordBot = (channelId: string, botToken?: string) => ({ enabled: true, channelId, botToken });

function queueFiles(dir = chatDir): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

function lockFiles(): string[] {
  return existsSync(chatDir) ? readdirSync(chatDir).filter((name) => name.endsWith(".lock")) : [];
}

function queueText(): string {
  return queueFiles()
    .map((name) => readFileSync(join(chatDir, name), "utf8"))
    .join("\n");
}

function readEntry(dir: string, name: string): ChatEntry {
  return JSON.parse(readFileSync(join(dir, name), "utf8")) as ChatEntry;
}

/** The worker, with the injected clock; a sleep moves the clock forward. */
function run(options: { once?: boolean } = {}) {
  return runChatOutbox({
    ...options,
    now: () => clock,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
}

/** Queues an alert for a chat target, as a failed send does. */
function queue(target: string, parts: string[], extra: Partial<ChatEnqueueInput> = {}): boolean {
  return enqueueChat(
    {
      purpose: "alert",
      platform: "discord-bot",
      target,
      event: "ask-user-question",
      ownerSessionId: "s1",
      sessionIds: ["s1"],
      parts,
      ...extra,
    },
    { now: () => clock },
  );
}

function queueReply(target: string, parts: string[], extra: Partial<ChatEnqueueInput> = {}): boolean {
  return queue(target, parts, { purpose: "reply", event: "session-stop", ...extra });
}

/** Writes an entry file as it is, for states the queue API does not produce (old entries, other versions). */
function writeEntry(fields: Partial<ChatEntry> & { id: string }): void {
  const now = iso(clock);
  const entry: ChatEntry = {
    v: 1,
    purpose: "reply",
    platform: "discord-bot",
    target: "chan-9",
    event: "session-stop",
    ownerSessionId: "s1",
    sessionIds: ["s1"],
    queuedAt: now,
    dueAt: now,
    attempts: 0,
    unknownTries: 0,
    parts: ["text"],
    ...fields,
  };
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(join(chatDir, `${entry.id}.json`), `${JSON.stringify(entry)}\n`);
}

/** Marks the first queued entry as in flight, the state a worker leaves when it dies during a request. */
function markInFlight(name: string): void {
  const file = join(chatDir, name);
  const entry = JSON.parse(readFileSync(file, "utf8")) as ChatEntry;
  entry.inFlight = true;
  writeFileSync(file, `${JSON.stringify(entry)}\n`);
}

/** The target of a webhook: the first 16 hex characters of sha256 of its URL. */
const webhookTarget = (url: string): string => createHash("sha256").update(url).digest("hex").slice(0, 16);

beforeEach(() => {
  restoreEnv = isolateEnv();
  home = mkdtempSync(join(tmpdir(), "omc-chat-outbox-"));
  configDir = join(home, "claude");
  mkdirSync(configDir, { recursive: true });
  process.env.OMC_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.OMC_NOTIFY_OUTBOX = "1";
  chatDir = join(outboxRoot(), "chat");
  secretStore.current = { literals: [], notice: "", withheld: "" };
  logs.lines.length = 0;
  clock = Date.now();
  calls = [];
  sleeps = [];
  respond = () => ok();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const call: Call = { url, auth: headers.Authorization, body: String(init?.body ?? ""), at: clock };
      calls.push(call);
      return respond(call, calls.length);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  secretStore.current = null;
  failWrites.current = false;
  failWrites.only = undefined;
  restoreEnv();
  rmSync(home, { recursive: true, force: true });
});

describe("chat outbox worker", () => {
  it("retries a Discord bot message after a 503 and sends it when the next request succeeds", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    expect(queue("chan-1", ["hello"])).toBe(true);
    respond = (_call, n) => (n === 1 ? status(503) : ok());

    const report = await run();

    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([5000]);
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(5000);
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 1, dropped: 0, pending: 0, busy: false });
  });

  it("sends an alert after two 502 answers, and logs the retries", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["hello"]);
    respond = (_call, n) => (n <= 2 ? status(502) : ok());

    const report = await run();

    expect(calls).toHaveLength(3);
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 1, pending: 0 });
    expect(logs.lines).toContain("chat outbox: discord-bot alert sent after 2 retries");
  });

  it("drops the first part of an alert after five unknown outcomes and then sends the second part", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["part A", "part B"]);
    respond = (call) => (call.body.includes("part A") ? status(502) : ok());

    const report = await run();

    expect(calls).toHaveLength(6);
    expect(calls.slice(0, 5).every((call) => call.body.includes("part A"))).toBe(true);
    expect(calls[5].body).toContain("part B");
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 1, dropped: 1 });
  });

  it("drops the uncertain piece of a split alert after five unknown outcomes and sends the pieces after it", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    const [first, second, third] = [1, 2, 3].map((n) => `part ${n} ${"x ".repeat(950)}`);
    queue("chan-1", [[first, second, third].join("\n")]);
    respond = (call) => (call.body.includes("part 2") ? status(502) : ok());

    const report = await run();

    expect(calls.filter((call) => call.body.includes("part 2"))).toHaveLength(5);
    expect(calls.at(-1)?.body).toContain("part 3");
    expect(calls.filter((call) => call.body.includes("part 3"))).toHaveLength(1);
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 1, dropped: 1, pending: 0 });
  });

  it("keeps one late note on a piece that is repeated after its first piece failed", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    const [first, second] = [1, 2].map((n) => `part ${n} ${"x ".repeat(950)}`);
    queue("chan-1", [[first, second].join("\n")]);
    clock += LATE_MS;
    respond = (_call, n) => (n === 1 ? status(502) : ok());

    await run();

    const notes = calls.map((call) => call.body.split(LATE_NOTE).length - 1);
    expect(notes[0]).toBe(1);
    expect(notes[1]).toBe(1);
    expect(queueFiles()).toEqual([]);
  });

  it("repeats only the parts a refused key did not send, once a new key is set", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-old") });
    const [first, second, third] = [1, 2, 3].map((n) => `part ${n} ${"x ".repeat(950)}`);
    queue("chan-1", [[first, second, third].join("\n")]);
    respond = (_call, n) => (n === 2 ? status(401) : ok());

    await run({ once: true });
    expect(calls).toHaveLength(2);
    expect(readEntry(chatDir, queueFiles()[0]).parts).toEqual([second, third]);

    writeConfig({ "discord-bot": discordBot("chan-1", "tok-new") });
    await run();

    expect(calls).toHaveLength(4);
    expect(calls[2].body).toContain("part 2");
    expect(calls[3].body).toContain("part 3");
    expect(calls.slice(2).some((call) => call.body.includes("part 1"))).toBe(false);
    expect(queueFiles()).toEqual([]);
  });

  it("does not mark a failed send as refused because of an entry older than a day", () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    writeEntry({
      id: "old-refused",
      target: "chan-1",
      queuedAt: iso(clock - DAY_MS - HOUR_MS),
      dueAt: iso(clock - DAY_MS - HOUR_MS),
      refusedKey: createHash("sha256").update("tok-1").digest("hex").slice(0, 16),
    });
    const config = { enabled: true, "discord-bot": discordBot("chan-1", "tok-1") } as NotificationConfig;
    const payload = { event: "session-end", sessionId: "s1", message: "hello", timestamp: iso(clock) } as NotificationPayload;
    const results: NotificationResult[] = [{ platform: "discord-bot", success: false, retry: { delivered: "no" } }];

    queueFailedChats(config, "session-end", payload, undefined, results);

    expect(results[0].queued).toBe(true);
    expect(results[0].retry).toEqual({ delivered: "no" });
  });

  it("keeps the second and third messages of an alert when the second one gets a 500", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    // Three lines of about 1900 characters: Discord takes 2000 per message, so the alert goes out as three messages.
    const [first, second, third] = [1, 2, 3].map((n) => `part ${n} ${"x ".repeat(950)}`);
    queue("chan-1", [[first, second, third].join("\n")]);
    respond = (_call, n) => (n === 2 ? status(500) : ok());

    const report = await run({ once: true });

    expect(calls).toHaveLength(2);
    expect(queueFiles()).toHaveLength(1);
    expect(readEntry(chatDir, queueFiles()[0]).parts).toEqual([second, third]);
    expect(report).toMatchObject({ dropped: 0, pending: 1 });
  });

  it("splits a queued alert again on send, drops only the refused piece, and sends the pieces after it", async () => {
    process.env.OMC_CHANNEL_MEDIA = "1";
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    const [first, second, third] = [1, 2, 3].map((n) => `part ${n} ${"x ".repeat(950)}`);
    queue("chan-1", [[first, second, third].join("\n")]);
    respond = (_call, n) => (n === 2 ? status(400, '{"code":50035,"message":"Invalid Form Body"}') : ok());

    const report = await run();

    expect(calls).toHaveLength(3);
    expect(calls[0].body).toContain("part 1");
    expect(calls[1].body).toContain("part 2");
    expect(calls[2].body).toContain("part 3");
    expect(calls.slice(1).some((call) => call.body.includes("part 1"))).toBe(false);
    expect(sleeps).toEqual([]);
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 1, dropped: 1, pending: 0 });
    expect(logs.lines).toContain("chat outbox: discord-bot alert part refused, dropped");
  });

  it("drops the reply part with an unknown outcome and keeps the parts after it", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queueReply("chan-1", ["part A", "part B", "part C"]);
    respond = (call) => (call.body.includes("part B") ? status(500) : call.body.includes("part C") ? status(429) : ok());

    const report = await run({ once: true });

    expect(calls.filter((call) => call.body.includes("part B"))).toHaveLength(1);
    expect(queueFiles().map((name) => readEntry(chatDir, name).parts)).toEqual([["part C"]]);
    expect(report).toMatchObject({ sent: 1, dropped: 1 });
  });

  it("ends a reply after one request when the chat refuses it as a whole", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queueReply("chan-1", ["part A", "part B"]);
    respond = () => status(403);

    const report = await run({ once: true });

    expect(calls).toHaveLength(1);
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 0, dropped: 1, pending: 0 });
  });

  it("keeps a reply refused with a 401 in the queue until a new key is set", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-old") });
    queueReply("chan-1", ["part A", "part B"]);
    respond = () => status(401);

    const first = await run({ once: true });
    expect(calls).toHaveLength(1);
    expect(queueFiles().map((name) => readEntry(chatDir, name).parts)).toEqual([["part A", "part B"]]);
    expect(first).toMatchObject({ sent: 0, dropped: 0, pending: 1 });

    await run({ once: true });
    expect(calls).toHaveLength(1);

    writeConfig({ "discord-bot": discordBot("chan-1", "tok-new") });
    respond = () => ok();
    const second = await run({ once: true });
    expect(calls).toHaveLength(3);
    expect(calls[1].auth).toBe("Bot tok-new");
    expect(calls[1].body).toContain("part A");
    expect(calls[2].body).toContain("part B");
    expect(queueFiles()).toEqual([]);
    expect(second).toMatchObject({ sent: 2, dropped: 0, pending: 0 });
  });

  it("keeps a reply refused with a 429 in the queue, due after its retry_after", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queueReply("chan-1", ["part A", "part B"]);
    respond = () => status(429, JSON.stringify({ retry_after: 40 }));

    const first = await run({ once: true });
    expect(calls).toHaveLength(1);
    const [entry] = queueFiles().map((name) => readEntry(chatDir, name));
    expect(entry.parts).toEqual(["part A", "part B"]);
    expect(entry.attempts).toBe(1);
    expect(entry.dueAt).toBe(iso(clock + 40_000));
    expect(first).toMatchObject({ sent: 0, dropped: 0, pending: 1 });

    clock += 40_000;
    respond = () => ok();
    const later = await run({ once: true });
    expect(calls).toHaveLength(3);
    expect(calls[1].body).toContain("part A");
    expect(calls[2].body).toContain("part B");
    expect(queueFiles()).toEqual([]);
    expect(later).toMatchObject({ sent: 2, dropped: 0, pending: 0 });
  });

  it("drops a reply part the chat refuses with a 400, and sends the parts after it", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queueReply("chan-1", ["part A", "part B", "part C"]);
    respond = (call) => (call.body.includes("part B") ? status(400, '{"message":"Invalid Form Body"}') : ok());

    const report = await run({ once: true });

    expect(calls).toHaveLength(3);
    expect(calls.filter((call) => call.body.includes("part B"))).toHaveLength(1);
    expect(calls[2].body).toContain("part C");
    expect(logs.lines).toContain("chat outbox: discord-bot reply part refused, dropped");
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 2, dropped: 1, pending: 0 });
  });

  it("holds a whole chat for the retry_after of a 429, so the second alert waits too", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["first"]);
    queue("chan-1", ["second"]);
    respond = (_call, n) => (n === 1 ? status(429, JSON.stringify({ retry_after: 40 })) : ok());

    await run();

    const start = calls[0].at;
    expect(calls.filter((call) => call.at < start + 40_000)).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(calls[1].body).toContain("first");
    expect(calls[2].body).toContain("second");
    expect(queueFiles()).toEqual([]);
  });

  it("keeps the bot token out of the queue file", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "bot-token-secret") });
    queue("chan-1", ["hello"]);
    respond = () => status(503);

    await run({ once: true });

    expect(calls[0].auth).toBe("Bot bot-token-secret");
    expect(queueFiles()).toHaveLength(1);
    expect(queueText()).not.toContain("bot-token-secret");
  });

  it("keeps the webhook address out of the queue file", async () => {
    const url = "https://discord.com/api/webhooks/123456/webhook-secret-path";
    writeConfig({ discord: { enabled: true, webhookUrl: url } });
    queue(webhookTarget(url), ["hello"], { platform: "discord" });
    respond = () => status(503);

    await run({ once: true });

    expect(calls[0].url).toBe(url);
    expect(queueFiles()).toHaveLength(1);
    expect(queueText()).not.toContain("webhook-secret-path");
  });

  it("uses the key in the config at each send, so a new token applies to the next try", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-old") });
    queue("chan-1", ["hello"]);
    respond = (_call, n) => {
      if (n === 1) writeConfig({ "discord-bot": discordBot("chan-1", "tok-new") });
      return n === 1 ? status(503) : ok();
    };

    await run();

    expect(calls.map((call) => call.auth)).toEqual(["Bot tok-old", "Bot tok-new"]);
  });

  it("sends the parts of a reply from the second one on when the first is marked in flight", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queueReply("chan-1", ["part A", "part B", "part C"]);
    markInFlight(queueFiles()[0]);

    await run();

    expect(calls).toHaveLength(2);
    expect(calls[0].body).toContain("part B");
    expect(calls[1].body).toContain("part C");
    expect(calls.some((call) => call.body.includes("part A"))).toBe(false);
    expect(queueFiles()).toEqual([]);
  });

  it("reports a queued reply while its request is in progress", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queueReply("chan-1", ["reply"]);
    const during: boolean[] = [];
    respond = () => {
      during.push(hasQueuedReplies("discord-bot", "chan-1"));
      return ok();
    };

    await run();

    expect(during).toEqual([true]);
    expect(hasQueuedReplies("discord-bot", "chan-1")).toBe(false);
  });

  it("sends an entry with a key while another run holds a different target", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1") }, { other: { enabled: true, "discord-bot": discordBot("chan-2", "tok-2") } });
    queue("chan-1", ["one"]);
    const withoutKey = await run({ once: true });
    expect(calls).toHaveLength(0);
    expect(queueFiles()).toHaveLength(1);
    expect(withoutKey).toMatchObject({ sent: 0, busy: false });

    let release!: () => void;
    const holding = new Promise<void>((started) => {
      respond = (call) => {
        if (!call.body.includes("two")) return ok();
        started();
        return new Promise<Response>((resolve) => {
          release = () => resolve(ok());
        });
      };
    });
    queue("chan-2", ["two"]);
    const holder = run();
    await holding;
    expect(lockFiles()).toHaveLength(1);

    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") }, { other: { enabled: true, "discord-bot": discordBot("chan-2", "tok-2") } });
    const delivered = await run({ once: true });
    expect(calls.filter((call) => call.body.includes("one"))).toHaveLength(1);
    expect(delivered).toMatchObject({ sent: 1, busy: true });
    expect(queueFiles()).toHaveLength(1);

    release();
    expect(await holder).toMatchObject({ sent: 1 });
    expect(queueFiles()).toEqual([]);
  });

  it("stops at a 401 after one request, keeps the entry, and sends it once a new key is set", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-old") });
    queue("chan-1", ["hello"]);
    respond = () => status(401);

    const first = await run();
    expect(calls).toHaveLength(1);
    expect(queueFiles()).toHaveLength(1);
    expect(lockFiles()).toEqual([]);
    expect(first).toMatchObject({ sent: 0, pending: 1, busy: false });

    await run();
    expect(calls).toHaveLength(1);

    writeConfig({ "discord-bot": discordBot("chan-1", "tok-new") });
    respond = () => ok();
    const second = await run();
    expect(calls).toHaveLength(2);
    expect(calls[1].auth).toBe("Bot tok-new");
    expect(queueFiles()).toEqual([]);
    expect(second).toMatchObject({ sent: 1, pending: 0 });
  });

  it("sends nothing to a target refused with its key, later entries included", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-old") });
    queue("chan-1", ["first"]);
    respond = () => status(401);
    await run();
    queue("chan-1", ["second"]);
    respond = () => ok();
    await run({ once: true });
    expect(calls).toHaveLength(1);
    expect(queueFiles()).toHaveLength(2);

    writeConfig({ "discord-bot": discordBot("chan-1", "tok-new") });
    const report = await run();
    expect(calls).toHaveLength(3);
    expect(calls[1].body).toContain("first");
    expect(calls[2].body).toContain("second");
    expect(report).toMatchObject({ sent: 2, pending: 0 });
  });

  it("moves a reply older than a day to expired/ without its text, and sends nothing", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    writeEntry({ id: "old-reply", queuedAt: iso(clock - DAY_MS - HOUR_MS), dueAt: iso(clock - DAY_MS - HOUR_MS) });
    expect(hasQueuedReplies("discord-bot", "chan-9")).toBe(true);

    const report = await run({ once: true });

    expect(calls).toHaveLength(0);
    expect(queueFiles()).toEqual([]);
    expect(readEntry(join(chatDir, "expired"), "old-reply.json").parts).toEqual([]);
    expect(hasQueuedReplies("discord-bot", "chan-9")).toBe(false);
    expect(report.dropped).toBe(1);
    expect(chatQueueStatus()).toEqual({ queued: 0, expired: 1 });
  });

  it("removes an expired copy older than seven days and keeps a newer one", async () => {
    const dir = join(chatDir, "expired");
    mkdirSync(dir, { recursive: true });
    const old = join(dir, "old.json");
    const fresh = join(dir, "fresh.json");
    writeFileSync(old, "{}");
    writeFileSync(fresh, "{}");
    utimesSync(old, new Date(clock - 8 * DAY_MS), new Date(clock - 8 * DAY_MS));

    await run({ once: true });

    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(chatQueueStatus().expired).toBe(1);
  });

  it("lets only one of two concurrent runs send to a target", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["solo"]);
    let release!: () => void;
    const holding = new Promise<void>((started) => {
      respond = () => {
        started();
        return new Promise<Response>((resolve) => {
          release = () => resolve(ok());
        });
      };
    });

    const first = run();
    await holding;
    const second = await run();
    expect(second).toMatchObject({ sent: 0, busy: true });

    release();
    expect(await first).toMatchObject({ sent: 1, busy: false });
    expect(calls).toHaveLength(1);
    expect(queueFiles()).toEqual([]);
  });

  it("sends nothing when the lock file was replaced before the request, and leaves the replacement", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["hello"]);
    let swapped = false;
    // The first read of the clock happens before the lock is taken; the next one comes after, before the request.
    const now = (): number => {
      const [lock] = lockFiles();
      if (lock !== undefined && !swapped) {
        writeFileSync(join(chatDir, lock), "someone else");
        swapped = true;
      }
      return clock;
    };

    await runChatOutbox({ now, sleep: async () => undefined });

    expect(swapped).toBe(true);
    expect(calls).toHaveLength(0);
    expect(queueFiles()).toHaveLength(1);
    expect(readFileSync(join(chatDir, lockFiles()[0]), "utf8")).toBe("someone else");
  });

  it("lets an alert go out while a reply waits for its term", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    enqueueChat(
      {
        purpose: "reply",
        platform: "discord-bot",
        target: "chan-1",
        event: "session-stop",
        ownerSessionId: "s1",
        sessionIds: ["s1"],
        parts: ["reply one"],
        failed: { delivered: "no" },
      },
      { now: () => clock },
    );
    clock += 1;
    queue("chan-1", ["alert two"]);

    await run();

    expect(calls).toHaveLength(2);
    expect(calls[0].body).toContain("alert two");
    expect(calls[1].body).toContain("reply one");
    expect(queueFiles()).toEqual([]);
  });
});

describe("chat outbox entry files", () => {
  it("publishes each rewrite by rename: a reader during a request sees whole JSON with mode 0600", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["part A", "part B"]);
    const name = queueFiles()[0];
    const file = join(chatDir, name);
    const before = statSync(file).ino;
    const seen: { entry?: ChatEntry; ino?: number; mode?: number } = {};
    respond = () => {
      if (seen.entry === undefined) {
        seen.entry = readEntry(chatDir, name);
        seen.ino = statSync(file).ino;
        seen.mode = statSync(file).mode & 0o777;
      }
      return ok();
    };

    await run({ once: true });

    expect(seen.entry?.inFlight).toBe(true);
    expect(seen.entry?.parts).toEqual(["part A", "part B"]);
    expect(seen.ino).not.toBe(before);
    expect(seen.mode).toBe(0o600);
    expect(lockFiles()).toEqual([]);
  });

  it("does not write back an entry removed during its request", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["part A", "part B"]);
    let removed = -1;
    respond = () => {
      removed = dropQueuedChats("s1");
      return ok();
    };

    const report = await run();

    expect(removed).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls.some((call) => call.body.includes("part B"))).toBe(false);
    expect(queueFiles()).toEqual([]);
    expect(lockFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 1, pending: 0 });
  });

  it("sends nothing when the in-flight mark cannot be written, skips the target, and logs the code", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["hello"]);
    const before = queueText();
    failWrites.current = true;

    const report = await run();

    expect(calls).toHaveLength(0);
    expect(queueText()).toBe(before);
    expect(lockFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 0, pending: 1 });
    expect(logs.lines).toContain("chat outbox: discord-bot target skipped for this run, ENOSPC");
  });

  it("skips only the target whose file cannot be written, and sends the other targets", async () => {
    writeConfig(
      { "discord-bot": discordBot("chan-1", "tok-1") },
      { other: { enabled: true, "discord-bot": discordBot("chan-2", "tok-2") } },
    );
    queue("chan-1", ["blocked"]);
    queue("chan-2", ["sent"]);
    const blocked = queueFiles().find((name) => readEntry(chatDir, name).target === "chan-1");
    failWrites.only = join(chatDir, blocked ?? "");

    const report = await run();

    expect(calls).toHaveLength(1);
    expect(calls[0].body).toContain("sent");
    expect(calls[0].auth).toBe("Bot tok-2");
    expect(report).toMatchObject({ sent: 1, pending: 1 });
    expect(lockFiles()).toEqual([]);
    expect(logs.lines).toContain("chat outbox: discord-bot target skipped for this run, ENOSPC");
  });

  it("skips the target when an expired copy cannot be written, and keeps no text in expired/", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    writeEntry({ id: "old-reply", queuedAt: iso(clock - DAY_MS - HOUR_MS), dueAt: iso(clock - DAY_MS - HOUR_MS) });
    failWrites.current = true;

    const report = await run();

    expect(calls).toHaveLength(0);
    expect(sleeps).toEqual([]);
    expect(existsSync(join(chatDir, "expired", "old-reply.json"))).toBe(false);
    expect(lockFiles()).toEqual([]);
    expect(report.dropped).toBe(0);
    expect(logs.lines).toContain("chat outbox: discord-bot target skipped for this run, ENOSPC");
  });

  it("skips the target when its expired copy is a directory, without looping, and keeps the entry", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    writeEntry({ id: "old-reply", queuedAt: iso(clock - DAY_MS - HOUR_MS), dueAt: iso(clock - DAY_MS - HOUR_MS) });
    mkdirSync(join(chatDir, "expired", "old-reply.json"), { recursive: true });

    const report = await run();

    expect(calls).toHaveLength(0);
    expect(sleeps).toEqual([]);
    expect(queueFiles()).toEqual(["old-reply.json"]);
    expect(lockFiles()).toEqual([]);
    expect(report.dropped).toBe(0);
    expect(logs.lines.some((line) => line.startsWith("chat outbox: discord-bot target skipped for this run, "))).toBe(true);
  });

  it("removes the leftovers of a dead process, and keeps a fresh temp file and the lock of a live process", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    mkdirSync(join(chatDir, "expired"), { recursive: true });
    const uuid = "1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21";
    const old = new Date(clock - 10 * 60_000);
    const dead = spawnSync(process.execPath, ["-e", ""]).pid ?? 0;
    const files = {
      oldTemp: join(chatDir, `.old-reply.json.tmp.${uuid}`),
      oldRollback: join(chatDir, `old-reply.json.rollback.${uuid}`),
      oldExpiredTemp: join(chatDir, "expired", `.old-reply.json.tmp.${uuid}`),
      freshTemp: join(chatDir, `.fresh.json.tmp.${uuid}`),
      deadLock: join(chatDir, "dead.json.lock"),
      liveLock: join(chatDir, "live.json.lock"),
    };
    writeFileSync(files.oldTemp, "{}");
    writeFileSync(files.oldRollback, "{}");
    writeFileSync(files.oldExpiredTemp, "{}");
    writeFileSync(files.freshTemp, "{}");
    writeFileSync(files.deadLock, JSON.stringify({ pid: dead, timestamp: old.getTime() }));
    writeFileSync(files.liveLock, JSON.stringify({ pid: process.pid, timestamp: old.getTime() }));
    for (const name of ["oldTemp", "oldRollback", "oldExpiredTemp", "deadLock", "liveLock"] as const) utimesSync(files[name], old, old);

    await run({ once: true });

    expect(existsSync(files.oldTemp)).toBe(false);
    expect(existsSync(files.oldRollback)).toBe(false);
    expect(existsSync(files.oldExpiredTemp)).toBe(false);
    expect(existsSync(files.deadLock)).toBe(false);
    expect(existsSync(files.freshTemp)).toBe(true);
    expect(existsSync(files.liveLock)).toBe(true);
  });
});

describe("chat outbox switch and queue files", () => {
  it("is on only for OMC_NOTIFY_OUTBOX=1", () => {
    expect(chatOutboxEnabled({})).toBe(false);
    expect(chatOutboxEnabled({ OMC_NOTIFY_OUTBOX: "0" })).toBe(false);
    expect(chatOutboxEnabled({ OMC_NOTIFY_OUTBOX: "1" })).toBe(true);
  });

  it("queues nothing and sends nothing while the switch is off", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    expect(queue("chan-1", ["hello"])).toBe(true);
    process.env.OMC_NOTIFY_OUTBOX = "0";
    expect(queue("chan-1", ["again"])).toBe(false);

    const report = await run();

    expect(calls).toHaveLength(0);
    expect(report).toMatchObject({ sent: 0, pending: 1 });
  });

  it("removes only the questions and idle notices of the given session", () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["question"], { ownerSessionId: "s1", event: "ask-user-question" });
    queue("chan-1", ["idle"], { ownerSessionId: "s1", event: "session-idle" });
    queue("chan-1", ["ended"], { ownerSessionId: "s1", event: "session-end" });
    queue("chan-1", ["other question"], { ownerSessionId: "s2", event: "ask-user-question" });
    queueReply("chan-1", ["reply question"], { ownerSessionId: "s1", event: "ask-user-question" });

    expect(dropQueuedChats("s1")).toBe(3);

    const left = queueFiles().map((name) => readEntry(chatDir, name).parts[0]);
    expect(left.sort()).toEqual(["ended", "other question"]);
  });

  it("leaves an entry of another version untouched", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    mkdirSync(chatDir, { recursive: true });
    const text = `${JSON.stringify({ v: 2, id: "future", ownerSessionId: "s1", parts: ["future"] })}\n`;
    writeFileSync(join(chatDir, "future.json"), text);

    await run();

    expect(readFileSync(join(chatDir, "future.json"), "utf8")).toBe(text);
    expect(existsSync(join(chatDir, "corrupt"))).toBe(false);
    expect(dropQueuedChats("s1")).toBe(0);
    expect(chatQueueStatus().queued).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("leaves an entry whose lock is held past the wait, and removes the other entries of the session", () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    queue("chan-1", ["held"]);
    queue("chan-1", ["free"]);
    const held = queueFiles().find((name) => readEntry(chatDir, name).parts[0] === "held") ?? "";
    writeFileSync(`${join(chatDir, held)}.lock`, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));

    expect(dropQueuedChats("s1")).toBe(1);
    expect(queueFiles()).toEqual([held]);
  }, 10_000);

  it("moves unreadable JSON to corrupt/", async () => {
    writeConfig({ "discord-bot": discordBot("chan-1", "tok-1") });
    mkdirSync(chatDir, { recursive: true });
    writeFileSync(join(chatDir, "broken.json"), "{not json");

    await run({ once: true });

    expect(queueFiles()).toEqual([]);
    expect(readFileSync(join(chatDir, "corrupt", "broken.json"), "utf8")).toBe("{not json");
  });
});

