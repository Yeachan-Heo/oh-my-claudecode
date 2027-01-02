#!/usr/bin/env node

/**
 * OMC Session Start Hook (Node.js)
 * Restores persistent mode states when session starts
 * Cross-platform: Windows, macOS, Linux
 */

import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync, symlinkSync, lstatSync, readlinkSync, unlinkSync, renameSync, statSync } from 'fs';
import { fork, spawn } from 'child_process';
import { performance } from 'node:perf_hooks';
import { loadRecallBridge } from './lib/recall-bridge.mjs';
import { join, dirname, basename, resolve, relative, isAbsolute, sep } from 'path';
import { homedir } from 'os';
import { createHash } from 'crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'url';
import { getClaudeConfigDir, getOmcConfigDir, getUpdateCheckCachePath } from './lib/config-dir.mjs';
import { advisoryMarkClaimed, claimAdvisoryMark, clearMainSessionMarks } from './lib/advisory-marks.mjs';
import { emitUpdateTelemetry, flushUpdateTelemetry } from './lib/update-telemetry.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { memoryOmcRoot, memoryProjectRootOf, observationQueueRoot } from './lib/memory-root.mjs';
import { getGlobalOmcStatePath } from './lib/global-state-root.mjs';
import { keepOmcOutOfGitOnCreate } from './lib/omc-git-exclude.mjs';
import { commitDeliveredStartBlocks, fitStartBlocks as fitStartBlocksIntoBudget } from './lib/start-blocks.mjs';
import { teamMailStartBlock } from './lib/team-mail-start.mjs';
// onboarding: checklist for the first startup (opt-in OMC_ONBOARDING=1)
import { loadOnboardingBlock } from './lib/onboarding.mjs';
// memory mode: the chosen mode is named in the observation index (opt-in OMC_MEMORY_MODE or the project file)
import { explicitMode, resolveMode } from './lib/memory-modes.mjs';
import { markMediaJobsDelivered } from './lib/media-jobs.mjs';
import { isToolGroupEnabled } from './lib/tool-groups.mjs';
// model-overlay: block for the session model (opt-in OMC_MODEL_OVERLAY=1)
import { isModelOverlayEnabled, prepareOverlay, recordsSessionModel, resolveSessionOwnerPid, resolveStartModel, sessionDirFor, writeHostModel, writeSessionModel } from './lib/model-overlay.mjs';
import { clearReadDedupSession, readDedupEnabled } from './lib/read-dedup.mjs';
import { atomicWriteFileSync } from './lib/atomic-write.mjs';
import { quotaHorizonNote } from './lib/quota-horizon.mjs';
import { offRecordEverSync, offRecordMarkedSync } from './lib/off-record-gate.mjs';
import { ensureBaseline, hookIntegrityMode, integrityStateDir } from './lib/hook-integrity.mjs';
import { repoMapStartBudgetChars, repoMapStartEnabled, repoMapStartTokens } from './lib/repo-map-config.mjs';
import {
  orderStableFirst,
  readStartFingerprintRuns,
  recordStartFingerprint,
  startFingerprintPath,
  stableSectionPredicate,
} from './lib/start-fingerprint.mjs';
import { escalationStartContext } from './lib/escalation-start.mjs';
import { identity, pathIdentity, publishCacheOccupancy, readOccupiedPluginRoots } from './lib/cache-occupancy.mjs';
import { SESSION_OWNER_PROBE_MS, claimSession, ownershipMode, resolveHostPid } from './lib/session-owner.mjs';
import { loadContextText, loadEnvelope } from './lib/context-text-loader.mjs';
import { presenceHintCheck } from './lib/presence-hint.mjs';
import { prWatchConfirm, prWatchPeek } from './lib/pr-watch-inbox.mjs';
import { changeWindowAdvisory } from './lib/change-window.mjs';
import { referenceContextBlock, startReferenceSyncInBackground } from './lib/references.mjs';
import { askStartText, sharedProjectDir, wishSummary } from './lib/wishlist.mjs';
import { isNonClaudeModelName, isTransparentLoopbackProxyUrl, isTruthyProviderFlag } from './lib/provider-env-helpers.mjs';
import { resolveInnerTimeoutMs } from './lib/hook-timeout.cjs';
import { autoMemoryEnabled, draftCount, readSummary, startedToday, storeLocationOf } from './lib/auto-memory-store.mjs';
import { clearPendingImport, importPointer, readPendingImport } from './lib/session-import-pointer.mjs';
import {
  claimMcpHealthRefresh,
  mcpHealthNotice,
  MCP_HEALTH_MAX_AGE_MS,
  MCP_HEALTH_REFRESH_INTERVAL_MS,
  readMcpHealth,
  refreshMcpHealth,
  readRequiredServers,
  toolSearchDisabled,
} from './lib/mcp-health.mjs';
import { childEnv } from './lib/windows-search.mjs';
import { startObserverInBackground } from './lib/observer-launch.mjs';
import { startMemoryBackupInBackground, startWatchRootsInBackground } from './lib/memory-session-launch.mjs';
import { observationIndexLines, INDEX_ROWS } from './lib/observation-index.mjs';
import { clearBridgeContext } from './lib/memory-bridge.mjs';
import { closeEvents, eventsDbPath, observationRowsOnRecord, observationsOn, openEvents, unmarkSessionEnded } from './lib/observation-store.mjs';
import { shouldRegisterSkillCuratorSession, shouldSpawnSkillCuratorChild } from './lib/skill-curator-spawn.mjs';
import { SEMANTIC_INDEX_BUILD_FLAG, startSemanticIndexBuild } from './lib/semantic-index-start.mjs';
import { MEMORY_REFRESH_FLAG, requestMemoryRefresh, runMemoryRefresh } from './lib/memory-refresh.mjs';
import { memorySwitch } from './lib/memory-switch.cjs';
import { spendAlertMessage } from './lib/spend-alert.mjs';
import { batchDeliver } from './lib/batch-deliver.mjs';
import { ensureNonInteractiveEnv } from './lib/non-interactive-env.mjs';
import { ensureGithubAccountEnv } from './lib/github-account.mjs';
import { isTopLevelSession, leanWorkerStart } from './lib/top-level-session.mjs';

// Detached update-cache refresh: argv flag and the child's overall deadline.
const REFRESH_UPDATE_CACHE_FLAG = '--refresh-update-cache';
// The 2 s registry poll plus the 1.5 s telemetry flush must fit; the hook's own 5 s budget never covers either.
const REFRESH_UPDATE_CACHE_DEADLINE_MS = 4500;
// Detached MCP health refresh: argv flag, then the project directory.
const REFRESH_MCP_HEALTH_FLAG = '--refresh-mcp-health';
// Detached skill-curator run (OMC_SKILL_CURATOR=1): argv flag and the child's overall deadline.
const SKILL_CURATOR_FLAG = '--run-skill-curator';
const SKILL_CURATOR_DEADLINE_MS = 3000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Claude config directory (respects CLAUDE_CONFIG_DIR env var) */
const configDir = getClaudeConfigDir();

// Import timeout-protected stdin reader (prevents hangs on Linux/Windows, see issue #240, #524)
let readStdin;
try {
  const mod = await import(pathToFileURL(join(__dirname, 'lib', 'stdin.mjs')).href);
  readStdin = mod.readStdin;
} catch {
  // Fallback: inline timeout-protected readStdin if lib module is missing
  readStdin = (timeoutMs = 5000) => new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) { settled = true; process.stdin.removeAllListeners(); process.stdin.destroy(); resolve(Buffer.concat(chunks).toString('utf-8')); }
    }, timeoutMs);
    process.stdin.on('data', (chunk) => { chunks.push(chunk); });
    process.stdin.on('end', () => { if (!settled) { settled = true; clearTimeout(timeout); resolve(Buffer.concat(chunks).toString('utf-8')); } });
    process.stdin.on('error', () => { if (!settled) { settled = true; clearTimeout(timeout); resolve(''); } });
    if (process.stdin.readableEnded) { if (!settled) { settled = true; clearTimeout(timeout); resolve(Buffer.concat(chunks).toString('utf-8')); } }
  });
}

// The user config file of omc (config.jsonc), the file the config loader reads as the user file.
function userConfigFile() {
  const base = process.platform === 'win32'
    ? (process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || join(homedir(), '.config'));
  return join(base, 'claude-omc', 'config.jsonc');
}

// Retired settings in use (they change nothing): one line from the table in dist/config/retired-keys.js, for a start in a workspace and outside
// one. A missing build or an unreadable file names nothing. The raw user and project files and the environment are read; values are never printed.
async function retiredSettingsNotice(directory) {
  try {
    const retiredKeys = await import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'config', 'retired-keys.js')).href);
    const { stripJsoncComments } = await import(pathToFileURL(join(__dirname, 'lib', 'agent-model-config.mjs')).href);
    const readJsoncFile = (path) => {
      try { return JSON.parse(stripJsoncComments(readFileSync(path, 'utf-8'))); } catch { return null; }
    };
    return retiredKeys.retiredKeyNotice({
      user: readJsoncFile(userConfigFile()),
      project: readJsoncFile(join(directory, '.claude', 'omc.jsonc')),
      env: process.env,
    });
  } catch {
    // best-effort: a missing build names nothing
    return null;
  }
}

// Read JSON file safely
function readJsonFile(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

const TOOL_FAILURE_TEMP_FILE_PATTERN = /^\.last-tool-error(?:-state)?\.json\.tmp\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOOL_FAILURE_TEMP_MIN_AGE_MS = 60_000;
const SANITIZED_TOOL_FAILURE_ERROR = 'Tool execution failed (details omitted for privacy).';

function unlinkRegularFile(path) {
  try {
    if (lstatSync(path).isFile()) unlinkSync(path);
  } catch {
    // Legacy-state cleanup is best-effort and must not affect SessionStart.
  }
}

function isSanitizedToolFailureState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  const keys = Object.keys(state).sort();
  return keys.length === 4
    && keys[0] === 'error'
    && keys[1] === 'retry_count'
    && keys[2] === 'timestamp'
    && keys[3] === 'tool_name'
    && typeof state.tool_name === 'string'
    && state.tool_name.length > 0
    && state.error === SANITIZED_TOOL_FAILURE_ERROR
    && typeof state.timestamp === 'string'
    && Number.isFinite(Date.parse(state.timestamp))
    && Number.isInteger(state.retry_count);
}

function purgeLegacyToolFailureFile(path) {
  let content;
  try {
    if (!lstatSync(path).isFile()) return;
    content = readFileSync(path, 'utf-8');
  } catch {
    return;
  }

  let state;
  try {
    state = JSON.parse(content);
  } catch {
    unlinkRegularFile(path);
    return;
  }
  if (!isSanitizedToolFailureState(state)) unlinkRegularFile(path);
}

function purgeToolFailureTemps(directory) {
  let entries;
  try {
    if (!lstatSync(directory).isDirectory()) return;
    entries = readdirSync(directory);
  } catch {
    return;
  }

  for (const name of entries) {
    if (!TOOL_FAILURE_TEMP_FILE_PATTERN.test(name)) continue;
    const path = join(directory, name);
    try {
      const stats = lstatSync(path);
      if (!stats.isFile()) continue;
      let state;
      try { state = JSON.parse(readFileSync(path, 'utf-8')); } catch {}
      if (isSanitizedToolFailureState(state) && Date.now() - stats.mtimeMs < TOOL_FAILURE_TEMP_MIN_AGE_MS) continue;
      unlinkRegularFile(path);
    } catch {
      // A concurrent or inaccessible temp file must not affect SessionStart.
    }
  }
}

const POST_TOOL_FAILURE_LOCK_WAIT_MS = 2500;
const POST_TOOL_FAILURE_SQLITE_BUSY_WAIT_MS = 100;
const POST_TOOL_FAILURE_PROCESS_PROBE_MAX_MS = 2000;
const SESSION_START_HOOK_TIMEOUT_MS = 5000;
const SESSION_START_OCCUPANCY_PROBE_MAX_MS = 2000;
const SESSION_START_OUTPUT_RESERVE_MS = 750;
// The MCP list record is written last: this much of the hook budget stays free for the write after its start identity probe.
const MCP_LIST_RECORD_WRITE_RESERVE_MS = 300;
// The presence line is the least important context, so its read gets a short share of the inner budget.
const SESSION_START_PRESENCE_BUDGET_MS = 1000;
const ABSORBED_STEP_BUDGET_MS = 1000;
const WORKSPACE_TREE_BUDGET_MS = 400;
// The batch collect talks to the provider, so it gets a longer budget than the local advisories.
const BATCH_COLLECT_BUDGET_MS = 2000;
const POST_TOOL_FAILURE_DEFERRED_WAIT_MS = 30_000;
const POST_TOOL_FAILURE_LOCK_RETRY_MS = 50;
const DEFERRED_TOOL_FAILURE_CLEANUP_FLAG = '--purge-legacy-tool-failure-state';
const STABILIZE_TOOL_FAILURE_CLEANUP_FLAG = '--stabilize-legacy-tool-failure-state';
const TOOL_FAILURE_CLEANUP_STABILIZATION_MS = 30_000;
const TOOL_FAILURE_CLEANUP_RESCAN_MS = 250;
// The occupancy probe starts powershell.exe on Windows (~0.8 s CPU each), so an
// active older root is rescanned once a minute; an inactive one is only probed
// again when the quiet period ends.
const TOOL_FAILURE_PLUGIN_ROOT_RESCAN_MS = 60_000;
const TOOL_FAILURE_CLEANUP_LIFETIME_WINDOWS = 10;
const TOOL_FAILURE_CLEANUP_MIN_LIFETIME_MS = 60_000;
let postToolFailureStateLockModule;

function postToolFailureLockWaitMs() {
  if (process.env.NODE_ENV === 'test') {
    const testWaitMs = Number(process.env.OMC_TEST_TOOL_FAILURE_LOCK_WAIT_MS);
    if (Number.isFinite(testWaitMs) && testWaitMs > 0) return Math.min(testWaitMs, POST_TOOL_FAILURE_LOCK_WAIT_MS);
  }
  return POST_TOOL_FAILURE_LOCK_WAIT_MS;
}

async function loadPostToolFailureStateLock() {
  if (!postToolFailureStateLockModule) {
    postToolFailureStateLockModule = await import(pathToFileURL(join(__dirname, 'lib', 'state-lock.mjs')).href);
  }
  return postToolFailureStateLockModule;
}

async function waitForPostToolFailureLock(canonicalPath, deadline) {
  const { acquireStateFileLockAtPathSync, getStateFileLockFailureKind } = await loadPostToolFailureStateLock();
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { lock: null, timedOut: true };
    const lock = acquireStateFileLockAtPathSync(
      `${canonicalPath}.lock`, 1, true, false,
      Math.min(POST_TOOL_FAILURE_SQLITE_BUSY_WAIT_MS, remaining),
      Math.min(POST_TOOL_FAILURE_PROCESS_PROBE_MAX_MS, remaining),
    );
    if (lock) return { lock, timedOut: false };
    if (getStateFileLockFailureKind() !== 'contention') return { lock: null, timedOut: false };
    const remainingAfterAttempt = deadline - Date.now();
    if (remainingAfterAttempt > 0) {
      await new Promise(resolve => setTimeout(resolve, Math.min(POST_TOOL_FAILURE_LOCK_RETRY_MS, remainingAfterAttempt)));
    }
  }
  return { lock: null, timedOut: true };
}

function releasePostToolFailureLock(lock) {
  return postToolFailureStateLockModule.releaseStateFileLockSync(lock);
}

function hasToolFailureArtifacts(directory, canonicalFilename) {
  try {
    if (!lstatSync(directory).isDirectory()) return false;
    const lockFilename = `${canonicalFilename}.lock`;
    const names = readdirSync(directory);
    if (names.some(name => name === lockFilename || TOOL_FAILURE_TEMP_FILE_PATTERN.test(name))) return true;
    return names.includes(canonicalFilename)
      && !isSanitizedToolFailureState(readJsonFile(join(directory, canonicalFilename)));
  } catch {
    return false;
  }
}

async function purgeToolFailureStateDirectory(directory, canonicalFilename, deadline, lifetimeDeadline = Infinity) {
  if (!hasToolFailureArtifacts(directory, canonicalFilename)) return false;
  const canonicalPath = join(directory, canonicalFilename);
  let postToolFailureLock;
  let lockWait;
  try {
    lockWait = await waitForPostToolFailureLock(canonicalPath, deadline);
  } catch {
    return false;
  }
  postToolFailureLock = lockWait.lock;
  if (!postToolFailureLock) return lockWait.timedOut;
  let releaseFailed = false;
  let pastLifetime = false;
  try {
    // The lock can be granted after the helper's lifetime ended: leave the artifacts.
    pastLifetime = Date.now() >= lifetimeDeadline;
    if (!pastLifetime) {
      purgeLegacyToolFailureFile(canonicalPath);
      purgeToolFailureTemps(directory);
    }
  } finally {
    releaseFailed = !releasePostToolFailureLock(postToolFailureLock);
  }
  return releaseFailed || pastLifetime;
}

