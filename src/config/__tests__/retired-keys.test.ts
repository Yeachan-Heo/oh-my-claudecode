import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RETIRED_KEYS, retiredKeyNotice } from "../retired-keys.js";

const PROJECT_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SESSION_START = join(PROJECT_ROOT, "scripts", "session-start.mjs");
// The compiled CLI: the CI job builds dist/ with `npx tsc` first, as cli-hook-dispatch.test.ts does.
// bridge/cli.cjs is a tracked bundle that CI does not rebuild, so it would test stale text.
const CLI_ENTRY = join(PROJECT_ROOT, "dist", "cli", "index.js");
// A made-up value: it must never appear in any notice.
const PROBE_VALUE = "PROBE-VALUE-7f3a";

describe("retired-keys table", () => {
  it("names each key in one entry only, so a key is listed once", () => {
    const names = RETIRED_KEYS.flatMap((entry) => entry.names);
    expect(new Set(names).size).toBe(names.length);
  });

  it("gives every entry a replacement and a statement of what it does not do", () => {
    for (const entry of RETIRED_KEYS) {
      expect(entry.names.length).toBeGreaterThan(0);
      expect(entry.replacement.trim()).not.toBe("");
      expect(entry.notReplaced.trim()).not.toBe("");
    }
  });
});

describe("retiredKeyNotice", () => {
  it("is silent when no retired setting is set", () => {
    expect(retiredKeyNotice({ env: {} })).toBeNull();
    expect(
      retiredKeyNotice({ user: { routing: { tierModels: { HIGH: "x" } } }, env: { OMC_PARALLEL_EXECUTION: "true" } }),
    ).toBeNull();
  });

  it("is silent for startupCodebaseMap set in the user file, which the plugin session start reads", () => {
    expect(retiredKeyNotice({ user: { startupCodebaseMap: { enabled: true } }, env: {} })).toBeNull();
    expect(
      retiredKeyNotice({ user: { startupCodebaseMap: { maxFiles: 50, maxDepth: 2, skipSymlinks: true } }, env: {} }),
    ).toBeNull();
  });

  it("treats an empty value as not set", () => {
    expect(retiredKeyNotice({ user: { routing: { defaultTier: "" } }, env: {} })).toBeNull();
    expect(retiredKeyNotice({ env: { OMC_PARALLEL_EXECUTION: "" } })).toBeNull();
  });

  it("lists a key set in both files on one line, once, without its value", () => {
    const notice = retiredKeyNotice({
      user: { routing: { defaultTier: PROBE_VALUE } },
      project: { routing: { defaultTier: PROBE_VALUE } },
      env: {},
    });
    expect(notice).not.toBeNull();
    expect(notice!.split("\n")).toHaveLength(1);
    expect(notice!.split("routing.defaultTier").length - 1).toBe(1);
    expect(notice).not.toContain(PROBE_VALUE);
  });

  it("warns about parallelExecution unless it is true", () => {
    expect(retiredKeyNotice({ user: { features: { parallelExecution: true } }, env: {} })).toBeNull();
    expect(retiredKeyNotice({ env: { OMC_PARALLEL_EXECUTION: "true" } })).toBeNull();
    expect(retiredKeyNotice({ user: { features: { parallelExecution: false } }, env: {} })).toContain(
      "features.parallelExecution",
    );
    expect(retiredKeyNotice({ env: { OMC_PARALLEL_EXECUTION: "false" } })).toContain("OMC_PARALLEL_EXECUTION");
  });

  it("warns about any environment value other than true, as the loader reads it", () => {
    for (const value of ["0", "off", "TRUE", " true"]) {
      expect(retiredKeyNotice({ env: { OMC_PARALLEL_EXECUTION: value } })).toContain("OMC_PARALLEL_EXECUTION");
    }
  });

  it("names an environment variable by its own name", () => {
    expect(retiredKeyNotice({ env: { OMC_ROUTING_DEFAULT_TIER: PROBE_VALUE } })).toContain("OMC_ROUTING_DEFAULT_TIER");
  });

  it("names a deprecated delegation setting with what it does not do", () => {
    const notice = retiredKeyNotice({
      user: { delegationRouting: { defaultProvider: "codex" } },
      env: {},
    });
    expect(notice).toContain("delegationRouting.defaultProvider");
    expect(notice).toContain("Codex and Gemini routes already fell back to Claude Task");
  });

  it("points a Claude delegation route at agents.<name>.model", () => {
    const notice = retiredKeyNotice({ project: { delegationRouting: { roles: { explore: { model: "haiku" } } } }, env: {} });
    expect(notice).toContain("delegationRouting.roles");
    expect(notice).toContain("agents.<name>.model");
  });

  it("says there is no single routing switch and points to GETTING-STARTED for forceInherit", () => {
    const notice = retiredKeyNotice({ env: { OMC_ROUTING_ENABLED: "false" } });
    expect(notice).toContain("OMC_ROUTING_ENABLED: use agents.<name>.model for one agent (not in standalone installs)");
    expect(notice).toContain("No single switch turns routing off");
    expect(notice).toContain("docs/GETTING-STARTED.md, Model routing configuration");
  });

  it("does not describe agents.<name>.model as plugin-only, since omc serve and ACP apply it too", () => {
    for (const entry of RETIRED_KEYS) {
      const text = `${entry.replacement} ${entry.notReplaced}`;
      expect(text).not.toContain("plugin only");
      expect(text).not.toContain("Only the plugin applies agents");
    }
  });

  it("says in the entry when standalone installs do not apply the replacement", () => {
    expect(retiredKeyNotice({ env: { OMC_PARALLEL_EXECUTION: "false" } })).toContain("standalone installs do not");
    expect(retiredKeyNotice({ user: { routing: { defaultTier: "HIGH" } }, env: {} })).toContain("Standalone installs do not apply agents.<name>.model");
  });
});

