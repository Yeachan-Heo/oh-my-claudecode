/**
 * Rate Limit Wait Daemon
 *
 * Background daemon that monitors rate limits and auto-resumes
 * Claude Code sessions when rate limits reset.
 *
 * Security considerations:
 * - State/PID/log files use restrictive permissions (0600)
 * - No sensitive data (tokens, credentials) is logged or stored
 * - Input validation for tmux pane IDs
 *
 * Reference: https://github.com/EvanOman/cc-wait
 */

import { childEnv } from '../../utils/windows-search.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, chmodSync, statSync, appendFileSync, renameSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawn, type ChildProcess } from 'child_process';
import { resolveDaemonModulePath } from '../../utils/daemon-module-path.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import {
  checkPanelQuotaStatus,
  checkRateLimitStatus,
  formatRateLimitStatus,
  isRateLimitStatusDegraded,
  shouldMonitorBlockedPanes,
} from './rate-limit-monitor.js';
import {
  isTmuxAvailable,
  scanForBlockedPanes,
  revalidateBlockedPanes,
  sendResumeSequence,
  formatBlockedPanesSummary,
  isHerdrDetectorEnabled,
  scanForBlockedHerdrPanes,
  revalidateBlockedHerdrPanes,
  sendHerdrResumeSequence,
  panelQuotaTmux,
} from './tmux-detector.js';
import { runDaemonPanelQuotaPass } from './panel-quota-wait.js';
import { isHerdrPaneId } from '../../team/tmux-session.js';
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  DaemonState,
  DaemonConfig,
  DaemonResponse,
  type BlockedPane as BlockedPaneType,
} from './types.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../../platform/index.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import {
  loadsInChild,
  nextDaemonCode,
  RUNNING_VERSION,
  rejectDaemonCode,
  SERVICE_BUSY_EXIT,
  SERVICE_RESTART_EXIT,
  serviceUpdate,
  watchSuccessor,
} from '../../lib/daemon-code.js';
import {
  createInitialState,
  getUsageProfileHash,
  scopeStateToCurrentUsageProfile,
  shouldResumeBlockedPanesOnStatusChange,
} from './daemon-state.js';

// ESM compatibility: __filename is not available in ES modules
const __filename = fileURLToPath(import.meta.url);

/** Default configuration */
const DEFAULT_CONFIG: Required<DaemonConfig> = {
  pollIntervalMs: DEFAULT_POLL_INTERVAL_SECONDS * 1000,
  paneLinesToCapture: 15,
  verbose: false,
  stateFilePath: getGlobalOmcStatePath('rate-limit-daemon.json'),
  pidFilePath: getGlobalOmcStatePath('rate-limit-daemon.pid'),
  logFilePath: getGlobalOmcStatePath('rate-limit-daemon.log'),
};

/** Maximum log file size before rotation (1MB) */
const MAX_LOG_SIZE_BYTES = 1 * 1024 * 1024;

/** Restrictive file permissions (owner read/write only) */
const SECURE_FILE_MODE = 0o600;

/**
 * Allowlist of environment variables safe to pass to daemon child process.
 * This prevents leaking sensitive variables like ANTHROPIC_API_KEY, GITHUB_TOKEN, etc.
 */
const DAEMON_ENV_ALLOWLIST = [
  // Core system paths
  'PATH', 'HOME', 'USERPROFILE',
  // OMC state/profile context (non-secret paths)
  'OMC_STATE_DIR', 'CLAUDE_CONFIG_DIR',
  // Provider worker-panel quota wait (switch, codes, limits, paths; the API key is read from a key file, never passed in env)
  'OMC_PANEL_QUOTA_WAIT', 'OMC_PANEL_QUOTA_WAIT_CODES', 'OMC_PANEL_QUOTA_END_CODES', 'OMC_PANEL_QUOTA_WAIT_MAX',
  'OMC_PANEL_QUOTA_WAIT_MARGIN_S', 'OMC_PANEL_SESSION_PREFIX', 'OMC_PANEL_WRAPPER_OWNS_RE', 'OMC_PANEL_QUOTA_STATE',
  'OMC_PANEL_QUOTA_JOURNAL', 'OMC_PANEL_QUOTA_KEY_FILE', 'OMC_PANEL_QUOTA_READ_URL',
  'OMC_PANEL_QUOTA_PASS_LIMIT_S', 'OMC_PANEL_QUOTA_WEEK_UNIT',
  // User identification
  'USER', 'USERNAME', 'LOGNAME',
  // Locale settings
  'LANG', 'LC_ALL', 'LC_CTYPE',
  // Terminal/tmux (required for tmux integration)
  'TERM', 'TMUX', 'TMUX_PANE', 'TMUX_TMPDIR',
  // Multiplexer election + herdr binary pin (non-secret paths/values)
  'OMC_TEAM_MULTIPLEXER', 'HERDR_BIN_PATH',
  // Temp directories
  'TMPDIR', 'TMP', 'TEMP',
  // XDG directories (Linux)
  'XDG_RUNTIME_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME',
  // Shell
  'SHELL',
  // Node.js
  'NODE_ENV', 'NODE_EXTRA_CA_CERTS',
  // Proxy settings
  'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy',
  // Windows system
  'SystemRoot', 'SYSTEMROOT', 'windir', 'COMSPEC',
] as const;

