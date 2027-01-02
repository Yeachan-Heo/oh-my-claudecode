import { spawnSync } from 'child_process';
import { existsSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep, win32 as win32Path } from 'path';
import { validateTeamName } from './team-name.js';
import { normalizeToCcAlias } from '../features/delegation-enforcer.js';
import { BUILTIN_EXTERNAL_MODEL_DEFAULTS, isBedrock, isVertexAI, isProviderSpecificModelId } from '../config/models.js';
import { REASONING_EFFORT_BY_PROVIDER } from '../config/loader.js';
import { isAllowedLoopbackProxyUrl } from '../utils/ssrf-guard.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { CHAT_SWITCHES, leadAlertSettings } from '../../scripts/lib/worker-alert-env.cjs';
import { isWorkerBinaryAttestation } from './binary-attestation.js';
import { isDefaultClaudeConfigDirPath } from '../installer/mcp-registry.js';
import {
  WORKER_LAUNCH_ENV_NAME_PATTERN,
  WORKER_LAUNCH_ENV_VALUE_MAX_LENGTH,
  type WorkerLaunchDescriptor,
} from './types.js';
import type { ExternalModelsDefaults } from '../shared/types.js';
import { isBuiltinAgentType, type BuiltinAgentType, type CustomProviderName } from './providers.js';
import { extractOpenhandsAnswer } from '../../scripts/lib/provider-args.mjs';
import { NO_PROMPT_PAIRS, noPromptDefaults } from '../../scripts/lib/non-interactive-env.mjs';
import { stableAgentPath } from '../../scripts/lib/ssh-agent-link.mjs';
import { customProviderFingerprint, getCustomProviderContract } from './custom-providers.js';
import { parseCodexJsonlOutput } from './cli-output-parsers.js';
import {
  buildContainerRemoveArgv,
  buildContainerRunArgv,
  containerNameFor,
  containerNoPromptEnv,
  containerRuntimeOfBinary,
  containerRuntimeOfDescriptor,
  readContainerTeamConfig,
  resolveExecutionBackend,
  type ContainerRuntime,
} from './container-launch.js';
import { teamStateRoot } from './state-paths.js';
import { recordContainerLaunch } from './container-launch-record.js';
import { findWorkspaceRoot, WORKSPACE_MARKER } from '../lib/worktree-paths.js';
import { findWindowsCommand } from '../../scripts/lib/windows-shim.mjs';
import type { CliHome } from '../shared/types.js';
import { isReadOnlyRole, isReadRoleGuarded, resolveWorkerPermission, type WorkerPermission } from './worker-permissions.js';
import { loadAcpConfig } from '../acp/config.js';
import { AcpError } from '../acp/jsonrpc.js';
import type { AcpWorkerProvider } from './acp-worker.js';
import { resolveRuntimeCliPath } from './runtime-owner-client.js';
import { REMOTE_ATTACH_ARGS } from './remote-protocol.js';

export type CliAgentType = BuiltinAgentType | CustomProviderName;

/** Flags that widen a worker's permissions. A profile launch drops them from the caller's extra flags. */
const PERMISSION_WIDENING_FLAGS: ReadonlySet<string> = new Set([
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--allow-dangerously-skip-permissions',
  '--yolo',
  '--full-auto',
]);

/** Options that set the permission mode, sandbox or approval policy. A profile owns them, so its launch drops them with their value. */
const PERMISSION_VALUE_FLAGS: ReadonlySet<string> = new Set(['--permission-mode', '-s', '--sandbox', '-a', '--ask-for-approval']);

const PERMISSION_VALUE_FLAG_INLINE = /^--(?:permission-mode|sandbox|ask-for-approval)=/;

/** Claude options that take a list of values, so the next positional argument would be read as one more value. */
const CLAUDE_VARIADIC_OPTIONS: ReadonlySet<string> = new Set([
  '--allowedTools',
  '--allowed-tools',
  '--add-dir',
  '--disallowedTools',
  '--disallowed-tools',
  '--mcp-config',
  '--betas',
  '--file',
]);

function withoutWideningFlags(extraFlags: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < extraFlags.length; i++) {
    const flag = extraFlags[i]!;
    if (PERMISSION_WIDENING_FLAGS.has(flag) || PERMISSION_VALUE_FLAG_INLINE.test(flag)) continue;
    if (PERMISSION_VALUE_FLAGS.has(flag)) {
      i++;
      continue;
    }
    kept.push(flag);
  }
  return kept;
}

export interface CliAgentContract {
  agentType: CliAgentType;
  binary: string;
  installInstructions: string;
  buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags?: string[], permission?: WorkerPermission, sandbox?: WorkerSandboxMode): string[];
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
  /** The worker's assignment role (an agent name) for its permission profile. */
  role?: string;
  /** Team state root; a guarded worker may write its state there. */
  stateRoot?: string;
  /** CLI account of the worker; its CLI home holds the Codex policy a probe reads and the MCP servers a read role switches off. */
  cliHome?: CliHome;
  /** The OMC_SANDBOX_MODE value the user set for this launch: read-only or workspace-write. */
  sandboxMode?: string;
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

const resolvedPathCache = new Map<string, string>();

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function windowsPathExtensions(): Set<string> {
  return new Set(
    (process.env.PATHEXT ?? DEFAULT_PATHEXT)
      .split(';')
      .map(extension => extension.trim().toLowerCase())
      .filter(Boolean),
  );
}

const UNTRUSTED_PATH_PATTERNS: RegExp[] = [
  /^\/tmp(\/|$)/,
  /^\/var\/tmp(\/|$)/,
  /^\/private\/tmp(\/|$)/,
  /^\/private\/var\/tmp(\/|$)/,
  /^\/dev\/shm(\/|$)/,
];

/** True when the binary, or the file it links to, sits in an untrusted directory. */
function isUntrustedBinaryLocation(binaryPath: string): boolean {
  let realPath = binaryPath;
  try {
    realPath = realpathSync(binaryPath);
  } catch {
    // Not on disk (fixture or Windows path): judge the given path alone.
  }
  return [binaryPath, realPath].some(candidate => UNTRUSTED_PATH_PATTERNS.some(pattern => pattern.test(candidate)));
}

/**
 * Opt-in (OMC_WORKER_DESCRIPTOR_TRUST_CHECK=1): refuse a persisted launch descriptor, and a resolved worker
 * binary passed to buildWorkerArgv, whose binary sits in an untrusted location. Off by default, so such a
 * descriptor resumes with the binary it names.
 */
function isWorkerDescriptorTrustCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_WORKER_DESCRIPTOR_TRUST_CHECK === '1';
}

function getTrustedPrefixes(): string[] {
  const trusted = [
    '/usr/local/bin',
    '/usr/bin',
    '/opt/homebrew/',
  ];

  const home = process.env.HOME;
  if (home) {
    trusted.push(`${home}/.local/bin`);
    trusted.push(`${home}/.nvm/`);
    trusted.push(`${home}/.cargo/bin`);
    trusted.push(`${home}/.grok/bin`);
  }

  const custom = (process.env.OMC_TRUSTED_CLI_DIRS ?? '')
    .split(':')
    .map(part => part.trim())
    .filter(Boolean)
    .filter(part => isAbsolute(part));

  trusted.push(...custom);
  return trusted;
}

function isTrustedPrefix(resolvedPath: string): boolean {
  const normalized = normalize(resolvedPath);
  return getTrustedPrefixes().some(prefix => {
    // `normalize` strips trailing separators, so a plain `startsWith` would treat
    // a sibling whose name merely begins with the prefix as trusted — e.g.
    // `/usr/bin` would match `/usr/bin-malicious/grok`, and `~/.local/bin` would
    // match `~/.local/bin-evil/x`. Enforce a directory boundary: the resolved
    // path must be the trusted dir itself or a true descendant (prefix + sep).
    const p = normalize(prefix);
    if (normalized === p) return true;
    const withSep = p.endsWith(sep) ? p : p + sep;
    return normalized.startsWith(withSep);
  });
}

function assertBinaryName(binary: string, namePattern: RegExp): void {
  if (!namePattern.test(binary)) {
    throw new Error(`Invalid CLI binary name: ${binary}`);
  }
}

/** @deprecated Backward-compat shim; non-interactive shells should generally skip RC files. */
export function shouldLoadShellRc(): boolean {
  return false;
}

/** Options of resolveCliBinaryPath; the defaults are the checks every other caller relies on. */
export interface CliBinaryOptions {
  /** The characters a name may have. The name goes to `where` or `which` as one argument, never to a shell. */
  namePattern?: RegExp;
  /** Warn when the resolved path is outside the trusted locations. Defaults to true. */
  warnNonStandard?: boolean;
}

const DEFAULT_BINARY_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * The candidate lines of a where or which run. On Windows, where.exe writes in the console code page, so a letter outside it reads
 * back as U+FFFD or as `?`: an absolute candidate that is not on disk is dropped. When none is left, the PATH search finds the file;
 * empty when that search finds nothing either.
 */
function finderCandidates(binary: string, stdout: string): string[] {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (process.platform !== 'win32' || lines.length === 0) return lines;
  // A relative line stays, so the caller still rejects it as a relative path.
  const onDisk = lines.filter(line => !win32Path.isAbsolute(line) || existsSync(line));
  if (onDisk.length > 0) return onDisk;
  const found = findWindowsCommand(binary);
  return found ? [found] : [];
}