describe("retired settings at real session start and in the real CLI", () => {
  let dir: string;
  let home: string;
  let project: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "retired-keys-"));
    home = join(dir, "home");
    project = join(dir, "project");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(project, ".claude"), { recursive: true });
  });

  afterEach(async () => {
    // A detached child may still write under dir briefly; retry the removal until it exits.
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code !== "ENOTEMPTY" && code !== "EBUSY" && code !== "EPERM") || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  });

  function writeUserConfig(text: string): void {
    const file = join(dir, "config", "claude-omc", "config.jsonc");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  function writeProjectConfig(text: string): void {
    writeFileSync(join(project, ".claude", "omc.jsonc"), text);
  }

  const baseEnv = (): Record<string, string> => ({
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(dir, "config"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    OMC_STATE_DIR: join(dir, ".omc"),
    OMC_NOTIFY: "0",
    NODE_NO_WARNINGS: "1",
  });

  function sessionStartMessage(env: Record<string, string> = {}, cwd = project): string {
    const result = spawnSync(process.execPath, [SESSION_START], {
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "retired-keys", cwd }),
      encoding: "utf-8",
      env: { ...baseEnv(), ...env },
      timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim().split("\n").pop() ?? "{}");
    expect(output.continue).toBe(true);
    return (output.systemMessage ?? "") as string;
  }

  function retiredLines(text: string): string[] {
    return text.split("\n").filter((line) => line.includes("Retired settings"));
  }

  it("session start names a key set in both files in one line and does not print its value", () => {
    writeUserConfig(`{\n  // a comment the reader must skip\n  "routing": { "defaultTier": "${PROBE_VALUE}" }\n}`);
    writeProjectConfig(`{ "routing": { "defaultTier": "${PROBE_VALUE}" } }`);
    const message = sessionStartMessage();
    expect(retiredLines(message)).toHaveLength(1);
    expect(message.split("routing.defaultTier").length - 1).toBe(1);
    expect(message).not.toContain(PROBE_VALUE);
  });

  it("session start is silent when no retired setting is set", () => {
    writeUserConfig(`{ "routing": { "tierModels": { "HIGH": "x" } } }`);
    expect(retiredLines(sessionStartMessage())).toHaveLength(0);
  });

  it("session start does not name startupCodebaseMap set in the user file, which the plugin reads", () => {
    writeUserConfig(`{ "startupCodebaseMap": { "enabled": true, "maxFiles": 50 } }`);
    expect(retiredLines(sessionStartMessage())).toHaveLength(0);
  });

  it("session start does not warn about parallelExecution true", () => {
    writeProjectConfig(`{ "features": { "parallelExecution": true } }`);
    expect(retiredLines(sessionStartMessage())).toHaveLength(0);
  });

  it("session start outside a repository names a retired setting only when it is set", () => {
    const loose = join(dir, "loose");
    mkdirSync(loose, { recursive: true });
    const lines = retiredLines(sessionStartMessage({ OMC_ROUTING_ENABLED: "true" }, loose));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("OMC_ROUTING_ENABLED");
    expect(retiredLines(sessionStartMessage({}, loose))).toHaveLength(0);
  });

  it("the CLI writes one line to stderr and keeps stdout free of the notice", () => {
    writeProjectConfig(`{ "routing": { "defaultTier": "${PROBE_VALUE}" } }`);
    const result = spawnSync(process.execPath, [CLI_ENTRY, "config"], {
      cwd: project,
      encoding: "utf-8",
      env: { ...baseEnv(), NODE_NO_WARNINGS: "1" },
      timeout: 20000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Retired settings");
    expect(result.stderr.split("\n").filter((line) => line.includes("Retired settings"))).toHaveLength(1);
    expect(result.stderr).not.toContain(PROBE_VALUE);
  });

  it("the CLI is silent on stderr when no retired setting is set", () => {
    const result = spawnSync(process.execPath, [CLI_ENTRY, "config"], {
      cwd: project,
      encoding: "utf-8",
      env: { ...baseEnv(), NODE_NO_WARNINGS: "1" },
      timeout: 20000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("Retired settings");
  });
});
