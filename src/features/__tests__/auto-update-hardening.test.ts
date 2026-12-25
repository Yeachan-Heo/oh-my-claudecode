import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

const instrumentation = vi.hoisted(() => ({
  execSync: vi.fn(),
  execFileSync: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    execSync: instrumentation.execSync,
    execFileSync: instrumentation.execFileSync,
    // update-reconcile runs through spawnSync; it goes through the execFileSync fake so each scenario keeps its outcome.
    spawnSync: (command: string, args?: readonly string[], options?: object) => {
      try {
        instrumentation.execFileSync(command, args, options);
        return { status: 0, signal: null, output: [], pid: 0, stdout: "", stderr: "" };
      } catch (error) {
        const e = error as NodeJS.ErrnoException & { status?: number | null; signal?: string | null; stderr?: unknown };
        return { status: e.status ?? null, signal: e.signal ?? null, output: [], pid: 0, stdout: "", stderr: typeof e.stderr === "string" ? e.stderr : "", error: e };
      }
    },
  };
});

const originalEnv = { ...process.env };
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function loadAutoUpdate() {
  vi.resetModules();
  return import("../auto-update.js");
}

// The smallest package that copyPluginSyncPayload accepts (validatePluginSyncPayload).
function writeSourcePackage(root: string, version: string): void {
  writeFile(join(root, "package.json"), JSON.stringify({ name: "oh-my-claude-sisyphus", version }));
  writeFile(
    join(root, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "oh-my-claudecode", commands: "commands" }),
  );
  writeFile(join(root, "commands", "omc.md"), "# omc\n");
  writeFile(join(root, "skills", "omc-test", "SKILL.md"), "# skill\n");
  writeFile(join(root, "dist", "hooks", "skill-bridge.cjs"), "");
  writeFile(join(root, "bridge", "claude-md-coordinator.cjs"), "");
  writeFile(join(root, "bridge", "cli.cjs"), "");
  writeFile(join(root, "hooks", "hooks.json"), "{}");
}

function reconcileCalls(): unknown[][] {
  return instrumentation.execFileSync.mock.calls.filter(
    ([, args]) => Array.isArray(args) && args.includes("update-reconcile"),
  );
}

