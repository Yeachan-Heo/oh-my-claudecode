import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describeEngine, engineEnv, splitArgv, synthesizeToFile } from "../index.js";

function fakeEngine(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

describe("synthesizeToFile", () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-synth-"));
    savedPath = process.env.PATH;
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the WAV that the configured engine produces", async () => {
    fakeEngine(dir, "fake-wav", 'printf "RIFF\\000\\000\\000\\000WAVEfmt \\020\\000\\000\\000" > "$2"; head -c 30 /dev/zero >> "$2"');
    const wav = join(dir, "a.wav");

    await synthesizeToFile("hi", wav, { env: { ...process.env, OMC_VOICE_TTS_WAV_CMD: "fake-wav {text_path} {audio_path}" } });

    expect(existsSync(wav)).toBe(true);
    expect(readFileSync(wav).subarray(0, 4).toString("latin1")).toBe("RIFF");
  });

  it("rejects when the engine exits non-zero", async () => {
    fakeEngine(dir, "fail-wav", "exit 3");

    await expect(
      synthesizeToFile("hi", join(dir, "b.wav"), { env: { ...process.env, OMC_VOICE_TTS_WAV_CMD: "fail-wav {text_path} {audio_path}" } }),
    ).rejects.toThrow(/exit code 3/);
  });

  it("refuses a template without {audio_path} before it runs the engine, so nothing is played", async () => {
    fakeEngine(dir, "play-only", `touch ${join(dir, "ran")}`);

    await expect(
      synthesizeToFile("hi", join(dir, "c.wav"), { env: { ...process.env, OMC_VOICE_TTS_WAV_CMD: "play-only {text_path}" } }),
    ).rejects.toThrow(/\{audio_path\}/);
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  it("does not render with OMC_VOICE_TTS_CMD, the speak template: a platform without a default engine needs OMC_VOICE_TTS_WAV_CMD", async () => {
    fakeEngine(dir, "fake-wav", 'printf RIFFdata > "$2"');
    const wav = join(dir, "e.wav");

    await expect(
      synthesizeToFile("hi", wav, { platform: "freebsd", env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-wav {text_path} {audio_path}" } }),
    ).rejects.toThrow(/OMC_VOICE_TTS_WAV_CMD/);
    expect(existsSync(wav)).toBe(false);
  });

  it("uses the platform's file form when OMC_VOICE_TTS_WAV_CMD is unset", async () => {
    fakeEngine(dir, "say", 'while [ "$1" != "-o" ]; do shift; done; printf RIFFdata > "$2"');
    const wav = join(dir, "f.wav");

    await synthesizeToFile("hi", wav, { platform: "darwin", env: { ...process.env } });

    expect(readFileSync(wav, "utf8")).toBe("RIFFdata");
  });

  it("ends an engine that runs past 60 seconds and rejects", async () => {
    const started = join(dir, "started");
    fakeEngine(dir, "hang-wav", `touch ${started}; exec sleep 30`);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = synthesizeToFile("hi", join(dir, "d.wav"), {
        env: { ...process.env, OMC_VOICE_TTS_WAV_CMD: "hang-wav {text_path} {audio_path}" },
      });
      pending.catch(() => {}); // handled below; keeps a failed start from becoming an unhandled rejection
      // The engine must really be running before the clock moves, so the timeout ends the template's own process.
      for (let i = 0; i < 2000 && !existsSync(started); i++) await new Promise((resolve) => setImmediate(resolve));
      expect(existsSync(started)).toBe(true);
      vi.advanceTimersByTime(60_000);
      await expect(pending).rejects.toThrow(/time limit of 60000 ms/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("synthesizeToFile when the engine cannot be started", () => {
  it("removes its text directory when spawn throws synchronously", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "omc-tts-cleanup-"));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      // A NUL byte in an argument makes spawn throw before any process starts.
      await expect(
        synthesizeToFile("hi", join(tmp, "out.wav"), {
          env: { ...process.env, OMC_VOICE_TTS_WAV_CMD: "fake\u0000 {text_path} {audio_path}" },
        }),
      ).rejects.toThrow(/failed to start/);
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("splitArgv, engineEnv and describeEngine", () => {
  it("groups quoted tokens and refuses an unclosed quote", () => {
    expect(splitArgv(`say -v "Zosia Premium" -f '{text_path}'`, "OMC_VOICE_TTS_CMD")).toEqual(["say", "-v", "Zosia Premium", "-f", "{text_path}"]);
    expect(() => splitArgv('say "unclosed', "OMC_VOICE_TTS_CMD")).toThrow("OMC_VOICE_TTS_CMD has an unclosed quote");
  });

  it("drops OMC_* variables and credential-looking names, and keeps ordinary ones", () => {
    expect(
      engineEnv({
        PATH: "/bin",
        HOME: "/home/u",
        LANG: "en_US.UTF-8",
        FOO_API_KEY: "x",
        DB_SECRET: "y",
        DB_PASSWORD: "z",
        GITHUB_TOKEN: "t",
        AWS_SECRET_ACCESS_KEY: "access",
        AWS_ACCESS_KEY_ID: "id",
        MY_PRIVATE_KEY: "pem",
        OMC_TELEGRAM_BOT_TOKEN: "o",
      }),
    ).toEqual({ PATH: "/bin", HOME: "/home/u", LANG: "en_US.UTF-8" });
  });

  it("keeps ordinary names that only contain a credential word", () => {
    expect(engineEnv({ MONKEY: "m", KEYBOARD_LAYOUT: "us", TOKENIZER_MODEL: "t" })).toEqual({
      MONKEY: "m",
      KEYBOARD_LAYOUT: "us",
      TOKENIZER_MODEL: "t",
    });
  });

  it("names the default engine per platform, and says none without one", () => {
    expect(describeEngine({}, "darwin")).toBe("say -f {text_path}");
    expect(describeEngine({}, "linux")).toBe("espeak-ng -f {text_path}");
    expect(describeEngine({}, "win32")).toBe("none (set OMC_VOICE_TTS_CMD)");
    expect(describeEngine({ OMC_VOICE_TTS_CMD: "fake {text_path}" }, "win32")).toBe("fake {text_path}");
  });
});