/** Resolve a CLI binary on PATH, reject untrusted locations, and cache the result. */
export function resolveCliBinaryPath(binary: string, options: CliBinaryOptions = {}): string {
  assertBinaryName(binary, options.namePattern ?? DEFAULT_BINARY_NAME);
  const cached = resolvedPathCache.get(binary);
  if (cached) return cached;

  const finder = process.platform === 'win32' ? 'where' : 'which';
  // On Windows, use $PATH: prefix to exclude cwd from search (security: #4728)
  const searchTarget = process.platform === 'win32' ? `$PATH:${binary}` : binary;
  const result = spawnSync(finder, [searchTarget], {
    timeout: 5000,
    env: process.env,
  });

  if (result.status !== 0) {
    throw new Error(`CLI binary '${binary}' not found in PATH`);
  }

  const candidates = finderCandidates(binary, result.stdout?.toString() ?? '');
  if (candidates.length === 0) {
    throw new Error(`CLI binary '${binary}' not found in PATH`);
  }

  // `where` lists an npm bin's extensionless POSIX shim before its .cmd shim;
  // only a PATHEXT candidate is launchable on Windows (see cli-detection.ts).
  const windows = process.platform === 'win32';
  const selected = windows
    ? candidates.find(candidate => windowsPathExtensions().has(win32Path.extname(candidate).toLowerCase())) ?? candidates[0]
    : candidates[0];
  const resolvedPath = windows ? win32Path.normalize(selected) : normalize(selected);
  if (!(windows ? win32Path.isAbsolute(resolvedPath) : isAbsolute(resolvedPath))) {
    throw new Error(`Resolved CLI binary '${binary}' to relative path`);
  }

  if (isUntrustedBinaryLocation(resolvedPath)) {
    throw new Error(`Resolved CLI binary '${binary}' to untrusted location: ${resolvedPath}`);
  }

  if ((options.warnNonStandard ?? true) && !isTrustedPrefix(resolvedPath)) {
    console.warn(`[omc:cli-security] CLI binary '${binary}' resolved to non-standard path: ${resolvedPath}`);
  }

  resolvedPathCache.set(binary, resolvedPath);
  return resolvedPath;
}

/** Clear the resolved CLI path cache so the next resolution re-probes PATH. */
export function clearResolvedPathCache(): void {
  resolvedPathCache.clear();
}

/** @deprecated Backward-compat shim retained for API compatibility. */
export function validateCliBinaryPath(binary: string): CliBinaryValidation {
  try {
    const resolvedPath = resolveCliBinaryPath(binary);
    return { valid: true, binary, resolvedPath };
  } catch (error) {
    return {
      valid: false,
      binary,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export const _testInternals = {
  UNTRUSTED_PATH_PATTERNS,
  getTrustedPrefixes,
  isTrustedPrefix,
  contracts: (): Record<BuiltinAgentType, CliAgentContract> => CONTRACTS,
};

/**
 * The model name Claude Code receives. Provider-specific model IDs (Bedrock, Vertex) must be passed as-is.
 * Normalizing them to aliases like "sonnet" causes Claude Code to expand them to Anthropic API names
 * (claude-sonnet-5) which are invalid on these providers. (issue #1695)
 */
function claudeModelArg(model: string): string {
  return isProviderSpecificModelId(model) ? model : normalizeToCcAlias(model);
}

const CONTRACTS: Record<BuiltinAgentType, CliAgentContract> = {
  claude: {
    agentType: 'claude',
    binary: 'claude',
    installInstructions: 'Install Claude CLI: https://claude.ai/download',
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = [], permission?: WorkerPermission): string[] {
      const profile = permission && permission.mode !== 'bypass' ? permission : undefined;
      const args = profile ? [...profile.flags] : ['--dangerously-skip-permissions'];
      if (model) {
        args.push('--model', claudeModelArg(model));
      }
      if (reasoningEffort) {
        args.push('--effort', reasoningEffort);
      }
      return [...args, ...(profile ? withoutWideningFlags(extraFlags) : extraFlags)];
    },
    parseOutput(rawOutput: string): string {
      return rawOutput.trim();
    },
  },
  codex: {
    agentType: 'codex',
    binary: 'codex',
    installInstructions: 'Install Codex CLI: npm install -g @openai/codex',
    // Team workers must be persistent interactive panes. Do not use `codex exec`
    // or positional prompt mode here; runtime dispatch writes inbox.md and nudges
    // the live Codex TUI with `codex` as the worker process.
    supportsPromptMode: false,
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = [], permission?: WorkerPermission, sandbox?: WorkerSandboxMode): string[] {
      const profile = permission && permission.mode !== 'bypass' ? permission : undefined;
      // OMC_SANDBOX_MODE (workspace-write here) is enforced by Codex's own sandbox with approvals never asked, so an unattended pane
      // cannot stall on a prompt. The guarded profile already sets that sandbox and keeps its read-role restrictions.
      const args = sandbox && profile?.mode !== 'profile'
        ? ['--sandbox', sandbox, '--ask-for-approval', 'never']
        : profile ? [...profile.flags] : ['--dangerously-bypass-approvals-and-sandbox'];
      // The update screen takes the first Enter as "Update now", which installs and exits.
      args.push('-c', 'check_for_update_on_startup=false');
      if (model) args.push('--model', model);
      if (reasoningEffort) {
        args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      }
      return [...args, ...(profile ? withoutWideningFlags(extraFlags) : extraFlags)];
    },
    // Codex outputs JSONL — extract the last assistant message
    parseOutput: parseCodexJsonlOutput,
  },
  gemini: {
    agentType: 'gemini',
    binary: 'gemini',
    installInstructions: 'Install Gemini CLI: npm install -g @google/gemini-cli',
    supportsPromptMode: true,
    promptModeFlag: '-p',
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = []): string[] {
      const args = ['--approval-mode', 'yolo'];
      if (model) args.push('--model', model);
      return [...args, ...extraFlags];
    },
    parseOutput(rawOutput: string): string {
      return rawOutput.trim();
    },
  },
  grok: {
    agentType: 'grok',
    binary: 'grok',
    installInstructions: 'Install Grok Build: https://build.grok.com',
    supportsPromptMode: true,
    promptModeFlag: '-p',
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = []): string[] {
      const args = ['--always-approve'];
      if (model) args.push('--model', model);
      if (reasoningEffort) {
        args.push('--reasoning-effort', reasoningEffort);
      }
      return [...args, ...extraFlags];
    },
    parseOutput(rawOutput: string): string {
      return rawOutput.trim();
    },
  },
  antigravity: {
    agentType: 'antigravity',
    binary: 'agy',
    installInstructions: 'Install the Antigravity CLI (agy) per the official instructions at https://antigravity.google, then verify with `agy --version`.',
    supportsPromptMode: true,
    promptModeFlag: '-p',
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = []): string[] {
      // agy's `-p`/`--print` is appended by getPromptModeArgs as `-p <instruction>`,
      // where the prompt is the VALUE of `-p` (not a boolean). All other flags
      // MUST precede that `-p`, so buildLaunchArgs returns only the leading flags
      // (like grok). --dangerously-skip-permissions suppresses approval prompts,
      // so no trust-confirm send-keys is needed (unlike gemini). Verified agy 1.0.10.
      const args = ['--dangerously-skip-permissions'];
      if (model) args.push('--model', model);
      if (reasoningEffort) {
        args.push('--effort', reasoningEffort);
      }
      return [...args, ...extraFlags];
    },
    parseOutput(rawOutput: string): string {
      return rawOutput.trim();
    },
  },
  cursor: {
    agentType: 'cursor',
    binary: 'cursor-agent',
    installInstructions: 'Install Cursor Agent CLI: see https://docs.cursor.com/cli',
    // Team workers must be persistent interactive panes, so the one-shot
    // `-p/--print` path is deliberately unused here (same stance as codex).
    supportsPromptMode: false,
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = []): string[] {
      // `--force` suppresses per-command approval prompts and `--trust` accepts
      // the workspace, which together are cursor-agent's equivalent of the
      // approval bypass every other provider already passes. Without them a
      // worker pane opened on a directory cursor has not seen before stops at
      // "Workspace Trust Required" and exits; team worktrees are freshly
      // created per worker, so they always hit that path. `omc ask cursor`
      // already launches with `--force --trust` for the same reason.
      const args = ['--force', '--trust'];
      const extra = extraFlags.filter(flag => !['--force', '-f', '--yolo', '--trust'].includes(flag));
      // `--model <id>` is a documented global option; ids come from
      // `cursor-agent --list-models` (e.g. cursor-grok-4.6-high, composer-2.5).
      if (model) args.push('--model', model);
      return [...args, ...extra];
    },
    parseOutput(rawOutput: string): string {
      return rawOutput.trim();
    },
  },
  // Hermes docs (MIT) describe opencode as a TUI with its own model config; the TUI stays up, so it is a persistent pane.
  opencode: {
    agentType: 'opencode',
    binary: 'opencode',
    installInstructions: 'Install the opencode CLI, configure its model, and set its permission rules in its own config (the launch passes no permission flag); then verify with `opencode --version`.',
    supportsPromptMode: false,
    buildLaunchArgs(model?: string, _reasoningEffort?: string, extraFlags: string[] = []): string[] {
      return [...(model ? ['--model', model] : []), ...extraFlags];
    },
    parseOutput(rawOutput: string): string {
      return rawOutput.trim();
    },
  },
  // blackbox is interactive; --yolo approves its actions, as it does for the other providers.
  blackbox: {
    agentType: 'blackbox',
    binary: 'blackbox',
    installInstructions: 'Install the Blackbox CLI with `npm install -g @blackbox_ai/blackbox-cli`, run `blackbox configure`, then verify with `blackbox --version`.',
    supportsPromptMode: false,
    buildLaunchArgs(model?: string, _reasoningEffort?: string, extraFlags: string[] = []): string[] {
      refuseModelOption('blackbox', model);
      return ['--yolo', ...extraFlags];
    },
    parseOutput(rawOutput: string): string {
      return rawOutput.trim();
    },
  },
  // openhands runs one task per `-t` call; its JSON stream ends with a FinishAction whose message is the answer.
  openhands: {
    agentType: 'openhands',
    binary: 'openhands',
    installInstructions: 'Install OpenHands with `uv tool install openhands --python 3.12`, configure it with `openhands` (it writes agent_settings.json under ~/.openhands, or under OPENHANDS_PERSISTENCE_DIR when set), then verify with `openhands --version`.',
    supportsPromptMode: true,
    promptModeFlag: '-t',
    buildLaunchArgs(model?: string, _reasoningEffort?: string, extraFlags: string[] = []): string[] {
      refuseModelOption('openhands', model);
      return ['--headless', '--json', '--exit-without-confirmation', ...extraFlags];
    },
    parseOutput(rawOutput: string): string {
      return extractOpenhandsAnswer(rawOutput) ?? rawOutput.trim();
    },
  },
};

