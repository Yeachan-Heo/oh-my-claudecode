#!/usr/bin/env node
/**
 * OMC HUD - Main Entry Point
 *
 * Statusline command that visualizes oh-my-claudecode state.
 * Receives stdin JSON from Claude Code and outputs formatted statusline.
 */

import { hardenWindowsExeSearch } from "../utils/windows-search.js";
import {
  readStdin,
  writeStdinCache,
  readStdinCache,
  getContextPercent,
  getModelId,
  getEffortLevel,
  getModelName,
  getRateLimitsFromStdin,
  stabilizeContextPercent,
} from "./stdin.js";
import { parseTranscript } from "./transcript.js";
import { lockPathFor, withFileLockSync } from "../lib/file-lock.js";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";
import { statSync as statSpawnStamp } from "fs";
import { isProcessAlive } from "../platform/index.js";
import { hudTodos } from "../lib/task-list-read.js";
import {
  readHudState,
  readHudConfig,
  readHudConfigWithSettings,
  getRunningTasks,
  writeHudState,
  initializeHUDState,
} from "./state.js";
import {
  readRalphStateForHud,
  readPrdStateForHud,
  readAutopilotStateForHud,
  readJevStateForHud,
} from "./omc-state.js";
import { getUsage, getSubscriptionInfo } from "./usage-api.js";
import { accountPoolView, accountsStateDir, noticeCommandOf } from "./accounts-pool.js";
import { executeCustomProvider } from "./custom-rate-provider.js";
import { isHudDebugOn } from "./debug.js";
import { alignHudOutput, render } from "./render.js";
import { resolveCostForecastSettings, updateCostForecast } from "./cost-forecast.js";
import { detectApiKeySource } from "./elements/api-key-source.js";
import { readCheckQueueWait } from "./elements/check-queue.js";
import { refreshMissionBoardState } from "./mission-board.js";
import { sanitizeOutput } from "./sanitize.js";
import { estimatePayloadFromTranscriptPath } from "./payload-estimate.js";
import type {
  HudRenderContext,
  RateLimits,
  SessionHealth,
  SessionSummaryState,
  UsageResult,
} from "./types.js";
import { getRuntimePackageVersion } from "../lib/version.js";
import { compareVersions } from "../features/auto-update.js";
import { isAgentCliUpdateCheckEnabled, resolveOmcUpdateState } from "./elements/update-hint.js";
import { readAgentCliUpdateState } from "../features/agent-cli-updates/state.js";
import { OMC_HUD_UNBUILT_VERSION_ENV } from "../lib/env-vars.js";
import {
  resolveSessionStatePaths,
  resolveToWorktreeRoot,
  resolveTranscriptPath,
  withWorktreePathRenderScope,
} from "../lib/worktree-paths.js";
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { access, readFile } from "fs/promises";
import { join, basename, dirname } from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { getOmcRoot } from "../lib/worktree-paths.js";
import { offRecordMarkedSync } from "../../scripts/lib/off-record-gate.mjs";
import { claimAttentionRefresh, readAttentionForHud } from "../features/attention/index.js";
import { getClaudeConfigDir, getUpdateCheckCachePath } from "../utils/config-dir.js";

hardenWindowsExeSearch();

/**
 * Extract session ID (UUID) from a transcript path.
 */
function extractSessionIdFromPath(transcriptPath: string): string | null {
  if (!transcriptPath) return null;
  const match = transcriptPath.match(/([0-9a-f-]{36})(?:\.jsonl)?$/i);
  return match ? match[1] : null;
}

/**
 * Checkpoint of the transcript call counts, session scoped when the session is
 * known. Without a usable path the counts are rebuilt on every render.
 */
function getCallCountStatePath(
  cwd: string,
  sessionId: string | null,
): string | undefined {
  try {
    return resolveSessionStatePaths(
      "hud-call-counts",
      sessionId ?? undefined,
      cwd,
      { fileName: "hud-call-counts.json" },
    ).effectiveWrite;
  } catch {
    return undefined;
  }
}

