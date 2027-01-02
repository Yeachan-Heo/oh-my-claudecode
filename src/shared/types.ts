/**
 * Shared types for Oh-My-ClaudeCode
 */

import type { BuiltinAgentType, CustomProviderName } from "../team/providers.js";

export type ModelType = "sonnet" | "opus" | "haiku" | "fable" | "inherit";

export interface AgentConfig {
  name: string;
  description: string;
  prompt: string;
  /** Tools the agent can use (optional - all tools allowed by default if omitted) */
  tools?: string[];
  /** Tools explicitly disallowed for this agent */
  disallowedTools?: string[];
  model?: string;
  defaultModel?: string;
}

export type AutopilotExecutionBackend = "team" | "solo";
export type AutopilotPlanningMode = "ralplan" | "direct" | false;
export type AutopilotTeamAgentType = TeamRoleProvider;

/** Built-in stages admitted by version 1 named autopilot workflows. */
export type AutopilotWorkflowStage = "ralplan" | "execution" | "ralph" | "qa";

/** Closed, versioned named autopilot workflow profile. */
export interface AutopilotWorkflowProfileV1 {
  version: 1;
  stages: AutopilotWorkflowStage[];
}

export interface AutopilotConfigBlock {
  /**
   * Resumptions the Stop hook allows for an autopilot run (scripts/persistent-mode.mjs). No default: unset means no user cap and
   * the built-in Stop cap of 20 applies. A positive integer below 20 sets the cap; 20 or more keeps the built-in cap.
   */
  maxIterations?: number;
  /** Maximum QA test-fix cycles. */
  maxQaCycles?: number;
  /** Maximum validation rounds before giving up. */
  maxValidationRounds?: number;
  /** Pause for user confirmation after expansion. */
  pauseAfterExpansion?: boolean;
  /** Pause for user confirmation after planning. */
  pauseAfterPlanning?: boolean;
  /** Skip QA phase entirely. */
  skipQa?: boolean;
  /** Skip validation phase entirely. */
  skipValidation?: boolean;
  /** Planning stage: 'ralplan' for consensus, 'direct' for simple planning, false to skip. */
  planning?: AutopilotPlanningMode;
  /** Execution backend: 'team' for multi-worker execution, 'solo' for current-session execution. */
  execution?: AutopilotExecutionBackend;
  /** Verification config, or false to skip verification. */
  verification?: { engine: "ralph"; maxIterations: number } | false;
  /** Whether to run QA build/lint/test cycling. */
  qa?: boolean;
  /** Named, fixed-stage workflow profiles. Project profiles replace user profiles of the same name. */
  workflows?: Record<string, AutopilotWorkflowProfileV1>;
  /** Team execution options used when execution is 'team'. */
  team?: {
    /** Preferred CLI worker types for executor-style implementation tasks. */
    agentTypes?: AutopilotTeamAgentType[];
  };
}

export interface PluginConfig {
  /** JSON schema URL for editors; OMC does not read it. */
  $schema?: string;

  // Agent model overrides
  agents?: {
    omc?: { model?: string };
    explore?: { model?: string };
    analyst?: { model?: string };
    planner?: { model?: string };
    architect?: { model?: string };
    debugger?: { model?: string };
    executor?: { model?: string };
    verifier?: { model?: string };
    securityReviewer?: { model?: string };
    codeReviewer?: { model?: string };
    testEngineer?: { model?: string };
    designer?: { model?: string };
    writer?: { model?: string };
    qaTester?: { model?: string };
    scientist?: { model?: string };
    tracer?: { model?: string };
    gitMaster?: { model?: string };
    codeSimplifier?: { model?: string };
    critic?: { model?: string };
    documentSpecialist?: { model?: string };
  };

  // Feature toggles
  features?: {
    parallelExecution?: boolean;
    lspTools?: boolean;
    astTools?: boolean;
    continuationEnforcement?: boolean;
    autoContextInjection?: boolean;
  };

  // MCP server configurations
  mcpServers?: {
    exa?: { enabled?: boolean; apiKey?: string };
    context7?: { enabled?: boolean };
  };

  // Prompt-level company context MCP contract
  companyContext?: {
    tool?: string;
    onError?: "warn" | "silent" | "fail";
  };

  // UserPromptSubmit keyword-detector opt-outs
  keywordDetector?: {
    // Skill keywords to stop auto-routing (e.g. "wiki"); "cancel" is never disabled.
    disabled?: string[];
  };

  // Permission settings
  permissions?: {
    allowBash?: boolean;
    allowEdit?: boolean;
    allowWrite?: boolean;
    maxBackgroundTasks?: number;
  };