/** Contract of a built-in provider or of a registered custom provider; undefined for any other name. */
function contractFor(agentType: CliAgentType): CliAgentContract | undefined {
  return isBuiltinAgentType(agentType) ? CONTRACTS[agentType] : getCustomProviderContract(agentType);
}

export function getContract(agentType: CliAgentType): CliAgentContract {
  const contract = contractFor(agentType);
  if (!contract) {
    throw new Error(`Unknown agent type: ${agentType}. Supported: ${Object.keys(CONTRACTS).join(', ')}`);
  }
  if (agentType !== 'claude' && isExternalLLMDisabled()) {
    throw new Error(
      `External LLM provider "${agentType}" is blocked by security policy (disableExternalLLM). ` +
      `Only Claude workers are allowed in the current security configuration.`
    );
  }
  return contract;
}

/** Return the provider's executable name without applying runtime policy gates. */
export function getCliBinaryName(agentType: CliAgentType): string {
  const contract = contractFor(agentType);
  if (!contract) {
    throw new Error(`Unknown agent type: ${agentType}`);
  }
  return contract.binary;
}

function validateBinaryRef(binary: string): void {
  if (isAbsolute(binary)) return;
  if (/^[A-Za-z0-9._-]+$/.test(binary)) return;
  throw new Error(`Unsafe CLI binary reference: ${binary}`);
}

function resolveBinaryPath(binary: string): string {
  validateBinaryRef(binary);
  if (isAbsolute(binary)) return binary;

  let resolvedPath: string | undefined;
  try {
    const resolver = process.platform === 'win32' ? 'where' : 'which';
    // On Windows, use $PATH: prefix to exclude cwd from search (security: #4728)
    const searchTarget = process.platform === 'win32' ? `$PATH:${binary}` : binary;
    const result = spawnSync(resolver, [searchTarget], { timeout: 5000, encoding: 'utf8' });
    if (result.status !== 0) return binary;

    const lines = finderCandidates(binary, result.stdout ?? '');

    // Same selection as resolveCliBinaryPath: on win32 `where` lists the extensionless npm shim first.
    const firstPath = process.platform === 'win32'
      ? lines.find(line => windowsPathExtensions().has(win32Path.extname(line).toLowerCase())) ?? lines[0]
      : lines[0];
    const isResolvedAbsolute = !!firstPath && (isAbsolute(firstPath) || win32Path.isAbsolute(firstPath));
    resolvedPath = isResolvedAbsolute ? firstPath : undefined;
  } catch {
    return binary;
  }

  if (!resolvedPath) return binary;
  if (isUntrustedBinaryLocation(resolvedPath)) {
    throw new Error(`Resolved CLI binary '${binary}' to untrusted location: ${resolvedPath}`);
  }
  return resolvedPath;
}

export function isCliAvailable(agentType: CliAgentType): boolean {
  const contract = getContract(agentType);
  try {
    const resolvedBinary = resolveBinaryPath(contract.binary);
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedBinary)) {
      const comspec = process.env.COMSPEC || 'cmd.exe';
      const result = spawnSync(comspec, ['/d', '/s', '/c', `"${resolvedBinary}" --version`], { timeout: 5000 });
      return result.status === 0;
    }

    const result = spawnSync(resolvedBinary, ['--version'], {
      timeout: 5000,
      shell: process.platform === 'win32',
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

export function validateCliAvailable(agentType: CliAgentType): void {
  // Platform support first: a clear "unsupported on this OS" error is more useful
  // than a binary-not-found message when the binary exists but headless mode is
  // unsupported here (e.g. antigravity on Windows).
  assertHeadlessSupported(agentType);
  if (!isCliAvailable(agentType)) {
    const contract = getContract(agentType);
    throw new Error(
      `CLI agent '${agentType}' not found. ${contract.installInstructions}`
    );
  }
  if (agentType === 'openhands') assertOpenhandsSettings();
}

/**
 * OPENHANDS_PERSISTENCE_DIR resolved against the leader's cwd. The preflight and the worker both take this path: the worker may
 * start elsewhere, and its launch environment carries no other copy of a relative value.
 */
function openhandsPersistenceDir(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.OPENHANDS_PERSISTENCE_DIR?.trim();
  return value ? resolve(value) : undefined;
}

/** The settings file OpenHands CLI reads its model and key from: the persistence directory when set, else ~/.openhands. */
function openhandsSettingsPath(): string {
  return join(openhandsPersistenceDir(process.env) ?? join(homedir(), '.openhands'), 'agent_settings.json');
}

/**
 * Workers receive no LLM_* variables (the launch allow-list does not carry them), so openhands must find its
 * model in its own settings file. Without the file it waits for input.
 */
function assertOpenhandsSettings(): void {
  const settings = openhandsSettingsPath();
  if (!existsSync(settings)) {
    throw new Error(
      `CLI agent 'openhands' needs ${settings} (its model and key); workers do not receive LLM_MODEL. ` +
      `Create the file with openhands, then start the team again.`,
    );
  }
}

/** blackbox and openhands take no model option from OMC; a configured model is refused, never dropped. */
function refuseModelOption(agentType: 'blackbox' | 'openhands', model: string | undefined): void {
  if (!model) return;
  throw new Error(
    `CLI agent '${agentType}' takes no model option from OMC; its CLI picks the model from its own configuration. Remove the model.`,
  );
}

export function resolveValidatedBinaryPath(agentType: CliAgentType): string {
  const contract = getContract(agentType);
  // Scale-up and the fresh-launch preflight reach openhands here, not through validateCliAvailable.
  // The settings check runs first: it needs no PATH probe, and a binary in a temp dir is refused by the trust check below.
  if (agentType === 'openhands') assertOpenhandsSettings();
  return resolveCliBinaryPath(contract.binary);
}

/**
 * The sandbox a worker runs under when OMC_SANDBOX_MODE asks for one. Only workspace-write is launchable:
 * read-only is refused because a team worker must write its verdict and task state.
 */
export type WorkerSandboxMode = 'workspace-write';

const WORKER_SANDBOX_MODES: readonly string[] = ['read-only', 'workspace-write'];

// Only Codex's CLI can enforce a sandbox. Gemini has no sandbox flag and Claude is not sandboxed here, so every
// other provider refuses to start when OMC_SANDBOX_MODE is set.
const SANDBOX_ENFORCING_PROVIDERS: ReadonlySet<string> = new Set(['codex']);

/**
 * Resolves the sandbox a worker runs under from OMC_SANDBOX_MODE alone. The role does not change it: a reviewer
 * keeps the launch arguments it always had. Without OMC_SANDBOX_MODE, no restriction is requested.
 */
export function resolveWorkerSandboxMode(config: Pick<WorkerLaunchConfig, 'sandboxMode'>): WorkerSandboxMode | undefined {
  const requested = config.sandboxMode?.trim() || undefined;
  if (requested === undefined) return undefined;
  if (!WORKER_SANDBOX_MODES.includes(requested)) {
    throw new Error(`OMC_SANDBOX_MODE '${requested}' is not supported; use read-only or workspace-write.`);
  }
  if (requested === 'read-only') {
    throw new Error('OMC_SANDBOX_MODE=read-only would stop this worker writing its verdict and task state; use workspace-write.');
  }
  return 'workspace-write';
}

/**
 * Refuses a Codex worker that would run in a worktree under a sandbox while a flow needs the worker's own git writes:
 * the PR flow (the worker pushes and opens its pull request) and the stacked base (the worker commits when it finishes).
 * The sandbox denies those writes, so the work would stay uncommitted. Auto-merge alone is fine: the leader commits the
 * worker's leftovers.
 */
export function assertSandboxAllowsWorktreeFlow(input: {
  agentType: CliAgentType;
  sandboxMode: string | undefined;
  hasWorktree: boolean;
  prFlow: boolean;
  stackBase: boolean;
}): void {
  if (input.agentType !== 'codex' || !input.sandboxMode?.trim() || !input.hasWorktree) return;
  const flows: string[] = [];
  if (input.prFlow) flows.push('OMC_TEAM_PR_FLOW=1');
  if (input.stackBase) flows.push('OMC_TEAM_STACK_BASE=1');
  if (flows.length === 0) return;
  throw new Error(
    `OMC_SANDBOX_MODE=${input.sandboxMode.trim()} cannot run a worktree worker under ${flows.join(' and ')}: ` +
      'the sandbox denies the worker the git writes that flow needs (commit, push, pull request), so its work would stay uncommitted. ' +
      `Unset OMC_SANDBOX_MODE, or unset ${flows.join(' and ')}; auto-merge alone is allowed.`,
  );
}

/** Whether `path` is `dir` or lies under it, compared by real path so a symlinked root such as macOS /var matches. */
function isInsideDir(path: string, dir: string): boolean {
  const target = realpathOfNearestAncestor(path);
  const base = realpathOfNearestAncestor(dir);
  return target === base || target.startsWith(base + sep);
}

/** `path` with its longest existing ancestor resolved to a real path and the missing remainder appended. */
function realpathOfNearestAncestor(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  const missing: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...missing);
}

/**
 * The team state root, granted with --add-dir when it lies outside the workspace-write cwd. No git directory is
 * granted: a write under the common git dir (objects, refs, hooks, config) would let the worker run code under the
 * leader's git, so the worker cannot commit and the leader takes its changes.
 */
function sandboxWritableDirFlags(config: WorkerLaunchConfig): string[] {
  const stateRoot = teamStateRoot(config.leaderCwd ?? config.cwd, config.teamName);
  return isInsideDir(stateRoot, config.cwd) ? [] : ['--add-dir', stateRoot];
}

export function buildLaunchArgs(agentType: CliAgentType, config: WorkerLaunchConfig): string[] {
  const sandbox = resolveWorkerSandboxMode(config);
  if (sandbox && !SANDBOX_ENFORCING_PROVIDERS.has(agentType)) {
    throw new Error(`${agentType} cannot enforce OMC_SANDBOX_MODE=${sandbox}; refusing to start this worker.`);
  }
  const extraFlags = sandbox === undefined ? config.extraFlags : [...sandboxWritableDirFlags(config), ...(config.extraFlags ?? [])];
  const permission = resolveWorkerPermission({
    agentType,
    role: config.role,
    workerName: config.workerName,
    cwd: config.cwd,
    stateRoot: config.stateRoot,
    outputFile: config.output_file,
    cliHome: config.cliHome,
  });
  return getContract(agentType).buildLaunchArgs(config.model, config.reasoningEffort, extraFlags, permission, sandbox);
}

/** The contract's argument list for a model and an effort, with no extra flags and no permission profile. Null when the contract throws. */
function contractArgs(agentType: CliAgentType, model?: string, effort?: string): string[] | null {
  try {
    return getContract(agentType).buildLaunchArgs(model, effort, []);
  } catch {
    return null;
  }
}

/**
 * The model and effort a launch passes to the agent's CLI, read from the contract's own arguments. A value the contract does not
 * pass, or a contract that refuses it, gives null. The launch reports such a refusal itself.
 */
export function launchSelection(
  agentType: CliAgentType,
  model?: string,
  effort?: string,
): { model: string | null; effort: string | null } {
  const bare = contractArgs(agentType);
  const withModel = contractArgs(agentType, model);
  const withEffort = contractArgs(agentType, undefined, effort);
  // The model is the last argument of its list: the contract may normalize the name it was given.
  const modelArgs = bare && withModel && withModel.length > bare.length ? withModel : null;
  const effortPassed = bare !== null && withEffort !== null && withEffort.length > bare.length;
  return {
    model: modelArgs ? (modelArgs[modelArgs.length - 1] ?? null) : null,
    effort: effortPassed ? (effort ?? null) : null,
  };
}

export function buildWorkerArgv(agentType: CliAgentType, config: WorkerLaunchConfig): string[] {
  validateTeamName(config.teamName);
  const contract = getContract(agentType);
  // A custom provider's binary is trusted only through the same PATH check as the
  // launch preflight: a binary that resolves into the untrusted-location list is refused.
  const binary = config.resolvedBinaryPath
    ? (() => {
        validateBinaryRef(config.resolvedBinaryPath);
        if (isWorkerDescriptorTrustCheckEnabled() && isUntrustedBinaryLocation(config.resolvedBinaryPath)) {
          throw new Error(`Resolved CLI binary '${contract.binary}' to untrusted location: ${config.resolvedBinaryPath}`);
        }
        return config.resolvedBinaryPath;
      })()
    : isBuiltinAgentType(agentType)
      ? resolveBinaryPath(contract.binary)
      : resolveCliBinaryPath(contract.binary);
  const args = buildLaunchArgs(agentType, config);
  return [binary, ...args];
}

/**
 * The host file a worker pane runs and attests: the container runtime when workers run in containers (the pane executes
 * it and the provider runs inside the image), otherwise the provider binary.
 */
export function hostLaunchBinary(providerBinary: string, env: NodeJS.ProcessEnv = process.env): string {
  const backend = resolveExecutionBackend(env);
  return backend === 'host' ? providerBinary : resolveContainerRuntimeBinary(backend);
}

/** Whether an argv is the panel of a remote worker: the OMC CLI path, then REMOTE_ATTACH_ARGS, then the spec file. */
function isRemoteAttachArgv(argv: readonly string[]): boolean {
  return argv.length === REMOTE_ATTACH_ARGS.length + 2 && REMOTE_ATTACH_ARGS.every((arg, index) => argv[index + 1] === arg);
}

export function validateWorkerLaunchDescriptor(value: unknown): WorkerLaunchDescriptor {
  const descriptor = value as Partial<WorkerLaunchDescriptor> | null;
  if (!descriptor || descriptor.schema_version !== 1
    || typeof descriptor.provider !== 'string'
    || !Object.prototype.hasOwnProperty.call(descriptor, 'model')
    || (descriptor.model !== null && (typeof descriptor.model !== 'string' || descriptor.model.length === 0))
    || typeof descriptor.binary !== 'string' || descriptor.binary.length === 0 || descriptor.binary.includes('\0')
    || !(isAbsolute(descriptor.binary) || win32Path.isAbsolute(descriptor.binary))
    || !Array.isArray(descriptor.args) || descriptor.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))
    || (descriptor.binary_attestation !== undefined && !isWorkerBinaryAttestation(descriptor.binary_attestation))
    || (descriptor.transport !== undefined && descriptor.transport !== 'acp')) {
    throw new Error('Invalid worker launch descriptor');
  }
  const provider = descriptor.provider as CliAgentType;
  getContract(provider);
  // A custom provider's launch is bound to the entry it was built from: resuming after the
  // entry changed would launch a different command than the one the team recorded.
  let providerConfigSha256: string | undefined;
  if (!isBuiltinAgentType(provider)) {
    if (descriptor.provider_config_sha256 !== customProviderFingerprint(provider)) {
      throw new Error(
        `provider_config_changed: team.customProviders.${provider} changed since this worker launched`,
      );
    }
    providerConfigSha256 = descriptor.provider_config_sha256;
  }
  if (isWorkerDescriptorTrustCheckEnabled() && isUntrustedBinaryLocation(descriptor.binary)) {
    throw new Error(`Worker launch descriptor binary '${descriptor.binary}' is in an untrusted location`);
  }
  // The cursor flags belong to a host launch's argv. A container's argv carries them after the image, where the
  // provider runs, so they are kept in place there. A remote worker's panel runs the OMC CLI, not the provider, so it gets none.
  const args = descriptor.provider === 'cursor'
    && containerRuntimeOfBinary(descriptor.binary) === undefined
    && !isRemoteAttachArgv(descriptor.args)
    ? [
        '--force',
        '--trust',
        ...descriptor.args.filter(flag => !['--force', '-f', '--yolo', '--trust'].includes(flag)),
      ]
    : [...descriptor.args];
  return {
    schema_version: 1,
    provider,
    model: descriptor.model,
    binary: descriptor.binary,
    args,
    ...(providerConfigSha256 !== undefined ? { provider_config_sha256: providerConfigSha256 } : {}),
    ...(descriptor.binary_attestation ? { binary_attestation: descriptor.binary_attestation } : {}),
    ...(descriptor.transport === 'acp' ? { transport: 'acp' as const } : {}),
  };
}

