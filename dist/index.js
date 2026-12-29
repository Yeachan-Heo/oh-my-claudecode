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
import { getOmcToolsServerForWorkingDirectory, getPreApprovableOmcToolNames } from './mcp/omc-tools-server.js';
import { createMagicKeywordProcessor, detectMagicKeywords } from './features/magic-keywords.js';
import { continuationSystemPromptAddition } from './features/continuation-enforcement.js';
import { appendSkininthegamebrosGuidance } from './agents/skininthegamebros-guidance.js';
import { createBackgroundTaskManager, shouldRunInBackground as shouldRunInBackgroundFn } from './features/background-tasks.js';
import { getSecurityConfig } from './lib/security-config.js';
export { loadConfig, getAgentDefinitions, omcSystemPrompt };
export { getDefaultMcpServers, toSdkMcpFormat } from './mcp/servers.js';
export { lspTools, astTools, allCustomTools } from './tools/index.js';
export { createOmcToolsServer, omcToolsServer, omcToolNames, getOmcToolNames } from './mcp/omc-tools-server.js';
export { createMagicKeywordProcessor, detectMagicKeywords } from './features/magic-keywords.js';
export { createBackgroundTaskManager, shouldRunInBackground, getBackgroundTaskGuidance, DEFAULT_MAX_BACKGROUND_TASKS, LONG_RUNNING_PATTERNS, BLOCKING_PATTERNS } from './features/background-tasks.js';
export { 
// Auto-update constants
REPO_OWNER, REPO_NAME, GITHUB_API_URL, CLAUDE_CONFIG_DIR, VERSION_FILE, 
// Auto-update functions
getInstalledVersion, saveVersionMetadata, checkForUpdates, performUpdate, formatUpdateNotification, shouldCheckForUpdates, backgroundUpdateCheck, compareVersions } from './features/auto-update.js';
export * from './shared/index.js';
// Lookout pre-flight danger scanning API.
export { LookoutError, resolveBriefArg, scanLookout } from './features/lookout/index.js';
// Hooks module exports
export * from './hooks/index.js';
// Team recovery and worker checkpoint public clients.
export { recoverDeadWorkerV2, readRecoverDeadWorkerV2Outcome, readRecoverDeadWorkerV2Result, teamPublishTaskRecoveryCheckpoint, } from './team/index.js';
// Features module exports (boulder-state, context-injector)
export { BOULDER_DIR, BOULDER_FILE, BOULDER_STATE_PATH, NOTEPAD_DIR, NOTEPAD_BASE_PATH, PLANNER_PLANS_DIR, PLAN_EXTENSION, getBoulderFilePath, readBoulderState, writeBoulderState, appendSessionId, clearBoulderState, findPlannerPlans, getPlanProgress, getPlanName, createBoulderState, getPlanSummaries, hasBoulder, getActivePlanPath, } from './features/boulder-state/index.js';
export { 
// Context Injector
ContextCollector, contextCollector, injectPendingContext, injectContextIntoText, createContextInjectorHook } from './features/context-injector/index.js';
export { searchSessionHistory, parseSinceSpec } from './features/session-history-search/index.js';
// Agent module exports (modular agent system)
export { isGptModel, isClaudeModel, getDefaultModelForCategory, 
// Utilities
createAgentToolRestrictions, mergeAgentConfig, buildDelegationTable, buildUseAvoidSection, createEnvContext, getAvailableAgents, buildKeyTriggersSection, validateAgentConfig, deepMerge, loadAgentPrompt, 
// Individual agents with metadata (rebranded intuitive names)
architectAgent, ARCHITECT_PROMPT_METADATA, exploreAgent, EXPLORE_PROMPT_METADATA, DOCUMENT_SPECIALIST_PROMPT_METADATA, tracerAgent, TRACER_PROMPT_METADATA, executorAgent, EXECUTOR_PROMPT_METADATA, designerAgent, FRONTEND_ENGINEER_PROMPT_METADATA, writerAgent, DOCUMENT_WRITER_PROMPT_METADATA, criticAgent, CRITIC_PROMPT_METADATA, analystAgent, ANALYST_PROMPT_METADATA, plannerAgent, PLANNER_PROMPT_METADATA, } from './agents/index.js';
/** @deprecated Use documentSpecialistAgent instead */
export { documentSpecialistAgent as researcherAgent } from './agents/document-specialist.js';
// Command expansion utilities for SDK integration
export { expandCommand, expandCommandPrompt, getCommand, getAllCommands, listCommands, commandExists, expandCommands, getCommandsDir } from './commands/index.js';
// Installer exports
export { install, isInstalled, getInstallInfo, isClaudeInstalled, CLAUDE_CONFIG_DIR as INSTALLER_CLAUDE_CONFIG_DIR, AGENTS_DIR, COMMANDS_DIR, VERSION as INSTALLER_VERSION } from './installer/index.js';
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
export function createOmcSession(options) {
    const workingDirectory = resolve(options?.workingDirectory ?? process.cwd());
    // Load configuration
    const loadedConfig = options?.skipConfigLoad ? {} : loadConfig(workingDirectory);
    const config = {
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
    // Build MCP servers configuration. disableRemoteMcp takes Exa and Context7 out, and with them their allowedTools entries.
    // The switch is read for this session's directory, so a project's own config can set it too.
    const remoteMcpDisabled = getSecurityConfig(workingDirectory).disableRemoteMcp;
    const externalMcpServers = getDefaultMcpServers({
        exaApiKey: config.mcpServers?.exa?.apiKey,
        enableExa: remoteMcpDisabled ? false : config.mcpServers?.exa?.enabled,
        enableContext7: remoteMcpDisabled ? false : config.mcpServers?.context7?.enabled
    });
    // Build allowed tools list
    const allowedTools = [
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
    // Add OMC custom tools in MCP format (LSP, AST, python_repl). The desktop tools are left out: desktop_act clicks and types,
    // so a session does not pre-approve it, even with OMC_DESKTOP=1. Tools the host must confirm on every call (the external
    // memory forget, memory_feedback) are left out for the same reason.
    const omcTools = getPreApprovableOmcToolNames({
        includeLsp: config.features?.lspTools !== false,
        includeAst: config.features?.astTools !== false,
        includePython: true,
        includeDesktop: false,
    });
    allowedTools.push(...omcTools);
    // Create magic keyword processor
    const processPrompt = createMagicKeywordProcessor(config.magicKeywords);
    // Initialize session state
    const state = {
        activeAgents: new Map(),
        backgroundTasks: [],
        contextFiles
    };
    // Create background task manager
    const backgroundTaskManager = createBackgroundTaskManager(state, config);
    // Every session binds its captured working directory into its tool server, including the default directory, so a
    // later process.chdir() cannot redirect tools such as github_view to another repository.
    const sessionToolsServer = getOmcToolsServerForWorkingDirectory(workingDirectory);
    return {
        queryOptions: {
            options: {
                cwd: workingDirectory,
                systemPrompt,
                agents,
                mcpServers: {
                    ...toSdkMcpFormat(externalMcpServers),
                    't': sessionToolsServer
                },
                allowedTools,
                permissionMode: 'acceptEdits'
            }
        },
        state,
        config,
        processPrompt,
        detectKeywords: (prompt) => detectMagicKeywords(prompt, config.magicKeywords),
        backgroundTasks: backgroundTaskManager,
        shouldRunInBackground: (command) => shouldRunInBackgroundFn(command, backgroundTaskManager.getRunningCount(), backgroundTaskManager.getMaxTasks())
    };
}
/** Promise-based counterpart with the same ready in-process server. */
export async function createOmcSessionAsync(options) {
    return createOmcSession(options);
}
/**
 * Quick helper to process a prompt with OMC enhancements
 */
export function enhancePrompt(prompt, config) {
    const processor = createMagicKeywordProcessor(config?.magicKeywords);
    return processor(prompt);
}
/**
 * Get the system prompt for the orchestrator (for direct use)
 */
export function getOmcSystemPrompt(options) {
    let prompt = appendSkininthegamebrosGuidance(omcSystemPrompt, 'system');
    if (options?.includeContinuation !== false) {
        prompt += continuationSystemPromptAddition;
    }
    if (options?.customAddition) {
        prompt += `\n\n${options.customAddition}`;
    }
    return prompt;
}
