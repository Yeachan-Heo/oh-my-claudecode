/**
 * Configuration Loader
 *
 * Handles loading and merging configuration from multiple sources:
 * - User config: ~/.config/claude-omc/config.jsonc
 * - Project config: .claude/omc.jsonc
 * - Environment variables
 */

import { readFileSync, existsSync } from "fs";
import { isAbsolute, join, dirname } from "path";
import type {
  AutopilotWorkflowProfileV1,
  PluginConfig,
  ExternalModelsConfig,
  TeamRoleAssignmentSpec,
  ModelType,
} from "../shared/types.js";
import {
  CANONICAL_TEAM_ROLES,
  CLI_HOME_VARIABLE_BY_PROVIDER,
  KNOWN_AGENT_NAMES,
  TEAM_CLI_ACCOUNT_ID,
} from "../shared/types.js";
import { getUserConfigPath } from "../utils/paths.js";
import { isBuiltinAgentType, isKnownProvider, listKnownProviders } from "../team/providers.js";
import { customProviderAcceptsEffort, registerCustomProviders } from "../team/custom-providers.js";
import { parseJsonc } from "../utils/jsonc.js";
import {
  getDefaultTierModels,
  BUILTIN_EXTERNAL_MODEL_DEFAULTS,
  shouldAutoForceInherit,
} from "./models.js";
import { normalizeDelegationRole } from "../features/delegation-routing/types.js";
import { retiredKeyNotice, type RetiredKeySources } from "./retired-keys.js";
import {
  listModelProfileNames,
  modelProfileProblem,
  pickModelProfileOverlay,
  selectModelProfileName,
} from "./model-profiles.js";

/**
 * Default configuration.
 *
 * Model IDs are resolved from environment variables (OMC_MODEL_HIGH,
 * OMC_MODEL_MEDIUM, OMC_MODEL_LOW) with built-in fallbacks.
 * User/project config files can further override via deepMerge.
 *
 * Note: env vars for external model defaults (OMC_CODEX_DEFAULT_MODEL,
 * OMC_GEMINI_DEFAULT_MODEL) are read lazily in loadEnvConfig() to avoid
 * capturing stale values at module load time.
 */
export function buildDefaultConfig(): PluginConfig {
  const defaultTierModels = getDefaultTierModels();

  return {
    agents: {
      omc: { model: defaultTierModels.HIGH },
      explore: { model: defaultTierModels.LOW },
      analyst: { model: defaultTierModels.HIGH },
      planner: { model: defaultTierModels.HIGH },
      architect: { model: defaultTierModels.HIGH },
      debugger: { model: defaultTierModels.MEDIUM },
      executor: { model: defaultTierModels.MEDIUM },
      verifier: { model: defaultTierModels.MEDIUM },
      securityReviewer: { model: defaultTierModels.MEDIUM },
      codeReviewer: { model: defaultTierModels.HIGH },
      testEngineer: { model: defaultTierModels.MEDIUM },
      designer: { model: defaultTierModels.MEDIUM },
      writer: { model: defaultTierModels.LOW },
      qaTester: { model: defaultTierModels.MEDIUM },
      scientist: { model: defaultTierModels.MEDIUM },
      tracer: { model: defaultTierModels.MEDIUM },
      gitMaster: { model: defaultTierModels.MEDIUM },
      codeSimplifier: { model: defaultTierModels.HIGH },
      critic: { model: defaultTierModels.HIGH },
      documentSpecialist: { model: defaultTierModels.MEDIUM },
    },
    features: {
      parallelExecution: true,
      lspTools: true, // Real LSP integration with language servers
      astTools: true, // Real AST tools using ast-grep
      continuationEnforcement: true,
      autoContextInjection: true,
    },
    mcpServers: {
      exa: { enabled: true },
      context7: { enabled: true },
    },
    companyContext: {
      onError: "warn",
    },
    permissions: {
      allowBash: true,
      allowEdit: true,
      allowWrite: true,
      maxBackgroundTasks: 5,
    },
    magicKeywords: {
      search: ["search", "find", "locate"],
      analyze: ["analyze", "investigate", "examine"],
      ultrathink: ["ultrathink", "think", "reason", "ponder"],
    },
    // Intelligent model routing configuration
    routing: {
      enabled: true,
      defaultTier: "MEDIUM",
      forceInherit: false,
      escalationEnabled: true,
      maxEscalations: 2,
      tierModels: { ...defaultTierModels },
      agentOverrides: {
        architect: {
          tier: "HIGH",
          reason: "Advisory agent requires deep reasoning",
        },
        planner: {
          tier: "HIGH",
          reason: "Strategic planning requires deep reasoning",
        },
        critic: {
          tier: "HIGH",
          reason: "Critical review requires deep reasoning",
        },
        analyst: {
          tier: "HIGH",
          reason: "Pre-planning analysis requires deep reasoning",
        },
        explore: { tier: "LOW", reason: "Exploration is search-focused" },
        writer: { tier: "LOW", reason: "Documentation is straightforward" },
      },
      escalationKeywords: [
        "critical",
        "production",
        "urgent",
        "security",
        "breaking",
        "architecture",
        "refactor",
        "redesign",
        "root cause",
      ],
      simplificationKeywords: [
        "find",
        "list",
        "show",
        "where",
        "search",
        "locate",
        "grep",
      ],
    },
    // External models configuration (Codex, Gemini)
    // Static defaults only — env var overrides applied in loadEnvConfig()
    externalModels: {
      defaults: {
        codexModel: BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel,
        geminiModel: BUILTIN_EXTERNAL_MODEL_DEFAULTS.geminiModel,
        antigravityModel: BUILTIN_EXTERNAL_MODEL_DEFAULTS.antigravityModel,
      },
      fallbackPolicy: {
        onModelFailure: "provider_chain",
        allowCrossProvider: false,
        crossProviderOrder: ["codex", "gemini"],
      },
    },
    // Delegation routing configuration (opt-in feature for external model routing)
    delegationRouting: {
      enabled: false,
      defaultProvider: "claude",
      roles: {},
    },
    // /team role routing (Option E — /team-scoped per-role provider & model)
    // Empty defaults: zero behavior change until user opts in.
    team: {
      ops: {},
      roleRouting: {},
    },
    autopilot: {
      execution: "solo",
    },
    planOutput: {
      directory: ".omc/plans",
      filenameTemplate: "{{name}}.md",
    },
    teleport: {
      symlinkNodeModules: true,
    },
    startupCodebaseMap: {
      enabled: true,
      maxFiles: 200,
      maxDepth: 4,
    },
    taskSizeDetection: {
      enabled: true,
      smallWordLimit: 50,
      largeWordLimit: 200,
      suppressHeavyModesForSmallTasks: true,
    },
    promptPrerequisites: {
      enabled: true,
      sectionNames: {
        memory: ["MÉMOIRE", "MEMOIRE", "MEMORY"],
        skills: ["SKILLS"],
        verifyFirst: ["VERIFY-FIRST", "VERIFY FIRST", "VERIFY_FIRST"],
        context: ["CONTEXT"],
      },
      blockingTools: ["Edit", "MultiEdit", "Write", "Agent", "Task"],
      executionKeywords: ["ralph", "autopilot"],
    },
  };
}

