import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonc } from "../../utils/jsonc.js";
import { addConfigSchema, CONFIG_SCHEMA_URL } from "../config-schema.js";

describe("omc config --add-schema", () => {
  const saved: Record<string, string | undefined> = {};
  let tempDir: string;
  let configHome: string;
  let projectConfig: string;

  beforeEach(() => {
    saved.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "omc-config-schema-")));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
    projectConfig = join(tempDir, ".claude", "omc.jsonc");
  });

  afterEach(() => {
    if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME;
    rmSync(tempDir, { recursive: true, force: true });
  });

  const writeProject = (content: string) => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(projectConfig, content);
  };

  it("keeps comments and other keys and puts $schema first", () => {
    writeProject('// moje\n{\n  "agents": {}\n}\n');

    expect(addConfigSchema({ project: true, cwd: tempDir })).toEqual({ file: projectConfig, changed: true });

    const text = readFileSync(projectConfig, "utf-8");
    expect(text).toContain("// moje");
    const parsed = parseJsonc(text) as Record<string, unknown>;
    expect(Object.keys(parsed)[0]).toBe("$schema");
    expect(parsed.$schema).toBe(CONFIG_SCHEMA_URL);
    expect(parsed.agents).toEqual({});
  });

  it("does not change the file on a second call", () => {
    writeProject('{\n  "agents": {}\n}\n');
    addConfigSchema({ project: true, cwd: tempDir });
    const before = readFileSync(projectConfig);

    expect(addConfigSchema({ project: true, cwd: tempDir })).toEqual({ file: projectConfig, changed: false });
    expect(readFileSync(projectConfig)).toEqual(before);
  });

  it("leaves an own $schema untouched", () => {
    const content = '{"$schema": "./moj.json"}\n';
    writeProject(content);

    expect(addConfigSchema({ project: true, cwd: tempDir })).toEqual({ file: projectConfig, changed: false });
    expect(readFileSync(projectConfig, "utf-8")).toBe(content);
  });

  it("throws and writes nothing when the file is not valid JSONC", () => {
    const content = '{ "agents": ';
    writeProject(content);

    expect(() => addConfigSchema({ project: true, cwd: tempDir })).toThrow(/^Cannot add \$schema: .* is not valid JSONC$/);
    expect(readFileSync(projectConfig, "utf-8")).toBe(content);
  });

  it("throws when the top level is not an object", () => {
    const content = "[1, 2]\n";
    writeProject(content);

    expect(() => addConfigSchema({ project: true, cwd: tempDir })).toThrow(/is not valid JSONC/);
    expect(readFileSync(projectConfig, "utf-8")).toBe(content);
  });

  it("creates the project file with only $schema when it is missing", () => {
    expect(existsSync(projectConfig)).toBe(false);

    expect(addConfigSchema({ project: true, cwd: tempDir })).toEqual({ file: projectConfig, changed: true });
    expect(parseJsonc(readFileSync(projectConfig, "utf-8"))).toEqual({ $schema: CONFIG_SCHEMA_URL });
  });

  it("writes through a symbolic link and keeps the link", () => {
    const target = join(tempDir, "elsewhere", "real.jsonc");
    mkdirSync(join(tempDir, "elsewhere"), { recursive: true });
    writeFileSync(target, "{}\n");
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    symlinkSync(target, projectConfig);

    expect(addConfigSchema({ project: true, cwd: tempDir })).toEqual({ file: target, changed: true });
    expect(lstatSync(projectConfig).isSymbolicLink()).toBe(true);
    expect(parseJsonc(readFileSync(target, "utf-8"))).toEqual({ $schema: CONFIG_SCHEMA_URL });
  });

  it("keeps a byte order mark at the start of the file", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(projectConfig, '\uFEFF{\n  "agents": {}\n}\n');

    addConfigSchema({ project: true, cwd: tempDir });

    const text = readFileSync(projectConfig, "utf-8");
    expect(text.startsWith("\uFEFF{")).toBe(true);
    expect(text.slice(1).startsWith("\uFEFF")).toBe(false);
    expect((parseJsonc(text) as Record<string, unknown>).$schema).toBe(CONFIG_SCHEMA_URL);
  });

  it("writes the user config under XDG_CONFIG_HOME without --project", () => {
    const userConfig = join(configHome, "claude-omc", "config.jsonc");

    expect(addConfigSchema({ project: false, cwd: tempDir })).toEqual({ file: userConfig, changed: true });
    expect(parseJsonc(readFileSync(userConfig, "utf-8"))).toEqual({ $schema: CONFIG_SCHEMA_URL });
    expect(existsSync(projectConfig)).toBe(false);
  });

  it("creates the project file in the repository root when cwd is a subdirectory", () => {
    execFileSync("git", ["init", "-q"], { cwd: tempDir });
    const sub = join(tempDir, "packages", "app");
    mkdirSync(sub, { recursive: true });

    const result = addConfigSchema({ project: true, cwd: sub });

    expect(result.changed).toBe(true);
    expect(realpathSync(result.file)).toBe(join(tempDir, ".claude", "omc.jsonc"));
    expect(existsSync(join(sub, ".claude"))).toBe(false);
  });

  it("uses the file in cwd when it exists, even inside a repository", () => {
    execFileSync("git", ["init", "-q"], { cwd: tempDir });
    const sub = join(tempDir, "packages", "app");
    mkdirSync(join(sub, ".claude"), { recursive: true });
    writeFileSync(join(sub, ".claude", "omc.jsonc"), "{}\n");

    const result = addConfigSchema({ project: true, cwd: sub });

    expect(realpathSync(result.file)).toBe(realpathSync(join(sub, ".claude", "omc.jsonc")));
    expect(existsSync(projectConfig)).toBe(false);
  });
});
