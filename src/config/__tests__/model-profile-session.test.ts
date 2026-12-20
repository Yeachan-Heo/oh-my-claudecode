import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../loader.js";

describe("loadConfig() — permissionMode and role of a model profile", () => {
  let tempDir: string;
  let configHome: string;
  let savedConfigHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omc-profile-session-"));
    configHome = join(tempDir, "config");
    savedConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configHome;
  });

  afterEach(() => {
    if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedConfigHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  const writeProject = (content: string) => {
    const dir = join(tempDir, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "omc.jsonc"), content);
  };

  it("keeps a profile with a valid permissionMode and role", () => {
    writeProject(JSON.stringify({
      modelProfiles: { eco: { main: "haiku", permissionMode: "plan", role: "executor" } },
    }));

    expect(loadConfig(tempDir).modelProfiles?.eco).toMatchObject({ main: "haiku", permissionMode: "plan", role: "executor" });
  });

  it("does not fail the config load for malformed profiles, the ACP session checks the one it selects", () => {
    writeProject(JSON.stringify({
      modelProfiles: {
        eco: null,
        bad: { permissionMode: "bypassPermissions" },
        odd: { role: 3 },
      },
    }));

    expect(() => loadConfig(tempDir)).not.toThrow();
  });
});
