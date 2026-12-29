import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactOmcStartupGuidance,
  loadConfig,
  loadContextFromFiles,
  loadEnvConfig,
  registerTeamCustomProviders,
  validateTeamConfig,
} from "../loader.js";
import type { PluginConfig } from "../../shared/types.js";
import { getCustomProviderContract, registerCustomProviders } from "../../team/custom-providers.js";
import { saveAndClear, restore } from "./test-helpers.js";

const ALL_KEYS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_MODEL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_BASE_URL",
  "OMC_ROUTING_FORCE_INHERIT",
  "OMC_MODEL_HIGH",
  "OMC_MODEL_MEDIUM",
  "OMC_MODEL_LOW",
  "CLAUDE_CODE_BEDROCK_OPUS_MODEL",
  "CLAUDE_CODE_BEDROCK_SONNET_MODEL",
  "CLAUDE_CODE_BEDROCK_HAIKU_MODEL",
  "CLAUDE_CODE_BEDROCK_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "OMC_MODEL_ALIAS_HAIKU",
  "OMC_MODEL_ALIAS_SONNET",
  "OMC_MODEL_ALIAS_OPUS",
  "OMC_MODEL_ALIAS_FABLE",
  "OMC_DELEGATION_ROUTING_ENABLED",
  "OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER",
  "OMC_MAX_BACKGROUND_TASKS",
] as const;

// ---------------------------------------------------------------------------
// Auto-forceInherit for Bedrock / Vertex (issues #1201, #1025)
// ---------------------------------------------------------------------------
describe("loadConfig() — auto-forceInherit for non-standard providers", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = saveAndClear(ALL_KEYS);
  });
  afterEach(() => {
    restore(saved);
  });

  it("auto-enables forceInherit for global. Bedrock inference profile with [1m] suffix", () => {
    process.env.ANTHROPIC_MODEL = "global.anthropic.claude-sonnet-4-6[1m]";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(true);
  });

  it("auto-enables forceInherit when CLAUDE_CODE_USE_BEDROCK=1", () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = "1";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(true);
  });

  it("auto-enables forceInherit for us. Bedrock region prefix", () => {
    process.env.ANTHROPIC_MODEL = "us.anthropic.claude-opus-4-6-v1";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(true);
  });

  it("auto-enables forceInherit for Bedrock inference-profile ARN model IDs", () => {
    process.env.ANTHROPIC_MODEL =
      "arn:aws:bedrock:us-east-2:123456789012:inference-profile/global.anthropic.claude-opus-4-6-v1:0";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(true);
  });

  it("auto-enables forceInherit when CLAUDE_CODE_USE_VERTEX=1", () => {
    process.env.CLAUDE_CODE_USE_VERTEX = "1";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(true);
  });

  it("does NOT auto-enable forceInherit for non-Claude Anthropic family-default tier env vars", () => {
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "kimi-k2.6:cloud";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(false);
    expect(config.agents?.executor?.model).toBe("kimi-k2.6:cloud");
  });

  it("does NOT auto-enable forceInherit for non-Claude OMC tier env vars", () => {
    process.env.OMC_MODEL_MEDIUM = "glm-5.1:cloud";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(false);
    expect(config.agents?.executor?.model).toBe("glm-5.1:cloud");
  });

  it("does NOT auto-enable forceInherit when direct Claude CLAUDE_MODEL beats stale ANTHROPIC_MODEL", () => {
    process.env.CLAUDE_MODEL = "claude-sonnet-5";
    process.env.ANTHROPIC_MODEL = "kimi-k2.6:cloud";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(false);
  });

  it("does NOT auto-enable forceInherit when direct Claude CLAUDE_MODEL beats stale OMC tier env vars", () => {
    process.env.CLAUDE_MODEL = "claude-sonnet-5";
    process.env.OMC_MODEL_MEDIUM = "glm-5.1:cloud";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(false);
  });

  it("does NOT auto-enable forceInherit when direct Claude ANTHROPIC_MODEL beats stale OMC tier env vars", () => {
    process.env.ANTHROPIC_MODEL = "claude-sonnet-5";
    process.env.OMC_MODEL_MEDIUM = "glm-5.1:cloud";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(false);
  });

  it("does NOT auto-enable forceInherit for standard Anthropic API usage", () => {
    process.env.ANTHROPIC_MODEL = "claude-sonnet-5";
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(false);
  });

  it("does NOT auto-enable forceInherit when no provider env vars are set", () => {
    const config = loadConfig();
    expect(config.routing?.forceInherit).toBe(false);
  });

  it("respects explicit OMC_ROUTING_FORCE_INHERIT=false even on Bedrock", () => {
    // When user explicitly sets the var (even to false), auto-detection is skipped.
    // This matches the guard: process.env.OMC_ROUTING_FORCE_INHERIT === undefined
    process.env.ANTHROPIC_MODEL = "global.anthropic.claude-sonnet-4-6[1m]";
    process.env.OMC_ROUTING_FORCE_INHERIT = "false";
    const config = loadConfig();
    // env var is defined → auto-detection skipped → remains at default (false)
    expect(config.routing?.forceInherit).toBe(false);
  });

  it("maps Bedrock family env vars into agent defaults and routing tiers", () => {
    process.env.CLAUDE_CODE_BEDROCK_OPUS_MODEL =
      "us.anthropic.claude-opus-4-6-v1:0";
    process.env.CLAUDE_CODE_BEDROCK_SONNET_MODEL =
      "us.anthropic.claude-sonnet-4-6-v1:0";
    process.env.CLAUDE_CODE_BEDROCK_HAIKU_MODEL =
      "us.anthropic.claude-haiku-4-5-v1:0";

    const config = loadConfig();

    expect(config.agents?.architect?.model).toBe(
      "us.anthropic.claude-opus-4-6-v1:0",
    );
    expect(config.agents?.executor?.model).toBe(
      "us.anthropic.claude-sonnet-4-6-v1:0",
    );
    expect(config.agents?.explore?.model).toBe(
      "us.anthropic.claude-haiku-4-5-v1:0",
    );
    expect(config.routing?.tierModels?.HIGH).toBe(
      "us.anthropic.claude-opus-4-6-v1:0",
    );
    expect(config.routing?.tierModels?.MEDIUM).toBe(
      "us.anthropic.claude-sonnet-4-6-v1:0",
    );
    expect(config.routing?.tierModels?.LOW).toBe(
      "us.anthropic.claude-haiku-4-5-v1:0",
    );
  });

  it("supports Anthropic family-default env vars for tiered routing defaults", () => {
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = "claude-opus-4-6-custom";
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "claude-sonnet-4-6-custom";
    process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "claude-haiku-4-5-custom";

    const config = loadConfig();

    expect(config.agents?.architect?.model).toBe("claude-opus-4-6-custom");
    expect(config.agents?.executor?.model).toBe("claude-sonnet-4-6-custom");
    expect(config.agents?.explore?.model).toBe("claude-haiku-4-5-custom");
  });
});