function deferLegacyToolFailureCleanup(omcRoot, waitMs = POST_TOOL_FAILURE_DEFERRED_WAIT_MS) {
  try {
    const child = spawn(process.execPath, [__filename, DEFERRED_TOOL_FAILURE_CLEANUP_FLAG, omcRoot, String(waitMs)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Deferred cleanup is best-effort and must not delay SessionStart output.
  }
}

function toolFailureCleanupStabilizationMs() {
  if (process.env.NODE_ENV === 'test') {
    const testWindow = Number(process.env.OMC_TEST_TOOL_FAILURE_STABILIZATION_MS);
    if (Number.isFinite(testWindow) && testWindow > 0) return Math.min(testWindow, 5000);
  }
  return TOOL_FAILURE_CLEANUP_STABILIZATION_MS;
}

function toolFailurePluginRootRescanMs() {
  if (process.env.NODE_ENV === 'test') {
    const testInterval = Number(process.env.OMC_TEST_TOOL_FAILURE_PLUGIN_ROOT_RESCAN_MS);
    if (Number.isFinite(testInterval) && testInterval > 0) return Math.min(testInterval, TOOL_FAILURE_PLUGIN_ROOT_RESCAN_MS);
  }
  return TOOL_FAILURE_PLUGIN_ROOT_RESCAN_MS;
}

// Hard lifetime of the detached stabilization helper. Sessions on another plugin
// version can stay open for days, so waiting for them to exit is unbounded. The
// purge is idempotent and every SessionStart purges again and starts a new
// helper, so the helper may stop waiting. A caller-supplied cap can only shorten
// the derived default.
function toolFailureCleanupMaxLifetimeMs(stabilizationMs, requestedMs) {
  const defaultMs = Math.max(
    stabilizationMs * TOOL_FAILURE_CLEANUP_LIFETIME_WINDOWS,
    TOOL_FAILURE_CLEANUP_MIN_LIFETIME_MS,
  );
  return Number.isFinite(requestedMs) && requestedMs > 0 ? Math.min(requestedMs, defaultMs) : defaultMs;
}

function shouldStabilizeToolFailureCleanup() {
  if (process.env.NODE_ENV === 'test') {
    return Number(process.env.OMC_TEST_TOOL_FAILURE_STABILIZATION_MS) > 0;
  }
  return true;
}

function deferToolFailureCleanupStabilization(omcRoot) {
  if (!shouldStabilizeToolFailureCleanup() || process.env.OMC_HOOK_BACKGROUND_CHILD === '1') return;
  try {
    const child = spawn(process.execPath, [__filename, STABILIZE_TOOL_FAILURE_CLEANUP_FLAG, omcRoot, String(toolFailureCleanupStabilizationMs())], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Stabilization is best-effort and must not delay SessionStart output.
  }
}

function legacyToolFailureArtifactSnapshot(omcRoot) {
  const stateDir = join(omcRoot, 'state');
  const directories = [[stateDir, 'last-tool-error.json']];
  try {
    const sessionsDir = join(stateDir, 'sessions');
    if (lstatSync(sessionsDir).isDirectory()) {
      for (const sessionId of readdirSync(sessionsDir)) {
        directories.push([join(sessionsDir, sessionId), 'last-tool-error-state.json']);
      }
    }
  } catch {
    // The root-level record can still be inspected when sessions are unavailable.
  }

  const artifacts = [];
  for (const [directory, canonicalFilename] of directories) {
    let names;
    try {
      if (!lstatSync(directory).isDirectory()) continue;
      names = readdirSync(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      const isCanonical = name === canonicalFilename;
      const isLock = name === `${canonicalFilename}.lock`;
      const isTemp = TOOL_FAILURE_TEMP_FILE_PATTERN.test(name);
      if (!isCanonical && !isLock && !isTemp) continue;
      try {
        const path = join(directory, name);
        const stat = lstatSync(path);
        if (!stat.isFile()) continue;
        if (!isLock && isSanitizedToolFailureState(readJsonFile(path))) continue;
        artifacts.push(`${directory}\0${name}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`);
      } catch {
        // Ignore artifacts concurrently removed or replaced.
      }
    }
  }
  return artifacts.sort().join('\n');
}

// The identity probe may not outlive `lifetimeDeadline`. A probe that times out or
// has no time left identifies nothing, so every registry record is kept and its
// root counts as occupied.
function hasActiveOlderPluginRoot(lifetimeDeadline = Infinity) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot) return false;
  try {
    const currentRoot = pathIdentity(pluginRoot);
    const pluginVersionsDirectory = dirname(currentRoot);
    const { roots, unavailable } = readOccupiedPluginRoots(configDir, {
      probeTimeoutMs: Math.max(0, lifetimeDeadline - Date.now()),
    });
    if (unavailable) return true;
    return [...roots].some(root => root !== currentRoot && dirname(root) === pluginVersionsDirectory);
  } catch {
    return false;
  }
}

function resolveSessionPluginOccupancy(deadline) {
  if (!process.env.CLAUDE_PLUGIN_ROOT) return null;
  const ownerPid = resolveHostPid(process.env);
  const probeTimeoutMs = Math.max(
    0,
    Math.min(
      SESSION_START_OCCUPANCY_PROBE_MAX_MS,
      deadline - Date.now() - SESSION_START_OUTPUT_RESERVE_MS,
    ),
  );
  const occupancy = readOccupiedPluginRoots(configDir, { includePids: [ownerPid], probeTimeoutMs });
  publishCacheOccupancy(process.env.CLAUDE_PLUGIN_ROOT, configDir, ownerPid, occupancy.identities.get(ownerPid) ?? null);
  return occupancy;
}

async function waitForTestArtifactScanRelease(scan) {
  if (process.env.NODE_ENV !== 'test') return;
  const scanPrefix = `OMC_TEST_TOOL_FAILURE_${scan}_SCAN`;
  const readyPath = process.env[`${scanPrefix}_READY_PATH`];
  const releasePath = process.env[`${scanPrefix}_RELEASE_PATH`];
  if (!readyPath || !releasePath) return;
  try {
    writeFileSync(readyPath, 'ready');
    const deadline = Date.now() + 30_000;
    while (!existsSync(releasePath) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } catch {
    // Test-only synchronization must not affect cleanup behavior.
  }
}

function signalTestDeferredToolFailureCleanupReady() {
  if (process.env.NODE_ENV !== 'test') return;
  const readyPath = process.env.OMC_TEST_TOOL_FAILURE_DEFERRED_CLEANUP_READY_PATH;
  if (!readyPath) return;
  try {
    writeFileSync(readyPath, 'ready');
  } catch {
    // Test-only synchronization must not affect cleanup behavior.
  }
}

async function stabilizeLegacyToolFailureState(omcRoot, stabilizationMs, maxLifetimeMs = toolFailureCleanupMaxLifetimeMs(stabilizationMs)) {
  const stateDir = join(omcRoot, 'state');
  const lifetimeDeadline = Date.now() + maxLifetimeMs;
  let olderPluginActive = hasActiveOlderPluginRoot(lifetimeDeadline);
  let quietUntil = Date.now() + stabilizationMs;
  let nextPluginRootCheck = Date.now() + toolFailurePluginRootRescanMs();
  while (true) {
    const now = Date.now();
    if (now >= lifetimeDeadline) return;
    try {
      if (!lstatSync(stateDir).isDirectory()) return;
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') return;
    }

    let pluginRootChecked = false;
    if (now >= nextPluginRootCheck && olderPluginActive) {
      olderPluginActive = hasActiveOlderPluginRoot(lifetimeDeadline);
      nextPluginRootCheck = now + toolFailurePluginRootRescanMs();
      pluginRootChecked = true;
    }
    if (now >= quietUntil && !olderPluginActive) {
      if (!pluginRootChecked) olderPluginActive = hasActiveOlderPluginRoot(lifetimeDeadline);
      nextPluginRootCheck = Date.now() + toolFailurePluginRootRescanMs();
      if (!olderPluginActive) return;
    }
    const remainingQuietMs = quietUntil - Date.now();
    const pollDelayMs = remainingQuietMs > 0
      ? Math.min(TOOL_FAILURE_CLEANUP_RESCAN_MS, remainingQuietMs)
      : TOOL_FAILURE_CLEANUP_RESCAN_MS;
    await new Promise(resolve => setTimeout(resolve, pollDelayMs));
  }

  const stateLock = await loadPostToolFailureStateLock();
  // The state directory can appear at or after the deadline: bound the lock wait by the remaining lifetime.
  const workerLock = stateLock.acquireStateFileLockAtPathSync(
    join(stateDir, '.legacy-tool-failure-cleanup-worker.lock'), 300, true, false,
    undefined, undefined, Math.max(0, lifetimeDeadline - Date.now()),
  );
  if (!workerLock) return;

  try {
    // The lock can be granted at the deadline: release it without doing any work.
    if (Date.now() >= lifetimeDeadline) return;
    quietUntil = Date.now() + stabilizationMs;
    let artifactSnapshot = legacyToolFailureArtifactSnapshot(omcRoot);
    await waitForTestArtifactScanRelease('INITIAL');
    olderPluginActive = hasActiveOlderPluginRoot(lifetimeDeadline);
    nextPluginRootCheck = Date.now() + toolFailurePluginRootRescanMs();
    while (true) {
      const now = Date.now();
      if (now >= lifetimeDeadline) return;
      let pluginRootChecked = false;
      if (now >= nextPluginRootCheck && olderPluginActive) {
        olderPluginActive = hasActiveOlderPluginRoot(lifetimeDeadline);
        nextPluginRootCheck = now + toolFailurePluginRootRescanMs();
        pluginRootChecked = true;
      }
      const currentArtifactSnapshot = legacyToolFailureArtifactSnapshot(omcRoot);
      if (currentArtifactSnapshot !== artifactSnapshot) {
        artifactSnapshot = currentArtifactSnapshot;
        quietUntil = now + stabilizationMs;
      }
      if (currentArtifactSnapshot) {
        const cleanupPending = await purgeLegacyToolFailureState(omcRoot, POST_TOOL_FAILURE_LOCK_WAIT_MS, false, lifetimeDeadline);
        if (cleanupPending) quietUntil = Date.now() + stabilizationMs;
      }
      if (Date.now() >= quietUntil && !olderPluginActive) {
        if (!pluginRootChecked) olderPluginActive = hasActiveOlderPluginRoot(lifetimeDeadline);
        nextPluginRootCheck = Date.now() + toolFailurePluginRootRescanMs();
        if (!olderPluginActive) {
          await waitForTestArtifactScanRelease('FINAL');
          const finalArtifactSnapshot = legacyToolFailureArtifactSnapshot(omcRoot);
          if (finalArtifactSnapshot !== artifactSnapshot) {
            artifactSnapshot = finalArtifactSnapshot;
            quietUntil = Date.now() + stabilizationMs;
            if (finalArtifactSnapshot) {
              const cleanupPending = await purgeLegacyToolFailureState(omcRoot, POST_TOOL_FAILURE_LOCK_WAIT_MS, false, lifetimeDeadline);
              if (cleanupPending) quietUntil = Date.now() + stabilizationMs;
            }
            continue;
          }
          break;
        }
      }
      const remainingQuietMs = quietUntil - Date.now();
      const pollDelayMs = remainingQuietMs > 0
        ? Math.min(TOOL_FAILURE_CLEANUP_RESCAN_MS, remainingQuietMs)
        : TOOL_FAILURE_CLEANUP_RESCAN_MS;
      await new Promise(resolve => setTimeout(resolve, pollDelayMs));
    }
  } finally {
    stateLock.releaseStateFileLockSync(workerLock);
  }
}

async function purgeLegacyToolFailureState(omcRoot, waitMs = postToolFailureLockWaitMs(), deferOnTimeout = true, lifetimeDeadline = Infinity) {
  const deadline = Math.min(Date.now() + waitMs, lifetimeDeadline);
  const stateDir = join(omcRoot, 'state');
  try {
    if (!lstatSync(stateDir).isDirectory()) return false;
  } catch {
    return false;
  }

  const directories = [[stateDir, 'last-tool-error.json']];
  const sessionsDir = join(stateDir, 'sessions');
  let sessions;
  try {
    sessions = lstatSync(sessionsDir).isDirectory() ? readdirSync(sessionsDir) : [];
  } catch {
    sessions = [];
  }

  for (const sessionId of sessions) {
    const sessionDir = join(sessionsDir, sessionId);
    try {
      if (lstatSync(sessionDir).isDirectory()) directories.push([sessionDir, 'last-tool-error-state.json']);
    } catch {
      // Skip inaccessible or replaced session directories.
    }
  }

  const cleanupPending = (await Promise.all(
    directories.map(([directory, filename]) => purgeToolFailureStateDirectory(directory, filename, deadline, lifetimeDeadline)),
  )).some(Boolean);
  if (cleanupPending && deferOnTimeout && !shouldStabilizeToolFailureCleanup()) {
    deferLegacyToolFailureCleanup(omcRoot, POST_TOOL_FAILURE_DEFERRED_WAIT_MS);
  }
  return cleanupPending;
}

const WORKFLOW_SLOT_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

function isWorkflowSlotTombstonedForMode(omcRoot, mode, sessionId) {
  const safeSessionId = typeof sessionId === 'string' && SAFE_SESSION_ID_PATTERN.test(sessionId) ? sessionId : '';
  const ledgerPath = safeSessionId
    ? join(omcRoot, 'state', 'sessions', safeSessionId, 'skill-active-state.json')
    : join(omcRoot, 'state', 'skill-active-state.json');
  const ledger = readJsonFile(ledgerPath);
  const slot = ledger?.active_skills?.[mode];
  if (!slot || typeof slot !== 'object') return false;
  if (typeof slot.completed_at !== 'string' || !slot.completed_at) return false;
  const completedAt = new Date(slot.completed_at).getTime();
  if (!Number.isFinite(completedAt)) return true;
  return Date.now() - completedAt < WORKFLOW_SLOT_TOMBSTONE_TTL_MS;
}

function shouldRestoreModeState(omcRoot, mode, state, sessionId) {
  if (!state?.active) return false;
  if (isWorkflowSlotTombstonedForMode(omcRoot, mode, sessionId)) return false;
  return true;
}

function readLinuxBootId() {
  try {
    if (!existsSync(LINUX_BOOT_ID_PATH)) return undefined;
    const bootId = readFileSync(LINUX_BOOT_ID_PATH, 'utf-8').trim();
    return bootId || undefined;
  } catch {
    return undefined;
  }
}

function sessionStateDir(omcRoot, sessionId) {
  return join(omcRoot, 'state', 'sessions', sessionId);
}

function sessionStartedMarkerPath(omcRoot, sessionId) {
  return join(sessionStateDir(omcRoot, sessionId), SESSION_STARTED_MARKER_FILE);
}

// True when a component below base, down to filePath itself, is a symbolic link. The base is not checked: it may be a link.
function pathHasSymbolicLink(base, filePath) {
  let current = base;
  for (const part of relative(base, filePath).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      // A missing component is not a link.
    }
  }
  return false;
}

function writeSessionStartedMarker(omcRoot, directory, sessionId, transcriptPath) {
  if (!sessionId || !SAFE_SESSION_ID_PATTERN.test(sessionId)) return;
  try {
    const stateDir = join(omcRoot, 'state');
    const dir = sessionStateDir(omcRoot, sessionId);
    const markerPath = sessionStartedMarkerPath(omcRoot, sessionId);
    // A link on the way to either file is never written through.
    if (pathHasSymbolicLink(stateDir, markerPath) || pathHasSymbolicLink(stateDir, join(dir, LAST_START_FILE))) return;
    mkdirSync(dir, { recursive: true });
    const tmuxPane = process.env.TMUX_PANE ?? '';
    const tmuxSocket = tmuxSocketFromEnv(process.env.TMUX);
    const startedAt = new Date().toISOString();
    atomicWriteFileSync(join(dir, LAST_START_FILE), JSON.stringify({ session_id: sessionId, started_at: startedAt }));
    atomicWriteFileSync(
      markerPath,
      JSON.stringify({
        session_id: sessionId,
        started_at: startedAt,
        cwd: directory,
        pid: process.pid,
        // Do not persist process.ppid here: installed hooks run through
        // scripts/run.cjs, whose short-lived process exits as soon as this
        // hook returns. Treating that runner PID as owner liveness caused
        // later SessionStart hooks to falsely clean live session state.
        boot_id: readLinuxBootId(),
        // Lets `omc operate` find the session behind a tmux pane and read its transcript.
        ...(typeof transcriptPath === 'string' && transcriptPath ? { transcript_path: transcriptPath } : {}),
        // A pane id repeats across tmux servers, so the pane is recorded with the server socket it lives on.
        ...(TMUX_PANE_PATTERN.test(tmuxPane) && tmuxSocket ? { tmux_pane: tmuxPane, tmux_socket: tmuxSocket } : {}),
      }, null, 2),
    );
  } catch {
    // Best-effort only; SessionStart must remain non-blocking.
  }
}

/**
 * Records the MCP server list this session starts with (mcp-lists/<sessionId>.json) for `omc mcp stale`.
 * Off unless OMC_MCP_LIST_RECORD=1: the Claude MCP config is not read otherwise. A compact start keeps its record; a resume or
 * fork in the same host process copies the list that process started with. The list is not written when the config cannot be
 * read completely. The start identity probe may run until 300 ms before `deadline` (epoch ms); it is skipped when `occupancy`, the
 * resolveSessionPluginOccupancy result, read this host's identity already. Best-effort: a failure here never blocks SessionStart.
 */
async function recordMcpListAtStart(directory, sessionId, source, deadline, occupancy) {
  if (process.env.OMC_MCP_LIST_RECORD !== '1' || !sessionId || source === 'compact') return;
  try {
    const { recordMcpList } = await import(pathToFileURL(join(__dirname, 'lib', 'mcp-list-record.mjs')).href);
    const { configuredServers } = await import(pathToFileURL(join(__dirname, 'lib', 'mcp-config.mjs')).href);
    // CLAUDE_MCP_CONFIG_PATH wins; otherwise the .claude.json Claude Code reads for this config dir (the default ~/.claude keeps ~/.claude.json).
    const claudeConfigPath = process.env.CLAUDE_MCP_CONFIG_PATH?.trim()
      || join(configDir === join(homedir(), '.claude') ? homedir() : configDir, '.claude.json');
    const tmuxPane = process.env.TMUX_PANE ?? '';
    const hostPid = resolveHostPid(process.env);
    recordMcpList({
      sessionId,
      source,
      cwd: directory,
      tmuxPane: TMUX_PANE_PATTERN.test(tmuxPane) ? tmuxPane : null,
      tmuxSocket: tmuxSocketFromEnv(process.env.TMUX),
      hostPid,
      configDir,
      // The occupancy resolution read this host's identity already; the probe is skipped, so on Windows no second PowerShell starts.
      knownHostStart: occupancy?.identities.has(hostPid) ? occupancy.identities.get(hostPid) : undefined,
      identityTimeoutMs: Math.max(0, deadline - Date.now() - MCP_LIST_RECORD_WRITE_RESERVE_MS),
      // Read only when no record of this host process is carried over. A warning would repeat at every start, so none is printed.
      servers: () => {
        let unreadable = false;
        const found = configuredServers({
          projectDir: directory,
          configDir,
          claudeConfigPath,
          warn: () => {},
          onUnreadable: () => { unreadable = true; },
        });
        return unreadable ? null : found;
      },
    });
  } catch {
    // Best-effort: an unreadable config or record leaves no record for this session.
  }
}

function removeSessionStartedMarker(omcRoot, sessionId) {
  if (!sessionId || !SAFE_SESSION_ID_PATTERN.test(sessionId)) return;
  try {
    const markerPath = sessionStartedMarkerPath(omcRoot, sessionId);
    if (existsSync(markerPath)) unlinkSync(markerPath);
  } catch {
    // Best-effort only.
  }
}

/**
 * Return true only when SessionStart has durable abandonment evidence.
 *
 * Claude Code SessionStart input currently provides session metadata such as
 * session_id, transcript_path, cwd, source, model, and agent_type, but no
 * stable owner process for the interactive session. In installed OMC hooks the
 * immediate hook parent belongs to scripts/run.cjs and is intentionally
 * short-lived, so same-boot PID liveness checks are not reliable here. SessionEnd
 * remains the primary same-boot cleanup path; SessionStart only reconciles
 * durable leftovers, such as markers from a previous OS boot.
 */
function hasDurableAbandonmentEvidence(marker) {
  const storedBootId = typeof marker?.boot_id === 'string' ? marker.boot_id : undefined;
  const currentBootId = readLinuxBootId();
  if (storedBootId && currentBootId && storedBootId !== currentBootId) {
    return true;
  }

  // Same-boot hard-kill cleanup requires a durable owner signal. Claude Code
  // does not currently provide one to hooks, so keep active state rather than
  // guessing from hook-runner process ancestry or transcript metadata.
  return false;
}

function cleanupSessionModeState(omcRoot, sessionId) {
  const sessionDir = sessionStateDir(omcRoot, sessionId);
  for (const file of SESSION_END_MODE_STATE_FILES) {
    try {
      const filePath = join(sessionDir, file);
      const state = readJsonFile(filePath);
      if (state?.active === true || file === 'skill-active-state.json') {
        unlinkSync(filePath);
      }
    } catch {
      // Leave ambiguous/unreadable state untouched.
    }
  }
}

function cleanupMissionStateForSession(omcRoot, sessionId) {
  const missionStatePath = join(omcRoot, 'state', 'mission-state.json');
  const parsed = readJsonFile(missionStatePath);
  if (!Array.isArray(parsed?.missions)) return;

  const before = parsed.missions.length;
  parsed.missions = parsed.missions.filter((mission) => {
    if (mission?.source !== 'session') return true;
    const missionId = typeof mission.id === 'string' ? mission.id : '';
    return !missionId.includes(sessionId);
  });
  if (parsed.missions.length !== before) {
    parsed.updatedAt = new Date().toISOString();
    try {
      // A link at the file is never written through.
      if (pathHasSymbolicLink(join(omcRoot, 'state'), missionStatePath)) return;
      atomicWriteFileSync(missionStatePath, JSON.stringify(parsed, null, 2));
    } catch {
      // Best-effort only.
    }
  }
}

/** Epoch ms of a time field of a JSON record, or of the file mtime when the field is missing or unreadable. */
function timeOf(filePath, field) {
  const parsed = Date.parse(String(readJsonFile(filePath)?.[field] ?? ''));
  if (!Number.isNaN(parsed)) return parsed;
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * True when the session-started marker was written after the session-end record, or when that cannot be told.
 * A marker written after the end belongs to a session resumed under the same id.
 */
function markerStartedAfterSessionEnd(omcRoot, sessionId) {
  const started = timeOf(sessionStartedMarkerPath(omcRoot, sessionId), 'started_at');
  const ended = timeOf(join(omcRoot, 'sessions', `${sessionId}.json`), 'ended_at');
  return started === undefined || ended === undefined || started > ended;
}

function reconcileAbandonedSessionStarts(omcRoot, currentSessionId) {
  const sessionsDir = join(omcRoot, 'state', 'sessions');
  if (!existsSync(sessionsDir)) return;

  let entries = [];
  try {
    entries = readdirSync(sessionsDir);
  } catch {
    return;
  }

  for (const sessionId of entries) {
    if (!SAFE_SESSION_ID_PATTERN.test(sessionId) || sessionId === currentSessionId) continue;

    const marker = readJsonFile(sessionStartedMarkerPath(omcRoot, sessionId));
    if (!marker || marker.session_id !== sessionId) continue;

    if (existsSync(join(omcRoot, 'sessions', `${sessionId}.json`))) {
      if (!markerStartedAfterSessionEnd(omcRoot, sessionId)) removeSessionStartedMarker(omcRoot, sessionId);
      continue;
    }

    if (!hasDurableAbandonmentEvidence(marker)) continue;

    cleanupSessionModeState(omcRoot, sessionId);
    cleanupMissionStateForSession(omcRoot, sessionId);
    // Leave the record SessionEnd leaves, so the stale-state sweep can tell this session ended.
    try {
      const endedPath = join(omcRoot, 'sessions', `${sessionId}.json`);
      if (!existsSync(endedPath) && SAFE_SESSION_ID_PATTERN.test(sessionId) && !pathHasSymbolicLink(omcRoot, endedPath)) {
        mkdirSync(join(omcRoot, 'sessions'), { recursive: true });
        atomicWriteFileSync(endedPath, JSON.stringify({ session_id: sessionId, ended_at: new Date().toISOString(), reason: 'abandoned' }));
      }
    } catch {
      // Best-effort: without the record the sweep keeps these files as unknown.
    }
    removeSessionStartedMarker(omcRoot, sessionId);

    try {
      const sessionDir = sessionStateDir(omcRoot, sessionId);
      if (readdirSync(sessionDir).length === 0) {
        rmSync(sessionDir, { recursive: false, force: true });
      }
    } catch {
      // Leave non-empty/unreadable directories untouched.
    }
  }
}

// Off by default; OMC_PROJECT_MEMORY_FRAME=1 or true turns it on.
function projectMemoryFrameEnabled() {
  return ['1', 'true'].includes(String(process.env.OMC_PROJECT_MEMORY_FRAME ?? '').trim().toLowerCase());
}

// The reference-only frame, read from the built formatter (PROJECT_MEMORY_FRAME). Null when the switch is off or the built formatter
// does not export it (dist is rebuilt by release, not by feature commits).
async function projectMemoryFrameText() {
  if (!projectMemoryFrameEnabled()) return null;
  try {
    const formatter = await import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'hooks', 'project-memory', 'formatter.js')).href);
    return typeof formatter.PROJECT_MEMORY_FRAME === 'string' ? formatter.PROJECT_MEMORY_FRAME : null;
  } catch {
    return null;
  }
}

// OMC_START_STABLE_FIRST: the predicate of the sections that held their hash for the last runs (scripts/lib/start-fingerprint.mjs),
// or null when the switch is off and the order stays as it is.
function startStableFirstPredicate(omcRoot) {
  if (!['1', 'true'].includes(String(process.env.OMC_START_STABLE_FIRST ?? '').trim().toLowerCase())) return null;
  try {
    return stableSectionPredicate(readStartFingerprintRuns(startFingerprintPath(omcRoot)));
  } catch {
    return null;
  }
}

// One fingerprint line for the sections that went out. It measures the context, so a failure never changes the output.
// Off by default; OMC_START_FINGERPRINT=1 or true turns the recording on.
function recordStartFingerprintSafely(omcRoot, sessionId, source, sections) {
  if (sections.length === 0) return;
  if (!['1', 'true'].includes(String(process.env.OMC_START_FINGERPRINT ?? '').trim().toLowerCase())) return;
  try {
    recordStartFingerprint(omcRoot, { sessionId, source, sections });
  } catch {
    // The fingerprint is a measurement only.
  }
}

function getRuntimeBaseDir() {
  return process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..');
}

async function loadProjectMemoryModules() {
  try {
    const runtimeBase = getRuntimeBaseDir();
    const [
      projectMemoryStorage,
      projectMemoryFormatter,
      rulesFinder,
    ] = await Promise.all([
      import(pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'project-memory', 'storage.js')).href),
      import(pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'project-memory', 'formatter.js')).href),
      import(pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'rules-injector', 'finder.js')).href),
    ]);
    // Only the workspace tree uses the hot-path tracker, so a build without it keeps the memory summary.
    const hotPathTracker = await import(pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'project-memory', 'hot-path-tracker.js')).href)
      .catch(() => null);

    // The offline tuner switch: a build without the tuner module shows the directives without provisional corrections.
    const tunerState = await import(pathToFileURL(join(runtimeBase, 'dist', 'features', 'tuner', 'state.js')).href).catch(() => null);

    return {
      loadProjectMemory: projectMemoryStorage.loadProjectMemory,
      formatContextSummary: projectMemoryFormatter.formatContextSummary,
      // Opt-in (OMC_PROJECT_MEMORY_FRAME=1 or true): the framed summary, used unless the rules message carries the frame (see
      // resolveProjectMemorySummary). Null when the built formatter does not export it (dist is rebuilt by release, not by feature commits).
      formatContextSummaryFramed: projectMemoryFrameEnabled() ? (projectMemoryFormatter.formatContextSummaryWithFrame ?? null) : null,
      findProjectRoot: rulesFinder.findProjectRoot,
      getTopHotPaths: hotPathTracker?.getTopHotPaths,
      isTunerOn: tunerState?.isTunerOn,
    };
  } catch {
    return null;
  }
}


function dispatchSessionStartNotificationInBackground(pluginRoot, payload) {
  if (!pluginRoot || process.env.OMC_NOTIFY === '0') return;

  let serializedPayload;
  try {
    serializedPayload = JSON.stringify(payload);
  } catch {
    return;
  }

  const notificationsModuleUrl = pathToFileURL(join(pluginRoot, 'dist', 'notifications', 'index.js')).href;
  const childSource = `import(${JSON.stringify(notificationsModuleUrl)})\n`
    + `  .then(({ notify }) => notify('session-start', ${serializedPayload}))\n`
    + `  .catch(() => {});`;

  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        OMC_HOOK_BACKGROUND_CHILD: '1',
      },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Notification dispatch is best-effort and must never affect hook output.
  }
}

// Detached one-time replacement of a reply listener from before the update (see replaceUnversionedListener in reply-listener.ts).
// The hook does not wait for it. A replacement that fails before the old listener is stopped leaves it running, to be tried again at the next start;
// once it is stopped, a successor that does not start is tried once more, and the next start then takes over the cursors left on disk.
// The child exits only after replaceUnversionedListener returns, which waits for the successor's start identity to be recorded.
function replaceUnversionedListenerInBackground(pluginRoot) {
  const moduleUrl = pathToFileURL(join(pluginRoot, 'dist', 'notifications', 'reply-listener.js')).href;
  const childSource = `import(${JSON.stringify(moduleUrl)})\n`
    + `  .then(({ replaceUnversionedListener }) => replaceUnversionedListener())\n`
    + `  .then(() => process.exit(0), () => process.exit(1));`;

  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The replacement is best-effort: the listener keeps running its old code until the next start.
  }
}

// True when the OMC service program owns the reply listener (src/features/service/status.ts). Any failure answers false, so the hook starts it as before.
async function replyListenerServiceOwned(pluginRoot) {
  try {
    const status = await import(pathToFileURL(join(pluginRoot, 'dist', 'features', 'service', 'status.js')).href);
    return status.serviceOwns('reply-listener') === true;
  } catch {
    return false;
  }
}

function reconcileSessionEndJobsInBackground(pluginRoot, directory) {
  const workerModuleUrl = pathToFileURL(join(pluginRoot, 'dist', 'hooks', 'session-end', 'worker.js')).href;
  const childSource = `import(${JSON.stringify(workerModuleUrl)})\n`
    + `  .then(({ reconcileSessionEndJobs }) => reconcileSessionEndJobs?.(${JSON.stringify(directory)}))\n`
    + `  .catch(() => {});`;

  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Reconciliation is best-effort and must not delay SessionStart.
  }
}

// The setting of the leftover sweep, written to the sweep's state directory. A detached sweep reads this file before each cycle, so the mode
// is the one of the most recently started top-level session, not the frozen environment the sweep was spawned with. Nothing is written while the
// setting is off and the file does not exist, that is, while the feature has never been on.
function syncAbandonedMode(env) {
  const setting = env.OMC_ABANDONED_CLEANUP;
  const mode = setting === 'report' || setting === 'stop' ? setting : 'off';
  const file = getGlobalOmcStatePath('abandoned', 'cleanup-mode');
  if (!existsSync(file)) {
    if (mode !== 'off') atomicWriteFileSync(file, `${mode}\n`);
    return;
  }
  if (readFileSync(file, 'utf8').trim() !== mode) atomicWriteFileSync(file, `${mode}\n`);
}

// Detached sweep of the leftovers of earlier sessions (dist/features/abandoned/sweep.js). The sweep runs for up to 24 hours, so its cwd is
// the home directory: on Windows a directory that is a process's cwd cannot be removed while the process runs.
function sweepAbandonedInBackground(pluginRoot) {
  const sweepModuleUrl = pathToFileURL(join(pluginRoot, 'dist', 'features', 'abandoned', 'sweep.js')).href;
  const childSource = `import(${JSON.stringify(sweepModuleUrl)})\n`
    + `  .then(({ runAbandonedSweep }) => runAbandonedSweep())\n`
    + `  .then(() => process.exit(0), () => process.exit(1));`;

  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: homedir(),
      env: { ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The sweep is best-effort: the next start runs it again.
  }
}

function hasProjectMemoryContent(memory) {
  return Boolean(
    memory &&
    (
      memory.userDirectives?.length ||
      memory.customNotes?.length ||
      memory.hotPaths?.length ||
      memory.techStack?.languages?.length ||
      memory.techStack?.frameworks?.length ||
      memory.build?.buildCommand ||
      memory.build?.testCommand
    )
  );
}

// A note that omc memory consolidate moved to a wiki page is left out while its text is the one moved, under OMC_MEMORY=1 only. This is the
// rule of isServedByPage (src/hooks/project-memory/types.ts), repeated here because the script reads the memory through the built modules
// and does not import it: the page's state does not matter, and an edit of the text brings the note back.
function isServedByPageNote(note) {
  const moved = note?.moved;
  if (!moved || typeof moved.page !== 'string' || typeof note.content !== 'string') return false;
  return memorySwitch('memory', process.env) && moved.sha256 === createHash('sha256').update(note.content).digest('hex');
}

// The notes the summary may show: the ones served by a page are left out (isServedByPageNote).
function notesNotServedByPage(memory) {
  if (!Array.isArray(memory?.customNotes)) return memory;
  return { ...memory, customNotes: memory.customNotes.filter((note) => !isServedByPageNote(note)) };
}

async function resolveProjectMemorySummary(projectRoot, projectMemoryModules, directory, memoryPending) {
  const {
    formatContextSummary,
    formatContextSummaryFramed,
    isTunerOn,
    loadProjectMemory,
  } = projectMemoryModules;

  // The root is resolved once per start (projectMemoryRoot); null when the memory location is refused, so nothing is injected.
  if (!projectRoot) {
    return '';
  }

  // The rescan before this step saves the memory; this only reads it.
  const loaded = await loadProjectMemory?.(projectRoot);
  // Under OMC_MEMORY=1 the rules (directives and manual notes) leave the summary when the memory module answered (memoryStartContext):
  // the module then shows the approved and not-reviewed ones itself, and an answer with no rules leaves none to show. Without an answer
  // the summary keeps them, and the start notice says their approval was not checked. The notes moved to a wiki page stay out either way.
  const memoryStart = await memoryPending;
  const answered = memoryStart?.answered === true;
  const memory = loaded && answered ? { ...loaded, userDirectives: [], customNotes: [] } : notesNotServedByPage(loaded);

  if (!hasProjectMemoryContent(memory)) {
    return '';
  }

  // With the offline tuner on, the summary shows the provisional corrections of the directives, marked (provisional). With it off
  // the formatter is called as before (no context argument).
  // The tuner switch is read for the directory of this session: a linked worktree keeps its own switch (see startTunerInBackground).
  const tunerArgs = isTunerOn?.(directory) === true ? [{ tunerOn: true }] : [];
  // With the cleaning switch on the formatter writes hot paths and commands exactly (escaped, not cleaned) and fits the summary
  // by whole lines; a built formatter without the third parameter ignores it and the summary is cleaned as a block below.
  // With the frame on, the summary is framed unless the rules message before it carries the frame. That frame covers the rules and the
  // summary after them: the budget keeps the summary only when the rules message before it is kept whole (selectSessionStartSections).
  const summaryOf = formatContextSummaryFramed && memoryStart?.rulesFramed !== true ? formatContextSummaryFramed : formatContextSummary;
  const summary = contextText
    ? await summaryOf(memory, tunerArgs[0], contextText)
    : await summaryOf(memory, ...tunerArgs);
  return summary?.trim() || '';
}

// Semantic version comparison (for cache cleanup sorting and update checks)
function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = version.trim().match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) return null;
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4]?.split('.') ?? [],
  };
}

