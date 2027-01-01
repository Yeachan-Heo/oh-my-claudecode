import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The platform stub: the dispatcher records the message it would send.
type DispatchCall = [unknown, string, { message: string; lastAssistantMessage?: string }, unknown];
const mockDispatch = vi.fn<(...args: DispatchCall) => Promise<unknown>>(async () => ({
  anySuccess: false,
  results: [],
}));
vi.mock("../dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dispatcher.js")>()),
  dispatchNotifications: (...args: DispatchCall) => mockDispatch(...args),
}));

const CONFIG = {
  enabled: true,
  "discord-bot": { enabled: true, botToken: "test-token", channelId: "test-channel" },
};
const mockGetNotificationConfig = vi.fn<() => unknown>(() => CONFIG);
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getNotificationConfig: () => mockGetNotificationConfig(),
  isEventEnabled: () => true,
}));

vi.mock("../tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tmux.js")>()),
  getCurrentTmuxPaneId: () => "%42",
  getCurrentTmuxSession: () => "main",
}));

const mockCapturePaneContent = vi.fn<(paneId: string, lines?: number) => string>(
  () => "$ npm test\nAll tests passed",
);
vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>()),
  providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
  capturePaneContent: (paneId: string, lines?: number) => mockCapturePaneContent(paneId, lines),
}));

import { notify } from "../index.js";

async function idleMessage(data: { lastAssistantMessage?: string }): Promise<string> {
  await notify("session-idle", { sessionId: "s", ...data });
  expect(mockDispatch).toHaveBeenCalledTimes(1);
  return mockDispatch.mock.calls[0][2].message;
}

describe("session-idle carries the last assistant reply", () => {
  let fixtureHome: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    fixtureHome = mkdtempSync(join(tmpdir(), "omc-idle-last-reply-"));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = fixtureHome;
    process.env.USERPROFILE = fixtureHome;
    process.env.OMC_NOTIFY_VERBOSITY = "session";
    process.env.OMC_NOTIFY_LAST_REPLY = "1";
    delete process.env.OMC_REDACT_KEY_SHAPES;
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.OMC_NOTIFY_VERBOSITY;
    delete process.env.OMC_NOTIFY_LAST_REPLY;
    delete process.env.OMC_REDACT_KEY_SHAPES;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    rmSync(fixtureHome, { recursive: true, force: true });
  });

  it("shows the reply in place of the pane tail at a level that includes the tail", async () => {
    const message = await idleMessage({ lastAssistantMessage: "Gotowe: 3 pliki" });
    expect(message).toContain("Gotowe: 3 pliki");
    expect(message).not.toContain("Recent output");
    expect(mockCapturePaneContent).not.toHaveBeenCalled();
  });

  it("sends no reply and keeps the pane tail when OMC_NOTIFY_LAST_REPLY is unset", async () => {
    delete process.env.OMC_NOTIFY_LAST_REPLY;
    const message = await idleMessage({ lastAssistantMessage: "Gotowe: 3 pliki" });
    expect(message).not.toContain("Gotowe");
    expect(message).not.toContain("Last reply");
    expect(message).toContain("**Recent output:**");
    expect(message).toContain("All tests passed");
    expect(mockDispatch.mock.calls[0][2].lastAssistantMessage).toBeUndefined();
  });

  it("keeps the pane tail when there is no reply", async () => {
    const message = await idleMessage({});
    expect(message).toContain("**Recent output:**");
    expect(message).toContain("All tests passed");
    expect(message).not.toContain("Last reply");
  });

  // Before the fix the 1500th unit was the high half of an emoji, so the sent reply ended in a lone surrogate.
  it("does not leave a lone surrogate when the cut falls inside an emoji", async () => {
    await notify("session-idle", { sessionId: "s", lastAssistantMessage: "x".repeat(1499) + "😀y" });
    expect(mockDispatch.mock.calls[0][2].lastAssistantMessage).toBe("x".repeat(1499));
  });

  it("cuts the reply to 1500 characters", async () => {
    const message = await idleMessage({ lastAssistantMessage: "x".repeat(5000) });
    expect(message).toContain("x".repeat(1500));
    expect(message).not.toContain("x".repeat(1501));
  });

  it("keeps a reply with an unclosed code fence and unmatched underscores inside one code block", async () => {
    // Telegram parses the text as Markdown: an unmatched _ or an open ``` makes it reject the message (HTTP 400).
    const message = await idleMessage({ lastAssistantMessage: "Zrobione: `my_var` i ```ts\nconst a_b = 1;" });
    expect(message).toContain("**Last reply:**\n```\nZrobione: `my_var` i '''ts\nconst a_b = 1;\n```");
    expect(message.split("```").length - 1).toBe(2);
  });

  it("leaves the reply out at a level without the pane tail", async () => {
    process.env.OMC_NOTIFY_VERBOSITY = "minimal";
    const message = await idleMessage({ lastAssistantMessage: "Gotowe: 3 pliki" });
    expect(message).not.toContain("Gotowe");
    expect(message).not.toContain("Last reply");
  });

  it("masks key shapes in the reply when OMC_REDACT_KEY_SHAPES=1", async () => {
    process.env.OMC_REDACT_KEY_SHAPES = "1";
    const message = await idleMessage({ lastAssistantMessage: "klucz sk-ant-abc123def456 koniec" });
    expect(message).toContain("klucz sk-");
    expect(message).not.toContain("abc123def456");
  });

  it("keeps the words bot and robot in the reply as prose", async () => {
    const message = await idleMessage({ lastAssistantMessage: "I fixed the telegram bot handler and the chatbot framework; a robot arm too" });
    expect(message).toContain("I fixed the telegram bot handler and the chatbot framework; a robot arm too");
  });

  it("masks a Bot value in the reply when it has the shape of a token", async () => {
    const message = await idleMessage({ lastAssistantMessage: "token Bot 7f83B2kd9LpQw0rT5vXy1zAa koniec" });
    expect(message).toContain("token Bot ****");
    expect(message).not.toContain("7f83B2kd9LpQw0rT5vXy1zAa");
  });

  it("masks the token shapes that are always on", async () => {
    const message = await idleMessage({ lastAssistantMessage: "klucz sk-ant-api03-abcdefghijklmnop koniec" });
    expect(message).toContain("klucz sk-ant-api****");
    expect(message).not.toContain("abcdefghijklmnop");
  });

  it("masks a short Bearer value in the reply", async () => {
    const message = await idleMessage({ lastAssistantMessage: "header Bearer abc123xyz koniec" });
    expect(message).toContain("header Bearer **** koniec");
    expect(message).not.toContain("abc123xyz");
  });
});
