/**
 * Oh-My-ClaudeCode
 *
 * A multi-agent orchestration library and Claude Code plugin runtime with Agent SDK helpers.
 * Inspired by oh-my-opencode, reimagined for Claude Code.
 *
 * Main features:
 * - OMC: Primary orchestrator that delegates to specialized subagents
 * - Parallel execution: Background agents run concurrently
 * - LSP/AST tools: IDE-like capabilities for agents
 * - Context management: Auto-injection from AGENTS.md/CLAUDE.md
 * - Continuation enforcement: Ensures tasks complete before stopping
 * - Magic keywords: Special triggers for enhanced behaviors
 */

import { resolve } from 'node:path';
import { loadConfig, findContextFiles, loadContextFromFiles } from './config/loader.js';
import { getAgentDefinitions, omcSystemPrompt } from './agents/definitions.js';
import { getDefaultMcpServers, toSdkMcpFormat } from './mcp/servers.js';
import { omcToolsServer, getOmcToolNames } from './mcp/omc-tools-server.js';
import { createMagicKeywordProcessor, detectMagicKeywords } from './features/magic-keywords.js';
import { continuationSystemPromptAddition } from './features/continuation-enforcement.js';
import { appendSkininthegamebrosGuidance } from './agents/skininthegamebros-guidance.js';
import {
  createBackgroundTaskManager,
  shouldRunInBackground as shouldRunInBackgroundFn,
  type BackgroundTaskManager,
  type TaskExecutionDecision
} from './features/background-tasks.js';
import type { PluginConfig, SessionState } from './shared/types.js';

export { loadConfig, getAgentDefinitions, omcSystemPrompt };
export { getDefaultMcpServers, toSdkMcpFormat } from './mcp/servers.js';
export { lspTools, astTools, allCustomTools } from './tools/index.js';
export { omcToolsServer, omcToolNames, getOmcToolNames } from './mcp/omc-tools-server.js';
export { createMagicKeywordProcessor, detectMagicKeywords } from './features/magic-keywords.js';
export {
  createBackgroundTaskManager,
  shouldRunInBackground,
  getBackgroundTaskGuidance,
  DEFAULT_MAX_BACKGROUND_TASKS,
  LONG_RUNNING_PATTERNS,
  BLOCKING_PATTERNS,
  type BackgroundTaskManager,
  type TaskExecutionDecision
} from './features/background-tasks.js';
export {
  // Auto-update types
  type VersionMetadata,
  type ReleaseInfo,
  type UpdateCheckResult,
  type UpdateResult,
  // Auto-update constants
  REPO_OWNER,
  REPO_NAME,
  GITHUB_API_URL,
  CLAUDE_CONFIG_DIR,
  VERSION_FILE,
  // Auto-update functions
  getInstalledVersion,
  saveVersionMetadata,
  checkForUpdates,
  performUpdate,
  formatUpdateNotification,
  shouldCheckForUpdates,
  backgroundUpdateCheck,
  compareVersions
} from './features/auto-update.js';
export * from './shared/index.js';

// Lookout pre-flight danger scanning API.
export { LookoutError, resolveBriefArg, scanLookout } from './features/lookout/index.js';
export type {
  LookoutConfidence,
  LookoutFinding,
  LookoutReport,
  LookoutSeverity,
  LookoutVerdict,
  ScanLookoutOptions,
} from './features/lookout/index.js';

// Hooks module exports
export * from './hooks/index.js';


// Team recovery and worker checkpoint public clients.
export {
  recoverDeadWorkerV2,
  readRecoverDeadWorkerV2Outcome,
  readRecoverDeadWorkerV2Result,
  teamPublishTaskRecoveryCheckpoint,
} from './team/index.js';
export type {
  RecoverDeadWorkerV2Options,
  RecoverDeadWorkerV2Error,
  RecoverDeadWorkerV2Result,
  RecoverDeadWorkerV2Success,
  RecoverDeadWorkerV2Failure,
  PublishTaskRecoveryCheckpointInput,
  PublishTaskRecoveryCheckpointResult,
} from './team/index.js';
export type {
  RecoveryDurableOutcome,
  RecoveryOutcomePending,
  RecoveryOutcomeFinal,
} from './team/index.js';
// Features module exports (boulder-state, context-injector)
export {
  // Boulder State
  type BoulderState,
  type PlanProgress,
  type PlanSummary,
  BOULDER_DIR,
  BOULDER_FILE,
  BOULDER_STATE_PATH,
  NOTEPAD_DIR,
  NOTEPAD_BASE_PATH,
  PLANNER_PLANS_DIR,
  PLAN_EXTENSION,
  getBoulderFilePath,
  readBoulderState,
  writeBoulderState,
  appendSessionId,
  clearBoulderState,
  findPlannerPlans,
  getPlanProgress,
  getPlanName,
  createBoulderState,
  getPlanSummaries,
  hasBoulder,
  getActivePlanPath,
  // Context Injector
  ContextCollector,
  contextCollector,
  injectPendingContext,
  injectContextIntoText,
  createContextInjectorHook,
  type ContextSourceType,
  type ContextPriority,
  type ContextEntry,
  type RegisterContextOptions,
  type PendingContext,
  type MessageContext,
  type OutputPart,
  type InjectionStrategy,
  type InjectionResult
} from './features/index.js';
export { searchSessionHistory, parseSinceSpec, type SessionHistoryMatch, type SessionHistorySearchOptions, type SessionHistorySearchReport } from './features/index.js';

