/**
 * Open questions (src/notifications/open-alerts.ts) on the notification path. With OMC_NOTIFY_OUTBOX=1 a question is recorded
 * under its subject, and an answer edits its chat message with a note. Telegram is answered by a fake https module that
 * records each request's path and body, so an edit can be told from a send. Without the switch nothing is written to disk.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addChatTask, updateChatTasks, type ChatTaskKey } from "../chat-tasks.js";
import { enqueueChat, runChatOutbox, type ChatEntry } from "../chat-outbox.js";
import { notify } from "../index.js";
import { addAlertMessages, isAlertOpen, openAlert, settleAlert } from "../open-alerts.js";
import { outboxRoot } from "../outbox.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import type { DispatchResult } from "../types.js";

// Telegram: each request's path and body are recorded, and the answer comes from the test. `steps` is the order of the
// Telegram requests and of the reply registrations, so a test can tell which one came first.
const telegram = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; body: Record<string, unknown> }>,
  reply: (_path: string, _body: Record<string, unknown>): { status: number; body: string } | { error: string } => ({
    status: 200,
    body: '{"ok":true,"result":{"message_id":77}}',
  }),
}));
const steps = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    request: (options: { path: string }, callback: (res: unknown) => void) => {
      let sent = "";
      const req = Object.assign(new EventEmitter(), {
        write: (chunk: string) => {
          sent += chunk;
          return true;
        },
        end: (chunk?: string) => {
          // The body of a request may come through end(body) alone, as the channel transport writes it.
          if (chunk !== undefined) sent += chunk;
          const body = JSON.parse(sent || "{}") as Record<string, unknown>;
          telegram.calls.push({ path: options.path, body });
          steps.order.push(options.path.split("/").pop() ?? "");
          const answer = telegram.reply(options.path, body);
          setImmediate(() => {
            if ("error" in answer) {
              req.emit("error", new Error(answer.error));
              return;
            }
            const res = Object.assign(new EventEmitter(), { statusCode: answer.status, headers: {} });
            callback(res);
            res.emit("data", Buffer.from(answer.body));
            res.emit("end");
          });
        },
        destroy: () => undefined,
      });
      return req;
    },
  };
});

vi.mock("../session-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-registry.js")>();
  return {
    ...actual,
    registerMessage: (entry: Parameters<typeof actual.registerMessage>[0]) => {
      steps.order.push(`register:${entry.messageId}`);
      return actual.registerMessage(entry);
    },
  };
});

vi.mock("../outbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../outbox.js")>()),
  spawnOutboxFlush: () => undefined,
}));

vi.mock("../tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tmux.js")>()),
  getCurrentTmuxPaneId: () => null,
  getCurrentTmuxSession: () => null,
}));

vi.mock("../reply-listener.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, logReplyListener: () => undefined };
});

// While set, a write under the open-question directory fails the way a full disk does.
const failRecords = vi.hoisted(() => ({ current: false }));
vi.mock("../../lib/atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: unknown[]) => {
      if (failRecords.current && String(args[0]).includes("notify-open")) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return (actual.atomicWriteFileSync as (...rest: unknown[]) => unknown)(...args);
    },
  };
});

const ECONNREFUSED = { error: "connect ECONNREFUSED 149.154.167.220:443" } as const;
const TELEGRAM_TARGET = "123456:chat-1";

let home: string;
let restoreEnv: () => void;

/** Removes the OMC_* variables and the Claude Code session variables, so the switches are the test's own. */
function isolateEnv(): () => void {
  const owned = (key: string): boolean => key.startsWith("OMC_") || key === "CLAUDE_CONFIG_DIR" || key === "CLAUDE_CODE_SESSION_ID";
  const saved = Object.entries(process.env).filter(([key]) => owned(key));
  for (const [key] of saved) delete process.env[key];
  return () => {
    for (const key of Object.keys(process.env)) if (owned(key)) delete process.env[key];
    for (const [key, value] of saved) process.env[key] = value;
  };
}

/** The notifications config: one Telegram chat, which the switch OMC_TELEGRAM=1 turns on. */
function writeConfig(): void {
  const raw = {
    notifications: {
      enabled: true,
      telegram: { enabled: true, botToken: "123456:TESTTOKEN", chatId: "chat-1" },
    },
  };
  writeFileSync(join(home, "claude", ".omc-config.json"), JSON.stringify(raw));
}

/** Every message the chat accepts gets this id; edits answer ok. */
function acceptWithMessageId(messageId: number): void {
  telegram.reply = (path) =>
    path.endsWith("/editMessageText")
      ? { status: 200, body: '{"ok":true,"result":{"message_id":1}}' }
      : { status: 200, body: JSON.stringify({ ok: true, result: { message_id: messageId } }) };
}

