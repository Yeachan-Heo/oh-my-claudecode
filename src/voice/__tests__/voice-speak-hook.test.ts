import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HOOK_LIB = join(REPO_ROOT, "scripts", "lib", "voice-speak.mjs");
const REPLY_MODULE = join(REPO_ROOT, "dist", "voice", "reply.js");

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

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-voice-hook-"));
    savedPath = process.env.PATH;
    savedHome = process.env.OMC_HOME;
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    process.env.OMC_HOME = join(dir, "omc-home");
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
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
    await waitFor(() => existsSync(out));
    expect(readFileSync(out, "utf8")).toBe("Done. See link.");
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
});
