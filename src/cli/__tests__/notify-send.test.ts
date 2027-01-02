import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NotificationConfig } from "../../notifications/types.js";

// One fake Telegram endpoint: every https.request is recorded with its path and the text written to it.
const telegram = vi.hoisted(() => ({
  requests: [] as Array<{ path: unknown; body: string }>,
  status: 200,
  responseBody: JSON.stringify({ ok: true, result: { message_id: 7 } }),
  /** When set, the request fails with this network error instead of an answer. */
  error: undefined as string | undefined,
  /** When set, a request whose body carries this text is refused with HTTP 400, as Telegram refuses one part of a message. */
  refusedText: undefined as string | undefined,
}));

// The handoff gate asks the screen lock of the machine the tests run on. This stands in for that probe; each test sets the state.
const screenLock = vi.hoisted(() => ({ state: "unknown" as "locked" | "unlocked" | "unknown" }));

vi.mock("../../lib/presence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/presence.js")>()),
  readScreenLock: () => ({ state: screenLock.state }),
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("events");
  return {
    request: vi.fn((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const record = { path: options.path, body: "" };
      telegram.requests.push(record);
      const req = new EventEmitter() as import("events").EventEmitter & {
        write(chunk: string): boolean;
        destroy(): void;
        end(): void;
      };
      req.write = (chunk: string) => {
        record.body += chunk;
        return true;
      };
      req.destroy = () => {};
      req.end = () => {
        if (telegram.error !== undefined) {
          const message = telegram.error;
          setImmediate(() => req.emit("error", new Error(message)));
          return;
        }
        const refused = telegram.refusedText !== undefined && record.body.includes(telegram.refusedText);
        const body = refused
          ? JSON.stringify({ ok: false, description: "Bad Request: message is too long" })
          : telegram.responseBody;
        setImmediate(() => {
          const res = new EventEmitter() as import("events").EventEmitter & Record<string, unknown>;
          res.statusCode = refused ? 400 : telegram.status;
          callback(res);
          res.emit("data", Buffer.from(body));
          res.emit("end");
        });
      };
      return req;
    }),
  };
});

// The worker spawn is recorded: a test must not start a detached process.
const spawned = vi.hoisted(() => ({ calls: [] as boolean[] }));
vi.mock("../../notifications/outbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../notifications/outbox.js")>()),
  spawnOutboxFlush: (chat: boolean = false) => {
    spawned.calls.push(chat);
  },
}));

// The webhook queue starts its flush from inside the outbox module, where the spawnOutboxFlush mock above does not reach,
// so the spawn itself is replaced here: a test never starts a detached process.
const detached = vi.hoisted(() => ({ spawns: 0 }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: () => {
    detached.spawns += 1;
    return { on: () => undefined, unref: () => undefined };
  },
}));

// The screen lock the handoff gate reads: unknown on a machine without a desktop session, set by the test that needs it.
const screen = vi.hoisted(() => ({ state: "unknown" as "locked" | "unlocked" | "unknown" }));

vi.mock("../../lib/presence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/presence.js")>()),
  readScreenLock: () => ({ state: screen.state }),
}));

import { notifyCommand, runNotifySend, type NotifySendDeps } from "../commands/notify.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setOffRecord } from "../../../scripts/lib/off-record-gate.mjs";
import { outboxRoot } from "../../notifications/outbox.js";
import { issuePairingCode, pairingPaths } from "../../notifications/platforms/pairing.js";
import { registerPlatform } from "../../notifications/platforms/registry.js";

const config: NotificationConfig = {
  enabled: true,
  telegram: { enabled: true, botToken: "123456:ABC", chatId: "-1001" },
};