/**
 * Variables the code handoff needs: the state location the successor reads, and the switch itself. They reach the
 * daemon only while OMC_DAEMON_HANDOFF=1.
 */
const HANDOFF_ENV_ALLOWLIST = ['OMC_HOME', 'XDG_STATE_HOME', 'OMC_DAEMON_HANDOFF'] as const;

/**
 * Create a minimal environment for daemon child processes.
 * Only includes allowlisted variables to prevent credential leakage.
 */
export function createMinimalDaemonEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of DAEMON_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  if (handoffEnabled()) {
    for (const key of HANDOFF_ENV_ALLOWLIST) {
      if (process.env[key] !== undefined) {
        env[key] = process.env[key];
      }
    }
  }
  return env;
}

/**
 * Get effective configuration by merging with defaults
 */
function getConfig(config?: DaemonConfig): Required<DaemonConfig> {
  return { ...DEFAULT_CONFIG, ...config };
}

/**
 * Ensure state directory exists with secure permissions
 */
function ensureStateDir(config: Required<DaemonConfig>): void {
  const stateDir = dirname(config.stateFilePath);
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }
}

/**
 * Write file with secure permissions (0600 - owner read/write only)
 */
function writeSecureFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, { mode: SECURE_FILE_MODE });
  // Ensure permissions are set even if file existed
  try {
    chmodSync(filePath, SECURE_FILE_MODE);
  } catch (err) {
    // chmod is not supported on Windows; warn on other platforms
    if (process.platform !== 'win32') {
      console.warn(`[RateLimitDaemon] Failed to set permissions on ${filePath}:`, err);
    }
  }
}

/**
 * Rotate log file if it exceeds maximum size
 */
function rotateLogIfNeeded(logPath: string): void {
  try {
    if (!existsSync(logPath)) return;

    const stats = statSync(logPath);
    if (stats.size > MAX_LOG_SIZE_BYTES) {
      const backupPath = `${logPath}.old`;
      // Remove old backup if exists
      if (existsSync(backupPath)) {
        unlinkSync(backupPath);
      }
      // Rename current to backup
      renameSync(logPath, backupPath);
    }
  } catch {
    // Ignore rotation errors
  }
}

/**
 * Read daemon state from disk
 */
export function readDaemonState(config?: DaemonConfig): DaemonState | null {
  const cfg = getConfig(config);

  try {
    if (!existsSync(cfg.stateFilePath)) {
      return null;
    }

    const content = readFileSync(cfg.stateFilePath, 'utf-8');
    const state = JSON.parse(content) as DaemonState;

    // Restore Date objects
    if (state.startedAt) state.startedAt = new Date(state.startedAt);
    if (state.lastPollAt) state.lastPollAt = new Date(state.lastPollAt);
    if (state.rateLimitStatus?.lastCheckedAt) {
      state.rateLimitStatus.lastCheckedAt = new Date(state.rateLimitStatus.lastCheckedAt);
    }
    if (state.rateLimitStatus?.fiveHourResetsAt) {
      state.rateLimitStatus.fiveHourResetsAt = new Date(state.rateLimitStatus.fiveHourResetsAt);
    }
    if (state.rateLimitStatus?.weeklyResetsAt) {
      state.rateLimitStatus.weeklyResetsAt = new Date(state.rateLimitStatus.weeklyResetsAt);
    }
    if (state.rateLimitStatus?.monthlyResetsAt) {
      state.rateLimitStatus.monthlyResetsAt = new Date(state.rateLimitStatus.monthlyResetsAt);
    }
    if (state.rateLimitStatus?.nextResetAt) {
      state.rateLimitStatus.nextResetAt = new Date(state.rateLimitStatus.nextResetAt);
    }

    for (const pane of state.blockedPanes || []) {
      if (pane.firstDetectedAt) pane.firstDetectedAt = new Date(pane.firstDetectedAt);
    }

    return state;
  } catch {
    return null;
  }
}

/**
 * Write daemon state to disk with secure permissions
 * Note: State file contains only non-sensitive operational data
 */
function writeDaemonState(state: DaemonState, config: Required<DaemonConfig>): void {
  ensureStateDir(config);
  writeSecureFile(config.stateFilePath, JSON.stringify(state, null, 2));
}

/** PID file contents: the daemon PID, and its start identity when one could be read. */
interface DaemonPidRecord {
  pid: number;
  startIdentity: string | null;
}

/**
 * Read PID file. Line 1 is the PID; line 2, when present, is the start identity.
 * A file holding only a PID (written before identities were recorded) is valid.
 */
function readPidFile(config: Required<DaemonConfig>): DaemonPidRecord | null {
  try {
    if (!existsSync(config.pidFilePath)) {
      return null;
    }
    const [pidLine = '', identityLine = ''] = readFileSync(config.pidFilePath, 'utf-8').split('\n');
    const startIdentity = identityLine.trim();
    return {
      pid: parseInt(pidLine.trim(), 10),
      startIdentity: startIdentity === '' ? null : startIdentity,
    };
  } catch {
    return null;
  }
}

/**
 * Write PID file with secure permissions, in two steps: the PID first, then the start identity.
 * The identity is read synchronously, so it must be read right after spawn; the file holds
 * only the PID until it is read, and stays that way if it cannot be read.
 * The second write replaces the file atomically (temp file in the same directory, then rename),
 * so a concurrent reader never sees a truncated PID file.
 */