// ---------------------------------------------------------------------------
// Background task limit environment override
// ---------------------------------------------------------------------------
describe("loadEnvConfig() — background task limit", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = saveAndClear(ALL_KEYS);
  });
  afterEach(() => {
    restore(saved);
  });

  it.each(["1", "5", "50"])(
    "accepts an in-range positive decimal integer (%s)",
    (value) => {
      process.env.OMC_MAX_BACKGROUND_TASKS = value;
      expect(loadEnvConfig().permissions?.maxBackgroundTasks).toBe(Number(value));
    },
  );

  it.each(["0", "-1", "51", "1000", "3junk", "1.5", "1e2", "01", " 5 ", "abc"])(
    "ignores malformed or out-of-range values (%s)",
    (value) => {
      process.env.OMC_MAX_BACKGROUND_TASKS = value;
      expect(loadEnvConfig().permissions?.maxBackgroundTasks).toBeUndefined();
    },
  );
});

// ---------------------------------------------------------------------------
// Model alias env overrides (issue #1211, issue #3726)
// ---------------------------------------------------------------------------
describe("loadConfig() — model alias env overrides", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = saveAndClear(ALL_KEYS);
  });
  afterEach(() => {
    restore(saved);
  });

  it("reads OMC_MODEL_ALIAS_OPUS=fable into routing.modelAliases (issue #3726)", () => {
    process.env.OMC_MODEL_ALIAS_OPUS = "fable";
    const config = loadConfig();
    expect(config.routing?.modelAliases?.opus).toBe("fable");
  });

  it("reads OMC_MODEL_ALIAS_FABLE into routing.modelAliases (issue #3726)", () => {
    process.env.OMC_MODEL_ALIAS_FABLE = "opus";
    const config = loadConfig();
    expect(config.routing?.modelAliases?.fable).toBe("opus");
  });

  it("lowercases alias env values", () => {
    process.env.OMC_MODEL_ALIAS_HAIKU = "SONNET";
    const config = loadConfig();
    expect(config.routing?.modelAliases?.haiku).toBe("sonnet");
  });

  it("preserves inherit as an alias target", () => {
    process.env.OMC_MODEL_ALIAS_OPUS = "inherit";
    const config = loadConfig();
    expect(config.routing?.modelAliases?.opus).toBe("inherit");
  });
});