// Agent module exports (modular agent system)
export {
  // Types
  type ModelType,
  type AgentCost,
  type AgentCategory,
  type DelegationTrigger,
  type AgentPromptMetadata,
  type AgentConfig,
  type FullAgentConfig,
  type AgentOverrideConfig,
  type AgentOverrides,
  type AgentFactory,
  type AvailableAgent,
  isGptModel,
  isClaudeModel,
  getDefaultModelForCategory,
  // Utilities
  createAgentToolRestrictions,
  mergeAgentConfig,
  buildDelegationTable,
  buildUseAvoidSection,
  createEnvContext,
  getAvailableAgents,
  buildKeyTriggersSection,
  validateAgentConfig,
  deepMerge,
  loadAgentPrompt,
  // Individual agents with metadata (rebranded intuitive names)
  architectAgent,
  ARCHITECT_PROMPT_METADATA,
  exploreAgent,
  EXPLORE_PROMPT_METADATA,
  DOCUMENT_SPECIALIST_PROMPT_METADATA,
  tracerAgent,
  TRACER_PROMPT_METADATA,
  executorAgent,
  EXECUTOR_PROMPT_METADATA,
  designerAgent,
  FRONTEND_ENGINEER_PROMPT_METADATA,
  writerAgent,
  DOCUMENT_WRITER_PROMPT_METADATA,
  criticAgent,
  CRITIC_PROMPT_METADATA,
  analystAgent,
  ANALYST_PROMPT_METADATA,
  plannerAgent,
  PLANNER_PROMPT_METADATA,
} from './agents/index.js';

/** @deprecated Use documentSpecialistAgent instead */
export { documentSpecialistAgent as researcherAgent } from './agents/document-specialist.js';

// Command expansion utilities for SDK integration
export {
  expandCommand,
  expandCommandPrompt,
  getCommand,
  getAllCommands,
  listCommands,
  commandExists,
  expandCommands,
  getCommandsDir,
  type CommandInfo,
  type ExpandedCommand
} from './commands/index.js';

// Installer exports
export {
  install,
  isInstalled,
  getInstallInfo,
  isClaudeInstalled,
  CLAUDE_CONFIG_DIR as INSTALLER_CLAUDE_CONFIG_DIR,
  AGENTS_DIR,
  COMMANDS_DIR,
  VERSION as INSTALLER_VERSION,
  type InstallResult,
  type InstallOptions
} from './installer/index.js';

/**
 * Options for creating a OMC session
 */
export interface OmcOptions {
  /** Custom configuration (merged with loaded config) */
  config?: Partial<PluginConfig>;
  /** Directory for project config, context, and SDK execution (default: process.cwd()) */
  workingDirectory?: string;
  /** Skip loading config files */
  skipConfigLoad?: boolean;
  /** Skip context file injection */
  skipContextInjection?: boolean;
  /** Custom system prompt addition */
  customSystemPrompt?: string;
  /** API key (default: from ANTHROPIC_API_KEY env) */
  apiKey?: string;
}

/**
 * Result of creating a OMC session
 */
export interface OmcSession {
  /** The query options to pass to Claude Agent SDK */
  queryOptions: {
    options: {
      cwd: string;
      systemPrompt: string;
      agents: Record<string, { description: string; prompt: string; tools?: string[]; model?: string }>;
      mcpServers: Record<string, { command: string; args: string[] }>;
      allowedTools: string[];
      permissionMode: string;
    };
  };
  /** Session state */
  state: SessionState;
  /** Loaded configuration */
  config: PluginConfig;
  /** Process a prompt (applies magic keywords) */
  processPrompt: (prompt: string) => string;
  /** Get detected magic keywords in a prompt */
  detectKeywords: (prompt: string) => string[];
  /** Background task manager for controlling async execution */
  backgroundTasks: BackgroundTaskManager;
  /** Check if a command should run in background (convenience method) */
  shouldRunInBackground: (command: string) => TaskExecutionDecision;
}

