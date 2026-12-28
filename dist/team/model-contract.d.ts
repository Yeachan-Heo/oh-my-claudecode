import type { WorkerLaunchDescriptor } from './types.js';
import type { ExternalModelsDefaults } from '../shared/types.js';
import { type BuiltinAgentType, type CustomProviderName } from './providers.js';
import { type ContainerRuntime } from './container-launch.js';
export type CliAgentType = BuiltinAgentType | CustomProviderName;
export interface CliAgentContract {
    agentType: CliAgentType;
    binary: string;
    installInstructions: string;
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags?: string[]): string[];
    parseOutput(rawOutput: string): string;
    /** Whether this agent supports a prompt/headless mode that bypasses TUI input */
    supportsPromptMode?: boolean;
    /** CLI flag for prompt mode (e.g., '-p' for gemini) */
    promptModeFlag?: string;
}
export interface WorkerLaunchConfig {
    teamName: string;
    workerName: string;
    model?: string;
    reasoningEffort?: string;
    cwd: string;
    /**
     * The leader's project directory. A container launch needs it: it names the container and locates
     * the team state root that the container mounts. Outside a container launch it is unused.
     */
    leaderCwd?: string;
    extraFlags?: string[];
    /**
     * Optional pre-validated absolute CLI binary path.
     * Used by runtime preflight validation to ensure spawns are pinned.
     */
    resolvedBinaryPath?: string;
    /**
     * Optional path the worker writes its structured verdict JSON to
     * (used by the CLI-worker output contract for critic/reviewer stages).
     * Consumed by the worker-completion handler in runtime-v2.
     */
    output_file?: string;
}
/** @deprecated Backward-compat shim for older team API consumers. */
export interface CliBinaryValidation {
    valid: boolean;
    binary: string;
    resolvedPath?: string;
    reason?: string;
}
declare function getTrustedPrefixes(): string[];
declare function isTrustedPrefix(resolvedPath: string): boolean;
/** @deprecated Backward-compat shim; non-interactive shells should generally skip RC files. */
export declare function shouldLoadShellRc(): boolean;
/** Options of resolveCliBinaryPath; the defaults are the checks every other caller relies on. */
export interface CliBinaryOptions {
    /** The characters a name may have. The name goes to `where` or `which` as one argument, never to a shell. */
    namePattern?: RegExp;
    /** Warn when the resolved path is outside the trusted locations. Defaults to true. */
    warnNonStandard?: boolean;
}
/** Resolve a CLI binary on PATH, reject untrusted locations, and cache the result. */
export declare function resolveCliBinaryPath(binary: string, options?: CliBinaryOptions): string;
/** Clear the resolved CLI path cache so the next resolution re-probes PATH. */
export declare function clearResolvedPathCache(): void;
/** @deprecated Backward-compat shim retained for API compatibility. */
export declare function validateCliBinaryPath(binary: string): CliBinaryValidation;
export declare const _testInternals: {
    UNTRUSTED_PATH_PATTERNS: RegExp[];
    getTrustedPrefixes: typeof getTrustedPrefixes;
    isTrustedPrefix: typeof isTrustedPrefix;
};
/**
 * Detect parent launch env for Claude Code API-key auth.
 *
 * Claude Code's `--dangerously-skip-permissions` only bypasses permission
 * prompts. When an API key is present, `--bare` is needed to avoid the
 * interactive OAuth/session login path for team worker panes.
 */
export declare function shouldUseClaudeBareMode(env?: NodeJS.ProcessEnv): boolean;
export declare function getContract(agentType: CliAgentType): CliAgentContract;
/** Return the provider's executable name without applying runtime policy gates. */
export declare function getCliBinaryName(agentType: CliAgentType): string;
export declare function isCliAvailable(agentType: CliAgentType): boolean;
export declare function validateCliAvailable(agentType: CliAgentType): void;
export declare function resolveValidatedBinaryPath(agentType: CliAgentType): string;
export declare function buildLaunchArgs(agentType: CliAgentType, config: WorkerLaunchConfig): string[];
export declare function buildWorkerArgv(agentType: CliAgentType, config: WorkerLaunchConfig): string[];
/**
 * The host file a worker pane runs and attests: the container runtime when workers run in containers (the pane executes
 * it and the provider runs inside the image), otherwise the provider binary.
 */