// The two sources round reset times differently (e.g. 17:59:59.924Z vs 18:00:00Z).
const SAME_WINDOW_TOLERANCE_MS = 60 * 1000;

/**
 * Stdin rate limits only move when this session makes a request, so usage from
 * other sessions or background agents leaves them stale. Usage within a window
 * never decreases, so when both sources describe the same window the higher
 * percentage is the fresher one.
 */
function pickFresherPercent(
  stdinPercent: number | undefined,
  stdinResetsAt: Date | null | undefined,
  apiPercent: number | undefined,
  apiResetsAt: Date | null | undefined,
): number | undefined {
  if (stdinPercent == null || apiPercent == null || !stdinResetsAt || !apiResetsAt) {
    return stdinPercent;
  }
  const isSameWindow =
    Math.abs(stdinResetsAt.getTime() - apiResetsAt.getTime()) <= SAME_WINDOW_TOLERANCE_MS;
  return isSameWindow ? Math.max(stdinPercent, apiPercent) : stdinPercent;
}

function mergeStdinRateLimits(
  stdinRateLimits: RateLimits | null,
  usageResult: UsageResult | null,
): UsageResult | null {
  if (!stdinRateLimits) {
    return usageResult;
  }

  const apiRateLimits = usageResult?.rateLimits ?? {};
  const merged: RateLimits = { ...apiRateLimits, ...stdinRateLimits };
  if (stdinRateLimits.fiveHourPercent != null) {
    merged.fiveHourPercent = pickFresherPercent(
      stdinRateLimits.fiveHourPercent,
      stdinRateLimits.fiveHourResetsAt,
      apiRateLimits.fiveHourPercent,
      apiRateLimits.fiveHourResetsAt,
    );
  }
  if (stdinRateLimits.weeklyPercent != null) {
    merged.weeklyPercent = pickFresherPercent(
      stdinRateLimits.weeklyPercent,
      stdinRateLimits.weeklyResetsAt,
      apiRateLimits.weeklyPercent,
      apiRateLimits.weeklyResetsAt,
    );
  }

  return {
    ...(usageResult ?? {}),
    rateLimits: merged,
  };
}

/**
 * Read cached session summary from state directory.
 */
function readSessionSummary(
  stateDir: string,
  sessionId: string,
): SessionSummaryState | null {
  const statePath = join(stateDir, `session-summary-${sessionId}.json`);
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, "utf-8"));
  } catch {
    return null;
  }
}

/** Throttle window for the session summary. Shared by every HUD process through the state dir. */
const SESSION_SUMMARY_SPAWN_WINDOW_MS = 120_000;

/** A live child PID blocks a new spawn only this long after the stamp was written; a longer run is not waited on. */
const SESSION_SUMMARY_PID_MAX_MS = 15 * 60_000;

function sessionSummarySpawnStamp(stateDir: string, sessionId: string): string {
  return join(stateDir, `session-summary-spawn-${sessionId}.json`);
}

/**
 * Reads the spawn stamp. A stamp that exists but cannot be parsed (a write cut short) counts as a claim made at its
 * mtime, so a concurrent HUD process does not spawn a second child while the stamp is inside the window.
 */
function readSessionSummarySpawnStamp(stamp: string): { at: number; pid: number } | null {
  try {
    const raw = readFileSync(stamp, "utf-8");
    try {
      const parsed = JSON.parse(raw) as { at?: unknown; pid?: unknown };
      if (typeof parsed.at === "number" && typeof parsed.pid === "number") {
        return { at: parsed.at, pid: parsed.pid };
      }
    } catch {
      // Unparseable: fall through to the mtime below.
    }
    return { at: statSpawnStamp(stamp).mtimeMs, pid: 0 };
  } catch {
    return null;
  }
}

/**
 * Claims the session-summary spawn under the file lock, so two HUD processes cannot both spawn it.
 * Refused while the last spawn of this session is inside the window, or while its child is still alive and the stamp
 * is younger than SESSION_SUMMARY_PID_MAX_MS. Each session has its own stamp, so two sessions in one repo do not block each other.
 * @internal Exported for tests.
 */