/** Host binary of a container runtime; a container launch pins this path. */
export function resolveContainerRuntimeBinary(runtime: ContainerRuntime): string {
  try {
    return resolveCliBinaryPath(runtime);
  } catch (error) {
    throw new Error(
      `team_container_unavailable: ${runtime} is not available: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The image must already be present: a missing image fails the launch instead of pulling one. */
function assertContainerImageAvailable(runtimePath: string, image: string): void {
  const result = spawnSync(runtimePath, ['image', 'inspect', image], {
    stdio: 'ignore',
    timeout: 30_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`team_container_unavailable: image ${image} is not available locally`);
  }
}

/** The path git reports for `flag` (`--git-dir` or `--git-common-dir`) from `cwd`, resolved, or undefined outside a repository. */
function resolveGitRevPath(cwd: string, flag: '--git-dir' | '--git-common-dir'): string | undefined {
  const result = spawnSync('git', ['rev-parse', flag], {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  if (result.status !== 0) return undefined;
  const reported = result.stdout.trim();
  return reported ? resolve(cwd, reported) : undefined;
}

/** The git top level of `cwd`, or `cwd` itself outside a repository. Mounting the top level keeps `git` working from a subdirectory. */
function resolveGitToplevel(cwd: string): string {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const toplevel = result.status === 0 ? result.stdout.trim() : '';
  return toplevel ? resolve(cwd, toplevel) : cwd;
}

/**
 * Workspace markers of `dirs` that lie outside `workspace`. getOmcRoot resolves the team state directory by walking up
 * to the nearest marker; a marker above the mounted top level is invisible in the container, so the walk would pick
 * another directory there. Mounting the same marker read-only at its own path keeps the resolution identical.
 */
function outsideWorkspaceMarkers(workspace: string, dirs: readonly string[]): string[] {
  const markers = new Set<string>();
  for (const dir of dirs) {
    const anchor = findWorkspaceRoot(dir);
    if (!anchor) continue;
    const marker = resolve(anchor, WORKSPACE_MARKER);
    if (!marker.startsWith(`${workspace}${sep}`)) markers.add(marker);
  }
  return [...markers];
}

/**
 * The launch args followed by the appended ones. Claude's variadic options take lists, so a positional prompt after
 * them would be read as one more rule, directory or path. `--` ends the lists. This guard is defensive: no current
 * caller appends a prompt for claude, and launches without a variadic option keep their argv.
 */
function appendToLaunchArgs(agentType: CliAgentType, args: readonly string[], appendedArgs: readonly string[]): string[] {
  const listEnd = agentType === 'claude' && appendedArgs.length > 0
    && args.some(arg => CLAUDE_VARIADIC_OPTIONS.has(arg)) ? ['--'] : [];
  return [...args, ...listEnd, ...appendedArgs];
}

/**
 * Launch descriptor for a worker in a container. The descriptor binary is the runtime, and the
 * provider runs inside the image under its contract name, so this descriptor pins no host provider path.
 * The team start and scale-up validate the host provider binary and attest the runtime this descriptor pins (see
 * hostLaunchBinary) before they call this, so the provider must also be installed on the host.
 */
function buildContainerWorkerLaunchDescriptor(
  runtime: ContainerRuntime,
  agentType: CliAgentType,
  config: WorkerLaunchConfig,
  appendedArgs: readonly string[],
  env: NodeJS.ProcessEnv,
): WorkerLaunchDescriptor {
  validateTeamName(config.teamName);
  const contract = getContract(agentType);
  if (!/^[A-Za-z0-9._-]+$/.test(contract.binary)) {
    throw new Error(`Invalid CLI binary name: ${contract.binary}`);
  }
  const containerConfig = readContainerTeamConfig(env);
  const leaderCwd = config.leaderCwd;
  if (!leaderCwd) {
    throw new Error('team_container_unavailable: container workers need the leader directory');
  }
  const name = containerNameFor(config.teamName, config.workerName, leaderCwd);
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) {
    throw new Error('team_container_unavailable: container workers need POSIX user and group ids');
  }
  const binary = resolveContainerRuntimeBinary(runtime);
  assertContainerImageAvailable(binary, containerConfig.image);
  const gitCommonDir = resolveGitRevPath(config.cwd, '--git-common-dir');
  const workspace = resolveGitToplevel(config.cwd);
  const gitPointer = resolve(workspace, '.git');
  const gitPointerIsFile = statSync(gitPointer, { throwIfNoEntry: false })?.isFile() === true;
  const args = buildContainerRunArgv({
    name,
    runtime,
    image: containerConfig.image,
    workspace,
    workdir: config.cwd,
    stateRoot: teamStateRoot(leaderCwd, config.teamName),
    markers: outsideWorkspaceMarkers(workspace, [config.cwd, leaderCwd]),
    ...(gitCommonDir ? { gitCommonDir } : {}),
    ...(gitPointerIsFile ? { gitPointer } : {}),
    envNames: containerConfig.envNames,
    mounts: containerConfig.mounts,
    maskGit: containerConfig.maskGit,
    env: containerNoPromptEnv(env, containerConfig.envNames),
    ...(containerConfig.network ? { network: containerConfig.network } : {}),
    uid,
    gid,
    tty: !isPromptModeAgent(agentType),
    providerArgv: [contract.binary, ...appendToLaunchArgs(agentType, buildLaunchArgs(agentType, config), appendedArgs)],
  });
  const descriptor = validateWorkerLaunchDescriptor({
    schema_version: 1,
    provider: agentType,
    model: config.model ?? null,
    binary,
    args,
    ...(isBuiltinAgentType(agentType) ? {} : { provider_config_sha256: customProviderFingerprint(agentType) }),
  });
  recordContainerLaunch(leaderCwd, config.teamName, config.workerName, descriptor);
  return descriptor;
}

/**
 * Removes a worker's container by its deterministic name. Stopping the pane only stops the runtime
 * client, so every teardown path calls this. A container that is already gone counts as removed.
 * The descriptor is read from the team state root, which a worker container can write: it only
 * says whether docker or podman ran the worker, and the host resolves that program itself.
 */
export function removeWorkerContainer(
  descriptor: WorkerLaunchDescriptor,
  teamName: string,
  workerName: string,
  leaderCwd: string,
): void {
  const name = containerNameFor(teamName, workerName, leaderCwd);
  const runtime = containerRuntimeOfDescriptor(descriptor, name);
  if (!runtime) return;
  const result = spawnSync(resolveContainerRuntimeBinary(runtime), buildContainerRemoveArgv(name), {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status === 0) return;
  if (!result.error && /no such container|no container with name or id/i.test(result.stderr)) return;
  throw new Error(`team_container_remove_failed: ${name}`);
}

/**
 * Launch descriptor for a worker. With OMC_TEAM_EXECUTION_BACKEND set to docker or podman the
 * descriptor runs the provider in a container; otherwise it pins the host provider binary.
 */
export function buildValidatedWorkerLaunchDescriptor(
  agentType: CliAgentType,
  config: WorkerLaunchConfig,
  appendedArgs: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): WorkerLaunchDescriptor {
  const backend = resolveExecutionBackend(env);
  if (backend !== 'host') {
    return buildContainerWorkerLaunchDescriptor(backend, agentType, config, appendedArgs, env);
  }
  const [binary, ...args] = buildWorkerArgv(agentType, config);
  return validateWorkerLaunchDescriptor({
    schema_version: 1,
    provider: agentType,
    model: config.model ?? null,
    binary,
    args: appendToLaunchArgs(agentType, args, appendedArgs),
    ...(isBuiltinAgentType(agentType) ? {} : { provider_config_sha256: customProviderFingerprint(agentType) }),
  });
}

/**
 * The model an ACP launch passes on. The built-in Codex default is not a choice of the user: the team config carries it for every
 * Codex worker, and the Codex adapter may not know it. Without a model the agent keeps its own, so the launch names none.
 */
function acpLaunchModel(agentType: CliAgentType, model: string | undefined): string | undefined {
  return agentType === 'codex' && model === BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel ? undefined : model;
}

/** The reasoning efforts a program takes from OMC. A value outside them is refused, and the allowed ones are named. */
function assertValidLaunchEffort(provider: CliAgentType, effort: string): void {
  if (REASONING_EFFORT_BY_PROVIDER[provider]?.has(effort)) return;
  const allowed = [...(REASONING_EFFORT_BY_PROVIDER[provider] ?? [])].join(', ');
  throw new LaunchSettingsError(
    'invalid_effort',
    effort,
    provider,
    `"${effort}" is not a reasoning effort of ${provider}. Allowed: ${allowed}`,
    allowed,
  );
}

/**
 * The model name the runtime CLI's --model carries for an ACP launch. A provider that takes an effort gets it on that name as
 * model[effort], which the ACP client sends through session/set_model. A provider without one ignores the effort, as its native
 * launch does. With no model there is no name to carry the effort, so the launch starts on the agent's own model without it.
 * A model name that already ends in a bracket is kept as it is, so the effort is not added a second time.
 */
function acpHostModel(
  agentType: AcpWorkerProvider,
  model: string | undefined,
  reasoningEffort: string | undefined,
): string | undefined {
  if (reasoningEffort === undefined || LAUNCH_SETTINGS[agentType].effort === null) return model;
  assertValidLaunchEffort(agentType, reasoningEffort);
  if (model === undefined || model.endsWith(']')) return model;
  return `${model}[${reasoningEffort}]`;
}

/**
 * The reasoning effort an ACP launch carries on its host model name, as model[effort]; undefined when it carries none.
 * Only a value that is an effort of the provider counts, so a bracket suffix such as a context size is not an effort.
 */
function acpEffortOf(provider: CliAgentType, args: readonly string[]): string | undefined {
  const separator = args.indexOf('--');
  const hostArgs = args.slice(0, separator < 0 ? args.length : separator);
  const at = hostArgs.indexOf('--model');
  const effort = at < 0 ? undefined : /\[([^[\]]+)\]$/.exec(hostArgs[at + 1] ?? '')?.[1];
  return effort !== undefined && REASONING_EFFORT_BY_PROVIDER[provider]?.has(effort) ? effort : undefined;
}

/**
 * Launch descriptor for a team worker that runs over ACP. The descriptor starts the runtime CLI in its `--acp-worker` mode,
 * and the program after `--` is the provider's verified binary, or the command of a user entry in acp.agents. Gemini and
 * OpenCode run their installed program unless the user names another; Gemini takes its model as the program's own flag.
 * The project's ACP config is read from the leader's directory.
 */
export function buildAcpWorkerLaunchDescriptor(
  agentType: AcpWorkerProvider,
  config: WorkerLaunchConfig,
  env: NodeJS.ProcessEnv,
): WorkerLaunchDescriptor {
  const backend = resolveExecutionBackend(env);
  if (backend !== 'host') {
    throw new Error(`ACP workers run on the host; the ${backend} execution backend needs native workers`);
  }
  if (config.model !== undefined) assertValidLaunchModel(agentType, config.model);
  const entry = loadAcpConfig(config.leaderCwd ?? config.cwd).agents[agentType];
  if (entry === undefined) throw new AcpError('ACP_UNKNOWN_AGENT', `no ACP program is configured for ${agentType}`);
  if (entry.origin === 'project') {
    throw new AcpError(
      'ACP_CONFIG_INVALID',
      `acp.agents.${agentType} comes from the project .omc/config.json; a team worker takes its ACP program from the user config`,
    );
  }
  const installed = entry.origin === 'default' && agentType !== 'codex';
  let command = entry.command;
  let programArgs = [...entry.args];
  if (installed) {
    const [binary, ...launchArgs] = buildWorkerArgv(agentType, config);
    command = binary!;
    programArgs = agentType === 'gemini' ? [...launchArgs, '--acp'] : ['acp'];
  }
  const model = acpLaunchModel(agentType, config.model);
  const hostName = acpHostModel(agentType, model, config.reasoningEffort);
  const modelInProgram = installed && agentType === 'gemini';
  const hostModel = hostName !== undefined && !modelInProgram ? ['--model', hostName] : [];
  const origin = installed || entry.origin === 'user' ? 'user' : 'default';
  return validateWorkerLaunchDescriptor({
    schema_version: 1,
    provider: agentType,
    model: model ?? null,
    binary: process.execPath,
    args: [
      resolveRuntimeCliPath(),
      '--acp-worker',
      '--provider',
      agentType,
      '--origin',
      origin,
      ...hostModel,
      '--',
      command,
      ...programArgs,
    ],
    transport: 'acp',
  });
}

export function buildWorkerCommand(agentType: CliAgentType, config: WorkerLaunchConfig): string {
  return buildWorkerArgv(agentType, config)
    .map((part) => `'${part.replace(/'/g, `'\"'\"'`)}'`)
    .join(' ');
}