describe("startup context compaction", () => {
  it("compacts only OMC-style guidance in loadContextFromFiles while preserving key sections", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-loader-context-"));

    try {
      const omcAgentsPath = join(tempDir, "AGENTS.md");
      const omcGuidance = `# oh-my-claudecode - Intelligent Multi-Agent Orchestration

<guidance_schema_contract>
schema
</guidance_schema_contract>

<operating_principles>
- keep this
</operating_principles>

<agent_catalog>
- verbose agent catalog
- verbose agent catalog
</agent_catalog>

<skills>
- verbose skills catalog
- verbose skills catalog
</skills>

<team_compositions>
- verbose team compositions
</team_compositions>

<verification>
- verify this stays
</verification>`;

      writeFileSync(omcAgentsPath, omcGuidance);

      const loaded = loadContextFromFiles([omcAgentsPath]);

      expect(loaded).toContain("<operating_principles>");
      expect(loaded).toContain("<verification>");
      expect(loaded).not.toContain("<agent_catalog>");
      expect(loaded).not.toContain("<skills>");
      expect(loaded).not.toContain("<team_compositions>");
      expect(loaded.length).toBeLessThan(
        omcGuidance.length + `## Context from ${omcAgentsPath}\n\n`.length - 40,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("caps aggregated context across multiple files", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-loader-context-aggregate-"));

    try {
      const fileA = join(tempDir, "AGENTS.md");
      const fileB = join(tempDir, "nested", "CLAUDE.md");
      require("node:fs").mkdirSync(join(tempDir, "nested"), { recursive: true });
      const largeSection = `# oh-my-claudecode - Intelligent Multi-Agent Orchestration

<guidance_schema_contract>schema</guidance_schema_contract>

<operating_principles>
${"- keep this\n".repeat(900)}
</operating_principles>

<verification>
- verify
</verification>`;
      writeFileSync(fileA, largeSection);
      writeFileSync(fileB, largeSection);

      const loaded = loadContextFromFiles([fileA, fileB]);

      expect(loaded.length).toBeLessThanOrEqual(12000);
      expect(loaded).toContain(`## Context from ${fileA}`);
      expect(loaded).toContain('startup context budget');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("caps very large OMC guidance after preserving high-value sections", () => {
    const largeOmc = `# oh-my-claudecode - Intelligent Multi-Agent Orchestration

<guidance_schema_contract>
schema
</guidance_schema_contract>

<operating_principles>
${"- keep this principle\n".repeat(1200)}
</operating_principles>

<agent_catalog>
${"- drop catalog\n".repeat(1000)}
</agent_catalog>

<verification>
- verify this stays before truncation
</verification>`;

    const compacted = compactOmcStartupGuidance(largeOmc);

    expect(compacted.length).toBeLessThanOrEqual(8000);
    expect(compacted).toContain("<operating_principles>");
    expect(compacted).not.toContain("<agent_catalog>");
    expect(compacted).toContain("OMC startup guidance truncated");
  });

  it("leaves non-OMC guidance unchanged even if it uses similar tags", () => {
    const nonOmc = `# Project guide

<skills>
Keep this custom section.
</skills>`;

    expect(compactOmcStartupGuidance(nonOmc)).toBe(nonOmc);
  });
});

describe("plan output configuration", () => {
  let saved: Record<string, string | undefined>;
  let originalCwd: string;

  beforeEach(() => {
    saved = saveAndClear(ALL_KEYS);
    originalCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    restore(saved);
  });

  it("includes plan output defaults", () => {
    const config = loadConfig();
    expect(config.planOutput).toEqual({
      directory: ".omc/plans",
      filenameTemplate: "{{name}}.md",
    });
  });

  it("includes teleport defaults", () => {
    const config = loadConfig();
    expect(config.teleport).toEqual({
      symlinkNodeModules: true,
    });
  });

  it("loads plan output overrides from project config", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-plan-output-"));

    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          planOutput: {
            directory: "docs/plans",
            filenameTemplate: "plan-{{name}}.md",
          },
        }),
      );

      process.chdir(tempDir);

      const config = loadConfig();
      expect(config.planOutput).toEqual({
        directory: "docs/plans",
        filenameTemplate: "plan-{{name}}.md",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("company context configuration", () => {
  let saved: Record<string, string | undefined>;
  let originalCwd: string;

  beforeEach(() => {
    saved = saveAndClear(ALL_KEYS);
    originalCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    restore(saved);
  });

  it("includes the default prompt-level fallback", () => {
    const config = loadConfig();
    expect(config.companyContext).toEqual({
      onError: "warn",
    });
  });

  it("loads company context overrides from project config", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-company-context-"));

    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          companyContext: {
            tool: "mcp__vendor__get_company_context",
            onError: "fail",
          },
        }),
      );

      process.chdir(tempDir);

      const config = loadConfig();
      expect(config.companyContext).toEqual({
        tool: "mcp__vendor__get_company_context",
        onError: "fail",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("team.roleRouting (Option E)", () => {
  let saved: Record<string, string | undefined>;
  let originalCwd: string;

  beforeEach(() => {
    saved = saveAndClear([...ALL_KEYS, "OMC_TEAM_ROLE_OVERRIDES", "XDG_CONFIG_HOME"] as const);
    originalCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    restore(saved);
  });

  it("includes default empty team block in built config", () => {
    const config = loadConfig();
    expect(config.team).toBeDefined();
    expect(config.team?.roleRouting).toEqual({});
    expect(config.team?.ops).toEqual({});
  });

  it("merges per-role file overrides into team.roleRouting", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-routing-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              critic: { provider: "codex", model: "gpt-5.3-codex" },
              "code-reviewer": { provider: "gemini" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      const config = loadConfig();
      expect(config.team?.roleRouting?.critic).toEqual({
        provider: "codex",
        model: "gpt-5.3-codex",
      });
      expect(config.team?.roleRouting?.["code-reviewer"]).toEqual({
        provider: "gemini",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // A user file with an account for critic (codex) and a project file that sets critic's provider; the user file lives under XDG_CONFIG_HOME.
  const writeAccountLayers = (tempDir: string, projectCritic: Record<string, unknown>) => {
    const userDir = join(tempDir, "xdg", "claude-omc");
    mkdirSync(userDir, { recursive: true });
    writeFileSync(
      join(userDir, "config.jsonc"),
      JSON.stringify({
        team: {
          accounts: [{ id: "codex-2", type: "cli", key: { dir: join(tempDir, "codex-2") } }],
          roleRouting: { critic: { provider: "codex", account: "codex-2" } },
        },
      }),
    );
    const claudeDir = join(tempDir, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "omc.jsonc"),
      JSON.stringify({ team: { roleRouting: { critic: projectCritic } } }),
    );
    process.env.XDG_CONFIG_HOME = join(tempDir, "xdg");
    process.chdir(tempDir);
  };

  it("drops the account of a role that OMC_TEAM_ROLE_OVERRIDES moves to another provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-account-env-moved-"));
    try {
      writeAccountLayers(tempDir, { provider: "codex" });
      process.env.OMC_TEAM_ROLE_OVERRIDES = JSON.stringify({ critic: { provider: "gemini" } });
      expect(loadConfig().team?.roleRouting?.critic).toEqual({ provider: "gemini" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("drops the user's account of a role that the project moves to another provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-account-moved-"));
    try {
      writeAccountLayers(tempDir, { provider: "gemini" });
      expect(loadConfig().team?.roleRouting?.critic).toEqual({ provider: "gemini" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("drops the user's account of a role that the active model profile moves to another provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-account-profile-moved-"));
    try {
      writeAccountLayers(tempDir, { provider: "codex" });
      writeFileSync(
        join(tempDir, ".claude", "omc.jsonc"),
        JSON.stringify({
          activeModelProfile: "alt",
          modelProfiles: { alt: { team: { roleRouting: { critic: { provider: "gemini" } } } } },
        }),
      );
      expect(loadConfig().team?.roleRouting?.critic).toEqual({ provider: "gemini" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps the user's account when the project provider is ignored under guarded worker permissions", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-account-ignored-"));
    try {
      writeAccountLayers(tempDir, { provider: "gemini" });
      vi.stubEnv("OMC_TEAM_WORKER_PERMISSIONS", "guarded");
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(loadConfig().team?.roleRouting?.critic).toEqual({ provider: "codex", account: "codex-2" });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps the user's account of a role that the project leaves on the same provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-account-kept-"));
    try {
      writeAccountLayers(tempDir, { provider: "codex", model: "gpt-5.3-codex" });
      expect(loadConfig().team?.roleRouting?.critic).toEqual({
        provider: "codex",
        account: "codex-2",
        model: "gpt-5.3-codex",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts cursor as team defaultAgentType and executor roleRouting provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-routing-cursor-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            ops: { defaultAgentType: "cursor" },
            roleRouting: {
              executor: { provider: "cursor" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      const config = loadConfig();
      expect(config.team?.ops?.defaultAgentType).toBe("cursor");
      expect(config.team?.roleRouting?.executor).toEqual({ provider: "cursor" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });



  it("loads externalModels.defaults.cursorModel from config", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-external-cursor-model-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          externalModels: { defaults: { cursorModel: "cursor-grok-4.6-high" } },
        }),
      );
      process.chdir(tempDir);
      expect(loadConfig().externalModels?.defaults?.cursorModel).toBe(
        "cursor-grok-4.6-high",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts cursor for reviewer team roleRouting providers (issue #3880)", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-routing-cursor-reviewer-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              "code-reviewer": { provider: "cursor", model: "cursor-grok-4.6-high" },
              "critic": { provider: "cursor" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      const config = loadConfig();
      expect(config.team?.roleRouting?.["code-reviewer"]).toEqual({
        provider: "cursor",
        model: "cursor-grok-4.6-high",
      });
      expect(config.team?.roleRouting?.critic).toEqual({ provider: "cursor" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("OMC_TEAM_ROLE_OVERRIDES env wins over file config", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-routing-env-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: { roleRouting: { critic: { provider: "claude", model: "HIGH" } } },
        }),
      );
      process.env.OMC_TEAM_ROLE_OVERRIDES = JSON.stringify({
        critic: { provider: "codex" },
      });
      process.chdir(tempDir);
      const config = loadConfig();
      expect(config.team?.roleRouting?.critic?.provider).toBe("codex");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("OMC_TEAM_ROLE_OVERRIDES with invalid JSON is ignored with warning", () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env.OMC_TEAM_ROLE_OVERRIDES = "{not valid json";
      const config = loadConfig();
      expect(config.team?.roleRouting).toEqual({});
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("OMC_TEAM_ROLE_OVERRIDES"),
      );
    } finally {
      consoleWarnSpy.mockRestore();
    }
  });

  it("rejects invalid provider value with descriptive error", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-bad-provider-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: { roleRouting: { critic: { provider: "openai" } } },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/team\.roleRouting\.critic\.provider/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects orchestrator.provider override (orchestrator is pinned to claude)", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-orch-pin-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: { orchestrator: { provider: "codex", model: "HIGH" } },
          },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/orchestrator: key "provider" is not allowed/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects unknown agent name", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-bad-agent-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: { roleRouting: { executor: { agent: "nonExistentAgent" } } },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/team\.roleRouting\.executor\.agent/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts 'reviewer' alias and preserves the raw key for later alias-aware resolution", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-alias-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: { roleRouting: { reviewer: { provider: "codex" } } },
        }),
      );
      process.chdir(tempDir);
      // Should not throw — alias normalizes to code-reviewer canonical role.
      const config = loadConfig();
      expect(config.team?.roleRouting).toBeDefined();
      // Validator preserves the user's key as-written; runtime/stage routing
      // must therefore resolve aliases from the stored raw map too.
      const r = config.team?.roleRouting as Record<string, unknown>;
      expect(r["reviewer"]).toEqual({ provider: "codex" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects unsupported team.ops.defaultAgentType values", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-default-agent-type-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: { ops: { defaultAgentType: "executor" } },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/team\.ops\.defaultAgentType/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects unknown role with descriptive error", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-bad-role-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: { roleRouting: { "totally-fake-role": { provider: "claude" } } },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/unknown role "totally-fake-role"/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("accepts valid reasoningEffort per provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-reasoning-effort-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              executor: { provider: "claude", reasoningEffort: "high" },
              architect: { provider: "codex", reasoningEffort: "ultra" },
              critic: { provider: "antigravity", reasoningEffort: "max" },
              planner: { provider: "grok", reasoningEffort: "xhigh" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      const config = loadConfig();
      expect(config.team?.roleRouting?.executor?.reasoningEffort).toBe("high");
      expect(config.team?.roleRouting?.architect?.reasoningEffort).toBe("ultra");
      expect(config.team?.roleRouting?.critic?.reasoningEffort).toBe("max");
      expect(config.team?.roleRouting?.planner?.reasoningEffort).toBe("xhigh");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid reasoningEffort for claude provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-bad-reasoning-effort-claude-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              executor: { provider: "claude", reasoningEffort: "ultra" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/team\.roleRouting\.executor\.reasoningEffort.*invalid.*ultra/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid reasoningEffort for codex provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-bad-reasoning-effort-codex-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              executor: { provider: "codex", reasoningEffort: "invalid" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/team\.roleRouting\.executor\.reasoningEffort.*invalid/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid reasoningEffort for antigravity provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-bad-reasoning-effort-agy-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              executor: { provider: "antigravity", reasoningEffort: "ultra" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/team\.roleRouting\.executor\.reasoningEffort.*ultra/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["none", "minimal", "low", "medium", "high", "xhigh", "max"])("accepts grok reasoningEffort %s", (effort) => {
    const tempDir = mkdtempSync(join(tmpdir(), `omc-team-grok-reasoning-effort-${effort}-`));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              executor: { provider: "grok", reasoningEffort: effort },
            },
          },
        }),
      );
      process.chdir(tempDir);
      expect(loadConfig().team?.roleRouting?.executor?.reasoningEffort).toBe(effort);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid reasoningEffort for grok provider", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-bad-reasoning-effort-grok-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              executor: { provider: "grok", reasoningEffort: "ultra" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/team\.roleRouting\.executor\.reasoningEffort.*ultra.*grok/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["gemini", "cursor"])("rejects reasoningEffort for %s (no verified CLI flag)", (provider) => {
    const tempDir = mkdtempSync(join(tmpdir(), `omc-team-reasoning-effort-${provider}-`));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              executor: { provider, reasoningEffort: "high" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/reasoningEffort.*not supported for this provider/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects reasoningEffort with non-string value", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-reasoning-effort-non-string-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              executor: { provider: "claude", reasoningEffort: 5 },
            },
          },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/team\.roleRouting\.executor\.reasoningEffort.*string/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects reasoningEffort on orchestrator", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-team-orchestrator-reasoning-effort-"));
    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          team: {
            roleRouting: {
              orchestrator: { model: "HIGH", reasoningEffort: "high" },
            },
          },
        }),
      );
      process.chdir(tempDir);
      expect(() => loadConfig()).toThrow(/orchestrator: key "reasoningEffort" is not allowed/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("delegation routing deprecation warnings", () => {
  let saved: Record<string, string | undefined>;
  let originalCwd: string;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    saved = saveAndClear(ALL_KEYS);
    originalCwd = process.cwd();
    consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(originalCwd);
    consoleWarnSpy.mockRestore();
    restore(saved);
  });

  it("warns when env delegation default provider is deprecated", async () => {
    process.env.OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER = "gemini";
    // Fresh module: the notice is printed once per process, so earlier tests must not consume it.
    vi.resetModules();
    const { loadConfig: loadFresh } = await import("../loader.js");

    loadFresh();

    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining("OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER"),
    );
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Codex and Gemini routes already fell back to Claude Task"),
    );
  });

  it("warns when project config uses deprecated delegation role provider", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omc-delegation-routing-warning-"));

    try {
      const claudeDir = join(tempDir, ".claude");
      require("node:fs").mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, "omc.jsonc"),
        JSON.stringify({
          delegationRouting: {
            enabled: true,
            roles: {
              explore: {
                provider: "codex",
                tool: "Task",
              },
            },
          },
        }),
      );

      process.chdir(tempDir);
      vi.resetModules();
      const { loadConfig: loadFresh } = await import("../loader.js");
      loadFresh();

      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("delegationRouting.roles"),
      );
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Codex and Gemini routes already fell back to Claude Task"),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("loadConfig() — autopilot team worker config", () => {
  const originalCwd = process.cwd();
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omc-autopilot-config-"));
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("loads autopilot.execution=team with Cursor team agentTypes", () => {
    require("node:fs").mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tempDir, ".claude", "omc.jsonc"),
      `{
        "autopilot": {
          "execution": "team",
          "team": { "agentTypes": ["cursor"] }
        }
      }`,
    );

    const config = loadConfig();

    expect(config.autopilot?.execution).toBe("team");
    expect(config.autopilot?.team?.agentTypes).toEqual(["cursor"]);
  });

  it("rejects unsupported autopilot team agentTypes", () => {
    require("node:fs").mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tempDir, ".claude", "omc.jsonc"),
      `{
        "autopilot": {
          "execution": "team",
          "team": { "agentTypes": ["security-review"] }
        }
      }`,
    );

    expect(() => loadConfig()).toThrow(/autopilot\.team\.agentTypes/);
  });
});

describe("loadConfig() — autopilot.workflows", () => {
  const originalCwd = process.cwd();
  const originalConfigHome = process.env.XDG_CONFIG_HOME;
  let tempDir: string;
  let configHome: string;

  const writeProjectConfig = (content: string) => {
    require("node:fs").mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(join(tempDir, ".claude", "omc.jsonc"), content);
  };

  const writeUserConfig = (content: string) => {
    const path = join(configHome, "claude-omc");
    require("node:fs").mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "config.jsonc"), content);
  };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omc-workflow-config-"));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([
    ["ralplan, execution", ["ralplan", "execution"]],
    ["ralplan, execution, ralph", ["ralplan", "execution", "ralph"]],
    ["ralplan, execution, qa", ["ralplan", "execution", "qa"]],
    ["ralplan, execution, ralph, qa", ["ralplan", "execution", "ralph", "qa"]],
  ])("accepts the v1 sequence %s", (_label, stages) => {
    writeProjectConfig(JSON.stringify({
      autopilot: { workflows: { "plan-build": { version: 1, stages } } },
    }));

    expect(loadConfig().autopilot?.workflows?.["plan-build"]?.stages).toEqual(stages);
  });

  it("allows the retired merge-readiness name for a custom workflow profile", () => {
    writeProjectConfig(JSON.stringify({
      autopilot: {
        workflows: {
          "merge-readiness": { version: 1, stages: ["ralplan", "execution"] },
        },
      },
    }));

    expect(loadConfig().autopilot?.workflows?.["merge-readiness"]?.stages).toEqual([
      "ralplan",
      "execution",
    ]);
  });

  it.each([
    ["stageModels", { version: 1, stages: ["ralplan", "execution"], stageModels: {} }, /project autopilot\.workflows\.plan-build\.stageModels/],
    ["wrong order", { version: 1, stages: ["execution", "ralplan"] }, /project autopilot\.workflows\.plan-build\.stages/],
    ["duplicate stage", { version: 1, stages: ["ralplan", "execution", "qa", "qa"] }, /project autopilot\.workflows\.plan-build\.stages/],
    ["missing version", { stages: ["ralplan", "execution"] }, /project autopilot\.workflows\.plan-build\.version/],
    ["comma-bearing composite stage", { version: 1, stages: ["ralplan", "execution,qa"] }, /project autopilot\.workflows\.plan-build\.stages/],
    ["nested stage array", { version: 1, stages: [["ralplan", "execution"]] }, /project autopilot\.workflows\.plan-build\.stages/],
  ])("rejects %s with a path-specific error", (_label, profile, error) => {
    writeProjectConfig(JSON.stringify({ autopilot: { workflows: { "plan-build": profile } } }));
    expect(() => loadConfig()).toThrow(error);
  });

  it.each(["default", "autopilot", "ralplan", "ultrawork", "ultragoal", "ultrapilot"]) (
    "rejects reserved workflow name %s",
    (name) => {
      writeProjectConfig(JSON.stringify({
        autopilot: { workflows: { [name]: { version: 1, stages: ["ralplan", "execution"] } } },
      }));
      expect(() => loadConfig()).toThrow(new RegExp(`project autopilot\\.workflows\\.${name}: name .*reserved`));
    },
  );

  it("validates malformed user and project workflow blocks before composition", () => {
    writeUserConfig(JSON.stringify({
      autopilot: { workflows: { "user-flow": { version: 1, stages: ["execution"] } } },
    }));
    expect(() => loadConfig()).toThrow(/user autopilot\.workflows\.user-flow\.stages/);

    writeUserConfig(JSON.stringify({
      autopilot: { workflows: { "same-flow": { version: 1, stages: ["ralplan", "execution"] } } },
    }));
    writeProjectConfig(JSON.stringify({
      autopilot: { workflows: { "same-flow": { version: 1, stages: ["ralplan", "execution"], stageModels: {} } } },
    }));
    expect(() => loadConfig()).toThrow(/project autopilot\.workflows\.same-flow\.stageModels/);
  });

  it("replaces same-named profiles atomically and composes distinct names", () => {
    writeUserConfig(JSON.stringify({
      autopilot: {
        workflows: {
          "same-flow": { version: 1, stages: ["ralplan", "execution", "ralph"] },
          "user-flow": { version: 1, stages: ["ralplan", "execution", "qa"] },
        },
      },
    }));
    writeProjectConfig(JSON.stringify({
      autopilot: {
        workflows: {
          "same-flow": { version: 1, stages: ["ralplan", "execution"] },
          "project-flow": { version: 1, stages: ["ralplan", "execution", "ralph", "qa"] },
        },
      },
    }));

    expect(loadConfig().autopilot?.workflows).toEqual({
      "same-flow": { version: 1, stages: ["ralplan", "execution"] },
      "user-flow": { version: 1, stages: ["ralplan", "execution", "qa"] },
      "project-flow": { version: 1, stages: ["ralplan", "execution", "ralph", "qa"] },
    });
  });
});

describe("team.accounts and roleRouting account (cli accounts)", () => {
  const cliAccount = { id: "codex-2", type: "cli", key: { dir: "/home/tester/.codex-2" } };
  const config = (team: unknown) => ({ team }) as unknown as PluginConfig;

  it("accepts a cli account used by a codex role", () => {
    expect(() => validateTeamConfig(config({
      accounts: [cliAccount],
      roleRouting: { critic: { provider: "codex", account: "codex-2" } },
    }))).not.toThrow();
  });

  it("names the role account field when the account is unknown", () => {
    expect(() => validateTeamConfig(config({
      accounts: [cliAccount],
      roleRouting: { critic: { provider: "codex", account: "codex-9" } },
    }))).toThrow(/team\.roleRouting\.critic\.account/);
  });

  it("names the role account field when the provider has no CLI home variable", () => {
    expect(() => validateTeamConfig(config({
      accounts: [cliAccount],
      roleRouting: { critic: { provider: "gemini", account: "codex-2" } },
    }))).toThrow(/team\.roleRouting\.critic\.account/);
  });

  it("names the role account field when the role uses the default provider", () => {
    expect(() => validateTeamConfig(config({
      accounts: [cliAccount],
      roleRouting: { critic: { account: "codex-2" } },
    }))).toThrow(/team\.roleRouting\.critic\.account/);
  });

  it("rejects the account field on the orchestrator", () => {
    expect(() => validateTeamConfig(config({
      accounts: [cliAccount],
      roleRouting: { orchestrator: { account: "codex-2" } },
    }))).toThrow(/team\.roleRouting\.orchestrator/);
  });

  it("names the field of an unknown key in an account entry", () => {
    expect(() => validateTeamConfig(config({
      accounts: [{ ...cliAccount, label: "work" }],
    }))).toThrow(/team\.accounts\.0\.label/);
  });

  it("names the field of an account type other than cli", () => {
    expect(() => validateTeamConfig(config({
      accounts: [{ ...cliAccount, type: "api-key" }],
    }))).toThrow(/team\.accounts\.0\.type/);
  });

  it("names the field of a relative account directory", () => {
    expect(() => validateTeamConfig(config({
      accounts: [{ ...cliAccount, key: { dir: "codex-2" } }],
    }))).toThrow(/team\.accounts\.0\.key\.dir/);
  });

  it("names the field of a duplicate account id", () => {
    expect(() => validateTeamConfig(config({
      accounts: [cliAccount, { ...cliAccount, key: { dir: "/home/tester/.codex-3" } }],
    }))).toThrow(/team\.accounts\.1\.id/);
  });
});

describe("loadConfig() — team.accounts is defined only in the user config", () => {
  const originalCwd = process.cwd();
  const originalConfigHome = process.env.XDG_CONFIG_HOME;
  const cliAccount = { id: "codex-2", type: "cli", key: { dir: "/home/tester/.codex-2" } };
  const team = {
    accounts: [cliAccount],
    roleRouting: { critic: { provider: "codex", account: "codex-2" } },
  };
  let tempDir: string;
  let configHome: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omc-team-accounts-config-"));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects team.accounts in the project config, which the repository controls", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(join(tempDir, ".claude", "omc.jsonc"), JSON.stringify({ team }));

    expect(() => loadConfig()).toThrow(/project team\.accounts/);
  });

  it("accepts team.accounts in the user config", () => {
    mkdirSync(join(configHome, "claude-omc"), { recursive: true });
    writeFileSync(join(configHome, "claude-omc", "config.jsonc"), JSON.stringify({ team: { accounts: [cliAccount] } }));

    expect(loadConfig().team?.accounts).toEqual([cliAccount]);
  });
});

describe("loadConfig() — team.customProviders is defined only in the user config", () => {
  const originalCwd = process.cwd();
  const originalConfigHome = process.env.XDG_CONFIG_HOME;
  const customProviders = { mycli: { binary: "bash", launchArgs: ["-c", "true"] } };
  let tempDir: string;
  let configHome: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omc-team-custom-providers-config-"));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
    process.chdir(tempDir);
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "1");
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
    rmSync(tempDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    registerCustomProviders(undefined, {});
  });

  it("rejects team.customProviders in the project config, which the repository controls", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(join(tempDir, ".claude", "omc.jsonc"), JSON.stringify({ team: { customProviders } }));

    expect(() => loadConfig()).toThrow(/project team\.customProviders/);
  });

  it("leaves the project section ignored while the switch is off", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "0");
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(join(tempDir, ".claude", "omc.jsonc"), JSON.stringify({ team: { customProviders } }));

    expect(() => loadConfig()).not.toThrow();
    expect(getCustomProviderContract("mycli")).toBeUndefined();
  });

  it("accepts team.customProviders in the user config", () => {
    mkdirSync(join(configHome, "claude-omc"), { recursive: true });
    writeFileSync(join(configHome, "claude-omc", "config.jsonc"), JSON.stringify({ team: { customProviders } }));

    expect(loadConfig().team?.customProviders).toEqual(customProviders);
  });
});

