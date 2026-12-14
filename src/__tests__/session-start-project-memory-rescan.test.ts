import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { detectProjectEnvironment } from "../hooks/project-memory/detector.js";

const SCRIPT_PATH = join(process.cwd(), "scripts", "session-start.mjs");
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

async function withProject(run: (projectDir: string, runHook: (preload?: string) => string) => Promise<void> | void) {
  const sandbox = mkdtempSync(join(tmpdir(), "omc-session-start-pm-"));
  const projectDir = join(sandbox, "project");
  mkdirSync(projectDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: projectDir, stdio: "ignore" });
  writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "probe", scripts: { test: "vitest" } }));

  const runHook = (preload?: string) => {
    const result = spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), SCRIPT_PATH], {
      cwd: projectDir,
      input: JSON.stringify({ cwd: projectDir, session_id: "sess-pm", hook_event_name: "SessionStart" }),
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: process.cwd(), CLAUDE_CONFIG_DIR: join(sandbox, "claude"), OMC_STATE_DIR: "" },
    });
    expect(result.status).toBe(0);
    return result.stdout;
  };

  try {
    await run(projectDir, runHook);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

describe("session-start with stale project memory", () => {
  it("delivers pending tasks without another memory read after a rescan timeout", () =>
    withProject((projectDir, runHook) => {
      const root = join(projectDir, ".omc");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "todos.json"), '[{"status":"pending"}]');
      writeFileSync(join(root, "project-memory.json"), '{"lastScanned":0}');

      const preload = join(projectDir, "blocked-memory.cjs");
      writeFileSync(preload, `
        const fs = require("node:fs");
        const read = fs.promises.readFile;
        fs.promises.readFile = function (path, ...args) {
          if (String(path).endsWith("project-memory.json")) {
            fs.appendFileSync("memory-reads", ".");
            return new Promise(() => {});
          }
          return read.call(this, path, ...args);
        };
        require("node:module").syncBuiltinESMExports();
      `);
      expect(runHook(preload)).toContain("[PENDING TASKS DETECTED]");
      expect(readFileSync(join(projectDir, "memory-reads"), "utf8")).toBe(".");
    }));

  it("preserves pending tasks and the summary when only one memory read fits", () =>
    withProject(async (projectDir, runHook) => {
      const root = join(projectDir, ".omc");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "todos.json"), '[{"status":"pending"}]');
      writeFileSync(join(root, "project-memory.json"), JSON.stringify(await detectProjectEnvironment(projectDir)));

      // Model 1800ms left and 950ms per asynchronous load without wall-clock sleeps.
      const preload = join(projectDir, "slow-memory.cjs");
      writeFileSync(preload, `
        const fs = require("node:fs");
        let now = Date.now();
        Date.now = () => now;
        process.env.OMC_SESSION_START_DEADLINE_MS = String(now + 1800);
        const read = fs.promises.readFile;
        fs.promises.readFile = async function (path, ...args) {
          if (String(path).endsWith("project-memory.json")) {
            now += 950;
            fs.appendFileSync("memory-reads", ".");
          }
          return read.call(this, path, ...args);
        };
        require("node:module").syncBuiltinESMExports();
      `);
      const output = runHook(preload);
      expect(output).toContain("[PENDING TASKS DETECTED]");
      expect(output).toContain("<project-memory-context>");
      expect(readFileSync(join(projectDir, "memory-reads"), "utf8")).toBe(".");
    }));

  it("rescans stale memory and keeps its hot paths and extra keys", () =>
    withProject(async (projectDir, runHook) => {
      const memoryPath = join(projectDir, ".omc", "project-memory.json");
      mkdirSync(join(projectDir, ".omc"), { recursive: true });
      const seeded = JSON.stringify({
        ...(await detectProjectEnvironment(projectDir)),
        lastScanned: Date.now() - TWO_DAYS_MS,
        hotPaths: [{ path: "src/keep.ts", accessCount: 7, lastAccessed: Date.now(), type: "file" }],
        probeExtraKey: "written by project_memory_write",
      });
      writeFileSync(memoryPath, seeded);

      expect(runHook()).toContain("<project-memory-context>");
      const rescanned = JSON.parse(readFileSync(memoryPath, "utf-8"));
      expect(rescanned.hotPaths).toEqual(expect.arrayContaining([expect.objectContaining({ path: "src/keep.ts" })]));
      expect(rescanned.probeExtraKey).toBe("written by project_memory_write");
    }));

  it("shows detected context on a first run and saves the rescan to project memory", () =>
    withProject((projectDir, runHook) => {
      expect(runHook()).toContain("<project-memory-context>");
      expect(existsSync(join(projectDir, ".omc", "project-memory.json"))).toBe(true);
    }));
});