const withSlack: NotificationConfig = {
  ...config,
  slack: { enabled: true, webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX" },
};

function deps(overrides: Partial<NotifySendDeps> = {}): NotifySendDeps {
  return {
    config,
    readFile: () => {
      throw new Error("readFile should not be called");
    },
    readStdin: async () => {
      throw new Error("readStdin should not be called");
    },
    stdinIsTTY: true,
    checkFile: (path: string) => path,
    ...overrides,
  };
}

const ENV_KEYS = [
  "OMC_NOTIFY_SEND",
  "OMC_NOTIFY_SEND_FILE_IN_PROJECT",
  "OMC_TELEGRAM",
  "OMC_TELEGRAM_BOT_TOKEN",
  "OMC_TELEGRAM_CHAT_ID",
  "OMC_SLACK",
  "OMC_OFF_RECORD",
  "CLAUDE_CODE_SESSION_ID",
  "OMC_NTFY",
  "OMC_NTFY_TOPIC",
  "OMC_NTFY_HANDOFF_IDLE_SECONDS",
  "OMC_NTFY_HANDOFF_PRESENCE_CMD",
  "OMC_NOTIFY_OUTBOX",
  "OMC_CHANNEL_MEDIA",
  "OMC_WEBHOOK",
  "OMC_HOME",
] as const;
let saved: Record<string, string | undefined>;
let outboxHomes: string[] = [];

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.OMC_NOTIFY_SEND = "1";
  process.env.OMC_TELEGRAM = "1";
  delete process.env.OMC_SLACK;
  delete process.env.OMC_OFF_RECORD;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.OMC_NOTIFY_SEND_FILE_IN_PROJECT;
  delete process.env.OMC_NOTIFY_OUTBOX;
  delete process.env.OMC_CHANNEL_MEDIA;
  telegram.requests.length = 0;
  telegram.status = 200;
  telegram.responseBody = JSON.stringify({ ok: true, result: { message_id: 7 } });
  telegram.error = undefined;
  telegram.refusedText = undefined;
  spawned.calls.length = 0;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const home of outboxHomes) rmSync(home, { recursive: true, force: true });
  outboxHomes = [];
});

/** Points the outbox at a fresh state root, so the queue writes nowhere a real user's state lives. */
function isolatedOutbox(): void {
  const home = mkdtempSync(join(tmpdir(), "omc-notify-send-outbox-"));
  outboxHomes.push(home);
  process.env.OMC_HOME = home;
}