describe("registerTeamCustomProviders reads only the user team.customProviders", () => {
  const originalCwd = process.cwd();
  const originalConfigHome = process.env.XDG_CONFIG_HOME;
  const customProviders = { mycli: { binary: "bash", launchArgs: ["-c", "true"] } };
  let tempDir: string;
  let configHome: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omc-register-team-custom-providers-"));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
    process.chdir(tempDir);
    // A broken section in the project file: an unknown role in team.roleRouting.
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tempDir, ".claude", "omc.jsonc"),
      JSON.stringify({ team: { roleRouting: { notARole: { provider: "codex" } } } }),
    );
    mkdirSync(join(configHome, "claude-omc"), { recursive: true });
    writeFileSync(
      join(configHome, "claude-omc", "config.jsonc"),
      JSON.stringify({ team: { customProviders } }),
    );
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
    rmSync(tempDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    registerCustomProviders(undefined, {});
  });

  it("does not read the config while the switch is off, so a broken user file is never parsed", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "0");
    writeFileSync(join(configHome, "claude-omc", "config.jsonc"), '{ "team": { "customProviders": ');
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => registerTeamCustomProviders(tempDir)).not.toThrow();
    expect(getCustomProviderContract("mycli")).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("registers the user's custom providers while a broken project section is present", () => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "1");

    expect(() => registerTeamCustomProviders(tempDir)).not.toThrow();
    expect(getCustomProviderContract("mycli")).toBeDefined();
  });
});

