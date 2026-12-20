import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../loader.js";
import { modelProfileProblem } from "../model-profiles.js";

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

  it("keeps the entries of the malformed profiles in the loaded config", () => {
    writeProject(JSON.stringify({
      modelProfiles: { eco: null, bad: { permissionMode: "bypassPermissions" }, odd: { role: 3 } },
    }));

    expect(Object.keys(loadConfig(tempDir).modelProfiles ?? {})).toEqual(expect.arrayContaining(["eco", "bad", "odd"]));
  });

  it("fails the config load when activeModelProfile selects a profile that is not an object, naming it", () => {
    writeProject(JSON.stringify({ activeModelProfile: "eco", modelProfiles: { eco: null } }));

    expect(() => loadConfig(tempDir)).toThrow(/modelProfiles\.eco must be an object/);
  });

  it("fails the config load when the selected profile has a permissionMode outside the allow-list", () => {
    writeProject(JSON.stringify({ activeModelProfile: "bad", modelProfiles: { bad: { permissionMode: "bypassPermissions" } } }));

    expect(() => loadConfig(tempDir)).toThrow(/modelProfiles\.bad\.permissionMode/);
  });

  it("fails the config load when OMC_MODEL_PROFILE selects a malformed profile", () => {
    writeProject(JSON.stringify({ modelProfiles: { eco: "haiku" } }));
    const saved = process.env.OMC_MODEL_PROFILE;
    process.env.OMC_MODEL_PROFILE = "eco";
    try {
      expect(() => loadConfig(tempDir)).toThrow(/modelProfiles\.eco must be an object/);
    } finally {
      if (saved === undefined) delete process.env.OMC_MODEL_PROFILE;
      else process.env.OMC_MODEL_PROFILE = saved;
    }
  });
});

describe("modelProfileProblem()", () => {
  it.each([
    ["a string", "haiku"],
    ["null", null],
    ["an array", []],
  ])("reports a profile that is %s", (_label, value) => {
    expect(modelProfileProblem("eco", value)).toBe("modelProfiles.eco must be an object");
  });

  it("reports a permissionMode outside the allow-list", () => {
    expect(modelProfileProblem("eco", { permissionMode: "bypassPermissions" })).toMatch(
      /^modelProfiles\.eco\.permissionMode must be one of default, acceptEdits, plan, dontAsk/,
    );
  });

  it.each([3, "", "   "])("reports a role that is not a non-empty string (%j)", (role) => {
    expect(modelProfileProblem("eco", { role })).toBe("modelProfiles.eco.role must be a non-empty agent name");
  });

  it("passes a valid profile and a profile without the checked fields", () => {
    expect(modelProfileProblem("eco", { main: "haiku", permissionMode: "plan", role: "executor" })).toBeUndefined();
    expect(modelProfileProblem("eco", { main: "haiku" })).toBeUndefined();
  });
});