export function claimSessionSummarySpawn(stateDir: string, sessionId: string): boolean {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const stamp = sessionSummarySpawnStamp(stateDir, sessionId);
    return withFileLockSync(
      lockPathFor(stamp),
      () => {
        const prev = readSessionSummarySpawnStamp(stamp);
        const pidBlocks = prev !== null && prev.pid > 0 && Date.now() - prev.at < SESSION_SUMMARY_PID_MAX_MS && isProcessAlive(prev.pid);
        if (prev && (Date.now() - prev.at < SESSION_SUMMARY_SPAWN_WINDOW_MS || pidBlocks)) {
          return false;
        }
        atomicWriteJsonSync(stamp, { at: Date.now(), pid: 0 });
        return true;
      },
      { timeoutMs: 1000 },
    );
  } catch {
    return false;
  }
}

/** Records the spawned child's PID in the stamp, so a later HUD process sees that the summary is still running. */
function recordSessionSummaryPid(stateDir: string, sessionId: string, pid: number | undefined): void {
  const stamp = sessionSummarySpawnStamp(stateDir, sessionId);
  try {
    withFileLockSync(
      lockPathFor(stamp),
      () => atomicWriteJsonSync(stamp, { at: Date.now(), pid: pid ?? 0 }),
      { timeoutMs: 1000 },
    );
  } catch {
    // Best effort: the claim stamp still blocks new spawns for the window.
  }
}

/**
 * Whether the HUD spawns the session summary now. Debounced: the cache must be absent or older than 60 seconds, so the
 * HUD does not spawn a child on every poll (every ~1s); the child script still checks turn-count freshness itself.
 * An off-record session sends nothing, so its summary is not generated (OMC_OFF_RECORD=1 and the session is switched off).
 * @internal Exported for tests.
 */
export function sessionSummarySpawnDue(
  sessionId: string,
  sessionSummary: SessionSummaryState | null,
  now: number,
): boolean {
  const stale = !sessionSummary?.generatedAt || now - new Date(sessionSummary.generatedAt).getTime() > 60_000;
  return stale && !offRecordMarkedSync(sessionId);
}

/**
 * Spawn the session-summary script in the background to generate/update summary.
 * Fire-and-forget: does not block HUD rendering.
 * Guards against duplicate spawns with a claim in the state dir, shared by every HUD process.
 */
function spawnSessionSummaryScript(
  transcriptPath: string,
  stateDir: string,
  sessionId: string,
): void {
  // Each statusline render is a new process, so the claim lives in the state dir, not in memory.
  if (!claimSessionSummarySpawn(stateDir, sessionId)) return;
  // Resolve the script path relative to this file's location
  // In compiled output: dist/hud/index.js -> ../../scripts/session-summary.mjs
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const scriptPath = join(
    thisDir,
    "..",
    "..",
    "scripts",
    "session-summary.mjs",
  );

  if (!existsSync(scriptPath)) {
    if (isHudDebugOn()) {
      console.error("[HUD] session-summary script not found:", scriptPath);
    }
    return;
  }

  try {
    const child = spawn(
      "node",
      [scriptPath, transcriptPath, stateDir, sessionId],
      {
        stdio: "ignore",
        detached: true,
        env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "session-summary" },
      },
    );
    child.unref();
    recordSessionSummaryPid(stateDir, sessionId, child.pid);
  } catch (error) {
    if (isHudDebugOn()) {
      console.error(
        "[HUD] Failed to spawn session-summary:",
        error instanceof Error ? error.message : error,
      );
    }
  }
}

/**
 * Start the attention refresh of `cwd` in the background, by a detached `omc attention --refresh-cache`. Like the session
 * summary, the HUD never waits for it. Each statusline render is a new process, so the window is kept in the state root
 * (claimAttentionRefresh), not in memory.
 */
