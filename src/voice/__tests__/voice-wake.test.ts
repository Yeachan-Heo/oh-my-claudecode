import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Command } from "commander";
import { registerVoiceCommand } from "../../cli/commands/voice.js";
import { sendToPane } from "../../features/rate-limit-wait/tmux-detector.js";

vi.mock("../../features/rate-limit-wait/tmux-detector.js", () => ({
  sendToPane: vi.fn(() => true),
}));

function fakeCommand(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return name;
}

async function runVoice(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerVoiceCommand(program);
  await program.parseAsync(["node", "omc", "voice", ...args]);
}

describe("omc voice wake", () => {
  let dir: string;
  const names = ["CLAUDE_CONFIG_DIR", "OMC_HOME", "OMC_VOICE_REC_CMD", "OMC_VOICE_STT_CMD", "OMC_VOICE_WAKE_CMD", "PATH", "TMUX_PANE"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-voice-wake-"));
    for (const name of names) saved[name] = process.env[name];
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
    process.env.OMC_HOME = join(dir, "omc-home");
    process.env.PATH = `${dir}:${saved.PATH ?? ""}`;
    process.env.TMUX_PANE = "%9";
    process.exitCode = undefined;
    vi.mocked(sendToPane).mockClear();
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

  function readConfig(): Record<string, any> | null {
    const path = join(dir, "claude", ".omc-config.json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
  }

  it("starts with the default trigger hey omc", async () => {
    await runVoice(["wake", "get"]);

    expect(console.log).toHaveBeenCalledWith("hey omc");
  });

  it("refuses more than 32 triggers and writes nothing", async () => {
    const words = Array.from({ length: 33 }, (_, i) => `word ${i}`);

    await runVoice(["wake", "set", ...words]);

    expect(process.exitCode).toBe(1);
    expect(readConfig()).toBeNull();
  });

  it("refuses a trigger longer than 64 characters", async () => {
    await runVoice(["wake", "set", "x".repeat(65)]);

    expect(process.exitCode).toBe(1);
    expect(readConfig()).toBeNull();
  });

  it("saves normalized triggers: lower case, single spaces, no duplicates", async () => {
    await runVoice(["wake", "set", "  Hey   OMC ", "hey omc", "Computer"]);

    expect(process.exitCode).toBeUndefined();
    expect(readConfig()?.voice?.wake?.triggers).toEqual(["hey omc", "computer"]);
  });

  it("records one utterance for one wake line", async () => {
    const log = join(dir, "rec.log");
    fakeCommand(dir, "fake-rec", `echo recorded >> "${log}"; printf RIFF > "$1"`);
    fakeCommand(dir, "fake-stt", "echo 'run the tests'");
    fakeCommand(dir, "fake-wake", "sleep 0.1; echo 'hey omc'");
    process.env.OMC_VOICE_REC_CMD = "fake-rec {audio_path}";
    process.env.OMC_VOICE_STT_CMD = "fake-stt {audio_path}";
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";

    await runVoice(["wake", "run"]);

    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    expect(sendToPane).toHaveBeenCalledWith("%9", "run the tests", true);
  });

  it("reports each failed turn at once and keeps the detector running", async () => {
    fakeCommand(dir, "fake-rec", "exit 1");
    process.env.OMC_VOICE_REC_CMD = "fake-rec {audio_path}";
    // The second detection comes after the first turn has failed: a line during a running turn is dropped.
    fakeCommand(dir, "fake-wake", "echo 'hey omc'; sleep 0.5; echo 'hey omc'");
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";

    await runVoice(["wake", "run"]);

    expect(console.error).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBeUndefined();
  });

  it("exits with code 1 when OMC_VOICE_WAKE_CMD is not set", async () => {
    delete process.env.OMC_VOICE_WAKE_CMD;

    await runVoice(["wake", "run"]);

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("OMC_VOICE_WAKE_CMD"));
  });

  it("exits with code 1 when the detector exits non-zero", async () => {
    fakeCommand(dir, "fake-wake", "exit 3");
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";

    await runVoice(["wake", "run"]);

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("exit code 3"));
  });

  it("passes the trigger list to the detector as JSON", async () => {
    const seen = join(dir, "seen.txt");
    fakeCommand(dir, "fake-wake", `printf '%s' "$OMC_VOICE_WAKE_TRIGGERS" > "${seen}"`);
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";

    await runVoice(["wake", "run"]);

    expect(readFileSync(seen, "utf8")).toBe(JSON.stringify(["hey omc"]));
  });

  it("drops a wake line that arrives while a turn is running, so one utterance is recorded", async () => {
    const log = join(dir, "rec.log");
    fakeCommand(dir, "fake-rec", `sleep 0.5; echo recorded >> "${log}"; printf RIFF > "$1"`);
    fakeCommand(dir, "fake-stt", "echo 'run the tests'");
    fakeCommand(dir, "fake-wake", "echo 'hey omc'; echo 'hey omc'; echo 'hey omc'");
    process.env.OMC_VOICE_REC_CMD = "fake-rec {audio_path}";
    process.env.OMC_VOICE_STT_CMD = "fake-stt {audio_path}";
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";

    await runVoice(["wake", "run"]);

    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("starts a turn only for a line that contains one of the saved triggers", async () => {
    const log = join(dir, "rec.log");
    fakeCommand(dir, "fake-rec", `echo recorded >> "${log}"; printf RIFF > "$1"`);
    fakeCommand(dir, "fake-stt", "echo 'run the tests'");
    fakeCommand(dir, "fake-wake", "echo 'hey omc'; echo 'computer'");
    process.env.OMC_VOICE_REC_CMD = "fake-rec {audio_path}";
    process.env.OMC_VOICE_STT_CMD = "fake-stt {audio_path}";
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";
    await runVoice(["wake", "set", "computer"]);

    await runVoice(["wake", "run"]);

    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("matches the triggers of a hand-edited config only after normalizing them", async () => {
    const log = join(dir, "rec.log");
    mkdirSync(join(dir, "claude"), { recursive: true });
    writeFileSync(join(dir, "claude", ".omc-config.json"), JSON.stringify({ voice: { wake: { triggers: ["Hey OMC"] } } }));
    fakeCommand(dir, "fake-rec", `echo recorded >> "${log}"; printf RIFF > "$1"`);
    fakeCommand(dir, "fake-stt", "echo 'run the tests'");
    fakeCommand(dir, "fake-wake", "echo 'hey omc'");
    process.env.OMC_VOICE_REC_CMD = "fake-rec {audio_path}";
    process.env.OMC_VOICE_STT_CMD = "fake-stt {audio_path}";
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";

    await runVoice(["wake", "run"]);

    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("does not wake on every line when the config holds an empty trigger", async () => {
    const log = join(dir, "rec.log");
    mkdirSync(join(dir, "claude"), { recursive: true });
    writeFileSync(join(dir, "claude", ".omc-config.json"), JSON.stringify({ voice: { wake: { triggers: [""] } } }));
    fakeCommand(dir, "fake-rec", `echo recorded >> "${log}"; printf RIFF > "$1"`);
    fakeCommand(dir, "fake-wake", "echo 'some words'");
    process.env.OMC_VOICE_REC_CMD = "fake-rec {audio_path}";
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";

    await runVoice(["wake", "run"]);

    expect(existsSync(log)).toBe(false);
  });

  it("names the signal when the detector is ended by one", async () => {
    fakeCommand(dir, "fake-wake", "kill -TERM $$");
    process.env.OMC_VOICE_WAKE_CMD = "fake-wake";

    await runVoice(["wake", "run"]);

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("SIGTERM"));
  });
});
