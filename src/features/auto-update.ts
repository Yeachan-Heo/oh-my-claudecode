/**
 * Auto-Update System
 *
 * Provides version checking and auto-update functionality for oh-my-claudecode.
 *
 * Features:
 * - Check for new versions from GitHub releases
 * - Download and install updates automatically
 * - Store version metadata for installed components
 * - Configurable update notifications
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { execSync, execFileSync, spawnSync, type SpawnSyncOptions } from 'child_process';
import { TaskTool } from '../hooks/beads-context/types.js';
import { compareVersions as compareSemver } from '../utils/semver-compare.js';
import {
  install as installOmc,
  HOOKS_DIR,
  getInstalledOmcPluginRoots,
  isProjectScopedPlugin,
  isRunningAsPlugin,
  copyPluginSyncPayload,
  syncInstalledPluginPayload,
} from '../installer/index.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { getGlobalOmcStatePath, purgeStalePluginCacheVersions } from '../utils/paths.js';
import type { NotificationConfig } from '../notifications/types.js';
import { isAutoUpdateDisabled } from '../lib/security-config.js';
import { acquireFileLock, releaseFileLock, type FileLockHandle } from '../lib/file-lock.js';
import { quoteForCmd } from '../cli/tmux-utils.js';
import { OMC_CONFIG_FILE_REL } from '../lib/paths.js';
// Static import: after an npm install this process still runs the old code, so the telemetry module must already be loaded.
import { emitUpdateTelemetry, flushUpdateTelemetry } from '../../scripts/lib/update-telemetry.mjs';

/** GitHub repository information */
export const REPO_OWNER = 'Yeachan-Heo';
export const REPO_NAME = 'oh-my-claudecode';
export const GITHUB_API_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}`;
export const GITHUB_RAW_URL = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}`;

const CLAUDE_CODE_NPM_PACKAGE = '@anthropic-ai/claude-code';

interface GlobalClaudeCodeInstall {
  status: 'present' | 'absent' | 'unknown';
  version?: string;
  installMethod?: 'npm' | 'native' | 'manual';
  binaryPath?: string;
  error?: string;
}

const UPDATE_RECONCILE_TIMEOUT_MS = 600000;
const NPM_INSTALL_TIMEOUT_MS = 600000;
// The unattended path runs in the detached `omc update --background` process, which holds the update lock while it runs. These bounds
// keep a stuck npm or reconcile from holding that lock for long.
const UNATTENDED_UPDATE_RECONCILE_TIMEOUT_MS = 60000;
const UNATTENDED_NPM_INSTALL_TIMEOUT_MS = 120000;

function npmExecOptions(verbose: boolean, timeoutMs: number): {
  encoding: 'utf-8';
  stdio: 'inherit' | 'pipe';
  timeout: number;
  windowsHide?: boolean;
} {
  return {
    encoding: 'utf-8',
    stdio: verbose ? 'inherit' : 'pipe',
    timeout: timeoutMs,
    ...(process.platform === 'win32' ? { windowsHide: true } : {}),
  };
}

function assertSafeNpmPackageSpec(packageSpec: string): void {
  if (!/^[A-Za-z0-9@._~+/-]+$/.test(packageSpec)) {
    throw new Error(`Unsafe npm package spec: ${packageSpec}`);
  }
}

function npmInstallGlobalPackage(packageSpec: string, verbose: boolean, timeoutMs: number): void {
  assertSafeNpmPackageSpec(packageSpec);
  if (process.platform === 'win32') {
    execSync(`npm install -g ${packageSpec}`, npmExecOptions(verbose, timeoutMs));
    return;
  }

  execFileSync('npm', ['install', '-g', packageSpec], npmExecOptions(verbose, timeoutMs));
}

function parseClaudeCodeVersion(output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)?.[1];
}

function getFirstResolvedBinaryPath(output: string, binaryName: string): string {
  const resolved = output
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);

  if (!resolved) {
    throw new Error(`Unable to resolve ${binaryName} binary path`);
  }

  return resolved;
}

function resolveClaudeBinaryPath(): string | undefined {
  try {
    if (process.platform === 'win32') {
      return getFirstResolvedBinaryPath(execFileSync('where.exe', ['claude'], {
        encoding: 'utf-8',
        stdio: 'pipe',
        timeout: 5000,
        windowsHide: true,
      }), 'claude');
    }

    return getFirstResolvedBinaryPath(execSync('command -v claude 2>/dev/null || which claude 2>/dev/null', {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }), 'claude');
  } catch {
    return undefined;
  }
}