function spawnAttentionRefresh(cwd: string): void {
  // In compiled output: dist/hud/index.js -> ../cli/index.js
  const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.js");
  if (!existsSync(cliPath) || !claimAttentionRefresh(cwd)) return;

  try {
    const child = spawn(process.execPath, [cliPath, "attention", "--refresh-cache"], {
      cwd,
      stdio: "ignore",
      detached: true,
      windowsHide: true,
      env: process.env,
    });
    child.unref();
  } catch {
    // The HUD keeps showing the cache it has; the next claim after the window starts a refresh again.
  }
}

/**
 * Calculate session health from session start time and context usage.
 */
async function calculateSessionHealth(
  sessionStart: Date | undefined,
  contextPercent: number,
): Promise<SessionHealth | null> {
  const durationMs = sessionStart ? Date.now() - sessionStart.getTime() : 0;
  const durationMinutes = Math.floor(durationMs / 60_000);
  let health: SessionHealth["health"] = "healthy";
  if (durationMinutes > 120 || contextPercent > 85) health = "critical";
  else if (durationMinutes > 60 || contextPercent > 70) health = "warning";
  return { durationMinutes, messageCount: 0, health };
}

/**
 * Show installation diagnostic when called from CLI without stdin.
 * Helps users verify HUD setup after omc-setup.
 */
function showDiagnostic(): void {
  const version = getRuntimePackageVersion();
  const configDir = getClaudeConfigDir();
  const hudScript = join(configDir, "hud", "omc-hud.mjs");
  const settingsFile = join(configDir, "settings.json");

  const hudExists = existsSync(hudScript);
  let statusLineOk = false;
  try {
    const settings = JSON.parse(readFileSync(settingsFile, "utf-8"));
    const sl = settings.statusLine;
    if (sl && typeof sl === "object" && typeof (sl as Record<string, unknown>).command === "string") {
      statusLineOk = ((sl as Record<string, unknown>).command as string).includes("omc-hud");
    } else if (typeof sl === "string") {
      statusLineOk = sl.includes("omc-hud");
    }
  } catch {
    /* settings.json missing or invalid */
  }

  const config = readHudConfig();
  const preset = config.preset ?? "focused";

  console.log(`[OMC] HUD v${version} | preset: ${preset}`);
  console.log(`  HUD script:  ${hudExists ? "installed" : "MISSING"}`);
  console.log(`  statusLine:  ${statusLineOk ? "configured" : "NOT configured"}`);

  if (!hudExists || !statusLineOk) {
    console.log("  Run /oh-my-claudecode:hud setup to fix.");
  } else {
    console.log("  HUD renders automatically inside Claude Code sessions.");
  }
}

/**
 * Main HUD entry point
 * @param watchMode - true when called from the --watch polling loop (stdin is TTY)
 */