function semverCompare(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  }
  if (pa.prerelease.length === 0 || pb.prerelease.length === 0) {
    return pb.prerelease.length - pa.prerelease.length;
  }
  for (let i = 0; i < Math.max(pa.prerelease.length, pb.prerelease.length); i++) {
    const aPart = pa.prerelease[i];
    const bPart = pb.prerelease[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNumeric = /^\d+$/.test(aPart);
    const bNumeric = /^\d+$/.test(bPart);
    if (aNumeric && bNumeric) return Number(aPart) - Number(bPart);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aPart.localeCompare(bPart);
  }
  return 0;
}

const DEFAULT_SESSION_START_CONTEXT_BUDGET = 6000;
// The most the context reaches with the repo map: Claude Code cuts one hook's additionalContext at 10000 characters.
const SESSION_START_MAX_CHARS = 9800;

// Aggregate character budget shared by everything SessionStart injects.
// Override with OMC_SESSION_START_CONTEXT_BUDGET (positive integer). Any other
// value falls back to the default so a bad setting can never blank the context.
// The default is DEFAULT_SESSION_START_CONTEXT_BUDGET. The repo map adds its budget only while the map block is in the context
// (withRepoMap), and never past SESSION_START_MAX_CHARS; an explicit budget is used as it is.
function resolveSessionStartContextBudget(withRepoMap = false) {
  const raw = (process.env.OMC_SESSION_START_CONTEXT_BUDGET || '').trim();
  const parsed = Number(raw);
  if (raw && Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  if (!withRepoMap) return DEFAULT_SESSION_START_CONTEXT_BUDGET;
  return Math.min(DEFAULT_SESSION_START_CONTEXT_BUDGET + repoMapStartBudgetChars(), SESSION_START_MAX_CHARS);
}

// The budget of the messages built so far: the map's extra budget applies only once the map block is among them.
function sessionStartBudgetFor(messages) {
  return resolveSessionStartContextBudget(messages.some((message) => message.startsWith('<repo-map>')));
}

function sessionStartOmissionNotice(budget) {
  return `[Additional SessionStart context omitted to preserve the ${budget}-character aggregate budget.]`;
}

const SESSION_STARTED_MARKER_FILE = 'session-started.json';
// Start time of the last SessionStart, read by the session-end manifest to tell a resumed session from a repeated end.
const LAST_START_FILE = 'last-start.json';
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const TMUX_PANE_PATTERN = /^%\d+$/;

/** The tmux server socket from $TMUX (`<socket>,<server pid>,<session index>`), or null when it is not an absolute path. */
function tmuxSocketFromEnv(value) {
  const socket = String(value ?? '').split(',')[0] ?? '';
  return socket.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(socket) ? socket : null;
}
const LINUX_BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
const SESSION_END_MODE_STATE_FILES = [
  'autopilot-state.json',
  'autoresearch-state.json',
  'team-state.json',
  'ralph-state.json',
  'ultrawork-state.json',
  'ultraqa-state.json',
  'ralplan-state.json',
  'deep-interview-state.json',
  'self-improve-state.json',
  'skill-active-state.json',
];

import { MODEL_ROUTING_OVERRIDE_MESSAGE } from './lib/model-routing-override-message.mjs';
import { NATIVE_FIRST_MESSAGE, nativeFirstOn } from './lib/native-first.mjs';
export { MODEL_ROUTING_OVERRIDE_MESSAGE };

/**
 * Validate that a candidate cwd is a real OMC workspace anchor.
 * Returns the candidate unchanged if it is non-empty AND contains a
 * `.omc-workspace` marker OR a `.git` directory.
 * Otherwise emits a one-line warning to stderr and returns null,
 * signalling the caller to skip all state mutations.
 */
function validateCwd(candidate) {
  if (!candidate || typeof candidate !== 'string') {
    process.stderr.write(
      `[OMC] session-start: refusing to use cwd '${candidate}' as workspace anchor (no .omc-workspace or .git marker)\n`
    );
    return null;
  }
  // cwd is commonly a subdirectory of the repo/workspace root, so walk up
  // looking for a `.omc-workspace` marker or `.git` dir. Stop before scanning
  // $HOME (or above) so a stray marker/repo in $HOME cannot validate an
  // unrelated directory. Returns the original candidate so downstream root
  // resolution (getOmcRoot/resolveOmcStateRoot) can anchor it.
  let home = null;
  try { home = homedir(); } catch { home = null; }
  let cursor = candidate;
  while (true) {
    if (home && cursor === home) break;
    if (existsSync(join(cursor, '.omc-workspace')) || existsSync(join(cursor, '.git'))) {
      return candidate;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  process.stderr.write(
    `[OMC] session-start: refusing to use cwd '${candidate}' as workspace anchor (no .omc-workspace or .git marker)\n`
  );
  return null;
}

// The Priority Context of a notepad file as the message the session starts with, or null when it has none (the file is missing,
// unreadable, or its section is empty).
function notepadPriorityMessage(notepadPath) {
  if (!existsSync(notepadPath)) return null;
  try {
    const notepadContent = readFileSync(notepadPath, 'utf-8');
    // The section ends at the next line that starts with `## `: `###`
    // subheadings and `##` inside a line are part of the Priority Context.
    const priorityMatch = notepadContent.match(/^## Priority Context\r?\n([\s\S]*?)(?=^## [^#]|(?![\s\S]))/m);
    if (!priorityMatch || !priorityMatch[1].trim()) return null;
    // Only inject if there's actual content (not just the placeholder comment)
    const cleanContent = priorityMatch[1].trim().replace(/<!--[\s\S]*?-->/g, '').trim();
    if (!cleanContent) return null;
    return `<notepad-context>
[NOTEPAD - Priority Context]
${contextText ? cleanBlock(cleanContent.replace(/\r\n/g, '\n')) : cleanContent}
</notepad-context>`;
  } catch {
    // Silently ignore notepad read errors
    return null;
  }
}

// isTruthyProviderFlag is imported from ./lib/provider-env-helpers.mjs

// The first non-blank of CLAUDE_MODEL and ANTHROPIC_MODEL, trimmed ('' when neither is set).
function getSessionModelId() {
  return [process.env.CLAUDE_MODEL, process.env.ANTHROPIC_MODEL].map((v) => (v || '').trim()).find(Boolean) || '';
}

function isBedrockSession() {
  if (isTruthyProviderFlag(process.env.CLAUDE_CODE_USE_BEDROCK)) return true;
  const modelId = getSessionModelId();
  return Boolean(
    modelId && (
      /^((us|eu|ap|apac|global)\.anthropic\.|anthropic\.claude)/i.test(modelId) ||
      (
        /^arn:aws(-[^:]+)?:bedrock:/i.test(modelId) &&
        /:(inference-profile|application-inference-profile)\//i.test(modelId) &&
        modelId.toLowerCase().includes('claude')
      )
    )
  );
}

function isVertexSession() {
  if (isTruthyProviderFlag(process.env.CLAUDE_CODE_USE_VERTEX)) return true;
  const modelId = getSessionModelId();
  return Boolean(modelId && modelId.toLowerCase().startsWith('vertex_ai/'));
}

function readRoutingForceInheritFromConfig(directory) {
  const configPaths = [
    join(configDir, '.omc-config.json'),
    join(directory, '.omc', 'config.json'),
  ];

  for (const configPath of configPaths) {
    const config = readJsonFile(configPath);
    if (config?.routing?.forceInherit === true) return true;
  }

  return false;
}

// The loopback gateway of the account pool counts as Anthropic: OMC_ACCOUNT_POOL=anthropic, the port of OMC_ALLOW_LOOPBACK_PROXY_PORT and
// http://127.0.0.1:<that port>. The same rule as isAccountPoolGateway in scripts/provider/lib/env.cjs.
function isAccountPoolGateway(baseUrl) {
  if (process.env.OMC_ACCOUNT_POOL !== 'anthropic') return false;
  const raw = process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT || '';
  if (!/^\d+$/.test(raw)) return false;
  const port = Number(raw);
  if (!(port >= 1 && port <= 65535)) return false;
  try {
    const url = new URL(String(baseUrl).trim());
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && (url.port || '80') === String(port);
  } catch {
    return false;
  }
}

function shouldEmitModelRoutingOverride(directory) {
  if (process.env.OMC_ROUTING_FORCE_INHERIT === 'true') return true;
  if (process.env.OMC_ROUTING_FORCE_INHERIT === 'false') return false;
  if (readRoutingForceInheritFromConfig(directory)) return true;

  if (isBedrockSession() || isVertexSession()) return true;

  if (isNonClaudeModelName(getSessionModelId())) return true;

  const baseUrl = process.env.ANTHROPIC_BASE_URL || '';
  if (baseUrl && !baseUrl.includes('anthropic.com') && !isAccountPoolGateway(baseUrl) && !isTransparentLoopbackProxyUrl(baseUrl)) return true;

  return false;
}


function compactBudgetedText(text, maxChars) {
  const notice = '\n...[truncated to preserve SessionStart context budget]';
  if (!text || text.length <= maxChars) return text || '';
  if (maxChars <= notice.length) return notice.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - notice.length).trimEnd()}${notice}`;
}

// Same cut as compactBudgetedText, by whole lines: a line that holds a path or a command stays whole or goes whole, and the
// closing tag (with the lines after it) of an envelope stays, so the envelope is never left open. Returns null when not even
// the first line fits (an oversized single line); the caller then cuts that section by characters (compactBudgetedText).
function compactBudgetedLines(text, maxChars) {
  const notice = '...[truncated to preserve SessionStart context budget]';
  const lines = text.split('\n');
  const closeIndex = lines.findLastIndex((line) => /^<\/[A-Za-z][\w-]*>$/.test(line));
  const tailStart = closeIndex > 0 && closeIndex >= lines.length - 4 ? closeIndex : lines.length;
  const tail = lines.slice(tailStart).map((line) => `\n${line}`).join('');
  const room = maxChars - notice.length - 1 - tail.length;
  const kept = [];
  let length = 0;
  for (const line of lines.slice(0, tailStart)) {
    const next = length + (kept.length > 0 ? 1 : 0) + line.length;
    if (next > room) break;
    length = next;
    kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  if (kept.length === 0) return null;
  return `${kept.join('\n')}\n${notice}${tail}`;
}

function formatUpdateNoticeForUser(updateInfo, options = {}) {
  const latestVersion = updateInfo?.latestVersion || 'latest';
  const currentVersion = updateInfo?.currentVersion || 'unknown';
  const action = updateInfo?.source === 'marketplace'
    ? 'To update the plugin channel, run /plugin marketplace update omc, then /omc-setup'
    : (options.autoUpgradePrompt === false
      ? 'To update later, run: omc update'
      : 'Run omc update to upgrade now, or use /plugin install oh-my-claudecode');
  return `[OMC UPDATE AVAILABLE] oh-my-claudecode v${latestVersion} is available (current: v${currentVersion}). ${action}`;
}

function buildSessionStartAdditionalContext(messages, isStable = null) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  return selectSessionStartSections(messages, isStable).join('\n');
}

// The sections the context carries, in output order: selected by priority and budget, then, when isStable is given, the stable
// ones first. The order is applied after the selection, so the set of sections is the same with or without it.
function selectSessionStartSections(messages, isStable = null) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const sections = messages.map((message, index) => ({ index, message }));
  // Order of the SessionStart blocks that take part in the priority queue (one place; each step adds its own pattern here):
  // model routing override, autopilot restore, ralph loop restore, project memory, auto memory (OMC_AUTO_MEMORY=1),
  // session audit pointer, notepad priority context, pending tasks. The post-compaction restore is added before the queue.
  const priorityOrder = [
    /<pending-question>/,
    /\[MODEL ROUTING OVERRIDE/,
    /\[AUTOPILOT MODE RESTORED\]/,
    /\[RALPH LOOP RESTORED\]/,
    /\[OMC: work state from before the compaction, session journal\]/,
    /^\[MEMORY RULES\]/,
    /\[PROJECT MEMORY\]/,
    /\[AUTO MEMORY\]/,
    /\[OBSERVATION INDEX\]/,
    /\[SESSION AUDIT\]/,
    /\[NOTEPAD - Priority Context\]/,
    /^<working-notes-context>/,
    /^<memory-context>/,
    /<repo-map>/,
    /The repo map refresh is off/,
    /\[PENDING TASKS DETECTED\]/,
    /\[ESCALATIONS\]/,
    /<handoff-context/,
    /<session-restore kind="plan"/,
    /<branch-note>/,
    /<model-overlay/,
    /<workspace-tree/,
  ];
  const prioritized = [];
  const remaining = [];
  for (const section of sections) {
    const score = priorityOrder.findIndex((pattern) => pattern.test(section.message));
    if (score !== -1) prioritized.push({ ...section, score });
    else remaining.push({ ...section, score: priorityOrder.length + section.index });
  }
  const ordered = [...prioritized.sort((a, b) => a.score - b.score || a.index - b.index), ...remaining]
    .map((entry) => entry.message);

  const budget = sessionStartBudgetFor(messages);
  let used = 0;
  let omissionNoticeSelected = false;
  const selected = [];
  for (const message of ordered) {
    const separator = selected.length > 0 ? 1 : 0;
    if (used + separator + message.length > budget) {
      const remainingBudget = budget - used - separator;
      if (indivisibleMessages.has(message)) {
        // An indivisible message (an untrusted-data envelope, the memory pages or a fitted start block) is never cut: a cut envelope loses its closing
        // marker and a cut page shows a fragment. It is left out whole. The omission notice takes its place once, when it fits and is counted in the budget; the
        // loop goes on, so the lower-priority sections that still fit are kept.
        const notice = sessionStartOmissionNotice(budget);
        if (!omissionNoticeSelected && remainingBudget >= notice.length) {
          selected.push(notice);
          used += separator + notice.length;
          omissionNoticeSelected = true;
        }
        continue;
      }
      if (remainingBudget > 0) {
        // With the text cleaning switch or the memory frame on, the section is cut by whole lines (see compactBudgetedLines);
        // otherwise by characters, as it always was.
        const omission = () => compactBudgetedText(sessionStartOmissionNotice(budget), remainingBudget);
        if (remainingBudget <= 120) {
          // The notice is given once: an earlier left-out section may have given it already.
          if (!omissionNoticeSelected) selected.push(omission());
        } else if (contextText || projectMemoryFrameEnabled()) selected.push(compactBudgetedLines(message, remainingBudget) ?? compactBudgetedText(message, remainingBudget));
        else selected.push(compactBudgetedText(message, remainingBudget));
      }
      break;
    }
    selected.push(message);
    used += separator + message.length;
  }

  return isStable ? orderStableFirst(selected, isStable) : selected;
}

// Extract OMC version from CLAUDE.md content
function extractOmcVersion(content) {
  const match = content.match(/<!-- OMC:VERSION:(\d+\.\d+\.\d+[^\s]*?) -->/);
  return match ? match[1] : null;
}

function getPluginCacheBase() {
  return join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
}

function isPathInsideOrEqual(parent, child) {
  const relativePath = relative(resolve(parent), resolve(child));
  return relativePath === '' || (relativePath && !relativePath.startsWith('..') && !isAbsolute(relativePath));
}

function isManagedPluginCacheRoot(pluginRoot) {
  const normalizedRoot = pluginRoot.replace(/[\\/]+$/, '');
  const cacheBase = getPluginCacheBase();
  if (isPathInsideOrEqual(cacheBase, normalizedRoot)) return true;

  // A stale root can come from an older config-dir location; the canonical
  // cache path shape still proves it is an OMC managed cache version.
  const unixRoot = normalizedRoot.replace(/\\/g, '/');
  return /\/plugins\/cache\/omc\/oh-my-claudecode\/\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(unixRoot);
}

function getLatestPluginCacheVersion() {
  try {
    const cacheBase = getPluginCacheBase();
    if (!existsSync(cacheBase)) return null;
    const versions = readdirSync(cacheBase)
      .filter(v => /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(v))
      .filter(v => readJsonFile(join(cacheBase, v, 'package.json'))?.version === v)
      .sort(semverCompare)
      .reverse();
    return versions[0] || null;
  } catch { return null; }
}

function getMarketplaceCloneVersion() {
  try {
    const marketplaceRoot = join(configDir, 'plugins', 'marketplaces', 'omc');
    if (!existsSync(marketplaceRoot)) return null;

    const marketplaceManifest = readJsonFile(join(marketplaceRoot, '.claude-plugin', 'marketplace.json'));
    const pluginEntry = Array.isArray(marketplaceManifest?.plugins)
      ? marketplaceManifest.plugins.find(plugin => plugin?.name === 'oh-my-claudecode')
      : null;
    const version = typeof pluginEntry?.version === 'string' ? pluginEntry.version.trim() : '';
    return parseSemver(version) ? version : null;
  } catch { return null; }
}

function readUpdateCheckCache() {
  try {
    const cached = JSON.parse(readFileSync(getUpdateCheckCachePath(), 'utf-8'));
    return cached && typeof cached === 'object' && !Array.isArray(cached) ? cached : {};
  } catch { return {}; }
}

// Merge into the existing cache so unrelated fields (e.g. the Claude Code
// version tracked below) survive an OMC-only refresh.
function mergeUpdateCheckCache(fields) {
  const cachePath = getUpdateCheckCachePath();
  const cacheDir = dirname(cachePath);
  const lockPath = `${cachePath}.lock`;
  const deadline = Date.now() + 1000;
  let locked = false;

  try {
    mkdirSync(cacheDir, { recursive: true });
    while (!locked && Date.now() < deadline) {
      try {
        mkdirSync(lockPath);
        locked = true;
      } catch {
        // mkdir is exclusive across processes. The critical section is only
        // synchronous filesystem work, so a short bounded wait is sufficient.
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 10_000) {
            rmSync(lockPath, { recursive: true, force: true });
          }
        } catch {}
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } catch {}
      }
    }
    if (!locked) return;

    const temporaryPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify({ ...readUpdateCheckCache(), ...fields }));
    try {
      renameSync(temporaryPath, cachePath);
    } catch {
      // Windows cannot replace an existing file with rename. The lock keeps
      // other writers out; readers already tolerate a missing cache briefly.
      try { unlinkSync(cachePath); } catch {}
      renameSync(temporaryPath, cachePath);
    }
  } catch {
    // Cache refresh is best-effort and must never affect session startup.
  } finally {
    if (locked) {
      try { rmSync(lockPath, { recursive: true, force: true }); } catch {}
    }
  }
}

function writeUpdateCheckCache(latestVersion, currentVersion, updateAvailable, source) {
  mergeUpdateCheckCache({
    timestamp: Date.now(),
    latestVersion,
    currentVersion,
    updateAvailable,
    source,
  });
}

function getPluginUpdateChannelVersion() {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot || !isManagedPluginCacheRoot(pluginRoot)) return { managed: false, version: null };
  return { managed: true, version: getMarketplaceCloneVersion() };
}

// Get plugin version from CLAUDE_PLUGIN_ROOT
function getPluginVersion() {
  try {
    const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    if (!pluginRoot) return null;
    const pkg = readJsonFile(join(pluginRoot, 'package.json'));
    const latestCacheVersion = isManagedPluginCacheRoot(pluginRoot) ? getLatestPluginCacheVersion() : null;
    if (latestCacheVersion && (!pkg?.version || semverCompare(latestCacheVersion, pkg.version) > 0)) {
      return latestCacheVersion;
    }
    return pkg?.version || null;
  } catch { return null; }
}

// Get npm global package version
function getNpmVersion() {
  try {
    const versionFile = join(configDir, '.omc-version.json');
    const data = readJsonFile(versionFile);
    return data?.version || null;
  } catch { return null; }
}

// Get CLAUDE.md version
function getClaudeMdVersion() {
  try {
    // claudeMdEnabled=false: the user owns CLAUDE.md, so its OMC version is never drift.
    if (readJsonFile(join(configDir, '.omc-config.json'))?.claudeMdEnabled === false) return null;
    const claudeMdPath = join(configDir, 'CLAUDE.md');
    if (!existsSync(claudeMdPath)) return null;  // File doesn't exist
    const content = readFileSync(claudeMdPath, 'utf-8');
    let version = extractOmcVersion(content);
    // OMC text carries an OMC marker or opens with a heading of an OMC guide that has none (src/installer/legacy-claude-md-corpus.ts).
    // Any other CLAUDE.md is the user's own: no version to compare, so no drift.
    const omcOwned = text => /omc:(start|end|version)/i.test(text) || /^# (oh-my-claudecode - Intelligent Multi-Agent Orchestration|OMC Multi-Agent System|Sisyphus Multi-Agent System)\r?$/m.test(text);
    let ownedByOmc = omcOwned(content);
    if (!version) {
      // The file-split layout keeps the marker in a companion file, found as the doctor finds it: the CLAUDE-*.md files that CLAUDE.md
      // references (every name that ends at white space, a closing parenthesis or the end of the text, in order), otherwise CLAUDE-omc.md and then every other
      // CLAUDE-*.md in name order; the first marker decides.
      const referenced = content.match(/CLAUDE-[^\s)]*[.]md(?![^\s)])/g) || [];
      let names = referenced;
      if (!referenced.length) {
        names = ['CLAUDE-omc.md'];
        try { names.push(...readdirSync(configDir).filter(name => /^CLAUDE-.*[.]md(?![^])/i.test(name)).sort()); } catch { /* no directory listing */ }
      }
      for (const name of new Set(names)) {
        try {
          // Only a regular file is opened: reading a FIFO or a device would wait for a writer and hold the whole hook.
          const companionPath = join(configDir, name);
          if (!statSync(companionPath).isFile()) continue;
          const text = readFileSync(companionPath, 'utf-8');
          version = extractOmcVersion(text);
          ownedByOmc = ownedByOmc || omcOwned(text);
        } catch { /* not there, or not readable */ }
        if (version) break;
      }
    }
    return version || (ownedByOmc ? 'unknown' : null);  // OMC text without a version marker = 'unknown'
  } catch { return null; }
}

// Detect version drift between components
function detectVersionDrift() {
  const pluginVersion = getPluginVersion();
  const npmVersion = getNpmVersion();
  const claudeMdVersion = getClaudeMdVersion();
  const marketplaceChannel = getPluginUpdateChannelVersion();

  // Need at least plugin version to detect drift
  if (!pluginVersion) return null;

  const drift = [];

  // Managed plugin installs are intentionally governed by the marketplace clone,
  // so a newer npm CLI/cache version is not proof that the plugin channel can act.
  if (!marketplaceChannel.managed && npmVersion && npmVersion !== pluginVersion) {
    drift.push({ component: 'npm package (omc CLI)', current: npmVersion, expected: pluginVersion });
  }

  if (claudeMdVersion === 'unknown') {
    drift.push({
      component: 'CLAUDE.md instructions',
      current: 'unknown (needs migration)',
      expected: pluginVersion
    });
  } else if (claudeMdVersion && claudeMdVersion !== pluginVersion) {
    drift.push({
      component: 'CLAUDE.md instructions',
      current: claudeMdVersion,
      expected: pluginVersion
    });
  }

  if (drift.length === 0) return null;

  return {
    pluginVersion,
    npmVersion,
    claudeMdVersion,
    drift,
    source: marketplaceChannel.managed ? 'marketplace' : 'npm',
  };
}

// Check if we should notify (once per unique drift combination)
function shouldNotifyDrift(driftInfo) {
  const stateFile = join(configDir, '.omc', 'update-state.json');
  const driftKey = `plugin:${driftInfo.pluginVersion}-npm:${driftInfo.npmVersion}-claude:${driftInfo.claudeMdVersion}`;

  try {
    if (existsSync(stateFile)) {
      const state = JSON.parse(readFileSync(stateFile, 'utf-8'));
      if (state.lastNotifiedDrift === driftKey) return false;
    }
  } catch {}

  // Save new drift state
  try {
    const dir = join(configDir, '.omc');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(stateFile, JSON.stringify({
      lastNotifiedDrift: driftKey,
      lastNotifiedAt: new Date().toISOString()
    }));
  } catch {}

  return true;
}

// Update-check telemetry is reported only by the detached refresh child, never by the hook.
function reportUpdateCheck(event, result) {
  try {
    emitUpdateTelemetry({ event, installMethod: 'plugin', result });
  } catch {
    // Telemetry never affects the hook output.
  }
}

// Check the actionable update channel for the active install (with 24h npm cache).
// Plugin marketplace installs update from the marketplace clone (usually origin/main),
// not from the npm package. Keep those channels separate so HUD/session notices do
// not advertise npm-only releases that `/plugin marketplace update` cannot install.
// Registry base override. Only honoured when set; tests point it at a closed
// port to exercise the offline/timeout paths without touching the network.
function registryLatestUrl(packageName) {
  const base = process.env.OMC_UPDATE_REGISTRY_BASE;
  const root = base ? base.replace(/\/+$/, '') : 'https://registry.npmjs.org';
  return `${root}/${packageName}/latest`;
}

async function checkNpmUpdate(currentVersion, reportTelemetry = false) {
  const marketplaceChannel = getPluginUpdateChannelVersion();
  if (marketplaceChannel.managed) {
    const marketplaceVersion = marketplaceChannel.version;
    if (!marketplaceVersion) {
      writeUpdateCheckCache(currentVersion, currentVersion, false, 'marketplace-unavailable');
      return null;
    }
    const updateAvailable = semverCompare(marketplaceVersion, currentVersion) > 0;
    writeUpdateCheckCache(marketplaceVersion, currentVersion, updateAvailable, 'marketplace');
    return updateAvailable ? { currentVersion, latestVersion: marketplaceVersion, source: 'marketplace' } : null;
  }

  const cacheFile = getUpdateCheckCachePath();
  const CACHE_DURATION = 24 * 60 * 60 * 1000;
  const now = Date.now();

  // Check cache
  try {
    if (existsSync(cacheFile)) {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf-8'));
      if (cached.timestamp && (now - cached.timestamp) < CACHE_DURATION && (!cached.source || cached.source === 'npm')) {
        return (cached.updateAvailable && semverCompare(cached.latestVersion, currentVersion) > 0)
          ? { currentVersion, latestVersion: cached.latestVersion, source: 'npm' }
          : null;
      }
    }
  } catch {}

  // Fetch from npm registry with 2s timeout
  if (reportTelemetry) reportUpdateCheck('update_check_started');
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetch(registryLatestUrl('oh-my-claude-sisyphus'), {
      signal: controller.signal
    });
    if (!response.ok) return null;

    const data = await response.json();
    const latestVersion = data.version;
    const updateAvailable = semverCompare(latestVersion, currentVersion) > 0;

    writeUpdateCheckCache(latestVersion, currentVersion, updateAvailable, 'npm');
    if (reportTelemetry) reportUpdateCheck('update_check_completed', updateAvailable ? 'available' : 'up_to_date');

    return updateAvailable ? { currentVersion, latestVersion, source: 'npm' } : null;
  } catch { return null; } finally { clearTimeout(timeoutId); }
}

// Refresh the cached latest Claude Code version (same 24h window and 2s timeout
// as the OMC check). Stored alongside the OMC fields so the HUD reads one file;
// the field is simply absent on caches written before this check existed.
async function checkClaudeCodeUpdate() {
  const CACHE_DURATION = 24 * 60 * 60 * 1000;
  const cached = readUpdateCheckCache();
  if (cached.claudeCodeCheckedAt && (Date.now() - cached.claudeCodeCheckedAt) < CACHE_DURATION) return;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetch(registryLatestUrl('@anthropic-ai/claude-code'), {
      signal: controller.signal
    });
    if (!response.ok) return;

    const data = await response.json();
    if (!data?.version) return;
    mergeUpdateCheckCache({ claudeCodeLatestVersion: data.version, claudeCodeCheckedAt: Date.now() });
  } catch {} finally { clearTimeout(timeoutId); }
}

// Refresh update caches and return a user-facing OMC update notice, if any.
// Independent of the workspace, so it also runs for non-workspace cwds (#3942).
async function runUpdateChecks(options = {}) {
  // Concurrent: each fetch aborts after 2s, and SessionStart hooks have a 5s
  // budget, so running them in sequence would risk a cold-cache timeout.
  const [notice] = await Promise.all([
    (async () => {
      try {
        const pluginVersion = getPluginVersion();
        if (!pluginVersion) return null;
        const updateInfo = await checkNpmUpdate(pluginVersion, options.reportTelemetry === true);
        if (!updateInfo) return null;
        const omcConfig = readJsonFile(join(configDir, '.omc-config.json')) || {};
        return formatUpdateNoticeForUser(updateInfo, { autoUpgradePrompt: omcConfig.autoUpgradePrompt !== false });
      } catch { return null; }
    })(),
    checkClaudeCodeUpdate().catch(() => {}),
  ]);
  return notice;
}

// Refresh the update caches in a detached child so a slow or unreachable
// registry cannot delay the SessionStart response (the hook budget is 5s).
// Autonomous memory (see autoMemoryEnabled): the rebuild runs as a detached child and this hook does not wait for it. It is started by
// a main session's startup or resume only (not after /clear or compaction, not by subagents or workers, see the call), and at most once a
// day per project: this hook spawns nothing for a day that already began or for a refused memory location, and the child checks the day
// again under the project lease.
async function startAutoMemoryInBackground(directory, sessionId, store) {
  // The store is read once per start (autoMemoryStoreOf): null when the feature is off for this directory or its location is refused.
  if (!store || process.env.OMC_HOOK_BACKGROUND_CHILD === '1' || startedToday(store.dir, Date.now())) return;
  const args = [join(__dirname, 'auto-memory.mjs'), '--rebuild', '--daily', '--project', directory];
  if (sessionId) args.push('--exclude-session', sessionId);
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Best-effort: a failed start leaves the stored summary as it was.
  }
}

// The store of the autonomous memory of a directory, read once per start: null when the feature is off for it or its location is refused.
async function autoMemoryStoreOf(directory) {
  if (!autoMemoryEnabled(process.env, directory)) return null;
  try {
    return await storeLocationOf(directory, process.env);
  } catch {
    return null;
  }
}

// Offline tuners (`omc tune on`): the scheduler starts a detached run when it is due and never waits for it. A build without
// the tuner module starts nothing.
async function startTunerInBackground(directory, sessionId) {
  if (process.env.OMC_HOOK_BACKGROUND_CHILD === '1') return;
  try {
    // The switch is read first: with the tuner off only the small state module is loaded, not the scheduler.
    const { isTunerOn } = await import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'features', 'tuner', 'state.js')).href);
    if (!isTunerOn(directory)) return;
    const { scheduleTunerRun } = await import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'features', 'tuner', 'schedule.js')).href);
    scheduleTunerRun({ directory, sessionId });
  } catch {
    // Best-effort: the tuners wait for the next session start.
  }
}

// Agent CLI version check (OMC_AGENT_CLI_UPDATE_CHECK=1): the scheduler starts a detached check when it is due. Without the
// switch the check module is not loaded.
async function startAgentCliCheckInBackground() {
  if (process.env.OMC_AGENT_CLI_UPDATE_CHECK !== '1') return;
  try {
    const { scheduleAgentCliCheck } = await import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'features', 'agent-cli-updates', 'check.js')).href);
    scheduleAgentCliCheck();
  } catch {
    // Best-effort: the check waits for the next session start.
  }
}
function refreshUpdateCacheInBackground() {
  if (process.env.OMC_HOOK_BACKGROUND_CHILD === '1') return;
  try {
    const child = spawn(process.execPath, [__filename, REFRESH_UPDATE_CACHE_FLAG], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    // spawn reports most failures (EMFILE, EPERM, ENOMEM) via an async 'error'
    // event, not a throw; swallow it so the hook never exits non-zero after answering.
    child.on('error', () => {});
    child.unref();
  } catch {
    // Cache refresh is best-effort and must never affect hook output.
  }
}

// Detached child entrypoint: refresh the caches, then exit. The deadline keeps
// the child from lingering if a fetch never settles.
async function refreshUpdateCacheAndExit() {
  const deadline = setTimeout(() => process.exit(0), REFRESH_UPDATE_CACHE_DEADLINE_MS);
  deadline.unref();
  try { await runUpdateChecks({ reportTelemetry: true }); } catch {}
  clearTimeout(deadline);
  await flushUpdateTelemetry();
  process.exit(0);
}

// Skill curator (OMC_SKILL_CURATOR=1): a detached child checks the run schedule and, when a pass is due, runs it. The
// session start neither waits for the child nor adds any context. Only startup and resume spawn it.
function runSkillCuratorInBackground(source, sessionId) {
  const runPass = shouldSpawnSkillCuratorChild(process.env, source);
  const registerOnly = !runPass && shouldRegisterSkillCuratorSession(process.env, source);
  if (!runPass && !registerOnly) return;
  try {
    const child = spawn(process.execPath, [__filename, SKILL_CURATOR_FLAG], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        OMC_HOOK_BACKGROUND_CHILD: '1',
        OMC_SKILL_CURATOR_SESSION_ID: sessionId || '',
        // The event time, not the child's later start, keeps a SessionEnd race attached to this session start.
        OMC_SKILL_CURATOR_STARTED_AT: String(Date.now()),
        OMC_SKILL_CURATOR_REGISTER_ONLY: registerOnly ? '1' : '0',
      },
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The curator is best-effort and must never affect hook output.
  }
}

// Detached child entrypoint: one schedule check and at most one curation pass, then exit.
async function runSkillCuratorAndExit() {
  const deadline = setTimeout(() => process.exit(0), SKILL_CURATOR_DEADLINE_MS);
  deadline.unref();
  try {
    // Loads only the committed learner module; the curator re-export is feature-detected until the next release build.
    const learner = await import(
      pathToFileURL(join(__dirname, '..', 'dist', 'hooks', 'learner', 'index.js')).href
    );
    const sessionId = process.env.OMC_SKILL_CURATOR_SESSION_ID || undefined;
    const startedAt = Number(process.env.OMC_SKILL_CURATOR_STARTED_AT);
    const now = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : Date.now();
    if (process.env.OMC_SKILL_CURATOR_REGISTER_ONLY === '1') {
      if (typeof learner.registerSkillCuratorSession === 'function') learner.registerSkillCuratorSession(sessionId, now);
    } else if (typeof learner.runSkillCuratorAtSessionStart === 'function') {
      learner.runSkillCuratorAtSessionStart(now, sessionId);
    }
  } catch {
    // dist/ is missing or the pass failed: a detached child has nowhere to report it.
  }
  clearTimeout(deadline);
  process.exit(0);
}

// MCP health refresh: `claude mcp list` can take seconds, so it runs in a detached child keyed by the project directory.
// The start is claimed first: at most one refresh per project per interval, failed ones included.
function checkMcpHealthInBackground(directory) {
  if (process.env.OMC_HOOK_BACKGROUND_CHILD === '1') return;
  try {
    if (!claimMcpHealthRefresh(directory)) return;
    const child = spawn(process.execPath, [__filename, REFRESH_MCP_HEALTH_FLAG, directory], {
      cwd: directory,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv({ ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' }),
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The MCP notice is advisory and must never affect hook output.
  }
}

// Detached child entrypoint: store the current `claude mcp list` result for the directory, then exit.
function refreshMcpHealthAndExit(directory) {
  try { if (directory) refreshMcpHealth(directory, Date.now()); } catch {}
  process.exit(0);
}

// Check if HUD is properly installed (with retry for race conditions)
async function checkHudInstallation(retryCount = 0) {
  const hudDir = join(configDir, 'hud');
  // Support current and legacy script names
  const hudScriptOmc = join(hudDir, 'omc-hud.mjs');
  const hudScriptLegacy = join(hudDir, 'omc-hud.js');
  const settingsFile = join(configDir, 'settings.json');

  const MAX_RETRIES = 2;
  const RETRY_DELAY_MS = 100;

  // Check if HUD script exists (either naming convention)
  const hudScriptExists = existsSync(hudScriptOmc) || existsSync(hudScriptLegacy);
  if (!hudScriptExists) {
    return { installed: false, reason: 'HUD script missing' };
  }

  // Check if statusLine is configured (with retry for race conditions)
  try {
    if (existsSync(settingsFile)) {
      const content = readFileSync(settingsFile, 'utf-8');
      // Handle empty or whitespace-only content (race condition during write)
      if (!content || !content.trim()) {
        if (retryCount < MAX_RETRIES) {
          // Sleep and retry (non-blocking)
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
          return checkHudInstallation(retryCount + 1);
        }
        return { installed: false, reason: 'settings.json empty (possible race condition)' };
      }
      const settings = JSON.parse(content);
      if (!settings.statusLine) {
        // Retry once if statusLine not found (could be mid-write)
        if (retryCount < MAX_RETRIES) {
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
          return checkHudInstallation(retryCount + 1);
        }
        return { installed: false, reason: 'statusLine not configured' };
      }

      const statusLineCommand = typeof settings.statusLine === 'string'
        ? settings.statusLine
        : (typeof settings.statusLine === 'object' && settings.statusLine && typeof settings.statusLine.command === 'string'
          ? settings.statusLine.command
          : null);

      // If OMC HUD wrapper is configured, ensure at least one plugin cache version is built.
      if (statusLineCommand?.includes('omc-hud')) {
        const pluginCacheBase = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
        if (existsSync(pluginCacheBase)) {
          const versions = readdirSync(pluginCacheBase)
            .filter(version => !version.startsWith('.'))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
            .reverse();
          if (versions.length > 0) {
            const hasBuiltHud = versions.some(version =>
              existsSync(join(pluginCacheBase, version, 'dist', 'hud', 'index.js'))
            );
            if (!hasBuiltHud) {
              const latestVersionDir = join(pluginCacheBase, versions[0]);
              return {
                installed: false,
                reason: `HUD plugin cache is not built. Run: cd "${latestVersionDir}" && npm install && npm run build`,
              };
            }
          }
        }
      }
    } else {
      return { installed: false, reason: 'settings.json missing' };
    }
  } catch (err) {
    // JSON parse error - could be mid-write, retry
    if (retryCount < MAX_RETRIES) {
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
      return checkHudInstallation(retryCount + 1);
    }
    console.error('HUD check error:', err.message);
    return { installed: false, reason: 'Could not read settings' };
  }

  return { installed: true };
}

/**
 * Deprecation notice for OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD. The setting was retired with
 * the agent-spawn preflight context gate and has no effect. Printed once per session here.
 * Returns the notice text or null when the variable is unset or blank.
 */
function retiredAgentPreflightNotice(env = process.env) {
  if (String(env.OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD ?? '').trim() === '') return null;
  return '[omc] OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD is retired and has no effect: the agent-spawn preflight context gate was removed. Use OMC_CONTEXT_GUARD_THRESHOLD for context-guard-stop instead (see docs/HOOKS.md).';
}

/**
 * The session journal's block after a compaction (scripts/lib/session-journal.mjs, OMC_COMPACT_STATE=1), of the agent this SessionStart is for
 * (journalAgentOf: the transcript's or the SessionStart's agent). '' when the session has
 * no rows; any failure leaves session start unchanged.
 */
async function journalStateBlock(omcRoot, sessionId, data) {
  try {
    const { journalAgentOf, journalBlock } = await import(pathToFileURL(join(__dirname, 'lib', 'session-journal.mjs')).href);
    return journalBlock(omcRoot, sessionId, journalAgentOf(data));
  } catch {
    return '';
  }
}

/**
 * Retention of the session journal (scripts/lib/session-journal.mjs): the files of sessions idle for 30 days; loaded only when a journal exists.
 */
async function pruneSessionJournalsAtStart(omcRoot) {
  if (!existsSync(join(omcRoot, 'state', 'session-journal'))) return;
  try {
    const { pruneSessionJournals } = await import(pathToFileURL(join(__dirname, 'lib', 'session-journal.mjs')).href);
    pruneSessionJournals(omcRoot);
  } catch {
    // Retention is advisory: session start goes on.
  }
}

/**
 * Retention of the hooks' Node compile cache (scripts/lib/compile-cache.mjs): once a day, the default directory only.
 */
async function pruneCompileCacheAtStart() {
  try {
    const { pruneCompileCache } = await import(pathToFileURL(join(__dirname, 'lib', 'compile-cache.mjs')).href);
    pruneCompileCache();
  } catch {
    // Retention is advisory: session start goes on.
  }
}

/**
 * Retention of the once-per-session advisory marks (scripts/lib/advisory-marks.mjs): the sessions not written for 30 days, once a day.
 * The starting session is never removed. A failure leaves session start unchanged.
 */
async function sweepSessionAdvisoriesAtStart(configDir, sessionId) {
  try {
    const { sweepSessionAdvisories } = await import(pathToFileURL(join(__dirname, 'lib', 'advisory-marks.mjs')).href);
    sweepSessionAdvisories(configDir, sessionId);
  } catch {
    // Retention is advisory: session start goes on.
  }
}

/**
 * Retired-point notice for OMC_JEV=intent and OMC_JEV_INTENT_APPLY (scripts/lib/jev-shadow.mjs).
 * Printed once per session here; per-prompt hooks and the HUD do not print it.
 * Returns the notice text or null; any failure leaves session start unchanged.
 */
async function jevRetiredIntentAtSessionStart() {
  try {
    const { retiredIntentNotice } = await import(pathToFileURL(join(__dirname, 'lib', 'jev-shadow.mjs')).href);
    return retiredIntentNotice(process.env);
  } catch {
    return null;
  }
}

/**
 * Policy drift notice (dist/policy/session-drift.js). Loaded only when OMC_POLICY_SESSION_CHECK is 1: the notice names a
 * configuration that differs from the accepted policy state. It goes to the user (systemMessage), not to the model.
 * Any failure leaves session start unchanged.
 */
async function policyDriftAtSessionStart(directory) {
  if (process.env.OMC_POLICY_SESSION_CHECK !== '1') return null;
  try {
    const { policyDriftNotice } = await import(pathToFileURL(join(__dirname, '..', 'dist', 'policy', 'session-drift.js')).href);
    return policyDriftNotice(directory);
  } catch {
    return null;
  }
}

/**
 * Notice for a remote memory key variable name that the ingest refuses (OMC_MEMORY_REMOTE_KEY_ENV, the bridge's refusedKeyNameNotice).
 * Loaded only with OMC_MEMORY_REMOTE_INGEST=1. It goes to the user (systemMessage) once per session. Returns { notice, commit }, or null:
 * the mark is claimed only by commit, which the caller runs after the output that carries the notice is written, so a start that fails
 * before its output shows the notice again. A compact or clear clears the mark (clearSessionAdvisories), so the notice comes back after
 * them. A session without an id shows it with no mark. Any failure leaves session start unchanged.
 */
function remoteKeyNameNoticeAtSessionStart(sessionId) {
  if (String(process.env.OMC_MEMORY_REMOTE_INGEST ?? '').trim() !== '1') return null;
  try {
    const bridge = loadRecallBridge();
    const notice = bridge ? bridge.refusedKeyNameNotice(process.env) : null;
    if (notice === null) return null;
    if (sessionId === '') return { notice, commit() {} };
    if (advisoryMarkClaimed(configDir, sessionId, '', 'remote-key-name')) return null;
    return {
      notice,
      commit() {
        try {
          claimAdvisoryMark(configDir, sessionId, '', 'remote-key-name');
        } catch {
          // A mark that cannot be written: the notice shows again at the next start.
        }
      },
    };
  } catch {
    return null;
  }
}

/**
 * Jev delivery guard (scripts/lib/jev-delivery-guard.mjs). Loaded only when OMC_JEV_GUARD is 1 or
 * true; records the session's baseline and returns a message when the pre-tool-enforcer timeout is
 * too short for Jev. Any failure leaves session start unchanged.
 */
async function jevDeliveryGuardAtSessionStart(data) {
  if (!['1', 'true'].includes(String(process.env.OMC_JEV_GUARD ?? '').trim().toLowerCase())) return null;
  try {
    const { startSession } = await import(pathToFileURL(join(__dirname, 'lib', 'jev-delivery-guard.mjs')).href);
    return startSession(data);
  } catch {
    return null;
  }
}

/**
 * Moved project notice (OMC_PROJECT_MOVE=1, scripts/lib/project-move.mjs). The module is loaded only with the switch on. A startup or
 * resume of the top-level session gets the notice when the project folder was renamed and its memory is still under the old path.
 * Any failure leaves session start unchanged.
 */
async function projectMoveNotice(data, directory) {
  if (process.env.OMC_PROJECT_MOVE !== '1') return null;
  if (!['startup', 'resume'].includes(data.source) || !isTopLevelSession(data)) return null;
  try {
    const { checkProjectMove } = await import(pathToFileURL(join(__dirname, 'lib', 'project-move.mjs')).href);
    const move = checkProjectMove({ directory, omcRoot: await resolveOmcStateRoot(directory), env: process.env });
    if (move === null) return null;
    const from = cleanHost(move.sources[move.sources.length - 1].path, 500);
    const earlier = move.sources.length - 1;
    const fromText = earlier > 0 ? `${from} (and ${earlier} earlier paths)` : from;
    const left = move.memoryFiles > 0
      ? `Claude Code files its memory by path, so ${move.memoryFiles} memory files are still under the old path.`
      : 'The OMC state of the project is still under the old name.';
    return `OMC: this project moved from ${fromText} to ${cleanHost(move.to.path, 500)}. ${left} To copy them here, run: omc memory relocate. To stop this notice, run: omc memory relocate --dismiss`;
  } catch {
    return null;
  }
}

// Main
// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the context read from state files, notepad and project memory is
// cleaned only when the switch is on. main() loads the module; with the switch off the text passes unchanged.
let contextText = null;
const cleanBlock = (text) => (contextText ? contextText.cleanTextBlock(text) : text);
const cleanHost = (text, max) => (contextText ? contextText.cleanHostText(text, max) : text);
// The messages for the user (systemMessage): the parts are cleaned one by one, because the context carries envelopes whose tags a
// block-wide cleaning would neutralize, and the joined text is bounded.
const boundMessages = (text) => (contextText ? contextText.capText(text, contextText.HOOK_OUTPUT_MAX_CHARS) : text);

// The startup codebase map arrives as a whole envelope (agents-overlay.ts). Only its text is cleaned: cleaning the envelope would
// neutralize its own tags. The envelope is written again around the cleaned text, and the block is cut by whole lines to the room the
// messages so far have left in the budget. Returns null when the envelope is not in the expected form or no room is left.
const CODEBASE_MAP_OPEN = '<session-restore>\n\n';
const CODEBASE_MAP_CLOSE = '\n\n</session-restore>\n\n---\n';
function codebaseMapBlockFor(envelope, messages) {
  // The overlay ends with "---" and a blank line; trimming it leaves the single newline that CODEBASE_MAP_CLOSE ends with.
  const trimmed = `${envelope.trimEnd()}\n`;
  if (!trimmed.startsWith(CODEBASE_MAP_OPEN) || !trimmed.endsWith(CODEBASE_MAP_CLOSE)) return null;
  const body = trimmed.slice(CODEBASE_MAP_OPEN.length, trimmed.length - CODEBASE_MAP_CLOSE.length);
  const block = `${CODEBASE_MAP_OPEN}${cleanBlock(body)}${CODEBASE_MAP_CLOSE}`;
  const room = sessionStartBudgetFor(messages) - (messages.length > 0 ? messages.join('\n').length + 1 : 0);
  if (block.length <= room) return block;
  return compactBudgetedLines(block, room);
}

// Runs one advisory step absorbed from a standalone SessionStart hook. The step gets its own budget, and it is skipped when
// the session-start deadline leaves less than the output reserve plus that budget. A step that fails or runs past its budget
// adds no text; the messages already built still go out.
const SESSION_START_INNER_MS = resolveInnerTimeoutMs({
  event: 'SessionStart',
  timeoutMs: SESSION_START_HOOK_TIMEOUT_MS,
});

async function runAbsorbedStep(step, options, budgetMs = ABSORBED_STEP_BUDGET_MS) {
  // Include Node startup and module loading in the runner's child budget.
  if (!stepHasBudget(budgetMs)) return null;
  const child = forkAdvisoryChild();
  if (!child) return null;
  let timer;
  // The batch child keeps its notice until deliver() reports the line as printed or dropped (see batchDeliver).
  let held = false;
  try {
    const value = await new Promise((resolve) => {
      timer = setTimeout(resolve, budgetMs, null);
      child.once('message', resolve);
      child.once('exit', () => resolve(null));
      child.on('error', () => resolve(null));
      child.send({ step, options, deadline: Date.now() + budgetMs, budgetMs });
    });
    if (step !== 'batch' || value === null) return value;
    held = true;
    return { line: value, deliver: (printed) => batchDeliver(child, budgetMs, printed) };
  } finally {
    clearTimeout(timer);
    // The batch collect may hold a file lock. Stop waiting without interrupting a collect write. The batch child is bounded by its own
    // hard exit (session-advisory.mjs).
    if (step === 'batch' && held) {
      // deliver() acknowledges the held batch child, or drops it, after the output.
      releaseAdvisoryChild(child);
    } else if (step === 'batch') {
      disconnectAdvisoryChild(child);
    } else {
      killAdvisoryChild(child);
    }
  }
}

// Whether a step may start: the session-start deadline must leave the output reserve plus the step's budget.
function stepHasBudget(budgetMs) {
  return SESSION_START_INNER_MS - performance.now() >= SESSION_START_OUTPUT_RESERVE_MS + budgetMs;
}

// One advisory child per use, with no inherited hook pipes. Null when the fork fails; its steps then resolve to null.
function forkAdvisoryChild() {
  try {
    // A synchronous state read can block even worker-thread shutdown. Keep it
    // outside this process, with no inherited hook pipes and no wait for reap.
    const child = fork(new URL('./lib/session-advisory.mjs', import.meta.url), {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
      execArgv: [],
    });
    // A fork or send failure after the steps have detached their listeners must not surface as an unhandled 'error' in the hook.
    child.on('error', () => {});
    return child;
  } catch {
    return null;
  }
}

// Release helpers. A child that has no step left is killed, or disconnected so that it exits once its own work ends.
function releaseAdvisoryChild(child) {
  if (!child) return;
  child.channel?.unref();
  child.unref();
}

function disconnectAdvisoryChild(child) {
  if (child?.connected) child.disconnect();
  releaseAdvisoryChild(child);
}

function killAdvisoryChild(child) {
  if (!child) return;
  child.kill('SIGKILL');
  releaseAdvisoryChild(child);
}

function isAdvisoryChildAlive(child) {
  return child.connected && child.exitCode === null && child.signalCode === null;
}

// Sends one step to an advisory child that serves several steps; resolves when the reply with the same id arrives. The result is
// { value } for a reply (value is null when the step failed inside the child), and null when the step is refused for its budget,
// runs past it, its send throws, or the child exits or fails first.
let advisoryStepId = 0;
function sendAdvisoryStep(child, step, options, budgetMs) {
  if (!child || !stepHasBudget(budgetMs)) return Promise.resolve(null);
  const id = ++advisoryStepId;
  return new Promise((resolve) => {
    const finish = (outcome) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', lost);
      child.off('error', lost);
      child.off('disconnect', lost);
      resolve(outcome);
    };
    const lost = () => finish(null);
    const onMessage = (message) => {
      if (message?.id === id) finish({ value: message.result ?? null });
    };
    const timer = setTimeout(lost, budgetMs);
    child.on('message', onMessage);
    child.on('exit', lost);
    child.on('error', lost);
    child.on('disconnect', lost);
    try {
      child.send({ id, step, options, deadline: Date.now() + budgetMs, budgetMs }, () => {});
    } catch {
      // A send that throws (no channel, or the child refused the message) is a step with no result, as a lost child is.
      finish(null);
    }
  });
}

// Stale-run and run-reconciliation advisories for one state root, on one child: reconcile goes first, and stale follows on the same
// child when that child answered and is still up. A child that did not answer reconcile, or is gone before it answers stale, hands
// stale to a child of its own when the budget allows. Each step has its own budget; a step that fails or times out adds nothing.
// The child is killed before this returns. The texts come back in the old order: stale, then reconcile.
async function absorbedAdvisoryMessages(location, sessionId) {
  if (!stepHasBudget(ABSORBED_STEP_BUDGET_MS)) return [];
  const staleOptions = { ...location, sessionId };
  const child = forkAdvisoryChild();
  let reconcile = null;
  let stale = null;
  // False while stale still needs a child: the shared child never answered reconcile, or it went away before answering stale.
  let staleSettled = false;
  try {
    const reconciled = await sendAdvisoryStep(child, 'reconcile', location, ABSORBED_STEP_BUDGET_MS);
    reconcile = reconciled?.value ?? null;
    if (reconciled && isAdvisoryChildAlive(child)) {
      const staled = await sendAdvisoryStep(child, 'stale', staleOptions, ABSORBED_STEP_BUDGET_MS);
      stale = staled?.value ?? null;
      // A stale that runs past its budget on a live child is final: that child is hung, not lost.
      staleSettled = staled !== null || isAdvisoryChildAlive(child);
    }
  } finally {
    killAdvisoryChild(child);
  }
  if (!staleSettled && stepHasBudget(ABSORBED_STEP_BUDGET_MS)) {
    const ownChild = forkAdvisoryChild();
    try {
      stale = (await sendAdvisoryStep(ownChild, 'stale', staleOptions, ABSORBED_STEP_BUDGET_MS))?.value ?? null;
    } finally {
      killAdvisoryChild(ownChild);
    }
  }
  return [stale, reconcile].filter(Boolean);
}

// The rescan and the wiki index share one write child. The child is kept for wiki only when the rescan answers within its budget.
// A rescan that runs past it is disconnected, so the child releases the lock it holds, and wiki gets a child of its own. Null when
// the rescan is refused or its send throws: the step then gives no result, as settledStep does, and wiki gets a child of its own.
async function absorbedRescan(directory, sessionId) {
  if (!stepHasBudget(ABSORBED_STEP_BUDGET_MS)) return null;
  const child = forkAdvisoryChild();
  if (await sendAdvisoryStep(child, 'rescan', { directory, sessionId }, ABSORBED_STEP_BUDGET_MS)) return child;
  disconnectAdvisoryChild(child);
  return null;
}

// The wiki index: on the rescan's child while that child is alive. When that child ends or disconnects before it answers and the wiki
// budget has not passed, the wiki goes once to a child of its own with the time left. Null when the step is refused.
async function absorbedWikiIndex(data, rescanChild) {
  // A lean worker start (leanWorkerStart) skips the wiki index. The rescan child is released here, as the wiki step would have done.
  if (leanWorkerStart(process.env)) {
    disconnectAdvisoryChild(rescanChild);
    return null;
  }
  const deadline = Date.now() + ABSORBED_STEP_BUDGET_MS;
  if (!rescanChild || !isAdvisoryChildAlive(rescanChild)) {
    disconnectAdvisoryChild(rescanChild);
    return wikiOnOwnChild(data, ABSORBED_STEP_BUDGET_MS);
  }
  const reply = await sendAdvisoryStep(rescanChild, 'wiki', { data }, ABSORBED_STEP_BUDGET_MS);
  disconnectAdvisoryChild(rescanChild);
  if (reply) return reply.value ?? null;
  if (deadline - Date.now() <= 0) return null;
  return wikiOnOwnChild(data, deadline - Date.now());
}

// The wiki on a child of its own. A budget that is spent or refused gives null without a fork.
async function wikiOnOwnChild(data, budgetMs) {
  if (budgetMs <= 0 || !stepHasBudget(budgetMs)) return null;
  const child = forkAdvisoryChild();
  try {
    const reply = await sendAdvisoryStep(child, 'wiki', { data }, budgetMs);
    return reply?.value ?? null;
  } finally {
    disconnectAdvisoryChild(child);
  }
}

// The batch collect of this project, only with the batch switch on (OMC_BATCH=1, OMC_BATCH_AUTOCOLLECT not 0). Its one line is for the user.
function batchCollectMessage(directory) {
  if (process.env.OMC_BATCH !== '1' || process.env.OMC_BATCH_AUTOCOLLECT === '0') return Promise.resolve(null);
  return runAbsorbedStep('batch', { directory }, BATCH_COLLECT_BUDGET_MS);
}

// The notes about background daemons that still run code from before the update. Shown at most once per 24 h: the time of the
// last showing is kept in the global state. The time is written by commit(), only after the output carries the notes; a start that
// does not deliver them leaves it unchanged, so the next start shows them again.
const DAEMON_RESTART_NOTICE_MS = 24 * 60 * 60 * 1000;
function daemonRestartNotes(notes, now = Date.now()) {
  if (notes.length === 0) return null;
  const file = getGlobalOmcStatePath('daemon-restart-notice.json');
  try {
    const shownAt = Date.parse(JSON.parse(readFileSync(file, 'utf-8')).shownAt);
    if (Number.isFinite(shownAt) && now - shownAt >= 0 && now - shownAt < DAEMON_RESTART_NOTICE_MS) return null;
  } catch {
    // No notice shown yet, or the record is unreadable: show the notes.
  }
  return {
    notes,
    commit() {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ shownAt: new Date(now).toISOString() }));
    },
  };
}

// Finished media jobs (OMC_ENABLE_TOOLS=media) under one state root, as a start block. The notice is read in a child step, so it is
// the same in the workspace and the no-workspace path. The caller marks the jobs delivered (commit) only once the notice is in its
// final context. Without the media group nothing is forked and the result is null.
// The media group switch. The no-workspace path reads it before it resolves a state root, so a disabled group resolves nothing.
function mediaGroupEnabled() {
  return isToolGroupEnabled('media', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS);
}

// The team-mail block of a top-level start, resume or clear. It reads OMC_TEAM_MAIL_REMINDERS itself; a failure adds nothing.
async function teamMailStart(directory, data) {
  if (!isTopLevelSession(data) || !['startup', 'resume', 'clear'].includes(data.source)) return null;
  try {
    // The leader reading gets the hook time left, less the output reserve, up to the platform limit. It is at least 1 ms, since 0 means no limit.
    return teamMailStartBlock({
      omcRoot: await resolveOmcStateRoot(directory),
      sessionId: data.session_id || data.sessionId || '',
      now: Date.now(),
      env: process.env,
      leaderModule: join(__dirname, '..', 'dist', 'team', 'team-leader.js'),
      observeBudgetMs: Math.max(
        1,
        Math.min(process.platform === 'win32' ? 3000 : 300, SESSION_START_INNER_MS - performance.now() - SESSION_START_OUTPUT_RESERVE_MS),
      ),
    });
  } catch {
    return null;
  }
}

async function mediaStartBlock(stateRoot) {
  if (!mediaGroupEnabled()) return null;
  const step = await settledStep(runAbsorbedStep('media', { stateRoot }));
  if (!step) return null;
  return {
    id: 'media',
    full: envelopeText ? envelopeText.untrustedEnvelopeAround(step.text, 'file-content') : step.text,
    commit: () => markMediaJobsDelivered(stateRoot, step.jobIds),
  };
}

// Opt-in untrusted-data envelope (OMC_UNTRUSTED_ENVELOPE=1 or true), loaded in main(). Only the wiki index is framed: the project
// memory has its own frame (OMC_PROJECT_MEMORY_FRAME) and the notepad is the user's own words.
let envelopeText = null;
// Messages that are left out whole when they do not fit the aggregate budget (see buildSessionStartAdditionalContext).
const indivisibleMessages = new Set();
// Every message of the memory pages section: the whole section and each cut of it (pagesMessageOf).
const memoryPagesMessages = new Set();
// The line the memory module ends its pages with when it left pages out. The count is read back from it, and pagesMessageOf writes the same wording.
const PAGES_OMITTED_LINE = /^(\d+) memory items? omitted; use recall_search$/;

// The memory pages section: one line per approved page, and the count of the pages left out, inside the untrusted envelope when it is on.
// A page is one line, so a section cut to fewer pages keeps whole pages only.
function pagesMessageOf(lines, omitted) {
  const body = omitted > 0 ? [...lines, `${omitted} memory item${omitted === 1 ? '' : 's'} omitted; use recall_search`] : lines;
  const text = body.join('\n');
  const message = `<memory-context>\n\n[MEMORY CONTEXT]\n${envelopeText ? envelopeText.untrustedEnvelopeAround(text, 'file-content') : text}\n\n</memory-context>\n\n---\n`;
  indivisibleMessages.add(message);
  memoryPagesMessages.add(message);
  return message;
}

// The memory pages as the most whole pages that `tryWith` accepts, from all of them down to one. It returns the first non-null result of
// `tryWith`, called with the section of that many pages, or null when no count is accepted.
function fitMemoryPages(memory, tryWith) {
  const lines = memory.pagesLines;
  for (let count = lines.length; count >= 1; count -= 1) {
    const message = count === lines.length ? memory.pages : pagesMessageOf(lines.slice(0, count), memory.pagesOmitted + lines.length - count);
    const fit = tryWith(message);
    if (fit) return fit;
  }
  return null;
}

// A start block fitted into the context is kept whole or left out whole, never cut: the selection treats its text as indivisible. A block left
// out at this start is not committed, so the next start offers it again.
function fitStartBlocks(messages, blocks, budget) {
  const delivered = fitStartBlocksIntoBudget(messages, blocks, budget);
  for (const text of delivered) indivisibleMessages.add(text);
  return delivered;
}
// Workspace advisories absorbed from the standalone SessionStart hooks, in message order: the wiki index and the project memory
// summary, then the run advisories and the change window line. The project memory rescan saves what the wiki index and the summary read, so both run after
// it. The rescan is a child step with its own budget; the save is atomic (atomicWriteJson), so when the rescan is skipped or cut
// off the two read the memory that is saved. The run advisories do not read the memory and run alongside the rescan. The quota
// horizon (OMC_QUOTA_HORIZON=1) is read from the quota state at this point and is empty unless the quota is tight.
// The workspace layout block (opt-in, see workspaceTreeBlock) and the repo map block (opt-in, see repoMapStartEnabled) are
// returned apart: the main path fits them after the advisories. The external context is a remote request that does not read the
// memory: it starts before the rescan, so the rescan does not take its time from the budget.
async function workspaceAdvisoryMessages({ directory, omcRoot, memoryOmc, data, sessionId, projectMemoryModules, projectMemoryRoot, autoStore, deadline }) {
  // A lean worker start (leanWorkerStart) skips auto memory and the observation index here; the wiki index is skipped in absorbedWikiIndex.
  const lean = leanWorkerStart(process.env);
  const runs = absorbedAdvisoryMessages({ stateRoot: omcRoot }, sessionId);
  // Opt-in (OMC_ESCALATION=1): the open escalations of the project, read in-process (one small file).
  const escalation = process.env.OMC_ESCALATION === '1' ? openEscalationsMessage(omcRoot) : null;
  // An off-record session (a resumed one can be) sends no request.
  const externalPending = offRecordMarkedSync(sessionId) ? null : settledStep(externalStartMessage(directory, deadline));
  // The memory context starts before the rescan and runs beside it. The rescan can take its whole budget before it answers, which would
  // leave a late start no time for the memory. The rescan only merges the project memory file under its lock (the directives and notes
  // the memory context reads are kept), and the file is replaced atomically, so the memory read sees one version or the other.
  const memoryPending = settledStep(memoryStartContext({ directory, sessionId, source: data.source, summaryKeepsRules: Boolean(projectMemoryModules) }));
  const rescanChild = await absorbedRescan(directory, sessionId);
  const treeEnabled = workspaceTreeEnabled(data.source);
  const repoMapEnabled = repoMapStartEnabled();
  // The background refresh writes the cache the block reads, so the next session has the map. It starts on every session that
  // finds no refresh of the folder running; the block module loads only with the switch on.
  // A copy without the block modules skips only the refresh: the rest of the start context does not depend on them.
  // When @ast-grep/napi does not resolve the refresh stays off, and the user is told about it (see repoMapRefreshOffNotice).
  let refreshOffNotice = null;
  if (repoMapEnabled) {
    try {
      const { astGrepResolves, refreshRepoMapInBackground } = await import('./lib/repo-map-start.mjs');
      const { npmGlobalRoot } = await import('./lib/global-node-modules.mjs');
      const runtimeBase = getRuntimeBaseDir();
      const globalRoot = () => npmGlobalRoot(npmRootTimeoutMs());
      refreshRepoMapInBackground(directory, runtimeBase, { stateRoot: omcRoot, globalRoot });
      // null: the global npm root is not known yet, so the user is not told that the refresh is off.
      const resolved = astGrepResolves(runtimeBase, { globalRoot });
      refreshOffNotice = resolved === null ? null : repoMapRefreshOffNotice(runtimeBase, resolved);
    } catch { /* best-effort: the refresh never breaks SessionStart */ }
  }
  // The project memory summary waits for the memory context: its rules are left out when the memory module answered.
  const [memory, wiki, summary, autoMemory, tree, repoMap, observations, external] = await Promise.all([
    memoryPending,
    settledStep(absorbedWikiIndex(data, rescanChild)),
    projectMemoryModules ? projectMemorySummaryMessage(projectMemoryRoot, projectMemoryModules, directory, memoryPending) : null,
    lean ? null : autoMemoryMessage(autoStore),
    treeEnabled ? settledStep(workspaceTreeBlock(directory, projectMemoryRoot, projectMemoryModules)) : null,
    repoMapEnabled ? settledStep(runAbsorbedStep('repo-map', { directory, budgetTokens: repoMapStartTokens() })) : null,
    lean ? null : observationIndexMessage(memoryOmc, directory),
    externalPending,
  ]);
  const wikiMessage = wiki && envelopeText ? envelopeText.untrustedEnvelopeAround(wiki, 'file-content') : wiki;
  if (wikiMessage && envelopeText) indivisibleMessages.add(wikiMessage);
  if (autoMemory && envelopeText) indivisibleMessages.add(autoMemory);
  const observationMessage = observations && envelopeText ? envelopeText.untrustedEnvelopeAround(observations, 'file-content') : observations;
  if (observationMessage && envelopeText) indivisibleMessages.add(observationMessage);
  const quota = quotaHorizonNote({ omcRoot, sessionId });
  const memoryContext = memory ?? NO_MEMORY_START;
  return {
    advisories: [memoryContext.working, memoryContext.rules, memoryContext.pages, memoryContext.waiting, memoryContext.notice, wikiMessage, summary, autoMemory, observationMessage, quota?.text, escalation, external, ...(await runs), changeWindowAdvisory(directory), referencesMessage(directory)].filter(Boolean),
    memory: memoryContext,
    tree,
    autoMemory,
    quota,
    repoMap,
    refreshOffNotice,
  };
}

// npm root -g runs synchronously in the hook process: it gets at most the time left of the hook's own budget.
function npmRootTimeoutMs() {
  return SESSION_START_INNER_MS - performance.now() - SESSION_START_OUTPUT_RESERVE_MS;
}

// The refresh stays off while @ast-grep/napi does not resolve. The user is told once per plugin location, in the system message
// as the HUD reminder is; the marker clears as soon as the refresh can run. Returns the message to show, or null.
function repoMapRefreshOffNotice(runtimeBase, resolved) {
  const marker = join(configDir, '.omc', 'repo-map-refresh-reminded');
  if (resolved) {
    try { rmSync(marker, { force: true }); } catch { /* the next session clears it */ }
    return null;
  }
  let remindedFor = null;
  try { remindedFor = readFileSync(marker, 'utf-8'); } catch { /* no reminder shown yet */ }
  if (remindedFor === runtimeBase) return null;
  try {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, runtimeBase);
  } catch { /* the reminder repeats in the next session */ }
  return `[OMC] The repo map refresh is off: @ast-grep/napi cannot be resolved for the plugin. To turn it on, run: cd "${runtimeBase}" && npm install`;
}

// The [ESCALATIONS] block, or null. A failure of the escalation store never breaks session start.
function openEscalationsMessage(omcRoot) {
  try {
    return escalationStartContext({ stateRoot: omcRoot });
  } catch {
    return null;
  }
}

// Opt-in (OMC_WORKSPACE_TREE=1 or true): the workspace layout block, at startup and clear only.
function workspaceTreeEnabled(source) {
  const enabled = ['1', 'true'].includes(String(process.env.OMC_WORKSPACE_TREE ?? '').trim().toLowerCase());
  return enabled && (source === 'startup' || source === 'clear');
}

// The Hot Paths the memory summary lists (the same top entries); the tree leaves them out so it does not repeat them. They are resolved
// against the directory of this session (its worktree): the memory root is shared by the linked worktrees of a repository.
async function hotPathSkipPaths(directory, projectRoot, projectMemoryModules) {
  if (!projectMemoryModules || !projectRoot) return [];
  try {
    const memory = await projectMemoryModules.loadProjectMemory?.(projectRoot);
    const shown = projectMemoryModules.getTopHotPaths?.(memory?.hotPaths, 3) ?? [];
    return shown.map((hotPath) => resolve(directory, hotPath.path));
  } catch {
    return [];
  }
}

// One bounded child step with the tree budget. A step that fails or runs past the process budget adds no block.
async function workspaceTreeBlock(directory, projectRoot, projectMemoryModules) {
  const skipPaths = await hotPathSkipPaths(directory, projectRoot, projectMemoryModules);
  const tree = await runAbsorbedStep('tree', { directory, deadlineMs: WORKSPACE_TREE_BUDGET_MS, skipPaths });
  return tree?.full ? tree : null;
}

// The memory context at session start under OMC_MEMORY=1, from the memory module's sessionStartMemory. The module runs in an advisory
// child (runAbsorbedStep), so it is ended at its budget (see memoryStartContext), and a module that never answers leaves the start as it is. Its answer
// comes as blocks by kind. The rules go in their own message, ahead of the project memory summary and outside the untrusted-data
// envelope. The approved pages go in one memory-context section, placed after the Priority Context and in the envelope when it is on. When the
// budget is short, the section keeps the whole pages that fit (fitMemoryPages) and counts the rest.
// The waiting line counts the items still waiting for approval; it is appended after the envelope and never lists their titles. `rules` is null
// unless the module gave rules. `answered` is true for any answer of the module, with or without rules, and the summary then leaves the rules out.
// `working` is the session's working notes on a compaction start (their own block, after the Priority Context), or null.
// `rulesFramed` is true when the rules message starts with the project memory frame, which then covers the summary below it too.
// When the child gives no answer (no bundle, a failure, or the time limit) `notice` stands in for the blocks, `answered` is false and the
// summary keeps the rules. Without the switch nothing is read. `shown` and `input` are what commitMemoryStart records.
// The most time the memory child may take. A module that never answers holds the memory context back up to this long, or to the time
// left before the output reserve when that is shorter.
const MEMORY_START_MAX_MS = 1500;
// The rules of the project summary are not checked for approval when the memory module gives no answer; without a summary they are not shown.
function memoryStartUnavailableNotice(summaryKeepsRules) {
  const rules = summaryKeepsRules ? 'Any rules under PROJECT MEMORY were not checked for approval.' : 'Project rules are not shown at this start.';
  return `[Memory: the memory context is left out at this start (time limit, unavailable bundle, or the project memory file cannot be read); use recall_search. ${rules}]`;
}
const NO_MEMORY_START = Object.freeze({ rules: null, pages: null, pagesLines: [], pagesOmitted: 0, waiting: null, working: null, notice: null, shown: [], input: null, answered: false, rulesFramed: false });
async function memoryStartContext({ directory, sessionId, source, summaryKeepsRules }) {
  if (!memorySwitch('memory', process.env)) return NO_MEMORY_START;
  const input = { cwd: directory, sessionId, source };
  const unavailable = { ...NO_MEMORY_START, notice: memoryStartUnavailableNotice(summaryKeepsRules), input };
  // The child gets the time this start has left, less the output reserve, up to the limit. A start that began late still reads its memory.
  const budgetMs = Math.min(MEMORY_START_MAX_MS, Math.floor(SESSION_START_INNER_MS - performance.now() - SESSION_START_OUTPUT_RESERVE_MS));
  if (budgetMs <= 0) return unavailable;
  try {
    const answer = await runAbsorbedStep('memory', { directory, sessionId, source }, budgetMs);
    if (!answer || !Array.isArray(answer.blocks)) return unavailable;
    const textOf = (kind) => cleanBlock(answer.blocks.filter((block) => block.kind === kind).map((block) => block.text).join('\n'));
    const rulesText = textOf('rules');
    const pagesText = textOf('pages');
    const waitingLine = typeof answer.waitingLine === 'string' && answer.waitingLine !== '' ? answer.waitingLine : null;
    // The module's pages are one line each. Its count line, when it left pages out, is read back, so the section can be cut to whole pages.
    const pagesLines = pagesText ? pagesText.split('\n').filter((line) => line !== '') : [];
    const omittedMatch = pagesLines.length > 0 ? PAGES_OMITTED_LINE.exec(pagesLines[pagesLines.length - 1]) : null;
    const pagesOmitted = omittedMatch ? Number(omittedMatch[1]) : 0;
    if (omittedMatch) pagesLines.pop();
    const pages = pagesLines.length > 0 || pagesOmitted > 0 ? pagesMessageOf(pagesLines, pagesOmitted) : null;
    // The waiting line is the module's own text, not page content, so it stays outside the envelope, in a message of its own after the pages.
    // The budget drops the pages without it, so it stays in the context as long as the working notes do.
    const waiting = waitingLine === null ? null : `<memory-context>\n\n[MEMORY CONTEXT]\n${waitingLine}\n\n</memory-context>\n\n---\n`;
    const rulesFrame = rulesText ? await projectMemoryFrameText() : null;
    const rules = rulesText ? `[MEMORY RULES]\n\n${rulesFrame ? `${rulesFrame}\n\n` : ''}${rulesText}\n\n---\n` : null;
    // The working notes are this session's own, so they need no approval. They come on a compaction start only, and they are not recorded.
    const workingText = source === 'compact' && typeof answer.working === 'string' ? cleanBlock(answer.working) : '';
    const working = workingText
      ? `<working-notes-context>\n\n[WORKING NOTES]\n${envelopeText ? envelopeText.untrustedEnvelopeAround(workingText, 'file-content') : workingText}\n\n</working-notes-context>\n\n---\n`
      : null;
    if (working !== null && envelopeText) indivisibleMessages.add(working);
    const shown = Array.isArray(answer.shown) ? answer.shown : [];
    return { rules, pages, pagesLines, pagesOmitted, waiting, working, notice: null, shown, input, answered: true, rulesFramed: Boolean(rulesFrame) };
  } catch {
    // The memory context is advisory: a failure leaves the notice in place of the blocks, and the summary keeps the rules.
    return unavailable;
  }
}

// Records the approved pages and rules of the memory context as shown, once the output is written. It runs in the hook process, through the
// bridge's commitSessionStartMemory. A rule counts only when its section is in the final context whole. A page counts only when its own
// line is, so a page the start budget left out records nothing and is offered again at the next start.
function commitMemoryStart(memory, additionalContext) {
  const pageShown = (id) => memory.pagesLines.some((line) => line.includes(`(${id}): `) && additionalContext.includes(line));
  const rulesShown = memory.rules !== null && additionalContext.includes(memory.rules);
  const shown = memory.shown.filter(item => (item.id.startsWith('wiki:') || item.id.startsWith('global:') ? pageShown(item.id) : rulesShown));
  if (shown.length === 0) return;
  try {
    loadRecallBridge()?.commitSessionStartMemory({ ...memory.input, shown });
  } catch {
    // The items are offered again at the next start when the state cannot be written.
  }
}

// The external memory context at session start (OMC_MEMORY_EXTERNAL_CONFIG with the claude-mem provider): one request for the
// project, cut off before the session start deadline less the output reserve. The bridge returns the text already framed as untrusted data, or null.
async function externalStartMessage(directory, deadline) {
  if (!process.env.OMC_MEMORY_EXTERNAL_CONFIG) return null;
  const bridge = loadRecallBridge();
  if (!bridge) return null;
  const budgetMs = Math.min(EXTERNAL_START_MAX_MS, deadline - Date.now() - SESSION_START_OUTPUT_RESERVE_MS);
  if (budgetMs <= 0) return null;
  return bridge.sessionStartExternal({ cwd: directory, env: process.env, budgetMs });
}

const EXTERNAL_START_MAX_MS = 3000;

// The observation index (OMC_OBSERVATIONS=1): the newest observations of the project, left out of sessions ever switched off-record.
// `eventsRoot` is the .omc the observer writes to (the memory location under OMC_MEMORY=1; null when it is refused). Null without the
// switch, the store or rows.
async function observationIndexMessage(eventsRoot, directory) {
  if (!observationsOn(process.env) || eventsRoot === null) return null;
  // The store opens inside the guard: a damaged or foreign events database leaves out the index, never the start context.
  let db = null;
  try {
    db = openEvents(eventsRoot, { create: false });
    if (!db) return null;
    const rows = observationRowsOnRecord(db, INDEX_ROWS, offRecordEverSync);
    if (rows.length === 0) return null;
    const mode = explicitMode(await resolveMode({ cwd: directory, env: process.env }));
    return observationIndexLines(rows, { maxBytes: 2000, reference: eventsDbPath(eventsRoot), mode: mode?.id ?? null });
  } catch {
    return null;
  } finally {
    closeEvents(db);
  }
}

// Observation state of a session at SessionStart (OMC_OBSERVATIONS=1 only). After a compaction the host drops the index block that the
// memory bridge added, so the bridge adds it again on the next memory call. A resumed session is live again: its end marker is removed,
// so the observer does not close it early. `omcRoot` holds the bridge record (the state root); `queueRoot` is the event queue
// (observationQueueRoot). A null queue means the memory location is refused: nothing is read or changed then.
function observationSessionStart(omcRoot, queueRoot, source, sessionId) {
  if (!observationsOn(process.env) || !sessionId || queueRoot === null) return;
  if (source === 'compact') {
    clearBridgeContext({ omcRoot, sessionId });
    return;
  }
  if (source !== 'resume') return;
  let db = null;
  try {
    db = openEvents(queueRoot, { create: false });
    if (db) unmarkSessionEnded(db, sessionId);
  } catch {
    // Without the removal the observer treats the session as ended and processes its partial batch: session start goes on.
  } finally {
    closeEvents(db);
  }
}

function settledStep(step) {
  return step.catch(() => null);
}

// Summary of the autonomous memory (see autoMemoryEnabled): the file that the background rebuild wrote for this project. It is a
// heuristic, so the block says so and asks for a check against the repository. The summary is model text distilled from
// transcripts, which carry tool output and web text, so it is always framed as untrusted transcript text (the framing does not
// depend on the envelope switch; the project memory frame covers only the project memory block). Its closing tag is escaped, so the
// summary cannot end the block early. The block also counts the skill drafts that wait for approval: they are not shown and not active.
async function autoMemoryMessage(store) {
  if (!store) return null;
  try {
    const summary = readSummary(store.dir);
    const drafts = draftCount(store.dir);
    if (!summary && drafts === 0) return null;
    const { untrustedEnvelope } = await import(pathToFileURL(join(__dirname, 'lib', 'context-text-sanitize.mjs')).href);
    const escaped = summary.replace(/<(?=\/auto-memory-context\b)/gi, '<\\');
    const body = summary ? untrustedEnvelope(escaped, 'transcript-text') : '';
    const draftLine = drafts > 0 ? `Skill drafts waiting for approval: ${drafts}. They are not active until promoted (\`omc memory skills list\`).\n` : '';
    return `<auto-memory-context>

[AUTO MEMORY]
Summary of earlier sessions (heuristic, verify against the repo before relying on it).
${draftLine}
${body}

</auto-memory-context>

---
`;
  } catch {
    // Auto memory is additive only; never break session start.
    return null;
  }
}

// The project references section (OMC_REFERENCES=1). It has no priorityOrder pattern, so it is cut first under the budget;
// the clones it points at are fetched detached and never awaited here.
function referencesMessage(directory) {
  try {
    startReferenceSyncInBackground(directory);
    return referenceContextBlock(directory) || null;
  } catch {
    // References are additive only; never break session start.
    return null;
  }
}

// Notice that switches wait for a decision. dist/notifications/index.js exports an async wrapper that checks
// OMC_WHATS_NEW_NOTICE before loading the whats-new feature, so the optional dependency graph stays lazy while the notice
// is off. The env check comes first here too, so the module is not loaded while the notice is off. Importing the barrel does
// not read the ledger, which the whats-new test pins. A failure adds nothing.
async function whatsNewNoticeMessage() {
  if (leanWorkerStart(process.env) || process.env.OMC_WHATS_NEW_NOTICE !== '1') return '';
  try {
    const mod = await import(pathToFileURL(join(__dirname, '..', 'dist', 'notifications', 'index.js')).href);
    return typeof mod.whatsNewNotice === 'function' ? await mod.whatsNewNotice() : '';
  } catch {
    return '';
  }
}

async function projectMemorySummaryMessage(projectRoot, projectMemoryModules, directory, memoryPending) {
  try {
    const summary = await resolveProjectMemorySummary(projectRoot, projectMemoryModules, directory, memoryPending);
    if (!summary) return null;
    return `<project-memory-context>

[PROJECT MEMORY]

${cleanBlock(summary)}

</project-memory-context>

---
`;
  } catch {
    // Project memory is additive only; never break session start.
    return null;
  }
}

// Set when the hand-over passes HANDOVER_TIMEOUT_MS. The hand-over keeps running and holds the event loop, so the hook exits itself
// once its output is written.
let handoverAbandoned = false;

function exitIfHandoverAbandoned() {
  if (handoverAbandoned) process.stdout.write('', () => process.exit(0));
}

// The advisories the PostToolUse verifier showed once per session are shown again after a compact or clear, since the host dropped
// the text they were in. Only the main session's marks are removed (scripts/lib/advisory-marks.mjs keeps the agent reminder's mark):
// a subagent's marks and the session flags stay. A failure leaves the session start as it is.
function clearSessionAdvisories(configDir, sessionId) {
  try {
    clearMainSessionMarks(configDir, sessionId);
  } catch {
    // never breaks the session start
  }
}

// Memory history (OMC_MEMORY_HISTORY=1, scripts/lib/memory-history.mjs). The switch is read here, before any module loads, so with the
// switch off no file is loaded. The rule is the one of memoryHistoryOn in that module. Best-effort: a failure never changes the hook's
// output or exit code, and the detached child of a hook writes nothing.
async function recordMemoryHistoryAtStart(directory, sessionId) {
  if (process.env.OMC_MEMORY_HISTORY !== '1' || process.env.OMC_HOOK_BACKGROUND_CHILD === '1') return;
  try {
    const { nativeMemoryDir } = await import(pathToFileURL(join(__dirname, 'lib', 'native-memory-dir.mjs')).href);
    const memoryDir = nativeMemoryDir(process.env.CLAUDE_PROJECT_DIR || directory);
    if (!memoryDir) return;
    const { recordMemoryChanges } = await import(pathToFileURL(join(__dirname, 'lib', 'memory-history.mjs')).href);
    recordMemoryChanges({ memoryDir, sessionId, event: 'start' });
  } catch {
    // best-effort: session start goes on
  }
}

async function main() {
  // The runner kills the hook at its inner budget (SESSION_START_INNER_MS), not at the hooks.json limit, so the deadline follows it.
  const sessionStartDeadline = Date.now() + Math.max(0, SESSION_START_INNER_MS - performance.now());
  try {
    ensureNonInteractiveEnv(process.env.CLAUDE_ENV_FILE, process.env, process.env.CLAUDE_PROJECT_DIR || undefined);
    // Opt-in SSH agent link (OMC_SSH_AGENT_LINK=1): the session gets a stable SSH_AUTH_SOCK path. Without the variable the module is not loaded.
    if (process.env.OMC_SSH_AGENT_LINK === '1') {
      try {
        const { ensureSshAgentEnv } = await import(pathToFileURL(join(__dirname, 'lib', 'ssh-agent-link.mjs')).href);
        await ensureSshAgentEnv(process.env.CLAUDE_ENV_FILE, process.env);
      } catch {
        // the agent link is advisory: session start goes on
      }
    }
    contextText = await loadContextText();
    envelopeText = await loadEnvelope();
    const input = await readStdin();
    let data = {};
    try { data = JSON.parse(input); } catch {}

    const rawDirectory = data.cwd || data.directory || process.cwd();
    // Opt-in delta delivery of the Stop context (OMC_CONTEXT_DELTA=1): a compact or clear starts a new epoch, so the next block is in full.
    // The state root is the one the Stop hook resolves from the same cwd, and the bump runs before the no-workspace return below.
    const deltaSessionId = data.session_id || data.sessionId || '';
    if ((data.source === 'compact' || data.source === 'clear') && deltaSessionId && process.env.OMC_CONTEXT_DELTA === '1') {
      try {
        const { bumpContextEpoch } = await import(pathToFileURL(join(__dirname, 'lib', 'context-delivery.mjs')).href);
        await bumpContextEpoch({ stateRoot: await resolveOmcStateRoot(rawDirectory), session: deltaSessionId, source: data.source });
      } catch {
        // never breaks the hook
      }
    }
    // Stall warning (OMC_STALL_WARNING=log|warn, scripts/lib/stall-warning.mjs): after a compact or clear the host may have dropped the
    // earlier results, so the count of responses that brought nothing new starts again. The same state root as the PostToolUse hook.
    if ((data.source === 'compact' || data.source === 'clear') && deltaSessionId && ['log', 'warn'].includes(String(process.env.OMC_STALL_WARNING ?? '').trim())) {
      try {
        const { clearStallWarningSession } = await import(pathToFileURL(join(__dirname, 'lib', 'stall-warning.mjs')).href);
        await clearStallWarningSession(rawDirectory, deltaSessionId);
      } catch {
        // never breaks the hook
      }
    }
    if ((data.source === 'compact' || data.source === 'clear') && deltaSessionId) {
      clearSessionAdvisories(configDir, deltaSessionId);
    }
    const directory = validateCwd(rawDirectory);
    // A team worker records the conversation it runs in, so a recovery can reopen it (scripts/lib/worker-conversation.mjs). Outside a team
    // nothing is loaded or written, and a failure here never stops the start.
    if (process.env.OMC_TEAM_WORKER) {
      try {
        const { recordWorkerConversation } = await import(pathToFileURL(join(__dirname, 'lib', 'worker-conversation.mjs')).href);
        recordWorkerConversation({ data, env: process.env, hostPid: resolveHostPid(process.env) });
      } catch {
        // never breaks the start
      }
    }
    // A /clear or /resume hands the teams of this host to the new session. It also runs outside git and outside a workspace: the
    // SessionEnd marker belongs to the host, and SessionEnd does not depend on a workspace either. The hand-over has its own limit:
    // past HANDOVER_TIMEOUT_MS the marker stays for the next SessionStart of this host.
    const transitionSessionId = data.sessionId || data.session_id || data.sessionid || '';
    if ((data.source === 'clear' || data.source === 'resume') && transitionSessionId) {
      const HANDOVER_TIMEOUT_MS = 2_000;
      let handoverTimer;
      try {
        await Promise.race([
          (async () => {
            const { rebindSessionOwnedTeamsOnTransition } = await import(
              pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'hooks', 'session-end', 'index.js')).href
            );
            await rebindSessionOwnedTeamsOnTransition(directory ?? rawDirectory, transitionSessionId, data.source, () => handoverAbandoned);
          })(),
          new Promise((_, reject) => {
            handoverTimer = setTimeout(() => {
              handoverAbandoned = true;
              reject(new Error(`not finished in ${HANDOVER_TIMEOUT_MS} ms; the marker stays for the next SessionStart`));
            }, HANDOVER_TIMEOUT_MS);
          }),
        ]);
      } catch (error) {
        process.stderr.write(`[OMC] session-start: team leader hand-over not run: ${error?.message ?? error}\n`);
      } finally {
        clearTimeout(handoverTimer);
      }
    }
    // The project's GitHub account goes to CLAUDE_ENV_FILE (scripts/lib/github-account.mjs). It runs before the no-workspace branch, so a
    // repository outside a workspace (its root is HOME) gets its account too. A directory outside git has none.
    const githubAccountWarning = ensureGithubAccountEnv(process.env.CLAUDE_ENV_FILE, directory ?? rawDirectory, process.env, process.platform);
    if (directory === null) {
      // No workspace here, but the registry update checks do not need one, so
      // the HUD update cache still refreshes for users who launch Claude Code
      // outside a repo. It runs detached: this path must answer immediately and
      // must not touch workspace state. Only the home-scoped or configured
      // non-git fallback can be touched here.
      const unscopedOmcRoot = process.env.OMC_STATE_DIR
        ? resolve(process.env.OMC_STATE_DIR, 'non-git')
        : join(homedir(), '.omc');
      // Session recovery record (OMC_RECOVER=1) outside a workspace: only the home-scoped root above is touched here. Written before
      // the occupancy probe below, which can run out of its deadline and stop the hook.
      const noWorkspaceSessionId = data.session_id || data.sessionId || '';
      let recover = null;
      try {
        recover = await import(pathToFileURL(join(__dirname, 'lib', 'session-recover.mjs')).href);
        recover.recordSessionForRecovery({ omcRoot: unscopedOmcRoot, directory: rawDirectory, data, sessionId: noWorkspaceSessionId });
      } catch {
        // Recovery records are advisory: never break session start on a write error.
      }
      let noWorkspaceOccupancy = null;
      try {
        noWorkspaceOccupancy = resolveSessionPluginOccupancy(sessionStartDeadline);
        await purgeLegacyToolFailureState(unscopedOmcRoot);
        deferToolFailureCleanupStabilization(unscopedOmcRoot);
      } catch {
        // Legacy-state cleanup is best-effort on the no-workspace fast path.
      }
      // The pending question (OMC_RECOVER=1) is read after the probe: pendingQuestionBlock removes the saved copy,
      // and the probe can stop the hook.
      let outsidePendingBlock = '';
      try {
        const pending = data.source === 'resume' && noWorkspaceSessionId
          ? recover.pendingQuestionBlock(unscopedOmcRoot, noWorkspaceSessionId)
          : null;
        if (pending) outsidePendingBlock = `<session-restore>\n\n${pending}\n\n</session-restore>\n\n---\n`;
      } catch {
        // The pending question is advisory: a read error never breaks session start.
      }
      // An off-record session sends nothing: the marker is read once, for this path's session id, before any registry request.
      const noWorkspaceOffRecord = offRecordMarkedSync(noWorkspaceSessionId);
      // OpenClaw wake for session-start outside a workspace (non-blocking; loaded only when OMC_OPENCLAW=1, never awaited). This path returns before the wake below.
      if (noWorkspaceSessionId && !noWorkspaceOffRecord && process.env.OMC_OPENCLAW === '1') import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('session-start', { sessionId: noWorkspaceSessionId, projectPath: rawDirectory }), () => {});
      if (!noWorkspaceOffRecord) refreshUpdateCacheInBackground();
      // Autonomous memory outside a workspace, under OMC_MEMORY=1 only: the steps of a workspace, from the folder's memory location (a home
      // directory is refused there, so nothing starts). Without the switch nothing here is read or started, as before.
      const noWorkspaceStore = memorySwitch('memory', process.env) ? await autoMemoryStoreOf(rawDirectory) : null;
      if ((data.source === 'startup' || data.source === 'resume') && isTopLevelSession(data) && !noWorkspaceOffRecord) await startAutoMemoryInBackground(rawDirectory, noWorkspaceSessionId, noWorkspaceStore);
      // A lean worker start leaves the memory block out, as the workspace path does (workspaceAdvisoryMessages).
      const noWorkspaceAutoMemory = leanWorkerStart(process.env) ? null : await autoMemoryMessage(noWorkspaceStore);
      runSkillCuratorInBackground(data.source, data.session_id || data.sessionId || '');
      // Unchanged-file read placeholder (OMC_READ_DEDUP=1): the records of this session sit under the root the hooks resolve for its cwd,
      // which is not the workspace root of the branch below. Clear that root, for the same sources as the workspace path.
      if (readDedupEnabled() && noWorkspaceSessionId && ['compact', 'clear', 'resume', 'fork'].includes(data.source)) {
        await clearReadDedupSession(rawDirectory, noWorkspaceSessionId);
      }
      // The session journal of a session outside a repository lives under the state root its hooks resolved for that directory. With the
      // switch off nothing here is read or pruned, as before.
      const looseOmcRoot = process.env.OMC_COMPACT_STATE === '1' ? await resolveOmcStateRoot(rawDirectory) : null;
      if (looseOmcRoot) await pruneSessionJournalsAtStart(looseOmcRoot);
      const journalText = looseOmcRoot && data.source === 'compact' && noWorkspaceSessionId
        ? await journalStateBlock(looseOmcRoot, noWorkspaceSessionId, data)
        : '';
      // The observation state of a session outside a workspace lives under the root the hooks resolve for its cwd.
      if (observationsOn(process.env) && noWorkspaceSessionId) {
        try {
          const noWorkspaceStateRoot = await resolveOmcStateRoot(rawDirectory);
          observationSessionStart(noWorkspaceStateRoot, await observationQueueRoot(rawDirectory, noWorkspaceStateRoot), data.source, noWorkspaceSessionId);
        } catch { /* best-effort: session start goes on */ }
      }
      await recordMemoryHistoryAtStart(rawDirectory, noWorkspaceSessionId);
      const guardMessage = await jevDeliveryGuardAtSessionStart(data);
      const noWorkspaceRetired = await retiredSettingsNotice(rawDirectory);
      const noWorkspaceRemoteKey = remoteKeyNameNoticeAtSessionStart(noWorkspaceSessionId);
      const moveNotice = await projectMoveNotice(data, rawDirectory);
      const noWorkspaceMessage = boundMessages([cleanBlock([githubAccountWarning, guardMessage].filter(Boolean).join('\n')), noWorkspaceRetired, noWorkspaceRemoteKey?.notice, moveNotice].filter(Boolean).join('\n'));
      // validateCwd stops before HOME, which can itself be a checkout. Resolve
      // read-only advisory roots inside the workers, without redirecting cleanup.
      const advisories = await absorbedAdvisoryMessages({ directory: rawDirectory }, data.session_id || data.sessionId || '');
      // The team mail line is fitted before the media notice, as in the workspace path.
      const teamMailBlock = await teamMailStart(rawDirectory, data);
      // Finished media jobs live under the state root the media tool writes to, the one the workspace path resolves.
      const mediaBlock = isTopLevelSession(data) && mediaGroupEnabled() ? await mediaStartBlock(await resolveOmcStateRoot(rawDirectory)) : null;
      // The notepad of a directory outside a workspace is read only under OMC_MEMORY=1, from its memory location; without the switch none is.
      const noWorkspaceNotepadRoot = memorySwitch('memory', process.env) ? await memoryOmcRoot(rawDirectory) : null;
      const noWorkspaceNotepadBlock = noWorkspaceNotepadRoot === null ? null : notepadPriorityMessage(join(noWorkspaceNotepadRoot, 'notepad.md'));
      // The memory context of a directory outside a workspace, read only under OMC_MEMORY=1. Without the switch none is read.
      const noWorkspaceMemory = await memoryStartContext({ directory: rawDirectory, sessionId: noWorkspaceSessionId, source: data.source, summaryKeepsRules: false });
      const noWorkspaceBefore = (pagesMessage) => [outsidePendingBlock, journalText ? cleanBlock(journalText) : '', noWorkspaceNotepadBlock, noWorkspaceMemory.working, noWorkspaceMemory.rules, pagesMessage, noWorkspaceMemory.waiting, noWorkspaceMemory.notice, noWorkspaceAutoMemory, ...advisories].filter(Boolean);
      // The project references do not need a workspace: their clones are started here too (OMC_REFERENCES=1).
      const afterMedia = [await whatsNewNoticeMessage(), referencesMessage(rawDirectory)].filter(Boolean);
      // The memory pages keep the most whole pages that fit beside the sections before them, before the team mail and the media notice.
      const noWorkspacePages = fitMemoryPages(noWorkspaceMemory, (pagesMessage) => (buildSessionStartAdditionalContext([...noWorkspaceBefore(pagesMessage), ...afterMedia], startStableFirstPredicate(unscopedOmcRoot)).includes(pagesMessage) ? pagesMessage : null));
      const beforeMedia = noWorkspaceBefore(noWorkspacePages);
      // The media notice is delivered only when it fits the final context, as in the workspace path.
      const teamMailDelivered = teamMailBlock ? fitStartBlocks([...beforeMedia, ...afterMedia], [teamMailBlock], resolveSessionStartContextBudget()) : [];
      const mediaDelivered = mediaBlock ? fitStartBlocks([...beforeMedia, ...teamMailDelivered, ...afterMedia], [mediaBlock], resolveSessionStartContextBudget()) : [];
      const noWorkspaceSections = [...beforeMedia, ...teamMailDelivered, ...mediaDelivered, ...afterMedia];
      const noWorkspaceIsStable = startStableFirstPredicate(unscopedOmcRoot);
      const additionalContext = buildSessionStartAdditionalContext(noWorkspaceSections, noWorkspaceIsStable);
      if (teamMailDelivered.length > 0) commitDeliveredStartBlocks([teamMailBlock], teamMailDelivered, additionalContext);
      if (mediaDelivered.length > 0) commitDeliveredStartBlocks([mediaBlock], mediaDelivered, additionalContext);
      recordStartFingerprintSafely(
        unscopedOmcRoot,
        data.session_id || data.sessionId || '',
        `no-workspace:${data.source || 'unknown'}`,
        selectSessionStartSections(noWorkspaceSections, noWorkspaceIsStable),
      );
      if (additionalContext || noWorkspaceMessage) {
        console.log(JSON.stringify({
          continue: true,
          ...(noWorkspaceMessage ? { systemMessage: noWorkspaceMessage } : {}),
          ...(additionalContext ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } } : {}),
        }));
        if (noWorkspaceRemoteKey && noWorkspaceMessage.includes(noWorkspaceRemoteKey.notice)) noWorkspaceRemoteKey.commit();
      } else {
        console.log(JSON.stringify({ continue: true }));
      }
      // After the output: the pages of the memory context count as shown only now, and only when the output carries them whole.
      commitMemoryStart(noWorkspaceMemory, additionalContext);
      // Last, after the output: the context is already written, so a timeout here loses none of it. The probe leaves a reserve for the write.
      await recordMcpListAtStart(rawDirectory, noWorkspaceSessionId, data.source, sessionStartDeadline, noWorkspaceOccupancy);
      return;
    }
    // The bridge writes under the state root of this directory, so it reports only for a workspace anchor (validateCwd above).
    if (process.env.OMC_HERDR_BRIDGE === '1') await import('./lib/herdr-bridge.mjs').then((m) => m.reportHerdrHook('SessionStart', data), () => {});
    const sessionId = data.session_id || data.sessionId || '';
    // Read once for this SessionStart: an off-record session starts none of the sends below (index build, update checks, star check, crash relay, notification, reply listener).
    const offRecord = offRecordMarkedSync(sessionId);
    // A lean team worker start (OMC_WORKER_LEAN_START=1): the advisories and notices a worker does not read are skipped below.
    const leanStart = leanWorkerStart(process.env);
    // OpenClaw wake for session-start (non-blocking; loaded only when OMC_OPENCLAW=1, never awaited).
    if (sessionId && !offRecord && process.env.OMC_OPENCLAW === '1') import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('session-start', { sessionId, projectPath: directory }), () => {});
    const omcRoot = await resolveOmcStateRoot(directory);
    // The memory's .omc root, read once per start: under OMC_MEMORY=1 the one beside the memory location (it holds the index lock and
    // the notepad), else the state root. Null when the location is refused, so neither is read or written then.
    const memoryOmc = memorySwitch('memory', process.env) ? await memoryOmcRoot(directory) : omcRoot;
    // The autonomous memory store of this directory, read once for the whole start (autoMemoryStoreOf).
    const autoStore = await autoMemoryStoreOf(directory);
    keepOmcOutOfGitOnCreate(omcRoot);
    // Retention of the full-text indexes (scripts/lib/fts-store.mjs): loaded only when an index exists; a failure leaves session start unchanged.
    if (existsSync(join(omcRoot, 'state', 'fts'))) {
      try {
        const { pruneFtsStores } = await import(pathToFileURL(join(__dirname, 'lib', 'fts-store.mjs')).href);
        pruneFtsStores(omcRoot);
      } catch {
        // Retention is advisory: session start goes on.
      }
    }
    // Retention of the session journal (scripts/lib/session-journal.mjs): the files of sessions idle for 30 days; loaded only when a journal exists.
    await pruneSessionJournalsAtStart(omcRoot);
    await pruneCompileCacheAtStart();
    await sweepSessionAdvisoriesAtStart(configDir, sessionId);
    // Hook integrity (OMC_HOOK_INTEGRITY): store the baseline of this plugin version when none exists or the version changed. The baseline
    // lives in integrityStateDir() (OMC_STATE_DIR, else ~/.omc), so it does not depend on the project.
    if (hookIntegrityMode(process.env)) {
      try { ensureBaseline(dirname(__dirname), integrityStateDir()); } catch { /* fail-open: a missing baseline is reported by verify */ }
    }
    const isStable = startStableFirstPredicate(omcRoot);
    await purgeLegacyToolFailureState(omcRoot);
    deferToolFailureCleanupStabilization(omcRoot);
    runSkillCuratorInBackground(data.source, sessionId);
    // Unchanged-file read placeholder (OMC_READ_DEDUP=1): after these sources the host may have dropped the earlier tool
    // results, so no file counts as still in the conversation.
    if (readDedupEnabled() && sessionId && ['compact', 'clear', 'resume', 'fork'].includes(data.source)) {
      await clearReadDedupSession(directory, sessionId);
    }
    // Session recovery record (OMC_RECOVER=1): where the session runs, so `omc recover` can resume it after a restart.
    try {
      const recover = await import(pathToFileURL(join(__dirname, 'lib', 'session-recover.mjs')).href);
      recover.recordSessionForRecovery({ omcRoot, directory, data, sessionId });
    } catch {
      // Recovery records are advisory: never break session start on a write error.
    }
    // The event queue of this directory: under OMC_MEMORY=1 the memory location of a folder outside git, null when that location is refused.
    // Null skips the session record and the observer start.
    const observationQueue = observationsOn(process.env) ? await observationQueueRoot(directory, omcRoot) : null;
    observationSessionStart(omcRoot, observationQueue, data.source, sessionId);
    await recordMemoryHistoryAtStart(directory, sessionId);
    // Only a main session starts it: after /clear or compaction, or in a subagent or worker, nothing starts. An off-record session sends
    // nothing out, and the rebuild sends transcripts to a model.
    if ((data.source === 'startup' || data.source === 'resume') && isTopLevelSession(data) && !offRecord) await startAutoMemoryInBackground(directory, sessionId, autoStore);
    // The observer takes the queue of the sessions before this one; the current session is still running.
    if (observationQueue !== null) startObserverInBackground({ directory, exclude: sessionId ?? '' });
    // Memory jobs: a snapshot when the newest one is due (OMC_MEMORY_BACKUP=1) and the watch-root import (OMC_MEMORY_WATCH_ROOTS).
    // The snapshots live beside the memory (memoryOmc), where the CLI writes them; a refused memory location starts none.
    startMemoryBackupInBackground({ projectRoot: directory, memoryOmc });
    startWatchRootsInBackground({ directory });
    // Changed files of the semantic index, in a detached child. Starts nothing unless OMC_SEMANTIC_INDEX=1. An
    // off-record session sends nothing to the embedding provider.
    if (!offRecord) startSemanticIndexBuild(directory, { script: __filename });
    // The memory index is refreshed in a detached child while OMC_MEMORY_INDEX is on. An off-record session refreshes nothing.
    // The lock sits beside the index: the memory's .omc (memoryOmc). A refused memory location has no index, so nothing is refreshed there.
    if (!offRecord && memorySwitch('index', process.env) && memoryOmc !== null) {
      requestMemoryRefresh(directory, process.env, { lockPath: join(memoryOmc, 'state', 'index', 'memory-refresh.lock'), script: __filename });
    }
    // Nor does it start a tuner run: the run sends session transcripts to a model.
    if (!offRecord) await startTunerInBackground(directory, sessionId);
    // The version check reads installed and latest CLI versions over the network, so an off-record or lean start does not run it.
    if (!offRecord && !leanStart) await startAgentCliCheckInBackground();
    let messages = githubAccountWarning ? [githubAccountWarning] : [];
    // The account warning also reaches the user, not only the model.
    const userMessages = githubAccountWarning ? [githubAccountWarning] : [];
    if (!leanStart) {
      const moveNotice = await projectMoveNotice(data, directory);
      if (moveNotice) userMessages.push(moveNotice);
    }
    let pendingRestore = null;
    let pendingRestoreMessage = null;

    // After a compaction the rule files that Claude Code loaded natively are no longer in the context: clear the
    // InstructionsLoaded journal of this session (scripts/instructions-loaded-journal.mjs). Without it the injectors
    // inject as before.
    // The rules the injectors already put into the context (the injected-rules state) are gone with the compaction too: clear it,
    // or Cursor and Copilot rules are never injected again in this session.
    // The README and AGENTS files the directory injector put into the context are gone too: clear the main session's record.
    // Subagent records (<session>.<agent>.json) stay, because compacting the main session does not clear a subagent's context.
    if (data.source === 'compact' && sessionId) {
      try {
        const { clearInstructionsLoaded, clearInjectedRules } = await import(
          pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'hooks', 'rules-injector', 'index.js')).href
        );
        const { saveInjectedPaths } = await import(
          pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'hooks', 'directory-readme-injector', 'index.js')).href
        );
        clearInstructionsLoaded(sessionId);
        clearInjectedRules(sessionId);
        saveInjectedPaths(sessionId, new Set());
      } catch {
        // No dist build: the journal writer and the injectors need the same build, so there is nothing to clear.
      }
    }

    // Restore the newest PreCompact checkpoint after compaction (issue #3730).
    // Only fires when Claude Code signals the session resumed from compaction
    // (source === 'compact'); never on startup, resume, or clear.
    if (data.source === 'compact' && sessionId) {
      try {
        const { preparePreCompactCheckpointRestore, claimPreCompactCheckpointRestore } = await import(
          pathToFileURL(join(__dirname, 'lib', 'precompact-restore.mjs')).href
        );
        const prepared = preparePreCompactCheckpointRestore(omcRoot, sessionId, contextText ?? undefined);
        if (prepared) {
          pendingRestore = { ...prepared, preparePreCompactCheckpointRestore, claimPreCompactCheckpointRestore };
          pendingRestoreMessage = `<session-restore>\n\n${cleanBlock(prepared.text)}\n\n</session-restore>\n\n---\n`;
          messages.push(pendingRestoreMessage);
        }
      } catch {
        // Restore is advisory: never break session start on a checkpoint error.
      }
    }

    // The pending question's place among the messages. Its text is read after the occupancy probe below (see there).
    const pendingQuestionSlot = messages.length;

    // Session journal (OMC_COMPACT_STATE=1, see scripts/lib/session-journal.mjs): after a compaction its block goes back into the context.
    const journalText = data.source === 'compact' && sessionId && process.env.OMC_COMPACT_STATE === '1'
      ? await journalStateBlock(omcRoot, sessionId, data)
      : '';
    if (journalText) messages.push(`<session-restore>\n\n${cleanBlock(journalText)}\n\n</session-restore>\n\n---\n`);
    // After /clear: the verdict of the last premise audit, shown once (session-audit-verdict.mjs writes the pointer).
    // The pointer is committed only after the complete block survives the final context budget (see below).
    let auditBlock = null;
    if (data.source === 'clear') {
      try {
        const { prepareAuditPointer } = await import(pathToFileURL(join(__dirname, 'lib', 'session-audit-pointer.mjs')).href);
        const prepared = prepareAuditPointer(omcRoot);
        if (prepared) {
          const block = `<session-restore>\n\n${cleanBlock(prepared.text)}\n\n</session-restore>\n\n---\n`;
          auditBlock = { block, commit: prepared.commit };
          messages.push(block);
        }
      } catch { /* advisory: a pointer that cannot be read or consumed does not cost the other session-start context */ }
    }
    // Pointers to the outputs that the compaction removed from the context (OMC_COMPRESS_POINTERS=1): the newest saved outputs
    // of this session, each with its output_fetch call. Advisory: session start goes on without them.
    if (process.env.OMC_COMPRESS_POINTERS === '1' && process.env.OMC_OUTPUT_INDEX === '1' && data.source === 'compact' && sessionId) {
      try {
        const { compressPointerBlock } = await import(pathToFileURL(join(__dirname, 'lib', 'compress-pointers.mjs')).href);
        const pointers = compressPointerBlock(omcRoot, sessionId);
        if (pointers) messages.push(`<session-restore>\n\n${cleanBlock(pointers)}\n\n</session-restore>\n\n---\n`);
      } catch {
        // The pointers are advisory.
      }
    }
    // Opt-in task list (OMC_TASK_LIST=1): after a compaction or a resume the open tasks of this agent go back into the context, once.
    // The session journal's block, when it went in, carries the open tasks too.
    let listLineAdded = /^Open tasks:$/m.test(journalText);
    if (process.env.OMC_TASK_LIST === '1' && (data.source === 'compact' || data.source === 'resume') && sessionId && !listLineAdded) {
      try {
        const lib = await import(pathToFileURL(join(__dirname, 'lib', 'jev-task-list.mjs')).href);
        const key = lib.agentKey({ agent_id: lib.transcriptAgent(data.transcript_path) ?? data.agent_id });
        const line = lib.openTasksLine(lib.readList(sessionId, key, await lib.hookEnv(data)));
        if (line) {
          messages.push(`<session-restore>\n\n${cleanBlock(line)}\n\n</session-restore>\n\n---\n`);
          listLineAdded = true;
        }
      } catch { /* the list line is advisory: session start goes on without it */ }
    }
    // A session imported with `omc session import --next-session` is pointed to once, at startup. The document itself is
    // not put in the context; the marker is removed only after the output that names the document is written. A marker
    // whose pointer cannot be built here is removed at once: it could never be shown from this path.
    let pendingImport = null;
    if (data.source === 'startup' && isTopLevelSession(data)) {
      try {
        const queued = readPendingImport(join(omcRoot, 'imports'));
        const pointer = queued ? importPointer(queued.documentPath) : null;
        if (queued && pointer) {
          pendingImport = { ...queued, pointer };
          messages.push(pointer);
        } else if (queued) {
          clearPendingImport(queued.pendingPath, queued.markerSha256);
        }
      } catch {
        // The pointer is advisory: session start goes on without it.
      }
    }
    const guardMessage = await jevDeliveryGuardAtSessionStart(data);
    if (guardMessage) userMessages.push(cleanBlock(guardMessage));
    const retiredIntent = await jevRetiredIntentAtSessionStart();
    if (retiredIntent) userMessages.push(retiredIntent);
    // Policy drift notice (OMC_POLICY_SESSION_CHECK=1): the configuration differs from the accepted policy state.
    const policyDrift = await policyDriftAtSessionStart(directory);
    if (policyDrift) userMessages.push(policyDrift);

    // A refused remote memory key name is named once per session (see remoteKeyNameNoticeAtSessionStart); a lean worker start shows none.
    const remoteKey = leanStart ? null : remoteKeyNameNoticeAtSessionStart(sessionId);
    if (remoteKey) userMessages.push(remoteKey.notice);

    const retiredPreflight = retiredAgentPreflightNotice();
    if (retiredPreflight) userMessages.push(retiredPreflight);
    // Token spend over an alert limit (OMC_SPEND_ALERT_TOKENS_*). Advisory: a failed read drops only this message.
    try {
      const spendAlert = spendAlertMessage(omcRoot, Date.now());
      if (spendAlert !== null) userMessages.push(spendAlert);
    } catch { /* the spend alert is advisory */ }

    // On-request handoff (on by default; OMC_HANDOFF=0 turns it off): a clear in the same host process injects the handoff file the session recorded.
    // The block is fitted after the other messages, and claimed only once the final context carries it (see below).
    let handoffClaim = null;
    if (data.source === 'clear' && sessionId && process.env.OMC_HANDOFF !== '0') {
      try {
        const { prepareHandoffClaim } = await import(
          pathToFileURL(join(__dirname, 'lib', 'handoff-inject.mjs')).href
        );
        handoffClaim = prepareHandoffClaim(omcRoot, directory, data);
        if (handoffClaim?.notice) userMessages.push(handoffClaim.notice);
      } catch {
        // Handoff is advisory: never break session start on a handoff error.
      }
    }

    // Fire sibling-retrofit warning once per session (lifted off getOmcRoot hot path)
    try {
      const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
      if (pluginRoot) {
        const { findWorkspaceRoot, warnSiblingRetrofit } = await import(
          pathToFileURL(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js')).href
        );
        const anchor = findWorkspaceRoot(directory);
        if (anchor) warnSiblingRetrofit(anchor, sessionId || undefined);
      }
    } catch { /* non-fatal — dist unavailable or no workspace anchor */ }
    const projectMemoryModules = await loadProjectMemoryModules();
    // The project root the memory summary and the hot paths read, resolved once per start: under OMC_MEMORY=1 the root the tools address
    // (memoryProjectRootOf), else the nearest project marker. Null when the location is refused, so no memory is read.
    const projectMemoryRoot = memorySwitch('memory', process.env)
      ? memoryProjectRootOf(directory)
      : (projectMemoryModules?.findProjectRoot?.(directory) ?? null);

    // Issue #3995: single occupancy resolution per session start; assigned in
    // the plugin-root branch below, consumed by the stale-cache GC scan below.
    let occupancyResolution = null;
    writeSessionStartedMarker(omcRoot, directory, sessionId, data.transcript_path);
    // Public boundary rules snapshot (OMC_PUBLIC_BOUNDARY_LOCK=1): the rules this session starts with. A missing snapshot
    // makes the PreToolUse guard refuse sends, so a failure here never blocks the session start.
    if (process.env.OMC_PUBLIC_BOUNDARY_LOCK === '1') {
      try {
        const { snapshotPublicBoundaryRules } = await import(pathToFileURL(join(__dirname, 'lib', 'public-boundary.mjs')).href);
        // A compact or resume start of the same session keeps the snapshot it already has: a rules change does not get in that way.
        const keepExisting = data.source === 'compact' || data.source === 'resume';
        await snapshotPublicBoundaryRules({ directory, sessionId, configPath: join(getClaudeConfigDir(), '.omc-config.json'), keepExisting });
      } catch { /* non-fatal: the guard refuses sends until a snapshot exists */ }
    }
    if (process.env.CLAUDE_PLUGIN_ROOT) {
      // Issue #3995: resolve plugin-cache occupancy ONCE per session start.
      // The win32 batched identity host (the only PowerShell spawn on this
      // path) runs a single time; its identities map feeds the owner publish
      // below and the stale-cache GC scan further down. `includePids` covers
      // the configured owner even before its own record exists.
      occupancyResolution = resolveSessionPluginOccupancy(sessionStartDeadline);
    }
    // Session ownership (OMC_SESSION_OWNERSHIP, default off): this host claims the session. SessionStart never warns or
    // blocks: an older host of a session that moved to the background is still alive at this point.
    try {
      if (ownershipMode(process.env) !== 'off' && sessionId) {
        const hostPid = resolveHostPid(process.env);
        const startIdentity = occupancyResolution
          ? occupancyResolution.identities.get(hostPid) ?? null
          : identity(hostPid, SESSION_OWNER_PROBE_MS);
        claimSession(sessionId, hostPid, startIdentity);
      }
    } catch { /* ownership is advisory: session start goes on */ }
    // Pending AskUserQuestion (OMC_RECOVER=1): a resumed session gets back the question it had open, once. Read after the probe:
    // pendingQuestionBlock removes the saved copy, and the probe can stop the hook before the text reaches the context.
    if (data.source === 'resume' && sessionId) {
      try {
        const { pendingQuestionBlock } = await import(pathToFileURL(join(__dirname, 'lib', 'session-recover.mjs')).href);
        const pendingBlock = pendingQuestionBlock(omcRoot, sessionId);
        if (pendingBlock) messages.splice(pendingQuestionSlot, 0, `<session-restore>\n\n${pendingBlock}\n\n</session-restore>\n\n---\n`);
      } catch {
        // The pending question is advisory: a read error never breaks session start.
      }
    }
    reconcileAbandonedSessionStarts(omcRoot, sessionId);
    reconcileSessionEndJobsInBackground(getRuntimeBaseDir(), directory);
    // The setting of the leftover sweep is written at every top-level start, also when it is off. A file that cannot be written keeps the
    // mode the sweep read last.
    if (isTopLevelSession(data) && process.env.OMC_HOOK_BACKGROUND_CHILD !== '1') {
      try {
        syncAbandonedMode(process.env);
      } catch {
        // The setting file is best-effort: session start goes on.
      }
    }
    // Opt-in tool pruning (OMC_TOOLPRUNE=apply): after the project has been quiet, its unused tools go to permissions.deny.
    if (process.env.OMC_TOOLPRUNE === 'apply') {
      try {
        const lib = await import(pathToFileURL(join(__dirname, 'lib', 'toolprune.mjs')).href);
        const pruneNotice = lib.applyToolPruneAtSessionStart(directory);
        if (pruneNotice) messages.push(pruneNotice);
      } catch { /* pruning is best-effort and must not delay SessionStart */ }
    }

    // Check for version drift between components
    const driftInfo = leanStart ? null : detectVersionDrift();
    if (driftInfo && shouldNotifyDrift(driftInfo)) {
      let driftMsg = `[OMC VERSION DRIFT DETECTED]\n\nPlugin version: ${driftInfo.pluginVersion}\n`;
      for (const d of driftInfo.drift) {
        driftMsg += `${d.component}: ${d.current} (expected ${d.expected})\n`;
      }
      driftMsg += driftInfo.source === 'marketplace'
        ? `\nRun '/plugin marketplace update omc', then '/omc-setup', to sync plugin-managed components.`
        : `\nRun 'omc update' to sync all components.`;

      messages.push(`<session-restore>\n\n${cleanBlock(driftMsg)}\n\n</session-restore>\n\n---\n`);
    }

    // Check npm registry for available updates (with 24h cache). An off-record session makes no registry request.
    const updateNotice = offRecord || leanStart ? null : await runUpdateChecks();
    if (updateNotice) userMessages.push(cleanBlock(updateNotice));

    // Crash journal (opt-in, OMC_CRASH_LOG=1). Loaded only with the switch on; a failure here never drops the SessionStart output.
    if (process.env.OMC_CRASH_LOG === '1') {
      try {
        // One line for the user when a signature has no issue, at most once a day.
        const crashNudge = createRequire(import.meta.url)('./lib/crash-log.cjs').crashNudgeMessage();
        if (crashNudge) userMessages.push(crashNudge);
      } catch { /* best-effort */ }
      try {
        // Sends the unsent crash signatures to the configured Sentry project, in a detached process (no DSN: nothing starts).
        // An off-record session starts no send; the signatures stay for a later session.
        if (!offRecord) {
          const { startCrashRelayInBackground } = await import(pathToFileURL(join(__dirname, 'lib', 'crash-relay.mjs')).href);
          startCrashRelayInBackground();
        }
      } catch { /* best-effort */ }
    }

    // Warn if silentAutoUpdate is enabled but running in plugin mode (#1773)
    if (process.env.CLAUDE_PLUGIN_ROOT) {
      try {
        const omcConfigPath = join(configDir, '.omc-config.json');
        const omcConfig = readJsonFile(omcConfigPath);
        if (omcConfig?.silentAutoUpdate) {
          messages.push(`<session-restore>\n\n[OMC] silentAutoUpdate is enabled in .omc-config.json but has no effect in plugin mode: Claude Code updates the plugin through its marketplace, and silentAutoUpdate applies only to standalone installs.\nTo update, run /plugin marketplace update omc, then /omc-setup\nOr run manually: omc update\n\n</session-restore>\n\n---\n`);
        }
      } catch {}
    }

    // Startup codebase map: built only when the user config file sets startupCodebaseMap. Without that line this start adds nothing.
    // The module is in dist/ (the plugin build). A missing file, key or build adds no map and does not stop the session start.
    // The map is kept aside and added after all other blocks (see codebaseMapBlockFor), so it never displaces them.
    let codebaseMap = null;
    if (!leanStart) {
      try {
        const { stripJsoncComments } = await import(pathToFileURL(join(__dirname, 'lib', 'agent-model-config.mjs')).href);
        const userConfig = JSON.parse(stripJsoncComments(readFileSync(userConfigFile(), 'utf-8')));
        if (userConfig?.startupCodebaseMap) {
          const { buildAgentsOverlay } = await import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'hooks', 'agents-overlay.js')).href);
          const overlay = buildAgentsOverlay(directory);
          if (overlay.message) codebaseMap = overlay.message;
        }
      } catch { /* best-effort: session start goes on without the map */ }
    }

    const retiredNotice = await retiredSettingsNotice(directory);
    if (retiredNotice) userMessages.push(retiredNotice);

    // Check HUD installation. The reminder is shown once per cause: the marker holds the cause it was shown for, and
    // a working HUD clears it, so a later breakage is reported again. It is recorded only after the output carries it.
    const hudCheck = leanStart ? null : await checkHudInstallation();
    const hudReminderMarker = join(configDir, '.omc', 'hud-setup-reminded');
    let hudReminder = null;
    if (hudCheck?.installed) {
      try { rmSync(hudReminderMarker, { force: true }); } catch { /* the next session clears it */ }
    } else if (hudCheck) {
      let remindedFor = null;
      try { remindedFor = readFileSync(hudReminderMarker, 'utf-8'); } catch { /* no reminder shown yet */ }
      if (remindedFor !== hudCheck.reason) {
        hudReminder = `<system-reminder>
[OMC] HUD not configured (${hudCheck.reason}). Run /hud setup then restart Claude Code.
</system-reminder>`;
        messages.push(hudReminder);
      }
    }

    if (shouldEmitModelRoutingOverride(directory)) {
      messages.push(MODEL_ROUTING_OVERRIDE_MESSAGE);
    }
    // Native-first line (OMC_NATIVE_FIRST=1), a top-level session only. It is a message like the others, so the budget cuts it as it cuts them.
    if (nativeFirstOn(process.env) && isTopLevelSession(data)) {
      messages.push(NATIVE_FIRST_MESSAGE);
    }

    // MCP health (opt-in, OMC_MCP_HEALTH=1): the stored `claude mcp list` result, with its check time in the notice.
    // A refresh runs in a detached child when the record is missing, older than an hour, or shows a notice, so a
    // fixed server is re-checked at the next session.
    if (process.env.OMC_MCP_HEALTH === '1') {
      try {
        const health = readMcpHealth(directory, MCP_HEALTH_MAX_AGE_MS);
        let notice = null;
        let required = null;
        try {
          required = readRequiredServers(join(configDir, '.omc-config.json'));
        } catch (error) {
          messages.push(`<system-reminder>\n[OMC] MCP health: cannot read mcp.required from ${error.message} (invalid JSON, or not a list of server names); the MCP notice is not shown.\n</system-reminder>`);
        }
        if (health && required) {
          notice = mcpHealthNotice(health, {
            required,
            toolSearchOff: toolSearchDisabled(process.env),
          });
          if (notice) messages.push(notice);
        }
        const stale = !health || Date.now() - Date.parse(health.checkedAt) >= MCP_HEALTH_REFRESH_INTERVAL_MS;
        if (stale || notice) checkMcpHealthInBackground(directory);
      } catch {
        // The MCP notice is advisory and must never affect hook output.
      }
    }

    // The record is committed only after the output carries the line (see below).
    let commitPresenceLine = () => {};
    // Whole milliseconds: the presence reader passes it on as child process timeouts, which reject fractions.
    const presenceBudgetMs = Math.floor(Math.min(SESSION_START_PRESENCE_BUDGET_MS, SESSION_START_INNER_MS - performance.now() - SESSION_START_OUTPUT_RESERVE_MS));
    const presence = presenceBudgetMs > 0
      ? await presenceHintCheck(join(omcRoot, 'state'), sessionId, true, presenceBudgetMs)
      : { line: '', commit() {} };
    const presenceLine = presence.line;
    commitPresenceLine = presence.commit;
    if (presenceLine) messages.push(presenceLine);

    // Opt-in discipline mode: the gate directive, loaded only when the switch is on (lib/discipline.mjs).
    try {
      const discipline = await import(new URL('./lib/discipline.mjs', import.meta.url));
      if (discipline.disciplineOn()) messages.push(discipline.DISCIPLINE_DIRECTIVE);
    } catch { /* the directive is advisory: a failed load starts the session without it */ }

    // Check for ralph loop state
    // Session-scoped ONLY when session_id exists — no legacy fallback
    let ralphState = null;
    if (sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId)) {
      // Session-scoped ONLY — no legacy fallback
      ralphState = readJsonFile(join(omcRoot, 'state', 'sessions', sessionId, 'ralph-state.json'));
      // Validate session identity
      if (ralphState && ralphState.session_id && ralphState.session_id !== sessionId) {
        ralphState = null;
      }
    } else {
      // No session_id — legacy behavior for backward compat
      ralphState = readJsonFile(join(omcRoot, 'state', 'ralph-state.json'));
      if (!ralphState) {
        ralphState = readJsonFile(join(omcRoot, 'ralph-state.json'));
      }
    }
    if (!leanStart && shouldRestoreModeState(omcRoot, 'ralph', ralphState, sessionId)) {
      messages.push(`<session-restore>

[RALPH LOOP RESTORED]

You have an active ralph-loop session.
Original task: ${cleanHost(ralphState.prompt || 'Task in progress', 500)}
Iteration: ${cleanHost(ralphState.iteration || 1, 20)}/${cleanHost(ralphState.max_iterations || 10, 20)}

Treat this as prior-session context only. Prioritize the user's newest request, and resume the ralph loop only if the user explicitly asks to continue it.

</session-restore>

---
`);
    }

    // Check for incomplete todos (project-local only, not global
    // [$CLAUDE_CONFIG_DIR|~/.claude]/todos/)
    // NOTE: We intentionally do NOT scan the global
    // [$CLAUDE_CONFIG_DIR|~/.claude]/todos/ directory.
    // That directory accumulates todo files from ALL past sessions across all
    // projects, causing phantom task counts in fresh sessions (see issue #354).
    const localTodoPaths = [
      join(omcRoot, 'todos.json'),
      join(directory, '.claude', 'todos.json')
    ];
    let incompleteCount = 0;
    for (const todoFile of localTodoPaths) {
      if (existsSync(todoFile)) {
        try {
          const data = readJsonFile(todoFile);
          const todos = data?.todos || (Array.isArray(data) ? data : []);
          incompleteCount += todos.filter(t => t.status !== 'completed' && t.status !== 'cancelled').length;
        } catch {}
      }
    }

    if (incompleteCount > 0 && !listLineAdded && !leanStart) {
      messages.push(`<session-restore>

[PENDING TASKS DETECTED]

You have ${incompleteCount} incomplete tasks from a previous session.
Treat this as prior-session context only. Prioritize the user's newest request, and resume these tasks only if the user explicitly asks to continue them.

</session-restore>

---
`);
    }

    // Check for notepad Priority Context: the memory's notepad (memoryOmc), else the state root's.
    const notepadBlock = memoryOmc === null ? null : notepadPriorityMessage(join(memoryOmc, 'notepad.md'));
    if (notepadBlock) messages.push(notepadBlock);

    // Open wishes (OMC_WISHLIST=1): a short summary; `omc wish list` shows them all.
    if (process.env.OMC_WISHLIST === '1' && !leanStart) {
      try {
        const wishes = wishSummary(omcRoot);
        if (wishes) {
          const framed = envelopeText ? envelopeText.untrustedEnvelopeAround(wishes, 'transcript-text') : wishes;
          const wishesMessage = `<wishes-context>
${framed}
</wishes-context>`;
          // An untrusted-data envelope is never cut by the budget, as the wiki and auto-memory envelopes are not.
          if (envelopeText) indivisibleMessages.add(wishesMessage);
          messages.push(wishesMessage);
        }
      } catch {
        // an unreadable wish file adds nothing to the context
      }
    }

    // Open questions (OMC_WISHLIST=1): the person reads them as a system message, not the model. A failure adds nothing.
    if (process.env.OMC_WISHLIST === '1' && !leanStart && isTopLevelSession(data) && ['startup', 'resume', 'clear'].includes(data.source)) {
      try {
        const project = sharedProjectDir(directory);
        const askLines = askStartText(await resolveOmcStateRoot(project), project);
        if (askLines) userMessages.push(askLines);
      } catch {
        // unreadable questions add nothing to the start
      }
    }

    // Cleanup old plugin cache versions (keep latest 2, symlink the rest)
    // Instead of deleting old versions, replace them with symlinks to the latest.
    // This prevents "Cannot find module" errors for sessions started before a
    // plugin update whose CLAUDE_PLUGIN_ROOT still points to the old version.
    try {
      const cacheBase = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
      // Issue #3995: reuse the occupancy resolution hoisted above the owner
      // publish (same-process identities map, no second win32 host). The GC
      // still re-scans the registry files for records published after that
      // resolution, and conservatively keeps records whose pid has no
      // precomputed identity.
      const occupancy = readOccupiedPluginRoots(configDir, { identities: occupancyResolution?.identities ?? [] });
      let versions = [];
      // Newest entry that is a real directory. Symlink entries stay in
      // `versions` so they can be re-pointed, but never serve as a link target:
      // a dangling or downgrade symlink as the target would close a cycle.
      let latest = null;
      if (existsSync(cacheBase)) {
        versions = readdirSync(cacheBase)
          .filter(v => /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(v))
          .filter(v => {
            const versionPath = join(cacheBase, v);
            try {
              if (lstatSync(versionPath).isSymbolicLink()) return true;
            } catch {
              return false;
            }
            return readJsonFile(join(versionPath, 'package.json'))?.version === v;
          })
          .sort(semverCompare)
          .reverse();

        latest = versions.find(v => {
          try {
            return !lstatSync(join(cacheBase, v)).isSymbolicLink();
          } catch {
            return false;
          }
        }) ?? null;

        // Every change below (a link repointed, a directory replaced by a link) is held back while the registry cannot say which version another host still reads.
        if (latest && versions.length > 2 && !occupancy.unavailable) {
          const toSymlink = versions.slice(2).filter(v => v !== latest);
          for (const version of toSymlink) {
            try {
              const versionPath = join(cacheBase, version);
              const stat = lstatSync(versionPath);

              const isWin = process.platform === 'win32';
              const symlinkTarget = isWin ? join(cacheBase, latest) : latest;

              if (stat.isSymbolicLink()) {
                // Already a symlink — update only if pointing to wrong target.
                // Use atomic temp-symlink + rename to avoid a window where
                // the path doesn't exist (fixes race in issue #1007).
                const target = readlinkSync(versionPath);
                if (target === latest || target === join(cacheBase, latest)) continue;
                try {
                  const tmpLink = versionPath + '.tmp.' + process.pid;
                  symlinkSync(symlinkTarget, tmpLink, isWin ? 'junction' : undefined);
                  try {
                    renameSync(tmpLink, versionPath);
                  } catch {
                    // rename failed (e.g. cross-device) — fall back to unlink+symlink
                    try { unlinkSync(tmpLink); } catch {}
                    unlinkSync(versionPath);
                    symlinkSync(symlinkTarget, versionPath, isWin ? 'junction' : undefined);
                  }
                } catch (swapErr) {
                  if (swapErr?.code !== 'EEXIST') {
                    // Leave as-is rather than losing it
                  }
                }
              } else if (stat.isDirectory()) {
                if (occupancy.roots.has(pathIdentity(versionPath))) continue;
                // Directory → symlink: cannot be atomic, but run.cjs now
                // handles missing targets gracefully (issue #1007).
                rmSync(versionPath, { recursive: true, force: true });
                try {
                  symlinkSync(symlinkTarget, versionPath, isWin ? 'junction' : undefined);
                } catch (symlinkErr) {
                  // EEXIST: another session raced us — safe to ignore.
                  if (symlinkErr?.code !== 'EEXIST') {
                    // Symlink genuinely failed. Leave the path as-is.
                  }
                }
              }
            } catch {
              // lstatSync / rmSync / unlinkSync failure — leave old directory as-is.
            }
          }
        }
      }

      // Guard against CLAUDE_PLUGIN_ROOT pointing to a stale/deleted version.
      // When an old version directory is removed during upgrade but a running
      // session still has the old CLAUDE_PLUGIN_ROOT in its environment, the
      // directory won't exist. Create a symlink so subsequent hook invocations
      // via run.cjs resolve correctly.
      const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT?.replace(/[\/\\]+$/, ''); // strip trailing separators
      if (pluginRoot && !existsSync(pluginRoot)) {
        const pluginRootVersion = basename(pluginRoot);
        if (/^\d+\.\d+\.\d+/.test(pluginRootVersion) && latest) {
          const stalePath = pluginRoot;
          const isWin = process.platform === 'win32';
          // Always use absolute path to avoid symlink target resolution issues
          // when stalePath is not under cacheBase (e.g., after config-dir move)
          const symlinkTarget = join(cacheBase, latest);
          try {
            // Atomic: create temp symlink then rename over stale path
            const tmpLink = stalePath + '.tmp.' + process.pid;
            // Ensure parent dir exists (stalePath may reference a deleted config tree)
            const parentDir = dirname(stalePath);
            if (!existsSync(parentDir)) {
              try { mkdirSync(parentDir, { recursive: true }); } catch {}
            }
            symlinkSync(symlinkTarget, tmpLink, isWin ? 'junction' : undefined);
            try {
              renameSync(tmpLink, stalePath);
            } catch {
              try { unlinkSync(tmpLink); } catch {}
              // Remove any pre-existing dangling symlink/junction at stalePath
              // before recreating, otherwise symlinkSync throws EEXIST
              try { unlinkSync(stalePath); } catch {}
              symlinkSync(symlinkTarget, stalePath, isWin ? 'junction' : undefined);
            }
          } catch {}
        }
      }
    } catch {}

    // Send session-start notification from an isolated detached process.
    let daemonRestartClaim = null;
    // Notification transports/custom integrations must never write into this
    // foreground hook's stdout JSON protocol or stderr CI checks.
    try {
      const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
      // An off-record session sends no notification and starts no reply listener.
      if (pluginRoot && !offRecord) {
        dispatchSessionStartNotificationInBackground(pluginRoot, {
          sessionId,
          projectPath: directory,
          timestamp: new Date().toISOString(),
        });

        // Background daemons (off unless OMC_DAEMON_HANDOFF=1): this plugin's code is announced for the daemons to move to, and
        // the notes about daemons still on older code are shown. Without the switch the module is not imported and nothing is written.
        if (process.env.OMC_DAEMON_HANDOFF === '1') {
          const daemonCode = await import(pathToFileURL(join(pluginRoot, 'dist', 'lib', 'daemon-code.js')).href).catch(() => null);
          if (daemonCode !== null) {
            try {
              if (daemonCode.codeSource(pluginRoot).startsWith('plugin:')) daemonCode.announceDaemonCode(pluginRoot);
            } catch {
              // The announcement is advisory: never break session start on it.
            }
            // A lean worker start shows no notes.
            if (!leanStart) {
              try {
                daemonRestartClaim = daemonRestartNotes(daemonCode.unversionedDaemons());
                if (daemonRestartClaim) userMessages.push(...daemonRestartClaim.notes);
              } catch {
                // The notes are advisory: never break session start on them.
              }
            }
          }
        }

        // Start reply listener daemon if notification reply config is available
        try {
          const { startReplyListener, buildDaemonConfig } = await import(pathToFileURL(join(pluginRoot, 'dist', 'notifications', 'reply-listener.js')).href);
          const replyConfig = await buildDaemonConfig();
          // A service that runs the reply listener owns it: the hook does not start a second one while the service is alive or between its children.
          if (replyConfig && !(await replyListenerServiceOwned(pluginRoot))) {
            // A configured reply needs a visible reason when the listener does not start (no tmux or Herdr, the process could not be created).
            let startFailure = null;
            try {
              const started = startReplyListener(replyConfig);
              if (started?.success === false) startFailure = [started.message, started.error].filter(Boolean).join(': ');
              // With OMC_DAEMON_HANDOFF=1, a listener that runs as the code from before the update (its state records no version) is
              // replaced once. The replacement runs detached, and the hook does not wait for it.
              if (process.env.OMC_DAEMON_HANDOFF === '1' && started?.state?.isRunning && !started.state.version) {
                replaceUnversionedListenerInBackground(pluginRoot);
              }
            } catch (err) {
              startFailure = err instanceof Error ? err.message : String(err);
            }
            if (startFailure !== null) {
              const { redactTokens } = await import(pathToFileURL(join(pluginRoot, 'dist', 'notifications', 'redact.js')).href);
              const reason = redactTokens(String(startFailure || 'unknown error')).slice(0, 200).replace(/\.+$/, '');
              userMessages.push(`Chat replies are not being received: ${reason}. Run /oh-my-claudecode:configure-notifications for help.`);
            }
          }
        } catch {
          // Reply listener not available or not configured, skip silently
        }
      }
    } catch {
      // Notification module not available, skip silently
    }

    let additionalContext = '';
    if (pendingRestore && pendingRestoreMessage) {
      additionalContext = buildSessionStartAdditionalContext(messages, isStable);
      if (additionalContext.includes(pendingRestoreMessage)) {
        let markerStatus = null;
        const waitCell = new Int32Array(new SharedArrayBuffer(4));
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const status = pendingRestore.claimPreCompactCheckpointRestore(
            omcRoot,
            sessionId,
            pendingRestore.path,
            pendingRestore.created_at,
            pendingRestore.mtime_ms,
            pendingRestore.checkpoint_sha256,
          );
          if (status === 'written') {
            markerStatus = status;
            break;
          }
          if (status !== 'contended') break;
          Atomics.wait(waitCell, 0, 0, 10);
          const refreshed = pendingRestore.preparePreCompactCheckpointRestore(omcRoot, sessionId, contextText ?? undefined);
          if (!refreshed) break;
          const refreshedMessage = `<session-restore>\n\n${cleanBlock(refreshed.text)}\n\n</session-restore>\n\n---\n`;
          const refreshedMessages = messages.map((message) => (
            message === pendingRestoreMessage ? refreshedMessage : message
          ));
          const refreshedContext = buildSessionStartAdditionalContext(refreshedMessages, isStable);
          if (!refreshedContext.includes(refreshedMessage)) break;
          pendingRestore = {
            ...refreshed,
            preparePreCompactCheckpointRestore: pendingRestore.preparePreCompactCheckpointRestore,
            claimPreCompactCheckpointRestore: pendingRestore.claimPreCompactCheckpointRestore,
          };
          pendingRestoreMessage = refreshedMessage;
          messages = refreshedMessages;
          additionalContext = refreshedContext;
        }
        if (!markerStatus) {
          messages = messages.filter((message) => message !== pendingRestoreMessage);
          additionalContext = buildSessionStartAdditionalContext(messages, isStable);
        }
      } else {
        // The complete restore sentinel did not fit the aggregate budget;
        // do not commit a replay marker for context that was not delivered.
        messages = messages.filter((message) => message !== pendingRestoreMessage);
        additionalContext = buildSessionStartAdditionalContext(messages, isStable);
      }
    } else if (messages.length > 0) {
      additionalContext = buildSessionStartAdditionalContext(messages, isStable);
    }

    // The handoff block is fitted before the advisories, so the advisories never take its place.
    const handoffDelivered = handoffClaim?.block
      ? fitStartBlocks(messages, [handoffClaim.block], resolveSessionStartContextBudget())
      : [];
    if (handoffDelivered.length > 0) {
      messages = [...messages, ...handoffDelivered];
      additionalContext = buildSessionStartAdditionalContext(messages, isStable);
    }

    // Plan reminder (on by default; OMC_PLAN_REMINDER=0 turns it off, scripts/lib/plan-reminder.mjs): on startup and clear, the
    // project's latest open plan is fitted after the handoff block and before the advisories. It is claimed once the final context carries it.
    let planClaim = null;
    if ((data.source === 'startup' || data.source === 'clear') && sessionId && process.env.OMC_PLAN_REMINDER !== '0') {
      try {
        const { preparePlanReminder } = await import(pathToFileURL(join(__dirname, 'lib', 'plan-reminder.mjs')).href);
        planClaim = preparePlanReminder({ directory, omcRoot, data, env: process.env });
      } catch {
        // The plan reminder is advisory: never break session start on a plan error.
      }
    }
    const planDelivered = planClaim ? fitStartBlocks(messages, [planClaim], resolveSessionStartContextBudget()) : [];
    if (planDelivered.length > 0) {
      messages = [...messages, ...planDelivered];
      additionalContext = buildSessionStartAdditionalContext(messages, isStable);
    }

    // Branch note (opt-in OMC_HANDOFF=1, scripts/lib/branch-note.mjs): the last turn of this branch. It is offered only when neither the
    // plan nor the handoff block is in the context, so one next step is never shown twice. Claimed once the final context carries it.
    // The plan block mutes the note only in its full form; a short plan block leaves the note to the start. Only a top-level session gets it.
    const planFullDelivered = planClaim !== null && planClaim.full !== null && planDelivered.includes(planClaim.full);
    let noteClaim = null;
    if (handoffDelivered.length === 0 && !planFullDelivered && isTopLevelSession(data) && (data.source === 'startup' || data.source === 'clear') && sessionId && process.env.OMC_HANDOFF === '1') {
      try {
        const { prepareBranchNote } = await import(pathToFileURL(join(__dirname, 'lib', 'branch-note.mjs')).href);
        noteClaim = prepareBranchNote({ directory, omcRoot, data, env: process.env });
      } catch {
        // The branch note is advisory: never break session start on a note error.
      }
    }
    const noteDelivered = noteClaim ? fitStartBlocks(messages, [noteClaim], resolveSessionStartContextBudget()) : [];
    if (noteDelivered.length > 0) {
      messages = [...messages, ...noteDelivered];
      additionalContext = buildSessionStartAdditionalContext(messages, isStable);
    }

    // model-overlay: the block for the session model is fitted after the handoff block and committed with the other
    // blocks, once the final context carries it (see below). The session model record is written also for the task-list
    // start notice (OMC_TASK_LIST_EAGER=native), which has no block.
    let overlayBlock = null;
    const overlaySessionDir = sessionDirFor(omcRoot, sessionId);
    if (recordsSessionModel() && overlaySessionDir) {
      const overlayStateDir = join(omcRoot, 'state');
      const overlayModel = resolveStartModel(data, overlayStateDir, getSessionModelId());
      if (typeof data.model === 'string' && data.model.trim()) {
        writeHostModel(overlayStateDir, resolveSessionOwnerPid(), data.model.trim());
      }
      if (overlayModel) writeSessionModel(overlaySessionDir, overlayModel);
      overlayBlock = isModelOverlayEnabled() && overlayModel
        ? prepareOverlay({ sessionDir: overlaySessionDir, source: data.source, model: overlayModel, role: 'main' })
        : null;
    }
    const overlayDelivered = overlayBlock ? fitStartBlocks(messages, [overlayBlock], resolveSessionStartContextBudget()) : [];
    if (overlayDelivered.length > 0) {
      messages = [...messages, ...overlayDelivered];
      additionalContext = buildSessionStartAdditionalContext(messages, isStable);
    }
    // end model-overlay

    // Advisories absorbed from the standalone SessionStart hooks (see workspaceAdvisoryMessages). They run after the
    // restore is claimed, so a slow advisory cannot delay the publisher work. Their text is kept only when the whole
    // context, restore included, still fits, so a slow or failing step drops only its own text.
    // The batch collect runs beside the advisories and reports to the user (systemMessage), not to the model context.
    const batchLine = batchCollectMessage(directory);
    const { advisories: workspaceAdvisories, memory: memoryContext, tree, autoMemory, quota, repoMap, refreshOffNotice } = await workspaceAdvisoryMessages({ directory, omcRoot, memoryOmc, data, sessionId, projectMemoryModules, projectMemoryRoot, autoStore, deadline: sessionStartDeadline });
    if (refreshOffNotice) userMessages.push(cleanBlock(refreshOffNotice));
    const advisories = [...workspaceAdvisories, await whatsNewNoticeMessage()].filter(Boolean);
    const batchNotice = await batchLine;
    if (batchNotice) userMessages.push(boundMessages(batchNotice.line));
    if (advisories.length > 0) {
      // The blocks fitted before the advisories (restore, handoff, plan, branch note) stay whole with them. When the advisories push one of
      // them out, the auto memory advisory (the largest) is dropped first, then the memory pages are cut to the whole pages that fit (or dropped), then the pages with the working notes, then
      // both with the auto memory advisory. The waiting line is kept by these steps; all advisories are dropped only when no such set fits.
      // A candidate must also keep each memory pages section whole that it carries, so a section the budget cuts is never shown partly.
      const fittedBlocks = [pendingRestoreMessage, ...handoffDelivered, ...planDelivered, ...noteDelivered].filter((block) => block && messages.includes(block));
      const fittingWith = (texts) => {
        const candidate = [...messages, ...texts];
        const candidateContext = buildSessionStartAdditionalContext(candidate, isStable);
        const required = [...fittedBlocks, ...texts.filter((text) => memoryPagesMessages.has(text))];
        return required.every((block) => candidateContext.includes(block)) ? { messages: candidate, additionalContext: candidateContext } : null;
      };
      const withoutAuto = (texts) => texts.filter((advisory) => advisory !== autoMemory);
      const withoutPages = (texts) => texts.filter((advisory) => advisory !== memoryContext.pages);
      const withoutMemoryPages = (texts) => texts.filter((advisory) => advisory !== memoryContext.pages && advisory !== memoryContext.working);
      // The memory pages cut to the most whole pages that a candidate keeps with the blocks; when no page fits, the pages are left out.
      const fittingWithPagesCut = (texts) => fitMemoryPages(memoryContext, (pagesMessage) => fittingWith(texts.map((text) => (text === memoryContext.pages ? pagesMessage : text)))) ?? fittingWith(withoutPages(texts));
      const kept = fittingWith(advisories) ?? fittingWith(withoutAuto(advisories)) ?? fittingWithPagesCut(advisories) ?? fittingWithPagesCut(withoutAuto(advisories)) ?? fittingWith(withoutMemoryPages(advisories)) ?? fittingWith(withoutMemoryPages(withoutAuto(advisories)));
      if (kept) {
        messages = kept.messages;
        additionalContext = kept.additionalContext;
      }
    }

    // Teams with mail or finished results (OMC_TEAM_MAIL_REMINDERS): fitted before the media notice. It is marked shown below only when
    // the final context carries it, so a block cut by the budget repeats at the next start.
    const teamMailBlock = await teamMailStart(directory, data);
    const teamMailDelivered = teamMailBlock ? fitStartBlocks(messages, [teamMailBlock], resolveSessionStartContextBudget()) : [];
    if (teamMailDelivered.length > 0) {
      messages = [...messages, ...teamMailDelivered];
      additionalContext = buildSessionStartAdditionalContext(messages, isStable);
    }

    // Finished media jobs (OMC_ENABLE_TOOLS=media): a child step reads the notice. Its jobs are marked delivered below only once the
    // notice is in the final context; otherwise the next start reports them again. Without the media group nothing is forked.
    const mediaBlock = isTopLevelSession(data) ? await mediaStartBlock(omcRoot) : null;
    const mediaDelivered = mediaBlock ? fitStartBlocks(messages, [mediaBlock], resolveSessionStartContextBudget()) : [];
    if (mediaDelivered.length > 0) {
      messages = [...messages, ...mediaDelivered];
      additionalContext = buildSessionStartAdditionalContext(messages);
    }

    // Project registers (opt-in OMC_PROJECT_REGISTERS=1): the design revisions of this branch and the open-issue counts.
    // The block is read in a child step with its own budget, so a slow git call or a large designs folder cannot hold up
    // this hook. It is fitted after the advisories and before the workspace layout block, so it never displaces the restore
    // or an advisory that fits, and the layout block stays the lowest-priority start block.
    const registersBlock = process.env.OMC_PROJECT_REGISTERS === '1'
      ? await settledStep(runAbsorbedStep('registers', { omcRoot, directory }))
      : null;
    const registersDelivered = registersBlock
      ? fitStartBlocks(messages, [registersBlock], resolveSessionStartContextBudget())
      : [];
    if (registersDelivered.length > 0) {
      messages = [...messages, ...registersDelivered];
      additionalContext = buildSessionStartAdditionalContext(messages, isStable);
    }

    // The map is cut to the room the context has left, at a whole line, and is kept only when a definition fits.
    const repoMapRoom = resolveSessionStartContextBudget(true) - (messages.length > 0 ? messages.join('\n').length + 1 : 0);
    const repoMapCut = repoMap
      ? (await import('./lib/repo-map-start.mjs')).cutRepoMapBlock(repoMap.full, repoMapRoom)
      : null;
    const repoMapDelivered = repoMapCut
      ? fitStartBlocks(messages, [{ full: repoMapCut, short: null }], resolveSessionStartContextBudget(true))
      : [];
    if (repoMapDelivered.length > 0) {
      messages = [...messages, ...repoMapDelivered];
      additionalContext = buildSessionStartAdditionalContext(messages);
    }

    // The workspace layout block is the lowest-priority start block: it is kept only whole (full or short form) and only when
    // the final context, advisories included, still fits. It carries no claim, so there is nothing to commit.
    const treeDelivered = tree ? fitStartBlocks(messages, [tree], sessionStartBudgetFor(messages)) : [];
    if (treeDelivered.length > 0) {
      messages = [...messages, ...treeDelivered];
    }

    // PR watch events and the oldest rule message pending for this directory and session (a session that restarts after a PR changed
    // hears about it here). They are only peeked (prWatchPeek checks ownsWatchEvents: only the user's own session gets them). Each
    // block is kept whole or left out on its own, so the ids confirmed below are exactly those of the blocks in the context.
    const prWatchBlocks = await prWatchPeek(data);
    for (const block of prWatchBlocks) {
      indivisibleMessages.add(block.text);
      messages = [...messages, block.text];
    }

    // Onboarding checklist (opt-in OMC_ONBOARDING=1): startup of a top-level session only, fitted last so it never displaces a block
    // above it. It takes no priorityOrder pattern. It has no short form, so the whole checklist is shown or none of it. A failure to
    // write its files leaves session start unchanged.
    if (data.source === 'startup' && isTopLevelSession(data)) {
      let onboarding = null;
      try {
        onboarding = loadOnboardingBlock(getOmcConfigDir());
      } catch {
        // Silently ignore onboarding file errors
      }
      const onboardingDelivered = onboarding
        ? fitStartBlocks(messages, [{ id: 'onboarding', full: onboarding, short: null }], sessionStartBudgetFor(messages))
        : [];
      messages = [...messages, ...onboardingDelivered];
    }

    // The startup codebase map is the last block: it takes only the room the blocks above have left, and it is left out when none is left.
    const codebaseMapBlock = codebaseMap ? codebaseMapBlockFor(codebaseMap, messages) : null;
    if (codebaseMapBlock) messages = [...messages, codebaseMapBlock];

    // The printed context and the fingerprint come from one selection, so the fingerprint records the order that was printed.
    const finalSections = selectSessionStartSections(messages, isStable);
    additionalContext = finalSections.join('\n');
    const prWatchShownIds = prWatchBlocks.filter((block) => additionalContext.includes(block.text)).flatMap((block) => block.ids);
    // The quota packet is recorded as sent only when the final context carries it: a packet cut by the start budget goes out again.
    if (quota && additionalContext.includes(quota.text)) quota.commit();

    // Claim only what the final context carries (after the context is built, as the restore claim is).
    if (handoffDelivered.length > 0) {
      commitDeliveredStartBlocks([handoffClaim.block], handoffDelivered, additionalContext);
    }
    if (planDelivered.length > 0) {
      commitDeliveredStartBlocks([planClaim], planDelivered, additionalContext);
    }
    // The note is marked shown only when its whole block is in the final context; otherwise the next start offers it.
    if (noteDelivered.length > 0 && additionalContext.includes(noteClaim.full)) {
      noteClaim.commit();
    }
    if (overlayDelivered.length > 0) {
      commitDeliveredStartBlocks([overlayBlock], overlayDelivered, additionalContext);
    }
    if (teamMailDelivered.length > 0) {
      commitDeliveredStartBlocks([teamMailBlock], teamMailDelivered, additionalContext);
    }
    if (mediaDelivered.length > 0) {
      commitDeliveredStartBlocks([mediaBlock], mediaDelivered, additionalContext);
    }
    // The audit pointer is consumed only when its complete block is still present in the final context.
    if (auditBlock && additionalContext.includes(auditBlock.block)) {
      try { auditBlock.commit(); } catch { /* the pointer repeats next start if it cannot be marked consumed */ }
    }

    // Leftovers of earlier sessions (OMC_ABANDONED_CLEANUP=report or stop), for the top-level session only. They are taken, and the sweep
    // started, once the final context is built: a busy or stopped team that the full team-mail block names is passed over, and the sweep
    // does not change an entry before it is shown. A missing build or an error adds no message. The notices go first in userMessages, so a
    // cut of the joined messages keeps them.
    if (
      (process.env.OMC_ABANDONED_CLEANUP === 'report' || process.env.OMC_ABANDONED_CLEANUP === 'stop')
      && isTopLevelSession(data)
      && process.env.OMC_HOOK_BACKGROUND_CHILD !== '1'
    ) {
      try {
        const { takeAbandonedNotices } = await import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'features', 'abandoned', 'notice.js')).href);
        const mailShown = teamMailBlock && additionalContext.includes(teamMailBlock.full)
          ? { teams: teamMailBlock.teams, omcRoot, resolveRoot: resolveOmcStateRoot }
          : undefined;
        const notices = await takeAbandonedNotices(Date.now(), { shownMail: mailShown });
        userMessages.unshift(...notices.map((line) => cleanBlock(line)));
      } catch {
        // The notices are advisory: never break session start on them.
      }
      sweepAbandonedInBackground(getRuntimeBaseDir());
    }

    recordStartFingerprintSafely(omcRoot, sessionId, data.source || null, finalSections);
    await prWatchConfirm(prWatchShownIds);

    if (messages.length > 0 || userMessages.length > 0) {
      const output = {
        continue: true,
      };
      if (userMessages.length > 0) {
        output.systemMessage = boundMessages(userMessages.join('\n'));
      }
      if (messages.length > 0) {
        output.hookSpecificOutput = {
          hookEventName: 'SessionStart',
          additionalContext,
        };
      }
      console.log(JSON.stringify(output));
      // The mark is claimed only now, with the output that carries the notice.
      if (remoteKey && output.systemMessage?.includes(remoteKey.notice) === true) remoteKey.commit();
      if (presenceLine && additionalContext.includes(presenceLine)) commitPresenceLine();
      if (pendingImport && additionalContext.includes(pendingImport.pointer)) clearPendingImport(pendingImport.pendingPath, pendingImport.markerSha256);
      if (hudReminder && additionalContext.includes(hudReminder)) {
        try {
          mkdirSync(dirname(hudReminderMarker), { recursive: true });
          writeFileSync(hudReminderMarker, hudCheck.reason);
        } catch { /* the reminder repeats next session */ }
      }
      if (daemonRestartClaim && daemonRestartClaim.notes.every((note) => output.systemMessage?.includes(note) === true)) {
        try { daemonRestartClaim.commit(); } catch { /* the notes repeat next start if the mark cannot be written */ }
      }
      // Last: the ack confirms the batch notice only after every marker above is written.
      if (batchNotice) await batchNotice.deliver(output.systemMessage?.includes(batchNotice.line) === true);
    } else {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    }
    // The pages of the memory context count as shown only after the output is written, and only the pages whose line it carries.
    commitMemoryStart(memoryContext, additionalContext);
    // Last, after the output: the context is already written, so a timeout here loses none of it. The probe leaves a reserve for the write.
    await recordMcpListAtStart(directory, sessionId, data.source, sessionStartDeadline, occupancyResolution);
  } catch (error) {
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
  }
}