function detectClaudeCodeFromBinary(npmRoot?: string): GlobalClaudeCodeInstall {
  try {
    const versionOutput = String(execFileSync('claude', ['--version'], {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 10000,
      ...(process.platform === 'win32' ? { shell: true, windowsHide: true } : {}),
    }) ?? '');
    const binaryPath = resolveClaudeBinaryPath();
    const version = parseClaudeCodeVersion(versionOutput);
    if (!version && !binaryPath) {
      return { status: 'unknown', error: 'claude --version returned no parseable version and binary path could not be resolved' };
    }

    const normalizedBinaryPath = binaryPath?.replace(/\\/g, '/').toLowerCase();
    const normalizedNpmRoot = npmRoot?.replace(/\\/g, '/').toLowerCase();
    const isNpmBinary = Boolean(
      normalizedBinaryPath &&
      normalizedNpmRoot &&
      normalizedBinaryPath.startsWith(normalizedNpmRoot.replace(/\/node_modules$/, '')),
    );

    return {
      status: 'present',
      version,
      installMethod: isNpmBinary ? 'npm' : process.platform === 'win32' ? 'native' : 'manual',
      binaryPath,
    };
  } catch (error) {
    return {
      status: 'unknown',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function detectGlobalClaudeCodeInstall(): GlobalClaudeCodeInstall {
  let npmRoot: string | undefined;

  try {
    npmRoot = String(execSync('npm root -g', {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 10000,
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    }) ?? '').trim();
    if (!npmRoot) {
      const binaryInstall = detectClaudeCodeFromBinary();
      return binaryInstall.status === 'present'
        ? binaryInstall
        : { status: 'unknown', error: 'npm root -g returned an empty path' };
    }

    const packageJsonPath = join(npmRoot, '@anthropic-ai', 'claude-code', 'package.json');
    if (!existsSync(packageJsonPath)) {
      const binaryInstall = detectClaudeCodeFromBinary(npmRoot);
      return binaryInstall.status === 'present' ? binaryInstall : { status: 'absent' };
    }

    const packageJson = JSON.parse(String(readFileSync(packageJsonPath, 'utf-8') ?? '')) as {
      version?: unknown;
    };
    return {
      status: 'present',
      version: typeof packageJson.version === 'string' && packageJson.version.trim()
        ? packageJson.version.trim()
        : undefined,
      installMethod: 'npm',
    };
  } catch (error) {
    const binaryInstall = detectClaudeCodeFromBinary(npmRoot);
    if (binaryInstall.status === 'present') {
      return binaryInstall;
    }

    return {
      status: 'unknown',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function restoreGlobalClaudeCodeIfNeeded(
  beforeUpdate: GlobalClaudeCodeInstall,
  verbose: boolean,
  npmTimeoutMs: number,
): { restored: boolean } {
  if (beforeUpdate.status !== 'present' || beforeUpdate.installMethod !== 'npm') {
    return { restored: false };
  }

  if (detectGlobalClaudeCodeInstall().status === 'present') {
    return { restored: false };
  }

  const versionSuffix = beforeUpdate.version ? `@${beforeUpdate.version}` : '@latest';
  const packageSpec = `${CLAUDE_CODE_NPM_PACKAGE}${versionSuffix}`;

  if (verbose) {
    console.log(`[omc update] Restoring global ${packageSpec} after npm update...`);
  }

  npmInstallGlobalPackage(packageSpec, verbose, npmTimeoutMs);

  const afterRestore = detectGlobalClaudeCodeInstall();
  if (afterRestore.status !== 'present') {
    throw new Error(`Global ${CLAUDE_CODE_NPM_PACKAGE} was present before update but is still missing after restore`);
  }

  if (verbose) {
    console.log(`[omc update] Restored global ${CLAUDE_CODE_NPM_PACKAGE}`);
  }

  return { restored: true };
}

/**
 * Best-effort sync of the Claude Code marketplace clone.
 * The marketplace clone at ~/.claude/plugins/marketplaces/omc/ is used by
 * Claude Code to populate the plugin cache. If it's stale, `/plugin install`
 * and cache rebuilds reinstall old versions. (See #506)
 */
function syncMarketplaceClone(verbose: boolean = false): { ok: boolean; message: string } {
  const marketplacePath = join(getClaudeConfigDir(), 'plugins', 'marketplaces', 'omc');
  if (!existsSync(marketplacePath)) {
    return { ok: true, message: 'Marketplace clone not found; skipping' };
  }

  const stdio = verbose ? 'inherit' : 'pipe';
  const execOpts = { encoding: 'utf-8' as const, stdio: stdio as any, timeout: 60000, windowsHide: true };
  const queryExecOpts = { encoding: 'utf-8' as const, stdio: 'pipe' as const, timeout: 60000, windowsHide: true };

  try {
    execFileSync('git', ['-C', marketplacePath, 'fetch', '--all', '--prune'], execOpts);
  } catch (err) {
    return { ok: false, message: `Failed to fetch marketplace clone: ${err instanceof Error ? err.message : err}` };
  }

  try {
    execFileSync('git', ['-C', marketplacePath, 'checkout', 'main'], { ...execOpts, timeout: 15000 });
  } catch {
    // Fall through to explicit branch verification below.
  }

  let currentBranch = '';
  try {
    currentBranch = String(
      execFileSync('git', ['-C', marketplacePath, 'rev-parse', '--abbrev-ref', 'HEAD'], queryExecOpts) ?? ''
    ).trim();
  } catch (err) {
    return { ok: false, message: `Failed to inspect marketplace clone branch: ${err instanceof Error ? err.message : err}` };
  }

  if (currentBranch !== 'main') {
    return {
      ok: false,
      message: `Skipped marketplace clone update: expected branch main but found ${currentBranch || 'unknown'}`,
    };
  }

  let statusOutput = '';
  try {
    statusOutput = String(
      execFileSync('git', ['-C', marketplacePath, 'status', '--porcelain', '--untracked-files=normal'], queryExecOpts) ?? ''
    ).trim();
  } catch (err) {
    return { ok: false, message: `Failed to inspect marketplace clone status: ${err instanceof Error ? err.message : err}` };
  }

  if (statusOutput.length > 0) {
    return {
      ok: false,
      message: 'Skipped marketplace clone update: repo has local modifications; commit, stash, or clean it first',
    };
  }

  let aheadCount = 0;
  let behindCount = 0;
  try {
    const revListOutput = String(
      execFileSync('git', ['-C', marketplacePath, 'rev-list', '--left-right', '--count', 'HEAD...origin/main'], queryExecOpts) ?? ''
    ).trim();
    const [aheadRaw = '0', behindRaw = '0'] = revListOutput.split(/\s+/);
    aheadCount = Number.parseInt(aheadRaw, 10) || 0;
    behindCount = Number.parseInt(behindRaw, 10) || 0;
  } catch (err) {
    return { ok: false, message: `Failed to inspect marketplace clone divergence: ${err instanceof Error ? err.message : err}` };
  }

  if (aheadCount > 0) {
    return {
      ok: false,
      message: 'Skipped marketplace clone update: repo has local commits on main; manual reconciliation required',
    };
  }

  if (behindCount === 0) {
    return { ok: true, message: 'Marketplace clone already up to date' };
  }

  try {
    execFileSync('git', ['-C', marketplacePath, 'merge', '--ff-only', 'origin/main'], execOpts);
  } catch (err) {
    return { ok: false, message: `Failed to fast-forward marketplace clone: ${err instanceof Error ? err.message : err}` };
  }

  return { ok: true, message: 'Marketplace clone updated' };
}

function replaceLastPathSegmentPreservingSeparators(pathValue: string, nextSegment: string): string {
  const trimmed = pathValue.trim();
  if (!trimmed) {
    return trimmed;
  }

  const trailingSeparator = /[\\/]$/.test(trimmed) ? trimmed.slice(-1) : '';
  const withoutTrailingSeparator = trimmed.replace(/[\\/]+$/, '');
  const lastSeparatorIndex = Math.max(withoutTrailingSeparator.lastIndexOf('/'), withoutTrailingSeparator.lastIndexOf('\\'));

  if (lastSeparatorIndex < 0) {
    return `${nextSegment}${trailingSeparator}`;
  }

  return `${withoutTrailingSeparator.slice(0, lastSeparatorIndex + 1)}${nextSegment}${trailingSeparator}`;
}

/** Comparison key for the parent directory: separator style and case do not matter on Windows. */
function parentDirKey(pathValue: string): string {
  const normalized = pathValue.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const lastSeparatorIndex = normalized.lastIndexOf('/');
  return lastSeparatorIndex < 0 ? '' : normalized.slice(0, lastSeparatorIndex);
}

function deriveUpdatedPluginInstallPath(
  existingInstallPath: string | undefined,
  fallbackInstallPath: string,
  newVersion: string,
): string {
  if (existingInstallPath?.trim()) {
    const normalized = existingInstallPath.replace(/\\/g, '/').toLowerCase();
    if (normalized.includes('/plugins/cache/') && normalized.includes('/oh-my-claudecode/')) {
      const derivedInstallPath = replaceLastPathSegmentPreservingSeparators(existingInstallPath, newVersion);
      // Only reuse the existing entry when it sits under OMC's own plugin cache root.
      if (parentDirKey(derivedInstallPath).endsWith('/plugins/cache/omc/oh-my-claudecode')) {
        return derivedInstallPath;
      }
    }
  }

  return fallbackInstallPath;
}

function writeJsonAtomically(path: string, value: unknown): void {
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(tempPath, path);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup only; preserve the original registry on failure.
    }
    throw error;
  }
}

function syncInstalledPluginRegistryVersion(
  newVersion: string,
  fallbackInstallPath: string,
): { updated: boolean; errors: string[] } {
  const installedPluginsPath = join(getClaudeConfigDir(), 'plugins', 'installed_plugins.json');
  if (!existsSync(installedPluginsPath)) {
    return { updated: false, errors: [] };
  }

  try {
    const rawText = readFileSync(installedPluginsPath, 'utf-8');
    if (!rawText.trim()) {
      return { updated: false, errors: [] };
    }

    const raw = JSON.parse(rawText) as unknown;
    if (!raw || typeof raw !== 'object') {
      return { updated: false, errors: ['installed_plugins.json has unexpected top-level structure'] };
    }

    const root = raw as Record<string, unknown>;
    const pluginsValue = root.plugins && typeof root.plugins === 'object' ? root.plugins : root;
    const plugins = pluginsValue as Record<string, unknown>;
    let updated = false;

    for (const [pluginId, entriesValue] of Object.entries(plugins)) {
      const normalizedPluginId = pluginId.toLowerCase();
      const isOmcPlugin = normalizedPluginId === 'oh-my-claudecode@omc'
        || normalizedPluginId === 'oh-my-claudecode';
      if (!isOmcPlugin || !Array.isArray(entriesValue)) {
        continue;
      }

      for (const entry of entriesValue) {
        if (!entry || typeof entry !== 'object') {
          continue;
        }
        const pluginEntry = entry as Record<string, unknown>;
        const existingInstallPath = typeof pluginEntry.installPath === 'string' ? pluginEntry.installPath : undefined;
        // The recorded commit belongs to the old version; a new version has none until its next install.
        if (pluginEntry.version !== newVersion) delete pluginEntry.gitCommitSha;
        pluginEntry.version = newVersion;
        pluginEntry.installPath = deriveUpdatedPluginInstallPath(existingInstallPath, fallbackInstallPath, newVersion);
        updated = true;
      }
    }

    if (!updated) {
      return { updated: false, errors: [] };
    }

    writeJsonAtomically(installedPluginsPath, raw);
    return { updated: true, errors: [] };
  } catch (error) {
    return {
      updated: false,
      errors: [`Failed to update installed_plugins.json: ${error instanceof Error ? error.message : error}`],
    };
  }
}

function syncActivePluginCache(): { synced: boolean; errors: string[] } {
  const result = syncInstalledPluginPayload();

  if (result.synced) {
    console.log('[omc update] Synced plugin cache');
  }

  return result;
}

export function shouldBlockStandaloneUpdateInCurrentSession(): boolean {
  if (!isRunningAsPlugin()) {
    return false;
  }

  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT?.trim();
  if (entrypoint) {
    return true;
  }

  const sessionId = process.env.CLAUDE_SESSION_ID?.trim() || process.env.CLAUDECODE_SESSION_ID?.trim();
  if (sessionId) {
    return true;
  }

  return false;
}

export function syncPluginCache(verbose: boolean = false): { synced: boolean; skipped: boolean; activeRootsSynced: boolean; errors: string[] } {
  const pluginCacheRoot = join(getClaudeConfigDir(), 'plugins', 'cache', 'omc', 'oh-my-claudecode');
  if (!existsSync(pluginCacheRoot)) {
    return { synced: false, skipped: true, activeRootsSynced: false, errors: [] };
  }

  try {
    const npmRoot = String(execSync('npm root -g', {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 10000,
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    }) ?? '').trim();

    if (!npmRoot) {
      throw new Error('npm root -g returned an empty path');
    }

    const sourceRoot = join(npmRoot, 'oh-my-claude-sisyphus');
    const packageJsonPath = join(sourceRoot, 'package.json');
    const packageJsonRaw = String(readFileSync(packageJsonPath, 'utf-8') ?? '');
    const packageMetadata = JSON.parse(packageJsonRaw) as { version?: unknown };
    const version = typeof packageMetadata.version === 'string' ? packageMetadata.version.trim() : '';
    if (!version) {
      throw new Error(`Missing version in ${packageJsonPath}`);
    }

    const versionedPluginCacheRoot = join(pluginCacheRoot, version);
    mkdirSync(versionedPluginCacheRoot, { recursive: true });

    const result = copyPluginSyncPayload(sourceRoot, [versionedPluginCacheRoot]);
    let activeRootsSynced = false;

    if (result.errors.length > 0) {
      for (const error of result.errors) {
        console.warn(`[omc update] Plugin cache sync warning: ${error}`);
      }
    }

    if (result.synced && result.errors.length === 0) {
      // Keep Claude Code's plugin registry update after a successful cache copy.
      // If copying fails, installed_plugins.json is left untouched so sessions do
      // not point at a partially refreshed version directory.
      const registryResult = syncInstalledPluginRegistryVersion(version, versionedPluginCacheRoot);
      result.errors.push(...registryResult.errors);
      if (registryResult.updated && result.errors.length === 0) {
        const activeRoots = getInstalledOmcPluginRoots();
        activeRootsSynced = activeRoots.length > 0
          && activeRoots.every(root => resolve(root) === resolve(versionedPluginCacheRoot));
      }
      if (registryResult.updated && verbose) {
        console.log('[omc update] Updated Claude plugin registry');
      }
    }

    if (result.synced) {
      console.log('[omc update] Plugin cache synced');
    }

    return { ...result, skipped: false, activeRootsSynced };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (verbose) {
      console.warn(`[omc update] Plugin cache sync warning: ${message}`);
    } else {
      console.warn('[omc update] Plugin cache sync warning:', message);
    }
    return { synced: false, skipped: false, activeRootsSynced: false, errors: [message] };
  }
}

/**
 * Installation paths (respects CLAUDE_CONFIG_DIR env var at import time).
 * Functions resolve their files per call, so a later change to the env var is honored.
 */
export const CLAUDE_CONFIG_DIR = getClaudeConfigDir();
export const VERSION_FILE = join(CLAUDE_CONFIG_DIR, '.omc-version.json');
export const CONFIG_FILE = join(CLAUDE_CONFIG_DIR, OMC_CONFIG_FILE_REL);

function getVersionFilePath(): string {
  return join(getClaudeConfigDir(), '.omc-version.json');
}

function getConfigFilePath(): string {
  return join(getClaudeConfigDir(), OMC_CONFIG_FILE_REL);
}

/**
 * Stop hook callback configuration for file logging
 */
export interface StopCallbackFileConfig {
  enabled: boolean;
  /** File path with placeholders: {session_id}, {date}, {time} */
  path: string;
  /** Output format */
  format?: 'markdown' | 'json';
}

/**
 * Stop hook callback configuration for Telegram
 */
export interface StopCallbackTelegramConfig {
  enabled: boolean;
  /** Telegram bot token */
  botToken?: string;
  /** Chat ID to send messages to */
  chatId?: string;
  /** Optional tags/usernames to prefix in notifications */
  tagList?: string[];
}

/**
 * Stop hook callback configuration for Discord
 */
export interface StopCallbackDiscordConfig {
  enabled: boolean;
  /** Discord webhook URL */
  webhookUrl?: string;
  /** Optional tags/user IDs/roles to prefix in notifications */
  tagList?: string[];
}

/**
 * Stop hook callback configuration for Slack
 */
export interface StopCallbackSlackConfig {
  enabled: boolean;
  /** Slack incoming webhook URL */
  webhookUrl?: string;
  /** Optional tags/mentions to include in notifications */
  tagList?: string[];
}

/**
 * Stop hook callbacks configuration
 *
 * @deprecated Use `notifications` instead. Removal in the next major.
 */
export interface StopHookCallbacksConfig {
  file?: StopCallbackFileConfig;
  telegram?: StopCallbackTelegramConfig;
  discord?: StopCallbackDiscordConfig;
  slack?: StopCallbackSlackConfig;
}

/**
 * OMC configuration (stored in .omc-config.json)
 */
export interface OMCConfig {
  /** Whether silent auto-updates are enabled (opt-in for security) */
  silentAutoUpdate: boolean;
  /** When the configuration was set */
  configuredAt?: string;
  /** Configuration schema version */
  configVersion?: number;
  /** Preferred task management tool */
  taskTool?: TaskTool;
  /** Configuration for the selected task tool */
  taskToolConfig?: {
    /** Use beads-mcp instead of CLI */
    useMcp?: boolean;
    /** Inject usage instructions at session start (default: true) */
    injectInstructions?: boolean;
  };
  /** Whether initial setup has been completed (ISO timestamp) */
  setupCompleted?: string;
  /** Version of setup wizard that was completed */
  setupVersion?: string;
  /** Whether installer-detected legacy migration is pending */
  pendingLegacyMigration?: boolean;
  /**
   * Stop hook callback configuration (legacy, use notifications instead)
   *
   * @deprecated Use `notifications` instead. Removal in the next major.
   */
  stopHookCallbacks?: StopHookCallbacksConfig;
  /** Multi-platform lifecycle notification configuration */
  notifications?: NotificationConfig;
  /** Named notification profiles (keyed by profile name) */
  notificationProfiles?: Record<string, NotificationConfig>;
  /** Whether HUD statusline is enabled (default: true). Set to false to skip HUD installation. */
  hudEnabled?: boolean;
  /** Whether OMC may write/merge the global ~/.claude/CLAUDE.md on install, update and setup (default: true).
   *  Set to false to leave the global CLAUDE.md untouched. */
  claudeMdEnabled?: boolean;
  /** Whether to prompt for upgrade at session start when a new version is available (default: true).
   *  Set to false to show a passive notification instead of an interactive prompt. */
  autoUpgradePrompt?: boolean;
  /** Absolute path to the Node.js binary detected at setup time.
   *  Used by find-node.sh so hooks work for nvm/fnm users where node is not on PATH. */
  nodeBinary?: string;
  /** Anonymous update telemetry (off by default). OMC_TELEMETRY_URL overrides endpoint. */
  telemetry?: { enabled?: boolean; endpoint?: string };
}

/**
 * Read the OMC configuration
 */
export function getOMCConfig(): OMCConfig {
  const configFile = getConfigFilePath();
  if (!existsSync(configFile)) {
    // No config file = disabled by default for security
    return { silentAutoUpdate: false };
  }

  try {
    const content = readFileSync(configFile, 'utf-8');
    const config = JSON.parse(content) as OMCConfig;
    return {
      silentAutoUpdate: config.silentAutoUpdate === true,
      configuredAt: config.configuredAt,
      configVersion: config.configVersion,
      taskTool: config.taskTool,
      taskToolConfig: config.taskToolConfig,
      setupCompleted: config.setupCompleted,
      setupVersion: config.setupVersion,
      pendingLegacyMigration: config.pendingLegacyMigration,
      stopHookCallbacks: config.stopHookCallbacks,
      notifications: config.notifications,
      notificationProfiles: config.notificationProfiles,
      hudEnabled: config.hudEnabled,
      claudeMdEnabled: config.claudeMdEnabled,
      autoUpgradePrompt: config.autoUpgradePrompt,
      nodeBinary: config.nodeBinary,
      telemetry: config.telemetry,
    };
  } catch {
    // If config file is invalid, default to disabled for security
    return { silentAutoUpdate: false };
  }
}

/**
 * Check if silent auto-updates are enabled
 */
export function isSilentAutoUpdateEnabled(): boolean {
  if (isAutoUpdateDisabled()) return false;
  return getOMCConfig().silentAutoUpdate === true;
}

/**
 * Check if auto-upgrade prompt is enabled at session start
 * Returns true by default - users must explicitly opt out
 */
export function isAutoUpgradePromptEnabled(): boolean {
  return getOMCConfig().autoUpgradePrompt !== false;
}

/**
 * Version metadata stored after installation
 */
export interface VersionMetadata {
  /** Currently installed version */
  version: string;
  /** Installation timestamp */
  installedAt: string;
  /** Last update check timestamp */
  lastCheckAt?: string;
  /** Git commit hash if installed from source */
  commitHash?: string;
  /** Installation method: 'script' | 'npm' | 'source' */
  installMethod: 'script' | 'npm' | 'source';
}

/**
 * GitHub release information
 */
export interface ReleaseInfo {
  tag_name: string;
  name: string;
  published_at: string;
  html_url: string;
  body: string;
  prerelease: boolean;
  draft: boolean;
}

/**
 * Update check result
 */
export interface UpdateCheckResult {
  currentVersion: string | null;
  latestVersion: string;
  updateAvailable: boolean;
  releaseInfo: ReleaseInfo;
  releaseNotes: string;
}

/**
 * Update result
 */
export interface UpdateResult {
  success: boolean;
  previousVersion: string | null;
  newVersion: string;
  message: string;
  errors?: string[];
}

export interface UpdateReconcileResult {
  success: boolean;
  message: string;
  errors?: string[];
}

/**
 * Read the current version metadata
 */
export function getInstalledVersion(): VersionMetadata | null {
  const versionFile = getVersionFilePath();
  if (!existsSync(versionFile)) {
    // Try to detect version from package.json if installed via npm
    try {
      // Check if we can find the package in node_modules
      const result = execSync('npm list -g oh-my-claude-sisyphus --json', {
        encoding: 'utf-8',
        timeout: 5000,
        stdio: 'pipe'
      });
      const data = JSON.parse(result);
      if (data.dependencies?.['oh-my-claude-sisyphus']?.version) {
        return {
          version: data.dependencies['oh-my-claude-sisyphus'].version,
          installedAt: new Date().toISOString(),
          installMethod: 'npm'
        };
      }
    } catch {
      // Not installed via npm or command failed
    }
    return null;
  }

  try {
    const content = readFileSync(versionFile, 'utf-8');
    return JSON.parse(content) as VersionMetadata;
  } catch (error) {
    console.error('Error reading version file:', error);
    return null;
  }
}

/**
 * Save version metadata after installation/update
 */
export function saveVersionMetadata(metadata: VersionMetadata): void {
  const versionFile = getVersionFilePath();
  const dir = dirname(versionFile);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(versionFile, JSON.stringify(metadata, null, 2));
}

/**
 * Update the last check timestamp
 */
export function updateLastCheckTime(): void {
  const current = getInstalledVersion();
  if (current) {
    current.lastCheckAt = new Date().toISOString();
    saveVersionMetadata(current);
  }
}

function getGitHubUpdateToken(): string | null {
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  return token || null;
}

function getGitHubReleaseHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'oh-my-claudecode-updater'
  };

  const token = getGitHubUpdateToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  return headers;
}

function getHeader(response: Response, name: string): string | null {
  return response.headers?.get(name) ?? response.headers?.get(name.toLowerCase()) ?? null;
}

function formatRateLimitReset(resetHeader: string | null): string | null {
  if (!resetHeader) {
    return null;
  }

  const resetSeconds = Number.parseInt(resetHeader, 10);
  if (!Number.isFinite(resetSeconds) || resetSeconds <= 0) {
    return null;
  }

  return new Date(resetSeconds * 1000).toISOString();
}

async function formatGitHubReleaseFetchError(response: Response, usedToken: boolean): Promise<string> {
  let body = '';
  try {
    body = await response.text();
  } catch {
    body = '';
  }

  const remaining = getHeader(response, 'x-ratelimit-remaining');
  const resetAt = formatRateLimitReset(getHeader(response, 'x-ratelimit-reset'));
  const bodyLooksRateLimited = /rate limit|api rate limit|secondary rate/i.test(body);
  const isRateLimited =
    response.status === 429 ||
    (response.status === 403 && (remaining === '0' || bodyLooksRateLimited));

  if (!isRateLimited) {
    return `Failed to fetch release info: ${response.status} ${response.statusText}`;
  }

  const retrySuffix = resetAt ? ` Try again after ${resetAt}.` : '';
  const authHint = usedToken
    ? 'The configured GitHub token appears to be rate limited; verify the token or try again later.'
    : 'Set GH_TOKEN or GITHUB_TOKEN to use authenticated GitHub API requests and increase rate limits.';

  return `Failed to fetch release info: GitHub API rate limit exceeded (${response.status} ${response.statusText}). ${authHint}${retrySuffix}`;
}

/**
 * Fetch the latest release from GitHub
 */
export async function fetchLatestRelease(): Promise<ReleaseInfo> {
  const usedToken = getGitHubUpdateToken() !== null;
  const response = await fetch(`${GITHUB_API_URL}/releases/latest`, {
    headers: getGitHubReleaseHeaders()
  });

  if (response.status === 404) {
    // No releases found - try to get version from package.json in repo
    const pkgResponse = await fetch(`${GITHUB_RAW_URL}/main/package.json`, {
      headers: {
        'User-Agent': 'oh-my-claudecode-updater'
      }
    });

    if (pkgResponse.ok) {
      const pkg = await pkgResponse.json() as { version: string };
      return {
        tag_name: `v${pkg.version}`,
        name: `Version ${pkg.version}`,
        published_at: new Date().toISOString(),
        html_url: `https://github.com/${REPO_OWNER}/${REPO_NAME}`,
        body: 'No release notes available (fetched from package.json)',
        prerelease: false,
        draft: false
      };
    }

    throw new Error('No releases found and could not fetch package.json');
  }

  if (!response.ok) {
    throw new Error(await formatGitHubReleaseFetchError(response, usedToken));
  }

  return await response.json() as ReleaseInfo;
}

/**
 * Compare semantic versions
 * Returns: -1 if a < b, 0 if a == b, 1 if a > b
 */
export function compareVersions(a: string, b: string): number {
  return compareSemver(a, b);
}

export interface CheckForUpdatesOptions {
  /** Do not wait for telemetry sends; set by the silent paths that run inside the SessionStart hook. */
  background?: boolean;
}

/**
 * Check for available updates
 */
export async function checkForUpdates(options?: CheckForUpdatesOptions): Promise<UpdateCheckResult> {
  const installed = getInstalledVersion();
  const installMethod = installed?.installMethod;
  emitUpdateTelemetry({ event: 'update_check_started', installMethod });
  try {
    const result = await fetchUpdateCheck(installed);
    emitUpdateTelemetry({
      event: 'update_check_completed',
      installMethod,
      result: result.updateAvailable ? 'available' : 'up_to_date',
    });
    return result;
  } finally {
    if (!options?.background) await flushUpdateTelemetry();
  }
}

async function fetchUpdateCheck(installed: VersionMetadata | null): Promise<UpdateCheckResult> {
  const release = await fetchLatestRelease();

  const currentVersion = installed?.version ?? null;
  const latestVersion = release.tag_name.replace(/^v/, '');

  const updateAvailable = currentVersion === null || compareVersions(currentVersion, latestVersion) < 0;

  // Update last check time
  updateLastCheckTime();

  return {
    currentVersion,
    latestVersion,
    updateAvailable,
    releaseInfo: release,
    releaseNotes: release.body || 'No release notes available.'
  };
}

/**
 * Reconcile runtime state after update
 *
 * This is safe to run repeatedly and refreshes local runtime artifacts that may
 * lag behind an updated package or plugin cache.
 */
export function reconcileUpdateRuntime(options?: {
  verbose?: boolean;
  skipGracePeriod?: boolean;
  pluginCacheAlreadySynced?: boolean;
}): UpdateReconcileResult {
  const errors: string[] = [];
  const pluginCacheAlreadySynced = options?.pluginCacheAlreadySynced
    ?? (process.env.OMC_UPDATE_PLUGIN_CACHE_SYNCED === '1');

  const projectScopedPlugin = isProjectScopedPlugin();
  // Plugin installs execute hooks from <pluginRoot>/hooks/hooks.json. Re-running
  // the standalone settings.json hook merge during `omc update` re-injects the
  // legacy ~/.claude/hooks/* entries and causes duplicate hook execution.
  //
  // Reconciliation should still refresh shared installer artifacts (CLAUDE.md,
  // HUD, MCP registry, statusLine, etc.), but it must leave settings.json hook
  // ownership alone for plugin installs so the plugin hook manifest remains the
  // single source of truth.
  const shouldRefreshPluginHooks = false;

  if (!projectScopedPlugin) {
    try {
      if (!existsSync(HOOKS_DIR)) {
        mkdirSync(HOOKS_DIR, { recursive: true });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Failed to prepare hooks directory: ${message}`);
    }
  }

  try {
    const installResult = installOmc({
      force: true,
      verbose: options?.verbose ?? false,
      skipClaudeCheck: true,
      keepMissingStatusLine: true,
      forceHooks: shouldRefreshPluginHooks,
      refreshHooksInPlugin: shouldRefreshPluginHooks,
      ...(pluginCacheAlreadySynced ? { skipPluginPayloadSync: true } : {}),
    });

    if (!installResult.success) {
      errors.push(...installResult.errors);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`Failed to refresh installer artifacts: ${message}`);
  }

  if (!pluginCacheAlreadySynced) {
    try {
      const pluginSyncResult = syncActivePluginCache();
      if (pluginSyncResult.errors.length > 0) {
        errors.push(...pluginSyncResult.errors.map(err => `Plugin cache sync failed: ${err}`));
        if (options?.verbose) {
          for (const err of pluginSyncResult.errors) {
            console.warn(`[omc] Plugin cache sync error: ${err}`);
          }
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Plugin cache sync failed: ${message}`);
      if (options?.verbose) {
        console.warn(`[omc] Plugin cache sync error: ${message}`);
      }
    }
  }

  // Purge stale plugin cache versions (non-fatal)
  try {
    const purgeResult = purgeStalePluginCacheVersions({ skipGracePeriod: options?.skipGracePeriod });
    if (purgeResult.removed > 0 && options?.verbose) {
      console.log(`[omc] Purged ${purgeResult.removed} stale plugin cache version(s)`);
    }
    if (purgeResult.restored > 0 && options?.verbose) {
      console.log(`[omc] Restored ${purgeResult.restored} plugin cache version(s) from an interrupted relink`);
    }
    // Always surface purge errors and skipped backups, even without --verbose.
    // Both leave a version path that live sessions resolve through, so a silent
    // line here reads as a successful update while hooks are broken: a skipped
    // backup keeps the pinned path unusable for as long as its owner runs, and
    // forever if that pid was recycled by an unrelated process.
    // Kept non-fatal — reconciliation must not fail on best-effort cleanup.
    for (const skipped of purgeResult.skippedPaths) {
      console.warn(`[omc] Cache purge warning: left a backup to its running owner: ${skipped}`);
    }
    for (const err of purgeResult.errors) {
      console.warn(`[omc] Cache purge warning: ${err}`);
    }
  } catch {
    // Cache purge is best-effort; never block reconciliation
  }

  if (errors.length > 0) {
    return {
      success: false,
      message: 'Runtime reconciliation failed',
      errors,
    };
  }

  return {
    success: true,
    message: 'Runtime state reconciled successfully',
  };
}

function resolveOmcBinaryPath(): string {
  if (process.platform === 'win32') {
    return getFirstResolvedBinaryPath(execFileSync('where.exe', ['omc.cmd'], {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
      windowsHide: true,
    }), 'omc');
  }

  return getFirstResolvedBinaryPath(execSync('which omc 2>/dev/null || where omc 2>NUL', {
    encoding: 'utf-8',
    stdio: 'pipe',
    timeout: 5000,
  }), 'omc');
}

export interface PerformUpdateOptions {
  skipConfirmation?: boolean;
  verbose?: boolean;
  standalone?: boolean;
  clean?: boolean;
  unattended?: boolean;
  /** Do not wait for telemetry sends; set by the silent path that runs inside the SessionStart hook. */
  background?: boolean;
  /** Silent-path log file that receives the update-reconcile warnings (used with `unattended`). */
  logFile?: string;
}

/**
 * Download and execute the install script to perform an update
 *
 * Holds the shared update lock for the whole install and reconcile, so a silent auto-update and a manual `omc update` never run
 * at once. A busy lock installs nothing and says so. `omc update --check` does not reach this function.
 */
export async function performUpdate(options?: PerformUpdateOptions): Promise<UpdateResult> {
  const outcome = await takeUpdateInstallLock();
  if (outcome.state === 'busy') {
    return {
      success: false,
      previousVersion: getInstalledVersion()?.version ?? null,
      newVersion: 'unknown',
      message: busyLockMessage(),
    };
  }
  if (outcome.state === 'unavailable') {
    // The lock file cannot be created, so this is not a second update: install as before the lock existed, with one warning.
    console.warn(`[omc] Update lock unavailable (${outcome.reason}); installing without it.`);
    return performUpdateLocked(options);
  }
  try {
    return await performUpdateLocked(options);
  } finally {
    releaseFileLock(outcome.handle);
  }
}

type UpdateLockOutcome =
  | { state: 'held'; handle: FileLockHandle }
  | { state: 'busy' }
  | { state: 'unavailable'; reason: string };

// One attempt, no wait. A lock file that cannot be created (EACCES, EROFS, ENOSPC, a state path that is not a directory) is
// 'unavailable', not busy: the caller says why instead of claiming another update runs.
async function takeUpdateInstallLock(): Promise<UpdateLockOutcome> {
  const lockPath = updateInstallLockPath();
  try {
    const handle = await acquireFileLock(lockPath);
    return handle ? { state: 'held', handle } : { state: 'busy' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const cause = code ?? (error instanceof Error ? error.message : String(error));
    return { state: 'unavailable', reason: `${lockPath}: ${cause}` };
  }
}

// The lock sits in the global OMC state root, not in CLAUDE_CONFIG_DIR, so every config dir of this user shares one lock.
function updateInstallLockPath(): string {
  return getGlobalOmcStatePath('update-install.lock');
}

// The lock path is named so the user can see what holds it. A lock left by an interrupted update is reaped only after 30 s.
function busyLockMessage(): string {
  return `Another OMC update is already running in the background (silent auto-update or another \`omc update\`). Nothing was installed. Lock: ${updateInstallLockPath()}. If an earlier update was interrupted, wait 30 seconds and run \`omc update\` again.`;
}

// Caller holds the update lock.
async function performUpdateLocked(options?: PerformUpdateOptions): Promise<UpdateResult> {
  const installed = getInstalledVersion();
  const installMethod = installed?.installMethod;
  const blockedBySession = !options?.standalone && shouldBlockStandaloneUpdateInCurrentSession();
  emitUpdateTelemetry({ event: 'update_install_started', installMethod });
  try {
    const result = await runPerformUpdate(options, installed);
    if (result.success) {
      emitUpdateTelemetry({ event: 'update_install_completed', installMethod, result: 'installed' });
    } else {
      emitUpdateTelemetry({
        event: 'update_install_failed',
        installMethod,
        result: blockedBySession ? 'blocked_plugin_session' : 'failed',
      });
    }
    return result;
  } finally {
    if (!options?.background) await flushUpdateTelemetry();
  }
}

async function runPerformUpdate(
  options: PerformUpdateOptions | undefined,
  installed: VersionMetadata | null,
): Promise<UpdateResult> {
  const previousVersion = installed?.version ?? null;

  try {
    // Block npm update only from active Claude Code/plugin sessions.
    // Standalone terminals may inherit CLAUDE_PLUGIN_ROOT and should still update.
    if (shouldBlockStandaloneUpdateInCurrentSession() && !options?.standalone) {
      return {
        success: false,
        previousVersion,
        newVersion: 'unknown',
        message: 'Running inside an active Claude Code plugin session. Use "/plugin install oh-my-claudecode" to update, or pass --standalone to force npm update.',
      };
    }

    // Fetch the latest release to get the version
    const release = await fetchLatestRelease();
    const newVersion = release.tag_name.replace(/^v/, '');
    const claudeCodeBeforeUpdate = detectGlobalClaudeCodeInstall();
    const npmTimeoutMs = options?.unattended ? UNATTENDED_NPM_INSTALL_TIMEOUT_MS : NPM_INSTALL_TIMEOUT_MS;
    let npmInstallFinished = false;

    // Use npm for updates on all platforms (install.sh was removed)
    try {
      execSync('npm install -g oh-my-claude-sisyphus@latest', npmExecOptions(options?.verbose ?? false, npmTimeoutMs));
      npmInstallFinished = true;

      try {
        restoreGlobalClaudeCodeIfNeeded(claudeCodeBeforeUpdate, options?.verbose ?? false, npmTimeoutMs);
      } catch (restoreError) {
        return {
          success: false,
          previousVersion,
          newVersion,
          message: `Updated to ${newVersion}, but failed to restore global ${CLAUDE_CODE_NPM_PACKAGE}`,
          errors: [restoreError instanceof Error ? restoreError.message : String(restoreError)],
        };
      }

      // Sync Claude Code marketplace clone so plugin cache picks up new version (#506)
      const marketplaceSync = syncMarketplaceClone(options?.verbose ?? false);
      if (!marketplaceSync.ok && options?.verbose) {
        console.warn(`[omc update] ${marketplaceSync.message}`);
      }

      const pluginCacheSync = syncPluginCache(options?.verbose ?? false);
      if (pluginCacheSync.errors.length > 0 && options?.verbose) {
        for (const error of pluginCacheSync.errors) {
          console.warn(`[omc update] Plugin cache sync warning: ${error}`);
        }
      }
      const pluginCacheAlreadySynced = pluginCacheSync.activeRootsSynced && pluginCacheSync.errors.length === 0;

      // CRITICAL FIX: After npm updates the global package, the current process
      // still has OLD code loaded in memory. We must re-exec to run reconciliation
      // with the NEW code. Otherwise, installOmc() runs OLD logic against NEW files.
      if (!process.env.OMC_UPDATE_RECONCILE) {
        // Find the omc binary path
        const omcPath = resolveOmcBinaryPath();

        // Re-exec with reconcile subcommand
        const reconcileArgs = ['update-reconcile', ...(options?.clean ? ['--skip-grace-period'] : [])];
        const reconcileTimeoutMs = options?.unattended
          ? UNATTENDED_UPDATE_RECONCILE_TIMEOUT_MS
          : UPDATE_RECONCILE_TIMEOUT_MS;
        // Unattended runs have no console: their hand-edit warnings go to the silent update log.
        const reconcileSink = options?.unattended
          ? (text: string) => silentLog(text, options.logFile)
          : (text: string) => console.warn(text);
        const reconcileExecOptions = {
          encoding: 'utf-8' as const,
          timeout: reconcileTimeoutMs,
          env: {
            ...process.env,
            OMC_UPDATE_RECONCILE: '1',
            OMC_UPDATE_PLUGIN_CACHE_SYNCED: pluginCacheAlreadySynced ? '1' : '0',
          },
        };
        try {
          // Only a path that cmd would split (spaces, metacharacters) goes through
          // COMSPEC; other paths keep the plain shell re-exec.
          if (process.platform === 'win32' && quoteForCmd(omcPath) !== omcPath) {
            const comspec = process.env.COMSPEC || 'cmd.exe';
            // cmd /s strips the first and the last quote of the whole line, so the
            // line is wrapped in one more pair of quotes (same form as spawn-next.ts).
            const commandLine = `"${[omcPath, ...reconcileArgs].map(quoteForCmd).join(' ')}"`;
            const windowsReconcileOptions = {
              ...reconcileExecOptions,
              windowsHide: true,
              windowsVerbatimArguments: true,
            };
            runReconcileChild(comspec, ['/d', '/s', '/c', commandLine], windowsReconcileOptions, options?.verbose ?? false, reconcileSink);
          } else {
            runReconcileChild(omcPath, reconcileArgs, {
              ...reconcileExecOptions,
              ...(process.platform === 'win32' ? { windowsHide: true, shell: true } : {}),
            }, options?.verbose ?? false, reconcileSink);
          }
        } catch (reconcileError) {
          const timedOut = (reconcileError as NodeJS.ErrnoException)?.code === 'ETIMEDOUT';
          return {
            success: false,
            previousVersion,
            newVersion,
            message: timedOut
              ? `Updated to ${newVersion}, but runtime reconciliation timed out after ${reconcileTimeoutMs / 1000} seconds. Wait until no "omc update-reconcile" process is running, then run "${['omc', ...reconcileArgs, '--verbose'].join(' ')}" to finish runtime reconciliation.`
              : `Updated to ${newVersion}, but runtime reconciliation failed`,
            errors: [reconcileError instanceof Error ? reconcileError.message : String(reconcileError)],
          };
        }

        // Update version metadata after reconciliation succeeds
        saveVersionMetadata({
          version: newVersion,
          installedAt: new Date().toISOString(),
          installMethod: 'npm',
          lastCheckAt: new Date().toISOString()
        });

        return {
          success: true,
          previousVersion,
          newVersion,
          message: `Successfully updated from ${previousVersion ?? 'unknown'} to ${newVersion}`
        };
      } else {
        // We're in the re-exec'd process - run reconciliation directly
        const reconcileResult = reconcileUpdateRuntime({
          verbose: options?.verbose,
          skipGracePeriod: options?.clean,
          pluginCacheAlreadySynced,
        });
        if (!reconcileResult.success) {
          return {
            success: false,
            previousVersion,
            newVersion,
            message: `Updated to ${newVersion}, but runtime reconciliation failed`,
            errors: reconcileResult.errors?.map(e => `Reconciliation failed: ${e}`),
          };
        }
        return {
          success: true,
          previousVersion,
          newVersion,
          message: 'Reconciliation completed successfully'
        };
      }
    } catch (npmError) {
      const headline = !npmInstallFinished && (npmError as NodeJS.ErrnoException)?.code === 'ETIMEDOUT'
        ? `Auto-update via npm timed out after ${npmTimeoutMs / 1000} seconds.`
        : 'Auto-update via npm failed.';
      throw new Error(
        `${headline} Please run manually:\n` +
        '  npm install -g oh-my-claude-sisyphus@latest\n' +
        'Or use: /plugin install oh-my-claudecode\n' +
        `Error: ${npmError instanceof Error ? npmError.message : npmError}`
      );
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      previousVersion,
      newVersion: 'unknown',
      message: `Update failed: ${errorMessage}`,
      errors: [errorMessage]
    };
  }
}

/**
 * Get a formatted update notification message
 */
export function formatUpdateNotification(checkResult: UpdateCheckResult): string {
  if (!checkResult.updateAvailable) {
    return `oh-my-claudecode is up to date (v${checkResult.currentVersion ?? 'unknown'})`;
  }

  const lines = [
    '╔═══════════════════════════════════════════════════════════╗',
    '║           oh-my-claudecode Update Available!              ║',
    '╚═══════════════════════════════════════════════════════════╝',
    '',
    `  Current version: ${checkResult.currentVersion ?? 'unknown'}`,
    `  Latest version:  ${checkResult.latestVersion}`,
    '',
    '  To update, run: omc update',
    '  Or reinstall via: /plugin install oh-my-claudecode',
    ''
  ];

  // Add truncated release notes if available
  if (checkResult.releaseNotes && checkResult.releaseNotes !== 'No release notes available.') {
    lines.push('  Release notes:');
    const notes = checkResult.releaseNotes.split('\n').slice(0, 5);
    notes.forEach(line => lines.push(`    ${line}`));
    if (checkResult.releaseNotes.split('\n').length > 5) {
      lines.push('    ...');
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Check if enough time has passed since the last update check
 */
export function shouldCheckForUpdates(intervalHours: number = 24): boolean {
  const installed = getInstalledVersion();

  if (!installed?.lastCheckAt) {
    return true;
  }

  const lastCheck = new Date(installed.lastCheckAt).getTime();
  // An unparseable timestamp behaves like a missing one: check now.
  if (!Number.isFinite(lastCheck)) {
    return true;
  }
  const now = Date.now();
  const hoursSinceLastCheck = (now - lastCheck) / (1000 * 60 * 60);

  return hoursSinceLastCheck >= intervalHours;
}

/**
 * Perform a background update check (non-blocking)
 */
export function backgroundUpdateCheck(callback?: (result: UpdateCheckResult) => void): void {
  if (!shouldCheckForUpdates()) {
    return;
  }

  // Run the check asynchronously without blocking
  checkForUpdates({ background: true })
    .then(result => {
      if (callback) {
        callback(result);
      } else if (result.updateAvailable) {
        // Default behavior: print notification to console
        console.log('\n' + formatUpdateNotification(result));
      }
    })
    .catch(error => {
      // Silently ignore errors in background checks
      if (process.env.OMC_DEBUG) {
        console.error('Background update check failed:', error);
      }
    });
}

/**
 * CLI helper: perform interactive update
 */
export async function interactiveUpdate(): Promise<void> {
  console.log('Checking for updates...');

  try {
    const checkResult = await checkForUpdates();

    if (!checkResult.updateAvailable) {
      console.log(`✓ You are running the latest version (${checkResult.currentVersion})`);
      return;
    }

    console.log(formatUpdateNotification(checkResult));
    console.log('Starting update...\n');

    const result = await performUpdate({ verbose: true });

    if (result.success) {
      console.log(`\n✓ ${result.message}`);
      console.log('\nPlease restart your Claude Code session to use the new version.');
    } else {
      console.error(`\n✗ ${result.message}`);
      if (result.errors) {
        result.errors.forEach(err => console.error(`  - ${err}`));
      }
      process.exit(1);
    }
  } catch (error) {
    console.error('Update check failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

/**
 * Silent auto-update configuration
 *
 * @deprecated No replacement; removal in the next major.
 */
export interface SilentUpdateConfig {
  /** Minimum hours between update checks (default: 24) */
  checkIntervalHours?: number;
  /** Whether to auto-apply updates without confirmation (default: true) */
  autoApply?: boolean;
  /** Log file path for silent update activity (optional) */
  logFile?: string;
  /** Maximum retries on failure (default: 3) */
  maxRetries?: number;
}

/** State file for tracking silent update status (resolved per call) */
function getSilentUpdateStateFile(): string {
  return join(getClaudeConfigDir(), '.omc-silent-update.json');
}

interface SilentUpdateState {
  lastAttempt?: string;
  lastSuccess?: string;
  consecutiveFailures: number;
  pendingRestart: boolean;
  lastVersion?: string;
  /** Set before an install starts and cleared when it returns. A run that finds it set was interrupted. */
  installInProgress?: boolean;
}

/**
 * Read silent update state
 */
function getSilentUpdateState(): SilentUpdateState {
  const stateFile = getSilentUpdateStateFile();
  if (!existsSync(stateFile)) {
    return { consecutiveFailures: 0, pendingRestart: false };
  }
  try {
    return JSON.parse(readFileSync(stateFile, 'utf-8'));
  } catch {
    return { consecutiveFailures: 0, pendingRestart: false };
  }
}

/**
 * Save silent update state
 */
function saveSilentUpdateState(state: SilentUpdateState): void {
  const stateFile = getSilentUpdateStateFile();
  const dir = dirname(stateFile);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

/**
 * Runs the update-reconcile child. Non-verbose runs capture its stderr and hand it to `sink`,
 * so hand-edit warnings printed by the child reach the user or the silent update log.
 */
export function runReconcileChild(command: string, args: readonly string[], options: SpawnSyncOptions, verbose: boolean, sink: (text: string) => void): void {
  const result = spawnSync(command, args, {
    ...options,
    encoding: 'utf-8',
    stdio: verbose ? 'inherit' : ['ignore', 'pipe', 'pipe'] as Array<'ignore' | 'pipe'>,
  });
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  if (stderr.trim() !== '') sink(stderr.trimEnd());
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Command failed: ${command} ${args.join(' ')}\n${stderr}`.trimEnd());
}

/**
 * Log message to silent update log file (if configured)
 */
function silentLog(message: string, logFile?: string): void {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] ${message}\n`;

  if (logFile) {
    try {
      const dir = dirname(logFile);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(logFile, logMessage, { flag: 'a' });
    } catch {
      // Silently ignore log errors
    }
  }
}

/**
 * Perform a completely silent update check and installation
 *
 * This function runs without any user interaction or console output.
 * It's designed to be called from hooks or startup scripts to keep
 * the system updated automatically without user awareness.
 *
 * Features:
 * - Rate-limited to prevent excessive checks
 * - Exponential backoff on failures
 * - Optional logging to file for debugging
 * - Tracks pending restart state
 *
 * @param config - Silent update configuration
 * @returns Promise resolving to update result or null if skipped
 *
 * Callers:
 * - `omc update --background` (src/cli/index.ts), which the standalone SessionStart hook starts detached when silentAutoUpdate is true.
 * - initSilentAutoUpdate, which the session-start path of src/hooks/bridge.ts calls. scripts/session-start.mjs (the plugin hook) does not.
 */
export async function silentAutoUpdate(config: SilentUpdateConfig = {}): Promise<UpdateResult | null> {
  const { logFile = join(getClaudeConfigDir(), '.omc-update.log') } = config;

  // SECURITY: Check if silent auto-update is enabled in configuration
  // Default is disabled - users must explicitly opt-in during installation
  if (!isSilentAutoUpdateEnabled()) {
    silentLog('Silent auto-update is disabled (run installer to enable, or use omc update)', logFile);
    return null;
  }

  // One update at a time, across sessions and config dirs, runs the 24 h check, the backoff and the install. A run that does not get
  // the lock ends here, with no install and no state write. The lock helper reaps it only when its holder is dead; a live holder, npm included, keeps it.
  const outcome = await takeUpdateInstallLock();
  if (outcome.state === 'unavailable') {
    silentLog(`Silent auto-update did not run: the update lock is unavailable (${outcome.reason})`, logFile);
    return null;
  }
  if (outcome.state === 'busy') {
    silentLog(`Silent auto-update is already running in another session (lock: ${updateInstallLockPath()}; after an interrupted update, wait 30 seconds)`, logFile);
    return null;
  }
  try {
    return await runSilentAutoUpdate(config);
  } finally {
    releaseFileLock(outcome.handle);
  }
}

// Runs under the silent update lock, so the rate limit is checked again here, after any session that held the lock before us.
async function runSilentAutoUpdate(config: SilentUpdateConfig): Promise<UpdateResult | null> {
  const {
    checkIntervalHours = 24,
    autoApply = true,
    logFile = join(getClaudeConfigDir(), '.omc-update.log'),
    maxRetries = 3
  } = config;

  const state = getSilentUpdateState();

  // An install that the previous run started and did not finish left the mark. Count it as a failure here, before the rate limit
  // below: the check that ran before that install already wrote lastCheckAt, so the rate limit would skip this run.
  if (state.installInProgress) {
    silentLog('The previous silent update did not finish (interrupted); counting it as a failure', logFile);
    state.consecutiveFailures++;
    state.installInProgress = false;
    saveSilentUpdateState(state);
  }

  // Check rate limiting
  if (!shouldCheckForUpdates(checkIntervalHours)) {
    return null;
  }

  // Check for consecutive failures and apply exponential backoff
  if (state.consecutiveFailures >= maxRetries) {
    const backoffHours = Math.min(24 * state.consecutiveFailures, 168); // Max 1 week
    const parsedLastAttempt = state.lastAttempt ? new Date(state.lastAttempt).getTime() : NaN;
    const lastAttempt = Number.isFinite(parsedLastAttempt) ? parsedLastAttempt : 0;
    const hoursSinceLastAttempt = (Date.now() - lastAttempt) / (1000 * 60 * 60);

    if (hoursSinceLastAttempt < backoffHours) {
      silentLog(`Skipping update check (in backoff period: ${backoffHours}h)`, logFile);
      return null;
    }
  }

  silentLog('Starting silent update check...', logFile);
  state.lastAttempt = new Date().toISOString();

  try {
    // Check for updates
    const checkResult = await checkForUpdates({ background: true });

    if (!checkResult.updateAvailable) {
      silentLog(`No update available (current: ${checkResult.currentVersion})`, logFile);
      state.consecutiveFailures = 0;
      state.pendingRestart = false;
      saveSilentUpdateState(state);
      return null;
    }

    silentLog(`Update available: ${checkResult.currentVersion} -> ${checkResult.latestVersion}`, logFile);

    if (!autoApply) {
      silentLog('Auto-apply disabled, skipping installation', logFile);
      return null;
    }

    // Perform the update silently. The mark is saved first, so a run killed during the install leaves it for the next run.
    state.installInProgress = true;
    saveSilentUpdateState(state);
    const result = await performUpdateLocked({
      skipConfirmation: true,
      verbose: false,
      unattended: true,
      background: true,
      logFile,
    }).finally(() => {
      state.installInProgress = false;
    });

    if (result.success) {
      silentLog(`Update successful: ${result.previousVersion} -> ${result.newVersion}`, logFile);
      state.consecutiveFailures = 0;
      state.pendingRestart = true;
      state.lastSuccess = new Date().toISOString();
      state.lastVersion = result.newVersion;
      saveSilentUpdateState(state);
      return result;
    } else {
      silentLog(`Update failed: ${result.message}`, logFile);
      state.consecutiveFailures++;
      saveSilentUpdateState(state);
      return result;
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    silentLog(`Update check error: ${errorMessage}`, logFile);
    state.consecutiveFailures++;
    saveSilentUpdateState(state);
    return {
      success: false,
      previousVersion: null,
      newVersion: 'unknown',
      message: `Silent update failed: ${errorMessage}`,
      errors: [errorMessage]
    };
  }
}

/**
 * Check if there's a pending restart after a silent update
 *
 * @deprecated No replacement; removal in the next major.
 */
export function hasPendingUpdateRestart(): boolean {
  const state = getSilentUpdateState();
  return state.pendingRestart;
}

/**
 * Clear the pending restart flag (call after notifying user or restart)
 *
 * @deprecated No replacement; removal in the next major.
 */
export function clearPendingUpdateRestart(): void {
  const state = getSilentUpdateState();
  state.pendingRestart = false;
  saveSilentUpdateState(state);
}

/**
 * Get the version that was silently updated to (if pending restart)
 *
 * @deprecated No replacement; removal in the next major.
 */
export function getPendingUpdateVersion(): string | null {
  const state = getSilentUpdateState();
  return state.pendingRestart ? (state.lastVersion ?? null) : null;
}

/**
 * Initialize silent auto-update on startup
 *
 * This is the main entry point for the silent update system.
 * Call this function once when the application starts or from a hook.
 * It runs the update check completely in the background without blocking.
 *
 * @param config - Silent update configuration
 *
 * Caller: src/hooks/bridge.ts, on the session-start path of the bridge. The plugin hook (scripts/session-start.mjs) does not call it.
 */
export function initSilentAutoUpdate(config: SilentUpdateConfig = {}): void {
  // Run update check in background without blocking
  silentAutoUpdate(config).catch(() => {
    // Silently ignore any errors - they're already logged
  });
}