/** One option of a launch: `flag` followed by its value. An option already in the launch is found by `flag` and the start of its value. */
interface LaunchOption {
  readonly flag: string;
  readonly valuePrefix: string;
  readonly value: string;
}

/** The reasoning-effort option of a program: its flag, and the value it carries for an effort. */
interface EffortOption {
  readonly flag: string;
  readonly valuePrefix: string;
  readonly valueOf: (effort: string) => string;
}

/**
 * How a built-in program takes the model and the reasoning effort OMC sets for a launch. `model` maps a model name to the
 * value the program receives, or null when the program takes no model from OMC. `effort` is null when it takes no effort.
 */
interface LaunchSettingsSupport {
  readonly model: ((model: string) => string) | null;
  readonly effort: EffortOption | null;
}

const sameModel = (model: string): string => model;
const sameEffort = (effort: string): string => effort;

const LAUNCH_SETTINGS: Record<BuiltinAgentType, LaunchSettingsSupport> = {
  claude: { model: claudeModelArg, effort: { flag: '--effort', valuePrefix: '', valueOf: sameEffort } },
  codex: {
    model: sameModel,
    effort: { flag: '-c', valuePrefix: 'model_reasoning_effort=', valueOf: effort => `model_reasoning_effort="${effort}"` },
  },
  gemini: { model: sameModel, effort: null },
  grok: { model: sameModel, effort: { flag: '--reasoning-effort', valuePrefix: '', valueOf: sameEffort } },
  cursor: { model: sameModel, effort: null },
  antigravity: { model: sameModel, effort: { flag: '--effort', valuePrefix: '', valueOf: sameEffort } },
  opencode: { model: sameModel, effort: null },
  blackbox: { model: null, effort: null },
  openhands: { model: null, effort: null },
};

