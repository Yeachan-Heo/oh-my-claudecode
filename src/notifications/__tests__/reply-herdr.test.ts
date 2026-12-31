/**
 * Tests for Herdr reply routing in src/notifications/reply-listener.ts.
 *
 * The Herdr engine and the session registry are module-mocked; the shared
 * sanitization (buildReplyInjectionSteps) runs for real.
 */

import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const herdrMocks = vi.hoisted(() => ({
  captureHerdrWorkerPane: vi.fn(),
  herdrSendPrompt: vi.fn(),
  isHerdrWorkerAlive: vi.fn(),
}));

const registryMocks = vi.hoisted(() => ({
  removeMessagesByPane: vi.fn(),
}));

vi.mock("../../team/herdr-session.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../team/herdr-session.js")>();
  return {
    ...actual,
    captureHerdrWorkerPane: herdrMocks.captureHerdrWorkerPane,
    herdrSendPrompt: herdrMocks.herdrSendPrompt,
    isHerdrWorkerAlive: herdrMocks.isHerdrWorkerAlive,
  };
});

vi.mock("../session-registry.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../session-registry.js")>();
  return {
    ...actual,
    removeMessagesByPane: registryMocks.removeMessagesByPane,
  };
});

const { stateRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  return { stateRoot: mkdtempSync(join(tmpdir(), "omc-herdr-state-")) };
});

// The daemon log and the global reply directory go to a temp root, never to the real ~/.omc.
vi.mock("../../utils/paths.js", async (importOriginal) => {
  const { join } = await import("path");
  return {
    ...(await importOriginal<typeof import("../../utils/paths.js")>()),
    getGlobalOmcStateRoot: () => stateRoot,
    getGlobalOmcStatePath: (...segments: string[]) => join(stateRoot, ...segments),
  };
});

import type { SessionMapping } from "../session-registry.js";
import {
  createMinimalDaemonEnv,
  injectReplyIntoHerdrPane,
} from "../reply-listener.js";
import { saveReplyText } from "../reply-text-file.js";

const config = {
  includePrefix: true,
  maxMessageLength: 200,
} as unknown as Parameters<typeof injectReplyIntoHerdrPane>[3];

describe("injectReplyIntoHerdrPane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    herdrMocks.isHerdrWorkerAlive.mockResolvedValue(true);
  });

  it("delivers the sanitized reply through the semantic agent surface", async () => {
    herdrMocks.captureHerdrWorkerPane.mockResolvedValue(
      "Claude Code session output",
    );
    herdrMocks.herdrSendPrompt.mockResolvedValue(undefined);

    await expect(
      injectReplyIntoHerdrPane("w9:p2", "hello world", "discord", config),
    ).resolves.toBe(true);

    expect(herdrMocks.herdrSendPrompt).toHaveBeenCalledWith(
      "w9:p2",
      "[reply:discord] hello world",
    );
    expect(registryMocks.removeMessagesByPane).not.toHaveBeenCalled();
  });

  it("refuses a Herdr pane whose agent has exited, or cannot be queried", async () => {
    herdrMocks.captureHerdrWorkerPane.mockResolvedValue("Claude Code session output");
    herdrMocks.isHerdrWorkerAlive.mockResolvedValueOnce(false);
    herdrMocks.isHerdrWorkerAlive.mockRejectedValueOnce(new Error("herdr down"));

    await expect(injectReplyIntoHerdrPane("w9:p2", "hello", "discord", config)).resolves.toBe(false);
    await expect(injectReplyIntoHerdrPane("w9:p2", "hello", "discord", config)).resolves.toBe(false);

    expect(herdrMocks.herdrSendPrompt).not.toHaveBeenCalled();
  });

  it("submits the typed reply for ask-user-question mappings too", async () => {
    herdrMocks.captureHerdrWorkerPane.mockResolvedValue(
      "Claude Code question UI",
    );
    herdrMocks.herdrSendPrompt.mockResolvedValue(undefined);

    await expect(
      injectReplyIntoHerdrPane("w9:p2", "Use SQLite", "telegram", config, {
        platform: "telegram-bot",
        messageId: "1",
        sessionId: "s1",
        tmuxPaneId: "w9:p2",
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        event: "ask-user-question",
        askUserQuestionOptionCount: 2,
        askUserQuestionAllowOther: true,
      } as unknown as Parameters<typeof injectReplyIntoHerdrPane>[4]),
    ).resolves.toBe(true);

    // One submission-verified prompt replaces the tmux Down/Enter walk.
    expect(herdrMocks.herdrSendPrompt).toHaveBeenCalledTimes(1);
    expect(herdrMocks.herdrSendPrompt).toHaveBeenCalledWith(
      "w9:p2",
      "[reply:telegram] Use SQLite",
    );
  });

  it("keeps the mapping when the capture is empty but the pane agent still runs", async () => {
    herdrMocks.captureHerdrWorkerPane.mockResolvedValue("   ");
    herdrMocks.isHerdrWorkerAlive.mockResolvedValue(true);
    await expect(
      injectReplyIntoHerdrPane("w9:p2", "hi", "discord", config),
    ).resolves.toBe(false);
    expect(herdrMocks.isHerdrWorkerAlive).toHaveBeenCalledWith("w9:p2");
    expect(registryMocks.removeMessagesByPane).not.toHaveBeenCalled();
    expect(herdrMocks.herdrSendPrompt).not.toHaveBeenCalled();
  });

  it("keeps the mapping when Herdr cannot report whether the pane agent runs", async () => {
    herdrMocks.captureHerdrWorkerPane.mockRejectedValue(new Error("timeout"));
    herdrMocks.isHerdrWorkerAlive.mockRejectedValue(new Error("herdr unavailable"));
    await expect(
      injectReplyIntoHerdrPane("w9:p2", "hi", "discord", config),
    ).resolves.toBe(false);
    expect(registryMocks.removeMessagesByPane).not.toHaveBeenCalled();
    expect(herdrMocks.herdrSendPrompt).not.toHaveBeenCalled();
  });

  it("removes the mapping when the capture fails and no agent runs in the pane", async () => {
    herdrMocks.captureHerdrWorkerPane.mockRejectedValue(new Error("pane_gone"));
    herdrMocks.isHerdrWorkerAlive.mockResolvedValue(false);
    await expect(
      injectReplyIntoHerdrPane("w9:p2", "hi", "discord", config),
    ).resolves.toBe(false);
    expect(registryMocks.removeMessagesByPane).toHaveBeenCalledWith("w9:p2");
    expect(herdrMocks.herdrSendPrompt).not.toHaveBeenCalled();
  });

  it("reports failure when the agent surface rejects the prompt", async () => {
    herdrMocks.captureHerdrWorkerPane.mockResolvedValue(
      "Claude Code session output",
    );
    herdrMocks.herdrSendPrompt.mockRejectedValue(new Error("agent_not_found"));

    await expect(
      injectReplyIntoHerdrPane("w9:p2", "hi", "slack", config),
    ).resolves.toBe(false);
  });
});