export declare function hostLaunchBinary(providerBinary: string, env?: NodeJS.ProcessEnv): string;
export declare function validateWorkerLaunchDescriptor(value: unknown): WorkerLaunchDescriptor;
/** Host binary of a container runtime; a container launch pins this path. */
export declare function resolveContainerRuntimeBinary(runtime: ContainerRuntime): string;
/**
 * Removes a worker's container by its deterministic name. Stopping the pane only stops the runtime
 * client, so every teardown path calls this. A container that is already gone counts as removed.
 * The descriptor is read from the team state root, which a worker container can write: it only
 * says whether docker or podman ran the worker, and the host resolves that program itself.
 */
export declare function removeWorkerContainer(descriptor: WorkerLaunchDescriptor, teamName: string, workerName: string, leaderCwd: string): void;
/**
 * Launch descriptor for a worker. With OMC_TEAM_EXECUTION_BACKEND set to docker or podman the
 * descriptor runs the provider in a container; otherwise it pins the host provider binary.
 */
export declare function buildValidatedWorkerLaunchDescriptor(agentType: CliAgentType, config: WorkerLaunchConfig, appendedArgs?: readonly string[], env?: NodeJS.ProcessEnv): WorkerLaunchDescriptor;
export declare function buildWorkerCommand(agentType: CliAgentType, config: WorkerLaunchConfig): string;
export declare function withPrFlowEnv(env: NodeJS.ProcessEnv, prFlowBaseBranch: string | undefined): NodeJS.ProcessEnv;
export declare function getWorkerEnv(teamName: string, workerName: string, agentType: CliAgentType, env?: NodeJS.ProcessEnv, role?: string): Record<string, string>;
export declare function parseCliOutput(agentType: CliAgentType, rawOutput: string): string;
/**
 * Check if an agent type supports prompt/headless mode (bypasses TUI).
 */
export declare function isPromptModeAgent(agentType: CliAgentType): boolean;
/**
 * Resolve the active model for Claude team workers on Bedrock/Vertex.
 *
 * When running on a non-standard provider (Bedrock, Vertex), workers need
 * the provider-specific model ID passed explicitly via --model. Without it,
 * Claude Code falls back to its built-in default (claude-sonnet-5) which
 * is invalid on these providers.
 *
 * Resolution order:
 *   1. ANTHROPIC_MODEL / CLAUDE_MODEL env vars (user's explicit setting)
 *   2. Provider tier-specific env vars (CLAUDE_CODE_BEDROCK_SONNET_MODEL, etc.)
 *   3. undefined — let Claude Code handle its own default
 *
 * Returns undefined when not on Bedrock/Vertex (standard Anthropic API
 * handles bare aliases fine).
 */
export declare function resolveClaudeWorkerModel(env?: NodeJS.ProcessEnv): string | undefined;
/**
 * Resolve the default model for any team worker provider from the process
 * environment. Explicit routing/configured models are applied by callers
 * before this fallback; this helper only owns provider-specific env precedence.
 */
export declare function resolveDefaultWorkerModel(agentType: CliAgentType, env?: NodeJS.ProcessEnv, defaults?: ExternalModelsDefaults): string | undefined;
/** Keep persisted provider defaults to trimmed, non-sensitive model names. */
export declare function normalizeExternalModelsDefaults(defaults?: ExternalModelsDefaults): ExternalModelsDefaults | undefined;
/** Capture the effective provider defaults at team creation for env-removal parity. */
export declare function resolveExternalModelsDefaults(defaults?: ExternalModelsDefaults, env?: NodeJS.ProcessEnv): ExternalModelsDefaults;
/**
 * Get the extra CLI args needed to pass an instruction in prompt mode.
 * Returns empty array if the agent does not support prompt mode.
 */
/**
 * Whether a CLI agent's headless/prompt mode is supported on the given platform.
 * Antigravity (`agy`) `-p`/`--print` takes the prompt as an argv value and cannot
 * read it from stdin. The upstream bug (google-antigravity/antigravity-cli#76) was
 * fixed in agy 1.0.15/1.1.1, enabling headless mode on Windows as of agy 1.3.0+.
 * The team path spawns agy without a shell to avoid cmd.exe parsing issues.
 */
export declare function isHeadlessSupportedOnPlatform(agentType: CliAgentType, _platform?: NodeJS.Platform): boolean;
/** Throw a clear, actionable error if the agent's headless mode is unsupported here. */
export declare function assertHeadlessSupported(agentType: CliAgentType): void;
export declare function getPromptModeArgs(agentType: CliAgentType, instruction: string): string[];
export {};
