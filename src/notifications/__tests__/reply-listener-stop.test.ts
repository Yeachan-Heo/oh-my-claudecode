/**
 * Tests for the /stop reply command in src/notifications/reply-listener.ts.
 *
 * With OMC_REPLY_STOP=1 a reply that is exactly "/stop" sends Escape to the
 * session (tmux send-keys or the Herdr agent surface) instead of typing text.
 * tmux, the Herdr engine and the session registry are module-mocked; the
 * shared sanitization (buildReplyInjectionSteps) runs for real.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  tmuxExec: vi.fn(),
  capturePaneContent: vi.fn(),
  sendToPane: vi.fn(),
  captureHerdrWorkerPane: vi.fn(),
  herdrSendKey: vi.fn(),
  herdrSendPrompt: vi.fn(),
  removeMessagesByPane: vi.fn(),
}));

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../cli/tmux-utils.js")>();
  return { ...actual, tmuxExec: mocks.tmuxExec };
});

vi.mock("../../features/rate-limit-wait/tmux-detector.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../features/rate-limit-wait/tmux-detector.js")>();
  return {
    ...actual,
    providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
    capturePaneContent: mocks.capturePaneContent,
    sendToPane: mocks.sendToPane,
  };
});

vi.mock("../../team/herdr-session.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../team/herdr-session.js")>();
  return {
    ...actual,
    captureHerdrWorkerPane: mocks.captureHerdrWorkerPane,
    herdrSendKey: mocks.herdrSendKey,
    herdrSendPrompt: mocks.herdrSendPrompt,
  };
});

vi.mock("../session-registry.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../session-registry.js")>();
  return {
    ...actual,
    removeMessagesByPane: mocks.removeMessagesByPane,
  };
});

import {
  createMinimalDaemonEnv,
  injectReply,
  isStopCommand,
  replyConfirmationText,
} from "../reply-listener.js";

const config = {
  includePrefix: false,
  maxMessageLength: 500,
} as unknown as Parameters<typeof injectReply>[3];

const ESCAPE_CALL = [
  ["send-keys", "-t", "%3", "Escape"],
  { stripTmux: true, timeout: 2000 },
];

describe("isStopCommand", () => {
  it("matches only a trimmed, case-insensitive /stop", () => {
    expect(isStopCommand(" /Stop ")).toBe(true);
    expect(isStopCommand("/STOP")).toBe(true);
    expect(isStopCommand("stop")).toBe(false);
    expect(isStopCommand("please stop")).toBe(false);
    expect(isStopCommand("/stopnow")).toBe(false);
  });
});

describe("replyConfirmationText", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("confirms an interrupt only for /stop when OMC_REPLY_STOP=1", () => {
    process.env.OMC_REPLY_STOP = "1";
    expect(replyConfirmationText("/stop")).toBe("Interrupt sent to the session.");
    expect(replyConfirmationText("please stop")).toBe("Injected into Claude Code session.");
  });

  it("keeps the injection confirmation when OMC_REPLY_STOP is unset", () => {
    delete process.env.OMC_REPLY_STOP;
    expect(replyConfirmationText("/stop")).toBe("Injected into Claude Code session.");
  });
});

describe("injectReply with OMC_REPLY_STOP=1", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, OMC_REPLY_STOP: "1" };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("sends a single Escape to a tmux pane and types nothing", async () => {
    mocks.capturePaneContent.mockReturnValue("Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n");
    mocks.tmuxExec.mockReturnValue("");

    await expect(injectReply("%3", "/stop", "telegram", config)).resolves.toBe(true);

    expect(mocks.tmuxExec).toHaveBeenCalledTimes(1);
    expect(mocks.tmuxExec).toHaveBeenCalledWith(...ESCAPE_CALL);
    expect(mocks.tmuxExec.mock.calls.some(([args]) => args.includes("-l"))).toBe(false);
    expect(mocks.sendToPane).not.toHaveBeenCalled();
  });

  it("returns false when tmux rejects the Escape key", async () => {
    mocks.capturePaneContent.mockReturnValue("Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n");
    mocks.tmuxExec.mockImplementation(() => {
      throw new Error("no server running");
    });

    await expect(injectReply("%3", "/stop", "telegram", config)).resolves.toBe(false);
  });

  it("does not send Escape to an empty tmux pane", async () => {
    mocks.capturePaneContent.mockReturnValue("");

    await expect(injectReply("%3", "/stop", "telegram", config)).resolves.toBe(false);

    expect(mocks.tmuxExec).not.toHaveBeenCalled();
    expect(mocks.removeMessagesByPane).toHaveBeenCalledWith("%3");
  });

  it("sends Escape through the Herdr agent surface without typing a prompt", async () => {
    mocks.herdrSendKey.mockResolvedValue(undefined);

    await expect(injectReply("w9:p1", "/stop", "discord", config)).resolves.toBe(true);

    expect(mocks.herdrSendKey).toHaveBeenCalledWith("w9:p1", "esc");
    expect(mocks.herdrSendPrompt).not.toHaveBeenCalled();
    expect(mocks.captureHerdrWorkerPane).not.toHaveBeenCalled();
  });

  it("returns false when the Herdr agent surface rejects the key", async () => {
    mocks.herdrSendKey.mockRejectedValue(new Error("agent_not_found"));

    await expect(injectReply("w9:p1", "/stop", "discord", config)).resolves.toBe(false);
  });

  it("pastes a reply that only contains the word stop as ordinary text", async () => {
    mocks.capturePaneContent.mockReturnValue("Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n");
    mocks.sendToPane.mockReturnValue(true);

    await expect(injectReply("%3", "please stop", "telegram", config)).resolves.toBe(true);

    expect(mocks.sendToPane).toHaveBeenCalledWith("%3", "please stop", true);
    expect(mocks.tmuxExec).not.toHaveBeenCalled();
  });
});

describe("injectReply without OMC_REPLY_STOP", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.OMC_REPLY_STOP;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("pastes /stop as ordinary text", async () => {
    mocks.capturePaneContent.mockReturnValue("Claude Code session output\n" + "─".repeat(40) + "\n❯ \n" + "─".repeat(40) + "\n");
    mocks.sendToPane.mockReturnValue(true);

    await expect(injectReply("%3", "/stop", "telegram", config)).resolves.toBe(true);

    expect(mocks.sendToPane).toHaveBeenCalledWith("%3", "/stop", true);
    expect(mocks.tmuxExec).not.toHaveBeenCalled();
  });
});

describe("createMinimalDaemonEnv with OMC_REPLY_STOP", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("forwards the switch to the daemon child", () => {
    process.env.OMC_REPLY_STOP = "1";
    expect(createMinimalDaemonEnv().OMC_REPLY_STOP).toBe("1");
  });
});
