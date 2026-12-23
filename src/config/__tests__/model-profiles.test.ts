import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDefinitions } from "../../agents/definitions.js";
import { loadConfig } from "../loader.js";

const ENV_KEYS = [
  "XDG_CONFIG_HOME",
  "OMC_MODEL_PROFILE",
  "OMC_TEAM_ROLE_OVERRIDES",
  "OMC_ROUTING_FORCE_INHERIT",
  "CLAUDE_MODEL",
  "ANTHROPIC_MODEL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
] as const;

describe("loadConfig() — named model profiles", () => {
  const saved: Record<string, string | undefined> = {};
  let tempDir: string;
  let configHome: string;

  const writeUser = (content: string) => {
    const dir = join(configHome, "claude-omc");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.jsonc"), content);
  };

  const writeProject = (content: string) => {
    const dir = join(tempDir, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "omc.jsonc"), content);
  };

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "omc-model-profile-"));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("applies the profile named by OMC_MODEL_PROFILE", () => {
    writeUser(JSON.stringify({
      modelProfiles: { eco: { agents: { executor: { model: "haiku" } } } },
    }));
    process.env.OMC_MODEL_PROFILE = "eco";

    expect(loadConfig(tempDir).agents?.executor?.model).toBe("haiku");
  });

  it("keeps the base value when no profile is selected", () => {
    writeUser(JSON.stringify({
      agents: { executor: { model: "opus" } },
      modelProfiles: { eco: { agents: { executor: { model: "haiku" } } } },
    }));

    expect(loadConfig(tempDir).agents?.executor?.model).toBe("opus");
  });

  it("applies activeModelProfile from the config file when the env var is unset", () => {
    writeUser(JSON.stringify({
      activeModelProfile: "eco",
      modelProfiles: { eco: { agents: { executor: { model: "haiku" } } } },
    }));

    expect(loadConfig(tempDir).agents?.executor?.model).toBe("haiku");
  });

  it("warns on stderr and runs without a profile for an unknown OMC_MODEL_PROFILE", () => {
    writeUser(JSON.stringify({
      agents: { executor: { model: "opus" } },
      modelProfiles: { eco: { agents: { executor: { model: "haiku" } } } },
    }));
    process.env.OMC_MODEL_PROFILE = "missing";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const config = loadConfig(tempDir);

    expect(config.agents?.executor?.model).toBe("opus");
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/missing[\s\S]*eco/));
  });

  it("rejects an unknown activeModelProfile from a config file with the list of names", () => {
    writeProject(JSON.stringify({
      activeModelProfile: "missing",
      modelProfiles: { eco: { agents: { executor: { model: "haiku" } } } },
    }));

    expect(() => loadConfig(tempDir)).toThrow(/missing[\s\S]*eco/);
  });

  it("takes the profile definition from the project file over the user file", () => {
    writeUser(JSON.stringify({
      modelProfiles: { eco: { agents: { executor: { model: "haiku" } } } },
    }));
    writeProject(JSON.stringify({
      modelProfiles: { eco: { agents: { executor: { model: "sonnet" } } } },
    }));
    process.env.OMC_MODEL_PROFILE = "eco";

    expect(loadConfig(tempDir).agents?.executor?.model).toBe("sonnet");
  });

  it("puts the profile above the base agents of both files", () => {
    writeUser(JSON.stringify({
      modelProfiles: { eco: { agents: { executor: { model: "haiku" } } } },
    }));
    writeProject(JSON.stringify({ agents: { executor: { model: "opus" } } }));
    process.env.OMC_MODEL_PROFILE = "eco";

    expect(loadConfig(tempDir).agents?.executor?.model).toBe("haiku");
  });

  it("lets OMC_TEAM_ROLE_OVERRIDES win over the profile's team.roleRouting", () => {
    writeUser(JSON.stringify({
      modelProfiles: {
        eco: { team: { roleRouting: { executor: { provider: "claude", model: "haiku" } } } },
      },
    }));
    process.env.OMC_MODEL_PROFILE = "eco";
    process.env.OMC_TEAM_ROLE_OVERRIDES = JSON.stringify({
      executor: { provider: "claude", model: "opus" },
    });

    expect(loadConfig(tempDir).team?.roleRouting?.executor?.model).toBe("opus");
  });

  it("does not hand a profile model to agents that inherit the session model", () => {
    writeUser(JSON.stringify({
      modelProfiles: { eco: { agents: { executor: { model: "haiku" } } } },
    }));
    process.env.OMC_MODEL_PROFILE = "eco";
    expect(getAgentDefinitions({ config: loadConfig(tempDir) }).executor.model).toBe("haiku");

    process.env.OMC_ROUTING_FORCE_INHERIT = "true";
    process.env.CLAUDE_MODEL = "claude-sonnet-5";
    expect(getAgentDefinitions({ config: loadConfig(tempDir) }).executor.model).toBe("claude-sonnet-5");
  });

  it("drops the inherited CLI account when the profile moves the role to another provider", () => {
    writeUser(JSON.stringify({
      team: {
        accounts: [{ id: "second", type: "cli", key: { dir: join(tempDir, "codex-home") } }],
        roleRouting: { critic: { provider: "codex", account: "second" } },
      },
      modelProfiles: { eco: { team: { roleRouting: { critic: { provider: "claude" } } } } },
    }));
    process.env.OMC_MODEL_PROFILE = "eco";

    expect(loadConfig(tempDir).team?.roleRouting?.critic).toEqual({ provider: "claude" });
  });
});

describe("model profiles: loadConfig() and the agent model hook agree", () => {
  const saved: Record<string, string | undefined> = {};
  let tempDir: string;
  let configHome: string;

  const writeFile = (path: string[], content: unknown) => {
    const dir = join(tempDir, ...path.slice(0, -1));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, path[path.length - 1]), JSON.stringify(content));
  };

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "omc-model-profile-parity-"));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  const profile = { eco: { agents: { executor: { model: "haiku" } } } };
  const base = { agents: { executor: { model: "opus" } } };
  const layouts: Array<{ name: string; user?: object; project?: object; env?: string }> = [
    { name: "profile and base in the user file", user: { ...base, modelProfiles: profile }, env: "eco" },
    { name: "profile and base in the project file", project: { ...base, modelProfiles: profile }, env: "eco" },
    { name: "profile in the user file, base in the project file", user: { modelProfiles: profile }, project: base, env: "eco" },
    { name: "profile in the project file, base in the user file", user: base, project: { modelProfiles: profile }, env: "eco" },
    { name: "activeModelProfile in the user file", user: { ...base, activeModelProfile: "eco", modelProfiles: profile } },
    { name: "activeModelProfile in the project file", user: base, project: { activeModelProfile: "eco", modelProfiles: profile } },
  ];

  it.each(layouts)("resolves the same executor model in both paths: $name", async (layout) => {
    if (layout.user) writeFile(["config", "claude-omc", "config.jsonc"], layout.user);
    if (layout.project) writeFile([".claude", "omc.jsonc"], layout.project);
    if (layout.env) process.env.OMC_MODEL_PROFILE = layout.env;

    const hookPath = "../../../scripts/lib/agent-model-config.mjs";
    const hook: { resolveConfiguredAgentModel(subagentType: string, cwd: string): string | null } =
      await import(hookPath);

    expect(loadConfig(tempDir).agents?.executor?.model).toBe("haiku");
    expect(hook.resolveConfiguredAgentModel("executor", tempDir)).toBe("haiku");
  });
});