function writePidFile(pid: number, config: Required<DaemonConfig>): void {
  ensureStateDir(config);
  writeSecureFile(config.pidFilePath, String(pid));
  const startIdentity = getProcessStartIdentitySync(pid);
  if (startIdentity === null) return;
  try {
    atomicWriteFileSync(config.pidFilePath, `${pid}\n${startIdentity}`);
  } catch (error) {
    // The file keeps the PID alone, which is a valid record; the daemon still starts.
    log(`Could not record the start identity of PID ${pid}: ${error instanceof Error ? error.message : String(error)}`, config);
  }
}

/**
 * Whether the PID record names a live daemon. A PID alone can be reused by another process,
 * so when both the recorded and the current identity are known they must match.
 * If either is unknown, the PID alone decides, as it did before identities were recorded.
 */
function isDaemonRecordAlive(record: DaemonPidRecord): boolean {
  if (!isProcessAlive(record.pid)) return false;
  if (record.startIdentity === null) return true;
  const currentIdentity = getProcessStartIdentitySync(record.pid);
  return currentIdentity === null || currentIdentity === record.startIdentity;
}

/**
 * Remove PID file
 */
function removePidFile(config: Required<DaemonConfig>): void {
  if (existsSync(config.pidFilePath)) {
    unlinkSync(config.pidFilePath);
  }
}

/**
 * The stop request names the PID a stop was sent to. stopDaemon writes it before the signal, so a successor that exits
 * because of the signal is not taken for a crash.
 */
function stopRequestPath(config: Required<DaemonConfig>): string {
  return `${config.pidFilePath}.stop`;
}

function writeStopRequest(pid: number, config: Required<DaemonConfig>): void {
  writeSecureFile(stopRequestPath(config), String(pid));
}

/** Reads and removes the stop request. True when it named `pid`. */
function takeStopRequest(pid: number, config: Required<DaemonConfig>): boolean {
  const path = stopRequestPath(config);
  try {
    if (!existsSync(path)) return false;
    const named = readFileSync(path, 'utf-8').trim() === String(pid);
    unlinkSync(path);
    return named;
  } catch {
    return false;
  }
}

/** Records that no daemon runs, for a start that fails before a child exists. */
function recordNotRunning(config: Required<DaemonConfig>): void {
  try {
    const state = readDaemonState(config);
    if (state) {
      state.isRunning = false;
      state.pid = null;
      writeDaemonState(state, config);
    }
  } catch {
    // The state is advisory; a failed write leaves the previous record.
  }
}

/**
 * Check if daemon is currently running.
 * Read-only: a stale PID file is left in place; startDaemon overwrites it.
 */
export function isDaemonRunning(config?: DaemonConfig): boolean {
  const cfg = getConfig(config);
  const record = readPidFile(cfg);

  if (record === null) {
    return false;
  }

  return isDaemonRecordAlive(record);
}

/**
 * Log message to daemon log file with rotation
 * Note: Only operational messages are logged, never credentials or tokens
 */
function log(message: string, config: Required<DaemonConfig>): void {
  if (config.verbose) {
    console.log(`[${new Date().toISOString()}] ${message}`);
  }

  try {
    ensureStateDir(config);

    // Rotate log if needed (prevents unbounded growth)
    rotateLogIfNeeded(config.logFilePath);

    const timestamp = new Date().toISOString();
    const logLine = `[${timestamp}] ${message}\n`;

    // Append to log file with secure permissions
    appendFileSync(config.logFilePath, logLine, { mode: SECURE_FILE_MODE });
  } catch {
    // Ignore log write errors
  }
}

/**
 * Register daemon cleanup handlers for the daemon process.
 * Ensures PID file and state are cleaned up on exit signals.
 */
function registerDaemonCleanup(config: Required<DaemonConfig>, lifecycle: CodeLifecycle): void {
  const cleanup = () => {
    // A successor owns the PID and state files now; leave them as it wrote them.
    if (lifecycle.handedOff) return;
    try {
      removePidFile(config);
    } catch {
      // Ignore cleanup errors
    }
    try {
      const state = readDaemonState(config);
      if (state) {
        state.isRunning = false;
        state.pid = null;
        writeDaemonState(state, config);
      }
    } catch {
      // Ignore cleanup errors
    }
  };

  process.once('SIGINT', () => { cleanup(); process.exit(0); });
  process.once('SIGTERM', () => { cleanup(); process.exit(0); });
  process.once('exit', cleanup);
}

// Provider worker-panel quota wait (opt-in, OMC_PANEL_QUOTA_WAIT=1); runs on every poll and does nothing while the switch is off.
async function panelQuotaPass(config: Required<DaemonConfig>): Promise<void> {
  try {
    await runDaemonPanelQuotaPass({
      stateDir: dirname(config.stateFilePath),
      tmux: panelQuotaTmux,
      readQuota: checkPanelQuotaStatus,
      log: (text) => log(text, config),
    });
  } catch (error) {
    log(`Panel quota pass failed: ${error instanceof Error ? error.message : String(error)}`, config);
  }
}

/** Facts about this process's code handoff, shared by the poll loop and its exit cleanup. */
interface CodeLifecycle {
  /** A successor polls the panels now; this process must not touch the PID or state files on exit. */
  handedOff: boolean;
}

/** Whether background daemons may move to newer installed code; the same switch as in lib/daemon-code. */
function handoffEnabled(): boolean {
  return process.env.OMC_DAEMON_HANDOFF === '1';
}