  /** Names of the variables and programs the project needs. Read from the project config only; never values. */
  requires?: { env?: string[]; bin?: string[] };

  // Magic keyword customization
  magicKeywords?: {
    search?: string[];
    analyze?: string[];
    ultrathink?: string[];
  };

  // Intelligent model routing configuration
  routing?: {
    /** Retired: not read (src/config/retired-keys.ts). */
    enabled?: boolean;
    /** Retired: not read (src/config/retired-keys.ts). */
    defaultTier?: "LOW" | "MEDIUM" | "HIGH";
    /**
     * omc serve and ACP: agents use the session model where CLAUDE_MODEL, ANTHROPIC_MODEL or a tier model variable is set.
     * The plugin hook reads it from OMC_ROUTING_FORCE_INHERIT ("true" or "false"; the variable wins over the files), then from routing.forceInherit
     * in the user .omc-config.json (Claude config directory) and in the project .omc/config.json (working directory); true in either file enables it.
     * With Jev model routing on, Jev still sets a tier alias that the provider resolves, so that call does not inherit the session model.
     * See docs/GETTING-STARTED.md, Model routing configuration.
     */
    forceInherit?: boolean;
    /** Retired: not read (src/config/retired-keys.ts). */
    escalationEnabled?: boolean;
    /** Retired: not read (src/config/retired-keys.ts). */
    maxEscalations?: number;
    /** Model mapping per tier */
    tierModels?: {
      LOW?: string;
      MEDIUM?: string;
      HIGH?: string;
    };
    /** Retired: not read (src/config/retired-keys.ts). */
    agentOverrides?: Record<
      string,
      {
        tier: "LOW" | "MEDIUM" | "HIGH";
        reason: string;
      }
    >;
    /**
     * Model alias overrides.
     *
     * Maps agent-definition model tier names to replacement values.
     * Checked AFTER explicit model params (highest priority) but BEFORE
     * agent-definition defaults (lowest priority).
     *
     * Use cases:
     * - `{ haiku: 'inherit' }` — haiku agents inherit the parent model
     *   (useful on non-Anthropic backends without the nuclear forceInherit)
     * - `{ haiku: 'sonnet' }` — promote all haiku agents to sonnet tier
     *
     * Env: OMC_MODEL_ALIAS_HAIKU, OMC_MODEL_ALIAS_SONNET, OMC_MODEL_ALIAS_OPUS, OMC_MODEL_ALIAS_FABLE
     */
    modelAliases?: Partial<Record<"haiku" | "sonnet" | "opus" | "fable", ModelType>>;
    /** Retired: not read (src/config/retired-keys.ts). */
    escalationKeywords?: string[];
    /** Retired: not read (src/config/retired-keys.ts). */
    simplificationKeywords?: string[];
  };

  // External models configuration (Codex, Gemini)
  externalModels?: ExternalModelsConfig;

  // Delegation routing configuration
  delegationRouting?: DelegationRoutingConfig;

  // /team role routing configuration (scoped to /team only; distinct from delegationRouting)
  team?: TeamConfigBlock;

  // Named model profiles; activeModelProfile picks one (OMC_MODEL_PROFILE overrides it)
  modelProfiles?: Record<string, ModelProfileConfig>;
  activeModelProfile?: string;

  // /autopilot pipeline and team execution configuration
  autopilot?: AutopilotConfigBlock;

  // Plan output configuration (issue #1636)
  planOutput?: {
    /** Relative directory for generated plan artifacts. Default: .omc/plans */
    directory?: string;
    /** Filename template. Supported tokens: {{name}}, {{kind}}. Default: {{name}}.md */
    filenameTemplate?: string;
  };

  // Custom quality gates configuration (per-stage skill gates)
  qualityGates?: {
    /** Quality gates for deep-interview final-spec stage */
    'deep-interview'?: (string | { skill: string; mode?: 'blocking' | 'advisory'; model?: string })[];
    /** Quality gates for ralplan Architect→Critic review stage */
    'ralplan'?: (string | { skill: string; mode?: 'blocking' | 'advisory'; model?: string })[];
    /** Quality gates for the omc-review stage */
    'omc-review'?: (string | { skill: string; mode?: 'blocking' | 'advisory'; model?: string })[];
  };

  // Startup codebase map injection (issue #804)
  startupCodebaseMap?: {
    /** Enable codebase map injection on session start. Default: true */
    enabled?: boolean;
    /** Maximum files to include in the map. Default: 200 */
    maxFiles?: number;
    /** Maximum directory depth to scan. Default: 4 */
    maxDepth?: number;
    /** Leave symbolic links out of the map instead of following them. Default: false */
    skipSymlinks?: boolean;
  };

