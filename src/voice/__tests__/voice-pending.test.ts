import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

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

  function runHook(voiceOn: boolean): string {
    const env: NodeJS.ProcessEnv = { ...process.env, OMC_HOME: join(dir, "omc-home") };
    if (voiceOn) env.OMC_VOICE = "1";
    else delete env.OMC_VOICE;
    const result = spawnSync(process.execPath, [KEYWORD_DETECTOR], {
      input: JSON.stringify({ prompt: "please check the build", session_id: "voice-test", cwd: dir }),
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

  it("interrupts the speech process of the previous reply", async () => {
    speaker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    speaker.unref();
    const pid = speaker.pid as number;
    writeFileSync(join(stateDir, "voice-speaker.pid"), String(pid));
    writePending(Date.now() - 5_000);

    runHook(true);

    expect(await waitDead(pid)).toBe(true);
  });

  it("adds no note for a marker older than 60 seconds, but still removes it", () => {
    const marker = writePending(Date.now() - 120_000);

    const stdout = runHook(true);

    expect(stdout).not.toContain("Spoken request:");
    expect(existsSync(marker)).toBe(false);
  });

  it("does nothing with OMC_VOICE unset", () => {
    const marker = writePending(Date.now() - 10_000);

    const stdout = runHook(false);

    expect(stdout).not.toContain("Spoken request:");
    expect(existsSync(marker)).toBe(true);
  });
});