const method = (call: { path: string }): string => call.path.split("/").pop() ?? "";
const sends = (): Array<{ path: string; body: Record<string, unknown> }> => telegram.calls.filter((call) => method(call) === "sendMessage");
const edits = (): Array<{ path: string; body: Record<string, unknown> }> => telegram.calls.filter((call) => method(call) === "editMessageText");

const chatDir = (): string => join(outboxRoot(), "chat");
const alertDir = (): string => getGlobalOmcStatePath("notify-open");

function queueFiles(): string[] {
  const dir = chatDir();
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

function queuedEntry(): ChatEntry {
  return JSON.parse(readFileSync(join(chatDir(), queueFiles()[0]), "utf8")) as ChatEntry;
}

/** A question as the hook sends it, with its own session. */
const question = (sessionId = "s1"): Promise<DispatchResult> =>
  notify("ask-user-question", { sessionId, tmuxPaneId: "%7", message: "Question?" }) as Promise<DispatchResult>;

/** The worker, one pass, when a queued retry is due. */
const runLater = () => runChatOutbox({ once: true, now: () => Date.now() + 60_000 });

const telegramMessage = (messageId: string, text = "Question?") => ({
  platform: "telegram" as const,
  target: TELEGRAM_TARGET,
  event: "ask-user-question" as const,
  messageId,
  text,
});

beforeEach(() => {
  restoreEnv = isolateEnv();
  home = mkdtempSync(join(tmpdir(), "omc-open-alerts-"));
  mkdirSync(join(home, "claude"), { recursive: true });
  process.env.OMC_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  process.env.OMC_NOTIFY_OUTBOX = "1";
  process.env.OMC_TELEGRAM = "1";
  process.env.OMC_NOTIFY_VERBOSITY = "verbose";
  writeConfig();
  telegram.calls.length = 0;
  acceptWithMessageId(77);
  failRecords.current = false;
});

afterEach(() => {
  failRecords.current = false;
  restoreEnv();
  rmSync(home, { recursive: true, force: true });
});

describe("open questions with the chat queue on", () => {
  it("edits the question's message with the answered note when the question is answered", async () => {
    acceptWithMessageId(7);

    const result = await question();

    expect(result.results).toEqual([expect.objectContaining({ platform: "telegram", success: true, messageId: "7" })]);
    await settleAlert("ask:s1", "answered");

    expect(edits()).toHaveLength(1);
    expect(edits()[0].body).toMatchObject({ chat_id: "chat-1", message_id: 7 });
    expect(String(edits()[0].body.text)).toMatch(/\n\n✅ Answered\. No reply is needed\.$/);
  });

  it("sends nothing for a queued question that was answered before its send, and removes its entry", async () => {
    telegram.reply = () => ECONNREFUSED;

    await question();

    expect(queueFiles()).toHaveLength(1);
    expect(queuedEntry().alert).toEqual({ subject: "ask:s1", id: expect.any(String) });
    await settleAlert("ask:s1", "answered");
    const requestsBefore = telegram.calls.length;

    const report = await runLater();

    expect(telegram.calls.length).toBe(requestsBefore);
    expect(queueFiles()).toEqual([]);
    expect(report).toMatchObject({ sent: 0 });
  });

  it("sends the second question before the first one's message is edited with the closed note", async () => {
    acceptWithMessageId(7);
    await question();
    acceptWithMessageId(8);
    await question();

    expect(telegram.calls.map(method)).toEqual(["sendMessage", "sendMessage", "editMessageText"]);
    expect(edits()[0].body).toMatchObject({ message_id: 7 });
    expect(String(edits()[0].body.text)).toMatch(/\n\nClosed\. No reply is needed\.$/);
  });

  it("returns false from addAlertMessages when the question was settled during the send, and no request for a stale id", async () => {
    const first = openAlert("ask:s1", ["s1"]);
    expect(addAlertMessages("ask:s1", first.id, [telegramMessage("7")])).toBe(true);
    const second = openAlert("ask:s1", ["s1"]);
    await settleAlert("ask:s1", "answered", { id: first.id });

    expect(telegram.calls).toHaveLength(0);
    expect(isAlertOpen("ask:s1", second.id)).toBe(true);

    await settleAlert("ask:s1", "closed");
    expect(addAlertMessages("ask:s1", second.id, [telegramMessage("8")])).toBe(false);
  });

  it("keeps the notification going when the record cannot be written, and sends it unrecorded", async () => {
    failRecords.current = true;
    acceptWithMessageId(7);

    const result = await question();

    expect(result.anySuccess).toBe(true);
    expect(sends()).toHaveLength(1);
    await settleAlert("ask:s1", "answered");
    expect(edits()).toHaveLength(0);
  });

  it("notes the question it closes after the reply register holds the message of the new question", async () => {
    acceptWithMessageId(7);
    await question();
    steps.order.length = 0;
    acceptWithMessageId(8);

    await question();

    expect(steps.order).toEqual(["sendMessage", "register:8", "editMessageText"]);
    expect(edits()[0].body).toMatchObject({ message_id: 7 });
  });

  it("notes a question closed during its queued send at the end of the run, after the next part is sent", async () => {
    telegram.reply = () => ECONNREFUSED;
    await question("s1");
    await question("s2");
    expect(queueFiles()).toHaveLength(2);

    let nextMessageId = 7;
    telegram.reply = (path) => {
      if (path.endsWith("/editMessageText")) return { status: 200, body: '{"ok":true,"result":{"message_id":1}}' };
      const messageId = nextMessageId++;
      // The first queued question is settled while its own message is on its way.
      if (messageId === 7) void settleAlert("ask:s1", "answered");
      return { status: 200, body: JSON.stringify({ ok: true, result: { message_id: messageId } }) };
    };
    steps.order.length = 0;

    await runLater();

    expect(steps.order).toEqual(["sendMessage", "register:7", "sendMessage", "register:8", "editMessageText"]);
    expect(edits()).toHaveLength(1);
    expect(edits()[0].body).toMatchObject({ chat_id: "chat-1", message_id: 7 });
    expect(String(edits()[0].body.text)).toMatch(/\n\nClosed\. No reply is needed\.$/);
  });

  it("edits a question with its text as sent, taking out only the formatter's markers", async () => {
    acceptWithMessageId(7);
    const message = [
      "**Question:** Use **kwargs** or `2 ** 10`?",
      "",
      "Claude is waiting for your response.",
      "",
      "**tmux:** `main` | **project:** `proj`",
    ].join("\n");
    await notify("ask-user-question", { sessionId: "s1", tmuxPaneId: "%7", message });

    await settleAlert("ask:s1", "answered");

    expect(String(edits()[0].body.text)).toBe(
      "Question: Use **kwargs** or `2 ** 10`?\n\nClaude is waiting for your response.\n\ntmux: main | project: proj\n\n✅ Answered. No reply is needed.",
    );
  });

  it("notes a question closed during its send before the worker sleeps for another chat's retry", async () => {
    telegram.reply = () => ECONNREFUSED;
    await question("s1");
    writeFileSync(
      join(home, "claude", ".omc-config.json"),
      JSON.stringify({
        notifications: {
          enabled: true,
          telegram: { enabled: true, botToken: "123456:TESTTOKEN", chatId: "chat-1" },
          "discord-bot": { enabled: true, botToken: "tok-d", channelId: "chan-d" },
        },
      }),
    );
    // The other chat's message waits for a retry for ten minutes, so the worker sleeps while the question's message is sent.
    expect(
      enqueueChat({
        purpose: "alert",
        platform: "discord-bot",
        target: "chan-d",
        event: "session-end",
        ownerSessionId: "s2",
        sessionIds: ["s2"],
        parts: ["Other chat"],
        failed: { delivered: "no", afterMs: 600_000 },
      }),
    ).toBe(true);
    telegram.reply = (path) => {
      if (path.endsWith("/editMessageText")) return { status: 200, body: '{"ok":true,"result":{"message_id":1}}' };
      // The question is answered while its own message is on its way.
      void settleAlert("ask:s1", "answered");
      return { status: 200, body: '{"ok":true,"result":{"message_id":7}}' };
    };
    const editsAtSleep: number[] = [];
    const stop = new Error("stop at the first wait");

    await expect(
      runChatOutbox({
        now: () => Date.now() + 60_000,
        sleep: async () => {
          editsAtSleep.push(edits().length);
          throw stop;
        },
      }),
    ).rejects.toBe(stop);

    expect(editsAtSleep).toEqual([1]);
    expect(edits()).toHaveLength(1);
    expect(edits()[0].body).toMatchObject({ chat_id: "chat-1", message_id: 7 });
    expect(String(edits()[0].body.text)).toMatch(/\n\nClosed\. No reply is needed\.$/);
  });

  it("keeps the delayed line of a late question as sent, and notes the answer under it", async () => {
    telegram.reply = () => ECONNREFUSED;
    await question();
    acceptWithMessageId(7);
    const queuedAt = Date.parse(queuedEntry().queuedAt);

    // The first try failed; the retry runs more than ten minutes after the question was queued, so the message is late.
    await runChatOutbox({ once: true, now: () => queuedAt + 11 * 60_000 });

    expect(String(sends().at(-1)?.body.text)).toMatch(/^Delayed message, first tried at \d\d:\d\d\.\nQuestion\?$/);
    await settleAlert("ask:s1", "answered");

    expect(edits()).toHaveLength(1);
    expect(edits()[0].body).toMatchObject({ chat_id: "chat-1", message_id: 7 });
    expect(String(edits()[0].body.text)).toMatch(/^Delayed message, first tried at \d\d:\d\d\.\nQuestion\?\n\n✅ Answered\. No reply is needed\.$/);
  });

  it("edits a human-ask as sent: its identifiers and fences go, its question and answer command stay as they are", async () => {
    const subject = "ask:run-1:act-1";
    const opened = openAlert(subject, ["run-1"]);
    const text = [
      "Question from graph run `run-1` (node `ask`).",
      "",
      "```",
      "Use `make` or **bold** here?",
      "```",
      "",
      "Fields:",
      "```",
      "- env (enum, required: staging | prod)",
      "```",
      "",
      "Deadline: 2027-01-07T00:00:00.000Z",
      "Answer: `omc graph approvals answer run-1 act-1 --input answer.json`",
    ].join("\n");
    expect(
      addAlertMessages(subject, opened.id, [
        { platform: "telegram", target: TELEGRAM_TARGET, event: "human-ask", messageId: "7", text },
      ]),
    ).toBe(true);

    await settleAlert(subject, "answered");

    expect(String(edits()[0].body.text)).toBe(
      [
        "Question from graph run run-1 (node ask).",
        "",
        "Use `make` or **bold** here?",
        "",
        "Fields:",
        "- env (enum, required: staging | prod)",
        "",
        "Deadline: 2027-01-07T00:00:00.000Z",
        "Answer: `omc graph approvals answer run-1 act-1 --input answer.json`",
        "",
        "✅ Answered. No reply is needed.",
      ].join("\n"),
    );
  });

  it("edits an approval-request as sent: its first line's identifiers lose their grave accents, its prompt stays as it is", async () => {
    const subject = "approval:run-2:act-2";
    const opened = openAlert(subject, ["run-2"]);
    const text = [
      "🔔 Approval required for graph run `run-2` (node `deploy`, activation `act-2`).",
      "",
      "Deploy `app` with **flags** and:",
      "```",
      'Reply "approved" or "denied" to decide, or run: omc graph approvals decide run-2 act-2 <approved|denied>',
    ].join("\n");
    expect(
      addAlertMessages(subject, opened.id, [
        { platform: "telegram", target: TELEGRAM_TARGET, event: "approval-request", messageId: "7", text },
      ]),
    ).toBe(true);

    await settleAlert(subject, "answered");

    expect(String(edits()[0].body.text)).toBe(
      [
        "🔔 Approval required for graph run run-2 (node deploy, activation act-2).",
        "",
        "Deploy `app` with **flags** and:",
        "```",
        'Reply "approved" or "denied" to decide, or run: omc graph approvals decide run-2 act-2 <approved|denied>',
        "",
        "✅ Answered. No reply is needed.",
      ].join("\n"),
    );
  });

  it("takes the identifiers out of the first line of a late approval, behind its task label and delayed line", async () => {
    const subject = "approval:run-3:act-3";
    const opened = openAlert(subject, ["run-3"]);
    const text = [
      "[build] Delayed message, first tried at 09:15.",
      "🔔 Approval required for graph run `run-3` (node `deploy`, activation `act-3`).",
      "",
      "Deploy?",
    ].join("\n");
    expect(
      addAlertMessages(subject, opened.id, [
        { platform: "telegram", target: TELEGRAM_TARGET, event: "approval-request", messageId: "7", text },
      ]),
    ).toBe(true);

    await settleAlert(subject, "answered");

    expect(String(edits()[0].body.text)).toBe(
      [
        "[build] Delayed message, first tried at 09:15.",
        "🔔 Approval required for graph run run-3 (node deploy, activation act-3).",
        "",
        "Deploy?",
        "",
        "✅ Answered. No reply is needed.",
      ].join("\n"),
    );
  });

  it("keeps the task label of a one-part question in its edit when the chat has several tasks", async () => {
    process.env.OMC_CHAT_SESSIONS = "1";
    const key: ChatTaskKey = { channel: "telegram", chatId: "chat-1", senderId: "42" };
    updateChatTasks(key, (record) => {
      addChatTask(record, { name: "build", paneId: "%7", server: "4100:1795000000", state: "active" });
      addChatTask(record, { name: "docs", paneId: "%8", server: "4100:1795000000", state: "active" });
    });
    acceptWithMessageId(7);
    await question();

    await settleAlert("ask:s1", "answered");

    expect(String(edits()[0].body.text)).toBe("[build] Question?\n\n✅ Answered. No reply is needed.");
  });
});

describe("open questions without the switch", () => {
  it("writes nothing to disk, neither for a sent question nor for a failed one", async () => {
    delete process.env.OMC_NOTIFY_OUTBOX;

    acceptWithMessageId(7);
    await question();
    telegram.reply = () => ECONNREFUSED;
    await question("s2");

    expect(existsSync(alertDir())).toBe(false);
    expect(existsSync(outboxRoot())).toBe(false);
  });
});