describe("createMinimalDaemonEnv herdr pin forwarding", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("forwards the herdr binary pin alongside the pane id", () => {
    // When herdr is available only via HERDR_BIN_PATH (not on PATH), the
    // detached listener must keep the pin or resolveHerdrBinary falls back
    // to the unavailable bare name and every capture reads as an empty pane.
    process.env.HERDR_BIN_PATH = "/opt/herdr/herdr";
    process.env.HERDR_PANE_ID = "w9:p2";
    const env = createMinimalDaemonEnv();
    expect(env.HERDR_BIN_PATH).toBe("/opt/herdr/herdr");
    expect(env.HERDR_PANE_ID).toBe("w9:p2");
    // Credentials outside the allowlist never leak into the daemon env.
    process.env.ANTHROPIC_API_KEY = "sk-secret";
    const guarded = createMinimalDaemonEnv();
    expect(guarded.ANTHROPIC_API_KEY).toBeUndefined();
    expect(guarded.HERDR_BIN_PATH).toBe("/opt/herdr/herdr");
  });

  it("omits herdr variables when unset", () => {
    delete process.env.HERDR_BIN_PATH;
    delete process.env.HERDR_PANE_ID;
    const env = createMinimalDaemonEnv();
    expect("HERDR_BIN_PATH" in env).toBe(false);
    expect("HERDR_PANE_ID" in env).toBe(false);
  });
});