export const DEFAULT_CONFIG: PluginConfig = buildDefaultConfig();

/**
 * Configuration file locations
 */
export function getConfigPaths(workingDirectory = process.cwd()): { user: string; project: string } {
  return {
    user: getUserConfigPath(),
    project: join(workingDirectory, ".claude", "omc.jsonc"),
  };
}

/** verify-pr evidence target. Read from the user config only: a project config must not redirect uploads. */
export interface UserVerifyPrConfig {
  assetsRepo?: string;
  assetsBranch?: string;
}

export function readUserVerifyPrConfig(): UserVerifyPrConfig {
  const path = getConfigPaths().user;
  if (!existsSync(path)) return {};
  const parsed = parseJsonc(readFileSync(path, "utf8")) as { verifyPr?: UserVerifyPrConfig } | null;
  return {
    assetsRepo: parsed?.verifyPr?.assetsRepo,
    assetsBranch: parsed?.verifyPr?.assetsBranch,
  };
}

/**
 * Load and parse a JSONC file
 */
export function loadJsoncFile(path: string): PluginConfig | null {
  if (!existsSync(path)) {
    return null;
  }

  try {
    const content = readFileSync(path, "utf-8");
    const result = parseJsonc(content);
    return result as PluginConfig;
  } catch (error) {
    console.error(`Error loading config from ${path}:`, error);
    return null;
  }
}

/**
 * Deep merge two objects
 */
export function deepMerge<T extends object>(target: T, source: Partial<T>): T {
  const result = { ...target };
  const mutableResult = result as Record<string, unknown>;

  for (const key of Object.keys(source) as (keyof T)[]) {
    if (key === "__proto__" || key === "constructor" || key === "prototype")
      continue;
    const sourceValue = source[key];
    const targetValue = mutableResult[key as string];

    if (
      sourceValue !== undefined &&
      typeof sourceValue === "object" &&
      sourceValue !== null &&
      !Array.isArray(sourceValue) &&
      typeof targetValue === "object" &&
      targetValue !== null &&
      !Array.isArray(targetValue)
    ) {
      mutableResult[key as string] = deepMerge(
        targetValue as Record<string, unknown>,
        sourceValue as Record<string, unknown>,
      );
    } else if (sourceValue !== undefined) {
      mutableResult[key as string] = sourceValue as unknown;
    }
  }

  return result as T;
}

const MAX_BACKGROUND_TASKS = 50;

function parseBackgroundTaskLimit(value: string | undefined): number | null {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= MAX_BACKGROUND_TASKS ? parsed : null;
}

/**
 * Load configuration from environment variables
 */