describe("team.customProviders validation in loadConfig", () => {
  const config = (team: unknown) => ({ team }) as unknown as PluginConfig;

  beforeEach(() => {
    vi.stubEnv("OMC_TEAM_CUSTOM_PROVIDERS", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    registerCustomProviders(undefined, {});
  });

  it("names the provider when a custom provider collides with a built-in one", () => {
    expect(() => validateTeamConfig(config({
      customProviders: { codex: { binary: "mycli" } },
    }))).toThrow(/team\.customProviders\.codex: collides with built-in provider/);
  });

  it("accepts a well-formed custom provider entry", () => {
    expect(() => validateTeamConfig(config({
      customProviders: { mycli: { binary: "mycli", launchArgs: ["--yes"] } },
    }))).not.toThrow();
  });
});

describe("loadConfig() — EXA_API_KEY does not override an explicit exa switch", () => {
  const originalCwd = process.cwd();
  const originalConfigHome = process.env.XDG_CONFIG_HOME;
  let tempDir: string;
  let configHome: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omc-exa-key-config-"));
    configHome = join(tempDir, "config");
    process.env.XDG_CONFIG_HOME = configHome;
    process.chdir(tempDir);
    vi.stubEnv("EXA_API_KEY", "test-exa-key");
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
    rmSync(tempDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const writeUserConfig = (body: unknown) => {
    mkdirSync(join(configHome, "claude-omc"), { recursive: true });
    writeFileSync(join(configHome, "claude-omc", "config.jsonc"), JSON.stringify(body));
  };

  it("keeps exa off when the user config disables it, and still passes the key", () => {
    writeUserConfig({ mcpServers: { exa: { enabled: false } } });

    const exa = loadConfig().mcpServers?.exa;
    expect(exa?.enabled).toBe(false);
    expect(exa?.apiKey).toBe("test-exa-key");
  });

  it("keeps exa on by default when the user config has no exa entry", () => {
    writeUserConfig({ mcpServers: { context7: { enabled: false } } });

    expect(loadConfig().mcpServers?.exa).toEqual({ enabled: true, apiKey: "test-exa-key" });
  });
});