async function mainImpl(watchMode = false, skipInit = false): Promise<void> {
  try {
    // Read stdin from Claude Code
    const previousStdinCache = readStdinCache();
    let stdin = await readStdin();

    if (stdin) {
      stdin = stabilizeContextPercent(stdin, previousStdinCache);
      // Persist for --watch mode so it can read data when stdin is a TTY
      writeStdinCache(stdin);
    } else if (watchMode) {
      // In watch mode stdin is always a TTY; fall back to last cached value
      stdin = previousStdinCache;
      if (!stdin) {
        // Cache not yet populated (first poll before statusline fires)
        console.log("[OMC] Starting...");
        return;
      }
    } else {
      // CLI invocation (TTY, no stdin) — show installation diagnostic
      showDiagnostic();
      return;
    }

    const cwd = resolveToWorktreeRoot(stdin.cwd || undefined);

    // Read configuration (before transcript parsing so we can use staleTaskThresholdMinutes)
    // Clone to avoid mutating shared DEFAULT_HUD_CONFIG when applying runtime width detection
    const { config: loadedConfig, settings } = readHudConfigWithSettings();
    const config = { ...loadedConfig };

    // Auto-detect terminal width if not explicitly configured (#1726)
    // Prefer live TTY columns (responds to resize) over static COLUMNS env var
    if (config.maxWidth === undefined) {
      const cols =
        process.stderr.columns ||
        process.stdout.columns ||
        parseInt(process.env.COLUMNS ?? "0", 10) ||
        0;
      if (cols > 0) {
        config.maxWidth = cols;
        if (config.wrapMode === "truncate") config.wrapMode = "wrap";
      }
    }

    // Resolve worktree-mismatched transcript paths (issue #1094)
    const resolvedTranscriptPath = resolveTranscriptPath(
      stdin.transcript_path,
      cwd,
    );

    const currentSessionId = extractSessionIdFromPath(
      resolvedTranscriptPath ?? stdin.transcript_path ?? "",
    );

    // Parse transcript for agents and todos
    const transcriptData = await parseTranscript(resolvedTranscriptPath, {
      staleTaskThresholdMinutes: config.staleTaskThresholdMinutes,
      callCountStatePath: getCallCountStatePath(cwd, currentSessionId),
    });

    // Todos fall back to the agent's task list when the transcript has none (opt-in: OMC_TASK_LIST=1)
    const todos = await hudTodos(transcriptData.todos, cwd, currentSessionId, settings);

    // Initialize HUD state (cleanup stale/orphaned tasks)
    // Must happen after cwd resolution so cleanup targets the correct project directory
    if (!skipInit) {
      await initializeHUDState(cwd, currentSessionId ?? undefined);
    }

    // Read OMC state files
    const ralph = readRalphStateForHud(cwd, currentSessionId ?? undefined);
    const prd = readPrdStateForHud(cwd);
    const autopilot = readAutopilotStateForHud(
      cwd,
      currentSessionId ?? undefined,
    );

    // Read HUD state for background tasks
    const hudState = readHudState(cwd, currentSessionId ?? undefined);
    const _backgroundTasks = hudState?.backgroundTasks || [];

    // Persist session start time to survive tail-parsing resets (#528)
    // When tail parsing kicks in for large transcripts, sessionStart comes from
    // the first entry in the tail chunk rather than the actual session start.
    // We persist the real start time in HUD state on first observation.
    // Scoped per session ID so a new session in the same cwd resets the timestamp.
    let sessionStart = transcriptData.sessionStart;
    const sameSession = hudState?.sessionId === currentSessionId;
    if (sameSession && hudState?.sessionStartTimestamp) {
      // Use persisted value (the real session start) - but validate first
      const persisted = new Date(hudState.sessionStartTimestamp);
      if (!isNaN(persisted.getTime())) {
        sessionStart = persisted;
      }
      // If invalid, fall through to transcript-derived sessionStart
    } else if (sessionStart) {
      // First time seeing session start (or new session) - persist it
      const stateToWrite = hudState || {
        timestamp: new Date().toISOString(),
        backgroundTasks: [],
      };
      stateToWrite.sessionStartTimestamp = sessionStart.toISOString();
      stateToWrite.sessionId = currentSessionId ?? undefined;
      stateToWrite.timestamp = new Date().toISOString();
      writeHudState(stateToWrite, cwd, currentSessionId ?? undefined);
    }

    // Merge Claude Code stdin generic buckets with API/cache-specific fields.
    // Stdin owns fresher five-hour/seven-day values, while getUsage() may provide
    // Sonnet/Opus weekly, monthly, extra, stale, and error metadata.
    // In an account session (OMC_ACCOUNTS_STATE_DIR) neither source is used: the usage API and the credential file describe the login of
    // this config directory, and stdin rate_limits describe the account that answered last. The pool state gives the account view.
    const accountsDir = accountsStateDir();
    const stdinRateLimits = accountsDir ? null : getRateLimitsFromStdin(stdin);
    const usageResult =
      config.elements.rateLimits === false || accountsDir
        ? null
        : await getUsage({ clientVersion: stdin.version });
    const rateLimitsResult =
      config.elements.rateLimits === false
        ? null
        : mergeStdinRateLimits(stdinRateLimits, usageResult);

    // Fetch custom rate limit buckets (if configured)
    const customBuckets =
      config.rateLimitsProvider?.type === "custom"
        ? await executeCustomProvider(config.rateLimitsProvider)
        : null;

    // Read OMC version and update check cache
    let omcVersion: string | null = null;
    let updateAvailable: string | null = null;
    let omcUnbuiltVersion: string | null = null;
    let omcUpdateSource: "npm" | "marketplace" | null = null;
    const claudeCodeVersion = stdin.version ?? null;
    let claudeCodeUpdateAvailable: string | null = null;
    try {
      omcVersion = getRuntimePackageVersion();
      if (omcVersion === "unknown") omcVersion = null;
    } catch (error) {
      // Ignore version detection errors
      if (isHudDebugOn()) {
        console.error(
          "[HUD] Version detection error:",
          error instanceof Error ? error.message : error,
        );
      }
    }
    let cachedLatestVersion: unknown = null;
    // Async file read to avoid blocking event loop (Issue #1273)
    try {
      const updateCacheFile = getUpdateCheckCachePath();
      await access(updateCacheFile);
      const content = await readFile(updateCacheFile, "utf-8");
      const cached = JSON.parse(content);
      cachedLatestVersion = cached?.latestVersion;
      if (cached?.source === "npm" || cached?.source === "marketplace") {
        omcUpdateSource = cached.source;
      }
      // claudeCodeLatestVersion is absent on caches written before the
      // Claude Code check existed; treat that as "no update known".
      if (
        cached?.claudeCodeLatestVersion &&
        claudeCodeVersion &&
        compareVersions(claudeCodeVersion, cached.claudeCodeLatestVersion) < 0
      ) {
        claudeCodeUpdateAvailable = cached.claudeCodeLatestVersion;
      }
    } catch (error) {
      // Ignore update cache read errors - expected if file doesn't exist yet
      if (isHudDebugOn()) {
        console.error(
          "[HUD] Update cache read error:",
          error instanceof Error ? error.message : error,
        );
      }
    }
    // After the read, so an unbuilt version is still reported when the cache is unreadable.
    ({ updateAvailable, unbuiltVersion: omcUnbuiltVersion } =
      resolveOmcUpdateState(
        omcVersion,
        cachedLatestVersion,
        process.env[OMC_HUD_UNBUILT_VERSION_ENV],
      ));
    // Read only; the file is written by the check, which runs only when OMC_AGENT_CLI_UPDATE_CHECK=1.
    const agentCliUpdates = isAgentCliUpdateCheckEnabled(process.env)
      ? readAgentCliUpdateState()
      : null;

    // Session summary: read cached state and trigger background regeneration if needed
    let sessionSummary: SessionSummaryState | null = null;
    const sessionSummaryEnabled = config.elements.sessionSummary ?? false;
    if (sessionSummaryEnabled && resolvedTranscriptPath && currentSessionId) {
      const omcStateDir = join(getOmcRoot(cwd), "state");
      sessionSummary = readSessionSummary(omcStateDir, currentSessionId);

      if (sessionSummarySpawnDue(currentSessionId, sessionSummary, Date.now())) {
        spawnSessionSummaryScript(
          resolvedTranscriptPath,
          omcStateDir,
          currentSessionId,
        );
      }
    }

    const missionBoardEnabled =
      config.missionBoard?.enabled ?? config.elements.missionBoard ?? false;
    const missionBoard = missionBoardEnabled
      ? await refreshMissionBoardState(cwd, config.missionBoard, currentSessionId ?? undefined)
      : null;
    // report_metric charts of this session, read only when the element is on (the hook writes them while OMC_REPORT_METRIC=1).
    // An agent's charts leave the HUD 10 minutes after the tracker records its completion.
    // Loaded only when the element is on: the metric charts module imports the subagent tracker, which the HUD does not otherwise need.
    const metricCharts = config.elements.metrics && currentSessionId
      ? (await import("./metric-charts.js")).readVisibleMetricCharts(cwd, currentSessionId)
      : null;
    const jevState = config.elements.jev ? readJevStateForHud(process.env, Date.now(), settings, cwd) : null;
    const attentionOn = config.elements.attention === true;
    if (attentionOn && process.env.OMC_ATTENTION === "1") spawnAttentionRefresh(cwd);
    const attention = attentionOn ? readAttentionForHud(process.env, cwd) : null;
    // The queue place is read only when the element is on; readCheckQueueWait itself reads nothing while no queue folder exists.
    const checkQueue = config.elements.checkQueue && stdin.session_id ? await readCheckQueueWait(stdin.session_id) : null;
    const contextPercent = getContextPercent(stdin);
    const payloadEstimate = estimatePayloadFromTranscriptPath(resolvedTranscriptPath);

    // Read subscription info for enterprise detection (best-effort).
    // Rate-limit rendering must not depend on this metadata being present.
    // getSubscriptionInfo reads the credential file, so an account session does not call it.
    const subscriptionInfo = accountsDir
      ? { subscriptionType: null, rateLimitTier: null }
      : (() => {
          try {
            return getSubscriptionInfo() ?? { subscriptionType: null, rateLimitTier: null };
          } catch {
            return { subscriptionType: null, rateLimitTier: null };
          }
        })();

    // Cost forecast for the rest of the run (opt-in: OMC_COST_FORECAST=1 or showCostForecast).
    const costForecastSettings = resolveCostForecastSettings(process.env, config.elements, config.thresholds);
    const costForecast = costForecastSettings.enabled
      ? updateCostForecast({
          directory: cwd,
          sessionId: stdin.session_id || currentSessionId || undefined,
          todos,
          costUsd: stdin.cost?.total_cost_usd,
          settings: costForecastSettings,
        })
      : null;

    // Build render context
    const context: HudRenderContext = {
      contextPercent,
      contextDisplayScope: currentSessionId ?? cwd,
      modelName: getModelName(stdin),
      modelId: getModelId(stdin),
      effortLevel: getEffortLevel(stdin),
      ralph,
      prd,
      autopilot,
      activeAgents: transcriptData.agents.filter((a) => a.status === "running"),
      todos,
      backgroundTasks: getRunningTasks(hudState),
      cwd,
      missionBoard,
      metricCharts,
      metricsDetailed: watchMode,
      lastSkill: transcriptData.lastActivatedSkill || null,
      rateLimitsResult,
      customBuckets,
      pendingPermission: transcriptData.pendingPermission || null,
      thinkingState: transcriptData.thinkingState || null,
      sessionHealth: await calculateSessionHealth(sessionStart, contextPercent),
      lastRequestTokenUsage: transcriptData.lastRequestTokenUsage || null,
      sessionTotalTokens: transcriptData.sessionTotalTokens ?? null,
      omcVersion,
      updateAvailable,
      omcUnbuiltVersion,
      omcUpdateSource,
      claudeCodeVersion,
      claudeCodeUpdateAvailable,
      agentCliUpdates,
      toolCallCount: transcriptData.toolCallCount,
      agentCallCount: transcriptData.agentCallCount,
      skillCallCount: transcriptData.skillCallCount,
      promptTime: hudState?.lastPromptTimestamp
        ? new Date(hudState.lastPromptTimestamp)
        : null,
      apiKeySource: config.elements.apiKeySource
        ? detectApiKeySource(cwd)
        : null,
      apiKeyMode: detectApiKeySource(cwd) !== null,
      subscriptionType: subscriptionInfo.subscriptionType,
      rateLimitTier: subscriptionInfo.rateLimitTier,
      profileName: process.env.CLAUDE_CONFIG_DIR
        ? basename(process.env.CLAUDE_CONFIG_DIR).replace(/^\./, "")
        : null,
      sessionSummary,
      lastToolName: transcriptData.lastToolName,
      jevState,
      costForecast,
      // The journals are read only when the element is shown: a status line with the element off would parse them on every refresh for nothing.
      accountSession: accountsDir !== null,
      accountPool: accountsDir && config.elements.accountPool !== false ? accountPoolView(accountsDir, stdin.session_id ?? null, Date.now()) : null,
      attention,
      checkQueue,
      payloadEstimate,
      sessionId: stdin.session_id,
    };

    // Debug: log data if OMC_DEBUG is set
    if (isHudDebugOn()) {
      console.error(
        "[HUD DEBUG] stdin.context_window:",
        JSON.stringify(stdin.context_window),
      );
      console.error(
        "[HUD DEBUG] sessionHealth:",
        JSON.stringify(context.sessionHealth),
      );
    }

    // autoCompact: write trigger file when token context exceeds threshold.
    // Payload pressure is warning-only for now because statusline hooks can
    // estimate from local transcript artifacts but do not receive Claude Code's
    // exact serialized API request body.
    // A companion hook can read this file to inject a /compact suggestion.
    if (
      config.contextLimitWarning.autoCompact &&
      context.contextPercent >= config.contextLimitWarning.threshold
    ) {
      try {
        const omcStateDir = join(getOmcRoot(cwd), "state");
        mkdirSync(omcStateDir, { recursive: true });
        const triggerFile = join(omcStateDir, "compact-requested.json");
        writeFileSync(
          triggerFile,
          JSON.stringify({
            requestedAt: new Date().toISOString(),
            contextPercent: context.contextPercent,
            threshold: config.contextLimitWarning.threshold,
          }),
        );
      } catch (error) {
        // Silent failure — don't break HUD rendering
        if (isHudDebugOn()) {
          console.error(
            "[HUD] Auto-compact trigger write error:",
            error instanceof Error ? error.message : error,
          );
        }
      }
    }

    // Render and output
    let output = await render(context, config);

    // Apply safe mode sanitization if enabled (Issue #346)
    // This strips ANSI codes and uses ASCII-only output to prevent
    // terminal rendering corruption during concurrent updates.
    // On Windows, default to safe mode unless the user explicitly sets safeMode: false
    // (e.g. Windows Terminal and modern terminals support ANSI natively).
    // The win32 fallback is retained for configs that omit safeMode entirely
    // (before default merge, e.g. minimal config files or future schema changes).
    // explicit false overrides platform detection: process.platform === 'win32'
    const useSafeMode =
      config.elements.safeMode !== false &&
      (config.elements.safeMode || process.platform === "win32");

    if (useSafeMode) {
      output = sanitizeOutput(output);
      // In safe mode, use regular spaces (don't convert to non-breaking)
      console.log(output);
    } else {
      // Replace spaces with non-breaking spaces for terminal alignment; the resume command keeps its spaces
      const resumeCommand =
        config.elements.accountPool && context.accountPool ? noticeCommandOf(context.accountPool) : null;
      console.log(alignHudOutput(output, resumeCommand));
    }
  } catch (error) {
    // Distinguish installation errors from runtime errors
    const isInstallError =
      error instanceof Error &&
      (error.message.includes("ENOENT") ||
        error.message.includes("MODULE_NOT_FOUND") ||
        error.message.includes("Cannot find module"));

    if (isInstallError) {
      console.log("[OMC] run /omc-setup to install properly");
    } else {
      // Output fallback message to stdout for status line visibility
      console.log("[OMC] HUD error - check stderr");
      // Log actual runtime errors to stderr for debugging
      console.error(
        "[OMC HUD Error]",
        error instanceof Error ? error.message : error,
      );
    }
  }
}

// Export for programmatic use (e.g., omc hud --watch loop)
function main(watchMode = false, skipInit = false): Promise<void> {
  return withWorktreePathRenderScope(() => mainImpl(watchMode, skipInit));
}

export { main };

// Auto-run (unconditional so dynamic import() via omc-hud.mjs wrapper works correctly)
main();