  // Guards configuration (factcheck + sentinel) (issue #1155)
  guards?: {
    factcheck?: {
      enabled?: boolean;
      mode?: "strict" | "declared" | "manual" | "quick";
      strict_project_patterns?: string[];
      forbidden_path_prefixes?: string[];
      forbidden_path_substrings?: string[];
      readonly_command_prefixes?: string[];
      warn_on_cwd_mismatch?: boolean;
      enforce_cwd_parity_in_quick?: boolean;
      warn_on_unverified_gates?: boolean;
      warn_on_unverified_gates_when_no_source_files?: boolean;
    };
    sentinel?: {
      enabled?: boolean;
      readiness?: {
        min_pass_rate?: number;
        max_timeout_rate?: number;
        max_warn_plus_fail_rate?: number;
        min_reason_coverage_rate?: number;
      };
    };
  };

  // Teleport worktree bootstrap configuration
  teleport?: {
    /** Reuse parent repo node_modules via symlink when package.json matches. Default: true */
    symlinkNodeModules?: boolean;
  };

  // Task size detection configuration (issue #790)
  taskSizeDetection?: {
    /** Enable task-size detection to prevent over-orchestration for small tasks. Default: true */
    enabled?: boolean;
    /** Word count threshold below which a task is classified as "small". Default: 50 */
    smallWordLimit?: number;
    /** Word count threshold above which a task is classified as "large". Default: 200 */
    largeWordLimit?: number;
    /** Suppress heavy orchestration modes (ralph/autopilot/team/ultrawork) for small tasks. Default: true */
    suppressHeavyModesForSmallTasks?: boolean;
  };

  // Prompt prerequisite gating for execution modes (issue #1859)
  promptPrerequisites?: {
    /** Enable parsing + blocking gate injection for prerequisite sections. The plugin hooks act only when this is true in a config file. */
    enabled?: boolean;
    /** Extensible heading aliases grouped by semantic section kind. */
    sectionNames?: {
      memory?: string[];
      skills?: string[];
      verifyFirst?: string[];
      context?: string[];
    };
    /** Tool names denied until prerequisites are satisfied. */
    blockingTools?: string[];
    /** Execution keywords that activate the gate. */
    executionKeywords?: string[];
  };
}

export interface SessionState {
  sessionId?: string;
  activeAgents: Map<string, AgentState>;
  backgroundTasks: BackgroundTask[];
  contextFiles: string[];
}

export interface AgentState {
  name: string;
  status: "idle" | "running" | "completed" | "error";
  lastMessage?: string;
  startTime?: number;
}

export interface BackgroundTask {
  id: string;
  agentName: string;
  prompt: string;
  status: "pending" | "running" | "completed" | "error";
  result?: string;
  error?: string;
}

export interface MagicKeyword {
  triggers: string[];
  action: (prompt: string, agentName?: string, modelId?: string) => string;
  description: string;
}

export interface HookDefinition {
  event:
    | "PreToolUse"
    | "PostToolUse"
    | "Stop"
    | "SessionStart"
    | "SessionEnd"
    | "UserPromptSubmit";
  matcher?: string;
  command?: string;
  handler?: (context: HookContext) => Promise<HookResult>;
}

export interface HookContext {
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  sessionId?: string;
}

export interface HookResult {
  continue: boolean;
  message?: string;
  modifiedInput?: unknown;
}

/**
 * External model provider type
 */
export type ExternalModelProvider = "codex" | "gemini" | "antigravity";

/**
 * External model configuration for a specific role or task
 */
export interface ExternalModelPreference {
  provider: ExternalModelProvider;
  model: string;
}

/**
 * External models default configuration
 */
export interface ExternalModelsDefaults {
  provider?: ExternalModelProvider;
  codexModel?: string;
  geminiModel?: string;
  grokModel?: string;
  antigravityModel?: string;
  cursorModel?: string;
  opencodeModel?: string;
}

/**
 * External models fallback policy
 */
export interface ExternalModelsFallbackPolicy {
  onModelFailure: "provider_chain" | "cross_provider" | "claude_only";
  allowCrossProvider?: boolean;
  crossProviderOrder?: ExternalModelProvider[];
}

/**
 * External models configuration
 */
export interface ExternalModelsConfig {
  defaults?: ExternalModelsDefaults;
  rolePreferences?: Record<string, ExternalModelPreference>;
  taskPreferences?: Record<string, ExternalModelPreference>;
  fallbackPolicy?: ExternalModelsFallbackPolicy;
}