function daemonModulePath(root: string): string {
  return join(root, 'dist', 'features', 'rate-limit-wait', 'daemon.js');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Write the daemon config to a new temp file beside the state file and return its path. Throws
 * 'Failed to write daemon config file' when the write fails, or when the config cannot be serialized.
 */
function writeDaemonConfigFile(cfg: Required<DaemonConfig>): string {
  // Write config to a temp file to avoid config injection via template string.
  // This prevents malicious config values from being interpreted as code.
  const configId = Date.now().toString(36) + Math.random().toString(36).slice(2);
  const configPath = join(dirname(cfg.stateFilePath), `.daemon-config-${configId}.json`);
  try {
    writeSecureFile(configPath, JSON.stringify(cfg));
  } catch {
    throw new Error('Failed to write daemon config file');
  }
  return configPath;
}

/** The directory a daemon starts in: the current one while it exists, else the home directory, so a removed directory does not block a start. */
function startDirectory(): string {
  try {
    const cwd = process.cwd();
    if (existsSync(cwd)) return cwd;
  } catch {
    // The current directory was removed; fall through to the home directory.
  }
  return homedir();
}

/**
 * Start a detached daemon that runs `modulePath` with the config file at `configPath`. Returns null when the process has
 * no PID. Throws when the spawn fails. The config file is removed unless the child started: a started child removes it
 * when it reads it.
 */
function spawnDaemonProcess(modulePath: string, configPath: string, env: NodeJS.ProcessEnv): ChildProcess | null {
  const moduleUrl = pathToFileURL(modulePath).href;
  const daemonScript = `
    import(${JSON.stringify(moduleUrl)}).then(async ({ pollLoopWithConfigFile }) => {
      await pollLoopWithConfigFile(process.env.OMC_DAEMON_CONFIG_FILE);
    }).catch((err) => { console.error(err); process.exit(1); });
  `;

  try {
    // Use node to run the daemon in background; the caller passes the minimal env.
    const daemonEnv = {
      ...childEnv(env),
      OMC_DAEMON_CONFIG_FILE: configPath,
    };
    const child = spawn(process.execPath, ['-e', daemonScript], {
      detached: true,
      stdio: 'ignore',
      cwd: startDirectory(),
      env: daemonEnv,
    });
    // A failed spawn is reported through the missing pid below; without a listener
    // the 'error' event would be thrown into the caller.
    child.on('error', () => {});
    child.unref();
    if (child.pid) return child;
  } catch (error) {
    try { unlinkSync(configPath); } catch { /* ignore cleanup errors */ }
    throw error;
  }
  try { unlinkSync(configPath); } catch { /* ignore cleanup errors */ }
  return null;
}

/** Service run: stop with SERVICE_RESTART_EXIT when the service would start newer code that loads. */
async function takeServiceCode(state: DaemonState, config: Required<DaemonConfig>): Promise<boolean> {
  const update = await serviceUpdate();
  if (update === null) return false;
  // Running code needs no load check: a settings change restarts the same version.
  if (update.version !== RUNNING_VERSION && !(await loadsInChild(daemonModulePath(update.root)))) {
    rejectDaemonCode(update.version);
    return false;
  }
  const why = update.version === RUNNING_VERSION ? 'the OMC_* settings in settings.json changed' : `OMC ${update.version} is installed`;
  log(`${why}; exiting with code ${SERVICE_RESTART_EXIT} so the service starts it`, config);
  writeDaemonState(state, config);
  process.exit(SERVICE_RESTART_EXIT);
  return true;
}

/** Minimum time between two restart notices in the log. */
const RESTART_NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the restart notice may be written at `now`: it was never written, or its last write is a full interval old.
 * An unreadable stored time, or one in the future, does not hold the notice back.
 */
export function restartNoticeDue(lastNoticeAt: string | undefined, now: number): boolean {
  const elapsed = now - (lastNoticeAt === undefined ? Number.NaN : Date.parse(lastNoticeAt));
  return Number.isNaN(elapsed) || elapsed < 0 || elapsed >= RESTART_NOTICE_INTERVAL_MS;
}

/**
 * Take the panel changes another process saved to disk: a pane it resumed stays resumed, so it is not resumed twice, and
 * a pane it found blocked stays blocked. Panes are matched by id.
 */
function mergePanelState(state: DaemonState, saved: DaemonState): void {
  const known = new Set(state.blockedPanes.map((pane) => pane.id));
  state.blockedPanes = [...state.blockedPanes, ...saved.blockedPanes.filter((pane) => !known.has(pane.id))];
  state.resumedPaneIds = [...new Set([...state.resumedPaneIds, ...saved.resumedPaneIds])];
}

/**
 * Hand the panels to newer installed code. The state is saved first, so the successor reads every blocked pane. The
 * successor starts and this process only waits in watchSuccessor, without polling. 'up' and 'stopped' end this process.
 * 'failed' takes this process's PID and state back and polling goes on. Returns true when this process must stop.
 *
 * While both processes are alive, the successor may run its first poll during the wait; this process does no panel work
 * in that window. The PID is recorded on the state as it is on disk, so this process does not overwrite the successor's
 * changes. The in-memory state is written back only after the successor has exited, so no blocked pane is lost.
 */
async function handOff(
  state: DaemonState,
  config: Required<DaemonConfig>,
  next: { version: string; root: string },
  lifecycle: CodeLifecycle,
): Promise<boolean> {
  const modulePath = daemonModulePath(next.root);
  if (!(await loadsInChild(modulePath))) {
    log(`OMC ${next.version} does not load; staying on ${RUNNING_VERSION}`, config);
    rejectDaemonCode(next.version);
    return false;
  }
  writeDaemonState(state, config);
  lifecycle.handedOff = true;
  let child: ChildProcess | null = null;
  try {
    child = spawnDaemonProcess(modulePath, writeDaemonConfigFile(config), createMinimalDaemonEnv());
  } catch (error) {
    log(`Could not start OMC ${next.version}: ${errorText(error)}`, config);
  }
  const pid = child?.pid ?? null;
  let outcome: 'up' | 'stopped' | 'failed' = 'failed';
  if (child !== null && pid !== null) {
    try {
      writePidFile(pid, config);
      const onDisk = readDaemonState(config) ?? state;
      onDisk.pid = pid;
      writeDaemonState(onDisk, config);
    } catch (error) {
      log(`Could not record successor PID ${pid}: ${errorText(error)}`, config);
    }
    outcome = await watchSuccessor(child);
    const stopRequested = takeStopRequest(pid, config);
    // A stop sent to the successor counts even when its exit looks like a crash (Windows ends a process with code 1).
    if (stopRequested && outcome === 'failed') {
      outcome = 'stopped';
      log(`Stop was requested for OMC ${next.version}; this process stops too`, config);
    }
  }
  if (outcome === 'failed') {
    lifecycle.handedOff = false;
    state.pid = process.pid;
    try {
      writePidFile(process.pid, config);
      // The successor may have polled while this process waited and saved its panel changes; keep them.
      const saved = readDaemonState(config);
      if (saved !== null) mergePanelState(state, saved);
      writeDaemonState(state, config);
    } catch (error) {
      log(`Could not restore PID ${process.pid}: ${errorText(error)}`, config);
    }
    log(`OMC ${next.version} did not start; staying on ${RUNNING_VERSION}`, config);
    rejectDaemonCode(next.version);
    return false;
  }
  if (outcome === 'up') {
    log(`Moved from OMC ${RUNNING_VERSION} to ${next.version} (PID ${process.pid} -> ${pid})`, config);
  }
  process.exit(0);
  return true;
}

/**
 * Act on newer installed code before a poll. Returns true when this process must stop polling. A failing check is logged
 * and polling goes on, so a broken update check never stops the panels.
 */
async function takeNewerCode(
  state: DaemonState,
  config: Required<DaemonConfig>,
  detached: boolean,
  lifecycle: CodeLifecycle,
  now: number,
): Promise<boolean> {
  try {
    if (process.env.OMC_SERVICE === '1') return await takeServiceCode(state, config);
    const next = nextDaemonCode();
    if (next === null) return false;
    if (detached) return await handOff(state, config, next, lifecycle);
    if (restartNoticeDue(state.restartNoticeAt, now)) {
      state.restartNoticeAt = new Date(now).toISOString();
      log(`OMC ${next.version} is installed. Restart this process to use it.`, config);
      writeDaemonState(state, config);
    }
    return false;
  } catch (error) {
    log(`Code update check failed: ${errorText(error)}`, config);
    return false;
  }
}

/**
 * Main daemon polling loop. `detached` is true for the background process, which may hand off to newer code.
 */
async function pollLoop(config: Required<DaemonConfig>, detached = false): Promise<void> {
  const state = readDaemonState(config) || createInitialState();
  state.isRunning = true;
  state.pid = process.pid;
  state.startedAt = new Date();
  let lastConfirmedLimited = typeof state.lastConfirmedLimited === 'boolean'
    ? state.lastConfirmedLimited
    : !!state.rateLimitStatus?.isLimited;

  const lifecycle: CodeLifecycle = { handedOff: false };
  if (handoffEnabled()) {
    state.version = RUNNING_VERSION;
    writeDaemonState(state, config);
  } else {
    // A version an earlier run with the switch on recorded is dropped; the next state write saves that.
    delete state.version;
  }

  // Register cleanup handlers so PID/state files are cleaned up on exit
  registerDaemonCleanup(config, lifecycle);

  log('Starting poll loop', config);

  while (state.isRunning) {
    // Newer code is acted on before any panel work, so a process that hands off never polls again.
    // Every path needs OMC_DAEMON_HANDOFF=1 or a service run; otherwise the loop takes no extra await.
    if ((handoffEnabled() || process.env.OMC_SERVICE === '1') && (await takeNewerCode(state, config, detached, lifecycle, Date.now()))) {
      return;
    }

    try {
      const previousProfileHash = state.usageProfileHash;
      const usageProfileHash = getUsageProfileHash();
      scopeStateToCurrentUsageProfile(state, usageProfileHash, dirname(config.stateFilePath));
      if (usageProfileHash !== null && state.usageProfileHash !== previousProfileHash) {
        lastConfirmedLimited = state.lastConfirmedLimited === true;
        log('Claude usage profile changed; discarded saved quota and pane state', config);
      }

      state.lastPollAt = new Date();

      // Provider worker-panel quota pass, independent of the Claude limit status below (no-op while the switch is off).
      await panelQuotaPass(config);

      // Check rate limit status with a 30s timeout to prevent poll loop stalls
      const rateLimitStatus = usageProfileHash === null
        ? null
        : await Promise.race([
          checkRateLimitStatus(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('checkRateLimitStatus timed out after 30s')), 30_000)
          ),
        ]);
      if (usageProfileHash !== null) {
        const checkedUsageProfileHash = getUsageProfileHash();
        if (checkedUsageProfileHash !== usageProfileHash) {
          if (checkedUsageProfileHash !== null) {
            scopeStateToCurrentUsageProfile(
              state,
              checkedUsageProfileHash,
              dirname(config.stateFilePath),
            );
            lastConfirmedLimited = state.lastConfirmedLimited === true;
            log('Claude usage profile changed during quota check; discarded saved quota and pane state', config);
          } else {
            log('Claude usage profile became unavailable during quota check; discarding quota sample', config);
          }
          writeDaemonState(state, config);
          await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
          continue;
        }
      }
      const isNowLimited = shouldMonitorBlockedPanes(rateLimitStatus);
      const isConfirmedClear =
        rateLimitStatus !== null && !isNowLimited && !isRateLimitStatusDegraded(rateLimitStatus);
      const shouldResumeBlockedPanes = shouldResumeBlockedPanesOnStatusChange(
        { isLimited: lastConfirmedLimited },
        rateLimitStatus,
      ) || (state.resumePending === true && isConfirmedClear);

      state.rateLimitStatus = rateLimitStatus;
      if (rateLimitStatus?.isLimited) {
        // Stale cached exhaustion can still carry a previously confirmed limit;
        // a stale all-clear cannot confirm recovery.
        lastConfirmedLimited = true;
        state.resumePending = false;
      } else if (rateLimitStatus && !isRateLimitStatusDegraded(rateLimitStatus)) {
        lastConfirmedLimited = rateLimitStatus.isLimited;
      }
      state.lastConfirmedLimited = lastConfirmedLimited;

      if (rateLimitStatus) {
        log(`Rate limit status: ${formatRateLimitStatus(rateLimitStatus)}`, config);
      } else if (usageProfileHash === null) {
        log('Rate limit status unavailable (usage credential identity unknown)', config);
      } else {
        log('Rate limit status unavailable', config);
      }

      // If currently rate limited, scan for blocked panes
      if (isNowLimited && isTmuxAvailable()) {
        log('Rate limited - scanning for blocked panes', config);

        const blockedPanes = scanForBlockedPanes(config.paneLinesToCapture, dirname(config.stateFilePath));

        // Add newly detected blocked panes
        for (const pane of blockedPanes) {
          const existing = state.blockedPanes.find((p) => p.id === pane.id);
          if (!existing) {
            state.blockedPanes.push(pane);
            log(`Detected blocked pane: ${pane.id} in ${pane.session}:${pane.windowIndex}`, config);
          }
        }

        // Keep prior candidates across limited polls: the stateDir scan only
        // returns panes with new output. Fresh pane capture authorizes resumes.
      }

      // Herdr panes are only scanned when the multiplexer elects herdr; the
      // tmux scan above is untouched on the default backend.
      if (isNowLimited && isHerdrDetectorEnabled()) {
        log('Rate limited - scanning for blocked herdr panes', config);

        const blockedHerdrPanes = await scanForBlockedHerdrPanes(config.paneLinesToCapture);
        for (const pane of blockedHerdrPanes) {
          const existing = state.blockedPanes.find((p) => p.id === pane.id);
          if (!existing) {
            state.blockedPanes.push(pane);
            log(`Detected blocked herdr pane: ${pane.id} in ${pane.session}`, config);
          }
        }
      }

      // If rate limit just cleared (was limited, now not), attempt resume
      if (shouldResumeBlockedPanes && state.blockedPanes.length > 0) {
        log('Rate limit cleared! Attempting to resume blocked panes', config);

        // Provider-aware revalidation: tmux panes keep the strict
        // session/window/pane identity match; herdr pane ids are stable and
        // never reused, so id membership in the live-agent inventory suffices.
        const tmuxTracked = state.blockedPanes.filter((pane) => !isHerdrPaneId(pane.id));
        const herdrTracked = state.blockedPanes.filter((pane) => isHerdrPaneId(pane.id));
        const [tmuxRevalidated, herdrRevalidated] = await Promise.all([
          tmuxTracked.length > 0
            ? revalidateBlockedPanes(tmuxTracked, config.paneLinesToCapture)
            : Promise.resolve<BlockedPaneType[] | null>([]),
          herdrTracked.length > 0
            ? revalidateBlockedHerdrPanes(herdrTracked, config.paneLinesToCapture)
            : Promise.resolve<BlockedPaneType[] | null>([]),
        ]);
        // Process conclusive provider results independently; retain only inconclusive panes
        const conclusiveTmuxPanes = tmuxRevalidated ?? [];
        const conclusiveHerdrPanes = herdrRevalidated ?? [];
        const hasInconclusiveTmux = tmuxTracked.length > 0 && tmuxRevalidated === null;
        const hasInconclusiveHerdr = herdrTracked.length > 0 && herdrRevalidated === null;
        const currentlyBlockedPanes = hasInconclusiveTmux || hasInconclusiveHerdr
          ? null
          : [...conclusiveTmuxPanes, ...conclusiveHerdrPanes];

        if (currentlyBlockedPanes === null) {
          state.resumePending = true;
          log('Pane revalidation was inconclusive; retaining blocked panes for retry', config);
        } else {
          for (const pane of state.blockedPanes) {
            if (state.resumedPaneIds.includes(pane.id)) {
              log(`Skipping already resumed pane: ${pane.id}`, config);
              continue;
            }

            const currentPane = isHerdrPaneId(pane.id)
              ? currentlyBlockedPanes.find((current) => current.id === pane.id)
              : currentlyBlockedPanes.find((current) =>
                current.id === pane.id &&
                current.session === pane.session &&
                current.windowIndex === pane.windowIndex &&
                current.paneIndex === pane.paneIndex
              );
            if (!currentPane) {
              log(`Skipping pane no longer blocked at its saved location: ${pane.id}`, config);
              continue;
            }

            state.totalResumeAttempts++;
            log(`Attempting resume for pane: ${pane.id}`, config);

            const success = isHerdrPaneId(pane.id)
              ? await sendHerdrResumeSequence(pane.id)
              : sendResumeSequence(pane.id);
            pane.resumeAttempted = true;
            pane.resumeSuccessful = success;

            if (success) {
              state.successfulResumes++;
              state.resumedPaneIds.push(pane.id);
              log(`Successfully sent resume to pane: ${pane.id}`, config);
            } else {
              state.errorCount++;
              log(`Failed to send resume to pane: ${pane.id}`, config);
            }
          }

          // Clear blocked panes after a conclusive revalidation and resume attempt.
          state.blockedPanes = [];
          state.resumePending = false;
        }
      }

      // If rate limit cleared and no blocked panes, clear resumed list
      if (!isNowLimited && state.blockedPanes.length === 0) {
        state.resumedPaneIds = [];
      }

      writeDaemonState(state, config);
    } catch (error) {
      state.errorCount++;
      state.lastError = error instanceof Error ? error.message : String(error);
      log(`Poll error: ${state.lastError}`, config);
      writeDaemonState(state, config);
    }

    // Wait for next poll
    await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
  }
}