/**
 * Create a OMC orchestration session
 *
 * Prepare configuration and options needed to run a local Node.js query
 * with the Claude Agent SDK. This helper does not install or drive the
 * interactive Claude Code plugin UI.
 *
 * @example
 * ```typescript
 * import { createOmcSession } from 'oh-my-claudecode';
 * import { query } from '@anthropic-ai/claude-agent-sdk';
 *
 * const session = createOmcSession();
 *
 * // Use with Claude Agent SDK
 * for await (const message of query({
 *   prompt: session.processPrompt("analyze the authentication module"),
 *   ...session.queryOptions
 * })) {
 *   console.log(message);
 * }
 * ```
 */
export function createOmcSession(options?: OmcOptions): OmcSession {
  const workingDirectory = resolve(options?.workingDirectory ?? process.cwd());

  // Load configuration
  const loadedConfig = options?.skipConfigLoad ? {} : loadConfig(workingDirectory);
  const config: PluginConfig = {
    ...loadedConfig,
    ...options?.config
  };

  // Find and load context files
  const contextFiles = findContextFiles(workingDirectory);
  let contextAddition = '';
  if (!options?.skipContextInjection && config.features?.autoContextInjection !== false) {
    if (contextFiles.length > 0) {
      contextAddition = `\n\n## Project Context\n\n${loadContextFromFiles(contextFiles)}`;
    }
  }

  // Build system prompt
  let systemPrompt = appendSkininthegamebrosGuidance(omcSystemPrompt, 'system');

  // Add continuation enforcement
  if (config.features?.continuationEnforcement !== false) {
    systemPrompt += continuationSystemPromptAddition;
  }

  // Add custom system prompt
  if (options?.customSystemPrompt) {
    systemPrompt += `\n\n## Custom Instructions\n\n${options.customSystemPrompt}`;
  }

  // Add context from files
  if (contextAddition) {
    systemPrompt += contextAddition;
  }

  // Get agent definitions
  const agents = getAgentDefinitions({ config });

  // Build MCP servers configuration
  const externalMcpServers = getDefaultMcpServers({
    exaApiKey: config.mcpServers?.exa?.apiKey,
    enableExa: config.mcpServers?.exa?.enabled,
    enableContext7: config.mcpServers?.context7?.enabled
  });

  // Build allowed tools list
  const allowedTools: string[] = [
    'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Task', 'TodoWrite'
  ];

  if (config.permissions?.allowBash !== false) {
    allowedTools.push('Bash');
  }

  if (config.permissions?.allowEdit !== false) {
    allowedTools.push('Edit');
  }

  if (config.permissions?.allowWrite !== false) {
    allowedTools.push('Write');
  }

  // Add MCP tool names
  for (const serverName of Object.keys(externalMcpServers)) {
    allowedTools.push(`mcp__${serverName}__*`);
  }

  // Add OMC custom tools in MCP format (LSP, AST, python_repl)
  const omcTools = getOmcToolNames({
    includeLsp: config.features?.lspTools !== false,
    includeAst: config.features?.astTools !== false,
    includePython: true
  });
  allowedTools.push(...omcTools);

  // Create magic keyword processor
  const processPrompt = createMagicKeywordProcessor(config.magicKeywords);

  // Initialize session state
  const state: SessionState = {
    activeAgents: new Map(),
    backgroundTasks: [],
    contextFiles
  };

  // Create background task manager
  const backgroundTaskManager = createBackgroundTaskManager(state, config);

  return {
    queryOptions: {
      options: {
        cwd: workingDirectory,
        systemPrompt,
        agents,
        mcpServers: {
          ...toSdkMcpFormat(externalMcpServers),
          // Conditionally include OMC tools server (may be null if async init not complete)
          ...(omcToolsServer ? { 't': omcToolsServer as any } : {})
        },
        allowedTools,
        permissionMode: 'acceptEdits'
      }
    },
    state,
    config,
    processPrompt,
    detectKeywords: (prompt: string) => detectMagicKeywords(prompt, config.magicKeywords),
    backgroundTasks: backgroundTaskManager,
    shouldRunInBackground: (command: string) => shouldRunInBackgroundFn(
      command,
      backgroundTaskManager.getRunningCount(),
      backgroundTaskManager.getMaxTasks()
    )
  };
}

