import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "child_process";
import { EventEmitter } from "events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getProcessStartIdentitySync } from "../../platform/process-utils.js";
import { describeEngine, engineEnv, speak, splitArgv, stopSpeaking, synthesizeToFile } from "../tts.js";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync) };
});

vi.mock("../../platform/process-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../platform/process-utils.js")>();
  return { ...actual, getProcessStartIdentitySync: vi.fn(actual.getProcessStartIdentitySync) };
});

function fakeEngine(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** The fake engine creates its output file before it writes it: an empty file is not finished yet. */
const written = (path: string): boolean => existsSync(path) && readFileSync(path, "utf8") !== "";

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

  it("uses the platform's file form when OMC_VOICE_TTS_WAV_CMD is unset, as before this change", async () => {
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
    await waitFor(() => written(out) && written(envDump));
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

  it("refuses a speak template with {audio_path} before it starts an engine, and names OMC_VOICE_TTS_WAV_CMD", () => {
    vi.mocked(spawn).mockClear();

    expect(() => speak("hi", { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path} {audio_path}" } })).toThrow(
      /OMC_VOICE_TTS_WAV_CMD/,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not start an engine for empty text", () => {
    expect(speak("", { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" } })).toBeNull();
  });

  it("removes the spoken text when stopSpeaking() interrupts the engine", async () => {
    const stateDir = join(dir, "omc-home", "state");
    const pidFile = join(dir, "long-engine.pid");
    fakeEngine(dir, "long-tts", `echo $$ > "${pidFile}"; exec sleep 30`);
    const env = { ...process.env, OMC_VOICE_TTS_CMD: "long-tts {text_path}" };
    const spokenTexts = () => readdirSync(stateDir).filter((name) => name.startsWith("voice-speech-"));

    speak("a long reply", { env });
    await waitFor(() => existsSync(pidFile));
    const engine = Number(readFileSync(pidFile, "utf8").trim());
    expect(spokenTexts()).toHaveLength(1);

    expect(stopSpeaking()).toBe(true);
    expect(spokenTexts()).toEqual([]);
    await waitFor(() => !isAlive(engine));
  });

  it("removes the speaker record once the engine has ended", async () => {
    const out = join(dir, "done.txt");
    const speakerRecord = join(dir, "omc-home", "state", "voice-speaker.pid");
    fakeEngine(dir, "quick-tts", `cat "$1" > "${out}"`);

    speak("short reply", { env: { ...process.env, OMC_VOICE_TTS_CMD: "quick-tts {text_path}" } });

    await waitFor(() => existsSync(out));
    await waitFor(() => !existsSync(speakerRecord));
  });

  it("ends the runner's whole process tree with taskkill on Windows, which has no process group", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "a long reply");
    writeFileSync(join(stateDir, "voice-speaker.pid"), `4242\nwin-identity\n${text}\n`);
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce("win-identity");
    vi.mocked(spawnSync).mockReturnValueOnce({ status: 0 } as ReturnType<typeof spawnSync>);
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      expect(stopSpeaking()).toBe(true);
      expect(spawnSync).toHaveBeenCalledWith(
        "taskkill",
        ["/PID", "4242", "/T", "/F"],
        expect.objectContaining({ windowsHide: true, timeout: expect.any(Number) }),
      );
      expect(kill).not.toHaveBeenCalled();
      expect(existsSync(text)).toBe(false);
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
      kill.mockRestore();
    }
  });

  it("starts the engine runner detached, with stdio ignored and no console window", () => {
    vi.mocked(spawn).mockClear();
    speak("hi", { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" } });
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      expect.any(Array),
      expect.objectContaining({ detached: true, stdio: "ignore", windowsHide: true }),
    );
  });

  it("does not signal a process that does not hold the start identity in the speaker record", async () => {
    mkdirSync(join(dir, "omc-home", "state"), { recursive: true });
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    other.unref();
    const pid = other.pid as number;
    try {
      // The record names the pid but carries an identity the process does not have: a reused pid.
      writeFileSync(
        join(dir, "omc-home", "state", "voice-speaker.pid"),
        `${pid}\n0\n${join(dir, "omc-home", "state", "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt")}\n`,
      );

      expect(stopSpeaking()).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(isAlive(pid)).toBe(true);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });

  it("does not crash the host when the engine cannot be started", () => {
    const failed = new EventEmitter() as EventEmitter & { pid?: number; unref: () => void };
    failed.unref = () => {};
    vi.mocked(spawn).mockReturnValueOnce(failed as unknown as ReturnType<typeof spawn>);

    expect(() => speak("x", { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" } })).toThrow(
      "could not start the speech process",
    );
    expect(failed.listenerCount("error")).toBeGreaterThan(0);
  });

  it("keeps a voice name with spaces as one argument", async () => {
    const out = join(dir, "args.txt");
    fakeEngine(dir, "argv-tts", `printf '%s\\n' "$@" > "${out}"`);

    speak("hi", { env: { ...process.env, OMC_VOICE_TTS_CMD: "argv-tts -v {voice} -f {text_path}" }, voice: "Zosia Premium" });

    await waitFor(() => written(out));
    const lines = readFileSync(out, "utf8").trimEnd().split("\n");
    expect(lines.slice(0, 3)).toEqual(["-v", "Zosia Premium", "-f"]);
  });

  it("does not delete a file that the speaker record names outside the state directory", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const outside = join(dir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(outside, "keep me");
    writeFileSync(join(stateDir, "voice-speaker.pid"), `4242\nwin-identity\n${outside}\n`);

    expect(stopSpeaking()).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("keep me");
  });

  it("treats a malformed speaker record as none and removes it", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "voice-speaker.pid"), "not-a-pid\nid\n/x\n");

    expect(stopSpeaking()).toBe(false);
    expect(existsSync(join(stateDir, "voice-speaker.pid"))).toBe(false);
  });
});

describe("splitArgv, engineEnv and describeEngine", () => {
  it("groups quoted tokens and refuses an unclosed quote", () => {
    expect(splitArgv(`say -v "Zosia Premium" -f '{text_path}'`)).toEqual(["say", "-v", "Zosia Premium", "-f", "{text_path}"]);
    expect(() => splitArgv('say "unclosed')).toThrow("unclosed quote");
  });

  it("drops OMC_* variables and credential-looking names, and keeps ordinary ones", () => {
    expect(
      engineEnv({
        PATH: "/bin",
        HOME: "/home/u",
        FOO_API_KEY: "x",
        DB_SECRET: "y",
        DB_PASSWORD: "z",
        GITHUB_TOKEN: "t",
        OMC_TELEGRAM_BOT_TOKEN: "o",
      }),
    ).toEqual({ PATH: "/bin", HOME: "/home/u" });
  });

  it("names the default engine per platform, and says none without one", () => {
    expect(describeEngine({}, "darwin")).toBe("say -f {text_path}");
    expect(describeEngine({}, "linux")).toBe("espeak-ng -f {text_path}");
    expect(describeEngine({}, "win32")).toBe("none (set OMC_VOICE_TTS_CMD)");
    expect(describeEngine({ OMC_VOICE_TTS_CMD: "fake {text_path}" }, "win32")).toBe("fake {text_path}");
  });
});
