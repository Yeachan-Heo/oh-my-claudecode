import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { SessionMapping } from "../session-registry.js";

const { stateRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  return { stateRoot: mkdtempSync(join(tmpdir(), "omc-reply-text-state-")) };
});

vi.mock("../../utils/paths.js", async (importOriginal) => {
  const { join } = await import("path");
  return {
    ...(await importOriginal<typeof import("../../utils/paths.js")>()),
    getGlobalOmcStateRoot: () => stateRoot,
    getGlobalOmcStatePath: (...segments: string[]) => join(stateRoot, ...segments),
  };
});
vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: vi.fn(() => ""),
}));
vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
  providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
  capturePaneContent: vi.fn(() => FRAMED),
  sendToPane: vi.fn((_paneId: string, _text: string, _pressEnter?: boolean) => true),
  sendToPaneOutcome: vi.fn(() => "delivered"),
}));

import {
  composeInboundText,
  injectReply,
  injectReplyResult,
  processSlackSocketMessage,
  RateLimiter,
  SlackConnectionStateTracker,
  type ReplyListenerDaemonConfig,
  type ReplyListenerState,
} from "../reply-listener.js";
import { replyTextFileEnabled, saveReplyText } from "../reply-text-file.js";
import { capturePaneContent, providerRunningInPaneAsync, sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";
import { tmuxExec } from "../../cli/tmux-utils.js";

const PANE = "%7";
const RULE = "─".repeat(40);
// The agent's input field between two rules, as Claude Code draws it
const FRAMED = `Claude Code session output\n${RULE}\n❯ \n${RULE}\n`;
const ASK_USER_QUESTION = readFileSync(
  new URL("../../operate/__tests__/fixtures/pane-frames/ask-user-question.txt", import.meta.url),
  "utf8",
);
const ENV_KEYS = ["OMC_REPLY_TEXT_FILE", "OMC_REPLY_STOP"] as const;

let projectDir: string;
const savedEnv = new Map<string, string | undefined>();

function configWith(overrides: Partial<ReplyListenerDaemonConfig> = {}): ReplyListenerDaemonConfig {
  return {
    enabled: true,
    pollIntervalMs: 3000,
    maxMessageLength: 500,
    rateLimitPerMinute: 10,
    includePrefix: false,
    authorizedDiscordUserIds: [],
    authorizedSlackUserIds: [],
    ...overrides,
  } as ReplyListenerDaemonConfig;
}

function mappingWith(overrides: Partial<SessionMapping> = {}): SessionMapping {
  return {
    platform: "telegram",
    messageId: "om_1",
    sessionId: "session-1",
    tmuxPaneId: PANE,
    tmuxSessionName: "work",
    event: "session-end",
    createdAt: "2026-12-30T10:00:00.000Z",
    projectPath: projectDir,
    ...overrides,
  } as SessionMapping;
}

const repliesDir = () => join(projectDir, ".omc", "inbox", "replies");
/** The path in the line `[message: <path>] ...` of a typed text. */
const pathIn = (typed: string) => /\[message: (.+?)\] /.exec(typed)?.[1] ?? "";
const typedSent = () => vi.mocked(sendToPane).mock.calls[0][1];
/** The arguments of the send-keys calls after the target, one entry per key or literal. */
const keysSent = () =>
  vi
    .mocked(tmuxExec)
    .mock.calls.map(([args]) => args)
    .filter((args) => args[0] === "send-keys")
    .map((args) => args.slice(3));

afterAll(() => {
  rmSync(stateRoot, { recursive: true, force: true });
});

describe("reply text file", () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    process.env.OMC_REPLY_TEXT_FILE = "1";
    delete process.env.OMC_REPLY_STOP;
    projectDir = mkdtempSync(join(tmpdir(), "omc-reply-text-"));
    vi.mocked(sendToPane).mockClear();
    vi.mocked(tmuxExec).mockClear().mockImplementation(() => "");
    vi.mocked(capturePaneContent).mockImplementation(() => FRAMED);
    vi.mocked(providerRunningInPaneAsync).mockResolvedValue(true);
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(join(stateRoot, "notify"), { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // The rows of the acceptance table, limit 500 unless the row says otherwise

  it("types one line with the path of a file that holds the whole multi-line reply", async () => {
    expect(await injectReply(PANE, "one\ntwo $(x)", "telegram", configWith(), mappingWith())).toBe(true);

    expect(sendToPane).toHaveBeenCalledTimes(1);
    const typed = typedSent();
    expect(typed).not.toContain("\n");
    expect(typed).toContain("[message: ");
    expect(readFileSync(pathIn(typed), "utf-8")).toBe("one\ntwo $(x)");
  });

  it("saves 3000 characters in full and types none of them", async () => {
    expect(await injectReply(PANE, "x".repeat(3000), "telegram", configWith(), mappingWith())).toBe(true);

    const typed = typedSent();
    expect(readFileSync(pathIn(typed), "utf-8")).toHaveLength(3000);
    expect(typed).not.toContain("x".repeat(21));
  });

  it("types the full path when the limit is 20 characters", async () => {
    expect(
      await injectReply(PANE, "x".repeat(3000), "telegram", configWith({ maxMessageLength: 20 }), mappingWith()),
    ).toBe(true);

    const typed = typedSent();
    const path = pathIn(typed);
    expect(path).toMatch(/reply-[0-9a-f]{16}\.txt$/);
    expect(readFileSync(path, "utf-8")).toHaveLength(3000);
  });

  it("types a short reply with its prefix and writes no file", async () => {
    expect(
      await injectReply(PANE, "short reply", "telegram", configWith({ includePrefix: true }), mappingWith()),
    ).toBe(true);

    expect(typedSent()).toBe("[reply:telegram] short reply");
    expect(existsSync(repliesDir())).toBe(false);
  });

  it("types the answer to a question with three options as three Down keys, Enter, the path and Enter", async () => {
    vi.mocked(capturePaneContent).mockImplementation(() => ASK_USER_QUESTION);
    const mapping = mappingWith({ event: "ask-user-question", askUserQuestionOptionCount: 3 });

    expect(await injectReply(PANE, "first line\nsecond line", "telegram", configWith(), mapping)).toBe(true);

    const keys = keysSent();
    expect(keys).toHaveLength(6);
    expect(keys.slice(0, 4)).toEqual([["Down"], ["Down"], ["Down"], ["Enter"]]);
    expect(keys[4][0]).toBe("-l");
    expect(keys[4][1]).toContain("[message: ");
    expect(readFileSync(pathIn(keys[4][1]), "utf-8")).toBe("first line\nsecond line");
    expect(keys[5]).toEqual(["Enter"]);
  });

  it("keeps the paths of both attachments in the typed text, next to the path of the reply", async () => {
    const text = composeInboundText("first\nsecond", ["[image: /tmp/a.png]", "[file: /tmp/b.pdf]"]);

    expect(await injectReply(PANE, text, "telegram", configWith(), mappingWith())).toBe(true);

    const typed = typedSent();
    expect(typed).toContain("/tmp/a.png");
    expect(typed).toContain("/tmp/b.pdf");
    expect(readFileSync(pathIn(typed), "utf-8")).toBe("first\nsecond");
  });

  it("cuts a 600-character one-line route reply to the limit and writes no file", async () => {
    expect(await injectReply(PANE, "x".repeat(600), "telegram", configWith())).toBe(true);

    const typed = typedSent();
    expect(typed).toHaveLength(500);
    expect(typed).not.toContain("[message:");
    expect(vi.mocked(tmuxExec).mock.calls.some(([args]) => args[0] === "display-message")).toBe(false);
  });

  it("types nothing and writes no file when the pane runs a shell", async () => {
    vi.mocked(providerRunningInPaneAsync).mockResolvedValue(false);

    expect(await injectReply(PANE, "first\nsecond", "telegram", configWith(), mappingWith())).toBe(false);

    expect(sendToPane).not.toHaveBeenCalled();
    expect(existsSync(repliesDir())).toBe(false);
  });

  it("returns false and sends nothing when the reply file cannot be written", async () => {
    // the project's .omc is a file, so the inbox cannot be created under it
    writeFileSync(join(projectDir, ".omc"), "not a directory");

    expect(await injectReply(PANE, "x".repeat(600), "telegram", configWith(), mappingWith())).toBe(false);

    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("with OMC_REPLY_TEXT_FILE=0 types the multi-line reply on one line, as before", async () => {
    process.env.OMC_REPLY_TEXT_FILE = "0";

    expect(await injectReply(PANE, "line one\nline two", "telegram", configWith(), mappingWith())).toBe(true);

    expect(typedSent()).toBe("line one line two");
    expect(existsSync(repliesDir())).toBe(false);
  });

  it("without OMC_REPLY_TEXT_FILE types the multi-line reply on one line, as before, and writes no file", async () => {
    delete process.env.OMC_REPLY_TEXT_FILE;

    expect(await injectReply(PANE, "line one\nline two", "telegram", configWith(), mappingWith())).toBe(true);

    expect(typedSent()).toBe("line one line two");
    expect(existsSync(repliesDir())).toBe(false);
  });

  // Routes (no mapping) and the file itself

  it("saves a multi-line route reply cut to the limit, in the inbox of the pane's directory", async () => {
    vi.mocked(tmuxExec).mockImplementation((args: string[]) =>
      args[0] === "display-message" ? `${projectDir}\n` : "",
    );

    expect(await injectReply(PANE, `${"a".repeat(600)}\nb`, "telegram", configWith())).toBe(true);

    const typed = typedSent();
    expect(pathIn(typed).startsWith(repliesDir())).toBe(true);
    expect(readFileSync(pathIn(typed), "utf-8")).toBe("a".repeat(500));
  });

  it("a route whose pane cannot be asked saves its reply in the global reply directory", async () => {
    vi.mocked(tmuxExec).mockImplementation(() => {
      throw new Error("no server running");
    });

    expect(await injectReply(PANE, "first\nsecond", "telegram", configWith())).toBe(true);

    const path = pathIn(typedSent());
    expect(path.startsWith(join(stateRoot, "notify", "replies"))).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("first\nsecond");
  });

  it("a multi-line Slack reply from an authorized user is saved in the inbox of the pane's directory", async () => {
    vi.mocked(tmuxExec).mockImplementation((args: string[]) =>
      args[0] === "display-message" ? `${projectDir}\n` : "",
    );
    const message = JSON.stringify({
      type: "events_api",
      envelope_id: "E1",
      payload: { event: { type: "message", user: "U_OWNER", text: "line one\nline two", ts: "1700000000.000100" } },
    });
    const connection = new SlackConnectionStateTracker();
    connection.onAuthenticated();
    const state = { errors: 0, messagesInjected: 0 } as unknown as ReplyListenerState;

    const result = await processSlackSocketMessage(
      message,
      connection,
      PANE,
      configWith({ authorizedSlackUserIds: ["U_OWNER"] }),
      state,
      new RateLimiter(10),
    );

    expect(result.injected).toBe(true);
    const typed = typedSent();
    expect(pathIn(typed).startsWith(repliesDir())).toBe(true);
    expect(readFileSync(pathIn(typed), "utf-8")).toBe("line one\nline two");
  });

  it("injectReplyResult reports the delivery and types the path of the file", async () => {
    expect(await injectReplyResult(PANE, "first\nsecond", "telegram", configWith(), mappingWith())).toBe("delivered");

    expect(readFileSync(pathIn(typedSent()), "utf-8")).toBe("first\nsecond");
  });

  it("types the Feishu envelope header in the pane and saves only the message body", async () => {
    const envelope = "[Feishu | ou_1 | oc_1 | 2026-12-31T03:00:00.000Z] first line\nsecond line";

    expect(await injectReply(PANE, envelope, "feishu", configWith(), mappingWith())).toBe(true);

    const typed = typedSent();
    expect(typed).toContain("[Feishu | ou_1 | oc_1 | 2026-12-31T03:00:00.000Z]");
    expect(typed).not.toContain("first line");
    expect(readFileSync(pathIn(typed), "utf-8")).toBe("first line\nsecond line");
  });

  it("is on only with OMC_REPLY_TEXT_FILE=1; unset, 0 and any other value leave it off", () => {
    expect(replyTextFileEnabled({})).toBe(false);
    expect(replyTextFileEnabled({ OMC_REPLY_TEXT_FILE: "1" })).toBe(true);
    expect(replyTextFileEnabled({ OMC_REPLY_TEXT_FILE: "0" })).toBe(false);
    expect(replyTextFileEnabled({ OMC_REPLY_TEXT_FILE: "" })).toBe(false);
    expect(replyTextFileEnabled({ OMC_REPLY_TEXT_FILE: "true" })).toBe(false);
  });

  it("writes the same text to the same file, with owner-only modes and normalized line ends", () => {
    const dir = join(projectDir, "replies");

    const first = saveReplyText(dir, "a\r\nb\rc\u0007");
    const second = saveReplyText(dir, "a\nb\nc");

    expect(second).toBe(first);
    expect(readFileSync(first, "utf-8")).toBe("a\nb\nc");
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("removes reply files older than seven days and keeps the others", () => {
    const dir = join(projectDir, "replies");
    mkdirSync(dir, { recursive: true });
    const old = join(dir, "reply-0000000000000000.txt");
    const notReply = join(dir, "notes.txt");
    writeFileSync(old, "old");
    writeFileSync(notReply, "keep");
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(old, eightDaysAgo, eightDaysAgo);
    utimesSync(notReply, eightDaysAgo, eightDaysAgo);

    const saved = saveReplyText(dir, "fresh reply");

    expect(existsSync(old)).toBe(false);
    expect(existsSync(saved)).toBe(true);
    expect(existsSync(notReply)).toBe(true);
  });
});