export function loadEnvConfig(): Partial<PluginConfig> {
  const config: Partial<PluginConfig> = {};

  // MCP API keys. The key sets only apiKey: enabled stays with the file layers (or the default), so an explicit off in the config wins.
  if (process.env.EXA_API_KEY) {
    config.mcpServers = {
      ...config.mcpServers,
      exa: { apiKey: process.env.EXA_API_KEY },
    };
  }

  // Feature flags from environment. Only the exact string "true" turns parallelExecution on; retired-keys.ts names every other set value.
  if (process.env.OMC_PARALLEL_EXECUTION !== undefined) {
    config.features = {
      ...config.features,
      parallelExecution: process.env.OMC_PARALLEL_EXECUTION === "true",
    };
  }

  if (process.env.OMC_LSP_TOOLS !== undefined) {
    config.features = {
      ...config.features,
      lspTools: process.env.OMC_LSP_TOOLS === "true",
    };
  }

  const maxBackgroundTasks = parseBackgroundTaskLimit(
    process.env.OMC_MAX_BACKGROUND_TASKS,
  );
  if (maxBackgroundTasks !== null) {
    config.permissions = {
      ...config.permissions,
      maxBackgroundTasks,
    };
  }

  // Routing configuration from environment
  if (process.env.OMC_ROUTING_ENABLED !== undefined) {
    config.routing = {
      ...config.routing,
      enabled: process.env.OMC_ROUTING_ENABLED === "true",
    };
  }

  if (process.env.OMC_ROUTING_FORCE_INHERIT !== undefined) {
    config.routing = {
      ...config.routing,
      forceInherit: process.env.OMC_ROUTING_FORCE_INHERIT === "true",
    };
  }

  if (process.env.OMC_ROUTING_DEFAULT_TIER) {
    const tier = process.env.OMC_ROUTING_DEFAULT_TIER.toUpperCase();
    if (tier === "LOW" || tier === "MEDIUM" || tier === "HIGH") {
      config.routing = {
        ...config.routing,
        defaultTier: tier as "LOW" | "MEDIUM" | "HIGH",
      };
    }
  }

  // Model alias overrides from environment (issue #1211, issue #3726)
  const aliasKeys = ["HAIKU", "SONNET", "OPUS", "FABLE"] as const;
  const modelAliases: Record<string, string> = {};
  for (const key of aliasKeys) {
    const envVal = process.env[`OMC_MODEL_ALIAS_${key}`];
    if (envVal) {
      const lower = key.toLowerCase();
      modelAliases[lower] = envVal.toLowerCase();
    }
  }
  if (Object.keys(modelAliases).length > 0) {
    config.routing = {
      ...config.routing,
      modelAliases: modelAliases as Partial<
        Record<"haiku" | "sonnet" | "opus" | "fable", ModelType>
      >,
    };
  }

  if (process.env.OMC_ESCALATION_ENABLED !== undefined) {
    config.routing = {
      ...config.routing,
      escalationEnabled: process.env.OMC_ESCALATION_ENABLED === "true",
    };
  }

  // External models configuration from environment
  const externalModelsDefaults: ExternalModelsConfig["defaults"] = {};

  if (process.env.OMC_EXTERNAL_MODELS_DEFAULT_PROVIDER) {
    const provider = process.env.OMC_EXTERNAL_MODELS_DEFAULT_PROVIDER;
    if (provider === "codex" || provider === "gemini" || provider === "antigravity") {
      externalModelsDefaults.provider = provider;
    }
  }

  if (process.env.OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL) {
    externalModelsDefaults.codexModel =
      process.env.OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL;
  } else if (process.env.OMC_CODEX_DEFAULT_MODEL) {
    // Legacy fallback
    externalModelsDefaults.codexModel = process.env.OMC_CODEX_DEFAULT_MODEL;
  }

  if (process.env.OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL) {
    externalModelsDefaults.geminiModel =
      process.env.OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL;
  } else if (process.env.OMC_GEMINI_DEFAULT_MODEL) {
    // Legacy fallback
    externalModelsDefaults.geminiModel = process.env.OMC_GEMINI_DEFAULT_MODEL;
  }

  if (process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL) {
    externalModelsDefaults.grokModel =
      process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL;
  } else if (process.env.OMC_GROK_DEFAULT_MODEL) {
    // Legacy fallback
    externalModelsDefaults.grokModel = process.env.OMC_GROK_DEFAULT_MODEL;
  }

  if (process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL) {
    externalModelsDefaults.cursorModel =
      process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
  } else if (process.env.OMC_CURSOR_DEFAULT_MODEL) {
    // Legacy fallback
    externalModelsDefaults.cursorModel = process.env.OMC_CURSOR_DEFAULT_MODEL;
  }

  if (process.env.OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL) {
    externalModelsDefaults.antigravityModel =
      process.env.OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL;
  } else if (process.env.OMC_ANTIGRAVITY_DEFAULT_MODEL) {
    // Legacy fallback
    externalModelsDefaults.antigravityModel = process.env.OMC_ANTIGRAVITY_DEFAULT_MODEL;
  }

  const externalModelsFallback: ExternalModelsConfig["fallbackPolicy"] = {
    onModelFailure: "provider_chain",
  };

  if (process.env.OMC_EXTERNAL_MODELS_FALLBACK_POLICY) {
    const policy = process.env.OMC_EXTERNAL_MODELS_FALLBACK_POLICY;
    if (
      policy === "provider_chain" ||
      policy === "cross_provider" ||
      policy === "claude_only"
    ) {
      externalModelsFallback.onModelFailure = policy;
    }
  }

  // Only add externalModels if any env vars were set
  if (
    Object.keys(externalModelsDefaults).length > 0 ||
    externalModelsFallback.onModelFailure !== "provider_chain"
  ) {
    config.externalModels = {
      defaults: externalModelsDefaults,
      fallbackPolicy: externalModelsFallback,
    };
  }

  // Delegation routing configuration from environment
  if (process.env.OMC_DELEGATION_ROUTING_ENABLED !== undefined) {
    config.delegationRouting = {
      ...config.delegationRouting,
      enabled: process.env.OMC_DELEGATION_ROUTING_ENABLED === "true",
    };
  }

  if (process.env.OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER) {
    const provider = process.env.OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER;
    if (["claude", "codex", "gemini"].includes(provider)) {
      config.delegationRouting = {
        ...config.delegationRouting,
        defaultProvider: provider as "claude" | "codex" | "gemini",
      };
    }
  }

  // /team role routing env override (OMC_TEAM_ROLE_OVERRIDES — single JSON var).
  // Best-effort: invalid JSON logs and is ignored (no throw on env path).
  const teamRoleOverrides = parseTeamRoleOverridesFromEnv();
  if (teamRoleOverrides) {
    config.team = {
      ...config.team,
      roleRouting: {
        ...config.team?.roleRouting,
        ...teamRoleOverrides,
      },
    };
  }

  return config;
}

let retiredKeysWarned = false;

/**
 * One stderr line per process for the retired settings in the raw config files and the environment. The table is in
 * retired-keys.ts. Stdout is never written, so machine-readable CLI output stays clean.
 */
function warnRetiredKeys(sources: RetiredKeySources): void {
  if (retiredKeysWarned) return;
  const notice = retiredKeyNotice(sources);
  if (notice === null) return;
  retiredKeysWarned = true;
  console.warn(notice);
}

/**
 * Validate `team.roleRouting` parsed from the merged config.
 *
 * Walks the raw parsed object (not TS types) so deepMerge escapes are caught.
 * Throws a descriptive error naming offending key + allowed values.
 */
const CANONICAL_TEAM_ROLE_SET = new Set<string>(CANONICAL_TEAM_ROLES);
const KNOWN_AGENT_NAME_SET = new Set<string>(KNOWN_AGENT_NAMES);
// /team CLI workers — codex/gemini/grok/cursor here are CLI integrations, NOT the deprecated MCP delegationRouting providers.
const TEAM_ROLE_TIERS = new Set(["HIGH", "MEDIUM", "LOW"]);
// Only providers whose CLI has a verified effort flag (see model-contract.ts buildLaunchArgs).
// Grok lists its CLI-wide levels; each grok model accepts a subset and grok rejects the rest at launch.
export const REASONING_EFFORT_BY_PROVIDER: Record<string, Set<string>> = {
  claude: new Set(["low", "medium", "high", "xhigh", "max"]),
  codex: new Set(["low", "medium", "high", "xhigh", "max", "ultra"]),
  antigravity: new Set(["low", "medium", "high", "max"]),
  grok: new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
};

const TEAM_ACCOUNT_FIELDS = new Set(["id", "type", "key"]);

