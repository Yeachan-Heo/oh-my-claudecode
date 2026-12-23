import { spawnSync } from 'child_process';
import { realpathSync } from 'fs';
import { isAbsolute, normalize, sep, win32 as win32Path } from 'path';
import { validateTeamName } from './team-name.js';
import { normalizeToCcAlias } from '../features/delegation-enforcer.js';
import { isBedrock, isVertexAI, isProviderSpecificModelId } from '../config/models.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { isWorkerBinaryAttestation } from './binary-attestation.js';
import { isDefaultClaudeConfigDirPath } from '../installer/mcp-registry.js';
import type { WorkerLaunchDescriptor } from './types.js';
import type { CliHome, ExternalModelsDefaults } from '../shared/types.js';
import { resolveWorkerPermission, type WorkerPermission } from './worker-permissions.js';

export type CliAgentType = 'claude' | 'codex' | 'gemini' | 'cursor' | 'grok' | 'antigravity';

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
  buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags?: string[], permission?: WorkerPermission): string[];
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
  extraFlags?: string[];
  /** Role of the worker (an agent name) for its permission profile. */
  role?: string;
  /** Team state root; a guarded worker may write its state there. */
  stateRoot?: string;
  /** CLI account of the worker; its CLI home holds the Codex policy a probe reads and the MCP servers a read role switches off. */
  cliHome?: CliHome;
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

  const stdout = result.stdout?.toString().trim() ?? '';
  const candidates = stdout.split('\n').map(line => line.trim()).filter(Boolean);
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
};

/**
 * Detect parent launch env for Claude Code API-key auth.
 *
 * Claude Code's `--dangerously-skip-permissions` only bypasses permission
 * prompts. When an API key is present, `--bare` is needed to avoid the
 * interactive OAuth/session login path for team worker panes.
 */
export function shouldUseClaudeBareMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim().length > 0;
}

const CONTRACTS: Record<CliAgentType, CliAgentContract> = {
  claude: {
    agentType: 'claude',
    binary: 'claude',
    installInstructions: 'Install Claude CLI: https://claude.ai/download',
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = [], permission?: WorkerPermission): string[] {
      const profile = permission && permission.mode !== 'bypass' ? permission : undefined;
      const args = profile ? [...profile.flags] : ['--dangerously-skip-permissions'];
      if (shouldUseClaudeBareMode() && !extraFlags.includes('--bare')) {
        args.push('--bare');
      }
      if (model) {
        // Provider-specific model IDs (Bedrock, Vertex) must be passed as-is.
        // Normalizing them to aliases like "sonnet" causes Claude Code to expand
        // them to Anthropic API names (claude-sonnet-5) which are invalid on
        // these providers. (issue #1695)
        const resolved = isProviderSpecificModelId(model) ? model : normalizeToCcAlias(model);
        args.push('--model', resolved);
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
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = [], permission?: WorkerPermission): string[] {
      const profile = permission && permission.mode !== 'bypass' ? permission : undefined;
      const args = profile ? [...profile.flags] : ['--dangerously-bypass-approvals-and-sandbox'];
      if (model) args.push('--model', model);
      if (reasoningEffort) {
        args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      }
      return [...args, ...(profile ? withoutWideningFlags(extraFlags) : extraFlags)];
    },
    parseOutput(rawOutput: string): string {
      // Codex outputs JSONL — extract the last assistant message
      const lines = rawOutput.trim().split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed.type === 'message' && parsed.role === 'assistant') {
            return parsed.content ?? rawOutput;
          }
          if (parsed.type === 'result' || parsed.output) {
            return parsed.output ?? parsed.result ?? rawOutput;
          }
        } catch {
          // not JSON, skip
        }
      }
      return rawOutput.trim();
    },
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
};

export function getContract(agentType: CliAgentType): CliAgentContract {
  const contract = CONTRACTS[agentType];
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
  return CONTRACTS[agentType].binary;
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

    const lines = result.stdout
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean) ?? [];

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
}

export function resolveValidatedBinaryPath(agentType: CliAgentType): string {
  const contract = getContract(agentType);
  return resolveCliBinaryPath(contract.binary);
}

export function buildLaunchArgs(agentType: CliAgentType, config: WorkerLaunchConfig): string[] {
  const permission = resolveWorkerPermission({
    agentType,
    role: config.role,
    workerName: config.workerName,
    cwd: config.cwd,
    stateRoot: config.stateRoot,
    outputFile: config.output_file,
    cliHome: config.cliHome,
  });
  return getContract(agentType).buildLaunchArgs(config.model, config.reasoningEffort, config.extraFlags, permission);
}