/** The queued entries of the chat queue, read at call time. */
function queueFiles(): string[] {
  const dir = join(outboxRoot(), "chat");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

function sentText(index = 0): string {
  return JSON.parse(telegram.requests[index].body).text as string;
}

describe("runNotifySend", () => {
  it("sends the subject and the piped text as one message and exits 0", async () => {
    const outcome = await runNotifySend(
      { to: "telegram", subject: "CI" },
      deps({ stdinIsTTY: false, readStdin: async () => "build ok" }),
    );

    expect(outcome.code).toBe(0);
    expect(telegram.requests).toHaveLength(1);
    expect(telegram.requests[0].path).toBe("/bot123456:ABC/sendMessage");
    expect(sentText()).toBe("CI\nbuild ok");
  });

  it("exits 1 when Telegram rejects the message", async () => {
    telegram.status = 401;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Unauthorized" });

    const outcome = await runNotifySend(
      { to: "telegram", message: "hello" },
      deps(),
    );

    expect(outcome.code).toBe(1);
    expect(outcome.stderr.join("\n")).toContain("HTTP 401");
  });

  it("exits 2 and names the switch when the platform switch is not set", async () => {
    delete process.env.OMC_TELEGRAM;

    const outcome = await runNotifySend({ to: "telegram", message: "hello" }, deps());

    expect(outcome.code).toBe(2);
    expect(outcome.stderr.join("\n")).toContain("OMC_TELEGRAM");
    expect(telegram.requests).toHaveLength(0);
  });

  it("exits 2 without sending when OMC_NOTIFY_SEND is not set", async () => {
    delete process.env.OMC_NOTIFY_SEND;

    const outcome = await runNotifySend({ to: "telegram", message: "hello" }, deps());

    expect(outcome.code).toBe(2);
    expect(outcome.stderr.join("\n")).toContain("OMC_NOTIFY_SEND=1");
    expect(telegram.requests).toHaveLength(0);
  });

  it("exits 2 at once when there is no message and stdin is a terminal", async () => {
    let read = false;
    const outcome = await runNotifySend(
      { to: "telegram" },
      deps({
        stdinIsTTY: true,
        readStdin: async () => {
          read = true;
          return "";
        },
      }),
    );

    expect(outcome.code).toBe(2);
    expect(read).toBe(false);
    expect(telegram.requests).toHaveLength(0);
  });

  it("reads the text from --file", async () => {
    const outcome = await runNotifySend(
      { to: "telegram", file: "notes.txt" },
      deps({ readFile: (path) => (path === "notes.txt" ? "from file\n" : "") }),
    );

    expect(outcome.code).toBe(0);
    expect(sentText()).toBe("from file");
  });

  it("reads a --file outside the project as given when OMC_NOTIFY_SEND_FILE_IN_PROJECT is off", async () => {
    const checkFile = vi.fn((path: string) => {
      throw new Error(`File refused: ${path} is outside the project`);
    });
    const outcome = await runNotifySend(
      { to: "telegram", file: "/tmp/notes.txt" },
      deps({ checkFile, readFile: (path) => (path === "/tmp/notes.txt" ? "from tmp\n" : "") }),
    );

    expect(outcome.code).toBe(0);
    expect(checkFile).not.toHaveBeenCalled();
    expect(sentText()).toBe("from tmp");
  });

  it("reads the path that the file check returns when OMC_NOTIFY_SEND_FILE_IN_PROJECT=1", async () => {
    process.env.OMC_NOTIFY_SEND_FILE_IN_PROJECT = "1";
    const checkFile = vi.fn((path: string) => `/project/${path}`);
    const outcome = await runNotifySend(
      { to: "telegram", file: "notes.txt" },
      deps({ checkFile, readFile: (path) => (path === "/project/notes.txt" ? "from project\n" : "") }),
    );

    expect(outcome.code).toBe(0);
    expect(checkFile).toHaveBeenCalledWith("notes.txt");
    expect(sentText()).toBe("from project");
  });

  it("prefers the message argument over stdin", async () => {
    const outcome = await runNotifySend(
      { to: "telegram", message: "argument" },
      deps({ stdinIsTTY: false, readStdin: async () => "stdin" }),
    );

    expect(outcome.code).toBe(0);
    expect(sentText()).toBe("argument");
  });

  it("exits 2 for an empty message", async () => {
    const outcome = await runNotifySend({ to: "telegram", message: "\n" }, deps());

    expect(outcome.code).toBe(2);
    expect(telegram.requests).toHaveLength(0);
  });

  it("exits 2 for a platform that is not enabled, and sends nothing", async () => {
    const outcome = await runNotifySend({ to: "slack", message: "hello" }, deps());

    expect(outcome.code).toBe(2);
    expect(outcome.stderr.join("\n")).toContain("OMC_SLACK");
    expect(telegram.requests).toHaveLength(0);
  });

  it("exits 2 when no notification config exists", async () => {
    const outcome = await runNotifySend({ to: "telegram", message: "hello" }, deps({ config: null }));

    expect(outcome.code).toBe(2);
    expect(telegram.requests).toHaveLength(0);
  });

  it("lists the enabled platforms, as text or as JSON", async () => {
    const text = await runNotifySend({ list: true }, deps());
    expect(text).toEqual({ code: 0, stdout: ["telegram"], stderr: [] });

    const json = await runNotifySend({ list: true, json: true }, deps());
    expect(json.stdout).toEqual(['["telegram"]']);
  });

  it("posts only to the platform named in --to when another platform is enabled", async () => {
    process.env.OMC_SLACK = "1";
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const outcome = await runNotifySend({ to: "telegram", message: "hello" }, deps({ config: withSlack }));

      expect(outcome.code).toBe(0);
      expect(telegram.requests).toHaveLength(1);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("exits 1 and names the failed platform when one of two targets fails", async () => {
    process.env.OMC_SLACK = "1";
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network down");
    }));
    try {
      const outcome = await runNotifySend({ to: "telegram,slack", message: "hello" }, deps({ config: withSlack }));

      expect(outcome.code).toBe(1);
      expect(outcome.stdout).toEqual(["telegram: sent"]);
      expect(outcome.stderr).toHaveLength(1);
      expect(outcome.stderr[0].startsWith("slack:")).toBe(true);
      expect(telegram.requests).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports a target that the handoff gate held, names it on stderr and exits 1", async () => {
    const previousScreen = screenLock.state;
    screenLock.state = "unlocked";
    process.env.OMC_NTFY = "1";
    process.env.OMC_NTFY_TOPIC = "omc-topic";
    process.env.OMC_NTFY_HANDOFF_IDLE_SECONDS = "60";
    process.env.OMC_NTFY_HANDOFF_PRESENCE_CMD = "false";
    screen.state = "unlocked";
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const outcome = await runNotifySend({ to: "ntfy", message: "hello" }, deps());

      expect(outcome.code).toBe(1);
      expect(outcome.stdout).toEqual([]);
      expect(outcome.stderr.join("\n")).toContain("ntfy: no result");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      screen.state = "unknown";
      vi.unstubAllGlobals();
      screenLock.state = previousScreen;
    }
  });

  it("refuses a --file that the file check rejects, and reads nothing, when OMC_NOTIFY_SEND_FILE_IN_PROJECT=1", async () => {
    process.env.OMC_NOTIFY_SEND_FILE_IN_PROJECT = "1";
    let read = false;
    const outcome = await runNotifySend(
      { to: "telegram", file: "~/.ssh/id_rsa" },
      deps({
        checkFile: () => {
          throw new Error("File refused: a key file");
        },
        readFile: () => {
          read = true;
          return "secret";
        },
      }),
    );

    expect(outcome.code).toBe(2);
    expect(outcome.stderr.join("\n")).toContain("a key file");
    expect(read).toBe(false);
    expect(telegram.requests).toHaveLength(0);
  });

  it("prints the per-platform results as JSON with --json", async () => {
    const outcome = await runNotifySend({ to: "telegram", message: "hello", json: true }, deps());

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toHaveLength(1);
    const parsed = JSON.parse(outcome.stdout[0]) as { results: Array<{ platform: string; success: boolean }> };
    expect(parsed.results.map((result) => [result.platform, result.success])).toEqual([["telegram", true]]);
  });

  it("refuses to send from an off-record session and sends nothing", async () => {
    process.env.OMC_OFF_RECORD = "1";
    setOffRecord({ sessionId: "sess-off", offRecord: true });
    try {
      const outcome = await runNotifySend({ to: "telegram", message: "hello" }, deps({ sessionId: "sess-off" }));

      expect(outcome.code).toBe(2);
      expect(outcome.stderr.join("\n")).toContain("off-record");
      expect(telegram.requests).toHaveLength(0);
    } finally {
      setOffRecord({ sessionId: "sess-off", offRecord: false });
    }
  });

  it("sends from an on-record session while the off-record switch is on", async () => {
    process.env.OMC_OFF_RECORD = "1";

    const outcome = await runNotifySend({ to: "telegram", message: "hello" }, deps({ sessionId: "sess-on" }));

    expect(outcome.code).toBe(0);
    expect(telegram.requests).toHaveLength(1);
  });

  it("queues a Telegram send that failed with a network error: exit 0, queued for retry, one entry and a worker start", async () => {
    process.env.OMC_NOTIFY_OUTBOX = "1";
    isolatedOutbox();
    telegram.error = "connect ECONNREFUSED 149.154.167.220:443";

    const outcome = await runNotifySend({ to: "telegram", message: "hello" }, deps());

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toEqual(["telegram: queued for retry"]);
    expect(outcome.stderr).toEqual([]);
    expect(queueFiles()).toHaveLength(1);
    expect(spawned.calls).toEqual([true]);
  });

  it("prints a queued Telegram send in --json with queued: true and exits 0", async () => {
    process.env.OMC_NOTIFY_OUTBOX = "1";
    isolatedOutbox();
    telegram.error = "connect ECONNREFUSED 149.154.167.220:443";

    const outcome = await runNotifySend({ to: "telegram", message: "hello", json: true }, deps());

    expect(outcome.code).toBe(0);
    expect(outcome.stderr).toEqual([]);
    const parsed = JSON.parse(outcome.stdout[0]) as { results: Array<Record<string, unknown>> };
    expect(parsed.results).toEqual([expect.objectContaining({ platform: "telegram", success: false, queued: true })]);
  });

  // With the switch off the same network failure stays a failure: no queue entry and no worker start.
  it("keeps a network failure a failure with the queue switched off: exit 1, no queued key, nothing queued or started", async () => {
    isolatedOutbox();
    telegram.error = "connect ECONNREFUSED 149.154.167.220:443";

    const outcome = await runNotifySend({ to: "telegram", message: "hello", json: true }, deps());

    expect(outcome.code).toBe(1);
    expect(outcome.stdout[0]).not.toContain("queued");
    expect(outcome.stderr.join("\n")).toContain("telegram: ");
    expect(queueFiles()).toEqual([]);
    expect(spawned.calls).toEqual([]);
  });

  it("fails a Telegram send whose key was refused, names the reason and that the message waits for a new key, and keeps it queued", async () => {
    process.env.OMC_NOTIFY_OUTBOX = "1";
    isolatedOutbox();
    telegram.status = 401;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Unauthorized" });

    const outcome = await runNotifySend({ to: "telegram", message: "hello" }, deps());

    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toEqual([]);
    expect(outcome.stderr).toHaveLength(1);
    expect(outcome.stderr[0]).toMatch(/^telegram: HTTP 401.*; the message waits for a new key$/);
    expect(queueFiles()).toHaveLength(1);
    expect(spawned.calls).toEqual([true]);
  });

  it("keeps the refused-key failure a failure under --quiet, on stderr with exit 1", async () => {
    process.env.OMC_NOTIFY_OUTBOX = "1";
    isolatedOutbox();
    telegram.status = 401;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Unauthorized" });

    const outcome = await runNotifySend({ to: "telegram", message: "hello", quiet: true }, deps());

    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toEqual([]);
    expect(outcome.stderr.join("\n")).toContain("waits for a new key");
  });

  it("prints the refused-key send in --json with queued: true and exits 1", async () => {
    process.env.OMC_NOTIFY_OUTBOX = "1";
    isolatedOutbox();
    telegram.status = 401;
    telegram.responseBody = JSON.stringify({ ok: false, description: "Unauthorized" });

    const outcome = await runNotifySend({ to: "telegram", message: "hello", json: true }, deps());

    expect(outcome.code).toBe(1);
    const parsed = JSON.parse(outcome.stdout[0]) as { results: Array<Record<string, unknown>> };
    expect(parsed.results).toEqual([expect.objectContaining({ platform: "telegram", success: false, queued: true })]);
  });

  it("fails a Telegram message whose part the chat refused: exit 1, the drop named, and the parts after it queued", async () => {
    process.env.OMC_NOTIFY_OUTBOX = "1";
    process.env.OMC_CHANNEL_MEDIA = "1";
    isolatedOutbox();
    // Three lines of about 3000 characters: Telegram takes 4096 per message, so the text goes out as three messages.
    const [first, second, third] = [1, 2, 3].map((n) => `part ${n} ${"x ".repeat(1500)}`);
    telegram.refusedText = "part 2 ";

    const outcome = await runNotifySend({ to: "telegram", message: [first, second, third].join("\n") }, deps());

    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toEqual([]);
    expect(outcome.stderr).toHaveLength(1);
    expect(outcome.stderr[0]).toMatch(/^telegram: HTTP 400.*; the refused part is dropped, the rest of the message goes out from the chat queue$/);
    expect(telegram.requests).toHaveLength(2);
    expect(sentText(1)).toContain("part 2");
    expect(queueFiles()).toHaveLength(1);
    const queued = JSON.parse(readFileSync(join(outboxRoot(), "chat", queueFiles()[0]), "utf8")) as { parts: string[] };
    expect(queued.parts).toHaveLength(1);
    expect(queued.parts[0]).toContain("part 3");
    expect(spawned.calls).toEqual([true]);
  });

  it("fails a webhook send the outbox took: exit 1, the reason named, and the message goes out at the next notification or with relay flush", async () => {
    process.env.OMC_NOTIFY_OUTBOX = "1";
    process.env.OMC_WEBHOOK = "1";
    isolatedOutbox();
    detached.spawns = 0;
    const fetchMock = vi.fn(async () => new Response("", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const hookConfig: NotificationConfig = { enabled: true, webhook: { enabled: true, url: "https://hooks.example.test/omc" } };

      const outcome = await runNotifySend({ to: "webhook", message: "hello" }, deps({ config: hookConfig }));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(detached.spawns).toBe(1);
      expect(outcome.code).toBe(1);
      expect(outcome.stdout).toEqual([]);
      expect(outcome.stderr).toEqual(["webhook: HTTP 503; the message goes out at the next notification or with omc relay flush"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("notifyCommand", () => {
  const startDir = process.cwd();
  let project: string;
  let spies: Array<{ mockRestore(): void }> = [];

  beforeEach(() => {
    project = mkdtempSync(join(homedir(), "omc-notify-file-"));
    spawnSync("git", ["init", "-q"], { cwd: project, windowsHide: true });
    mkdirSync(join(project, "packages", "a"), { recursive: true });
    writeFileSync(join(project, "README.md"), "project readme\n");
    writeFileSync(join(project, "packages", "a", "README.md"), "package readme\n");
    process.env.OMC_TELEGRAM_BOT_TOKEN = "123456:ABC";
    process.env.OMC_TELEGRAM_CHAT_ID = "-1001";
    process.env.OMC_NOTIFY_SEND_FILE_IN_PROJECT = "1";
    spies = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
  });

  afterEach(() => {
    process.chdir(startDir);
    for (const spy of spies) spy.mockRestore();
    rmSync(project, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it("reads a relative --file from the directory the command runs in", async () => {
    process.chdir(join(project, "packages", "a"));

    await notifyCommand().parseAsync(["send", "--to", "telegram", "--file", "README.md", "--quiet"], { from: "user" });

    expect(telegram.requests).toHaveLength(1);
    expect(sentText()).toBe("package readme");
  });

  it("refuses a relative --file that resolves outside the project and sends nothing", async () => {
    const outside = join(project, "..", `${basename(project)}-outside.txt`);
    writeFileSync(outside, "outside\n");
    try {
      process.chdir(join(project, "packages", "a"));

      await notifyCommand().parseAsync(["send", "--to", "telegram", "--file", `../../../${basename(outside)}`], { from: "user" });

      expect(process.exitCode).toBe(2);
      expect(telegram.requests).toHaveLength(0);
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it("refuses to send from the off-record session named by CLAUDE_CODE_SESSION_ID and sends nothing", async () => {
    process.env.OMC_OFF_RECORD = "1";
    process.env.CLAUDE_CODE_SESSION_ID = "sess-off-cli";
    setOffRecord({ sessionId: "sess-off-cli", offRecord: true });
    try {
      await notifyCommand().parseAsync(["send", "--to", "telegram", "hello"], { from: "user" });

      expect(process.exitCode).toBe(2);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("off-record"));
      expect(telegram.requests).toHaveLength(0);
    } finally {
      setOffRecord({ sessionId: "sess-off-cli", offRecord: false });
    }
  });

  it("approves a pairing code for a platform whose adapter takes pairing", async () => {
    registerPlatform({ id: "pair-chat", send: async () => ({ platform: "pair-chat", success: true }) });
    const paths = pairingPaths("pair-chat");
    try {
      const code = issuePairingCode("pair-chat", "alice", paths)?.code ?? "";

      await notifyCommand().parseAsync(["pair", "approve", "pair-chat", code], { from: "user" });

      expect(process.exitCode).toBeUndefined();
      expect(console.log).toHaveBeenCalledWith("Paired pair-chat sender alice");
      expect(JSON.parse(readFileSync(paths.allowFile, "utf-8"))).toEqual({
        senders: ["alice"],
        granted: { alice: expect.any(String) },
      });
    } finally {
      rmSync(paths.pendingFile, { force: true });
      rmSync(paths.allowFile, { force: true });
    }
  });

  it("says that the platform takes no pairing when its adapter cannot send a code", async () => {
    await notifyCommand().parseAsync(["pair", "approve", "ntfy", "ABCDEF"], { from: "user" });

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("takes no pairing"));
    expect(process.exitCode).toBe(1);
  });
});
