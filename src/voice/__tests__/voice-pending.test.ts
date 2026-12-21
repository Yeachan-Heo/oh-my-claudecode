import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { getProcessStartIdentitySync } from "../../platform/process-utils.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const KEYWORD_DETECTOR = join(REPO_ROOT, "scripts", "keyword-detector.mjs");
const PATHS_MODULE = join(REPO_ROOT, "dist", "utils", "paths.js");
const NOTE = "Spoken request: answer in up to 3 short sentences, no tables or code, ask one question at a time.";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, timeoutMs = 3000): Promise<boolean> {
  const started = Date.now();
  while (isAlive(pid)) {
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

describe("voice-pending note in the prompt hook", () => {
  beforeAll(() => {
    // dist/ holds the compiled path helper the hook loads; it is regenerated here when missing.
    if (!existsSync(PATHS_MODULE)) {
      execFileSync(process.execPath, [join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(REPO_ROOT, "tsconfig.build.json")], {
        cwd: REPO_ROOT,
        stdio: "pipe",
        timeout: 600_000,
      });
    }
  }, 600_000);

  let dir: string;
  let stateDir: string;
  let speaker: ChildProcess | undefined;
  const names = ["OMC_HOME", "OMC_VOICE"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-voice-pending-"));
    stateDir = join(dir, "omc-home", "state");
    mkdirSync(stateDir, { recursive: true });
    for (const name of names) saved[name] = process.env[name];
  });

  afterEach(() => {
    speaker?.kill("SIGKILL");
    speaker = undefined;
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function runHook(voiceOn: boolean, prompt = "please check the build"): string {
    const env: NodeJS.ProcessEnv = { ...process.env, OMC_HOME: join(dir, "omc-home") };
    if (voiceOn) env.OMC_VOICE = "1";
    else delete env.OMC_VOICE;
    const result = spawnSync(process.execPath, [KEYWORD_DETECTOR], {
      input: JSON.stringify({ prompt, session_id: "voice-test", cwd: dir }),
      env,
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
    });
    return result.stdout;
  }

  function writePending(createdAt: number): string {
    const path = join(stateDir, "voice-pending.json");
    writeFileSync(path, JSON.stringify({ createdAt }));
    return path;
  }

  it("adds the answer-style note for a request spoken within 60 seconds and removes the marker", () => {
    const marker = writePending(Date.now() - 10_000);

    const stdout = runHook(true);

    expect(stdout).toContain(NOTE);
    expect(existsSync(marker)).toBe(false);
  });

  it("interrupts the speech process of the previous reply and removes its spoken text", async () => {
    speaker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    speaker.unref();
    const pid = speaker.pid as number;
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "the whole reply");
    writeFileSync(join(stateDir, "voice-speaker.pid"), `${pid}\n${getProcessStartIdentitySync(pid)}\n${text}\n`);
    writePending(Date.now() - 5_000);

    runHook(true);

    expect(await waitDead(pid)).toBe(true);
    expect(existsSync(text)).toBe(false);
  });

  it("removes only a spoken-text file of the state directory that the record names", () => {
    speaker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    speaker.unref();
    // The name matches the spoken-text pattern, so only the directory check keeps this file.
    const outside = join(dir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(outside, "keep me");
    writeFileSync(join(stateDir, "voice-speaker.pid"), `${speaker.pid}\n0\n${outside}\n`);
    writePending(Date.now() - 5_000);

    runHook(true);

    expect(existsSync(outside)).toBe(true);
  });

  it("does not interrupt a process whose start identity differs from the speaker record", async () => {
    speaker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    speaker.unref();
    const pid = speaker.pid as number;
    // The record names this pid with an identity it does not have: the pid was reused by another process.
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "the whole reply");
    writeFileSync(join(stateDir, "voice-speaker.pid"), `${pid}\n0\n${text}\n`);
    writePending(Date.now() - 5_000);

    runHook(true);

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(isAlive(pid)).toBe(true);
    // The runner that wrote the text file is gone, so the file is orphaned either way.
    expect(existsSync(text)).toBe(false);
  });

  it("keeps a speaker record that cannot be verified, with its spoken text", () => {
    speaker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    speaker.unref();
    const record = join(stateDir, "voice-speaker.pid");
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "the whole reply");

    // The runner whose identity lookup has not completed, and a runner that is gone.
    for (const content of [`${speaker.pid}\npending\n${text}\n`, `999999\n0\n${text}\n`]) {
      writeFileSync(record, content);
      writePending(Date.now() - 5_000);

      expect(runHook(true)).toContain(NOTE);

      expect(readFileSync(record, "utf8")).toBe(content);
      expect(existsSync(text)).toBe(true);
    }
  });

  it("separates the note from the notes after it with a blank line", () => {
    writePending(Date.now() - 10_000);

    const stdout = runHook(true);
    const output = JSON.parse(stdout.trim().split("\n").pop() ?? "");

    expect(output.hookSpecificOutput.additionalContext).toContain(`${NOTE}\n\n`);
  });

  it("adds no note for a marker older than 60 seconds, but still removes it", () => {
    const marker = writePending(Date.now() - 120_000);

    const stdout = runHook(true);

    expect(stdout).not.toContain("Spoken request:");
    expect(existsSync(marker)).toBe(false);
  });

  it("leaves a live speech running when the marker is older than 60 seconds", async () => {
    speaker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    speaker.unref();
    const pid = speaker.pid as number;
    const text = join(stateDir, "voice-speech-0f3c2a1e-1111-4222-8333-444455556666.txt");
    writeFileSync(text, "the whole reply");
    writeFileSync(join(stateDir, "voice-speaker.pid"), `${pid}\n${getProcessStartIdentitySync(pid)}\n${text}\n`);
    writePending(Date.now() - 120_000);

    runHook(true);

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(isAlive(pid)).toBe(true);
    expect(existsSync(text)).toBe(true);
  });

  it("adds no note for a marker dated in the future, and removes it", () => {
    const marker = writePending(Date.now() + 120_000);

    const stdout = runHook(true);

    expect(stdout).not.toContain("Spoken request:");
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps the keyword handling of the prompt when the speaker record cannot be read", () => {
    // A directory where the record should be: reading it throws, which must not change keyword detection.
    mkdirSync(join(stateDir, "voice-speaker.pid"));
    writePending(Date.now() - 5_000);

    const stdout = runHook(true, "ralph fix the build");

    expect(stdout.toLowerCase()).toContain("ralph");
    expect(stdout).not.toContain('"suppressOutput":true');
  });

  it("does nothing with OMC_VOICE unset", () => {
    const marker = writePending(Date.now() - 10_000);

    const stdout = runHook(false);

    expect(stdout).not.toContain("Spoken request:");
    expect(existsSync(marker)).toBe(true);
  });
});
