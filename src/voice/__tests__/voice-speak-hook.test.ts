import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HOOK_LIB = join(REPO_ROOT, "scripts", "lib", "voice-speak.mjs");
const REPLY_MODULE = join(REPO_ROOT, "dist", "voice", "reply.js");
const PERSISTENT_MODE = join(REPO_ROOT, "scripts", "persistent-mode.mjs");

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

describe("Stop hook speech (scripts/lib/voice-speak.mjs)", () => {
  beforeAll(() => {
    // dist/ is the compiled output that the hook loads; it is regenerated here when missing.
    if (!existsSync(REPLY_MODULE)) {
      execFileSync(process.execPath, [join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(REPO_ROOT, "tsconfig.build.json")], {
        cwd: REPO_ROOT,
        stdio: "pipe",
        timeout: 600_000,
      });
    }
  }, 600_000);

  let dir: string;
  let savedPath: string | undefined;
  let savedHome: string | undefined;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-voice-hook-"));
    savedPath = process.env.PATH;
    savedHome = process.env.OMC_HOME;
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    process.env.OMC_HOME = join(dir, "omc-home");
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeTts(): string {
    const out = join(dir, "out.txt");
    const path = join(dir, "fake-tts");
    writeFileSync(path, `#!/bin/sh\ncat "$1" > "${out}"\n`);
    chmodSync(path, 0o755);
    return out;
  }

  it("speaks the reply with the links replaced by a word", async () => {
    const out = fakeTts();
    const { speakStopReply } = await import(pathToFileURL(HOOK_LIB).href);

    const spoke = await speakStopReply(
      { last_assistant_message: "Done. See https://x.io" },
      { ...process.env, OMC_VOICE: "1", OMC_VOICE_TTS_CMD: "fake-tts {text_path}" },
    );

    expect(spoke).toBe(true);
    await waitFor(() => written(out));
    expect(readFileSync(out, "utf8")).toBe("Done. See link.");
  });

  it("passes the configured voice id to the engine", async () => {
    mkdirSync(join(dir, "claude"), { recursive: true });
    writeFileSync(join(dir, "claude", ".omc-config.json"), JSON.stringify({ voice: { voiceId: "polish-1" } }));
    const voiceOut = join(dir, "voice.txt");
    const out = join(dir, "out.txt");
    const path = join(dir, "voice-tts");
    writeFileSync(path, `#!/bin/sh\nprintf '%s' "$1" > "${voiceOut}"\ncat "$2" > "${out}"\n`);
    chmodSync(path, 0o755);
    const { speakStopReply } = await import(pathToFileURL(HOOK_LIB).href);

    const spoke = await speakStopReply(
      { last_assistant_message: "Done." },
      { ...process.env, OMC_VOICE: "1", OMC_VOICE_TTS_CMD: "voice-tts {voice} {text_path}" },
    );

    expect(spoke).toBe(true);
    await waitFor(() => existsSync(out), 15000);
    expect(readFileSync(voiceOut, "utf8")).toBe("polish-1");
  });

  describe("Stop hook wiring (scripts/persistent-mode.mjs)", () => {
    function runStopHook(env: NodeJS.ProcessEnv): { status: number | null; elapsedMs: number } {
      const started = Date.now();
      const result = spawnSync(process.execPath, [PERSISTENT_MODE], {
        input: JSON.stringify({ cwd: dir, session_id: "voice-stop-hook", last_assistant_message: "Done. See https://x.io" }),
        env,
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
      });
      return { status: result.status, elapsedMs: Date.now() - started };
    }

    function fakeTts(): string {
      const out = join(dir, "out.txt");
      const path = join(dir, "fake-tts");
      writeFileSync(path, `#!/bin/sh\ncat "$1" > "${out}"\n`);
      chmodSync(path, 0o755);
      return out;
    }

    it("reads the reply aloud through the engine while OMC_VOICE=1", async () => {
      const out = fakeTts();

      const run = runStopHook({ ...process.env, OMC_VOICE: "1", OMC_VOICE_TTS_CMD: "fake-tts {text_path}" });

      expect(run.status).toBe(0);
      await waitFor(() => written(out), 15000);
      expect(readFileSync(out, "utf8")).toBe("Done. See link.");
    }, 60_000);

    it("starts no speech engine while OMC_VOICE is unset", async () => {
      const out = fakeTts();
      const env: NodeJS.ProcessEnv = { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" };
      delete env.OMC_VOICE;

      const run = runStopHook(env);

      expect(run.status).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(existsSync(out)).toBe(false);
    }, 60_000);

    it("returns before a slow model rewrite finishes", async () => {
      const out = fakeTts();
      // The fake model answers after 6 s; the Stop hook must not wait for it.
      const claude = join(dir, "claude");
      writeFileSync(claude, "#!/bin/sh\ncat >/dev/null\nsleep 6\nprintf 'Rewritten reply.'\n");
      chmodSync(claude, 0o755);

      const run = runStopHook({
        ...process.env,
        OMC_VOICE: "1",
        OMC_VOICE_REWRITE: "model",
        OMC_VOICE_TTS_CMD: "fake-tts {text_path}",
      });

      expect(run.status).toBe(0);
      expect(run.elapsedMs).toBeLessThan(5000);
      await waitFor(() => written(out), 30000);
      expect(readFileSync(out, "utf8")).toBe("Rewritten reply.");
    }, 60_000);
  });

  it("stores the spoken reply, so omc voice latest finds it already read", async () => {
    const out = fakeTts();
    const { speakStopReply } = await import(pathToFileURL(HOOK_LIB).href);
    const env = { ...process.env, OMC_VOICE: "1", OMC_VOICE_TTS_CMD: "fake-tts {text_path}" };

    expect(await speakStopReply({ last_assistant_message: "Done." }, env)).toBe(true);
    await waitFor(() => written(out));
    const latestFile = join(dir, "omc-home", "state", "voice-latest.json");
    await waitFor(() => existsSync(latestFile) && JSON.parse(readFileSync(latestFile, "utf8")).spokenHash !== undefined);
    const { speakLatest } = await import(pathToFileURL(REPLY_MODULE).href);
    expect(await speakLatest(env)).toBe("already-read");
  });

  it("stores the reply while OMC_VOICE is not 1, so omc voice latest reads it once", async () => {
    const out = fakeTts();
    const { speakStopReply } = await import(pathToFileURL(HOOK_LIB).href);
    const env: NodeJS.ProcessEnv = { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" };
    delete env.OMC_VOICE;

    expect(await speakStopReply({ last_assistant_message: "Done." }, env)).toBe(false);
    // The store finishes before the hook returns; no speech starts with it.
    expect(JSON.parse(readFileSync(join(dir, "omc-home", "state", "voice-latest.json"), "utf8")).text).toBe("Done.");
    expect(existsSync(out)).toBe(false);
    const { speakLatest } = await import(pathToFileURL(REPLY_MODULE).href);
    expect(await speakLatest(env)).toBe("spoken");
    await waitFor(() => written(out));
    expect(readFileSync(out, "utf8")).toBe("Done.");
    expect(await speakLatest(env)).toBe("already-read");
  });

  it("stores the reply before speech starts, so a missing engine command does not lose it", async () => {
    const { speakStopReply } = await import(pathToFileURL(HOOK_LIB).href);
    const env = { ...process.env, OMC_VOICE: "1", OMC_VOICE_TTS_CMD: "no-such-tts-engine {text_path}" };

    expect(await speakStopReply({ last_assistant_message: "Done." }, env)).toBe(true);
    const latestFile = join(dir, "omc-home", "state", "voice-latest.json");
    await waitFor(() => existsSync(latestFile), 15000);
    expect(JSON.parse(readFileSync(latestFile, "utf8")).text).toBe("Done.");
  });

  it("starts the detached speech runner without a console window on Windows", () => {
    // Source assertion: a Windows console window opens for a detached child with ignored stdio unless windowsHide is set.
    expect(readFileSync(HOOK_LIB, "utf8")).toMatch(/detached: true, stdio: 'ignore', windowsHide: true/);
  });

  it("does nothing while OMC_VOICE is not 1", async () => {
    const out = fakeTts();
    const { speakStopReply } = await import(pathToFileURL(HOOK_LIB).href);

    const spoke = await speakStopReply(
      { last_assistant_message: "Done. See https://x.io" },
      { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" },
    );

    expect(spoke).toBe(false);
    expect(existsSync(out)).toBe(false);
  });

  it("removes the reply file when the speech process cannot be started", async () => {
    // A non-literal specifier: the module has no type declarations, and this keeps it typed as any.
    const modulePath = join(REPO_ROOT, "scripts", "lib", "voice-speak.mjs");
    const { speakStopReply } = await import(pathToFileURL(modulePath).href);
    // A NUL byte in the environment makes spawn throw synchronously, after the reply file is written.
    const started = await speakStopReply({ last_assistant_message: "Spoken reply." }, { OMC_VOICE: "1", BROKEN: "a\0b" });
    expect(started).toBe(false);
    const leftovers = readdirSync(dir, { recursive: true }).filter((name) => String(name).includes("voice-reply-"));
    expect(leftovers).toEqual([]);
  });
});
