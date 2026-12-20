import { afterEach, describe, expect, it, vi } from "vitest";
import { validateAutopilotConfig, validateTeamConfig } from "../../../config/loader.js";
import type { PluginConfig } from "../../../shared/types.js";
import { installCustomProviders } from "../../../team/custom-providers.js";
import { executionAdapter } from "../adapters/execution-adapter.js";
import type { PipelineConfig, PipelineContext } from "../pipeline-types.js";

const customProviders = { mycli: { binary: "mycli" } };

function autopilotConfig(agentTypes: string[]): PluginConfig {
  return { autopilot: { team: { agentTypes } } } as unknown as PluginConfig;
}

function pipelineContext(agentTypes: string[]): PipelineContext {
  return {
    idea: "add a feature",
    directory: "/work/repo",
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
  afterEach(() => {
    vi.unstubAllEnvs();
    installCustomProviders({});
  });

  it("accepts the registered provider and puts it in the execution prompt", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "1");
    validateTeamConfig({ team: { customProviders } } as unknown as PluginConfig);

    expect(() => validateAutopilotConfig(autopilotConfig(["mycli"]))).not.toThrow();
    expect(executionAdapter.getPrompt(pipelineContext(["mycli"]))).toContain("omc team 1:mycli ");
  });

  it("rejects the same provider name while the switch is off", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "0");
    validateTeamConfig({ team: { customProviders } } as unknown as PluginConfig);

    expect(() => validateAutopilotConfig(autopilotConfig(["mycli"]))).toThrow(
      /autopilot\.team\.agentTypes: invalid value "mycli"/,
    );
  });
});