/**
 * Start the daemon
 */
export function startDaemon(config?: DaemonConfig): DaemonResponse {
  const cfg = getConfig(config);

  // Check if already running
  if (isDaemonRunning(cfg)) {
    const state = readDaemonState(cfg);
    return {
      success: false,
      message: 'Daemon is already running',
      state: state ?? undefined,
    };
  }

  // Check for tmux
  if (!isTmuxAvailable()) {
    console.warn('[RateLimitDaemon] tmux not available - resume functionality will be limited');
  }

  ensureStateDir(cfg);

  // Fork a new process for the daemon using dynamic import() for ESM compatibility.
  // The project uses "type": "module", so require() would fail with ERR_REQUIRE_ESM.
  const modulePath = resolveDaemonModulePath(__filename, ['features', 'rate-limit-wait', 'daemon.js']);
  let configPath: string;
  try {
    configPath = writeDaemonConfigFile(cfg);
  } catch {
    return { success: false, message: 'Failed to write daemon config file' };
  }
  // The record is written before the spawn, so it exists from the moment the child can write to it.
  let pid: number | undefined;
  try {
    // Detached children intentionally omit direct OAuth tokens from their environment.
    const state = scopeStateToCurrentUsageProfile(
      readDaemonState(cfg) || createInitialState(),
      getUsageProfileHash(false),
      dirname(cfg.stateFilePath),
    );
    state.isRunning = true;
    state.pid = null;
    state.startedAt = new Date();
    if (handoffEnabled()) state.version = RUNNING_VERSION;
    else delete state.version;
    writeDaemonState(state, cfg);

    pid = spawnDaemonProcess(modulePath, configPath, createMinimalDaemonEnv())?.pid;
    if (pid === undefined) {
      recordNotRunning(cfg);
      return { success: false, message: 'Failed to start daemon process' };
    }
    writePidFile(pid, cfg);

    // The child may have written the record since the spawn, so the PID is set on the record as it is on disk.
    const current = readDaemonState(cfg) ?? state;
    current.isRunning = true;
    current.pid = pid;
    writeDaemonState(current, cfg);

    return {
      success: true,
      message: `Daemon started with PID ${pid}`,
      state: current,
    };
  } catch (error) {
    // A start that fails before the child exists records no daemon; after the spawn the child runs and keeps its record.
    if (pid === undefined) recordNotRunning(cfg);
    // A start that fails after the spawn leaves the config file behind otherwise.
    try { unlinkSync(configPath); } catch { /* ignore cleanup errors */ }
    return {
      success: false,
      message: 'Failed to start daemon',
      error: errorText(error),
    };
  }
}