describe("auto-update hardening", () => {
  let tempRoot: string;
  let configDir: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "omc-auto-update-hardening-"));
    configDir = join(tempRoot, ".claude");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.OMC_UPDATE_RECONCILE;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.OMC_PLUGIN_ROOT;
    delete process.env.OMC_UPDATE_PLUGIN_CACHE_SYNCED;

    instrumentation.execSync.mockReset();
    instrumentation.execFileSync.mockReset();
    instrumentation.execSync.mockImplementation((command: string) => {
      if (command === "npm root -g") return `${join(tempRoot, "global-node-modules")}\n`;
      if (command.startsWith("which omc ")) return "/usr/bin/omc\n";
      return "";
    });
    instrumentation.execFileSync.mockImplementation(
      (command: string, args?: readonly string[]) => {
        if (command === "where.exe" && args?.[0] === "omc.cmd") {
          return "C:\\Program Files\\nodejs\\omc.cmd\n";
        }
        return "";
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ tag_name: "v9.9.9", body: "test release" }),
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("silentAutoUpdate opt-in", () => {
    it.each([["false"], ["0"]])(
      "keeps silent updates off when .omc-config.json holds the string %s",
      async (value) => {
        writeFile(join(configDir, ".omc-config.json"), JSON.stringify({ silentAutoUpdate: value }));
        const autoUpdate = await loadAutoUpdate();

        expect(autoUpdate.getOMCConfig().silentAutoUpdate).toBe(false);
        expect(autoUpdate.isSilentAutoUpdateEnabled()).toBe(false);
      },
    );

    it("reads a JSON true as opted in", async () => {
      writeFile(join(configDir, ".omc-config.json"), JSON.stringify({ silentAutoUpdate: true }));
      const autoUpdate = await loadAutoUpdate();

      expect(autoUpdate.getOMCConfig().silentAutoUpdate).toBe(true);
    });
  });

  describe("config paths follow CLAUDE_CONFIG_DIR set after import", () => {
    it("reads config and writes version metadata in the directory active at call time", async () => {
      const autoUpdate = await loadAutoUpdate();
      const otherDir = join(tempRoot, "profile-b");
      process.env.CLAUDE_CONFIG_DIR = otherDir;
      writeFile(join(otherDir, ".omc-config.json"), JSON.stringify({ silentAutoUpdate: true }));

      expect(autoUpdate.getOMCConfig().silentAutoUpdate).toBe(true);

      autoUpdate.saveVersionMetadata({
        version: "5.22.0",
        installedAt: "2026-12-20T00:00:00.000Z",
        installMethod: "npm",
      });
      expect(existsSync(join(otherDir, ".omc-version.json"))).toBe(true);
      expect(existsSync(join(configDir, ".omc-version.json"))).toBe(false);
    });
  });

  describe("silent update state, log and team flag follow CLAUDE_CONFIG_DIR set after import", () => {
    function useOtherConfigDir(): string {
      const otherDir = join(tempRoot, "profile-b");
      process.env.CLAUDE_CONFIG_DIR = otherDir;
      return otherDir;
    }

    it("treats an unparseable lastAttempt as no previous attempt, so the backoff is not applied", async () => {
      const autoUpdate = await loadAutoUpdate();
      const otherDir = useOtherConfigDir();
      writeFile(join(otherDir, ".omc-config.json"), JSON.stringify({ silentAutoUpdate: true }));
      writeFile(
        join(otherDir, ".omc-silent-update.json"),
        JSON.stringify({ consecutiveFailures: 3, pendingRestart: false, lastAttempt: "x" }),
      );

      await autoUpdate.silentAutoUpdate({ autoApply: false });

      const log = readFileSync(join(otherDir, ".omc-update.log"), "utf-8");
      expect(log).toContain("Starting silent update check");
      expect(log).not.toContain("in backoff period");
    });

    it("reads the state file and writes the log in the directory active at call time", async () => {
      const autoUpdate = await loadAutoUpdate();
      const otherDir = useOtherConfigDir();
      writeFile(join(otherDir, ".omc-config.json"), JSON.stringify({ silentAutoUpdate: true }));
      writeFile(
        join(otherDir, ".omc-silent-update.json"),
        JSON.stringify({
          consecutiveFailures: 3,
          pendingRestart: false,
          lastAttempt: new Date().toISOString(),
        }),
      );

      await expect(autoUpdate.silentAutoUpdate({ autoApply: false })).resolves.toBeNull();

      const log = readFileSync(join(otherDir, ".omc-update.log"), "utf-8");
      expect(log).toContain("Skipping update check (in backoff period: 72h)");
      expect(existsSync(join(configDir, ".omc-update.log"))).toBe(false);
    });

    it("writes the silent update state into the directory active at call time", async () => {
      const autoUpdate = await loadAutoUpdate();
      const otherDir = useOtherConfigDir();
      writeFile(join(otherDir, ".omc-config.json"), JSON.stringify({ silentAutoUpdate: true }));
      writeFile(
        join(otherDir, ".omc-version.json"),
        JSON.stringify({
          version: "9.9.9",
          installedAt: "2026-01-01T00:00:00.000Z",
          installMethod: "npm",
        }),
      );

      await expect(autoUpdate.silentAutoUpdate()).resolves.toBeNull();

      const state = JSON.parse(readFileSync(join(otherDir, ".omc-silent-update.json"), "utf-8"));
      expect(state).toMatchObject({ consecutiveFailures: 0, pendingRestart: false });
      expect(existsSync(join(configDir, ".omc-silent-update.json"))).toBe(false);
    });

    it("reads the team flag from settings.json in the directory active at call time", async () => {
      delete process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS;
      const autoUpdate = await loadAutoUpdate();
      const otherDir = useOtherConfigDir();
      writeFile(
        join(otherDir, "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" } }),
      );

      expect(autoUpdate.isTeamEnabled()).toBe(true);
      process.env.CLAUDE_CONFIG_DIR = configDir;
      expect(autoUpdate.isTeamEnabled()).toBe(false);
    });
  });

  describe("shouldCheckForUpdates timestamps", () => {
    it("checks for updates when lastCheckAt cannot be parsed", async () => {
      writeFile(
        join(configDir, ".omc-version.json"),
        JSON.stringify({
          version: "5.21.0",
          installedAt: "2026-01-01T00:00:00.000Z",
          installMethod: "npm",
          lastCheckAt: "not-a-date",
        }),
      );
      const autoUpdate = await loadAutoUpdate();

      expect(autoUpdate.shouldCheckForUpdates(24)).toBe(true);
    });
  });

  describe("plugin registry install paths", () => {
    it("points every omc entry at the cache version directory that sync populated", async () => {
      const sourceVersion = "9.8.7";
      const pluginCacheRoot = join(configDir, "plugins", "cache", "omc", "oh-my-claudecode");
      const activeRoot = join(pluginCacheRoot, sourceVersion);
      const sourceRoot = join(tempRoot, "global-node-modules", "oh-my-claude-sisyphus");
      writeSourcePackage(sourceRoot, sourceVersion);
      mkdirSync(join(pluginCacheRoot, "5.21.0"), { recursive: true });
      writeFile(
        join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          version: 2,
          plugins: {
            "oh-my-claudecode@omc": [
              { installPath: `${join(pluginCacheRoot, "5.21.0")}//`, version: "5.21.0", gitCommitSha: "1".repeat(40) },
              {
                installPath: join(configDir, "plugins", "cache", "custom-mkt", "oh-my-claudecode", "5.21.0"),
                version: "5.21.0",
              },
            ],
          },
        }),
      );
      const autoUpdate = await loadAutoUpdate();

      autoUpdate.syncPluginCache(false);

      const registry = JSON.parse(
        readFileSync(join(configDir, "plugins", "installed_plugins.json"), "utf-8"),
      ) as { plugins: Record<string, Array<{ installPath: string; version: string }>> };
      for (const entry of registry.plugins["oh-my-claudecode@omc"]) {
        expect(entry.version).toBe(sourceVersion);
        expect(entry).not.toHaveProperty("gitCommitSha");
        expect(entry.installPath.replace(/[\\/]+$/, "")).toBe(activeRoot);
      }
    });
  });

  describe("performUpdate reconcile step", () => {
    it("runs the Windows reconcile through COMSPEC with the binary path quoted and no shell", async () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe";
      const autoUpdate = await loadAutoUpdate();

      const result = await autoUpdate.performUpdate({ skipConfirmation: true, standalone: true });

      expect(result.success).toBe(true);
      const [command, args, options] = instrumentation.execFileSync.mock.calls.find(
        ([, args]) => Array.isArray(args) && args[0] === "/d",
      ) ?? [];
      expect(command).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(args).toEqual([
        "/d",
        "/s",
        "/c",
        // cmd /s strips the first and the last quote of the whole line, so the
        // whole line must be wrapped in one more pair of quotes.
        '""C:\\Program Files\\nodejs\\omc.cmd" update-reconcile"',
      ]);
      expect(options).not.toHaveProperty("shell");
    });

    it("does not leave OMC_UPDATE_RECONCILE set, so a second update in the same process re-execs", async () => {
      const autoUpdate = await loadAutoUpdate();

      const first = await autoUpdate.performUpdate({ skipConfirmation: true, standalone: true });
      expect(first.success).toBe(true);
      expect(process.env.OMC_UPDATE_RECONCILE).toBeUndefined();
      expect(reconcileCalls()).toHaveLength(1);

      const second = await autoUpdate.performUpdate({ skipConfirmation: true, standalone: true });
      expect(second.success).toBe(true);
      expect(reconcileCalls()).toHaveLength(2);
    });
  });
});
