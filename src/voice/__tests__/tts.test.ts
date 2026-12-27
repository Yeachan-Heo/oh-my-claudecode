import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "child_process";
import { EventEmitter } from "events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { buildSync } from "esbuild";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { getProcessStartIdentitySync } from "../../platform/process-utils.js";
import { describeEngine, engineEnv, speak, splitArgv, stopSpeaking, synthesizeToFile } from "../index.js";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync) };
});

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), writeFileSync: vi.fn(actual.writeFileSync) };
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
    try {
      // A test may leave a detached speaker running; end it before removing its state directory.
      try {
        stopSpeaking();
      } catch {
        // Best-effort cleanup; the temporary directory is removed below either way.
      }
    } finally {
      process.env.PATH = savedPath;
      if (savedHome === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = savedHome;
      if (savedToken === undefined) delete process.env.OMC_TELEGRAM_BOT_TOKEN;
      else process.env.OMC_TELEGRAM_BOT_TOKEN = savedToken;
      rmSync(dir, { recursive: true, force: true });
    }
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

  it("waits for another OMC process's speaker operation before it starts an engine", async () => {
    const out = join(dir, "serialized.txt");
    fakeEngine(dir, "serialized-tts", `cat "$1" > "${out}"`);
    const bundle = join(dir, "tts.mjs");
    buildSync({
      entryPoints: [fileURLToPath(new URL("../tts.ts", import.meta.url))],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: bundle,
      logLevel: "silent",
    });
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const lock = join(stateDir, "voice-speaker.lock");
    // A valid JSON owner keeps this process as the live holder; the wait is longer than the ownerless threshold so the
    // live-owner path, not the ownerless aging path, is what keeps the child waiting.
    writeFileSync(
      lock,
      JSON.stringify({ pid: process.pid, processStart: getProcessStartIdentitySync(process.pid), nonce: randomUUID() }),
    );

    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(bundle)}); console.log("ready"); m.speak("locked", { env: process.env });`,
      ],
      {
        cwd: dir,
        env: { ...process.env, OMC_HOME: join(dir, "omc-home"), OMC_VOICE_TTS_CMD: "serialized-tts {text_path}" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const ready = new Promise<void>((resolve) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("ready")) resolve();
      });
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    try {
      await ready;
      await new Promise((resolve) => setTimeout(resolve, 2200));
      // The child holds no lock yet, so it has not started its engine while this process holds the lock.
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(lock, { force: true });
    }
    expect(await exited).toBe(0);
    await waitFor(() => written(out));
    expect(readFileSync(out, "utf8")).toBe("locked");
    expect(existsSync(lock)).toBe(false);
  });

  it("takes over a lock whose pid was reused by an unrelated process", async () => {
    const out = join(dir, "reused-pid.txt");
    fakeEngine(dir, "reused-pid-tts", `cat "$1" > "${out}"`);
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    // The pid is alive (this process), but its start identity is from another process generation.
    const lock = join(stateDir, "voice-speaker.lock");
    writeFileSync(
      lock,
      JSON.stringify({ pid: process.pid, processStart: "previous-generation", nonce: randomUUID() }),
    );
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);

    speak("after the reused pid", { env: { ...process.env, OMC_VOICE_TTS_CMD: "reused-pid-tts {text_path}" } });

    await waitFor(() => written(out));
    expect(readFileSync(out, "utf8")).toBe("after the reused pid");
    expect(existsSync(join(stateDir, "voice-speaker.lock"))).toBe(false);
  });

  it("keeps tracking when the speaker record cannot be read", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const record = join(stateDir, "voice-speaker.pid");
    writeFileSync(record, `${process.pid}\nrecorded-identity\n/x\n`);
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    });

    expect(stopSpeaking()).toBe(false);
    expect(existsSync(record)).toBe(true);
  });

  it("escalates to SIGKILL when the engine ignores SIGTERM", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "a long reply");
    const record = join(stateDir, "voice-speaker.pid");
    writeFileSync(record, `${process.pid}\nrecorded-identity\n${text}\n`);

    vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce("recorded-identity");
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      expect(stopSpeaking()).toBe(true);
      expect(kill).toHaveBeenCalledWith(-process.pid, "SIGTERM");
      expect(kill).toHaveBeenCalledWith(-process.pid, "SIGKILL");
    } finally {
      kill.mockRestore();
    }
    expect(existsSync(record)).toBe(false);
    expect(existsSync(text)).toBe(false);
  });

  it("keeps tracking when a dead runner's group cannot be verified", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "a long reply");
    const dead = spawnSync(process.execPath, ["-e", ""]);
    const record = join(stateDir, "voice-speaker.pid");
    writeFileSync(record, `${dead.pid}\nrecorded-identity\n${text}\n`);

    vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce(null);
    const signals: Array<[number, string | number | undefined]> = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target === dead.pid) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      // The group id is still in use, but it cannot be proven to be the recorded runner's group.
      signals.push([target, signal]);
      return true;
    });
    try {
      expect(stopSpeaking()).toBe(false);
    } finally {
      kill.mockRestore();
    }
    // Only the liveness probe ran; the ambiguous group was not signalled.
    expect(signals.every(([, signal]) => signal === 0)).toBe(true);
    expect(existsSync(record)).toBe(true);
    expect(existsSync(text)).toBe(true);
  });

  it("force-stops the runner when the identity record cannot be published", async () => {
    const actualFs = await vi.importActual<typeof import("fs")>("fs");
    const stateDir = join(dir, "omc-home", "state");
    fakeEngine(dir, "rollback-tts", "exec sleep 30");
    const record = join(stateDir, "voice-speaker.pid");
    vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
      // The final record has pid, identity and text lines; the pending one has only three parts.
      if (typeof data === "string" && data.split("\n").length === 4) throw new Error("disk full");
      return actualFs.writeFileSync(path, data, options);
    });
    try {
      expect(() => speak("rollback", { env: { ...process.env, OMC_VOICE_TTS_CMD: "rollback-tts {text_path}" } })).toThrow(
        "disk full",
      );
    } finally {
      vi.mocked(writeFileSync).mockImplementation(actualFs.writeFileSync);
    }

    await waitFor(() => !existsSync(record) && !existsSync(join(stateDir, "voice-speaker.lock")));
  });

  it("removes the spoken text and speaker record when the engine cannot start", async () => {
    const stateDir = join(dir, "omc-home", "state");
    speak("missing engine", { env: { ...process.env, OMC_VOICE_TTS_CMD: `missing-tts-${randomUUID()} {text_path}` } });

    await waitFor(
      () =>
        !existsSync(join(stateDir, "voice-speaker.pid")) &&
        readdirSync(stateDir).every((name) => !name.startsWith("voice-speech-")),
    );
  });

  it("keeps the speaker record when the start identity cannot be verified", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "a long reply");
    const record = join(stateDir, "voice-speaker.pid");
    writeFileSync(record, `${process.pid}\nrecorded-identity\n${text}\n`);

    vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce(null);
    expect(stopSpeaking()).toBe(false);
    expect(existsSync(record)).toBe(true);
    expect(existsSync(text)).toBe(true);

    // A later stop with a verified identity still ends the speaker that the first attempt could not verify.
    let signalled = false;
    const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target < 0) {
        if (signal === 0) {
          if (signalled) throw Object.assign(new Error("gone"), { code: "ESRCH" });
          return true;
        }
        signalled = true;
        return true;
      }
      return true;
    });
    try {
      vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce("recorded-identity");
      expect(stopSpeaking()).toBe(true);
    } finally {
      kill.mockRestore();
    }
    expect(existsSync(record)).toBe(false);
    expect(existsSync(text)).toBe(false);
  });

  it("does not start a second engine while the running speaker cannot be verified", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "a long reply");
    const record = join(stateDir, "voice-speaker.pid");
    writeFileSync(record, `${process.pid}\nrecorded-identity\n${text}\n`);
    const out = join(dir, "second.txt");
    fakeEngine(dir, "second-tts", `cat "$1" > "${out}"`);

    vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce(null);
    expect(() => speak("second", { env: { ...process.env, OMC_VOICE_TTS_CMD: "second-tts {text_path}" } })).toThrow(
      "could not verify the running speaker",
    );
    expect(existsSync(out)).toBe(false);
    expect(existsSync(record)).toBe(true);
    expect(existsSync(text)).toBe(true);
  });

  it("takes over a lock whose owner process is gone", async () => {
    const out = join(dir, "dead-owner.txt");
    fakeEngine(dir, "dead-owner-tts", `cat "$1" > "${out}"`);
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]);
    writeFileSync(join(stateDir, "voice-speaker.lock"), JSON.stringify({ pid: dead.pid, nonce: randomUUID() }));

    speak("after the dead owner", { env: { ...process.env, OMC_VOICE_TTS_CMD: "dead-owner-tts {text_path}" } });

    expect(existsSync(join(stateDir, "voice-speaker.lock"))).toBe(false);
    await waitFor(() => written(out));
    expect(readFileSync(out, "utf8")).toBe("after the dead owner");
  });

  it("recovers an ownerless lock left by a write that never finished", async () => {
    const out = join(dir, "ownerless.txt");
    fakeEngine(dir, "ownerless-tts", `cat "$1" > "${out}"`);
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const lock = join(stateDir, "voice-speaker.lock");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);

    speak("after the ownerless lock", { env: { ...process.env, OMC_VOICE_TTS_CMD: "ownerless-tts {text_path}" } });

    expect(existsSync(lock)).toBe(false);
    await waitFor(() => written(out));
    expect(readFileSync(out, "utf8")).toBe("after the ownerless lock");
  });

  it("keeps tracking when a live speaker cannot be signalled", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "a long reply");
    const record = join(stateDir, "voice-speaker.pid");
    writeFileSync(record, `${process.pid}\nrecorded-identity\n${text}\n`);

    vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce("recorded-identity");
    const kill = vi.spyOn(process, "kill").mockImplementation((target) => {
      if (target < 0) throw Object.assign(new Error("signal denied"), { code: "EPERM" });
      return true;
    });
    try {
      expect(stopSpeaking()).toBe(false);
    } finally {
      kill.mockRestore();
    }
    expect(existsSync(record)).toBe(true);
    expect(existsSync(text)).toBe(true);
  });

  it("keeps a pending record when the startup identity lookup fails", async () => {
    const stateDir = join(dir, "omc-home", "state");
    const enginePid = join(dir, "pending-engine.pid");
    fakeEngine(dir, "pending-tts", `echo $$ > "${enginePid}"; exec sleep 30`);
    const record = join(stateDir, "voice-speaker.pid");

    vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce(null);
    const pid = speak("pending identity", { env: { ...process.env, OMC_VOICE_TTS_CMD: "pending-tts {text_path}" } });
    expect(pid).toBeTypeOf("number");
    const lines = readFileSync(record, "utf8").split("\n");
    expect(lines[0]).toBe(String(pid));
    expect(lines[1]).toBe("pending");

    // The live pid cannot be verified, so a stop blocks and keeps the record for a later attempt.
    expect(stopSpeaking()).toBe(false);
    expect(existsSync(record)).toBe(true);

    // Once the runner is gone the pending record is discarded.
    try {
      process.kill(-(pid as number), "SIGKILL");
    } catch {
      // already gone
    }
    await waitFor(() => !isAlive(pid as number));
    expect(stopSpeaking()).toBe(false);
    expect(existsSync(record)).toBe(false);
  });

  it("discards the record of a speaker whose pid is gone", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "a long reply");
    const dead = spawnSync(process.execPath, ["-e", ""]);
    const record = join(stateDir, "voice-speaker.pid");
    writeFileSync(record, `${dead.pid}\nrecorded-identity\n${text}\n`);
    vi.mocked(getProcessStartIdentitySync).mockReturnValueOnce(null);

    expect(stopSpeaking()).toBe(false);
    expect(existsSync(record)).toBe(false);
    expect(existsSync(text)).toBe(false);
  });

  it("treats a speaker record removed by the runner as absent", () => {
    const stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "voice-speaker.pid"), `4242\nrecorded-identity\n/x\n`);
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("the runner removed the record"), { code: "ENOENT" });
    });

    expect(stopSpeaking()).toBe(false);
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

// The fake engines are /bin/sh scripts, so this block runs only where a POSIX shell exists.
describe.skipIf(process.platform === "win32")("synthesizeToFile", () => {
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

  it("a platform without a default engine needs OMC_VOICE_TTS_WAV_CMD and writes nothing", async () => {
    const wav = join(dir, "e.wav");

    await expect(synthesizeToFile("hi", wav, { platform: "freebsd", env: { ...process.env } })).rejects.toThrow(
      /OMC_VOICE_TTS_WAV_CMD/,
    );
    expect(existsSync(wav)).toBe(false);
  });

  it("uses the platform's file form when OMC_VOICE_TTS_WAV_CMD is unset", async () => {
    fakeEngine(dir, "say", 'while [ "$1" != "-o" ]; do shift; done; printf RIFFdata > "$2"');
    const wav = join(dir, "f.wav");

    await synthesizeToFile("hi", wav, { platform: "darwin", env: { ...process.env } });

    expect(readFileSync(wav, "utf8")).toBe("RIFFdata");
  });

  it("keeps a voice name with spaces as one argument", async () => {
    fakeEngine(dir, "voice-wav", '[ "$1" = "Zosia Premium" ] || exit 5; printf RIFFvoice > "$3"');
    const wav = join(dir, "g.wav");

    await synthesizeToFile("hi", wav, {
      voice: "Zosia Premium",
      env: { ...process.env, OMC_VOICE_TTS_WAV_CMD: 'voice-wav "{voice}" {text_path} {audio_path}' },
    });

    expect(readFileSync(wav, "utf8")).toBe("RIFFvoice");
  });

  it("ends an engine that runs past 60 seconds, with the processes it started, and rejects", async () => {
    const started = join(dir, "started");
    const childPid = join(dir, "child.pid");
    // Not exec: the engine is a shell with a child that sleeps, so the timeout must end both.
    fakeEngine(dir, "hang-wav", `sleep 30 & echo $! > ${childPid}; touch ${started}; wait`);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = synthesizeToFile("hi", join(dir, "d.wav"), {
        env: { ...process.env, OMC_VOICE_TTS_WAV_CMD: "hang-wav {text_path} {audio_path}" },
      });
      pending.catch(() => {}); // handled below; keeps a failed start from becoming an unhandled rejection
      // The engine must really be running before the clock moves. The wait ends at a wall-clock deadline, not after a loop count.
      await waitUntil(() => existsSync(started), 10_000);
      const child = Number(readFileSync(childPid, "utf8"));
      vi.advanceTimersByTime(60_000);
      await expect(pending).rejects.toThrow(/time limit of 60000 ms/);
      await waitUntil(() => !isEnded(child), 10_000);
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

/** Polls a condition until it holds, up to a wall-clock deadline. Date is not faked in these tests. */
async function waitUntil(condition: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`condition not met within ${ms} ms`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A zombie (killed, not yet reaped by its parent) counts as ended. POSIX only: the callers skip on win32. */
function isEnded(pid: number): boolean {
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
  } catch {
    return false;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("splitArgv and engineEnv", () => {
  it("groups quoted tokens and refuses an unclosed quote", () => {
    expect(splitArgv("say -f '{text_path}'", "OMC_VOICE_TTS_WAV_CMD")).toEqual(["say", "-f", "{text_path}"]);
    expect(splitArgv('say -v "Zosia Premium" -f {text_path}', "OMC_VOICE_TTS_WAV_CMD")).toEqual([
      "say",
      "-v",
      "Zosia Premium",
      "-f",
      "{text_path}",
    ]);
    expect(() => splitArgv('say "unclosed', "OMC_VOICE_TTS_WAV_CMD")).toThrow("OMC_VOICE_TTS_WAV_CMD has an unclosed quote");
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

});