export type LaunchSettingsErrorCode = 'invalid_model' | 'invalid_effort' | 'model_unsupported' | 'effort_unsupported';

/**
 * A model or reasoning effort that a launch refuses. `value` is the rejected setting and `provider` the program it was
 * refused for. `allowed` lists the efforts the program takes, set for invalid_effort only.
 */
export class LaunchSettingsError extends Error {
  constructor(
    readonly code: LaunchSettingsErrorCode,
    readonly value: string,
    readonly provider: CliAgentType,
    message: string,
    readonly allowed?: string,
  ) {
    super(message);
    this.name = 'LaunchSettingsError';
  }
}

/**
 * The index in descriptor.args where the program's own arguments start. On the host that is 0. In a container the
 * arguments read `run ... -w <dir> ... <image> <program> ...`, so they start after the program name that follows the
 * workdir pair. A network named like the program is the value of --network, not the program. An image named like the
 * program puts the name twice; the second one is the program.
 */
function programArgsStart(descriptor: WorkerLaunchDescriptor): number {
  if (containerRuntimeOfBinary(descriptor.binary) === undefined) return 0;
  const { args } = descriptor;
  const binary = getContract(descriptor.provider).binary;
  const workdirAt = args.indexOf('-w');
  let at = workdirAt < 0 ? -1 : args.indexOf(binary, workdirAt + 2);
  while (at > 0 && args[at - 1] === '--network') at = args.indexOf(binary, at + 1);
  if (at < 0) throw new Error(`Container launch of ${descriptor.provider} has no ${binary} argument`);
  if (args[at + 1] === binary) at += 1;
  return at + 1;
}

/**
 * The arguments with `option` set among the program's arguments from `start` on, before the prompt flag. An existing
 * option gets the new value; a missing one is inserted at `start`. Arguments after the prompt flag are never read or changed.
 */
function setLaunchOption(args: readonly string[], start: number, promptFlag: string | undefined, option: LaunchOption): string[] {
  const promptAt = promptFlag === undefined ? -1 : args.indexOf(promptFlag, start);
  const end = promptAt < 0 ? args.length : promptAt;
  for (let i = start; i + 1 < end; i++) {
    if (args[i] === option.flag && (args[i + 1] ?? '').startsWith(option.valuePrefix)) {
      return args.map((arg, j) => (j === i + 1 ? option.value : arg));
    }
  }
  return [...args.slice(0, start), option.flag, option.value, ...args.slice(start)];
}

/**
 * The descriptor with the model and reasoning effort of its launch set. Only the program's own arguments change, so a
 * container's run arguments up to the image and the arguments after the prompt flag keep their text. Refused settings
 * throw a LaunchSettingsError before anything is changed.
 */
export function withLaunchSettings(
  descriptor: WorkerLaunchDescriptor,
  settings: { model?: string; reasoningEffort?: string },
): WorkerLaunchDescriptor {
  if (descriptor.transport === 'acp') return withAcpLaunchSettings(descriptor, settings);
  const { provider } = descriptor;
  const support = isBuiltinAgentType(provider) ? LAUNCH_SETTINGS[provider] : undefined;
  let modelOption: LaunchOption | undefined;
  if (settings.model !== undefined) {
    const modelOf = support?.model;
    if (!modelOf) {
      throw new LaunchSettingsError('model_unsupported', settings.model, provider, `${provider} takes no model from OMC`);
    }
    assertValidLaunchModel(provider, settings.model);
    modelOption = { flag: '--model', valuePrefix: '', value: modelOf(settings.model) };
  }
  let effortOption: LaunchOption | undefined;
  if (settings.reasoningEffort !== undefined) {
    const effort = support?.effort;
    if (!effort) {
      throw new LaunchSettingsError('effort_unsupported', settings.reasoningEffort, provider, `${provider} takes no reasoning effort from OMC`);
    }
    assertValidLaunchEffort(provider, settings.reasoningEffort);
    effortOption = { flag: effort.flag, valuePrefix: effort.valuePrefix, value: effort.valueOf(settings.reasoningEffort) };
  }
  const start = programArgsStart(descriptor);
  const promptFlag = getContract(provider).promptModeFlag;
  let args = [...descriptor.args];
  // The effort goes first, so that an inserted model ends up before it, as buildLaunchArgs orders them.
  if (effortOption) args = setLaunchOption(args, start, promptFlag, effortOption);
  if (modelOption) args = setLaunchOption(args, start, promptFlag, modelOption);
  return { ...descriptor, model: settings.model ?? descriptor.model, args };
}

/** A model id a launch takes from OMC. An empty id, whitespace, a NUL, or a leading dash would read as another option. */
function assertValidLaunchModel(provider: CliAgentType, model: string): void {
  if (model.length === 0 || /[\s\0]/.test(model) || model.startsWith('-')) {
    throw new LaunchSettingsError('invalid_model', model, provider, `"${model}" is not a valid model id`);
  }
}

/**
 * The settings of an ACP launch. The effort has no ACP option, so a change is refused with effort_unsupported. The model is the
 * host `--model` the worker applies to its session; a Gemini launch that carries `--model` in the program's arguments keeps it there.
 */
function withAcpLaunchSettings(
  descriptor: WorkerLaunchDescriptor,
  settings: { model?: string; reasoningEffort?: string },
): WorkerLaunchDescriptor {
  const { provider } = descriptor;
  if (settings.reasoningEffort !== undefined) {
    throw new LaunchSettingsError('effort_unsupported', settings.reasoningEffort, provider, 'Reasoning effort cannot be changed on a retry over ACP. Retry without an effort');
  }
  if (settings.model === undefined) return descriptor;
  assertValidLaunchModel(provider, settings.model);
  // A change of the model alone keeps the effort the launch carries on its host model name.
  const effort = acpEffortOf(provider, descriptor.args);
  const name = effort === undefined ? settings.model : `${settings.model}[${effort}]`;
  return { ...descriptor, model: settings.model, args: setAcpModelArg(descriptor.args, provider, name) };
}

/**
 * The ACP launch arguments with the model set. The runtime CLI reads `--model` before the `--` that starts the program. Without one
 * there, the model is added before the `--`.
 */
function setAcpModelArg(args: readonly string[], provider: CliAgentType, model: string): string[] {
  const separator = args.indexOf('--');
  if (separator < 0) throw new Error('Invalid worker launch descriptor');
  const next = [...args];
  const hostAt = args.slice(0, separator).indexOf('--model');
  if (hostAt >= 0) {
    if (hostAt + 1 >= separator) throw new Error('Invalid worker launch descriptor');
    next[hostAt + 1] = model;
    return next;
  }
  const programAt = provider === 'gemini' ? args.indexOf('--model', separator + 2) : -1;
  if (programAt >= 0 && programAt + 1 < args.length) {
    next[programAt + 1] = model;
    return next;
  }
  return [...args.slice(0, separator), '--model', model, ...args.slice(separator)];
}

// The git and ssh prompt settings the leader may hold (CLAUDE_ENV_FILE, see scripts/lib/non-interactive-env.mjs). Copied to the worker only with OMC_GIT_NO_PROMPTS=1.
const NO_PROMPT_ENV_NAMES = NO_PROMPT_PAIRS.map(([name]) => name);

const WORKER_MODEL_ENV_ALLOWLIST = [
  'OMC_STATE_DIR',
  'ANTHROPIC_MODEL',
  'CLAUDE_MODEL',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_BEDROCK_OPUS_MODEL',
  'CLAUDE_CODE_BEDROCK_SONNET_MODEL',
  'CLAUDE_CODE_BEDROCK_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'OMC_MODEL_HIGH',
  'OMC_MODEL_MEDIUM',
  'OMC_MODEL_LOW',
  'OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL',
  'OMC_CODEX_DEFAULT_MODEL',
  'OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL',
  'OMC_GEMINI_DEFAULT_MODEL',
  'OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL',
  'OMC_GROK_DEFAULT_MODEL',
  'OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL',
  'OMC_ANTIGRAVITY_DEFAULT_MODEL',
  'HERDR_BIN_PATH',
] as const;

const CLAUDE_WORKER_ENV_ALLOWLIST = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'CLAUDE_CODE_TOOL_MEMORY_LIMIT',
  'CLAUDE_CODE_TOOL_MEMORY_CGROUP_EXCLUDE',
  'OMC_PROXY_TRANSPARENT',
  'OMC_WORKER_LEAN_START',
] as const;

// The loopback proxy of `omc --headroom` is not an account session: a Claude worker keeps its marker and port
// so its model gate accepts that proxy address, whether or not the account pool marker is set.
const TRANSPARENT_PROXY_ENV_ALLOWLIST = [
  'OMC_PROXY_TRANSPARENT',
  'OMC_ALLOW_LOOPBACK_PROXY_PORT',
] as const;

// The account session of the lead (the keys that provider-accounts-launch adds to its settings file; ANTHROPIC_BASE_URL is in the shared list):
// a Claude worker of the account pool joins the same gateway session. Only when the lead is that session (the pool marker): otherwise these
// variables are the lead's own (a corporate proxy header, a state directory of its own) and stay with it. The client token is a gateway token,
// not an account key.
const ACCOUNT_SESSION_ENV_ALLOWLIST = [
  'ANTHROPIC_CUSTOM_HEADERS',
  'OMC_ACCOUNT_POOL',
  'OMC_ALLOW_LOOPBACK_PROXY_PORT',
  'OMC_ACCOUNTS_STATE_DIR',
  'OMC_ACCOUNTS_PROFILE',
  'OMC_ACCOUNTS_GUARD',
] as const;

