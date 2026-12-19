import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Command } from "commander";
import { registerVoiceCommand } from "../../cli/commands/voice.js";
import { recordUtterance } from "../record.js";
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

describe("omc voice listen", () => {
  let dir: string;
  const names = ["CLAUDE_CONFIG_DIR", "OMC_HOME", "OMC_VOICE_REC_CMD", "OMC_VOICE_STT_CMD", "PATH", "TMUX_PANE"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-voice-listen-"));
    for (const name of names) saved[name] = process.env[name];
    process.env.OMC_HOME = join(dir, "omc-home");
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
    process.env.PATH = `${dir}:${saved.PATH ?? ""}`;
    process.env.TMUX_PANE = "%7";
    process.exitCode = undefined;
    vi.mocked(sendToPane).mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    fakeCommand(dir, "fake-rec", 'printf "RIFF" > "$1"');
    process.env.OMC_VOICE_REC_CMD = "fake-rec {audio_path}";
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

  // The transcript is read from a file, so no shell expands `$(...)` or backticks in it.
  function setTranscript(text: string): void {
    const transcript = join(dir, "transcript.txt");
    writeFileSync(transcript, `${text}\n`);
    fakeCommand(dir, "fake-stt", `cat "${transcript}"`);
    process.env.OMC_VOICE_STT_CMD = "fake-stt {audio_path}";
  }

  function pendingPath(): string {
    return join(process.env.OMC_HOME as string, "state", "voice-pending.json");
  }

  it("sends the transcript to the pane with Enter and writes the pending marker", async () => {
    setTranscript("run the tests");

    await runVoice(["listen"]);

    expect(sendToPane).toHaveBeenCalledWith("%7", "run the tests", true);
    expect(existsSync(pendingPath())).toBe(true);
    expect(JSON.parse(readFileSync(pendingPath(), "utf8")).createdAt).toBeTypeOf("number");
    expect(process.exitCode).toBeUndefined();
  });

  it("uses --pane when given", async () => {
    setTranscript("status");

    await runVoice(["listen", "--pane", "%3"]);

    expect(sendToPane).toHaveBeenCalledWith("%3", "status", true);
  });

  it("sends nothing for the stop phrase", async () => {
    setTranscript("stop");

    await runVoice(["listen"]);

    expect(sendToPane).not.toHaveBeenCalled();
    expect(existsSync(pendingPath())).toBe(false);
  });

  it("drops a silence phrase the recognizer produces on quiet audio", async () => {
    setTranscript("Thanks for watching");

    await runVoice(["listen"]);

    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("types the transcript escaped, so a shell in the pane cannot run it", async () => {
    setTranscript("ok $(id) `id` \\ end");

    await runVoice(["listen"]);

    expect(sendToPane).toHaveBeenCalledWith("%7", "ok \\$(id) \\`id\\` \\\\ end", true);
  });

  it("exits with code 1 and writes no pending marker when the pane does not take the text", async () => {
    setTranscript("run the tests");
    vi.mocked(sendToPane).mockReturnValueOnce(false);

    await runVoice(["listen"]);

    expect(process.exitCode).toBe(1);
    expect(existsSync(pendingPath())).toBe(false);
  });

  it("exits with code 1 when there is no pane to send to", async () => {
    setTranscript("run the tests");
    delete process.env.TMUX_PANE;

    await runVoice(["listen"]);

    expect(process.exitCode).toBe(1);
    expect(sendToPane).not.toHaveBeenCalled();
  });
});

describe("recordUtterance without OMC_VOICE_REC_CMD", () => {
  let dir: string;
  let bin: string;
  let stdinTTY: PropertyDescriptor | undefined;

  function writeExe(name: string, body: string): void {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "voice-record-"));
    bin = join(dir, "bin");
    mkdirSync(bin);
    stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    // The fallback to ffmpeg waits for ENTER on a terminal; the tests run without one.
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  });

  afterEach(() => {
    if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs SoX rec with the 30 second limit and the silence stop", async () => {
    writeExe("rec", `printf '%s\\n' "$@" > "${join(dir, "argv")}"`);
    await recordUtterance(join(dir, "a.wav"), { env: { PATH: bin }, platform: "linux" });
    const args = readFileSync(join(dir, "argv"), "utf8").split("\n");
    expect(args).toEqual(expect.arrayContaining(["-q", "-r", "16000", "trim", "0", "30", "silence"]));
  });

  it("falls back to ffmpeg when rec is missing, and refuses to wait for ENTER without a terminal", async () => {
    writeExe("ffmpeg", "exit 0");
    await expect(recordUtterance(join(dir, "a.wav"), { env: { PATH: bin }, platform: "linux" })).rejects.toThrow(
      "needs a terminal",
    );
  });

  it("caps the ffmpeg fallback at the same 30 seconds as rec", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    writeExe("ffmpeg", `printf '%s\\n' "$@" > "${join(dir, "ffmpeg-argv")}"`);

    await recordUtterance(join(dir, "a.wav"), { env: { PATH: bin }, platform: "linux" });

    const args = readFileSync(join(dir, "ffmpeg-argv"), "utf8").split("\n");
    expect(args).toEqual(expect.arrayContaining(["-t", "30"]));
  });

  it("names the missing recorder on a platform without a default one", async () => {
    await expect(recordUtterance(join(dir, "a.wav"), { env: { PATH: bin }, platform: "win32" })).rejects.toThrow(
      "no recorder on win32",
    );
  });

  it("reports a recorder that exits non-zero", async () => {
    writeExe("rec", "exit 3");
    await expect(recordUtterance(join(dir, "a.wav"), { env: { PATH: bin }, platform: "linux" })).rejects.toThrow(
      "ended with exit code 3",
    );
  });
});
