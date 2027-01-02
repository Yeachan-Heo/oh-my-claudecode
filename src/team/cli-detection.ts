// Re-exports from model-contract.ts for backward compatibility
// and additional CLI detection utilities
export { isCliAvailable, validateCliAvailable, getContract, type CliAgentType } from './model-contract.js';

import {
  assertHeadlessSupported,
  clearResolvedPathCache,
  resolveValidatedBinaryPath,
  type CliAgentType,
} from './model-contract.js';

import { existsSync } from 'fs';
import path from 'path';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'child_process';

export interface CliInfo {
  available: boolean;
  version?: string;
  path?: string;
}

/** The narrow diagnostic result used by doctor-facing callers. */
export interface CliProbeResult {
  found: boolean;
  path?: string;
  version?: string;
  error?: string;
}

interface ProbeExecutionResult extends CliProbeResult {
  /** True only when the version child (direct or COMSPEC) exited with status 0. */
  versionExitedZero: boolean;
}

export type SpawnResult = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  error?: NodeJS.ErrnoException;
};

type PathFlavor = typeof path.posix;

type PlatformModel = {
  isWindows: boolean;
  finder: 'which' | 'where.exe';
  pathFlavor: PathFlavor;
};

const RESOLVE_TIMEOUT_MS = 5000;
const VERSION_TIMEOUT_MS = 3000;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const SAFE_BINARY_NAME = /^[A-Za-z0-9._-]+$/;
// Unicode letters, combining marks, digits, space, and these characters: . _ ( ) ' @ + , = $ ~ -
// Every caller places this path inside double quotes in a cmd.exe command tail, where these characters are literal.
// Percent, exclamation, double quote, line breaks, and & | < > ^ stay rejected.
const SAFE_BATCH_PATH = /^[A-Za-z]:\\(?:[\p{L}\p{M}\p{N} ._()'@+,=$~-]+\\)*[\p{L}\p{M}\p{N} ._()'@+,=$~-]+\.(?:cmd|bat)$/iu;
const SAFE_BATCH_ARGUMENT = /^[A-Za-z0-9._-]+$/;
const VALID_BATCH_EXTENSIONS = new Set(['.cmd', '.bat']);
const ADMITTED_BATCH_START_ERRORS = new Set(['ENOENT', 'UNKNOWN', 'EINVAL']);
const DEFAULT_COMSPEC = 'C:\\Windows\\System32\\cmd.exe';

const INVALID_BINARY_ERROR = 'invalid CLI name';
const RESOLVER_ERROR = 'CLI resolver failed';
const VERSION_ERROR = 'version probe failed';
const VERSION_NO_OUTPUT_ERROR = 'version probe returned no output';
const UNSAFE_BATCH_ERROR = 'version probe skipped: batch path is not literal-safe';

function platformModel(platform: NodeJS.Platform): PlatformModel {
  const isWindows = platform === 'win32';
  return {
    isWindows,
    finder: isWindows ? 'where.exe' : 'which',
    pathFlavor: isWindows ? path.win32 : path.posix,
  };
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return value == null ? '' : String(value);
}

function firstNonblankLine(value: unknown): string | undefined {
  for (const line of asText(value).split(/\r\n|\n|\r/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function isValidBinaryName(binary: string): boolean {
  return typeof binary === 'string' && SAFE_BINARY_NAME.test(binary);
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function resolveCliPath(binary: string, model: PlatformModel): string | undefined {
  let result: SpawnResult;
  try {
    result = spawnSync(model.finder, [binary], {
      timeout: RESOLVE_TIMEOUT_MS,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    }) as SpawnResult;
  } catch {
    return undefined;
  }

  // A finder error, timeout, signal, or nonzero exit is a resolution failure.
  if (result.error || result.signal || result.status !== 0) return undefined;

  const stdout = asText(result.stdout);
  const candidates: string[] = [];
  for (const line of stdout.split(/\r\n|\n|\r/)) {
    const candidate = line.trim();
    if (candidate && model.pathFlavor.isAbsolute(candidate)) candidates.push(candidate);
  }
  if (candidates.length === 0) return undefined;

  if (model.isWindows) {
    const pathExtensions = new Set(
      (process.env.PATHEXT ?? DEFAULT_PATHEXT)
        .split(';')
        .map((extension) => extension.trim().toLowerCase())
        .filter(Boolean),
    );
    const preferredCandidate = candidates.find((candidate) =>
      pathExtensions.has(model.pathFlavor.extname(candidate).toLowerCase()),
    );
    if (preferredCandidate) return preferredCandidate;
  }

  return candidates[0];
}

function directVersionOptions(): SpawnSyncOptionsWithStringEncoding {
  return {
    timeout: VERSION_TIMEOUT_MS,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  };
}

export function isLiteralSafeBatchPath(resolvedPath: string): boolean {
  return SAFE_BATCH_PATH.test(resolvedPath);
}

function isBatchPath(resolvedPath: string, model: PlatformModel): boolean {
  if (!model.isWindows) return false;
  const extension = model.pathFlavor.extname(resolvedPath).toLowerCase();
  return VALID_BATCH_EXTENSIONS.has(extension);
}

function isValidatedComspec(candidate: string | undefined): candidate is string {
  if (!candidate || /[\0\r\n]/.test(candidate) || /[\\/]$/.test(candidate)) return false;
  if (!path.win32.isAbsolute(candidate)) return false;
  return path.win32.basename(candidate).toLowerCase() === 'cmd.exe';
}

function validatedComspec(): string | undefined {
  const configured = process.env.ComSpec ?? process.env.COMSPEC;
  if (isValidatedComspec(configured)) return configured;
  try {
    if (existsSync(DEFAULT_COMSPEC) && isValidatedComspec(DEFAULT_COMSPEC)) return DEFAULT_COMSPEC;
  } catch {
    // An unavailable filesystem probe only disables optional enrichment.
  }
  return undefined;
}

function canUseBatchFallback(
  resolvedPath: string,
  directResult: SpawnResult,
  model: PlatformModel,
): boolean {
  if (!model.isWindows || !isBatchPath(resolvedPath, model)) return false;
  if (directResult.status !== null || directResult.signal !== null || !directResult.error) return false;
  return ADMITTED_BATCH_START_ERRORS.has(errorCode(directResult.error) ?? '');
}

/**
 * Runs a batch file through the validated COMSPEC. The arguments must be literal words, so the raw command tail
 * needs no quoting beyond the path. Returns undefined when COMSPEC or the arguments are unusable.
 */
function runBatchCommand(resolvedPath: string, args: readonly string[], timeoutMs: number): SpawnResult | undefined {
  const comspec = validatedComspec();
  if (!comspec) return undefined;
  if (!args.every((arg) => SAFE_BATCH_ARGUMENT.test(arg))) return undefined;

  // cmd.exe parses the raw command tail itself. The closed path grammar and literal words make
  // this fixed payload safe to pass verbatim and avoids Node re-quoting it.

  try {
    return spawnSync(
      comspec,
      ['/d', '/v:off', '/s', '/c', `""${resolvedPath}" ${args.join(' ')}"`],
      {
        timeout: timeoutMs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: process.env,
      },
    ) as SpawnResult;
  } catch {
    return undefined;
  }
}

function runBatchVersion(resolvedPath: string): SpawnResult | undefined {
  return runBatchCommand(resolvedPath, ['--version'], VERSION_TIMEOUT_MS);
}

function failedVersionResult(resolvedPath: string, error = VERSION_ERROR): ProbeExecutionResult {
  return {
    found: true,
    path: resolvedPath,
    error,
    versionExitedZero: false,
  };
}

function successfulVersionResult(
  resolvedPath: string,
  result: SpawnResult,
): ProbeExecutionResult {
  const version = firstNonblankLine(result.stdout);
  if (!version) {
    return {
      found: true,
      path: resolvedPath,
      error: VERSION_NO_OUTPUT_ERROR,
      versionExitedZero: true,
    };
  }
  return {
    found: true,
    path: resolvedPath,
    version,
    versionExitedZero: true,
  };
}

function publicProbeResult(result: ProbeExecutionResult): CliProbeResult {
  return {
    found: result.found,
    ...(result.path === undefined ? {} : { path: result.path }),
    ...(result.version === undefined ? {} : { version: result.version }),
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

function executeResolvedCliProbe(
  resolvedPath: string,
  model: PlatformModel,
): ProbeExecutionResult {
  let directResult: SpawnResult;
  try {
    directResult = spawnSync(resolvedPath, ['--version'], directVersionOptions()) as SpawnResult;
  } catch {
    return failedVersionResult(resolvedPath);
  }

  if (directResult.status === 0 && !directResult.signal) {
    return successfulVersionResult(resolvedPath, directResult);
  }

  if (canUseBatchFallback(resolvedPath, directResult, model)) {
    if (!isLiteralSafeBatchPath(resolvedPath)) {
      return failedVersionResult(resolvedPath, UNSAFE_BATCH_ERROR);
    }

    const batchResult = runBatchVersion(resolvedPath);
    if (!batchResult || batchResult.status !== 0 || batchResult.signal) {
      return failedVersionResult(resolvedPath);
    }
    return successfulVersionResult(resolvedPath, batchResult);
  }

  return failedVersionResult(resolvedPath);
}

function executeCliProbe(binary: string, platform: NodeJS.Platform): ProbeExecutionResult {
  if (!isValidBinaryName(binary)) {
    return { found: false, error: INVALID_BINARY_ERROR, versionExitedZero: false };
  }

  const model = platformModel(platform);
  const resolvedPath = resolveCliPath(binary, model);
  if (!resolvedPath) {
    return { found: false, error: RESOLVER_ERROR, versionExitedZero: false };
  }

  return executeResolvedCliProbe(resolvedPath, model);
}

/** Resolve a provider CLI and perform a bounded, shell-free optional version probe. */
export function probeCli(binary: string, platform: NodeJS.Platform = process.platform): CliProbeResult {
  return publicProbeResult(executeCliProbe(binary, platform));
}

/**
 * Runs a resolved CLI with fixed literal arguments, shell-free. A .cmd or .bat that Node refuses to start directly
 * is run through the validated COMSPEC, as the version probe does. When that fallback is not admitted, the direct
 * result is returned, so the caller sees the start error.
 */
export function runResolvedCli(resolvedPath: string, args: readonly string[], timeoutMs: number): SpawnResult {
  const model = platformModel(process.platform);
  let direct: SpawnResult;
  try {
    direct = spawnSync(resolvedPath, args, {
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    }) as SpawnResult;
  } catch (error) {
    return { status: null, signal: null, error: error as NodeJS.ErrnoException };
  }

  if (!canUseBatchFallback(resolvedPath, direct, model) || !isLiteralSafeBatchPath(resolvedPath)) return direct;
  return runBatchCommand(resolvedPath, args, timeoutMs) ?? direct;
}

/** Resolve the executable for a fresh team launch, before optional diagnostics. */
export function resolvePreflightBinaryPath(agentType: CliAgentType): { path: string } {
  assertHeadlessSupported(agentType);
  clearResolvedPathCache();
  return { path: resolveValidatedBinaryPath(agentType) };
}

export function probeTeamCli(agentType: CliAgentType): CliProbeResult {
  let resolvedPath: string;
  try {
    resolvedPath = resolvePreflightBinaryPath(agentType).path;
  } catch (error) {
    return { found: false, error: error instanceof Error ? error.message : String(error) };
  }
  return publicProbeResult(executeResolvedCliProbe(resolvedPath, platformModel(process.platform)));
}

/**
 * Legacy detector projection. `available` intentionally remains tied to a
 * status-zero version process rather than to successful path resolution.
 */
export function detectCli(binary: string): CliInfo {
  const result = executeCliProbe(binary, process.platform);
  if (!result.versionExitedZero) return { available: false };

  return {
    available: true,
    version: result.version ?? '',
    path: result.path,
  };
}

export function detectAllClis(): Record<string, CliInfo> {
  return {
    claude: detectCli('claude'),
    codex: detectCli('codex'),
    gemini: detectCli('gemini'),
    cursor: detectCli('cursor-agent'),
    grok: detectCli('grok'),
    antigravity: detectCli('agy'),
    opencode: detectCli('opencode'),
    blackbox: detectCli('blackbox'),
    openhands: detectCli('openhands'),
  };
}