// The env a worker is started with, its PR flow taken from the team's stored decision (pr_flow_base_branch), not from the caller's
// process environment: a team started with the flow stays on for every worker, and one started without it stays off.
export function withPrFlowEnv(env: NodeJS.ProcessEnv, prFlowBaseBranch: string | undefined): NodeJS.ProcessEnv {
  return { ...env, OMC_TEAM_PR_FLOW: prFlowBaseBranch === undefined ? undefined : '1' };
}

// Whether the launch guards a read-role worker (OMC_TEAM_READ_GUARD). Start and scale-up decide it once and store it on the worker record
// (read_guard), next to the flags built from the same environment. A resume passes the stored value, not the environment.
export function readGuardDecision(agentType: CliAgentType, role: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return !!role && isReadRoleGuarded(agentType, role, env);
}

export function getWorkerEnv(
  teamName: string,
  workerName: string,
  agentType: CliAgentType,
  env: NodeJS.ProcessEnv = process.env,
  role?: string,
  readGuard: boolean = readGuardDecision(agentType, role, env),
): Record<string, string> {
  validateTeamName(teamName);
  const workerEnv: Record<string, string> = {
    OMC_TEAM_WORKER: `${teamName}/${workerName}`,
    OMC_TEAM_NAME: teamName,
    OMC_WORKER_AGENT_TYPE: agentType,
  };
  if (role) {
    workerEnv.OMC_TEAM_ROLE = role;
  }
  // The PreToolUse hook judges a read-role worker only when the launch guarded it (OMC_TEAM_READ_GUARD). The caller passes the decision.
  if (role && readGuard) {
    workerEnv.OMC_TEAM_READ_GUARD = '1';
  }
  // The PR flow is a team-wide policy: the worker's git guard reads it (scripts/lib/pr-flow-guard.mjs).
  if (env.OMC_TEAM_PR_FLOW === '1') {
    workerEnv.OMC_TEAM_PR_FLOW = '1';
  }
  // The hooks of a worker save its work before each program call by default (workPointsOn in scripts/lib/auto-checkpoint-switch.mjs).
  // The environment of the launching command does not reach the worker, so its opt-out is passed on.
  if (env.OMC_PRESERVE_DIRTY === '0') {
    workerEnv.OMC_PRESERVE_DIRTY = '0';
  }
  if (env.OMC_AUTO_CHECKPOINT === '0') {
    workerEnv.OMC_AUTO_CHECKPOINT = '0';
  }
  // A host worker gets the stable SSH agent link of the leader's session (scripts/lib/ssh-agent-link.mjs, on only with OMC_SSH_AGENT_LINK=1).
  // A read-only role, whatever the provider and the permission switch, and a container backend get no agent socket.
  const executionBackend = env.OMC_TEAM_EXECUTION_BACKEND?.trim() ?? '';
  if (!isReadOnlyRole(role) && (executionBackend === '' || executionBackend === 'host')) {
    const agentPath = stableAgentPath(env);
    if (agentPath !== null) workerEnv.SSH_AUTH_SOCK = agentPath;
  }
  // The leader's team worker notify switch reaches the worker, so the worker stays quiet on lifecycle events when the leader set it to 0 (notify() in notifications/index.ts).
  const teamWorkerNotify = env.OMC_TEAM_WORKER_NOTIFY;
  if (typeof teamWorkerNotify === 'string' && teamWorkerNotify.length > 0) {
    workerEnv.OMC_TEAM_WORKER_NOTIFY = teamWorkerNotify;
  }
  // With OMC_GIT_NO_PROMPTS=1 the worker's git and ssh do not wait for a person. The leader's own values are copied, even empty ones, and
  // noPromptDefaults adds the rest. Without the flag the worker gets none of these names, as before.
  if (env.OMC_GIT_NO_PROMPTS === '1') {
    for (const key of NO_PROMPT_ENV_NAMES) {
      const value = env[key];
      if (typeof value === 'string') {
        workerEnv[key] = value;
      }
    }
    for (const [key, value] of noPromptDefaults(env)) {
      workerEnv[key] = value;
    }
  }
  // Team worker reports are off unless the leader sets the switch to exactly 1; any other value leaves the worker without it.
  if (env.OMC_TEAM_WORKER_REPORTS === '1') {
    workerEnv.OMC_TEAM_WORKER_REPORTS = '1';
  }
  // The check queue is shared by the team: a worker takes the leader's switch and slot count, each only when the leader sets it.
  if (env.OMC_CHECK_QUEUE) {
    workerEnv.OMC_CHECK_QUEUE = env.OMC_CHECK_QUEUE;
  }
  if (env.OMC_CHECK_QUEUE_SLOTS) {
    workerEnv.OMC_CHECK_QUEUE_SLOTS = env.OMC_CHECK_QUEUE_SLOTS;
  }

  for (const key of WORKER_MODEL_ENV_ALLOWLIST) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 0) {
      workerEnv[key] = value;
    }
  }

  if (agentType === 'claude') {
    for (const key of CLAUDE_WORKER_ENV_ALLOWLIST) {
      const value = env[key];
      if (typeof value === 'string' && value.length > 0) {
        workerEnv[key] = value;
      }
    }
    if (env.OMC_PROXY_TRANSPARENT === '1') {
      for (const key of TRANSPARENT_PROXY_ENV_ALLOWLIST) {
        const value = env[key];
        if (typeof value === 'string' && value.length > 0) {
          workerEnv[key] = value;
        }
      }
    }
    // The account session list is iterated on its own, as a literal list: the env inventory scanner reads literal lists only.
    if (joinsAccountSession(agentType, env)) {
      for (const key of ACCOUNT_SESSION_ENV_ALLOWLIST) {
        const value = env[key];
        if (typeof value === 'string' && value.length > 0) {
          workerEnv[key] = value;
        }
      }
    }
    // A lead started by the provider launcher has its config directory in OMC_CLAUDE_CONFIG_DIR: CLAUDE_CONFIG_DIR is scrubbed from its
    // subprocesses. The worker takes it from there, as src/utils/config-dir.ts does, but only when it is not the default ~/.claude: with the
    // variable set to the default, the worker would read <dir>/.claude.json instead of ~/.claude.json (see mcp-registry.ts).
    const leadConfigDir = env.OMC_CLAUDE_CONFIG_DIR;
    if (workerEnv.CLAUDE_CONFIG_DIR === undefined && typeof leadConfigDir === 'string' && leadConfigDir.length > 0 && !isDefaultClaudeConfigDirPath(leadConfigDir)) {
      workerEnv.CLAUDE_CONFIG_DIR = leadConfigDir;
    }
    // The failed-turn alert of a Claude worker reads the lead's alert settings from this one variable (scripts/lib/worker-alert-env.cjs).
    const leadAlert = leadAlertSettings(env);
    if (leadAlert !== undefined) workerEnv.OMC_WORKER_ALERT_LEAD = leadAlert;
  }

  if (agentType === 'openhands') {
    const persistenceDir = openhandsPersistenceDir(env);
    if (persistenceDir) workerEnv.OPENHANDS_PERSISTENCE_DIR = persistenceDir;
  }

  return workerEnv;
}

/** The passthrough list, the work point switches, the team worker notify and reports switches, the check queue switch and slot count, and the git prompt switch: a recorded setting reaches a recovered worker as it reached the started one. */
const LAUNCH_SWITCH_ENV_ALLOWLIST = [
  'OMC_TEAM_WORKER_ENV_PASSTHROUGH',
  'OMC_PRESERVE_DIRTY',
  'OMC_AUTO_CHECKPOINT',
  'OMC_TEAM_WORKER_NOTIFY',
  'OMC_TEAM_WORKER_REPORTS',
  'OMC_CHECK_QUEUE',
  'OMC_CHECK_QUEUE_SLOTS',
  'OMC_GIT_NO_PROMPTS',
] as const;

/** Variables that a launch never records, even when a list above would carry them. */
const UNRECORDED_LAUNCH_ENV_KEYS: ReadonlySet<string> = new Set([
  'OMC_PROXY_TRANSPARENT',
]);

/** Variables a worker record may keep or getWorkerEnv copies; a record test clears them. Not exhaustive: other launch reads, such as OMC_ACCOUNT_POOL, are not listed. */
export const LAUNCH_ENV_NAMES: readonly string[] = [
  ...WORKER_MODEL_ENV_ALLOWLIST,
  ...CLAUDE_WORKER_ENV_ALLOWLIST,
  ...TRANSPARENT_PROXY_ENV_ALLOWLIST,
  ...ACCOUNT_SESSION_ENV_ALLOWLIST,
  ...LAUNCH_SWITCH_ENV_ALLOWLIST,
  ...UNRECORDED_LAUNCH_ENV_KEYS,
  ...CHAT_SWITCHES,
  'OMC_WORKER_ALERT_LEAD',
  'OMC_TEAM_PR_FLOW',
  'OMC_CLAUDE_CONFIG_DIR',
];

