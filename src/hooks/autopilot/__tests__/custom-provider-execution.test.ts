import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAutopilotConfig, validateTeamConfig } from "../../../config/loader.js";
import type { PluginConfig } from "../../../shared/types.js";
import { installCustomProviders } from "../../../team/custom-providers.js";
import { executionAdapter } from "../adapters/execution-adapter.js";
import type { PipelineConfig, PipelineContext } from "../pipeline-types.js";

const customProviders = { mycli: { binary: "mycli" } };

function autopilotConfig(agentTypes: string[]): PluginConfig {
  return { autopilot: { team: { agentTypes } } } as unknown as PluginConfig;
}

function pipelineContext(agentTypes: string[], directory = "/work/repo"): PipelineContext {
  return {
    idea: "add a feature",
    directory,
    planPath: "/work/repo/.omc/plans/plan.md",
    config: {
      planning: false,
      execution: "team",
      verification: false,
      qa: false,
      team: { agentTypes },
    } as unknown as PipelineConfig,
  };
}

describe("autopilot team agent types naming a custom provider", () => {
  let tempDir: string;
  let originalConfigHome: string | undefined;

  beforeEach(() => {
    // The registry starts empty, as in the Stop hook process: only the user config can fill it.
    installCustomProviders({});
    tempDir = mkdtempSync(join(tmpdir(), "omc-stage-custom-providers-"));
    originalConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(tempDir, "config");
    mkdirSync(join(tempDir, "config", "claude-omc"), { recursive: true });
    writeFileSync(
      join(tempDir, "config", "claude-omc", "config.jsonc"),
      JSON.stringify({ team: { customProviders } }),
    );
  });

  afterEach(() => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
    rmSync(tempDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    installCustomProviders({});
  });

  it("registers the user's custom providers from an empty registry and puts the provider in the execution prompt", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "1");

    expect(executionAdapter.getPrompt(pipelineContext(["mycli"], tempDir))).toContain("omc team 1:mycli ");
    expect(() => validateAutopilotConfig(autopilotConfig(["mycli"]))).not.toThrow();
  });

  it("leaves the registry empty and the prompt without the provider while the switch is off", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "0");

    expect(executionAdapter.getPrompt(pipelineContext(["mycli"], tempDir))).not.toContain("omc team 1:mycli ");
  });

  it("logs one line and leaves a broken custom provider out of the execution prompt", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "1");
    writeFileSync(
      join(tempDir, "config", "claude-omc", "config.jsonc"),
      JSON.stringify({ team: { customProviders: { codex: { binary: "mycli" } } } }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const prompt = executionAdapter.getPrompt(pipelineContext(["mycli"], tempDir));

    expect(prompt).not.toContain("omc team 1:mycli ");
    expect(prompt).toContain("### Unavailable Worker Types\n\nmycli:");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("team.customProviders");
    warn.mockRestore();
  });

  it("names a custom provider as unavailable when the user config file is broken", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "1");
    writeFileSync(join(tempDir, "config", "claude-omc", "config.jsonc"), '{ "team": { "customProviders": ');
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const prompt = executionAdapter.getPrompt(pipelineContext(["mycli"], tempDir));

    expect(prompt).not.toContain("omc team 1:mycli ");
    expect(prompt).toContain("### Unavailable Worker Types\n\nmycli:");
    error.mockRestore();
  });

  it("rejects the same provider name while the switch is off", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "0");
    validateTeamConfig({ team: { customProviders } } as unknown as PluginConfig);

    expect(() => validateAutopilotConfig(autopilotConfig(["mycli"]))).toThrow(
      /autopilot\.team\.agentTypes: invalid value "mycli"/,
    );
  });
});