if (process.argv.includes(REFRESH_UPDATE_CACHE_FLAG)) {
  refreshUpdateCacheAndExit();
} else if (process.argv[2] === DEFERRED_TOOL_FAILURE_CLEANUP_FLAG) {
  const omcRoot = process.argv[3];
  if (!omcRoot) {
    process.exit(0);
  }
  signalTestDeferredToolFailureCleanupReady();
  const requestedWaitMs = Number(process.argv[4]);
  const waitMs = Number.isFinite(requestedWaitMs) && requestedWaitMs > 0
    ? Math.min(requestedWaitMs, POST_TOOL_FAILURE_DEFERRED_WAIT_MS)
    : POST_TOOL_FAILURE_DEFERRED_WAIT_MS;
  purgeLegacyToolFailureState(omcRoot, waitMs)
    .catch(() => {})
    .finally(() => process.exit(0));
} else if (process.argv[2] === SEMANTIC_INDEX_BUILD_FLAG) {
  // The detached semantic index build stops at the deadline of build-lock.ts. The files it finished are kept, so the next session goes on.
  // Literal dist paths, checked by scripts/plugin-shipping-surface.mjs.
  Promise.all([
    import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'features', 'semantic-index', 'build-lock.js')).href),
    import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'features', 'semantic-index', 'background.js')).href),
  ])
    .then(([{ SEMANTIC_INDEX_BUILD_DEADLINE_MS }, { runBackgroundBuild }]) => {
      const deadline = setTimeout(() => process.exit(0), SEMANTIC_INDEX_BUILD_DEADLINE_MS);
      deadline.unref();
      return runBackgroundBuild(process.argv[3]);
    })
    .catch(() => {})
    .finally(() => process.exit(0));
} else if (process.argv[2] === REFRESH_MCP_HEALTH_FLAG) {
  refreshMcpHealthAndExit(process.argv[3]);
} else if (process.argv[2] === STABILIZE_TOOL_FAILURE_CLEANUP_FLAG) {
  const omcRoot = process.argv[3];
  if (!omcRoot) {
    process.exit(0);
  }
  const requestedWindow = Number(process.argv[4]);
  const stabilizationMs = Number.isFinite(requestedWindow) && requestedWindow > 0
    ? Math.min(requestedWindow, TOOL_FAILURE_CLEANUP_STABILIZATION_MS)
    : TOOL_FAILURE_CLEANUP_STABILIZATION_MS;
  stabilizeLegacyToolFailureState(omcRoot, stabilizationMs, toolFailureCleanupMaxLifetimeMs(stabilizationMs, Number(process.argv[5])))
    .catch(() => {})
    .finally(() => process.exit(0));
} else if (process.argv[2] === MEMORY_REFRESH_FLAG) {
  // The detached memory index refresh of requestMemoryRefresh. The bridge loads here, not at the session start.
  runMemoryRefresh({ directory: process.argv[3], lockPath: process.argv[4], bridge: loadRecallBridge() })
    .catch(() => {})
    .finally(() => process.exit(0));
} else if (process.argv[2] === SKILL_CURATOR_FLAG) {
  runSkillCuratorAndExit();
} else {
  main().finally(exitIfHandoverAbandoned);
}
