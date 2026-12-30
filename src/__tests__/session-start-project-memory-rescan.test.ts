import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { setTimeout as delay } from "timers/promises";
import { detectProjectEnvironment } from "../hooks/project-memory/detector.js";

const SCRIPT_PATH = join(process.cwd(), "scripts", "session-start.mjs");
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

// A write child can outlive the hook and still add files. rmSync's maxRetries only retries the final rmdir, so repeat the whole removal.
async function removeSandbox(sandbox: string) {
  const deadline = Date.now() + 8_000;
  for (;;) {
    try {
      rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await delay(100);
    }
  }
}

async function withProject(run: (projectDir: string, runHook: (pluginRoot?: string) => string) => Promise<void> | void, env: NodeJS.ProcessEnv = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), "omc-session-start-pm-"));
  const projectDir = join(sandbox, "project");
  mkdirSync(projectDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: projectDir, stdio: "ignore" });
  writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "probe", scripts: { test: "vitest" } }));

  const runHook = (pluginRoot = process.cwd()) => {
    const result = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: projectDir,
      input: JSON.stringify({ cwd: projectDir, session_id: "sess-pm", hook_event_name: "SessionStart" }),
      encoding: "utf-8",
      env: { ...process.env, ...env, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_CONFIG_DIR: join(sandbox, "claude"), OMC_STATE_DIR: "" },
    });
    expect(result.status).toBe(0);
    return result.stdout;
  };

  try {
    await run(projectDir, runHook);
  } finally {
    await removeSandbox(sandbox);
  }
}