/**
 * Run daemon in foreground (for direct execution)
 */
export async function runDaemonForeground(config?: DaemonConfig): Promise<void> {
  const cfg = getConfig(config);

  // Check if already running
  if (isDaemonRunning(cfg)) {
    // A service run is restarted by its service without counting a failure; it prints nothing.
    if (process.env.OMC_SERVICE === '1') process.exit(SERVICE_BUSY_EXIT);
    console.error('Daemon is already running. Use "omc wait daemon stop" first.');
    process.exit(1);
  }

  // Write PID file
  writePidFile(process.pid, cfg);

  // Handle shutdown
  const shutdown = () => {
    console.log('\nShutting down daemon...');
    removePidFile(cfg);
    const state = readDaemonState(cfg);
    if (state) {
      state.isRunning = false;
      writeDaemonState(state, cfg);
    }
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  console.log('Rate Limit Wait daemon starting in foreground mode...');
  console.log('Press Ctrl+C to stop.\n');

  // Run poll loop
  await pollLoop(cfg);
}

/**
 * Stop the daemon
 */
export function stopDaemon(config?: DaemonConfig): DaemonResponse {
  const cfg = getConfig(config);
  const record = readPidFile(cfg);

  if (record === null) {
    return {
      success: true,
      message: 'Daemon is not running',
    };
  }

  const pid = record.pid;
  if (!isDaemonRecordAlive(record)) {
    removePidFile(cfg);
    return {
      success: true,
      message: 'Daemon was not running (cleaned up stale PID file)',
    };
  }

  try {
    writeStopRequest(pid, cfg);
    process.kill(pid, 'SIGTERM');
    removePidFile(cfg);

    // Update state
    const state = readDaemonState(cfg);
    if (state) {
      state.isRunning = false;
      state.pid = null;
      writeDaemonState(state, cfg);
    }

    return {
      success: true,
      message: `Daemon stopped (PID ${pid})`,
      state: state ?? undefined,
    };
  } catch (error) {
    takeStopRequest(pid, cfg);
    return {
      success: false,
      message: 'Failed to stop daemon',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Get daemon status
 */
export function getDaemonStatus(config?: DaemonConfig): DaemonResponse {
  const cfg = getConfig(config);
  const state = readDaemonState(cfg);
  const running = isDaemonRunning(cfg);

  if (!running && !state) {
    return {
      success: true,
      message: 'Daemon has never been started',
    };
  }

  if (!running && state) {
    return {
      success: true,
      message: 'Daemon is not running',
      state: { ...state, isRunning: false, pid: null },
    };
  }

  return {
    success: true,
    message: 'Daemon is running',
    state: state ?? undefined,
  };
}

/**
 * Detect blocked panes (one-time scan)
 */
export async function detectBlockedPanes(config?: DaemonConfig): Promise<DaemonResponse> {
  const cfg = getConfig(config);

  const herdrEnabled = isHerdrDetectorEnabled();
  if (!isTmuxAvailable() && !herdrEnabled) {
    return {
      success: false,
      message: 'tmux is not available',
    };
  }

  const rateLimitStatus = await checkRateLimitStatus();
  const blockedPanes = [
    ...(isTmuxAvailable()
      ? scanForBlockedPanes(cfg.paneLinesToCapture, dirname(cfg.stateFilePath))
      : []),
    ...(herdrEnabled ? await scanForBlockedHerdrPanes(cfg.paneLinesToCapture) : []),
  ];

  const running = isDaemonRunning(cfg);

  return {
    success: true,
    message: formatBlockedPanesSummary(blockedPanes),
    state: {
      isRunning: running,
      pid: running ? (readPidFile(cfg)?.pid ?? null) : null,
      startedAt: null,
      lastPollAt: new Date(),
      rateLimitStatus,
      blockedPanes,
      resumedPaneIds: [],
      totalResumeAttempts: 0,
      successfulResumes: 0,
      errorCount: 0,
    },
  };
}

/**
 * Format daemon state for CLI display
 */
export function formatDaemonState(state: DaemonState): string {
  const lines: string[] = [];

  // Status header
  if (state.isRunning) {
    lines.push(`✓ Daemon running (PID: ${state.pid})`);
  } else {
    lines.push('✗ Daemon not running');
  }

  // Timing info
  if (state.startedAt) {
    lines.push(`  Started: ${state.startedAt.toLocaleString()}`);
  }
  if (state.lastPollAt) {
    lines.push(`  Last poll: ${state.lastPollAt.toLocaleString()}`);
  }

  // Rate limit status
  lines.push('');
  if (state.rateLimitStatus) {
    if (state.rateLimitStatus.isLimited || isRateLimitStatusDegraded(state.rateLimitStatus)) {
      lines.push(`⚠ ${formatRateLimitStatus(state.rateLimitStatus)}`);
    } else {
      lines.push('✓ Not rate limited');
    }
  } else {
    lines.push('? Rate limit status unavailable');
  }

  // Blocked panes
  if (state.blockedPanes.length > 0) {
    lines.push('');
    lines.push(formatBlockedPanesSummary(state.blockedPanes));
  }

  // Statistics
  lines.push('');
  lines.push('Statistics:');
  lines.push(`  Resume attempts: ${state.totalResumeAttempts}`);
  lines.push(`  Successful: ${state.successfulResumes}`);
  lines.push(`  Errors: ${state.errorCount}`);

  if (state.lastError) {
    lines.push(`  Last error: ${state.lastError}`);
  }

  return lines.join('\n');
}

// Export pollLoop for use by the daemon subprocess
export { pollLoop };

/**
 * Poll loop entry point for daemon subprocess.
 * Reads config from file to avoid config injection via command line.
 */
export async function pollLoopWithConfigFile(configPath: string): Promise<void> {
  const configContent = readFileSync(configPath, 'utf-8');
  const config = JSON.parse(configContent) as Required<DaemonConfig>;

  // Clean up the temp config file now that we've read it
  try { unlinkSync(configPath); } catch { /* ignore cleanup errors */ }

  await pollLoop(config, true);
}