/**
 * Resolved external model result
 */
export interface ResolvedModel {
  provider: ExternalModelProvider;
  model: string;
  fallbackPolicy: ExternalModelsFallbackPolicy;
}

/**
 * Options for resolving external model
 */
export interface ResolveOptions {
  agentRole?: string;
  taskType?: string;
  explicitProvider?: ExternalModelProvider;
  explicitModel?: string;
}

/**
 * Provider type for delegation routing
 */
export type DelegationProvider =
  | "claude"
  /** Use /team to coordinate Codex CLI workers in tmux panes. */
  | "codex"
  /** Use /team to coordinate Gemini CLI workers in tmux panes. */
  | "gemini";

/** Tool type for delegation routing — only Claude Task is supported. */
export type DelegationTool = "Task";

/**
 * Individual route configuration for a role
 */
export interface DelegationRoute {
  provider: DelegationProvider;
  tool: DelegationTool;
  model?: string;
  agentType?: string;
  fallback?: string[];
}

/**
 * Delegation routing configuration
 */
export interface DelegationRoutingConfig {
  roles?: Record<string, DelegationRoute>;
  defaultProvider?: DelegationProvider;
  enabled?: boolean;
}

/**
 * Result of delegation resolution
 */
export interface DelegationDecision {
  provider: DelegationProvider;
  tool: DelegationTool;
  agentOrModel: string;
  reason: string;
  fallbackChain?: string[];
}

/**
 * Options for resolveDelegation
 */
export interface ResolveDelegationOptions {
  agentRole: string;
  taskContext?: string;
  explicitTool?: DelegationTool;
  explicitModel?: string;
  config?: DelegationRoutingConfig;
}

// ---------------------------------------------------------------------------
// /team role routing (Option E — /team-scoped per-role provider & model)
// ---------------------------------------------------------------------------

/** Canonical role names accepted in `team.roleRouting` (source of truth). */
export const CANONICAL_TEAM_ROLES = [
  'orchestrator',
  'planner',
  'analyst',
  'architect',
  'executor',
  'debugger',
  'critic',
  'code-reviewer',
  'security-reviewer',
  'test-engineer',
  'designer',
  'writer',
  'code-simplifier',
  'explore',
  'document-specialist',
] as const;

export type CanonicalTeamRole = typeof CANONICAL_TEAM_ROLES[number];

/** Provider for /team role routing. */
export type TeamRoleProvider = BuiltinAgentType | CustomProviderName;

/** Tier name accepted in role-assignment `model` field. */
export type TeamRoleTier = 'HIGH' | 'MEDIUM' | 'LOW';

/** Known agent names derived from `buildDefaultConfig().agents` keys in src/config/loader.ts. */
export const KNOWN_AGENT_NAMES = [
  'omc',
  'explore',
  'analyst',
  'planner',
  'architect',
  'debugger',
  'executor',
  'verifier',
  'securityReviewer',
  'codeReviewer',
  'testEngineer',
  'designer',
  'writer',
  'qaTester',
  'scientist',
  'tracer',
  'gitMaster',
  'codeSimplifier',
  'critic',
  'documentSpecialist',
] as const;

export type KnownAgentName = typeof KNOWN_AGENT_NAMES[number];

/** User-facing per-role spec in `team.roleRouting`. */
export interface TeamRoleAssignmentSpec {
  provider?: TeamRoleProvider;
  /** Tier name ('HIGH' | 'MEDIUM' | 'LOW') or explicit model ID. */
  model?: TeamRoleTier | string;
  agent?: KnownAgentName;
  /** Id of a `team.accounts` entry (type `cli`) whose directory is the CLI home of this role's worker. Providers in CLI_HOME_VARIABLE_BY_PROVIDER only. */
  account?: string;
  /** Reasoning effort level per provider. Codex: low|medium|high|xhigh|max|ultra; Claude: low|medium|high|xhigh|max; Antigravity: low|medium|high|max; Grok: none|minimal|low|medium|high|xhigh|max. Not allowed on orchestrator. */
  reasoningEffort?: string;
}

/** Orchestrator is pinned to claude; only `model` is user-configurable. */
export type OrchestratorSpec = Pick<TeamRoleAssignmentSpec, 'model'>;

/** `normal` keeps the team skill's model tiers; `downgrade` applies the skill's downgrade rule (see skills/team/SKILL.md). */
export type TeamCostMode = 'normal' | 'downgrade';

