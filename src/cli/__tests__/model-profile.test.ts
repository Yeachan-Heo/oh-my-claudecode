import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../config/loader.js";
import {
  describeActiveModelProfile,
  runModelProfileCommand,
  setActiveModelProfile,
} from "../model-profile.js";

describe("omc model-profile", () => {
  const saved: Record<string, string | undefined> = {};
  let tempDir: string;
  let configHome: string;
  let userConfig: string;
  let projectConfig: string;

  const writeUser = (content: string) => {
    mkdirSync(join(configHome, "claude-omc"), { recursive: true });
    writeFileSync(userConfig, content);
  };

  beforeEach(() => {
    for (const key of ["XDG_CONFIG_HOME", "OMC_MODEL_PROFILE"]) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "omc-model-profile-cli-"));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
    userConfig = join(configHome, "claude-omc", "config.jsonc");
    projectConfig = join(tempDir, ".claude", "omc.jsonc");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("--use keeps comments and other keys in the user config", () => {
    writeUser(`{
  // the team's cheap profile
  "notify": true,
  "modelProfiles": { "eco": { "agents": { "executor": { "model": "haiku" } } } }
}`);

    setActiveModelProfile("eco", { project: false, cwd: tempDir });

    const text = readFileSync(userConfig, "utf-8");
    expect(text).toContain("// the team's cheap profile");
    expect(JSON.parse(text.replace(/\/\/.*$/gm, ""))).toMatchObject({
      notify: true,
      activeModelProfile: "eco",
    });
    expect(loadConfig(tempDir).agents?.executor?.model).toBe("haiku");
  });

  it("--use creates the user config with only the key when the file is missing", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(projectConfig, `{ "modelProfiles": { "eco": { "main": "haiku" } } }`);

    setActiveModelProfile("eco", { project: false, cwd: tempDir });

    expect(JSON.parse(readFileSync(userConfig, "utf-8"))).toEqual({ activeModelProfile: "eco" });
  });

  it("--use --project writes activeModelProfile to .claude/omc.jsonc", () => {
    writeUser(`{ "modelProfiles": { "eco": { "agents": { "executor": { "model": "haiku" } } } } }`);

    const written = setActiveModelProfile("eco", { project: true, cwd: tempDir });

    expect(written).toBe(projectConfig);
    expect(JSON.parse(readFileSync(projectConfig, "utf-8"))).toEqual({ activeModelProfile: "eco" });
  });

  it("--use with an unknown name exits 2, lists the names and leaves the file unchanged", () => {
    writeUser(`{ "modelProfiles": { "eco": { "agents": {} } } }`);
    const before = readFileSync(userConfig, "utf-8");

    const result = runModelProfileCommand("missing", { use: true }, tempDir);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.join("\n")).toMatch(/missing[\s\S]*eco/);
    expect(readFileSync(userConfig, "utf-8")).toBe(before);
  });

  it("--list marks the active profile with *", () => {
    writeUser(`{
  "activeModelProfile": "daily",
  "modelProfiles": {
    "eco": { "main": "haiku" },
    "daily": { "main": "sonnet" }
  }
}`);

    const result = runModelProfileCommand(undefined, { list: true }, tempDir);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toEqual(["  eco (main: haiku)", "* daily (main: sonnet)"]);
  });

  it("--show without a name shows the active profile, and no name means not defined", () => {
    writeUser(`{ "activeModelProfile": "eco", "modelProfiles": { "eco": { "main": "haiku" } } }`);
    const shown = runModelProfileCommand(undefined, { show: true }, tempDir);
    expect(shown.stdout[0]).toBe('Profile "eco":');
    expect(JSON.parse(shown.stdout[1])).toEqual({ main: "haiku" });

    writeUser(`{ "modelProfiles": { "eco": { "main": "haiku" } } }`);
    const none = runModelProfileCommand(undefined, { show: true }, tempDir, undefined);
    expect(none.exitCode).toBe(2);
    expect(none.stderr[0]).toMatch(/No active model profile/);
  });

  it("describes the active profile and its main model for omc config", () => {
    writeUser(`{ "modelProfiles": { "eco": { "main": "haiku" } } }`);
    const config = loadConfig(tempDir);

    expect(describeActiveModelProfile(config, "eco")).toBe("Active model profile: eco (main: haiku)");
    expect(describeActiveModelProfile(config, undefined)).toBeUndefined();
    expect(describeActiveModelProfile(config, "missing")).toBe("Active model profile: missing (not defined)");
  });

  it("does not create a project config when --use runs in the user scope", () => {
    writeUser(`{ "modelProfiles": { "eco": {} } }`);

    setActiveModelProfile("eco", { project: false, cwd: tempDir });

    expect(existsSync(projectConfig)).toBe(false);
  });

  it("refuses a user-scope --use of a name that only the project config defines, and writes nothing", () => {
    writeUser(`{ "modelProfiles": { "eco": {} } }`);
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(projectConfig, `{ "modelProfiles": { "local": {} } }`);
    const before = readFileSync(userConfig, "utf-8");

    const result = runModelProfileCommand("local", { use: true }, tempDir, undefined);

    expect(result.exitCode).toBe(2);
    expect(result.stderr[0]).toMatch(/--project/);
    expect(readFileSync(userConfig, "utf-8")).toBe(before);
  });

  it("lists and shows a config whose activeModelProfile is not defined, with exit 2 and the bad name", () => {
    writeUser(`{ "activeModelProfile": "ghost", "modelProfiles": { "eco": {} } }`);

    const listed = runModelProfileCommand(undefined, { list: true }, tempDir, undefined);

    expect(listed.exitCode).toBe(2);
    expect(listed.stderr[0]).toMatch(/ghost/);
  });
});