export function buildWorkerArgv(agentType: CliAgentType, config: WorkerLaunchConfig): string[] {
  validateTeamName(config.teamName);
  const contract = getContract(agentType);
  const binary = config.resolvedBinaryPath
    ? (() => {
        validateBinaryRef(config.resolvedBinaryPath);
        if (isWorkerDescriptorTrustCheckEnabled() && isUntrustedBinaryLocation(config.resolvedBinaryPath)) {
          throw new Error(`Resolved CLI binary '${contract.binary}' to untrusted location: ${config.resolvedBinaryPath}`);
        }
        return config.resolvedBinaryPath;
      })()
    : resolveBinaryPath(contract.binary);
  const args = buildLaunchArgs(agentType, config);
  return [binary, ...args];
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
    || (descriptor.binary_attestation !== undefined && !isWorkerBinaryAttestation(descriptor.binary_attestation))) {
    throw new Error('Invalid worker launch descriptor');
  }
  if (isWorkerDescriptorTrustCheckEnabled() && isUntrustedBinaryLocation(descriptor.binary)) {
    throw new Error(`Worker launch descriptor binary '${descriptor.binary}' is in an untrusted location`);
  }
  getContract(descriptor.provider as CliAgentType);
  const args = descriptor.provider === 'cursor'
    ? [
        '--force',
        '--trust',
        ...descriptor.args.filter(flag => !['--force', '-f', '--yolo', '--trust'].includes(flag)),
      ]
    : [...descriptor.args];
  return {
    schema_version: 1,
    provider: descriptor.provider as CliAgentType,
    model: descriptor.model,
    binary: descriptor.binary,
    args,
    ...(descriptor.binary_attestation ? { binary_attestation: descriptor.binary_attestation } : {}),
  };
}

export function buildValidatedWorkerLaunchDescriptor(
  agentType: CliAgentType,
  config: WorkerLaunchConfig,
  appendedArgs: readonly string[] = [],
): WorkerLaunchDescriptor {
  const [binary, ...args] = buildWorkerArgv(agentType, config);
  // Claude's variadic options take lists, so a positional prompt after them would be read as one more rule, directory
  // or path. `--` ends the lists. This guard is defensive: no current caller appends a prompt for claude, and launches
  // without a variadic option keep their argv.
  const listEnd = agentType === 'claude' && appendedArgs.length > 0
    && args.some(arg => CLAUDE_VARIADIC_OPTIONS.has(arg)) ? ['--'] : [];
  return validateWorkerLaunchDescriptor({
    schema_version: 1,
    provider: agentType,
    model: config.model ?? null,
    binary,
    args: [...args, ...listEnd, ...appendedArgs],
  });
}

export function buildWorkerCommand(agentType: CliAgentType, config: WorkerLaunchConfig): string {
  return buildWorkerArgv(agentType, config)
    .map((part) => `'${part.replace(/'/g, `'\"'\"'`)}'`)
    .join(' ');
}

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

// The account session of the lead (the seven keys that provider-accounts-launch adds to its settings file, ANTHROPIC_BASE_URL is
// in the shared list): a Claude worker of the account pool joins the same gateway session. The client token is a gateway token, not an account key.
const CLAUDE_WORKER_ENV_ALLOWLIST = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_EFFORT_LEVEL',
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

export function getWorkerEnv(
  teamName: string,
  workerName: string,
  agentType: CliAgentType,
  env: NodeJS.ProcessEnv = process.env,
  role?: string,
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
  // The PR flow is a team-wide policy: the worker's git guard reads it (scripts/lib/pr-flow-guard.mjs).
  if (env.OMC_TEAM_PR_FLOW === '1') {
    workerEnv.OMC_TEAM_PR_FLOW = '1';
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
    // A lead started by the provider launcher has its config directory in OMC_CLAUDE_CONFIG_DIR: CLAUDE_CONFIG_DIR is scrubbed from its
    // subprocesses. The worker takes it from there, as src/utils/config-dir.ts does, but only when it is not the default ~/.claude: with the
    // variable set to the default, the worker would read <dir>/.claude.json instead of ~/.claude.json (see mcp-registry.ts).
    const leadConfigDir = env.OMC_CLAUDE_CONFIG_DIR;
    if (workerEnv.CLAUDE_CONFIG_DIR === undefined && typeof leadConfigDir === 'string' && leadConfigDir.length > 0 && !isDefaultClaudeConfigDirPath(leadConfigDir)) {
      workerEnv.CLAUDE_CONFIG_DIR = leadConfigDir;
    }
  }

  return workerEnv;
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
  const providerConfigKeys: Record<Exclude<CliAgentType, 'claude'>, keyof ExternalModelsDefaults> = {
    codex: 'codexModel',
    gemini: 'geminiModel',
    antigravity: 'antigravityModel',
    grok: 'grokModel',
    cursor: 'cursorModel',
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
  for (const key of ['codexModel', 'geminiModel', 'grokModel', 'antigravityModel', 'cursorModel'] as const) {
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