describe("session-start with stale project memory", () => {
  it("shows the wiki index when the first write step hangs", () =>
    withProject((projectDir, runHook) => {
      const moduleDir = join(projectDir, "dist", "hooks", "project-memory");
      mkdirSync(moduleDir, { recursive: true });
      // The rescan blocks its child synchronously: the child is disconnected at the budget, and wiki gets a child of its own.
      writeFileSync(join(moduleDir, "index.js"), "exports.registerProjectMemoryContext = () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000); };");
      mkdirSync(join(projectDir, ".omc", "wiki"), { recursive: true });
      writeFileSync(join(projectDir, ".omc", "wiki", "setup-notes.md"), "---\ntitle: Setup notes\ncategory: setup\n---\n\nBuild with pnpm.\n");
      writeFileSync(join(projectDir, ".omc", "wiki", "index.md"), "# Wiki Index\n\n## setup\n\n- [Setup notes](setup-notes.md) - Build with pnpm.\n");
      expect(runHook(projectDir)).toContain("[LLM Wiki: 1 pages at .omc/wiki/]");
    }));

  it("shows the wiki index when the rescan answers and then exits", () =>
    withProject((projectDir, runHook) => {
      const moduleDir = join(projectDir, "dist", "hooks", "project-memory");
      mkdirSync(moduleDir, { recursive: true });
      // The rescan answers, then its child exits at once: wiki finds the child gone and gets its index from a child of its own.
      writeFileSync(join(moduleDir, "index.js"), "exports.registerProjectMemoryContext = async () => { setImmediate(() => process.exit(0)); };");
      mkdirSync(join(projectDir, ".omc", "wiki"), { recursive: true });
      writeFileSync(join(projectDir, ".omc", "wiki", "setup-notes.md"), "---\ntitle: Setup notes\ncategory: setup\n---\n\nBuild with pnpm.\n");
      writeFileSync(join(projectDir, ".omc", "wiki", "index.md"), "# Wiki Index\n\n## setup\n\n- [Setup notes](setup-notes.md) - Build with pnpm.\n");
      expect(runHook(projectDir)).toContain("[LLM Wiki: 1 pages at .omc/wiki/]");
    }));

  it.each(["rescan", "wiki"])("shows the wiki index when sending the %s step throws", (step) =>
    withProject((projectDir, runHook) => {
      const moduleDir = join(projectDir, "dist", "hooks", "project-memory");
      mkdirSync(moduleDir, { recursive: true });
      writeFileSync(join(moduleDir, "index.js"), "exports.registerProjectMemoryContext = async () => {};");
      // The send of the step named by OMC_THROW_STEP throws: no result for it, so wiki gets a child of its own and the hook still ends.
      writeFileSync(join(projectDir, "send-throws.cjs"), `
        const childProcess = require("node:child_process");
        const fork = childProcess.fork;
        childProcess.fork = function (...args) {
          const child = fork.apply(this, args);
          const send = child.send;
          let rescanSent = false;
          child.send = function (message, ...rest) {
            if (message?.step === "rescan") rescanSent = true;
            if (message?.step === (process.env.OMC_THROW_STEP ?? "rescan") && (message.step === "rescan" || rescanSent)) throw new Error("send refused");
            return send.call(this, message, ...rest);
          };
          return child;
        };
        require("node:module").syncBuiltinESMExports();
      `);
      mkdirSync(join(projectDir, ".omc", "wiki"), { recursive: true });
      writeFileSync(join(projectDir, ".omc", "wiki", "setup-notes.md"), "---\ntitle: Setup notes\ncategory: setup\n---\n\nBuild with pnpm.\n");
      writeFileSync(join(projectDir, ".omc", "wiki", "index.md"), "# Wiki Index\n\n## setup\n\n- [Setup notes](setup-notes.md) - Build with pnpm.\n");
      expect(runHook(projectDir)).toContain("[LLM Wiki: 1 pages at .omc/wiki/]");
    }, { NODE_OPTIONS: "--require=./send-throws.cjs", OMC_THROW_STEP: step }));

  it("lets a timed-out rescan release its lock in finally", () =>
    withProject(async (projectDir, runHook) => {
      const moduleDir = join(projectDir, "dist", "hooks", "project-memory");
      mkdirSync(moduleDir, { recursive: true });
      writeFileSync(join(moduleDir, "index.js"), `
        const fs = require("node:fs");
        exports.registerProjectMemoryContext = async () => {
          fs.writeFileSync("rescan.lock", "", { flag: "wx" });
          try {
            await new Promise(resolve => process.once("disconnect", resolve));
          } finally {
            fs.unlinkSync("rescan.lock");
            fs.writeFileSync("released", "");
          }
        };
      `);
      runHook(projectDir);
      await expect.poll(() => existsSync(join(projectDir, "released"))).toBe(true);
      expect(existsSync(join(projectDir, "rescan.lock"))).toBe(false);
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

  it("lets a slow wiki rebuild release its lock without injecting late context", () =>
    withProject(async (projectDir, runHook) => {
      const wiki = join(projectDir, ".omc", "wiki");
      mkdirSync(wiki, { recursive: true });
      writeFileSync(join(wiki, "slow.md"), "---\ntitle: Slow\ncategory: setup\n---\n\nSlow page.\n");
      writeFileSync(join(projectDir, "slow-read.cjs"), `
        const fs = require("node:fs");
        const read = fs.readFileSync;
        fs.readFileSync = function(path, ...args) {
          if (String(path).endsWith("slow.md") && fs.existsSync(".omc/wiki/.wiki-lock.lock")) {
            fs.writeFileSync("locked", "");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
          }
          return read(path, ...args);
        };
        require("node:module").syncBuiltinESMExports();
      `);
      expect(runHook()).not.toContain("[LLM Wiki:");
      // On a busy machine the child can start after the hook has ended.
      await expect.poll(() => existsSync(join(projectDir, "locked")), { timeout: 10_000 }).toBe(true);
      // The rebuild holds the lock while it reads the slow page, and a child that starts late holds it longer. Wait for the release
      // up to a limit well past that; a lock that never goes away still fails here.
      await expect.poll(() => existsSync(join(wiki, ".wiki-lock.lock")), { timeout: 15_000 }).toBe(false);
      expect(readFileSync(join(wiki, "index.md"), "utf8")).toContain("slow.md");
    }, { NODE_OPTIONS: "--require=./slow-read.cjs" }), 45_000);

  it("shows the wiki index in the same session start", () =>
    withProject((projectDir, runHook) => {
      mkdirSync(join(projectDir, ".omc", "wiki"), { recursive: true });
      writeFileSync(join(projectDir, ".omc", "wiki", "setup-notes.md"), "---\ntitle: Setup notes\ncategory: setup\n---\n\nBuild with pnpm.\n");
      writeFileSync(join(projectDir, ".omc", "wiki", "index.md"), "# Wiki Index\n\n## setup\n\n- [Setup notes](setup-notes.md) - Build with pnpm.\n");
      expect(runHook()).toContain("[LLM Wiki: 1 pages at .omc/wiki/]");
    }));

  it("shows detected context on a first run and saves the rescan to project memory", () =>
    withProject((projectDir, runHook) => {
      expect(runHook()).toContain("<project-memory-context>");
      expect(existsSync(join(projectDir, ".omc", "project-memory.json"))).toBe(true);
    }));
});