/** Ops-level knobs for `/team`. */
export interface TeamOpsConfig {
  /** Worker ceiling for `omc team`: an integer from 1 to 20. Any other value keeps 20 and warns. */
  maxAgents?: number;
  defaultAgentType?: TeamRoleProvider;
  monitorIntervalMs?: number;
  /** Graceful wait of `omc team shutdown` in milliseconds: an integer from 1 to 600000. Any other value keeps 30000 and warns. `--timeout-ms` overrides it. */
  shutdownTimeoutMs?: number;
  costMode?: TeamCostMode;
  /** Opt-in native team worker worktrees. Disabled unless explicitly set. */
  worktreeMode?: 'disabled' | 'off' | 'detached' | 'branch' | 'named';
  /**
   * Link the leader's node_modules packages into new worker worktrees. Host execution only.
   * Default: false.
   */
  linkNodeModules?: boolean;
  /**
   * Multiplexer backend for team worker panes. Default (and unset) is tmux.
   * 'herdr' runs workers as tabs/agents inside a Herdr workspace instead.
   * 'herdr-core' runs workers through the headless hc CLI.
   */
  multiplexer?: 'tmux' | 'herdr' | 'herdr-core';
}

/** Environment variable that points a CLI provider at its home directory, per provider. Only these providers accept a role `account`. */
export const CLI_HOME_VARIABLE_BY_PROVIDER: Partial<Record<BuiltinAgentType, string>> = {
  codex: 'CODEX_HOME',
};

/** Id of a `team.accounts` entry: 1 to 64 letters, digits, `_` or `-`, starting with a letter or digit. */
export const TEAM_CLI_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A CLI account: its id and the home directory of that CLI. */
export interface TeamCliAccount {
  id: string;
  type: 'cli';
  key: { dir: string };
}

/** One user-defined CLI provider in `team.customProviders`, keyed by provider name. */
export interface TeamCustomProviderConfig {
  /** Bare executable name resolved on PATH. */
  binary: string;
  installInstructions?: string;
  /** Arguments placed before the model, effort and prompt flags. */
  launchArgs?: string[];
  modelFlag?: string;
  effortFlag?: string;
  promptModeFlag?: string;
  supportsPromptMode?: boolean;
}

/** `team` config block in PluginConfig. */
export interface TeamConfigBlock {
  ops?: TeamOpsConfig;
  accounts?: TeamCliAccount[];
  customProviders?: Record<string, TeamCustomProviderConfig>;
  /** Billing of each provider's CLI: `included` (covered by a plan) or `paid` (per use). Without an entry the cost is unknown. */
  providerBilling?: Partial<Record<TeamRoleProvider, 'included' | 'paid'>>;
  /** Minimum CLI version per provider (x.y.z). `omc doctor providers` reports a CLI below its floor. Empty by default. */
  providerMinVersions?: Partial<Record<TeamRoleProvider, string>>;
  roleRouting?: Partial<Record<CanonicalTeamRole, TeamRoleAssignmentSpec>> & {
    orchestrator?: OrchestratorSpec;
  };
  /** Extra Bash rules (`Bash(npm test:*)`) that a guarded Claude worker may run, added to its allowed tools. */
  workerAllow?: string[];
}

/**
 * Named model profile (`modelProfiles.<name>`). Its agent, tier and team
 * routing values are layered over the base config when the profile is active.
 */
export interface ModelProfileConfig {
  /** Main-loop model. Read by `omc launch --model-profile` and `omc acp agent --profile`. */
  main?: string;
  /** Permission mode of an ACP agent session started with `omc acp agent --profile`. Unset keeps the default. */
  permissionMode?: ProfilePermissionMode;
  /** OMC agent (a key of the agent definitions, for example `executor`) whose prompt the ACP session adds to its system prompt. */
  role?: string;
  routing?: { tierModels?: NonNullable<PluginConfig['routing']>['tierModels'] };
  agents?: PluginConfig['agents'];
  team?: { roleRouting?: TeamConfigBlock['roleRouting'] };
}

/** Permission modes a profile can set. bypassPermissions is not offered to a profile. */
export type ProfilePermissionMode = 'default' | 'acceptEdits' | 'plan' | 'dontAsk';

/** CLI home of a role's worker: the variable and the directory of the account that the role uses. */
export interface CliHome {
  account: string;
  variable: string;
  dir: string;
}

/** Concrete resolved per-role assignment stored in `TeamConfig.resolved_routing`. */
export interface RoleAssignment {
  provider: TeamRoleProvider;
  /** Resolved model ID (tier names expanded to explicit model strings). */
  model: string;
  agent: KnownAgentName;
  reasoningEffort?: string;
  /** Set only for a primary assignment whose role names an account. The Claude fallback never has one. */
  cliHome?: CliHome;
}