function hasValue(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Whether a worker takes the lead's account session (ACCOUNT_SESSION_ENV_ALLOWLIST): a Claude worker, and a lead that is the account pool. */
function joinsAccountSession(agentType: CliAgentType, env: NodeJS.ProcessEnv): boolean {
  return agentType === 'claude' && env.OMC_ACCOUNT_POOL === 'anthropic';
}

/** Names listed in OMC_TEAM_WORKER_ENV_PASSTHROUGH that can be environment variable names. */
function passthroughNames(env: NodeJS.ProcessEnv): string[] {
  return (env.OMC_TEAM_WORKER_ENV_PASSTHROUGH ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter((key) => WORKER_LAUNCH_ENV_NAME_PATTERN.test(key));
}

/** True when the URL carries no username or password. A value that does not parse as a URL is treated as carrying them. */
function urlHasNoCredentials(value: string): boolean {
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * The launch environment a worker record may keep, as two parts. `stored` holds the values that are safe on disk. `namesOnly` holds the
 * names of variables whose values stay out of the record: passthrough values, the account gateway header, a base URL with credentials,
 * and a value over the record limit. A base URL on the loopback port of OMC_ALLOW_LOOPBACK_PROXY_PORT (the transparent proxy or the account
 * pool's gateway session) is in neither part: that address is not a route the worker can use after a restart, and the session gives it its
 * token again. The variable lists are the ones getWorkerEnv reads.
 */
export function recordableLaunchEnv(
  agentType: CliAgentType,
  env: NodeJS.ProcessEnv,
): { stored: Record<string, string>; namesOnly: string[] } {
  const passthrough = passthroughNames(env);
  const namesOnly = new Set<string>(passthrough.filter((key) => hasValue(env[key])));
  const stored: Record<string, string> = {};
  // The config directory reaches only a Claude worker (getWorkerEnv), so only a Claude record keeps it.
  const keys: readonly string[] = agentType === 'claude'
    ? [...WORKER_MODEL_ENV_ALLOWLIST, ...CLAUDE_WORKER_ENV_ALLOWLIST, ...LAUNCH_SWITCH_ENV_ALLOWLIST, 'OMC_CLAUDE_CONFIG_DIR']
    : [...WORKER_MODEL_ENV_ALLOWLIST, ...LAUNCH_SWITCH_ENV_ALLOWLIST];
  for (const key of keys) {
    // The passthrough list is kept as the names that pass the launch check (worker-launch-ack.ts), so an entry that is not a name is not recorded.
    const value = key === 'OMC_TEAM_WORKER_ENV_PASSTHROUGH' ? passthrough.join(',') : env[key];
    if (!hasValue(value) || UNRECORDED_LAUNCH_ENV_KEYS.has(key) || passthrough.includes(key)) continue;
    // The reports switch reaches the worker only at 1 (getWorkerEnv), so only 1 is kept on the record.
    if (key === 'OMC_TEAM_WORKER_REPORTS' && value !== '1') continue;
    // The git prompt switch reaches the worker only at 1 (getWorkerEnv), so only 1 is kept on the record.
    if (key === 'OMC_GIT_NO_PROMPTS' && value !== '1') continue;
    if (key === 'ANTHROPIC_BASE_URL') {
      if (isAllowedLoopbackProxyUrl(value, loopbackProxyPortOf(env))) continue;
      if (!urlHasNoCredentials(value)) {
        namesOnly.add(key);
        continue;
      }
    }
    if (value.length > WORKER_LAUNCH_ENV_VALUE_MAX_LENGTH) {
      namesOnly.add(key);
      continue;
    }
    stored[key] = value;
  }
  // The lead's alert settings hold no secret (scripts/lib/worker-alert-env.cjs), so a Claude worker gets them back from the record on recovery.
  const leadAlert = agentType === 'claude' ? leadAlertSettings(env) : undefined;
  if (leadAlert !== undefined) {
    if (leadAlert.length > WORKER_LAUNCH_ENV_VALUE_MAX_LENGTH) namesOnly.add('OMC_WORKER_ALERT_LEAD');
    else stored.OMC_WORKER_ALERT_LEAD = leadAlert;
  }
  // The gateway header is a credential; it is recorded by name only, and only where getWorkerEnv would pass it to the worker.
  if (joinsAccountSession(agentType, env) && hasValue(env.ANTHROPIC_CUSTOM_HEADERS)) namesOnly.add('ANTHROPIC_CUSTOM_HEADERS');
  return { stored, namesOnly: [...namesOnly] };
}

function loopbackProxyPortOf(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.OMC_ALLOW_LOOPBACK_PROXY_PORT;
  return raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
}

export function parseCliOutput(agentType: CliAgentType, rawOutput: string): string {
  return getContract(agentType).parseOutput(rawOutput);
}

/**
 * Check if an agent type supports prompt/headless mode (bypasses TUI).
 */
export function isPromptModeAgent(agentType: CliAgentType): boolean {
  const contract = getContract(agentType);
  return !!contract.supportsPromptMode;
}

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
export function resolveClaudeWorkerModel(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  // When force-inherit routing is enabled, do not resolve/override worker model.
  // This preserves parent model inheritance and avoids alias normalization drift.
  if (env.OMC_ROUTING_FORCE_INHERIT === 'true') {
    return undefined;
  }

  // Only needed for non-standard providers
  if (!isBedrock(env) && !isVertexAI(env)) {
    return undefined;
  }

  // Direct model env vars — highest priority
  const directModel = [env.ANTHROPIC_MODEL, env.CLAUDE_MODEL]
    .map(value => value?.trim())
    .find(Boolean) ?? '';
  if (directModel) {
    return directModel;
  }

  // Fallback: Bedrock tier-specific env vars (default to sonnet tier)
  const bedrockModel = [env.CLAUDE_CODE_BEDROCK_SONNET_MODEL, env.ANTHROPIC_DEFAULT_SONNET_MODEL]
    .map(value => value?.trim())
    .find(Boolean) ?? '';
  if (bedrockModel) {
    return bedrockModel;
  }

  // OMC tier env vars
  const omcModel = env.OMC_MODEL_MEDIUM?.trim() ?? '';
  if (omcModel) {
    return omcModel;
  }

  return undefined;
}

/**
 * Resolve the default model for any team worker provider from the process
 * environment. Explicit routing/configured models are applied by callers
 * before this fallback; this helper only owns provider-specific env precedence.
 */
export function resolveDefaultWorkerModel(
  agentType: CliAgentType,
  env: NodeJS.ProcessEnv = process.env,
  defaults?: ExternalModelsDefaults,
): string | undefined {
  if (agentType === 'claude') return resolveClaudeWorkerModel(env);
  // A custom provider has no configured default model; its model comes from the role routing.
  if (!isBuiltinAgentType(agentType)) return undefined;
  // blackbox and openhands take no model option from OMC, so they have no default model key.
  if (agentType === 'blackbox' || agentType === 'openhands') return undefined;
  const providerConfigKeys: Record<Exclude<BuiltinAgentType, 'claude' | 'blackbox' | 'openhands'>, keyof ExternalModelsDefaults> = {
    codex: 'codexModel',
    gemini: 'geminiModel',
    antigravity: 'antigravityModel',
    grok: 'grokModel',
    cursor: 'cursorModel',
    opencode: 'opencodeModel',
  };
  const configuredValue = defaults?.[providerConfigKeys[agentType]];
  const configured = typeof configuredValue === 'string' ? configuredValue.trim() : undefined;
  if (configured) return configured;

  const providerName = agentType.toUpperCase();
  const envKeys = [
    `OMC_EXTERNAL_MODELS_DEFAULT_${providerName}_MODEL`,
    `OMC_${providerName}_DEFAULT_MODEL`,
  ];
  for (const key of envKeys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Keep persisted provider defaults to trimmed, non-sensitive model names. */
export function normalizeExternalModelsDefaults(defaults?: ExternalModelsDefaults): ExternalModelsDefaults | undefined {
  if (!defaults || typeof defaults !== 'object') return undefined;
  const normalized: ExternalModelsDefaults = {};
  for (const key of ['codexModel', 'geminiModel', 'grokModel', 'antigravityModel', 'cursorModel', 'opencodeModel'] as const) {
    const value = defaults[key];
    if (typeof value === 'string' && value.trim()) normalized[key] = value.trim();
  }
  if (defaults.provider === 'codex' || defaults.provider === 'gemini' || defaults.provider === 'antigravity') {
    normalized.provider = defaults.provider;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Capture the effective provider defaults at team creation for env-removal parity. */
export function resolveExternalModelsDefaults(
  defaults?: ExternalModelsDefaults,
  env: NodeJS.ProcessEnv = process.env,
): ExternalModelsDefaults {
  const normalized = normalizeExternalModelsDefaults(defaults) ?? {};
  for (const [provider, key] of [
    ['CODEX', 'codexModel'], ['GEMINI', 'geminiModel'], ['GROK', 'grokModel'],
    ['CURSOR', 'cursorModel'], ['ANTIGRAVITY', 'antigravityModel'],
    ['OPENCODE', 'opencodeModel'],
  ] as const) {
    if (normalized[key]) continue;
    const value = [env[`OMC_EXTERNAL_MODELS_DEFAULT_${provider}_MODEL`], env[`OMC_${provider}_DEFAULT_MODEL`]]
      .map(candidate => candidate?.trim())
      .find(Boolean);
    if (value) normalized[key] = value;
  }
  return normalized;
}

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
export function isHeadlessSupportedOnPlatform(
  agentType: CliAgentType,
  _platform: NodeJS.Platform = process.platform,
): boolean {
  // All prompt-mode agents support headless on all platforms (agy 1.3.0+)
  return true;
}

/** Throw a clear, actionable error if the agent's headless mode is unsupported here. */
export function assertHeadlessSupported(agentType: CliAgentType): void {
  if (!isHeadlessSupportedOnPlatform(agentType)) {
    throw new Error(
      `CLI agent '${agentType}' headless/prompt mode is not supported on Windows: ` +
      `\`agy --print\` takes the prompt as an argv value (it cannot read stdin) and has ` +
      `known upstream Windows \`-p\` limitations. Run '${agentType}' team workers on ` +
      `macOS/Linux, or use the 'gemini' provider on Windows.`,
    );
  }
}

export function getPromptModeArgs(agentType: CliAgentType, instruction: string): string[] {
  const contract = getContract(agentType);
  if (!contract.supportsPromptMode) {
    return [];
  }
  // Centralized platform guard: refuse unsupported headless paths (e.g. antigravity
  // on Windows) before building `-p <prompt>`, so the team path fails clearly here
  // instead of attempting an unreliable argv spawn that fails/hangs opaquely.
  assertHeadlessSupported(agentType);
  // If a flag is defined (e.g. gemini's '-p'), prepend it; otherwise the
  // instruction is passed as a positional argument (e.g. codex [PROMPT]).
  if (contract.promptModeFlag) {
    return [contract.promptModeFlag, instruction];
  }
  return [instruction];
}
