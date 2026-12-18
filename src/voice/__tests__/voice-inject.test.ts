import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Command } from "commander";
import { registerVoiceCommand } from "../../cli/commands/voice.js";

// tmux is a fake on PATH that records its arguments; the real send path runs against it.
function fakeTmux(dir: string, log: string): void {
  const path = join(dir, "tmux");
  writeFileSync(path, `#!/bin/sh\n{ for a in "$@"; do printf '%s|' "$a"; done; printf '\\n'; } >> "${log}"\n`);
  chmodSync(path, 0o755);
}

async function runVoice(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerVoiceCommand(program);
  await program.parseAsync(["node", "omc", "voice", ...args]);
}

describe("omc voice inject", () => {
  let dir: string;
  let tmuxLog: string;
  const names = [
    "CLAUDE_CONFIG_DIR",
    "HERDR_PANE_ID",
    "OMC_TEST_REGISTRY_DIR",
    "OMC_VOICE",
    "OMC_VOICE_PANE",
    "PATH",
    "SWABBLE_PREFIX",
    "SWABBLE_TEXT",
    "TMUX",
    "TMUX_PANE",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-voice-inject-"));
    tmuxLog = join(dir, "tmux.log");
    for (const name of names) saved[name] = process.env[name];
    for (const name of names) delete process.env[name];
    fakeTmux(dir, tmuxLog);
    process.env.PATH = `${dir}:${saved.PATH ?? ""}`;
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
    process.env.OMC_TEST_REGISTRY_DIR = join(dir, "registry");
    mkdirSync(process.env.OMC_TEST_REGISTRY_DIR);
    process.env.OMC_VOICE = "1";
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The send-keys calls the fake tmux recorded, without the global `-u` flag. */
  function tmuxCalls(): string[] {
    if (!existsSync(tmuxLog)) return [];
    return readFileSync(tmuxLog, "utf8")
      .split("\n")
      .map((line) => line.replace(/^-u\|/, ""))
      .filter((line) => line.startsWith("send-keys|"));
  }

  it("types SWABBLE_TEXT with Enter and exits 0", async () => {
    process.env.SWABBLE_TEXT = "summarize the diff";
    process.env.SWABBLE_PREFIX = "Voice swabble from mac: ";

    await runVoice(["inject", "--pane", "%5", "Voice swabble from mac: summarize the diff"]);

    expect(tmuxCalls()).toEqual([
      "send-keys|-t|%5|-l|summarize the diff|",
      "send-keys|-t|%5|Enter|",
    ]);
    expect(process.exitCode).toBe(0);
  });

  it("takes the argument without the prefix when SWABBLE_TEXT is unset", async () => {
    process.env.SWABBLE_PREFIX = "Voice swabble from mac: ";

    await runVoice(["inject", "--pane", "%5", "Voice swabble from mac: hey omc status"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|hey omc status|");
    expect(process.exitCode).toBe(0);
  });

  it("applies the wake triggers to --text and rejects text without one with exit 3", async () => {
    await runVoice(["inject", "--pane", "%5", "--text", "hello there"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(3);
  });

  it("types --text that carries a wake trigger", async () => {
    await runVoice(["inject", "--pane", "%5", "--text", "hey omc run the tests"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|hey omc run the tests|");
    expect(process.exitCode).toBe(0);
  });

  it("does not apply the wake triggers when SWABBLE_TEXT is set", async () => {
    process.env.SWABBLE_TEXT = "hello there";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|hello there|");
    expect(process.exitCode).toBe(0);
  });

  it("removes control characters before the text reaches send-keys", async () => {
    process.env.SWABBLE_TEXT = "list\u001b[2J files";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|list[2J files|");
    expect(readFileSync(tmuxLog, "utf8")).not.toContain("\u001b");
  });

  it("exits 2 and types nothing when OMC_VOICE is not 1", async () => {
    delete process.env.OMC_VOICE;
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(2);
  });

  it("exits 4 when no pane resolves", async () => {
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(4);
  });

  it("falls back to the last registered pane", async () => {
    const registry = join(process.env.OMC_TEST_REGISTRY_DIR as string, "reply-session-registry.jsonl");
    const entry = (tmuxPaneId: string) =>
      JSON.stringify({
        platform: "telegram",
        messageId: "1",
        sessionId: "s1",
        tmuxPaneId,
        tmuxSessionName: "main",
        event: "stop",
        createdAt: new Date().toISOString(),
      });
    writeFileSync(registry, `${entry("%3")}\n${entry("%5")}\n`);

    await runVoice(["inject", "--text", "hey omc run the tests"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|hey omc run the tests|");
    expect(process.exitCode).toBe(0);
  });

  it("exits 1 when the text is empty", async () => {
    process.env.SWABBLE_TEXT = "   ";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("prints the swabble hook fragment as JSON", async () => {
    await runVoice(["setup", "--swabble"]);

    const printed = vi.mocked(console.log).mock.calls.map((call) => call.join(" ")).join("\n");
    const fragment = JSON.parse(printed) as { hook: { command: string; args: string[] } };
    expect(fragment.hook.command).toBe("omc");
    expect(fragment.hook.args).toEqual(["voice", "inject"]);
    expect(process.exitCode).toBeUndefined();
  });
});
