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
    "OMC_HOME",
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
    process.env.OMC_HOME = join(dir, "omc-home");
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

  /** The pending marker a sent utterance writes into the isolated OMC_HOME. */
  function markerPath(): string {
    return join(process.env.OMC_HOME as string, "state", "voice-pending.json");
  }

  /** One registry line; createdAt decides whether the entry is still fresh. */
  function registryLine(tmuxPaneId: string, createdAt: Date): string {
    return JSON.stringify({
      platform: "telegram",
      messageId: "1",
      sessionId: "s1",
      tmuxPaneId,
      tmuxSessionName: "main",
      event: "stop",
      createdAt: createdAt.toISOString(),
    });
  }

  function writeRegistry(...lines: string[]): void {
    writeFileSync(join(process.env.OMC_TEST_REGISTRY_DIR as string, "reply-session-registry.jsonl"), `${lines.join("\n")}\n`);
  }

  it("types SWABBLE_TEXT with Enter and exits 0", async () => {
    process.env.SWABBLE_TEXT = "summarize the diff";
    process.env.SWABBLE_PREFIX = "Voice swabble from mac: ";

    await runVoice(["inject", "--pane", "%5", "Voice swabble from mac: summarize the diff"]);

    expect(tmuxCalls()).toEqual([
      "send-keys|-t|%5|-l|--|summarize the diff|",
      "send-keys|-t|%5|Enter|",
    ]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(markerPath(), "utf8")).createdAt).toEqual(expect.any(Number));
  });

  it("takes the argument without the prefix when SWABBLE_TEXT is unset", async () => {
    process.env.SWABBLE_PREFIX = "Voice swabble from mac: ";

    await runVoice(["inject", "--pane", "%5", "Voice swabble from mac: hey omc status"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|hey omc status|");
    expect(process.exitCode).toBe(0);
  });

  it("applies the wake triggers to --text and rejects text without one with exit 3", async () => {
    await runVoice(["inject", "--pane", "%5", "--text", "hello there"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(3);
    expect(existsSync(markerPath())).toBe(false);
  });

  it("types --text that carries a wake trigger", async () => {
    await runVoice(["inject", "--pane", "%5", "--text", "hey omc run the tests"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|hey omc run the tests|");
    expect(process.exitCode).toBe(0);
  });

  it("does not apply the wake triggers when SWABBLE_TEXT is set", async () => {
    process.env.SWABBLE_TEXT = "hello there";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|hello there|");
    expect(process.exitCode).toBe(0);
  });

  it("removes control characters before the text reaches send-keys", async () => {
    process.env.SWABBLE_TEXT = "list\u001b[2J files";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|list[2J files|");
    expect(readFileSync(tmuxLog, "utf8")).not.toContain("\u001b");
  });

  it("exits 2 and types nothing when OMC_VOICE is not 1", async () => {
    delete process.env.OMC_VOICE;
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(2);
    expect(existsSync(markerPath())).toBe(false);
  });

  it("exits 1 and types nothing when the text is only control characters", async () => {
    process.env.SWABBLE_TEXT = "\u001b";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(existsSync(markerPath())).toBe(false);
  });

  it("exits 4 when no pane resolves", async () => {
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(4);
    expect(existsSync(markerPath())).toBe(false);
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

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|hey omc run the tests|");
    expect(process.exitCode).toBe(0);
  });

  it("exits 1 when the text is empty", async () => {
    process.env.SWABBLE_TEXT = "   ";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("types OMC_VOICE_PANE when --pane is not given", async () => {
    process.env.OMC_VOICE_PANE = "%7";
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%7|-l|--|summarize the diff|");
    expect(process.exitCode).toBe(0);
  });

  it("prefers --pane over OMC_VOICE_PANE", async () => {
    process.env.OMC_VOICE_PANE = "%7";
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|summarize the diff|");
  });

  it("types into the current tmux pane before the registry", async () => {
    process.env.TMUX = "/tmp/tmux-1000/default,1,0";
    process.env.TMUX_PANE = "%9";
    process.env.SWABBLE_TEXT = "summarize the diff";
    writeRegistry(registryLine("%3", new Date()));

    await runVoice(["inject"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%9|-l|--|summarize the diff|");
  });

  it("takes --text over the text argument", async () => {
    await runVoice(["inject", "--pane", "%5", "--text", "hey omc run the tests", "hey omc status"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|hey omc run the tests|");
    expect(process.exitCode).toBe(0);
  });

  it("exits 1 without a retry when Enter fails after the text is typed", async () => {
    writeFileSync(join(dir, "tmux"), `#!/bin/sh\n{ for a in "$@"; do printf '%s|' "$a"; done; printf '\\n'; } >> "${tmuxLog}"\ncase "$*" in *Enter*) exit 1;; esac\n`);
    chmodSync(join(dir, "tmux"), 0o755);
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject", "--pane", "%5"]);

    expect(tmuxCalls()).toEqual([
      "send-keys|-t|%5|-l|--|summarize the diff|",
      "send-keys|-t|%5|Enter|",
    ]);
    expect(process.exitCode).toBe(1);
    expect(existsSync(markerPath())).toBe(false);
  });

  it("exits 4 and sends nothing for a --pane that is not a tmux pane id", async () => {
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject", "--pane", "foo"]);

    expect(tmuxCalls()).toEqual([]);
    expect(process.exitCode).toBe(4);
    expect(existsSync(markerPath())).toBe(false);
  });

  it("prints the outcome as JSON with --json", async () => {
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject", "--pane", "%5", "--json"]);

    const printed = vi.mocked(console.log).mock.calls.map((call) => call.join(" ")).join("\n");
    expect(JSON.parse(printed)).toEqual({ outcome: "sent", code: 0, pane: "%5" });
  });

  it("skips a registry entry older than 24 hours in the fallback", async () => {
    writeRegistry(
      registryLine("%5", new Date()),
      registryLine("%4", new Date(Date.now() - 25 * 60 * 60 * 1000)),
    );
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|summarize the diff|");
    expect(process.exitCode).toBe(0);
  });

  it("skips a Herdr entry in the registry fallback", async () => {
    writeRegistry(
      registryLine("%5", new Date()),
      registryLine("w1:p2", new Date()),
    );
    process.env.SWABBLE_TEXT = "summarize the diff";

    await runVoice(["inject"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|summarize the diff|");
    expect(process.exitCode).toBe(0);
  });

  it("does not take HERDR_PANE_ID as the current pane; it uses the registry", async () => {
    process.env.HERDR_PANE_ID = "w1:p2";
    process.env.SWABBLE_TEXT = "summarize the diff";
    writeRegistry(registryLine("%5", new Date()));

    await runVoice(["inject"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%5|-l|--|summarize the diff|");
    expect(process.exitCode).toBe(0);
  });

  it("types into the live tmux pane under a Herdr context, not the registry", async () => {
    process.env.HERDR_PANE_ID = "w1:p2";
    process.env.TMUX = "/tmp/tmux-1000/default,1,0";
    process.env.TMUX_PANE = "%9";
    process.env.SWABBLE_TEXT = "summarize the diff";
    writeRegistry(registryLine("%3", new Date()));

    await runVoice(["inject"]);

    expect(tmuxCalls()[0]).toBe("send-keys|-t|%9|-l|--|summarize the diff|");
    expect(process.exitCode).toBe(0);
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