describe("injectReplyIntoHerdrPane and the reply file", () => {
  const PANE = "w9:p2";
  let projectDir: string;
  let savedTextFile: string | undefined;

  /** A mapping of the session; `overrides` adds the projectPath, or leaves it out. */
  const mappingWith = (overrides: Partial<SessionMapping> = {}) =>
    ({
      platform: "telegram-bot",
      messageId: "1",
      sessionId: "s1",
      tmuxPaneId: PANE,
      tmuxSessionName: "",
      event: "session-end",
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      ...overrides,
    }) as unknown as SessionMapping;

  /** The prompt the Herdr agent surface received: exactly one call, to this pane. */
  const promptSent = (): string => {
    expect(herdrMocks.herdrSendPrompt).toHaveBeenCalledTimes(1);
    expect(herdrMocks.herdrSendPrompt.mock.calls[0][0]).toBe(PANE);
    return herdrMocks.herdrSendPrompt.mock.calls[0][1];
  };

  /** The path in the line `[message: <path>] ...` of a prompt. */
  const pathIn = (prompt: string): string => /\[message: (.+?)\] /.exec(prompt)?.[1] ?? "";

  beforeEach(() => {
    vi.clearAllMocks();
    herdrMocks.isHerdrWorkerAlive.mockResolvedValue(true);
    herdrMocks.captureHerdrWorkerPane.mockResolvedValue("Claude Code session output");
    herdrMocks.herdrSendPrompt.mockResolvedValue(undefined);
    savedTextFile = process.env.OMC_REPLY_TEXT_FILE;
    process.env.OMC_REPLY_TEXT_FILE = "1";
    projectDir = mkdtempSync(join(tmpdir(), "omc-herdr-project-"));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(join(stateRoot, "notify"), { recursive: true, force: true });
    if (savedTextFile === undefined) delete process.env.OMC_REPLY_TEXT_FILE;
    else process.env.OMC_REPLY_TEXT_FILE = savedTextFile;
  });

  it("types one line with the path of a file that holds the whole long multi-line reply", async () => {
    const text = ["Pierwsza linia: zażółć gęślą jaźń", "b".repeat(600), "- `$(x)` \\ \"koniec\"", ""].join("\n");
    const expectedPath = saveReplyText(join(projectDir, ".omc", "inbox", "replies"), text);

    await expect(
      injectReplyIntoHerdrPane(PANE, text, "discord", config, mappingWith({ projectPath: projectDir })),
    ).resolves.toBe(true);

    const prompt = promptSent();
    expect(prompt).not.toMatch(/[\r\n]/);
    expect(pathIn(prompt)).toBe(expectedPath);
    expect(prompt).toBe(`[reply:discord] [message: ${expectedPath}] The user's message is in this file. Read all of it before you answer.`);
    expect(readFileSync(expectedPath)).toEqual(Buffer.from(text, "utf-8"));
  });

  it("passes the complete reply-file path even when the limit is shorter than the path", async () => {
    const text = "x".repeat(600);
    const shortConfig = { ...config, maxMessageLength: 20 } as unknown as Parameters<typeof injectReplyIntoHerdrPane>[3];

    await expect(
      injectReplyIntoHerdrPane(PANE, text, "discord", shortConfig, mappingWith({ projectPath: projectDir })),
    ).resolves.toBe(true);

    const prompt = promptSent();
    const path = pathIn(prompt);
    expect(path.startsWith(join(projectDir, ".omc", "inbox", "replies", "reply-"))).toBe(true);
    expect(path).toMatch(/reply-[0-9a-f]{16}\.txt$/);
    expect(prompt).not.toContain("x".repeat(21));
    expect(readFileSync(path, "utf-8")).toBe(text);
  });

  it("saves a mapping without projectPath to the global reply directory, and the line names that file", async () => {
    const text = `${"c".repeat(300)}\nd`;

    await expect(injectReplyIntoHerdrPane(PANE, text, "discord", config, mappingWith())).resolves.toBe(true);

    const path = pathIn(promptSent());
    expect(path.startsWith(join(stateRoot, "notify", "replies"))).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe(text);
  });

  it("saves a multi-line route reply cut to the limit in the global reply directory", async () => {
    await expect(injectReplyIntoHerdrPane(PANE, `${"a".repeat(600)}\nb`, "slack", config)).resolves.toBe(true);

    const path = pathIn(promptSent());
    expect(path.startsWith(join(stateRoot, "notify", "replies"))).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("a".repeat(200));
  });

  it("types nothing and keeps the mapping when the reply file cannot be written", async () => {
    // the project's .omc is a file, so the inbox cannot be created under it
    writeFileSync(join(projectDir, ".omc"), "not a directory");

    await expect(
      injectReplyIntoHerdrPane(PANE, "x".repeat(600), "discord", config, mappingWith({ projectPath: projectDir })),
    ).resolves.toBe(false);

    expect(herdrMocks.herdrSendPrompt).not.toHaveBeenCalled();
    expect(registryMocks.removeMessagesByPane).not.toHaveBeenCalled();
  });

  it("types a short one-line reply as it is, with no file", async () => {
    await expect(
      injectReplyIntoHerdrPane(PANE, "hello", "discord", config, mappingWith({ projectPath: projectDir })),
    ).resolves.toBe(true);

    expect(promptSent()).toBe("[reply:discord] hello");
    expect(existsSync(join(projectDir, ".omc"))).toBe(false);
    expect(existsSync(join(stateRoot, "notify"))).toBe(false);
  });

  it("with OMC_REPLY_TEXT_FILE=0 types a multi-line reply on one line, as before, with no file", async () => {
    process.env.OMC_REPLY_TEXT_FILE = "0";

    await expect(
      injectReplyIntoHerdrPane(PANE, "line one\nline two", "discord", config, mappingWith({ projectPath: projectDir })),
    ).resolves.toBe(true);

    expect(promptSent()).toBe("[reply:discord] line one line two");
    expect(existsSync(join(projectDir, ".omc"))).toBe(false);
  });

  it("without OMC_REPLY_TEXT_FILE types a multi-line reply on one line, as before, with no file", async () => {
    delete process.env.OMC_REPLY_TEXT_FILE;

    await expect(
      injectReplyIntoHerdrPane(PANE, "line one\nline two", "discord", config, mappingWith({ projectPath: projectDir })),
    ).resolves.toBe(true);

    expect(promptSent()).toBe("[reply:discord] line one line two");
    expect(existsSync(join(projectDir, ".omc"))).toBe(false);
    expect(existsSync(join(stateRoot, "notify"))).toBe(false);
  });
});

afterAll(() => {
  rmSync(stateRoot, { recursive: true, force: true });
});