/** Validates `team.accounts` (CLI accounts) and returns their ids. */
function validateTeamAccounts(accounts: unknown): Set<string> {
  const ids = new Set<string>();
  if (accounts === undefined) return ids;
  if (!Array.isArray(accounts)) {
    throw new Error(`[OMC] team.accounts: must be an array, got ${typeof accounts}`);
  }
  accounts.forEach((entry: unknown, index: number) => {
    const at = `team.accounts.${index}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`[OMC] ${at}: must be an object`);
    }
    const account = entry as Record<string, unknown>;
    for (const key of Object.keys(account)) {
      if (!TEAM_ACCOUNT_FIELDS.has(key)) {
        throw new Error(`[OMC] ${at}.${key}: field is not allowed (allowed: id, type, key)`);
      }
    }
    if (typeof account.id !== "string" || !TEAM_CLI_ACCOUNT_ID.test(account.id)) {
      throw new Error(`[OMC] ${at}.id: must be an id of 1 to 64 letters, digits, _ or -`);
    }
    if (ids.has(account.id)) {
      throw new Error(`[OMC] ${at}.id: duplicate account "${account.id}"`);
    }
    ids.add(account.id);
    if (account.type !== "cli") {
      throw new Error(`[OMC] ${at}.type: must be "cli"`);
    }
    const key = account.key as Record<string, unknown> | undefined;
    if (!key || typeof key !== "object" || Array.isArray(key) || Object.keys(key).length !== 1 || !("dir" in key)) {
      throw new Error(`[OMC] ${at}.key: must be an object with exactly the field dir`);
    }
    if (typeof key.dir !== "string" || !isAbsolute(key.dir)) {
      throw new Error(`[OMC] ${at}.key.dir: must be an absolute path`);
    }
  });
  return ids;
}

// A `team` map keyed by provider (providerBilling, providerMinVersions): every key is a known provider and every value passes `check`.
function validateTeamProviderMap(
  team: Record<string, unknown>,
  key: string,
  check: (value: unknown) => boolean,
  expected: string,
): void {
  const map = team[key];
  if (map === undefined) return;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    throw new Error(`[OMC] team.${key}: must be an object keyed by provider`);
  }
  for (const [provider, value] of Object.entries(map as Record<string, unknown>)) {
    if (!isKnownProvider(provider)) {
      throw new Error(`[OMC] team.${key}: unknown provider "${provider}". Allowed: ${listKnownProviders().join(", ")}`);
    }
    if (!check(value)) {
      throw new Error(`[OMC] team.${key}.${provider}: must be ${expected}, got ${JSON.stringify(value)}`);
    }
  }
}

export function validateTeamConfig(config: PluginConfig): void {
  const team = (config as Record<string, unknown>).team as
    | Record<string, unknown>
    | undefined;
  // Registers the custom providers before the role and ops checks, which accept their names.
  // The registry is process-wide and the last validated config replaces it.
  registerCustomProviders(team?.customProviders);
  if (!team || typeof team !== "object") return;
  const accountIds = validateTeamAccounts(team.accounts);

  const ops = team.ops as Record<string, unknown> | undefined;
  if (ops && typeof ops === "object") {
    if (ops.defaultAgentType !== undefined) {
      if (
        typeof ops.defaultAgentType !== "string" ||
        !isKnownProvider(ops.defaultAgentType)
      ) {
        throw new Error(
          `[OMC] team.ops.defaultAgentType: invalid value "${String(ops.defaultAgentType)}". Allowed: ${listKnownProviders().join(", ")}`,
        );
      }
    }
    if (ops.worktreeMode !== undefined) {
      const allowed = new Set(["disabled", "off", "detached", "branch", "named"]);
      if (typeof ops.worktreeMode !== "string" || !allowed.has(ops.worktreeMode)) {
        throw new Error(
          `[OMC] team.ops.worktreeMode: invalid value "${String(ops.worktreeMode)}". Allowed: ${[...allowed].join(", ")}`,
        );
      }
    }
    if (ops.linkNodeModules !== undefined && typeof ops.linkNodeModules !== "boolean") {
      throw new Error("[OMC] team.ops.linkNodeModules: must be true or false");
    }
    if (ops.multiplexer !== undefined) {
      const allowed = new Set(["tmux", "herdr", "herdr-core"]);
      if (typeof ops.multiplexer !== "string" || !allowed.has(ops.multiplexer)) {
        throw new Error(
          `[OMC] team.ops.multiplexer: invalid value "${String(ops.multiplexer)}". Allowed: tmux, herdr, herdr-core`,
        );
      }
    }
  }

  validateTeamProviderMap(team, "providerBilling", (value) => value === "included" || value === "paid", "included or paid");
  validateTeamProviderMap(
    team,
    "providerMinVersions",
    (value) => typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value),
    "an x.y.z version string",
  );

  const roleRouting = team.roleRouting as Record<string, unknown> | undefined;
  if (!roleRouting || typeof roleRouting !== "object") return;

  for (const [rawRoleKey, rawSpec] of Object.entries(roleRouting)) {
    const normalized = normalizeDelegationRole(rawRoleKey);
    if (!CANONICAL_TEAM_ROLE_SET.has(normalized)) {
      throw new Error(
        `[OMC] team.roleRouting: unknown role "${rawRoleKey}". Allowed roles: ${[...CANONICAL_TEAM_ROLE_SET].join(", ")}`,
      );
    }

    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw new Error(
        `[OMC] team.roleRouting.${rawRoleKey}: must be an object, got ${Array.isArray(rawSpec) ? "array" : typeof rawSpec}`,
      );
    }
    const spec = rawSpec as Record<string, unknown>;

    // Orchestrator entry: only `model` is allowed.
    if (normalized === "orchestrator") {
      for (const key of Object.keys(spec)) {
        if (key !== "model") {
          throw new Error(
            `[OMC] team.roleRouting.orchestrator: key "${key}" is not allowed (orchestrator is pinned to claude; only "model" is configurable)`,
          );
        }
      }
      if (spec.model !== undefined && !isValidModelValue(spec.model)) {
        throw new Error(
          `[OMC] team.roleRouting.orchestrator.model: must be a tier name (HIGH|MEDIUM|LOW) or model ID string, got ${typeof spec.model}`,
        );
      }
      continue;
    }

    const provider = (spec.provider ?? "claude") as string;

    if (spec.provider !== undefined) {
      if (typeof spec.provider !== "string" || !isKnownProvider(spec.provider)) {
        throw new Error(
          `[OMC] team.roleRouting.${rawRoleKey}.provider: invalid value "${String(spec.provider)}". Allowed: ${listKnownProviders().join(", ")}`,
        );
      }
    }

    if (spec.model !== undefined && (provider === "blackbox" || provider === "openhands")) {
      throw new Error(
        `[OMC] team.roleRouting.${rawRoleKey}.model: provider "${provider}" takes no model option from OMC; its CLI picks the model from its own configuration. Remove the model`,
      );
    }
    if (spec.model !== undefined && !isValidModelValue(spec.model)) {
      throw new Error(
        `[OMC] team.roleRouting.${rawRoleKey}.model: must be a tier name (HIGH|MEDIUM|LOW) or a non-empty model ID string`,
      );
    }

    if (spec.account !== undefined) {
      if (!isBuiltinAgentType(provider) || CLI_HOME_VARIABLE_BY_PROVIDER[provider] === undefined) {
        throw new Error(
          `[OMC] team.roleRouting.${rawRoleKey}.account: provider "${provider}" has no CLI home variable. Allowed providers: ${Object.keys(CLI_HOME_VARIABLE_BY_PROVIDER).join(", ")}`,
        );
      }
      if (typeof spec.account !== "string" || !accountIds.has(spec.account)) {
        throw new Error(
          `[OMC] team.roleRouting.${rawRoleKey}.account: unknown account "${String(spec.account)}". Define it in team.accounts`,
        );
      }
    }

    if (spec.agent !== undefined) {
      if (typeof spec.agent !== "string" || !KNOWN_AGENT_NAME_SET.has(spec.agent)) {
        throw new Error(
          `[OMC] team.roleRouting.${rawRoleKey}.agent: unknown agent "${String(spec.agent)}". Allowed: ${[...KNOWN_AGENT_NAME_SET].join(", ")}`,
        );
      }
    }

    if (spec.reasoningEffort !== undefined) {
      if (typeof spec.reasoningEffort !== "string") {
        throw new Error(
          `[OMC] team.roleRouting.${rawRoleKey}.reasoningEffort: must be a string, got ${typeof spec.reasoningEffort}`,
        );
      }
      // A custom provider accepts a non-empty effort value only when its entry names an effortFlag.
      if (!isBuiltinAgentType(provider)) {
        if (!customProviderAcceptsEffort(provider) || spec.reasoningEffort.trim() === "") {
          throw new Error(
            `[OMC] team.roleRouting.${rawRoleKey}.reasoningEffort: invalid value "${spec.reasoningEffort}" for provider "${provider}". Allowed: (not supported for this provider)`,
          );
        }
      } else {
        const allowedForProvider = REASONING_EFFORT_BY_PROVIDER[provider];
        if (!allowedForProvider || !allowedForProvider.has(spec.reasoningEffort)) {
          const allowed = allowedForProvider ? [...allowedForProvider].join("|") : "(not supported for this provider)";
          throw new Error(
            `[OMC] team.roleRouting.${rawRoleKey}.reasoningEffort: invalid value "${spec.reasoningEffort}" for provider "${provider}". Allowed: ${allowed}`,
          );
        }
      }
    }
  }
}

const AUTOPILOT_EXECUTION_BACKENDS = new Set(["team", "solo"]);
const AUTOPILOT_PLANNING_MODES = new Set(["ralplan", "direct"]);

const AUTOPILOT_WORKFLOW_NAME = /^[a-z][a-z0-9-]{0,62}$/;
const AUTOPILOT_WORKFLOW_RESERVED_NAMES = new Set([
  "autopilot",
  "ralplan",
  "execution",
  "ralph",
  "qa",
  "autoresearch",
  "ultraqa",
  "self-improve",
  "ultrawork",
  "ultrapilot",
  "swarm",
  "pipeline",
  "plan",
  "team",
  "cancel",
  "deep-interview",
  "deepsearch",
  "ultrathink",
  "tdd",
  "code-review",
  "security-review",
  "analyze",
  "search",
  "ultragoal",
  "default",
]);
const AUTOPILOT_WORKFLOW_SEQUENCES = [
  ["ralplan", "execution"],
  ["ralplan", "execution", "ralph"],
  ["ralplan", "execution", "qa"],
  ["ralplan", "execution", "ralph", "qa"],
] as const;

function isAutopilotWorkflowSequence(stages: unknown[]): boolean {
  return AUTOPILOT_WORKFLOW_SEQUENCES.some(
    (sequence) => stages.length === sequence.length && stages.every((stage, index) => typeof stage === "string" && stage === sequence[index]),
  );
}

function workflowError(source: string, path: string, message: string): never {
  throw new Error(`[OMC] ${source} ${path}: ${message}`);
}

/** Validate the closed v1 workflow block without changing legacy config validation. */
export function validateAutopilotWorkflows(config: unknown, source: string): void {
  if (!config || typeof config !== "object" || Array.isArray(config)) return;
  const autopilot = (config as Record<string, unknown>).autopilot;
  if (autopilot === undefined) return;
  if (!autopilot || typeof autopilot !== "object" || Array.isArray(autopilot)) return;

  const workflows = (autopilot as Record<string, unknown>).workflows;
  if (workflows === undefined) return;
  if (!workflows || typeof workflows !== "object" || Array.isArray(workflows)) {
    workflowError(source, "autopilot.workflows", "must be an object map");
  }

  for (const [name, profile] of Object.entries(workflows as Record<string, unknown>)) {
    const path = `autopilot.workflows.${name}`;
    if (!AUTOPILOT_WORKFLOW_NAME.test(name)) {
      workflowError(source, path, "name must match ^[a-z][a-z0-9-]{0,62}$");
    }
    if (AUTOPILOT_WORKFLOW_RESERVED_NAMES.has(name)) {
      workflowError(source, path, `name "${name}" is reserved`);
    }
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      workflowError(source, path, "must be an object");
    }

    const profileRecord = profile as Record<string, unknown>;
    for (const key of Object.keys(profileRecord)) {
      if (key !== "version" && key !== "stages") {
        workflowError(source, `${path}.${key}`, "unknown profile key");
      }
    }
    if (profileRecord.version !== 1) {
      workflowError(source, `${path}.version`, "must be the number 1");
    }
    if (!Array.isArray(profileRecord.stages)) {
      workflowError(source, `${path}.stages`, "must be an array");
    }
    if (!isAutopilotWorkflowSequence(profileRecord.stages)) {
      workflowError(
        source,
        `${path}.stages`,
        "must be one of: [ralplan, execution], [ralplan, execution, ralph], [ralplan, execution, qa], [ralplan, execution, ralph, qa]",
      );
    }
  }
}

/** The plain-object value of a role entry, or null for anything else. */
function roleRecordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * A role's `account` is the CLI home of the provider the user set it for. When a later layer (the project file, a model profile, or the environment) moves that role to another provider
 * and sets no account of its own, the inherited account would name a home variable the new provider does not have. It is dropped from
 * the layer it is given, so the later layer alone decides the role. A layer without such a role is returned unchanged.
 */
function dropAccountsOfChangedProviders(userConfig: PluginConfig, projectConfig: Partial<PluginConfig> | null): PluginConfig {
  const userRouting = roleRecordOf((userConfig.team as Record<string, unknown> | undefined)?.roleRouting);
  const projectRouting = roleRecordOf((projectConfig?.team as Record<string, unknown> | undefined)?.roleRouting);
  if (!userRouting || !projectRouting) return userConfig;

  const projectSpecs = new Map<string, Record<string, unknown>>();
  for (const [rawRole, rawSpec] of Object.entries(projectRouting)) {
    const spec = roleRecordOf(rawSpec);
    if (spec) projectSpecs.set(normalizeDelegationRole(rawRole), spec);
  }

  let changed = false;
  const roleRouting: Record<string, unknown> = { ...userRouting };
  for (const [rawRole, rawSpec] of Object.entries(userRouting)) {
    const spec = roleRecordOf(rawSpec);
    // An account without a provider is invalid in the user file on its own: it is left for validation to report.
    if (!spec || spec.account === undefined || spec.provider === undefined) continue;
    const projectSpec = projectSpecs.get(normalizeDelegationRole(rawRole));
    if (!projectSpec || projectSpec.provider === undefined || projectSpec.provider === spec.provider) continue;
    if (projectSpec.account !== undefined) continue;
    const withoutAccount = { ...spec };
    delete withoutAccount.account;
    roleRouting[rawRole] = withoutAccount;
    changed = true;
  }

  if (!changed) return userConfig;
  return { ...userConfig, team: { ...userConfig.team, roleRouting } } as PluginConfig;
}

function composeAutopilotWorkflows(
  config: PluginConfig,
  userConfig: PluginConfig | null,
  projectConfig: PluginConfig | null,
): PluginConfig {
  const userWorkflows = (userConfig?.autopilot as Record<string, unknown> | undefined)?.workflows;
  const projectWorkflows = (projectConfig?.autopilot as Record<string, unknown> | undefined)?.workflows;
  if (userWorkflows === undefined && projectWorkflows === undefined) return config;

  return {
    ...config,
    autopilot: {
      ...config.autopilot,
      workflows: {
        ...(userWorkflows as Record<string, AutopilotWorkflowProfileV1> | undefined),
        ...(projectWorkflows as Record<string, AutopilotWorkflowProfileV1> | undefined),
      },
    },
  };
}

export function validateAutopilotConfig(config: PluginConfig): void {
  const autopilot = (config as Record<string, unknown>).autopilot as
    | Record<string, unknown>
    | undefined;
  if (!autopilot || typeof autopilot !== "object") return;

  validateAutopilotWorkflows(config, "effective");

  if (
    autopilot.execution !== undefined &&
    (typeof autopilot.execution !== "string" ||
      !AUTOPILOT_EXECUTION_BACKENDS.has(autopilot.execution))
  ) {
    throw new Error(
      `[OMC] autopilot.execution: invalid value "${String(autopilot.execution)}". Allowed: ${[...AUTOPILOT_EXECUTION_BACKENDS].join(", ")}`,
    );
  }

  if (
    autopilot.planning !== undefined &&
    autopilot.planning !== false &&
    (typeof autopilot.planning !== "string" ||
      !AUTOPILOT_PLANNING_MODES.has(autopilot.planning))
  ) {
    throw new Error(
      `[OMC] autopilot.planning: invalid value "${String(autopilot.planning)}". Allowed: ralplan, direct, false`,
    );
  }

  const team = autopilot.team as Record<string, unknown> | undefined;
  if (!team || typeof team !== "object") return;

  if (team.agentTypes !== undefined) {
    if (!Array.isArray(team.agentTypes)) {
      throw new Error("[OMC] autopilot.team.agentTypes: must be an array");
    }

    for (const agentType of team.agentTypes) {
      if (
        typeof agentType !== "string" ||
        !isKnownProvider(agentType)
      ) {
        throw new Error(
          `[OMC] autopilot.team.agentTypes: invalid value "${String(agentType)}". Allowed: ${listKnownProviders().join(", ")}`,
        );
      }
    }
  }
}

function isValidModelValue(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0) return false;
  // Accept tier names OR explicit model IDs (any non-empty string).
  // Tier names are canonicalized during resolution; explicit IDs pass through.
  return TEAM_ROLE_TIERS.has(value) || value.length > 0;
}

function parseTeamRoleOverridesFromEnv(): Record<string, TeamRoleAssignmentSpec> | undefined {
  const raw = process.env.OMC_TEAM_ROLE_OVERRIDES;
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn(
        "[OMC] OMC_TEAM_ROLE_OVERRIDES: expected a JSON object; ignoring.",
      );
      return undefined;
    }
    return parsed as Record<string, TeamRoleAssignmentSpec>;
  } catch (err) {
    console.warn(
      `[OMC] OMC_TEAM_ROLE_OVERRIDES: invalid JSON, ignoring (${(err as Error).message})`,
    );
    return undefined;
  }
}

/**
 * Layer the selected named model profile over the merged files config.
 * Runs before env overrides, so OMC_TEAM_ROLE_OVERRIDES still wins.
 */
function applyModelProfile(config: PluginConfig, envName: string | undefined): PluginConfig {
  if (config.activeModelProfile !== undefined && typeof config.activeModelProfile !== "string") {
    throw new Error("activeModelProfile must be a profile name (string)");
  }
  const name = selectModelProfileName(config, envName);
  if (!name) return config;

  if (config.modelProfiles === undefined || !Object.hasOwn(config.modelProfiles, name)) {
    const known = listModelProfileNames(config).join(", ") || "none defined";
    if (envName?.trim()) {
      console.warn(`[OMC] OMC_MODEL_PROFILE: unknown profile "${name}" (defined: ${known}); continuing without a profile.`);
      return config;
    }
    throw new Error(`activeModelProfile "${name}" is not defined in modelProfiles (defined: ${known})`);
  }
  // Only the selected profile is checked here: an unselected entry never blocks a load.
  const problem = modelProfileProblem(name, config.modelProfiles[name]);
  if (problem !== undefined) throw new Error(problem);
  const overlay = pickModelProfileOverlay(config.modelProfiles[name]);
  return deepMerge(dropAccountsOfChangedProviders(config, overlay), overlay);
}

/**
 * `team.accounts` names credential directories that become a worker's CODEX_HOME, and `team.workerAllow` widens a
 * worker's tools. The project file is part of the repository, so only the user config may define either.
 */
function rejectProjectTeamAccounts(projectConfig: PluginConfig): void {
  const team = (projectConfig as Record<string, unknown>).team;
  if (!team || typeof team !== "object") return;
  const teamRecord = team as Record<string, unknown>;
  if (teamRecord.accounts !== undefined) {
    throw new Error("[OMC] project team.accounts: not allowed in .claude/omc.jsonc; define CLI accounts in the user config");
  }
  if (teamRecord.workerAllow !== undefined) {
    throw new Error("[OMC] project team.workerAllow: not allowed in .claude/omc.jsonc; define worker tool rules in the user config");
  }
}

/**
 * Under a guarded or probe worker permission switch the project file cannot choose a worker's provider. A provider
 * without a profile keeps the bypass, so `team.roleRouting`, `team.ops.defaultAgentType`, the `roleRouting` of a
 * project model profile and `autopilot.team.agentTypes` are read from the user config only: the project copies are
 * dropped with a warning.
 */
function ignoreProjectWorkerProviders(projectConfig: PluginConfig): void {
  const permissions = process.env.OMC_TEAM_WORKER_PERMISSIONS?.trim().toLowerCase();
  if (permissions !== "guarded" && permissions !== "probe") return;
  const record = projectConfig as Record<string, unknown>;
  const team = record.team;
  if (team && typeof team === "object") {
    const teamRecord = team as Record<string, unknown>;
    if (teamRecord.roleRouting !== undefined) {
      console.warn(`[OMC] project team.roleRouting ignored: OMC_TEAM_WORKER_PERMISSIONS=${permissions}; define it in the user config`);
      delete teamRecord.roleRouting;
    }
    const ops = teamRecord.ops as Record<string, unknown> | undefined;
    if (ops && typeof ops === "object" && ops.defaultAgentType !== undefined) {
      console.warn(`[OMC] project team.ops.defaultAgentType ignored: OMC_TEAM_WORKER_PERMISSIONS=${permissions}; define it in the user config`);
      delete ops.defaultAgentType;
    }
  }
  const profiles = record.modelProfiles as Record<string, Record<string, unknown> | undefined> | undefined;
  if (profiles && typeof profiles === "object") {
    for (const profile of Object.values(profiles)) {
      const profileTeam = profile?.team as Record<string, unknown> | undefined;
      if (profileTeam && typeof profileTeam === "object" && profileTeam.roleRouting !== undefined) {
        console.warn(`[OMC] project modelProfiles team.roleRouting ignored: OMC_TEAM_WORKER_PERMISSIONS=${permissions}; define it in the user config`);
        delete profileTeam.roleRouting;
      }
    }
  }
  const autopilot = record.autopilot as Record<string, unknown> | undefined;
  const autopilotTeam = autopilot && typeof autopilot === "object" ? (autopilot.team as Record<string, unknown> | undefined) : undefined;
  if (autopilotTeam && typeof autopilotTeam === "object" && autopilotTeam.agentTypes !== undefined) {
    console.warn(`[OMC] project autopilot.team.agentTypes ignored: OMC_TEAM_WORKER_PERMISSIONS=${permissions}; define it in the user config`);
    delete autopilotTeam.agentTypes;
  }
}

/**
 * `team.customProviders` names an executable and its launch arguments, which a worker runs. The project file is part
 * of the repository, so only the user config may define custom providers. Without the switch the section is ignored
 * (see registerCustomProviders), so there is nothing to reject.
 */
function rejectProjectTeamCustomProviders(projectConfig: PluginConfig): void {
  if (process.env.OMC_TEAM_CUSTOM_PROVIDERS !== "1") return;
  const team = (projectConfig as Record<string, unknown>).team;
  if (team && typeof team === "object" && (team as Record<string, unknown>).customProviders !== undefined) {
    throw new Error("[OMC] project team.customProviders: not allowed in .claude/omc.jsonc; define custom providers in the user config");
  }
}

/**
 * Register the custom providers for a team directory. Recovery owners, service repair and scale-up
 * run in processes that never started the team, so they call this before they resolve a provider.
 * Only the user config is read, and only when the switch is on: an error in any other section or in
 * the project file must not stop recovery, repair, scale-up or the Stop hook.
 */
export function registerTeamCustomProviders(teamCwd: string): void {
  if (process.env.OMC_TEAM_CUSTOM_PROVIDERS !== "1") return;
  const userConfig = loadJsoncFile(getConfigPaths(teamCwd).user);
  registerCustomProviders(userConfig?.team?.customProviders);
}

/** Load and merge all configuration sources */
export function loadConfig(workingDirectory?: string): PluginConfig {
  const paths = getConfigPaths(workingDirectory);

  // Start with fresh defaults so env-based model overrides are resolved at call time
  let config = buildDefaultConfig();

  // Validate workflow profiles in each file before ordinary merging so a malformed
  // project replacement can never mask a malformed user profile.
  const userConfig = loadJsoncFile(paths.user);
  const projectConfig = loadJsoncFile(paths.project);
  // The raw files and the environment, before any merge: defaults never count as set.
  warnRetiredKeys({ user: userConfig, project: projectConfig, env: process.env });
  // Before the user layer is merged: a project provider that is ignored must not drop the account of a user role.
  if (projectConfig) ignoreProjectWorkerProviders(projectConfig);
  if (userConfig) {
    validateAutopilotWorkflows(userConfig, "user");
    config = deepMerge(config, dropAccountsOfChangedProviders(userConfig, projectConfig));
  }

  if (projectConfig) {
    validateAutopilotWorkflows(projectConfig, "project");
    rejectProjectTeamAccounts(projectConfig);
    rejectProjectTeamCustomProviders(projectConfig);
    config = deepMerge(config, projectConfig);
  }

  // Workflow profiles are atomic definitions: project replaces a same-named user
  // profile instead of deep-merging its closed fields.
  config = composeAutopilotWorkflows(config, userConfig, projectConfig);

  // Named model profile: layered over the files, under the environment overrides.
  config = applyModelProfile(config, process.env.OMC_MODEL_PROFILE);

  // Merge environment variables (highest precedence); environment has no workflow
  // profile inputs and therefore cannot define or replace profiles.
  const envConfig = loadEnvConfig();
  config = deepMerge(dropAccountsOfChangedProviders(config, envConfig), envConfig);

  // Auto-enable forceInherit for non-standard providers (issues #1201, #1025)
  // Only auto-enable if user hasn't explicitly set it via config or env var.
  // Triggers for: CC Switch / LiteLLM (non-Claude model IDs), custom
  // ANTHROPIC_BASE_URL, AWS Bedrock (CLAUDE_CODE_USE_BEDROCK=1), and
  // Google Vertex AI (CLAUDE_CODE_USE_VERTEX=1). Passing Claude-specific
  // tier names (sonnet/opus/haiku) causes 400 errors on these platforms.
  if (
    config.routing?.forceInherit !== true &&
    process.env.OMC_ROUTING_FORCE_INHERIT === undefined &&
    shouldAutoForceInherit()
  ) {
    config.routing = {
      ...config.routing,
      forceInherit: true,
    };
  }

  // Validate /team role routing post-merge. Throws on invalid shape,
  // walking the parsed object so deepMerge bypasses surface here.
  validateTeamConfig(config);
  validateAutopilotConfig(config);

  return config;
}

const OMC_STARTUP_COMPACTABLE_SECTIONS = [
  "agent_catalog",
  "skills",
  "team_compositions",
] as const;
const OMC_STARTUP_GUIDANCE_MAX_CHARS = 8000;
const OMC_CONTEXT_FILES_MAX_CHARS = 12000;

function compactBudgetedText(text: string, maxChars: number): string {
  if (!text || maxChars <= 0) return "";
  const notice = "\n...[truncated to preserve startup context budget]";
  if (text.length <= maxChars) return text;
  if (maxChars <= notice.length) return notice.slice(0, maxChars);
  return `${text.slice(0, maxChars - notice.length).trimEnd()}${notice}`;
}

function looksLikeOmcGuidance(content: string): boolean {
  return (
    content.includes("<guidance_schema_contract>") &&
    /oh-my-(claudecode|codex)/i.test(content) &&
    OMC_STARTUP_COMPACTABLE_SECTIONS.some(
      (section) =>
        content.includes(`<${section}>`) && content.includes(`</${section}>`),
    )
  );
}

export function compactOmcStartupGuidance(content: string): string {
  if (!looksLikeOmcGuidance(content)) {
    return content;
  }

  let compacted = content;
  let removedAny = false;

  for (const section of OMC_STARTUP_COMPACTABLE_SECTIONS) {
    const pattern = new RegExp(
      `\n*<${section}>[\\s\\S]*?</${section}>\n*`,
      "g",
    );
    const next = compacted.replace(pattern, "\n\n");
    removedAny = removedAny || next !== compacted;
    compacted = next;
  }

  const normalized = compacted
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n\n---\n\n---\n\n/g, "\n\n---\n\n")
    .trim();

  if (normalized.length <= OMC_STARTUP_GUIDANCE_MAX_CHARS) {
    return removedAny ? normalized : content;
  }

  const notice = "\n\n[OMC startup guidance truncated to preserve an 8000-character budget. Read the source file directly for the full document.]";
  return `${normalized.slice(0, OMC_STARTUP_GUIDANCE_MAX_CHARS - notice.length).trimEnd()}${notice}`;
}

/**
 * Find and load AGENTS.md or CLAUDE.md files for context injection
 */
export function findContextFiles(startDir?: string): string[] {
  const files: string[] = [];
  const searchDir = startDir ?? process.cwd();

  // Files to look for
  const contextFileNames = [
    "AGENTS.md",
    "CLAUDE.md",
    ".claude/CLAUDE.md",
    ".claude/AGENTS.md",
  ];

  // Search in current directory and parent directories
  let currentDir = searchDir;
  const searchedDirs = new Set<string>();

  while (currentDir && !searchedDirs.has(currentDir)) {
    searchedDirs.add(currentDir);

    for (const fileName of contextFileNames) {
      const filePath = join(currentDir, fileName);
      if (existsSync(filePath) && !files.includes(filePath)) {
        files.push(filePath);
      }
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }

  return files;
}

/**
 * Load context from AGENTS.md/CLAUDE.md files
 */
export function loadContextFromFiles(files: string[]): string {
  const contexts: string[] = [];
  let used = 0;
  const separator = "\n\n---\n\n";

  for (const file of files) {
    try {
      const content = compactOmcStartupGuidance(readFileSync(file, "utf-8"));
      const contextBlock = `## Context from ${file}\n\n${content}`;
      const separatorLength = contexts.length > 0 ? separator.length : 0;
      const remainingBudget = OMC_CONTEXT_FILES_MAX_CHARS - used - separatorLength;

      if (remainingBudget <= 0) break;
      if (contextBlock.length > remainingBudget) {
        contexts.push(compactBudgetedText(contextBlock, remainingBudget));
        break;
      }

      contexts.push(contextBlock);
      used += separatorLength + contextBlock.length;
    } catch (error) {
      console.warn(`Warning: Could not read context file ${file}:`, error);
    }
  }

  return contexts.join(separator);
}