/**
 * Create an OMC session with guaranteed tool server initialization.
 * Use this async version when you need custom MCP tool availability (e.g., in CLI commands).
 *
 * For existing synchronous consumers, use the synchronous createOmcSession() instead.
 */
export async function createOmcSessionAsync(options?: OmcOptions): Promise<OmcSession> {
  const workingDirectory = resolve(options?.workingDirectory ?? process.cwd());

  // Load configuration
  const loadedConfig = options?.skipConfigLoad ? {} : loadConfig(workingDirectory);
  const config: PluginConfig = {
    ...loadedConfig,
    ...options?.config
  };

  // Find and load context files
  let contextAddition = '';
  if (!options?.skipContextInjection && config.features?.autoContextInjection !== false) {
    const contextFiles = findContextFiles(workingDirectory);
    if (contextFiles.length > 0) {
      contextAddition = `\n\n## Project Context\n\n${loadContextFromFiles(contextFiles)}`;
    }
  }

  // Build system prompt
  let systemPrompt = appendSkininthegamebrosGuidance(omcSystemPrompt, 'system');

  // Add continuation enforcement
  if (config.features?.continuationEnforcement !== false) {
    systemPrompt += continuationSystemPromptAddition;
  }

  // Add custom system prompt
  if (options?.customSystemPrompt) {
    systemPrompt += `\n\n## Custom Instructions\n\n${options.customSystemPrompt}`;
  }

  // Add context from files
  if (contextAddition) {
    systemPrompt += contextAddition;
  }

  // Get agent definitions
  const agents = getAgentDefinitions({ config });

  // Build MCP servers configuration
  const externalMcpServers = getDefaultMcpServers({
    exaApiKey: config.mcpServers?.exa?.apiKey,
    enableExa: config.mcpServers?.exa?.enabled,
    enableContext7: config.mcpServers?.context7?.enabled
  });

  // Build allowed tools list
  const allowedTools: string[] = [
    'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Task', 'TodoWrite'
  ];

  if (config.permissions?.allowBash !== false) {
    allowedTools.push('Bash');
  }

  if (config.permissions?.allowEdit !== false) {
    allowedTools.push('Edit');
  }

  if (config.permissions?.allowWrite !== false) {
    allowedTools.push('Write');
  }

  // Add MCP tool names
  for (const serverName of Object.keys(externalMcpServers)) {
    allowedTools.push(`mcp__${serverName}__*`);
  }

  // Add OMC custom tools in MCP format (LSP, AST, python_repl)
  const omcTools = getOmcToolNames({
    includeLsp: config.features?.lspTools !== false,
    includeAst: config.features?.astTools !== false,
    includePython: true
  });
  allowedTools.push(...omcTools);

  // Create magic keyword processor
  const processPrompt = createMagicKeywordProcessor(config.magicKeywords);

  // Initialize session state
  const state: SessionState = {
    activeAgents: new Map(),
    backgroundTasks: [],
    contextFiles: findContextFiles(workingDirectory)
  };

  // Create background task manager
  const backgroundTaskManager = createBackgroundTaskManager(state, config);

  // Ensure OMC tools server is initialized before assembling session
  const { getOmcToolsServer } = await import('./mcp/omc-tools-server.js');
  const toolsServer = await getOmcToolsServer();

  return {
    queryOptions: {
      options: {
        cwd: workingDirectory,
        systemPrompt,
        agents,
        mcpServers: {
          ...toSdkMcpFormat(externalMcpServers),
          't': toolsServer as any
        },
        allowedTools,
        permissionMode: 'acceptEdits'
      }
    },
    state,
    config,
    processPrompt,
    detectKeywords: (prompt: string) => detectMagicKeywords(prompt, config.magicKeywords),
    backgroundTasks: backgroundTaskManager,
    shouldRunInBackground: (command: string) => shouldRunInBackgroundFn(
      command,
      backgroundTaskManager.getRunningCount(),
      backgroundTaskManager.getMaxTasks()
    )
  };
}

/**
 * Quick helper to process a prompt with OMC enhancements
 */
export function enhancePrompt(prompt: string, config?: PluginConfig): string {
  const processor = createMagicKeywordProcessor(config?.magicKeywords);
  return processor(prompt);
}

/**
 * Get the system prompt for the orchestrator (for direct use)
 */
export function getOmcSystemPrompt(options?: {
  includeContinuation?: boolean;
  customAddition?: string;
}): string {
  let prompt = appendSkininthegamebrosGuidance(omcSystemPrompt, 'system');

  if (options?.includeContinuation !== false) {
    prompt += continuationSystemPromptAddition;
  }

  if (options?.customAddition) {
    prompt += `\n\n${options.customAddition}`;
  }

  return prompt;
}
