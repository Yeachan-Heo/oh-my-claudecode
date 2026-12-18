import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { speak, synthesizeToFile } from "../tts.js";

function fakeEngine(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting for condition"));
      setTimeout(tick, 50);
    };
    tick();
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("synthesizeToFile", () => {
  let dir: string;
  let stateRoot: string;
  let savedPath: string | undefined;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-tts-"));
    stateRoot = join(dir, "omc-home");
    savedPath = process.env.PATH;
    savedHome = process.env.OMC_HOME;
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    process.env.OMC_HOME = stateRoot;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the WAV that the configured engine produces", async () => {
    fakeEngine(dir, "fake-wav", 'printf "RIFF\\000\\000\\000\\000WAVEfmt \\020\\000\\000\\000" > "$2"; head -c 30 /dev/zero >> "$2"');
    const wav = join(dir, "a.wav");

    await synthesizeToFile("hi", wav, { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-wav {text_path} {audio_path}" } });

    expect(existsSync(wav)).toBe(true);
    expect(readFileSync(wav).subarray(0, 4).toString("latin1")).toBe("RIFF");
  });

  it("rejects when the engine exits non-zero", async () => {
    fakeEngine(dir, "fail-wav", "exit 3");

    await expect(
      synthesizeToFile("hi", join(dir, "b.wav"), { env: { ...process.env, OMC_VOICE_TTS_CMD: "fail-wav {text_path} {audio_path}" } }),
    ).rejects.toThrow(/exit code 3/);
  });
});

describe("speak", () => {
  let dir: string;
  let savedPath: string | undefined;
  let savedHome: string | undefined;
  let savedToken: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-speak-"));
    savedPath = process.env.PATH;
    savedHome = process.env.OMC_HOME;
    savedToken = process.env.OMC_TELEGRAM_BOT_TOKEN;
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    process.env.OMC_HOME = join(dir, "omc-home");
    process.env.OMC_TELEGRAM_BOT_TOKEN = "secret-token-value";
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    if (savedToken === undefined) delete process.env.OMC_TELEGRAM_BOT_TOKEN;
    else process.env.OMC_TELEGRAM_BOT_TOKEN = savedToken;
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes the text to the engine and keeps OMC secrets out of its environment", async () => {
    const out = join(dir, "out.txt");
    const envDump = join(dir, "env.txt");
    fakeEngine(dir, "fake-tts", `cat "$1" > "${out}"; env > "${envDump}"`);

    const pid = speak("Done. See link.", { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" } });

    expect(pid).toBeTypeOf("number");
    await waitFor(() => existsSync(out) && existsSync(envDump));
    expect(readFileSync(out, "utf8")).toBe("Done. See link.");
    expect(readFileSync(envDump, "utf8")).not.toContain("OMC_TELEGRAM_BOT_TOKEN");
    expect(readFileSync(envDump, "utf8")).not.toContain("secret-token-value");
  });

  it("stops the previous speaker when a new reply starts", async () => {
    const pidFile = join(dir, "engine-1.pid");
    fakeEngine(dir, "sleep-tts", `echo $$ > "${pidFile}"; exec sleep 30`);
    const env = { ...process.env, OMC_VOICE_TTS_CMD: "sleep-tts {text_path}" };

    speak("first", { env });
    await waitFor(() => existsSync(pidFile));
    const firstEngine = Number(readFileSync(pidFile, "utf8").trim());
    expect(isAlive(firstEngine)).toBe(true);

    speak("second", { env });
    await waitFor(() => !isAlive(firstEngine));
    expect(isAlive(firstEngine)).toBe(false);
  });

  it("does not start an engine for empty text", () => {
    expect(speak("", { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" } })).toBeNull();
  });
});
