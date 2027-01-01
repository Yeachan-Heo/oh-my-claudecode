/**
 * Hook Bridge - TypeScript logic invoked by shell scripts
 *
 * This module provides the main entry point for shell hooks to call TypeScript
 * for complex processing. The shell script reads stdin, passes it to this module,
 * and writes the JSON output to stdout.
 *
 * Usage from shell:
 * ```bash
 * #!/bin/bash
 * INPUT=$(cat)
 * echo "$INPUT" | node ~/.claude/omc/hook-bridge.mjs --hook=keyword-detector
 * ```
 */

import { pathToFileURL } from "url";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
} from "fs";
import { dirname, join } from "path";
import { isSameEntryRealpath } from "../utils/entry-realpath.js";
import {
  resolveToWorktreeRoot,
  getOmcRoot,
  getSessionStateDir as resolveSessionStateDir,
  listSessionIds,
  resolveSessionStatePaths,
  validateSessionId,
} from "../lib/worktree-paths.js";
import {
  canClearStateForSession,
  clearStateFileLockedIf,
  readModeState,
  readModeStateWithMeta,
  writeModeState,
  writeStateFileLockedCreateIf,
  writeStateFileLockedIf,
} from "../lib/mode-state-io.js";
import { SESSION_END_MODE_STATE_FILES } from "../lib/mode-names.js";
import { formatOmcCliInvocation } from "../utils/omc-cli-rendering.js";
import { decodedWordValue, tokenizeBash, walkParts, type Part, type Token } from "../../scripts/lib/shell-parse.mjs";
import { teamApiCommandHead } from "../../scripts/lib/team-api-text-command.mjs";
import { dispatchNotificationInBackground } from "./background-notifications.js";
import { readCanonicalTeamStateCandidate } from "./team-canonical-state.js";

// Hot-path imports: needed on every/most hook invocations (keyword-detector, pre/post-tool-use)
import {
  removeCodeBlocks,
  getAllKeywordsWithSizeCheck,
  applyRalplanGate,
  sanitizeForRalplanGate,
  sanitizeForKeywordDetection,
  NON_LATIN_SCRIPT_PATTERN,
  parseExplicitWorkflowSlashInvocation,
  isRetiredWorkflowSlashInvocation,
} from "./keyword-detector/index.js";
import {
  recordIntentShadow,
} from "./keyword-detector/jev-shadow.js";
import {
  processOrchestratorPreTool,
  processOrchestratorPostTool,
} from "./omc-orchestrator/index.js";
import { normalizeHookInput } from "./bridge-normalize.js";
import {
  addBackgroundTask,
  completeBackgroundTask,
  completeMostRecentMatchingBackgroundTask,
  getRunningTaskCount,
  remapBackgroundTaskId,
  remapMostRecentMatchingBackgroundTaskId,
} from "../hud/background-tasks.js";
import { readHudState, writeHudState } from "../hud/state.js";
import { compactOmcStartupGuidance, loadConfig } from "../config/loader.js";
import {
  activatePromptPrerequisiteState,
  buildPromptPrerequisiteDenyReason,
  buildPromptPrerequisiteReminder,
  clearPromptPrerequisiteState,
  getPromptPrerequisiteConfig,
  isPromptPrerequisiteBlockingTool,
  parsePromptPrerequisiteSections,
  readPromptPrerequisiteState,
  recordPromptPrerequisiteProgress,
  shouldEnforcePromptPrerequisites,
} from "./prompt-prerequisites/index.js";
import {
  resolveAutopilotPlanPath,
  resolveOpenQuestionsPlanPath,
} from "../config/plan-output.js";
import { formatAutopilotRuntimeInsight } from "./autopilot/runtime-insight.js";
import { loadPlanOutputConfig } from "./autopilot/plan-config.js";
import type { AutopilotState } from "./autopilot/types.js";
import {
  writeSkillActiveState,
  isCanonicalWorkflowSkill,
  upsertWorkflowSkillSlot,
  markWorkflowSkillCompleted,
  pruneExpiredWorkflowSkillTombstones,
  readSkillActiveStateNormalized,
  writeSkillActiveStateCopies,
  type ActiveSkillSlot,
} from "./skill-state/index.js";
import { resolveWorkflowInputWithWarning } from "../workflow/alias-resolver.js";
import {
  SEARCH_MESSAGE,
  ANALYZE_MESSAGE,
  TDD_MESSAGE,
  CODE_REVIEW_MESSAGE,
  SECURITY_REVIEW_MESSAGE,
  RALPH_MESSAGE,
  PROMPT_TRANSLATION_MESSAGE,
} from "../installer/hooks.js";
// Agent dashboard is used in pre/post-tool-use hot path
import { getAgentDashboard } from "./subagent-tracker/index.js";
// Session replay recordFileTouch is used in pre-tool-use hot path
import { recordFileTouch } from "./subagent-tracker/session-replay.js";
// Type-only imports for lazy-loaded modules (zero runtime cost)
import type {
  SubagentStartInput,
  SubagentStopInput,
} from "./subagent-tracker/index.js";
import type { PreCompactInput } from "./pre-compact/index.js";
import {
  getBackgroundBashPermissionFallback,
  getBackgroundTaskPermissionFallback,
  type PermissionRequestInput,
} from "./permission-handler/index.js";
import type { SessionEndInput } from "./session-end/index.js";
import type { StopContext } from "./todo-continuation/index.js";
// Security: wrap untrusted file content to prevent prompt injection
import { wrapUntrustedFileContent } from "../agents/prompt-helpers.js";
import { isOffRecordEgress, offRecordMarkedSync } from "../../scripts/lib/off-record-gate.mjs";
import { wakeOpenClawForHook } from "../openclaw/hook-wake.js";
import { setJudgmentSessionId } from "./jev/resolver.js";
import {
  isHookShadowEnabled,
  runShadowObservation,
} from "./registry/index.js";
import {
  isFamilyCutoverEnabled,
  hasHookProtocolDeny,
  recordDispatchTelemetry,
  shouldLoosenOrdinaryEnforcement,
} from "./registry/cutover.js";

const PKILL_F_FLAG_PATTERN = /\bpkill\b.*\s-f\b/;
const PKILL_FULL_FLAG_PATTERN = /\bpkill\b.*--full\b/;
const WORKER_BLOCKED_TMUX_PATTERN = /\btmux\s+/i;
const WORKER_BLOCKED_TEAM_CLI_PATTERN = /\bom[cx]\s+team\b(?!\s+api\b)/i;
const WORKER_BLOCKED_SKILL_PATTERN = /\$(team|autopilot|ralph)\b/i;
// The verbs of `omc team api` that a worker is told to call. The text of a text or JSON stdin form is data only for these verbs; the same list is in
// scripts/provider/provider-bash-guard.cjs and templates/hooks/pre-tool-use.mjs.
const WORKER_TEAM_API_VERBS = new Set(["claim-task", "transition-task-status", "mailbox-list", "mailbox-mark-delivered", "read-task", "release-task-claim", "renew-task-claim", "send-message", "write-task-checkpoint"]);

const TEAM_TERMINAL_VALUES = new Set([
  "completed",
  "complete",
  "cancelled",
  "canceled",
  "cancel",
  "failed",
  "aborted",
  "terminated",
  "done",
]);
const TEAM_ACTIVE_STAGES = new Set([
  "team-plan",
  "team-prd",
  "team-exec",
  "team-verify",
  "team-fix",
]);
const TEAM_STOP_BLOCKER_MAX = 20;
const TEAM_STOP_BLOCKER_TTL_MS = 5 * 60 * 1000;
const TEAM_STAGE_ALIASES: Record<string, string> = {
  planning: "team-plan",
  prd: "team-prd",
  executing: "team-exec",
  execution: "team-exec",
  verify: "team-verify",
  verification: "team-verify",
  fix: "team-fix",
  fixing: "team-fix",
};

const BACKGROUND_AGENT_ID_PATTERN = /agentId:\s*([a-zA-Z0-9_-]+)/;
const BACKGROUND_BASH_ID_PATTERN = /(?:background (?:bash )?(?:command|process|task).*?(?:id|ID)|bash_id|task_id)[:=]\s*([a-zA-Z0-9_-]+)/i;
const TASK_OUTPUT_ID_PATTERN = /<task_id>([^<]+)<\/task_id>/i;
const TASK_OUTPUT_STATUS_PATTERN = /<status>([^<]+)<\/status>/i;
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const MODE_CONFIRMATION_SKILL_MAP: Record<string, string[]> = {
  ralph: ["ralph"],
  autopilot: ["autopilot"],
  ralplan: ["ralplan"],
  ultragoal: ["ultragoal"],
};

const DEFAULT_SESSION_START_CONTEXT_BUDGET = 6000;

/**
 * Aggregate character budget shared by everything SessionStart injects.
 * Override with OMC_SESSION_START_CONTEXT_BUDGET (positive integer). Any other
 * value falls back to the default so a bad setting can never blank the context.
 */
function resolveSessionStartContextBudget(): number {
  const raw = process.env.OMC_SESSION_START_CONTEXT_BUDGET?.trim();
  if (!raw) return DEFAULT_SESSION_START_CONTEXT_BUDGET;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_START_CONTEXT_BUDGET;
}

function sessionStartOmissionNotice(budget: number): string {
  return `[Additional SessionStart context omitted to preserve the ${budget}-character aggregate budget.]`;
}

const SESSION_STARTED_MARKER_FILE = "session-started.json";
const LAST_START_FILE = "last-start.json";
const LINUX_BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

interface SessionStartedMarker {
  session_id?: string;
  started_at?: string;
  cwd?: string;
  pid?: number;
  ppid?: number;
  boot_id?: string;
  transcript_path?: string;
}

function compactBudgetedText(text: string, maxChars: number): string {
  const notice = "\n...[truncated to preserve SessionStart context budget]";
  if (!text || text.length <= maxChars) return text || "";
  if (maxChars <= notice.length) return notice.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - notice.length).trimEnd()}${notice}`;
}

/**
 * Cuts a message to maxChars but keeps the closing untrusted-file delimiter and
 * the tags after it, so a truncated AGENTS.md block still ends as closed content.
 */
function compactBudgetedMessage(message: string, maxChars: number): string {
  const closeStart = message.lastIndexOf("\n--- END UNTRUSTED FILE CONTENT ---");
  if (closeStart === -1) return compactBudgetedText(message, maxChars);
  const tail = message.slice(closeStart);
  if (tail.length >= maxChars) return compactBudgetedText(message, maxChars);
  return `${compactBudgetedText(message.slice(0, closeStart), maxChars - tail.length)}${tail}`;
}

function buildSessionStartAdditionalContext(messages: string[]): string {
  if (messages.length === 0) return "";

  const priorityOrder = [
    /\[MODEL ROUTING OVERRIDE/,
    /\[AUTOPILOT MODE RESTORED\]/,
    /\[RALPLAN MODE RESTORED\]/,
    /\[TEAM MODE RESTORED\]/,
    /\[ROOT AGENTS\.md LOADED\]/,
    /\[PENDING TASKS DETECTED\]/,
  ];
  const ordered = messages
    .map((message, index) => {
      const priority = priorityOrder.findIndex((pattern) => pattern.test(message));
      return { message, index, priority: priority === -1 ? priorityOrder.length + index : priority };
    })
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((entry) => entry.message);

  const budget = resolveSessionStartContextBudget();
  let used = 0;
  const selected: string[] = [];
  for (const message of ordered) {
    const separatorLength = selected.length > 0 ? 1 : 0;
    if (used + separatorLength + message.length > budget) {
      const remainingBudget = budget - used - separatorLength;
      if (remainingBudget > 0) {
        selected.push(
          remainingBudget > 120
            ? compactBudgetedMessage(message, remainingBudget)
            : compactBudgetedText(sessionStartOmissionNotice(budget), remainingBudget),
        );
      }
      break;
    }
    selected.push(message);
    used += separatorLength + message.length;
  }

  return selected.join("\n");
}

function readLinuxBootId(): string | undefined {
  const testBootId = process.env.OMC_TEST_BOOT_ID?.trim();
  if (testBootId) return testBootId;

  try {
    if (!existsSync(LINUX_BOOT_ID_PATH)) return undefined;
    const bootId = readFileSync(LINUX_BOOT_ID_PATH, "utf-8").trim();
    return bootId.length > 0 ? bootId : undefined;
  } catch {
    return undefined;
  }
}

function sessionStateDir(directory: string, sessionId: string): string {
  return resolveSessionStateDir(sessionId, directory);
}

function sessionStartedMarkerPath(directory: string, sessionId: string): string {
  return join(sessionStateDir(directory, sessionId), SESSION_STARTED_MARKER_FILE);
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function writeSessionStartedMarker(directory: string, sessionId?: string, transcriptPath?: unknown): void {
  if (!sessionId || !SAFE_SESSION_ID_PATTERN.test(sessionId)) return;

  try {
    const startedAt = new Date().toISOString();
    // Start time of the last SessionStart: the session-end manifest reads it to tell a resumed session from a repeated end.
    writeStateFileLockedCreateIf(
      join(sessionStateDir(directory, sessionId), LAST_START_FILE),
      (current) => current === null || canClearStateForSession(current, sessionId),
      () => ({ session_id: sessionId, started_at: startedAt }),
    );
    const marker: SessionStartedMarker = {
      session_id: sessionId,
      started_at: startedAt,
      cwd: directory,
      pid: process.pid,
      // Do not persist process.ppid here: installed hooks run through
      // scripts/run.cjs, whose short-lived process exits as soon as this
      // hook returns. Treating that runner PID as owner liveness caused
      // later SessionStart hooks to falsely clean live session state.
      boot_id: readLinuxBootId(),
      transcript_path: typeof transcriptPath === "string" && transcriptPath ? transcriptPath : undefined,
    };
    const markerPath = sessionStartedMarkerPath(directory, sessionId);
    writeStateFileLockedCreateIf(
      markerPath,
      (current) => current === null || canClearStateForSession(current, sessionId),
      () => marker as unknown as Record<string, unknown>,
    );
  } catch {
    // SessionStart markers are best-effort and must never block startup.
  }
}

function removeSessionStartedMarker(directory: string, sessionId?: string): void {
  if (!sessionId || !SAFE_SESSION_ID_PATTERN.test(sessionId)) return;

  try {
    const markerPath = sessionStartedMarkerPath(directory, sessionId);
    clearStateFileLockedIf(
      markerPath,
      (current) => current.session_id === sessionId && canClearStateForSession(current, sessionId),
    );
  } catch {
    // Best-effort marker cleanup only.
  }
}

function hasSessionEndSummary(directory: string, sessionId: string): boolean {
  return existsSync(join(getOmcRoot(directory), "sessions", `${sessionId}.json`));
}

function cleanupSessionModeStateFiles(directory: string, sessionId: string): void {
  for (const { file, mode } of SESSION_END_MODE_STATE_FILES) {
    let filePath: string;
    try {
      validateSessionId(sessionId);
      filePath = resolveSessionStatePaths(mode, sessionId, directory).sessionScoped;
    } catch {
      continue;
    }

    // SessionStart reconciliation is intentionally narrower than SessionEnd:
    // only remove files inside the explicit stale session directory. Do not
    // touch legacy/global state, even if it is unowned or shares a mode name.
    // Re-check ownership while holding the mutation lock so metadata-only
    // foreign state cannot be removed by a stale-session cleanup.
    clearStateFileLockedIf(
      filePath,
      (current) =>
        !Array.isArray(current) &&
        (current.active === true || file === "skill-active-state.json") &&
        canClearStateForSession(current, sessionId),
    );
  }
}

function cleanupMissionStateForSession(directory: string, sessionId: string): void {
  try {
    const missionStatePath = resolveSessionStatePaths("mission-state", undefined, directory).legacy;
    writeStateFileLockedIf(
      missionStatePath,
      (current) => {
        if (!canClearStateForSession(current, sessionId) || !Array.isArray(current.missions)) {
          return false;
        }
        return current.missions.some((mission) => {
          if (!mission || typeof mission !== "object" || (mission as Record<string, unknown>).source !== "session") {
            return false;
          }
          const missionId = typeof (mission as Record<string, unknown>).id === "string"
            ? (mission as Record<string, unknown>).id as string
            : "";
          return missionId === `session:${sessionId}` || missionId.startsWith(`session:${sessionId}:`);
        });
      },
      (current) => ({
        ...current,
        updatedAt: new Date().toISOString(),
        missions: (current.missions as unknown[]).filter((mission) => {
          if (!mission || typeof mission !== "object" || (mission as Record<string, unknown>).source !== "session") {
            return true;
          }
          const missionId = typeof (mission as Record<string, unknown>).id === "string"
            ? (mission as Record<string, unknown>).id as string
            : "";
          return !(missionId === `session:${sessionId}` || missionId.startsWith(`session:${sessionId}:`));
        }),
      }),
    );
  } catch {
    // Best-effort cleanup only.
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
function hasDurableAbandonmentEvidence(marker: SessionStartedMarker): boolean {
  const storedBootId = typeof marker.boot_id === "string" ? marker.boot_id : undefined;
  const currentBootId = readLinuxBootId();
  if (storedBootId && currentBootId && storedBootId !== currentBootId) {
    return true;
  }

  // Same-boot hard-kill cleanup requires a durable owner signal. Claude Code
  // does not currently provide one to hooks, so keep active state rather than
  // guessing from hook-runner process ancestry or transcript metadata.
  return false;
}

/** Epoch ms of a time field of a JSON record, or of the file mtime when the field is missing or unreadable. */
function timeOf(filePath: string, field: string): number | undefined {
  const value = readJsonObject(filePath)?.[field];
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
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
function markerStartedAfterSessionEnd(directory: string, sessionId: string): boolean {
  const started = timeOf(sessionStartedMarkerPath(directory, sessionId), "started_at");
  const ended = timeOf(join(getOmcRoot(directory), "sessions", `${sessionId}.json`), "ended_at");
  return started === undefined || ended === undefined || started > ended;
}

async function reconcileAbandonedSessionStarts(directory: string, currentSessionId?: string): Promise<void> {
  for (const sessionId of listSessionIds(directory)) {
    if (sessionId === currentSessionId) continue;

    const markerPath = sessionStartedMarkerPath(directory, sessionId);
    const marker = readJsonObject(markerPath) as SessionStartedMarker | null;
    if (!marker) continue;

    // Explicit ownership only: the marker must belong to the session directory.
    if (marker.session_id !== sessionId) continue;

    // If SessionEnd already wrote its summary, only remove the leftover marker.
    if (hasSessionEndSummary(directory, sessionId)) {
      if (!markerStartedAfterSessionEnd(directory, sessionId)) removeSessionStartedMarker(directory, sessionId);
      continue;
    }

    if (!hasDurableAbandonmentEvidence(marker)) continue;

    // Deliberately narrow: clear only OMC session-scoped mode/mission state.
    // Do not call team runtime shutdown here; SessionStart must not kill tmux PIDs.
    cleanupSessionModeStateFiles(directory, sessionId);
    cleanupMissionStateForSession(directory, sessionId);
    removeSessionStartedMarker(directory, sessionId);

    try {
      const remaining = readdirSync(sessionStateDir(directory, sessionId));
      if (remaining.length === 0) {
        rmdirSync(sessionStateDir(directory, sessionId));
      }
    } catch {
      // Leave non-empty/unreadable directories untouched.
    }
  }
}


function getExtraField(input: HookInput, key: string): unknown {
  return (input as Record<string, unknown>)[key];
}

function getHookToolUseId(input: HookInput): string | undefined {
  const value = getExtraField(input, "tool_use_id");
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function extractAsyncAgentId(toolOutput: unknown): string | undefined {
  if (typeof toolOutput !== "string") {
    return undefined;
  }
  return toolOutput.match(BACKGROUND_AGENT_ID_PATTERN)?.[1];
}

function extractBackgroundBashId(toolOutput: unknown): string | undefined {
  if (typeof toolOutput !== "string") {
    return undefined;
  }
  return toolOutput.match(BACKGROUND_BASH_ID_PATTERN)?.[1];
}

function bashLaunchIsBackgroundPending(toolOutput: unknown): boolean {
  if (typeof toolOutput !== "string") {
    return false;
  }

  const normalized = toolOutput.toLowerCase();
  return normalized.includes("running in the background")
    || normalized.includes("started in the background")
    || normalized.includes("background command")
    || normalized.includes("background process")
    || Boolean(extractBackgroundBashId(toolOutput));
}

function parseTaskOutputLifecycle(toolOutput: unknown): { taskId: string; status: string } | null {
  if (typeof toolOutput !== "string") {
    return null;
  }

  const taskId = toolOutput.match(TASK_OUTPUT_ID_PATTERN)?.[1]?.trim();
  const status = toolOutput.match(TASK_OUTPUT_STATUS_PATTERN)?.[1]?.trim().toLowerCase();
  if (!taskId || !status) {
    return null;
  }

  return { taskId, status };
}

// Only these TaskOutput statuses end a background task; running and pending ones leave it live.
const TASK_OUTPUT_TERMINAL_STATUSES = new Set([
  "completed",
  "complete",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "stopped",
  "killed",
]);

function taskOutputDidFail(status: string): boolean {
  return status === "failed" || status === "error";
}

function taskLaunchDidFail(toolOutput: unknown): boolean {
  if (typeof toolOutput !== "string") {
    return false;
  }

  const normalized = toolOutput.toLowerCase();
  return normalized.includes("error") || normalized.includes("failed");
}

function getSessionStateDir(directory: string, sessionId?: string): string {
  if (sessionId && SAFE_SESSION_ID_PATTERN.test(sessionId)) {
    return resolveSessionStateDir(sessionId, directory);
  }
  return dirname(resolveSessionStatePaths("session-state", undefined, directory).legacy);
}

function getStateDir(directory: string): string {
  return dirname(resolveSessionStatePaths("team", undefined, directory).legacy);
}

function getScheduledWakeupStatePath(directory: string, sessionId?: string): string {
  return join(getSessionStateDir(directory, sessionId), "scheduled-wakeup-state.json");
}

function parseWakeupDueAt(toolInput: unknown): string | undefined {
  if (!toolInput || typeof toolInput !== "object") {
    return undefined;
  }

  const input = toolInput as Record<string, unknown>;
  const absolute = input.due_at ?? input.wakeup_at ?? input.scheduled_for ?? input.deadline_at ?? input.at;
  if (typeof absolute === "string") {
    const parsed = new Date(absolute).getTime();
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }

  const delaySeconds = input.seconds ?? input.delay_seconds ?? input.delaySeconds;
  if (typeof delaySeconds === "number" && Number.isFinite(delaySeconds)) {
    return new Date(Date.now() + Math.max(0, delaySeconds) * 1000).toISOString();
  }

  const delayMs = input.milliseconds ?? input.delay_ms ?? input.delayMs;
  if (typeof delayMs === "number" && Number.isFinite(delayMs)) {
    return new Date(Date.now() + Math.max(0, delayMs)).toISOString();
  }

  const delayMinutes = input.minutes ?? input.delay_minutes ?? input.delayMinutes;
  if (typeof delayMinutes === "number" && Number.isFinite(delayMinutes)) {
    return new Date(Date.now() + Math.max(0, delayMinutes) * 60_000).toISOString();
  }

  return undefined;
}

function recordScheduledWakeup(directory: string, sessionId: string | undefined, toolInput: unknown): void {
  try {
    const statePath = getScheduledWakeupStatePath(directory, sessionId);
    writeStateFileLockedCreateIf(
      statePath,
      (current) =>
        current === null ||
        !sessionId ||
        canClearStateForSession(current, sessionId),
      () => ({
        active: true,
        pending: true,
        status: "pending",
        session_id: sessionId,
        created_at: new Date().toISOString(),
        due_at: parseWakeupDueAt(toolInput),
      }),
    );
  } catch {
    // Wakeup state is best-effort; never fail the hook.
  }
}

function getModeStatePaths(directory: string, modeName: string, sessionId?: string): string[] {
  const safeSessionId = typeof sessionId === "string" && SAFE_SESSION_ID_PATTERN.test(sessionId)
    ? sessionId
    : undefined;

  return [
    safeSessionId ? resolveSessionStatePaths(modeName, safeSessionId, directory).sessionScoped : null,
    resolveSessionStatePaths(modeName, undefined, directory).legacy,
  ].filter((statePath): statePath is string => Boolean(statePath));
}

function updateModeAwaitingConfirmation(
  directory: string,
  modeName: string,
  sessionId: string | undefined,
  awaitingConfirmation: boolean,
): void {
  for (const statePath of getModeStatePaths(directory, modeName, sessionId)) {
    try {
      writeStateFileLockedIf(
        statePath,
        (state) => {
          if (sessionId && !canClearStateForSession(state, sessionId)) {
            return false;
          }
          return awaitingConfirmation || state.awaiting_confirmation === true;
        },
        (state) => {
          if (awaitingConfirmation) {
            return {
              ...state,
              awaiting_confirmation: true,
              awaiting_confirmation_set_at: new Date().toISOString(),
            };
          }

          const next = { ...state };
          delete next.awaiting_confirmation;
          delete next.awaiting_confirmation_set_at;
          return next;
        },
      );
    } catch {
      // Best-effort state sync only.
    }
  }
}

function markModeAwaitingConfirmation(
  directory: string,
  sessionId: string | undefined,
  ...modeNames: string[]
): void {
  for (const modeName of modeNames) {
    updateModeAwaitingConfirmation(directory, modeName, sessionId, true);
  }
}

function confirmSkillModeStates(directory: string, skillName: string, sessionId?: string): void {
  for (const modeName of MODE_CONFIRMATION_SKILL_MAP[skillName] ?? []) {
    updateModeAwaitingConfirmation(directory, modeName, sessionId, false);
  }
}

function getSkillInvocationArgs(toolInput: unknown): string {
  if (!toolInput || typeof toolInput !== "object") {
    return "";
  }

  const input = toolInput as Record<string, unknown>;
  const candidates = [
    input.args,
    input.arguments,
    input.argument,
    input.skill_args,
    input.skillArgs,
    input.prompt,
    input.description,
    input.input,
  ];

  return candidates.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim() ?? "";
}

function isConsensusPlanningSkillInvocation(skillName: string | null, toolInput: unknown): boolean {
  if (!skillName) {
    return false;
  }

  if (skillName === "ralplan") {
    return true;
  }

  if (skillName !== "omc-plan" && skillName !== "plan") {
    return false;
  }

  return getSkillInvocationArgs(toolInput).toLowerCase().includes("--consensus");
}

function activateRalplanState(directory: string, sessionId?: string): void {
  writeModeState(
    "ralplan",
    {
      active: true,
      session_id: sessionId,
      current_phase: "ralplan",
      started_at: new Date().toISOString(),
    },
    directory,
    sessionId,
  );
}

function deactivateRalplanState(directory: string, sessionId?: string): void {
  const state = readModeState<Record<string, unknown>>("ralplan", directory, sessionId);
  if (!state) {
    return;
  }

  const currentPhase =
    typeof state.current_phase === "string" ? state.current_phase : undefined;
  const terminalPhases = new Set([
    "complete",
    "completed",
    "failed",
    "cancelled",
    "done",
  ]);
  const completedAt =
    typeof state.completed_at === "string"
      ? state.completed_at
      : new Date().toISOString();

  writeModeState(
    "ralplan",
    {
      ...state,
      active: false,
      current_phase:
        currentPhase && terminalPhases.has(currentPhase.toLowerCase())
          ? currentPhase
          : "complete",
      completed_at: completedAt,
      deactivated_reason:
        typeof state.deactivated_reason === "string"
          ? state.deactivated_reason
          : "skill_completed",
    },
    directory,
    sessionId,
  );
}

function seedRalplanStartupState(directory: string, sessionId?: string): void {
  const existingState = readModeState<Record<string, unknown>>("ralplan", directory, sessionId);
  if (existingState?.active === true) {
    if (existingState.awaiting_confirmation === true) {
      markModeAwaitingConfirmation(directory, sessionId, "ralplan");
    }
    return;
  }

  activateRalplanState(directory, sessionId);
  markModeAwaitingConfirmation(directory, sessionId, "ralplan");
}

async function seedAutopilotStartupState(
  directory: string,
  prompt: string,
  sessionId?: string,
): Promise<void> {
  const {
    readAutopilotState,
    writeAutopilotState,
    DEFAULT_CONFIG,
    resolvePipelineConfig,
    buildPipelineTracking,
  } = await import("./autopilot/index.js");
  const existingState = readAutopilotState(directory, sessionId);
  const existingAutopilotRecord = existingState as unknown as Record<string, unknown> | null;

  if (existingState?.active === true) {
    if (existingAutopilotRecord?.awaiting_confirmation === true) {
      markModeAwaitingConfirmation(directory, sessionId, "autopilot");
    }
    return;
  }

  const config = loadConfig();
  const now = new Date().toISOString();
  const state: AutopilotState = {
    active: true,
    phase: "expansion",
    current_phase: "expansion",
    iteration: 1,
    max_iterations: DEFAULT_CONFIG.maxIterations ?? 10,
    originalIdea: prompt,
    expansion: {
      analyst_complete: false,
      architect_complete: false,
      spec_path: null,
      requirements_summary: "",
      tech_stack: [],
    },
    planning: {
      plan_path: null,
      architect_iterations: 0,
      approved: false,
    },
    execution: {
      ralph_iterations: 0,
      tasks_completed: 0,
      tasks_total: 0,
      files_created: [],
      files_modified: [],
    },
    qa: {
      build_status: "pending",
      lint_status: "pending",
      test_status: "pending",
    },
    validation: {
      architects_spawned: 0,
      verdicts: [],
      all_approved: false,
      validation_rounds: 0,
    },
    started_at: now,
    completed_at: null,
    phase_durations: {},
    total_agents_spawned: 0,
    wisdom_entries: 0,
    session_id: sessionId,
    project_path: directory,
  };

  const autopilotConfig = config.autopilot;
  const shouldUsePipeline = autopilotConfig?.execution === "team";
  if (shouldUsePipeline) {
    const pipelineConfig = resolvePipelineConfig(autopilotConfig);
    (state as unknown as Record<string, unknown>).pipeline =
      buildPipelineTracking(pipelineConfig);
  }

  const wrote = writeAutopilotState(directory, state, sessionId);
  if (wrote) {
    markModeAwaitingConfirmation(directory, sessionId, "autopilot");
  }
}

interface TeamStagedState {
  active?: boolean;
  stage?: string;
  current_stage?: string;
  currentStage?: string;
  current_phase?: string;
  phase?: string;
  status?: string;
  session_id?: string;
  sessionId?: string;
  team_name?: string;
  teamName?: string;
  started_at?: string;
  startedAt?: string;
  task?: string;
  cancelled?: boolean;
  canceled?: boolean;
  completed?: boolean;
  terminal?: boolean;
  reinforcement_count?: number;
  last_checked_at?: string;
}

function readTeamStagedState(
  directory: string,
  sessionId?: string,
): TeamStagedState | null {
  const stateCandidates = sessionId
    ? [
        readModeStateWithMeta<Record<string, unknown>>("team", directory, sessionId),
        readModeStateWithMeta<Record<string, unknown>>("team", directory),
      ]
    : [readModeStateWithMeta<Record<string, unknown>>("team", directory)];

  let coarseState: TeamStagedState | null = null;
  for (const candidate of stateCandidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      continue;
    }

    if (sessionId && !canClearStateForSession(candidate, sessionId)) {
      continue;
    }

    const parsed = candidate as TeamStagedState;
    const stateSessionId = parsed.session_id || parsed.sessionId;
    if (sessionId && stateSessionId && stateSessionId !== sessionId) {
      continue;
    }

    coarseState = parsed;
    if (parsed.active === true && !isTeamStateTerminal(parsed)) {
      return parsed;
    }
  }

  const canonical = readCanonicalTeamStateCandidate(directory, sessionId);
  if (canonical) {
    return {
      active: canonical.active,
      session_id: canonical.sessionId,
      team_name: canonical.teamName,
      stage: canonical.stage,
      current_stage: canonical.stage,
      current_phase: canonical.stage,
      phase: canonical.stage,
      status: canonical.stage,
      task: canonical.task,
      started_at: canonical.startedAt,
      last_checked_at: canonical.updatedAt,
      reinforcement_count: 0,
    };
  }

  return coarseState;
}

function getTeamStage(state: TeamStagedState): string {
  return (
    state.stage ||
    state.current_stage ||
    state.currentStage ||
    state.current_phase ||
    state.phase ||
    "team-exec"
  );
}

function getTeamStageForEnforcement(state: TeamStagedState): string | null {
  const rawStage =
    state.stage ??
    state.current_stage ??
    state.currentStage ??
    state.current_phase ??
    state.phase;
  if (typeof rawStage !== "string") {
    return null;
  }
  const stage = rawStage.trim().toLowerCase();
  if (!stage) {
    return null;
  }
  if (TEAM_ACTIVE_STAGES.has(stage)) {
    return stage;
  }
  const alias = TEAM_STAGE_ALIASES[stage];
  return alias && TEAM_ACTIVE_STAGES.has(alias) ? alias : null;
}

function readTeamStopBreakerCount(
  directory: string,
  sessionId?: string,
): number {
  const breakerPath = sessionId
    ? join(getSessionStateDir(directory, sessionId), "team-stop-breaker.json")
    : join(dirname(resolveSessionStatePaths("team", undefined, directory).legacy), "team-stop-breaker.json");

  try {
    if (!existsSync(breakerPath)) {
      return 0;
    }
    const parsed = JSON.parse(readFileSync(breakerPath, "utf-8")) as {
      count?: unknown;
      updated_at?: unknown;
    };
    if (sessionId && !canClearStateForSession(parsed, sessionId)) {
      return 0;
    }
    if (typeof parsed.updated_at === "string") {
      const updatedAt = new Date(parsed.updated_at).getTime();
      if (
        Number.isFinite(updatedAt) &&
        Date.now() - updatedAt > TEAM_STOP_BLOCKER_TTL_MS
      ) {
        return 0;
      }
    }
    const count = typeof parsed.count === "number" ? parsed.count : Number.NaN;
    return Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
  } catch {
    return 0;
  }
}

function writeTeamStopBreakerCount(
  directory: string,
  sessionId: string | undefined,
  count: number,
): void {
  const breakerPath = sessionId
    ? join(getSessionStateDir(directory, sessionId), "team-stop-breaker.json")
    : join(dirname(resolveSessionStatePaths("team", undefined, directory).legacy), "team-stop-breaker.json");
  const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;

  if (safeCount === 0) {
    try {
      clearStateFileLockedIf(
        breakerPath,
        (current) => !sessionId || canClearStateForSession(current, sessionId),
      );
    } catch {
      // no-op
    }
    return;
  }

  try {
    writeStateFileLockedCreateIf(
      breakerPath,
      (current) =>
        current === null ||
        !sessionId ||
        canClearStateForSession(current, sessionId),
      () => ({ count: safeCount, updated_at: new Date().toISOString() }),
    );
  } catch {
    // no-op
  }
}

function isTeamStateTerminal(state: TeamStagedState): boolean {
  if (
    state.terminal === true ||
    state.cancelled === true ||
    state.canceled === true ||
    state.completed === true
  ) {
    return true;
  }

  const status = String(state.status || "").toLowerCase();
  const stage = String(getTeamStage(state)).toLowerCase();

  return TEAM_TERMINAL_VALUES.has(status) || TEAM_TERMINAL_VALUES.has(stage);
}

function getTeamStagePrompt(stage: string): string {
  switch (stage) {
    case "team-plan":
      return "Continue planning and decomposition, then move into execution once the task graph is ready.";
    case "team-prd":
      return "Continue clarifying scope and acceptance criteria, then proceed to execution once criteria are explicit.";
    case "team-exec":
      return "Continue execution: monitor teammates, unblock dependencies, and drive tasks to terminal status for this pass.";
    case "team-verify":
      return "Continue verification: validate outputs, run required checks, and decide pass or fix-loop entry.";
    case "team-fix":
      return "Continue fix loop work, then return to execution/verification until no required follow-up remains.";
    default:
      return "Continue from the current Team stage and preserve staged workflow semantics.";
  }
}

function teamWorkerIdentityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const omc =
    typeof env.OMC_TEAM_WORKER === "string" ? env.OMC_TEAM_WORKER.trim() : "";
  if (omc) return omc;
  const omx =
    typeof env.OMX_TEAM_WORKER === "string" ? env.OMX_TEAM_WORKER.trim() : "";
  return omx;
}

/**
 * Whether this process is a team worker whose leader set OMC_TEAM_WORKER_NOTIFY=0: it sends no session-idle notice,
 * so it must not record the shared idle cooldown either (teamWorkerQuiet in notifications/index.ts).
 */
function teamWorkerIdleNoticeOff(): boolean {
  return (
    process.env.OMC_TEAM_WORKER_NOTIFY === "0" &&
    Boolean(process.env.OMC_TEAM_WORKER || process.env.OMX_TEAM_WORKER)
  );
}

// Stands for a word whose value the shell parser cannot decode (an ANSI-C escape it does not read). Such a word may spell tmux, so
// a command that starts with it is refused.
const UNREADABLE_WORD = "\u0000";
// Stands for a word with a command substitution or process substitution: its value is only known when the command runs.
const SUBSTITUTED_WORD = "\u0001";

function isOpaqueWord(word: string): boolean {
  return word === SUBSTITUTED_WORD || word.includes(UNREADABLE_WORD);
}

/**
 * Splits a Bash command into simple commands with the shared shell parser and returns each one's words with quotes,
 * escapes and line continuations removed, so `"tmux"`, `t''mux`, `$'tmux'`, `t\<newline>mux` and `\tmux` name the same
 * command as `tmux`. A word with a command substitution is `SUBSTITUTED_WORD` (see `substitutedWord`).
 */
function bashReading(command: string): BashReading {
  const reading: BashReading = { commands: [], texts: [] };
  collectSimpleCommands(tokenizeBash(command).tokens, command, reading);
  return reading;
}

/** What a Bash command reads as: its simple commands, and the texts of its words that a shell may run as commands. */
interface BashReading {
  commands: string[][];
  texts: string[];
}

/** Adds the simple commands of a token list, and those of the substitutions in its words, to `reading`. */
function collectSimpleCommands(tokens: Token[], src: string, reading: BashReading): void {
  let words: string[] = [];
  const endCommand = (): void => {
    if (words.length > 0) reading.commands.push(words);
    words = [];
  };
  for (const token of tokens) {
    if (token.type === "op") {
      endCommand();
    } else if (token.type === "redir") {
      if (token.target) collectSubstitutions(token.target.parts, src, reading);
    } else if (token.type === "word") {
      if (collectSubstitutions(token.parts, src, reading)) {
        words.push(substitutedWord(token.parts));
        // The word without its substitutions: what it reads as when they expand to nothing.
        const literal = decodedWordValue(token, "");
        if (literal) reading.texts.push(literal);
        continue;
      }
      const value = decodedWordValue(token, src);
      if (value === null) {
        words.push(UNREADABLE_WORD);
        continue;
      }
      words.push(value);
      // A quoted or escaped word whose value differs from its text, and whose value holds a space, quote or substitution, is text
      // that a command may run. A word that is its own text, such as `$((1 + 2))`, is not read again.
      if (value !== src.slice(token.start, token.end) && /[\s"'`\\]|\$\(/.test(value)) reading.texts.push(value);
    }
  }
  endCommand();
}

/**
 * Adds the simple commands of the `$(...)`, `<(...)` and backtick substitutions in `parts` to `commands`. Returns true when
 * `parts` hold a substitution (command, process or backtick). Parts inside a substitution are read by the substitution, not here.
 */
function collectSubstitutions(parts: Part[], src: string, reading: BashReading): boolean {
  let substitutes = false;
  walkParts(parts, (part, ancestors) => {
    if (ancestors.some((ancestor) => ancestor.kind === "cmdsub" || ancestor.kind === "procsub" || ancestor.kind === "backtick")) return;
    if (part.kind === "cmdsub" || part.kind === "procsub") collectSimpleCommands(part.tokens, src, reading);
    // The tokens of a backtick text are offsets into the text with \` \\ and \$ unescaped, as the parser reads it.
    if (part.kind === "backtick") collectSimpleCommands(part.tokens, part.text.replace(/\\([`\\$])/g, "$1"), reading);
    // A parameter expansion is a substitution too: its value is known only when the command runs.
    if (part.kind === "cmdsub" || part.kind === "procsub" || part.kind === "backtick" || part.kind === "param") substitutes = true;
  });
  return substitutes;
}

/**
 * The value of a word with a substitution: unknown, but a leading `NAME=` stays, so the word is still read as an
 * assignment and the word after it is still read as the command name.
 */
function substitutedWord(parts: Part[]): string {
  const first = parts[0];
  const assignment = first?.kind === "lit" ? /^[A-Za-z_][A-Za-z0-9_]*=/.exec(first.text) : null;
  return (assignment?.[0] ?? "") + SUBSTITUTED_WORD;
}

/**
 * Text of a quoted word that a command may run. Once its quotes, escapes and substitutions are read it may spell tmux, or it
 * holds an ANSI-C quote whose value this guard does not read.
 */
function quotedTextMayRunTmux(text: string): boolean {
  return /tmux/i.test(text.replace(/["'\\\s]/g, "")) || text.includes("$'");
}

/**
 * Wrapper commands that run the command after them, with the options that take a separate argument and the number of
 * operands the wrapper takes before the command (`timeout DURATION`). Other options are one word each.
 */
const WORKER_BASH_WRAPPERS = new Map<string, { valueOptions: Set<string>; operands: number }>([
  ["env", { valueOptions: new Set(["-u", "--unset", "-C", "--chdir"]), operands: 0 }],
  ["command", { valueOptions: new Set(), operands: 0 }],
  ["builtin", { valueOptions: new Set(), operands: 0 }],
  ["exec", { valueOptions: new Set(["-a"]), operands: 0 }],
  ["nohup", { valueOptions: new Set(), operands: 0 }],
  ["setsid", { valueOptions: new Set(), operands: 0 }],
  ["time", { valueOptions: new Set(["-f", "--format", "-o", "--output"]), operands: 0 }],
  [
    "sudo",
    {
      valueOptions: new Set([
        "-C", "-D", "-g", "-h", "-p", "-R", "-r", "-t", "-T", "-U", "-u",
        "--chdir", "--group", "--host", "--prompt", "--role", "--type", "--command-timeout", "--other-user", "--user",
      ]),
      operands: 0,
    },
  ],
  ["timeout", { valueOptions: new Set(["-k", "--kill-after", "-s", "--signal"]), operands: 1 }],
  ["nice", { valueOptions: new Set(["-n", "--adjustment"]), operands: 0 }],
  ["stdbuf", { valueOptions: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]), operands: 0 }],
  ["ionice", { valueOptions: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]), operands: 0 }],
  ["xvfb-run", { valueOptions: new Set(["-e", "--error-file", "-f", "--auth-file", "-n", "--server-num", "-s", "--server-args"]), operands: 0 }],
  ["flock", { valueOptions: new Set(["-c", "--command", "-w", "--timeout", "-E", "--conflict-exit-code"]), operands: 1 }],
]);

/**
 * Drops leading assignments, wrapper commands and their options and operands to reach the command name. Returns the
 * words from the command name on, or `[UNREADABLE_WORD]` when the name is not known: a substitution or unreadable word
 * in its place, or `env -S`, which splits a string into a command this guard does not read.
 */
function bashCommandWords(words: string[]): string[] {
  let wrapper: { valueOptions: Set<string>; operands: number } | null = null;
  let operands = 0;
  let valueOption = false;
  let index = 0;
  for (; index < words.length; index++) {
    const word = words[index];
    if (valueOption) {
      valueOption = false;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      continue;
    } else if (wrapper !== null && word.startsWith("-")) {
      if (wrapper === WORKER_BASH_WRAPPERS.get("env") && /^(-[^-]*S|--split-string)/.test(word)) return [UNREADABLE_WORD];
      valueOption = wrapper.valueOptions.has(word);
    } else if (wrapper !== null && operands > 0) {
      operands--;
    } else {
      if (isOpaqueWord(word)) return [UNREADABLE_WORD];
      const next = WORKER_BASH_WRAPPERS.get(word.split("/").pop()?.toLowerCase() ?? "");
      if (next === undefined) return words.slice(index);
      wrapper = next;
      operands = next.operands;
    }
  }
  return [];
}

function isWorkerBlockedTeamSpawn(words: string[]): boolean {
  const name = (words[0] ?? "").split("/").pop()?.toLowerCase();
  // A substitution among the arguments may expand to nothing, so the arguments are read without it.
  const args = words.filter((word) => word !== SUBSTITUTED_WORD);
  return (name === "omc" || name === "omx")
    && args[1]?.toLowerCase() === "team"
    && args[2]?.toLowerCase() !== "api";
}

const WORKER_BASH_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/**
 * Command text that a simple command runs as code: the argument of `sh -c` and
 * the words of `eval`. The splitter keeps such a quoted argument as one word.
 */
function bashNestedCommands(words: string[]): string[] {
  const name = (words[0] ?? "").split("/").pop()?.toLowerCase() ?? "";
  // Text that a substitution or an unreadable word stands for is unknown: it is refused as an unreadable command.
  if (name === "eval") return [words.slice(1).some(isOpaqueWord) ? UNREADABLE_WORD : words.slice(1).join(" ")];
  if (name === "flock") {
    // `flock FILE -c COMMAND` runs COMMAND in a shell, as `sh -c` does. The option may sit in a cluster (`-nc`).
    const flag = words.findIndex((word, index) => index > 0 && (/^-[a-z]*c[a-z]*$/i.test(word) || word === "--command"));
    if (flag !== -1 && flag + 1 < words.length) return [isOpaqueWord(words[flag + 1]) ? UNREADABLE_WORD : words[flag + 1]];
  }
  if (WORKER_BASH_SHELLS.has(name)) {
    const flag = words.findIndex((word, index) => index > 0 && /^-[a-z]*c[a-z]*$/i.test(word));
    if (flag !== -1 && flag + 1 < words.length) return [isOpaqueWord(words[flag + 1]) ? UNREADABLE_WORD : words[flag + 1]];
  }
  return [];
}

/** Bodies of `$(...)` and backtick substitutions: the shell parser keeps their text inside a word, so they are checked as text. */
function bashSubstitutionBodies(command: string): string[] {
  const bodies: string[] = [];
  const starts: number[] = [];
  let backtick = -1;
  for (let i = 0; i < command.length; i++) {
    if (command[i] === "\\") {
      i++;
    } else if (command[i] === "`") {
      if (backtick === -1) {
        backtick = i + 1;
      } else {
        bodies.push(command.slice(backtick, i));
        backtick = -1;
      }
    } else if (command[i] === "$" && command[i + 1] === "(") {
      starts.push(i + 2);
      i++;
    } else if (command[i] === ")" && starts.length > 0) {
      const start = starts.pop();
      if (start !== undefined) bodies.push(command.slice(start, i));
    }
  }
  return bodies;
}

const WORKER_BASH_MAX_DEPTH = 8;

/** The calls whose command text the team-worker guard reads: Bash, and Monitor when it carries a command string. */
function isShellCommandCall(toolName: string | undefined, toolInput: unknown): boolean {
  return toolName === "Bash" || (toolName === "Monitor" && typeof (toolInput as { command?: unknown } | undefined)?.command === "string");
}

/**
 * The command line a worker guard reads. At depth 0 the text between the OMC_TEXT markers of a team API text form is data, so only
 * its command line is checked, and only for a verb of WORKER_TEAM_API_VERBS. The text of any other team API call is read in full.
 */
function workerChannelHead(command: string): string {
  const head = teamApiCommandHead(command);
  if (head === command) return command;
  const words = head.split(" ");
  return WORKER_TEAM_API_VERBS.has(words[words.indexOf("api") + 1] ?? "") ? head : command;
}

/**
 * Returns why the team worker may not run `command`, or null. `depth` counts the texts this command is nested in. `quotedWord`
 * marks text read from a quoted word (`watch 'CMD'`, `git commit -m "TEXT"`): it may be data, so a command with an unknown
 * name in it is refused only when its text could spell tmux. Commands that a shell runs (`sh -c`, `eval`, substitutions) are
 * checked in full.
 */
function workerBashBlockReason(command: string, depth = 0, quotedWord = false): string | null {
  // The shell drops a NUL byte, so the command that runs is not the text the guard reads (`t\0mux` runs tmux).
  if (depth === 0 && command.includes("\u0000")) {
    return "Team worker cannot run a command with a NUL byte: the shell drops it, so the command that runs is not the one the guard reads.";
  }
  if (depth === 0) command = workerChannelHead(command);
  if (!command.trim()) return null;
  if (depth > WORKER_BASH_MAX_DEPTH) {
    return "Team worker cannot run a command nested this deeply; the guard cannot read it.";
  }
  const reading = bashReading(command);
  const commands = reading.commands;
  const simpleCommands = commands
    .map(bashCommandWords)
    .filter((words) => words.length > 0);
  if (
    simpleCommands.some((words) => words[0].includes(UNREADABLE_WORD))
    && (!quotedWord || quotedTextMayRunTmux(command))
  ) {
    return "Team worker cannot run a command whose name this guard cannot read (quoting, escapes, substitution or env -S).";
  }
  const hasBareTmux = simpleCommands.some(
    (words) => (words[0].split("/").pop() ?? "").toLowerCase() === "tmux",
  );
  // The raw patterns read the command text and each simple command's words joined by a space, so `flock l "tmux" kill-server`
  // reads as `flock l tmux kill-server`, as it does unquoted.
  const joined = commands.map((words) => words.join(" "));
  const matches = (pattern: RegExp): boolean => pattern.test(command) || joined.some((text) => pattern.test(text));
  if (matches(WORKER_BLOCKED_TMUX_PATTERN) || hasBareTmux) {
    return "Team worker cannot run tmux pane/session orchestration commands.";
  }
  if (matches(WORKER_BLOCKED_TEAM_CLI_PATTERN) || simpleCommands.some(isWorkerBlockedTeamSpawn)) {
    return `Team worker cannot run team orchestration commands. Use only \`${formatOmcCliInvocation("team api ... --json")}\`.`;
  }
  if (matches(WORKER_BLOCKED_SKILL_PATTERN)) {
    return "Team worker cannot invoke orchestration skills (`$team`, `$autopilot`, `$ralph`).";
  }
  // Text that a command may run (`watch`, `su -c`), or data such as a commit message, is checked as a command of its own.
  for (const text of reading.texts) {
    const reason = workerBashBlockReason(text, depth + 1, true);
    if (reason) return reason;
  }
  // Commands run through `sh -c`, `eval` and `$(...)` are checked as commands of their own.
  const nested = [
    ...commands.flatMap(bashNestedCommands),
    ...simpleCommands.flatMap(bashNestedCommands),
    ...bashSubstitutionBodies(command),
  ];
  for (const body of nested) {
    const reason = workerBashBlockReason(body, depth + 1);
    if (reason) return reason;
  }
  return null;
}

/**
 * Returns the required camelCase keys for a given hook type.
 * Centralizes key requirements to avoid drift between normalization and validation.
 */
export function requiredKeysForHook(hookType: string): string[] {
  switch (hookType) {
    case "session-end":
    case "subagent-start":
    case "subagent-stop":
    case "pre-compact":
      return ["sessionId", "directory"];
    case "permission-request":
      return ["sessionId", "directory", "toolName"];
    default:
      return [];
  }
}

/**
 * Validates that an input object contains all required fields.
 * Returns true if all required fields are present, false otherwise.
 * Logs missing keys at debug level on failure.
 */
function validateHookInput<T>(
  input: unknown,
  requiredFields: string[],
  hookType?: string,
): input is T {
  if (typeof input !== "object" || input === null) return false;
  const obj = input as Record<string, unknown>;
  const missing = requiredFields.filter(
    (field) => !(field in obj) || obj[field] === undefined,
  );
  if (missing.length > 0) {
    console.error(
      `[hook-bridge] validateHookInput failed for "${hookType ?? "unknown"}": missing keys: ${missing.join(", ")}`,
    );
    return false;
  }
  return true;
}

/**
 * Input format from Claude Code hooks (via stdin)
 */
export interface HookInput {
  /** Session identifier */
  sessionId?: string;
  /** Optional agent name context for routing prompt variants */
  agentName?: string;
  /** Optional model identifier context for routing prompt variants */
  model?: string;
  /** User prompt text */
  prompt?: string;
  /** Message content (alternative to prompt) */
  message?: {
    content?: string;
  };
  /** Message parts (alternative structure) */
  parts?: Array<{
    type: string;
    text?: string;
  }>;
  /** Tool name (for tool hooks) */
  toolName?: string;
  /** Tool input parameters */
  toolInput?: unknown;
  /** Tool output (for post-tool hooks) */
  toolOutput?: unknown;
  /** Working directory */
  directory?: string;
  /** agent_id of the subagent that made this tool call; absent in the main thread */
  agent_id?: string;
}

/**
 * Output format for Claude Code hooks (to stdout)
 */
export interface HookOutput {
  /** Whether to continue with the operation */
  continue: boolean;
  /** 'block' sends `reason` back to a subagent, which keeps working (SubagentStop) */
  decision?: "block";
  /** Optional message to inject into context */
  message?: string;
  /** Reason for blocking (when continue=false) */
  reason?: string;
  /** Modified tool input (for pre-tool hooks) */
  modifiedInput?: unknown;
}

type SerializableHookOutput = HookOutput & {
  suppressOutput?: boolean;
  systemMessage?: string;
  hookSpecificOutput?: Record<string, unknown>;
};

function hasInjectableText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Strip empty hook text fields before serializing to Claude Code.
 *
 * Some hook handlers use empty strings as internal sentinels. Passing those
 * through to the shell hook protocol can create empty system-message/context
 * injections on the next turn, which is especially risky after Task/Agent
 * completion when Claude is deciding whether to continue.
 */
export function sanitizeHookOutputForSerialization(
  output: SerializableHookOutput,
): SerializableHookOutput {
  const sanitized: SerializableHookOutput = { ...output };

  if (!hasInjectableText(sanitized.message)) {
    delete sanitized.message;
  }

  if (!hasInjectableText(sanitized.systemMessage)) {
    delete sanitized.systemMessage;
  }

  const hookSpecificOutput = sanitized.hookSpecificOutput;
  if (hookSpecificOutput && typeof hookSpecificOutput === "object") {
    const nextHookSpecificOutput = { ...hookSpecificOutput };

    if (!hasInjectableText(nextHookSpecificOutput.additionalContext)) {
      delete nextHookSpecificOutput.additionalContext;
    }

    sanitized.hookSpecificOutput =
      Object.keys(nextHookSpecificOutput).length > 0
        ? nextHookSpecificOutput
        : undefined;

    if (!sanitized.hookSpecificOutput) {
      delete sanitized.hookSpecificOutput;
    }
  }

  return sanitized;
}

function isDelegationToolName(toolName: string | undefined): boolean {
  const normalizedToolName = (toolName || "").toLowerCase();
  return normalizedToolName === "task" || normalizedToolName === "agent";
}

/**
 * Hook types that can be processed
 */
export type HookType =
  | "keyword-detector"
  | "stop-continuation"
  | "ralph"
  | "persistent-mode"
  | "session-start"
  | "session-end" // NEW: Cleanup and metrics on session end
  | "pre-tool-use"
  | "post-tool-use"
  | "autopilot"
  | "subagent-start" // NEW: Track agent spawns
  | "subagent-stop" // NEW: Verify agent completion
  | "pre-compact" // NEW: Save state before compaction
  | "permission-request" // NEW: Smart auto-approval
  | "code-simplifier"; // NEW: Auto-simplify recently modified files on Stop

/**
 * Extract prompt text from various input formats
 */
function getPromptText(input: HookInput): string {
  if (input.prompt) {
    return input.prompt;
  }
  if (input.message?.content) {
    return input.message.content;
  }
  if (input.parts) {
    return input.parts
      .filter((p) => p.type === "text" && p.text)
      .map((p) => p.text)
      .join(" ");
  }
  return "";
}

function isExplicitAskSlashInvocation(promptText: string): boolean {
  return /^\s*\/(?:oh-my-claudecode:)?ask\s+(?:claude|codex|gemini|antigravity|agy|grok|cursor|muse|copilot|opencode|blackbox|openhands)\b/i.test(promptText);
}

function activateRalplanStartupState(directory: string, sessionId?: string): void {
  const now = new Date().toISOString();
  writeModeState(
    "ralplan",
    {
      active: true,
      session_id: sessionId,
      current_phase: "ralplan",
      started_at: now,
      awaiting_confirmation: true,
      awaiting_confirmation_set_at: now,
      last_checked_at: now,
    },
    directory,
    sessionId,
  );
}

/**
 * Resolve the on-disk path of the mode-specific state file for a workflow
 * skill. Returns the session-scoped path when a session id is available, else
 * the root path. Used to persist `mode_state_path` on the workflow slot so
 * downstream consumers can locate the mode payload.
 */
function resolveWorkflowSlotModeStatePath(
  directory: string,
  skillName: string,
  sessionId?: string,
): string {
  const paths = getModeStatePaths(directory, skillName, sessionId);
  return paths[0] ?? "";
}

/**
 * Opt-in switch (OMC_SLASH_SEED_AFTER_FILTERS=1): an explicit non-ralplan workflow
 * slash seeds its slot and startup state only after the task-size filter and the
 * ralplan gate kept that mode. Default off, as on dev: the slash seeds before them.
 */
function explicitSlashSeedsAfterFilters(): boolean {
  return process.env.OMC_SLASH_SEED_AFTER_FILTERS === "1";
}

/**
 * Seed (or refresh) a canonical workflow-slot entry in the dual-copy ledger
 * via the only sanctioned helper, `writeSkillActiveStateCopies()`. Returns
 * `true` when at least one copy was written, `false` on best-effort failure.
 */
function seedWorkflowSlotForSkill(
  directory: string,
  skillName: string,
  sessionId: string | undefined,
  source: string,
  parentSkill?: string | null,
): boolean {
  if (!isCanonicalWorkflowSkill(skillName)) return false;
  const normalized = skillName.toLowerCase().replace(/^oh-my-claudecode:/, "");

  try {
    const current = readSkillActiveStateNormalized(directory, sessionId);
    const pruned = pruneExpiredWorkflowSkillTombstones(current);

    // Resolve mode-state file pointers eagerly so downstream readers can
    // locate the mode payload without re-deriving the path.
    const rootStatePath = resolveStatePathSafe("skill-active", directory);
    const sessionStatePath = sessionId
      ? resolveSessionStatePathSafe("skill-active", sessionId, directory)
      : "";
    const modeStatePath = resolveWorkflowSlotModeStatePath(
      directory,
      normalized,
      sessionId,
    );

    const slotData: Partial<ActiveSkillSlot> = {
      session_id: sessionId ?? "",
      mode_state_path: modeStatePath,
      initialized_mode: normalized,
      initialized_state_path: rootStatePath,
      initialized_session_state_path: sessionStatePath,
      source,
    };
    if (parentSkill !== undefined) {
      slotData.parent_skill = parentSkill;
    }

    const next = upsertWorkflowSkillSlot(pruned, normalized, slotData);
    return writeSkillActiveStateCopies(directory, next, sessionId);
  } catch {
    return false;
  }
}

/**
 * Idempotently confirm a workflow slot — refreshes `last_confirmed_at` when
 * the slot is live. No-op when the slot is missing or already tombstoned.
 */
function confirmWorkflowSlot(
  directory: string,
  skillName: string,
  sessionId?: string,
): boolean {
  if (!isCanonicalWorkflowSkill(skillName)) return false;
  const normalized = skillName.toLowerCase().replace(/^oh-my-claudecode:/, "");

  try {
    const current = readSkillActiveStateNormalized(directory, sessionId);
    const slot = current.active_skills[normalized];
    if (!slot || slot.completed_at) return false;
    const next = upsertWorkflowSkillSlot(current, normalized, {
      last_confirmed_at: new Date().toISOString(),
    });
    return writeSkillActiveStateCopies(directory, next, sessionId);
  } catch {
    return false;
  }
}

/**
 * Soft-tombstone a workflow slot on completion. The slot is retained until
 * the TTL pruner removes it, so late-arriving stop hooks see consistent
 * state.
 */
function tombstoneWorkflowSlot(
  directory: string,
  skillName: string,
  sessionId?: string,
): boolean {
  if (!isCanonicalWorkflowSkill(skillName)) return false;
  const normalized = skillName.toLowerCase().replace(/^oh-my-claudecode:/, "");
  try {
    const current = readSkillActiveStateNormalized(directory, sessionId);
    if (!current.active_skills[normalized]) return false;
    const next = markWorkflowSkillCompleted(current, normalized);
    return writeSkillActiveStateCopies(directory, next, sessionId);
  } catch {
    return false;
  }
}

function resolveStatePathSafe(stateName: string, directory: string): string {
  try {
    return resolveSessionStatePaths(stateName, undefined, directory).legacy;
  } catch {
    return "";
  }
}

function resolveSessionStatePathSafe(
  stateName: string,
  sessionId: string,
  directory: string,
): string {
  try {
    return resolveSessionStatePaths(stateName, sessionId, directory).sessionScoped;
  } catch {
    return "";
  }
}

/**
 * Mode-specific seeding entrypoints invoked alongside the workflow slot when
 * the user issues an explicit slash command. Each branch is a no-op when the
 * mode does not require pre-skill state (e.g. `team`, where the team skill
 * itself owns initial state via worker spawning).
 */
async function seedModeStateForExplicitWorkflowSlash(
  skill: string,
  directory: string,
  promptText: string,
  sessionId?: string,
): Promise<void> {
  switch (skill) {
    case "ralplan":
      activateRalplanStartupState(directory, sessionId);
      return;
    case "autopilot":
      await seedAutopilotStartupState(directory, promptText, sessionId);
      return;
    default:
      // ralph / team / deep-interview / self-improve
      // own their state activation inside their own Skill PostToolUse handlers.
      // Pre-Skill seeding for these would clobber existing in-flight state
      // (e.g. nested `autopilot → ralph`); the workflow slot alone is enough
      // to keep stop-hook enforcement from premature termination.
      return;
  }
}

/**
 * Process keyword detection hook
 * Detects magic keywords and returns injection message
 * Also activates persistent state for modes that require it.
 */
async function processKeywordDetector(input: HookInput): Promise<HookOutput> {
  // Team worker guard: prevent keyword detection inside team workers to avoid
  // infinite spawning loops (worker detects "team" -> invokes team skill -> spawns more workers)
  if (teamWorkerIdentityFromEnv()) {
    return { continue: true };
  }

  const promptText = getPromptText(input);
  if (!promptText) {
    return { continue: true };
  }

  if (isRetiredWorkflowSlashInvocation(promptText)) {
    return { continue: true };
  }

  // `/ask <provider> ...` delegates the remainder of the prompt to an
  // external advisor. Do not interpret magic keywords inside that payload as
  // instructions for the current Claude Code session.
  if (isExplicitAskSlashInvocation(promptText)) {
    return { continue: true };
  }

  // Remove code blocks to prevent false positives
  const cleanedText = removeCodeBlocks(promptText);

  const sessionId = input.sessionId;
  const directory = resolveToWorktreeRoot(input.directory);
  const messages: string[] = [];

  // Unified explicit slash invocation handler for active workflow skills.
  // Seeds the workflow slot via the
  // sanctioned dual-copy helper BEFORE the Skill tool fires, and seeds the
  // mode-specific state file when the mode requires pre-Skill state. The
  // ralplan path additionally returns the legacy [RALPLAN INIT] context
  // injection so existing routing tests remain green.
  const explicitSlash = parseExplicitWorkflowSlashInvocation(promptText);
  // Named autopilot workflows are activated atomically by the installed
  // plugin/template hook runtime. This bridge has no equivalent authenticated
  // activation API, so reject every explicit --workflow form before the
  // generic slash and keyword paths can seed legacy autopilot state.
  if (
    explicitSlash?.skill === "autopilot" &&
    /^--workflow(?:\s|$|=)/.test(explicitSlash.args)
  ) {
    return {
      continue: true,
      message:
        "[AUTOPILOT NAMED WORKFLOW UNSUPPORTED] Named workflow activation is unavailable through the TypeScript bridge. State was left unchanged; use the installed keyword-detector hook.",
    };
  }
  if (explicitSlash) {
    // Alias resolver: route slash invocations through Tier-0 mapping, emit once/session warning, retain diagnostics/telemetry.
    // For explicit slash, we record alias telemetry and optionally emit a concise actionable warning.
    // The underlying skill name remains the alias for compatibility (no breaking invocation), but telemetry maps it.
    try {
      const aliasRes = resolveWorkflowInputWithWarning(explicitSlash.skill, sessionId ?? undefined, directory);
      if (aliasRes.warningToEmit && aliasRes.canonical && aliasRes.canonical !== explicitSlash.skill.toLowerCase()) {
        messages.push(aliasRes.warningToEmit);
      }
    } catch {
      // never break slash flow on alias resolver failure
    }
    if (explicitSlash.skill === "ralplan") {
      seedWorkflowSlotForSkill(
        directory,
        explicitSlash.skill,
        sessionId,
        "prompt-submit:explicit-slash",
      );
      await seedModeStateForExplicitWorkflowSlash(
        explicitSlash.skill,
        directory,
        promptText,
        sessionId,
      );
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext:
            `[RALPLAN INIT] Explicit /ralplan invoke detected during UserPromptSubmit.\n` +
            `ralplan state is armed for startup and marked awaiting confirmation, so the stop hook will not block this initialization path.\n` +
            `Proceed immediately with the consensus planning workflow for:\n${promptText}`,
        },
      } as HookOutput & { hookSpecificOutput: Record<string, unknown> };
    }
    // Other workflow slash invocations seed here, before the task-size filter and
    // the ralplan gate, unless OMC_SLASH_SEED_AFTER_FILTERS=1 moves the seed after them.
    if (!explicitSlashSeedsAfterFilters()) {
      seedWorkflowSlotForSkill(
        directory,
        explicitSlash.skill,
        sessionId,
        "prompt-submit:explicit-slash",
      );
      await seedModeStateForExplicitWorkflowSlash(
        explicitSlash.skill,
        directory,
        promptText,
        sessionId,
      );
    }
  }

  // Record prompt submission time in HUD state
  try {
    const hudState = readHudState(directory, input.sessionId) || {
      timestamp: new Date().toISOString(),
      backgroundTasks: [],
    };
    hudState.lastPromptTimestamp = new Date().toISOString();
    hudState.timestamp = new Date().toISOString();
    writeHudState(hudState, directory, input.sessionId);
  } catch {
    // Silent failure - don't break keyword detection
  }

  // Load config for task-size detection settings
  const config = loadConfig();
  const taskSizeConfig = config.taskSizeDetection ?? {};
  const promptPrerequisiteConfig = getPromptPrerequisiteConfig(config);

  // Get all keywords with optional task-size filtering (issue #790)
  const sizeCheckResult = getAllKeywordsWithSizeCheck(cleanedText, {
    enabled: taskSizeConfig.enabled !== false,
    smallWordLimit: taskSizeConfig.smallWordLimit ?? 50,
    largeWordLimit: taskSizeConfig.largeWordLimit ?? 200,
    suppressHeavyModesForSmallTasks:
      taskSizeConfig.suppressHeavyModesForSmallTasks !== false,
  });

  // Apply ralplan-first gate BEFORE task-size suppression (issue #997).
  // Reconstruct the full keyword set so the gate sees execution keywords
  // that task-size suppression may have already removed for small tasks.
  const fullKeywords = [
    ...sizeCheckResult.keywords,
    ...sizeCheckResult.suppressedKeywords,
  ];
  const gateResult = applyRalplanGate(fullKeywords, sanitizeForRalplanGate(promptText));

  let keywords: typeof fullKeywords;
  if (gateResult.gateApplied) {
    // Gate fired: redirect to ralplan (task-size suppression is moot — we're planning, not executing)
    keywords = gateResult.keywords;
    const gated = gateResult.gatedKeywords.join(", ");
    messages.push(
      `[RALPLAN GATE] Redirecting ${gated} → ralplan for scoping.\n` +
        `Tip: add a concrete anchor to run directly next time:\n` +
        `  \u2022 "ralph fix the bug in src/auth.ts"  (file path)\n` +
        `  \u2022 "ralph implement #42"               (issue number)\n` +
        `  \u2022 "ralph fix processKeyword"           (symbol name)\n` +
        `Or prefix with \`force:\` / \`!\` to bypass.`,
    );
  } else {
    // Gate did not fire: use task-size-suppressed result as normal
    keywords = sizeCheckResult.keywords;

    // Notify user when heavy modes were suppressed for a small task
    if (
      sizeCheckResult.suppressedKeywords.length > 0 &&
      sizeCheckResult.taskSizeResult
    ) {
      const suppressed = sizeCheckResult.suppressedKeywords.join(", ");
      const reason = sizeCheckResult.taskSizeResult.reason;
      messages.push(
        `[TASK-SIZE: SMALL] Heavy orchestration mode(s) suppressed: ${suppressed}.\n` +
          `Reason: ${reason}\n` +
          `Running directly without heavy agent stacking. ` +
          `Prefix with \`quick:\`, \`simple:\`, or \`tiny:\` to always use lightweight mode. ` +
          `Use explicit mode keywords (e.g. \`ralph\`) only when you need full orchestration.`,
      );
    }
  }

  // Opt-in (OMC_SLASH_SEED_AFTER_FILTERS=1): arm the slot and seed startup state only when
  // the task-size filter and the ralplan gate did not drop that mode for this prompt.
  // A dropped slash still runs its Skill: the PreToolUse Skill handler re-arms the
  // workflow slot when that Skill fires, but startup state (autopilot, ralph loop)
  // is not seeded here. Default off: the early seed above applies.
  if (explicitSlash && explicitSlash.skill !== "ralplan" && explicitSlashSeedsAfterFilters()) {
    const droppedModes: string[] = [
      ...sizeCheckResult.suppressedKeywords,
      ...(gateResult.gateApplied ? gateResult.gatedKeywords : []),
    ];
    if (!droppedModes.includes(explicitSlash.skill)) {
      seedWorkflowSlotForSkill(
        directory,
        explicitSlash.skill,
        sessionId,
        "prompt-submit:explicit-slash",
      );
      await seedModeStateForExplicitWorkflowSlash(
        explicitSlash.skill,
        directory,
        promptText,
        sessionId,
      );
    }
  }

  // Jev shadow point (issue #3669): record the intent comparison for later
  // eval.
  // Fire-and-forget for shadow/off mode; awaited for active mode.
  void recordIntentShadow(cleanedText).catch(() => {});

  const promptPrerequisiteParse = parsePromptPrerequisiteSections(promptText, promptPrerequisiteConfig);
  const executionKeywords = fullKeywords.filter((keywordType) =>
    promptPrerequisiteConfig.executionKeywords.includes(keywordType),
  );
  if (shouldEnforcePromptPrerequisites(executionKeywords, promptPrerequisiteParse, promptPrerequisiteConfig)) {
    const state = activatePromptPrerequisiteState(
      directory,
      sessionId,
      executionKeywords,
      promptPrerequisiteParse,
    );
    if (state) {
      messages.push(buildPromptPrerequisiteReminder(state));
    }
  } else if (executionKeywords.length > 0) {
    clearPromptPrerequisiteState(directory, sessionId);
  }

  const sanitizedText = sanitizeForKeywordDetection(cleanedText);
  if (NON_LATIN_SCRIPT_PATTERN.test(sanitizedText)) {
    messages.push(PROMPT_TRANSLATION_MESSAGE);
  }

  // Alias resolver: concise actionable warning once/session, diagnostics retain full mapping.
  // Telemetry/receipts are recorded inside resolveWorkflowInputWithWarning; explicit slash
  // invocations are also covered via the invocation path below. For keyword-detected paths,
  // emit at most one alias warning per detected keyword (deduped per session).
  {
    const aliasWarnings: string[] = [];
    for (const kw of keywords) {
      // normalize to resolver input form (keyword detector already lowercases)
      const res = resolveWorkflowInputWithWarning(kw, sessionId ?? undefined, directory);
      if (res.warningToEmit) aliasWarnings.push(res.warningToEmit);
      // also handle explicit release via keyword-like "release" if ever surfaced as keyword — defensive
    }
    // Dedupe alias warnings across multiple keywords that map to same canonical
    const uniqueAliasWarnings = [...new Set(aliasWarnings)];
    for (const w of uniqueAliasWarnings) {
      messages.push(w);
    }
  }

  // Wake OpenClaw gateway for keyword-detector (non-blocking, fires for all prompts). The off-record command
  // prompt itself sends nothing, so the prompt is passed to the gate; the wake gate sees no prompt.
  if (input.sessionId && !isOffRecordEgress({ sessionId: input.sessionId, prompt: promptText })) {
    _openclaw.wake("keyword-detector", {
      sessionId: input.sessionId,
      projectPath: directory,
      prompt: cleanedText,
    });
  }

  if (keywords.length === 0) {
    if (messages.length > 0) {
      return { continue: true, message: messages.join("\n\n---\n\n") };
    }
    return { continue: true };
  }

  // Process each keyword and collect messages
  for (const keywordType of keywords) {
    switch (keywordType) {
      case "ralph": {
        // Lazy-load ralph module
        const {
          createRalphLoopHook,
          detectCriticModeFlag,
          stripCriticModeFlag,
        } = await import("./ralph/index.js");

        const criticMode = detectCriticModeFlag(promptText) ?? undefined;
        const cleanPrompt = stripCriticModeFlag(promptText);

        // Activate Ralph state.
        const hook = createRalphLoopHook(directory);
        const started = hook.startLoop(
          sessionId,
          cleanPrompt,
          {
            ...(criticMode ? { criticMode } : {}),
          },
        );
        if (started) {
          markModeAwaitingConfirmation(directory, sessionId, 'ralph');
        }

        messages.push(RALPH_MESSAGE);
        break;
      }

      case "deepsearch":
        messages.push(SEARCH_MESSAGE);
        break;

      case "analyze":
        messages.push(ANALYZE_MESSAGE);
        break;

      case "tdd":
        messages.push(TDD_MESSAGE);
        break;

      case "code-review":
        messages.push(CODE_REVIEW_MESSAGE);
        break;

      case "security-review":
        messages.push(SECURITY_REVIEW_MESSAGE);
        break;

      // For modes without dedicated message constants, return generic activation message
      // These are handled by UserPromptSubmit hook for skill invocation
      case "cancel":
      case "autopilot":
      case "ralplan":
      case "deep-interview":
        if (keywordType === "autopilot") {
          await seedAutopilotStartupState(directory, cleanedText, sessionId);
        } else if (keywordType === "ralplan") {
          seedRalplanStartupState(directory, sessionId);
        }
        messages.push(
          `[MODE: ${keywordType.toUpperCase()}] Skill invocation handled by UserPromptSubmit hook.`,
        );
        break;

      case "codex":
      case "gemini":
      case "cursor":
      case "antigravity": {
        const teamStartCommand = formatOmcCliInvocation(`team N:${keywordType} --task "<task from user message>"`);
        messages.push(
          `[MAGIC KEYWORD: team]\n` +
            `User intent: delegate to ${keywordType} CLI workers via ${formatOmcCliInvocation('team')}.\n` +
            `Agent type: ${keywordType}. Parse N from user message (default 1).\n` +
            `Invoke: ${teamStartCommand}`,
        );
        break;
      }

      default:
        // Skip unknown keywords
        break;
    }
  }

  // Return combined message with delimiter
  if (messages.length === 0) {
    return { continue: true };
  }

  return {
    continue: true,
    message: messages.join("\n\n---\n\n"),
  };
}

/**
 * Process stop continuation hook (legacy path).
 * Always returns continue: true — real enforcement is in processPersistentMode().
 */
async function processStopContinuation(_input: HookInput): Promise<HookOutput> {
  // Always allow stop - no hard blocking
  return { continue: true };
}

/**
 * Process persistent mode hook (enhanced stop continuation)
 * Unified handler for ralph and todo-continuation.
 *
 * NOTE: The legacy `processRalph` function was removed in issue #1058.
 * Ralph is now handled exclusively by `checkRalphLoop` inside
 * `persistent-mode/index.ts`, which has richer logic (PRD checks,
 * team pipeline coordination, tool-error injection, cancel caching,
 * architect rejection handling).
 */
async function processPersistentMode(input: HookInput): Promise<HookOutput> {
  const rawSessionId = (input as Record<string, unknown>).session_id as
    | string
    | undefined;
  const sessionId = input.sessionId ?? rawSessionId;
  const directory = resolveToWorktreeRoot(input.directory);

  // Lazy-load persistent-mode and todo-continuation modules
  const {
    checkPersistentModes,
    createHookOutput,
    shouldWakeOpenClawOnStop,
    shouldSendIdleNotification,
    recordIdleNotificationSent,
  } = await import("./persistent-mode/index.js");
  const { isExplicitCancelCommand, isAuthenticationError } =
    await import("./todo-continuation/index.js");

  // Extract stop context for abort detection (supports both camelCase and snake_case)
  const stopContext: StopContext = {
    stop_reason: (input as Record<string, unknown>).stop_reason as
      | string
      | undefined,
    stopReason: (input as Record<string, unknown>).stopReason as
      | string
      | undefined,
    end_turn_reason: (input as Record<string, unknown>).end_turn_reason as
      | string
      | undefined,
    endTurnReason: (input as Record<string, unknown>).endTurnReason as
      | string
      | undefined,
    user_requested: (input as Record<string, unknown>).user_requested as
      | boolean
      | undefined,
    userRequested: (input as Record<string, unknown>).userRequested as
      | boolean
      | undefined,
    prompt: input.prompt,
    tool_name: (input as Record<string, unknown>).tool_name as
      | string
      | undefined,
    toolName: input.toolName,
    tool_input: (input as Record<string, unknown>).tool_input,
    toolInput: input.toolInput,
    reason: (input as Record<string, unknown>).reason as string | undefined,
    transcript_path: (input as Record<string, unknown>).transcript_path as
      | string
      | undefined,
    transcriptPath: (input as Record<string, unknown>).transcriptPath as
      | string
      | undefined,
    stop_hook_active: (input as Record<string, unknown>).stop_hook_active as
      | boolean
      | undefined,
  };

  const result = await checkPersistentModes(sessionId, directory, stopContext);
  const output = createHookOutput(result);

  // Skip legacy bridge.ts team enforcement if persistent-mode already
  // handled this stop event (or intentionally emitted a stop message).
  // Prevents mixed/double continuation prompts across modes.
  if (result.mode !== "none" || Boolean(output.message)) {
    return output;
  }

  const teamState = readTeamStagedState(directory, sessionId);
  if (
    !teamState ||
    teamState.active !== true ||
    isTeamStateTerminal(teamState)
  ) {
    writeTeamStopBreakerCount(directory, sessionId, 0);
    // No persistent mode and no active team — Claude is truly idle.
    // Send session-idle notification (non-blocking) unless this was a user abort or context limit.
    if (result.mode === "none" && sessionId) {
      const isAbort =
        stopContext.user_requested === true ||
        stopContext.userRequested === true;
      const isContextLimit =
        stopContext.stop_reason === "context_limit" ||
        stopContext.stopReason === "context_limit";
      if (!isAbort && !isContextLimit) {
        // Per-session cooldown: prevent notification spam when the session idles repeatedly.
        // Uses session-scoped state so one session does not suppress another.
        const stateDir = getStateDir(directory);
        const { getIdleNotificationRepoState } = await import("./persistent-mode/idle-repo-state.js");
        const idleRepoState = getIdleNotificationRepoState(directory);
        if (shouldWakeOpenClawOnStop(stateDir, sessionId, idleRepoState)) {
          _openclaw.wake("stop", { sessionId, projectPath: directory });
        }
        // An off-record session sends no idle notification and records no cooldown for it.
        if (!isOffRecordEgress({ sessionId }) && !teamWorkerIdleNoticeOff() && shouldSendIdleNotification(stateDir, sessionId, idleRepoState)) {
          recordIdleNotificationSent(stateDir, sessionId, idleRepoState);
          dispatchNotificationInBackground("session-idle", {
            sessionId,
            projectPath: directory,
            profileName: process.env.OMC_NOTIFY_PROFILE,
          });
        }
      }

      // IMPORTANT: Do NOT clean up reply-listener/session-registry on Stop hooks.
      // Stop can fire for normal "idle" turns while the session is still active.
      // Reply cleanup is handled in the true SessionEnd hook only.
    }
    return output;
  }

  // Explicit cancel should suppress team continuation prompts.
  if (isExplicitCancelCommand(stopContext)) {
    writeTeamStopBreakerCount(directory, sessionId, 0);
    return output;
  }

  // Auth failures (401/403/expired OAuth) should not inject Team continuation.
  // Otherwise stop hooks can force a retry loop while credentials are invalid.
  if (isAuthenticationError(stopContext)) {
    writeTeamStopBreakerCount(directory, sessionId, 0);
    return output;
  }

  const stage = getTeamStageForEnforcement(teamState);
  if (!stage) {
    // Fail-open for missing/corrupt/unknown phase/state values.
    writeTeamStopBreakerCount(directory, sessionId, 0);
    return output;
  }

  const newBreakerCount = readTeamStopBreakerCount(directory, sessionId) + 1;
  if (newBreakerCount > TEAM_STOP_BLOCKER_MAX) {
    // Circuit breaker: never allow infinite stop-hook blocking loops.
    writeTeamStopBreakerCount(directory, sessionId, 0);
    return output;
  }
  writeTeamStopBreakerCount(directory, sessionId, newBreakerCount);

  const stagePrompt = getTeamStagePrompt(stage);
  const teamName = teamState.team_name || teamState.teamName || "team";
  const currentMessage = output.message ? `${output.message}\n` : "";

  return {
    ...output,
    continue: false,
    message: `${currentMessage}<team-stage-continuation>

[TEAM MODE CONTINUATION]

Team "${teamName}" is currently in stage: ${stage}
${stagePrompt}

While stage state is active and non-terminal, keep progressing the staged workflow.
When team verification passes or cancel is requested, allow terminal cleanup behavior.

</team-stage-continuation>

---

`,
  };
}

/**
 * Process session start hook
 * Restores persistent mode states and injects context if needed
 */
async function processSessionStart(input: HookInput): Promise<HookOutput> {
  const sessionId = input.sessionId;
  const directory = resolveToWorktreeRoot(input.directory);

  const transcript = input as { transcriptPath?: unknown; transcript_path?: unknown };
  writeSessionStartedMarker(directory, sessionId, transcript.transcriptPath ?? transcript.transcript_path);
  await reconcileAbandonedSessionStarts(directory, sessionId);
  void import('./session-end/worker.js')
    .then(({ reconcileSessionEndJobs }) => reconcileSessionEndJobs(directory))
    .catch(() => undefined);

  // Lazy-load session-start dependencies
  const { initSilentAutoUpdate } = await import("../features/auto-update.js");
  const { readAutopilotState } = await import("./autopilot/index.js");
  const { checkIncompleteTodos } = await import("./todo-continuation/index.js");
  const { buildAgentsOverlay } = await import("./agents-overlay.js");

  // An off-record session sends nothing: the marker is read once and gates the auto-update check, the notification, the OpenClaw wake and the reply listener below.
  const offRecord = offRecordMarkedSync(sessionId);

  // Trigger silent auto-update check (non-blocking, checks config internally)
  if (!offRecord) initSilentAutoUpdate();

  // Send session-start notification and wake OpenClaw gateway (non-blocking, swallows errors)
  if (sessionId && !offRecord) {
    dispatchNotificationInBackground("session-start", {
      sessionId,
      projectPath: directory,
      profileName: process.env.OMC_NOTIFY_PROFILE,
    });
    // Wake OpenClaw gateway for session-start (non-blocking)
    _openclaw.wake("session-start", { sessionId, projectPath: directory });
  }

  // Start reply listener daemon if configured (non-blocking, swallows errors)
  if (sessionId && !offRecord) {
    Promise.all([
      import("../notifications/reply-listener.js"),
      import("../notifications/config.js"),
      import("../features/service/status.js"),
    ])
      .then(
        ([
          { startReplyListener },
          { getReplyListenerConfig },
          { serviceOwns },
        ]) => {
          const daemonConfig = getReplyListenerConfig();
          if (!daemonConfig) return;
          // A service that runs the reply listener owns it: no second listener while the service is alive or between its children.
          if (serviceOwns("reply-listener")) return;
          startReplyListener(daemonConfig);
        },
      )
      .catch(() => {});
  }

  const messages: string[] = [];

  // Inject startup codebase map (issue #804) — first context item so agents orient quickly
  try {
    const overlayResult = buildAgentsOverlay(directory);
    if (overlayResult.message) {
      messages.push(overlayResult.message);
    }
  } catch {
    // Non-blocking: codebase map failure must never break session start
  }

  // Check for active autopilot state - only restore if it belongs to this session
  const autopilotState = readAutopilotState(directory, sessionId);
  if (autopilotState?.active && autopilotState.session_id === sessionId) {
    messages.push(`<session-restore>

[AUTOPILOT MODE RESTORED]

You have an active autopilot session from ${autopilotState.started_at}.
Original idea: ${autopilotState.originalIdea}
Current phase: ${autopilotState.phase}

Treat this as prior-session context only. Prioritize the user's newest request, and resume autopilot only if the user explicitly asks to continue it.

</session-restore>

---

`);
  }

  const ralplanState = readModeState<Record<string, unknown>>("ralplan", directory, sessionId);
  if (ralplanState?.active === true && ralplanState.session_id === sessionId) {
    const ralplanPhase =
      typeof ralplanState.current_phase === "string"
        ? ralplanState.current_phase
        : typeof ralplanState.phase === "string"
          ? ralplanState.phase
          : typeof ralplanState.status === "string"
            ? ralplanState.status
            : "ralplan";
    const restoreStatus =
      ralplanState.awaiting_confirmation === true
        ? "awaiting skill confirmation"
        : "active";

    messages.push(`<session-restore>

[RALPLAN MODE RESTORED]

You have an active ralplan consensus planning session from ${ralplanState.started_at ?? "an earlier turn"}.
Current phase: ${ralplanPhase}
Status: ${restoreStatus}

Treat this as prior-session context only. Prioritize the user's newest request, and resume ralplan only if the user explicitly asks to continue it.

</session-restore>

---

`);
  }

  const teamState = readTeamStagedState(directory, sessionId);
  if (teamState?.active) {
    const teamName = teamState.team_name || teamState.teamName || "team";
    const stage = getTeamStage(teamState);

    if (isTeamStateTerminal(teamState)) {
      messages.push(`<session-restore>

[TEAM MODE TERMINAL STATE DETECTED]

Team "${teamName}" stage state is terminal (${stage}).
If this is expected, run normal cleanup/cancel completion flow and clear stale Team state files.

</session-restore>

---

`);
    } else {
      messages.push(`<session-restore>

[TEAM MODE RESTORED]

You have an active Team staged run for "${teamName}".
Current stage: ${stage}
${getTeamStagePrompt(stage)}

Treat this as prior-session context only. Prioritize the user's newest request, and resume the staged Team workflow only if the user explicitly asks to continue it.

</session-restore>

---

`);
    }
  }

  // Load root AGENTS.md if it exists (deepinit output - issue #613)
  const agentsMdPath = join(directory, "AGENTS.md");
  if (existsSync(agentsMdPath)) {
    try {
      let agentsContent = compactOmcStartupGuidance(
        readFileSync(agentsMdPath, "utf-8"),
      ).trim();
      if (agentsContent) {
        // Truncate to ~5000 tokens (20000 chars) to avoid context bloat
        const MAX_AGENTS_CHARS = 20000;
        if (agentsContent.length > MAX_AGENTS_CHARS) {
          agentsContent = agentsContent.slice(0, MAX_AGENTS_CHARS);
        }
        // Security: wrap untrusted file content to prevent prompt injection
        const wrappedContent = wrapUntrustedFileContent(
          agentsMdPath,
          agentsContent,
        );
        messages.push(`<session-restore>

[ROOT AGENTS.md LOADED]

The following project documentation was generated by deepinit to help AI agents understand the codebase:

${wrappedContent}

</session-restore>

---

`);
      }
    } catch {
      // Skip if file can't be read
    }
  }

  // Check for incomplete todos
  const todoResult = await checkIncompleteTodos(sessionId, directory);
  if (todoResult.count > 0) {
    messages.push(`<session-restore>

[PENDING TASKS DETECTED]

You have ${todoResult.count} incomplete tasks from a previous session.
Please continue working on these tasks.

</session-restore>

---

`);
  }

  // Bedrock/Vertex/proxy override: tell the LLM not to pass model on Task calls.
  // This prevents the LLM from following the static CLAUDE.md instruction
  // "Pass model on Task calls: haiku, sonnet, opus" which produces invalid
  // model IDs on non-standard providers. (issues #1135, #1201)
  try {
    const sessionConfig = loadConfig();
    if (sessionConfig.routing?.forceInherit) {
      messages.push(`<system-reminder>

[MODEL ROUTING OVERRIDE — NON-STANDARD PROVIDER DETECTED]

This environment uses a non-standard model provider (AWS Bedrock, Google Vertex AI, or a proxy such as CC Switch / LiteLLM).

How to pass \`model\` on Task/Agent calls:
- Prefer a tier alias: \`model: "sonnet"\`, \`model: "opus"\`, \`model: "haiku"\`, or \`model: "fable"\` (Claude Fable 5, above Opus). OMC's pre-tool enforcer resolves these to provider-safe IDs when one of these env vars is set: \`ANTHROPIC_DEFAULT_SONNET_MODEL\` (and siblings \`ANTHROPIC_DEFAULT_OPUS_MODEL\` / \`ANTHROPIC_DEFAULT_HAIKU_MODEL\` / \`ANTHROPIC_DEFAULT_FABLE_MODEL\`), \`CLAUDE_CODE_BEDROCK_SONNET_MODEL\` (and siblings \`CLAUDE_CODE_BEDROCK_OPUS_MODEL\` / \`CLAUDE_CODE_BEDROCK_HAIKU_MODEL\` / \`CLAUDE_CODE_BEDROCK_FABLE_MODEL\`), or \`OMC_SUBAGENT_MODEL\`.
- If none of those env vars are configured, the enforcer will deny the tier alias with an env-var configuration hint — set one of them in your \`settings.json\` env or shell profile.
- The enforcer denies tier aliases it cannot resolve. It also denies provider-specific IDs that carry a \`[1m]\` context-window suffix or otherwise fail subagent-safe validation (sub-agents cannot inherit \`[1m]\`). Valid provider-specific IDs without extended-context suffixes are allowed.

When the session model carries a \`[1m]\` suffix, passing an explicit \`model\` is REQUIRED — omitting it will be denied (sub-agents cannot inherit the \`[1m]\` suffix). Use a tier alias (requires resolver env vars above); the Agent tool schema does not accept provider-specific IDs, so tier aliases are the only valid option.

When the session model has no \`[1m]\` suffix, omitting \`model\` is safe UNLESS a custom sub-agent definition pins a bare Anthropic model ID (e.g. \`model: claude-sonnet-4-6\` in agent frontmatter). When resolver env vars are configured, the enforcer will deny that call with tier-alias guidance; when they are absent, the call is not denied by the enforcer but will fail at the provider. Either way, custom sub-agents should pin tier aliases (not bare Anthropic IDs) in their frontmatter. Shipped OMC agents already do this and are unaffected.

The CLAUDE.md instruction "Pass model on Task calls: haiku, sonnet, opus" applies here — subject to the resolution prerequisites above.

</system-reminder>`);
    }
  } catch {
    // Non-blocking: config load failure must never break session start
  }

  if (messages.length > 0) {
    return {
      continue: true,
      message: buildSessionStartAdditionalContext(messages),
    };
  }

  return { continue: true };
}

type AskUserQuestionToolOption = {
  label?: unknown;
  value?: unknown;
  description?: unknown;
};

type AskUserQuestionToolPrompt = {
  question?: unknown;
  header?: unknown;
  options?: AskUserQuestionToolOption[];
  allow_other?: unknown;
  allowOther?: unknown;
  other_label?: unknown;
  otherLabel?: unknown;
  multiSelect?: unknown;
  multi_select?: unknown;
};

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function extractAskUserQuestionPrompts(toolInput: unknown) {
  const input = toolInput as { questions?: AskUserQuestionToolPrompt[] } | undefined;
  const questions = Array.isArray(input?.questions) ? input.questions : [];

  return questions
    .map((question) => {
      if (!question || typeof question !== "object") return null;
      const questionText = stringOrUndefined(question.question);
      if (!questionText) return null;

      const rawOptions = Array.isArray(question.options) ? question.options : [];
      const options = rawOptions
        .map((option) => {
          if (!option || typeof option !== "object") return null;
          const label = stringOrUndefined(option.label);
          if (!label) return null;
          const value = stringOrUndefined(option.value);
          const description = stringOrUndefined(option.description);
          return {
            label,
            ...(value ? { value } : {}),
            ...(description ? { description } : {}),
          };
        })
        .filter((option): option is { label: string; value?: string; description?: string } => option !== null);

      const allowOther = question.allowOther ?? question.allow_other;
      const otherLabel = stringOrUndefined(question.otherLabel ?? question.other_label);
      const multiSelect = question.multiSelect ?? question.multi_select;

      const header = stringOrUndefined(question.header);

      return {
        question: questionText,
        ...(header ? { header } : {}),
        options,
        allowOther: allowOther === false ? false : true,
        otherLabel: otherLabel ?? "Other",
        multiSelect: multiSelect === true,
      };
    })
    .filter((question): question is NonNullable<typeof question> => question !== null);
}

/**
 * Fire-and-forget notification for AskUserQuestion (issue #597).
 * Extracted for testability; the dynamic import makes direct assertion
 * on the notify() call timing-sensitive, so tests spy on this wrapper instead.
 */
export function dispatchAskUserQuestionNotification(
  sessionId: string,
  directory: string,
  toolInput: unknown,
): void {
  const prompts = extractAskUserQuestionPrompts(toolInput);
  const questionText =
    prompts
      .map((q) => q.question)
      .filter(Boolean)
      .join("; ") || "User input requested";

  dispatchNotificationInBackground("ask-user-question", {
    sessionId,
    projectPath: directory,
    question: questionText,
    askUserQuestionPrompts: prompts,
    profileName: process.env.OMC_NOTIFY_PROFILE,
  });
}

/** @internal Object wrapper so tests can spy on the dispatch call. */
export const _notify = {
  askUserQuestion: dispatchAskUserQuestionNotification,
};

/**
 * @internal Object wrapper for OpenClaw gateway dispatch.
 * Mirrors the _notify pattern for testability (tests spy on _openclaw.wake
 * instead of mocking dynamic imports).
 *
 * Fire-and-forget: the lazy import + double .catch() ensures OpenClaw
 * never blocks hooks or surfaces errors.
 */
export const _openclaw = {
  wake: wakeOpenClawForHook,
};

/**
 * Process pre-tool-use hook
 * Checks delegation enforcement and tracks background tasks
 */
function processPreToolUse(input: HookInput): HookOutput {
  const directory = resolveToWorktreeRoot(input.directory);
  const teamWorkerIdentity = teamWorkerIdentityFromEnv();
  const promptPrerequisiteConfig = getPromptPrerequisiteConfig(loadConfig());

  if (teamWorkerIdentity) {
    if (isDelegationToolName(input.toolName)) {
      return {
        continue: false,
        reason: "team-worker-task-blocked",
        message: `Worker ${teamWorkerIdentity} is not allowed to spawn/delegate Task tool calls. Execute directly in worker context.`,
      };
    }

    if (input.toolName === "Skill") {
      const skillName = getInvokedSkillName(input.toolInput) ?? "unknown";
      return {
        continue: false,
        reason: "team-worker-skill-blocked",
        message: `Worker ${teamWorkerIdentity} cannot invoke Skill(${skillName}) in team-worker mode.`,
      };
    }

    if (isShellCommandCall(input.toolName, input.toolInput)) {
      const command =
        (input.toolInput as { command?: string } | undefined)?.command ?? "";
      const reason = workerBashBlockReason(command);
      if (reason) {
        return {
          continue: false,
          reason: "team-worker-bash-blocked",
          message: `${reason}\nCommand blocked: ${command}`,
        };
      }
    }
  }

  // Check delegation enforcement FIRST — material delegation/security
  // boundaries remain hard per owner direction; only duplicated
  // injection/procedure (prompt prerequisites) collapses to advisory
  // behind the dispatcher. Routing/instrumentation exceptions fail open,
  // handler-produced block/deny results propagate unchanged.
  const enforcementResult = processOrchestratorPreTool({
    toolName: input.toolName || "",
    toolInput: (input.toolInput as Record<string, unknown>) || {},
    sessionId: input.sessionId,
    directory,
  });

  if (!enforcementResult.continue) {
    return {
      continue: false,
      reason: enforcementResult.reason,
      message: enforcementResult.message,
    };
  }


  const preToolMessages = enforcementResult.message
    ? [enforcementResult.message]
    : [];
  let modifiedToolInput: Record<string, unknown> | undefined;

  // Check blocking BEFORE recording progress — otherwise a denied tool
  // (e.g. Edit) that also matches a prerequisite would have its progress
  // persisted even though the tool never actually executed.
  // Under dispatcher cutover (#3708) ordinary prompt prerequisites are
  // advisory — collapsed behind the dispatcher per owner direction; only
  // material-risk families stay hard. Preserve hookSpecificOutput deny only
  // when PreToolUse is not in cutover (rollback) so hard permission/security
  // semantics remain; otherwise demote to an advisory warning.
  const promptPrerequisiteState = readPromptPrerequisiteState(directory, input.sessionId);
  if (
    promptPrerequisiteState?.active
    && isPromptPrerequisiteBlockingTool(input.toolName, promptPrerequisiteConfig)
  ) {
    if (shouldLoosenOrdinaryEnforcement('PreToolUse')) {
      const advisoryReason = buildPromptPrerequisiteDenyReason(promptPrerequisiteState, input.toolName);
      preToolMessages.push(`[ADVISORY] ${advisoryReason}`);
      recordDispatchTelemetry({
        schemaVersion: 1,
        event: 'PreToolUse',
        hookType: 'pre-tool-use',
        hookId: 'PreToolUse:*:prompt-prerequisites',
        riskClass: 'advisory',
        failMode: 'fail-open',
        appliedDecision: 'advisory',
        durationMs: 0,
        verdict: 'advisory-demoted',
        recordedAt: new Date().toISOString(),
      }, directory);
    } else {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: buildPromptPrerequisiteDenyReason(promptPrerequisiteState, input.toolName),
        },
      } as HookOutput & { hookSpecificOutput: Record<string, unknown> };
    }
  }


  const promptPrerequisiteProgress = recordPromptPrerequisiteProgress(
    directory,
    input.sessionId,
    input.toolName,
    input.toolInput,
  );

  if (promptPrerequisiteProgress?.isComplete) {
    preToolMessages.push(
      "[PROMPT PREREQUISITES COMPLETE] Required context tools/files were read. Editing and agent delegation are unblocked.",
    );
  }

  // NOTE: DEAD CODE in production — kept only for Vitest-driven regression coverage.
  // Production PreToolUse is wired in `hooks/hooks.json` to
  // `scripts/pre-tool-enforcer.mjs` (NOT this bridge). This block is reachable
  // only via `processHook('pre-tool-use', ...)` which is called from tests under
  // src/**/__tests__/. The emitted message here is kept wording-aligned with the
  // enforcer to prevent accidental drift, but must NOT be relied on to shape LLM
  // behavior in production. Tracked for deletion — see the Open Questions entry
  // at `.omc/plans/open-questions.md` under the model-routing alignment section.
  // Force-inherit: deny Task/Agent calls that carry a `model` parameter when
  // forceInherit is enabled (Bedrock, Vertex, CC Switch, etc.).
  // Claude Code's hook protocol does not support modifiedInput, so we cannot
  // silently strip the model. Instead, deny the call so Claude retries without
  // the model param, letting agents inherit the parent session's model.
  // (issues #1135, #1201, #1415)
  if (isDelegationToolName(input.toolName)) {
    const originalInput = input.toolInput as
      | Record<string, unknown>
      | undefined;
    const inputModel = originalInput?.model;

    if (inputModel) {
      const config = loadConfig();
      if (config.routing?.forceInherit) {
        // Use permissionDecision:"deny" — the only PreToolUse mechanism
        // Claude Code supports for blocking a specific tool call with
        // feedback. modifiedInput is NOT supported by the hook protocol.
        const denyReason = `[MODEL ROUTING] This environment uses a non-standard provider (Bedrock/Vertex/proxy). Omit the \`model\` parameter on ${input.toolName} calls so agents inherit the parent session's model. The model "${inputModel}" was rejected.`;
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: denyReason,
          },
        } as HookOutput & { hookSpecificOutput: Record<string, unknown> };
      }
    }
  }

  if (isDelegationToolName(input.toolName)) {
    const originalTaskInput = input.toolInput as
      | Record<string, unknown>
      | undefined;

    if (originalTaskInput?.run_in_background === true) {
      const subagentType =
        typeof originalTaskInput.subagent_type === "string"
          ? originalTaskInput.subagent_type
          : undefined;
      const permissionFallback = getBackgroundTaskPermissionFallback(
        directory,
        subagentType,
      );

      if (permissionFallback.shouldFallback) {
        const reason = `[BACKGROUND PERMISSIONS] ${subagentType || "This background agent"} may need ${permissionFallback.missingTools.join(", ")} permissions, but background agents cannot request interactive approval. Re-run without \`run_in_background=true\` or pre-approve ${permissionFallback.missingTools.join(", ")} in Claude Code settings.`;
        return {
          continue: false,
          reason,
          message: reason,
        };
      }
    }
  }

  if (input.toolName === "Bash") {
    const originalBashInput = input.toolInput as
      | Record<string, unknown>
      | undefined;
    const nextBashInput = originalBashInput ? { ...originalBashInput } : {};

    if (nextBashInput.run_in_background === true) {
      const command =
        typeof nextBashInput.command === "string"
          ? nextBashInput.command
          : undefined;
      const permissionFallback = getBackgroundBashPermissionFallback(
        directory,
        command,
      );

      if (permissionFallback.shouldFallback) {
        const reason =
          "[BACKGROUND PERMISSIONS] This Bash command is not auto-approved for background execution. Re-run without `run_in_background=true` or pre-approve the command in Claude Code settings.";
        return {
          continue: false,
          reason,
          message: reason,
        };
      }
    }
  }

  // Notify when AskUserQuestion is about to execute (issue #597)
  // Fire-and-forget: notify users that input is needed BEFORE the tool blocks
  if (input.toolName === "AskUserQuestion" && input.sessionId && !isOffRecordEgress({ sessionId: input.sessionId })) {
    _notify.askUserQuestion(input.sessionId, directory, input.toolInput);
    // Wake OpenClaw gateway for ask-user-question (non-blocking)
    _openclaw.wake("ask-user-question", {
      sessionId: input.sessionId,
      projectPath: directory,
      question: (() => {
        const ti = input.toolInput as
          | { questions?: Array<{ question?: string }> }
          | undefined;
        return (
          ti?.questions
            ?.map((q) => (q && typeof q === "object" ? q.question || "" : ""))
            .filter(Boolean)
            .join("; ") || ""
        );
      })(),
    });
  }

  // Activate skill state when Skill tool is invoked (issue #1033)
  // This writes skill-active-state.json so the Stop hook can prevent premature
  // session termination while a skill is executing.
  // Pass rawSkillName so writeSkillActiveState can distinguish OMC built-in
  // skills from project custom skills with the same name (issue #1581).
  if (input.toolName === "Skill") {
    const skillName = getInvokedSkillName(input.toolInput);
    if (skillName) {
      const rawSkillName = getRawSkillName(input.toolInput);
      // Other plugins' namespaces can share OMC skill names (my-plugin:ralph), so
      // they may not move OMC mode state or workflow slots. Bare names and the
      // oh-my-claudecode:/omc: namespaces still do, as on dev.
      const isOmcSkill = isOmcSkillInvocation(rawSkillName);
      // Use the statically-imported synchronous write so it completes before
      // the Stop hook can fire. The previous fire-and-forget .then() raced with
      // the Stop hook in short-lived processes.
      try {
        writeSkillActiveState(directory, skillName, input.sessionId, rawSkillName);
        if (isOmcSkill) confirmSkillModeStates(directory, skillName, input.sessionId);
        if (isOmcSkill && isConsensusPlanningSkillInvocation(skillName, input.toolInput)) {
          activateRalplanState(directory, input.sessionId);
        }
        // Workflow-slot ledger: when the Skill tool is invoked for one of the
        // 8 canonical workflow skills, ensure the slot is present and freshly
        // confirmed. Seed first (idempotent — preserves existing fields when
        // the slot was already armed during UserPromptSubmit), then refresh
        // `last_confirmed_at` so stop-hook reconciliation can distinguish a
        // truly idle workflow from an in-flight one.
        if (isOmcSkill && isCanonicalWorkflowSkill(skillName)) {
          seedWorkflowSlotForSkill(
            directory,
            skillName,
            input.sessionId,
            "pre-tool:skill",
          );
          confirmWorkflowSlot(directory, skillName, input.sessionId);
        }
      } catch {
        // Skill-state/state-sync writes are best-effort; don't fail the hook on error.
      }
    }
  }

  // Notify when a new agent is spawned via Task tool (issue #761)
  // Fire-and-forget: verbosity filtering is handled inside notify(); an off-record session sends nothing.
  if (isDelegationToolName(input.toolName) && input.sessionId && !isOffRecordEgress({ sessionId: input.sessionId })) {
    const taskInput = input.toolInput as
      | {
          subagent_type?: string;
          description?: string;
        }
      | undefined;
    const agentType = taskInput?.subagent_type;
    const agentName = agentType?.includes(":")
      ? agentType.split(":").pop()
      : agentType;
    dispatchNotificationInBackground("agent-call", {
      sessionId: input.sessionId!,
      projectPath: directory,
      agentName,
      agentType,
      profileName: process.env.OMC_NOTIFY_PROFILE,
    });
  }

  // Warn about pkill -f self-termination risk (issue #210)
  // Matches: pkill -f, pkill -9 -f, pkill --full, etc.
  if (input.toolName === "Bash") {
    const effectiveBashInput = (modifiedToolInput ?? input.toolInput) as
      | { command?: string }
      | undefined;
    const command = effectiveBashInput?.command ?? "";
    if (
      PKILL_F_FLAG_PATTERN.test(command) ||
      PKILL_FULL_FLAG_PATTERN.test(command)
    ) {
      return {
        continue: true,
        message: [
          "WARNING: `pkill -f` matches its own process command line and will self-terminate the shell (exit code 144 = SIGTERM).",
          "Safer alternatives:",
          "  - `pkill <exact-process-name>` (without -f)",
          '  - `kill $(pgrep -f "pattern")` (pgrep does not kill itself)',
          "Proceeding anyway, but the command may kill this shell session.",
        ].join("\n"),
        ...(modifiedToolInput ? { modifiedInput: modifiedToolInput } : {}),
      };
    }
  }

  // Background process guard - prevent forkbomb (issue #302)
  // Block new background tasks if limit is exceeded
  if (isDelegationToolName(input.toolName) || input.toolName === "Bash") {
    const toolInput = (modifiedToolInput ?? input.toolInput) as
      | {
          description?: string;
          subagent_type?: string;
          run_in_background?: boolean;
          command?: string;
        }
      | undefined;

    if (toolInput?.run_in_background) {
      const config = loadConfig();
      const maxBgTasks = config.permissions?.maxBackgroundTasks ?? 5;
      const runningCount = getRunningTaskCount(directory, input.sessionId);

      if (runningCount >= maxBgTasks) {
        return {
          continue: false,
          reason:
            `Background process limit reached (${runningCount}/${maxBgTasks}). ` +
            `Wait for running tasks to complete before starting new ones. ` +
            `Limit is configurable via permissions.maxBackgroundTasks in config or OMC_MAX_BACKGROUND_TASKS env var.`,
        };
      }
    }
  }

  // Track Task tool invocations for HUD display
  if (isDelegationToolName(input.toolName)) {
    const toolInput = (modifiedToolInput ?? input.toolInput) as
      | {
          description?: string;
          subagent_type?: string;
          run_in_background?: boolean;
        }
      | undefined;

    if (toolInput?.description) {
      const taskId =
        getHookToolUseId(input)
        ?? `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      addBackgroundTask(
        taskId,
        toolInput.description,
        toolInput.subagent_type,
        directory,
        input.sessionId,
      );
    }
  }

  // Track background Bash invocations too. Ralph's Stop hook uses this
  // session-owned pending-work signal to avoid reinforcing while Claude Code is
  // expected to notify when the background command finishes.
  if (input.toolName === "Bash") {
    const toolInput = (modifiedToolInput ?? input.toolInput) as
      | {
          command?: string;
          run_in_background?: boolean;
        }
      | undefined;

    if (toolInput?.run_in_background === true && toolInput.command) {
      const taskId =
        getHookToolUseId(input)
        ?? `bash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      addBackgroundTask(
        taskId,
        toolInput.command,
        "bash",
        directory,
        input.sessionId,
      );
    }
  }

  if ((input.toolName || "").toLowerCase() === "schedulewakeup") {
    recordScheduledWakeup(directory, input.sessionId, input.toolInput);
  }

  // Track file ownership for Edit/Write tools
  if (input.toolName === "Edit" || input.toolName === "Write") {
    const toolInput = input.toolInput as { file_path?: string } | undefined;
    if (toolInput?.file_path && input.sessionId) {
      // Note: We don't have agent_id here in pre-tool, file ownership is recorded elsewhere
      // Record file touch for replay
      recordFileTouch(
        directory,
        input.sessionId,
        "orchestrator",
        toolInput.file_path,
      );
    }
  }

  // Inject agent dashboard for Task tool calls (debugging parallel agents)
  if (isDelegationToolName(input.toolName)) {
    const dashboard = getAgentDashboard(directory);
    if (dashboard) {
      const combined = [...preToolMessages, dashboard]
        .filter(Boolean)
        .join("\n\n");
      return {
        continue: true,
        ...(combined ? { message: combined } : {}),
        ...(modifiedToolInput ? { modifiedInput: modifiedToolInput } : {}),
      };
    }
  }

  // Wake OpenClaw gateway for pre-tool-use (non-blocking, fires only for allowed tools).
  // AskUserQuestion already has a dedicated high-signal OpenClaw event.
  if (input.sessionId && input.toolName !== "AskUserQuestion") {
    _openclaw.wake("pre-tool-use", {
      sessionId: input.sessionId,
      projectPath: directory,
      toolName: input.toolName,
      toolInput: input.toolInput,
    });
  }

  return {
    continue: true,
    ...(preToolMessages.length > 0
      ? { message: preToolMessages.join("\n\n") }
      : {}),
    ...(modifiedToolInput ? { modifiedInput: modifiedToolInput } : {}),
  };
}

/**
 * Process post-tool-use hook
 */
function getInvokedSkillName(toolInput: unknown): string | null {
  if (!toolInput || typeof toolInput !== "object") {
    return null;
  }

  const input = toolInput as Record<string, unknown>;
  const rawSkill =
    input.skill ?? input.skill_name ?? input.skillName ?? input.command ?? null;

  if (typeof rawSkill !== "string" || rawSkill.trim().length === 0) {
    return null;
  }

  const normalized = rawSkill.trim();
  const namespaced = normalized.includes(":")
    ? normalized.split(":").at(-1)
    : normalized;
  return namespaced?.toLowerCase() || null;
}

/** Bare names and the OMC namespaces count as OMC skills; any other plugin namespace does not. */
function isOmcSkillInvocation(rawSkillName: string | undefined): boolean {
  if (!rawSkillName) return false;
  const normalized = rawSkillName.toLowerCase();
  return !normalized.includes(":")
    || normalized.startsWith("oh-my-claudecode:")
    || normalized.startsWith("omc:");
}

/**
 * Extract the raw (un-normalized) skill name from Skill tool input.
 * Used to distinguish OMC built-in skills (prefixed with 'oh-my-claudecode:')
 * from project custom skills or other plugin skills with the same bare name.
 * See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/1581
 */
function getRawSkillName(toolInput: unknown): string | undefined {
  if (!toolInput || typeof toolInput !== "object") return undefined;
  const input = toolInput as Record<string, unknown>;
  const raw = input.skill ?? input.skill_name ?? input.skillName ?? input.command ?? null;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

async function processPostToolUse(input: HookInput): Promise<HookOutput> {
  const directory = resolveToWorktreeRoot(input.directory);
  const messages: string[] = [];

  // Ensure mode state activation also works when execution starts via Skill tool
  // (e.g., ralplan consensus handoff into Skill("oh-my-claudecode:ralph")).
  const toolName = (input.toolName || "").toLowerCase();
  if (toolName === "skill") {
    const skillName = getInvokedSkillName(input.toolInput);
    const isOmcSkill = isOmcSkillInvocation(getRawSkillName(input.toolInput));
    if (isOmcSkill && skillName === "ralph") {
      const {
        createRalphLoopHook,
        detectCriticModeFlag,
        stripCriticModeFlag,
      } = await import("./ralph/index.js");
      const rawPrompt =
        typeof input.prompt === "string" && input.prompt.trim().length > 0
          ? input.prompt
          : "Ralph loop activated via Skill tool";

      const criticMode = detectCriticModeFlag(rawPrompt) ?? undefined;
      const cleanPrompt = stripCriticModeFlag(rawPrompt);

      const hook = createRalphLoopHook(directory);
      hook.startLoop(
        input.sessionId,
        cleanPrompt,
        {
          ...(criticMode ? { criticMode } : {}),
        },
      );
    }

    // Clear skill-active state on skill completion to prevent false-blocking.
    // Without this, every non-'none' skill falsely blocks stops until TTL expires.
    // Guard: only clear if the completing skill owns the active state.
    // When a parent skill (e.g. omc-setup) invokes a child skill (e.g. mcp-setup),
    // the child's PostToolUse fires first — we must not delete the parent's state.
    const { clearSkillActiveState, readSkillActiveState } = await import("./skill-state/index.js");
    const currentState = readSkillActiveState(directory, input.sessionId);
    const completingSkill = (getInvokedSkillName(input.toolInput) ?? "")
      .toLowerCase()
      .replace(/^oh-my-claudecode:/, "");
    if (isOmcSkill && (!currentState || !currentState.active || currentState.skill_name === completingSkill)) {
      clearSkillActiveState(directory, input.sessionId);
    }
    // Workflow-slot ledger: tombstone the canonical workflow slot when its
    // Skill invocation completes. Soft-tombstoning (rather than hard delete)
    // preserves the slot until the TTL pruner removes it — late-arriving
    // stop hooks see consistent state instead of a missing slot.
    if (isOmcSkill && skillName && isCanonicalWorkflowSkill(skillName)) {
      tombstoneWorkflowSlot(directory, skillName, input.sessionId);
    }
    if (isOmcSkill && isConsensusPlanningSkillInvocation(skillName, input.toolInput)) {
      deactivateRalplanState(directory, input.sessionId);
    }
  }

  // Run orchestrator post-tool processing (remember tags, verification reminders, etc.)
  const orchestratorResult = processOrchestratorPostTool(
    {
      toolName: input.toolName || "",
      toolInput: (input.toolInput as Record<string, unknown>) || {},
      sessionId: input.sessionId,
      directory,
    },
    String(input.toolOutput ?? ""),
  );

  if (orchestratorResult.message) {
    messages.push(orchestratorResult.message);
  }
  if (orchestratorResult.modifiedOutput) {
    messages.push(orchestratorResult.modifiedOutput);
  }

  if (isDelegationToolName(input.toolName)) {
    const toolInput = input.toolInput as
      | {
          description?: string;
          subagent_type?: string;
          run_in_background?: boolean;
        }
      | undefined;
    const toolUseId = getHookToolUseId(input);
    const asyncAgentId = extractAsyncAgentId(input.toolOutput);
    const description = toolInput?.description;
    const agentType = toolInput?.subagent_type;

    if (asyncAgentId) {
      if (toolUseId) {
        remapBackgroundTaskId(toolUseId, asyncAgentId, directory, input.sessionId);
      } else if (description) {
        remapMostRecentMatchingBackgroundTaskId(
          description,
          asyncAgentId,
          directory,
          agentType,
          input.sessionId,
        );
      }
    } else {
      const failed = taskLaunchDidFail(input.toolOutput);
      if (toolUseId) {
        completeBackgroundTask(toolUseId, directory, failed, input.sessionId);
      } else if (description) {
        completeMostRecentMatchingBackgroundTask(
          description,
          directory,
          failed,
          agentType,
          input.sessionId,
        );
      }
    }
  }

  if (input.toolName === "Bash") {
    const toolInput = input.toolInput as
      | {
          command?: string;
          run_in_background?: boolean;
        }
      | undefined;
    if (toolInput?.run_in_background === true) {
      const toolUseId = getHookToolUseId(input);
      const backgroundBashId = extractBackgroundBashId(input.toolOutput);
      const command = toolInput.command;

      if (backgroundBashId) {
        if (toolUseId) {
          remapBackgroundTaskId(toolUseId, backgroundBashId, directory, input.sessionId);
        } else if (command) {
          remapMostRecentMatchingBackgroundTaskId(
            command,
            backgroundBashId,
            directory,
            "bash",
            input.sessionId,
          );
        }
      } else if (!bashLaunchIsBackgroundPending(input.toolOutput)) {
        const failed = taskLaunchDidFail(input.toolOutput);
        if (toolUseId) {
          completeBackgroundTask(toolUseId, directory, failed, input.sessionId);
        } else if (command) {
          completeMostRecentMatchingBackgroundTask(
            command,
            directory,
            failed,
            "bash",
            input.sessionId,
          );
        }
      }
    }
  }

  // After delegation completion, show updated agent dashboard
  if (isDelegationToolName(input.toolName)) {
    const dashboard = getAgentDashboard(directory);
    if (dashboard) {
      messages.push(dashboard);
    }
  }

  if (input.toolName === "TaskOutput") {
    const taskOutput = parseTaskOutputLifecycle(input.toolOutput);
    if (taskOutput && TASK_OUTPUT_TERMINAL_STATUSES.has(taskOutput.status)) {
      completeBackgroundTask(
        taskOutput.taskId,
        directory,
        taskOutputDidFail(taskOutput.status),
        input.sessionId,
      );
    }
  }

  // Wake OpenClaw gateway for post-tool-use (non-blocking, fires for all tools).
  // AskUserQuestion already emitted a dedicated question.requested signal.
  if (input.sessionId && input.toolName !== "AskUserQuestion") {
    _openclaw.wake("post-tool-use", {
      sessionId: input.sessionId,
      projectPath: directory,
      toolName: input.toolName,
      toolInput: input.toolInput,
      toolOutput: input.toolOutput,
    });
  }

  if (messages.length > 0) {
    return {
      continue: true,
      message: messages.join("\n\n"),
    };
  }

  return { continue: true };
}

/**
 * Process autopilot hook
 * Manages autopilot state and injects phase prompts
 */
async function processAutopilot(input: HookInput): Promise<HookOutput> {
  const directory = resolveToWorktreeRoot(input.directory);

  // Lazy-load autopilot module
  const {
    readAutopilotState,
    getPhasePrompt,
    hasPipelineTracking,
    generatePipelinePrompt,
  } = await import("./autopilot/index.js");

  const state = readAutopilotState(directory, input.sessionId);

  if (!state || !state.active) {
    return { continue: true };
  }

  if (hasPipelineTracking(state)) {
    const pipelinePrompt = generatePipelinePrompt(directory, input.sessionId);
    const runtimeInsight = formatAutopilotRuntimeInsight(directory, input.sessionId);
    if (pipelinePrompt || runtimeInsight) {
      const detailParts = [runtimeInsight, pipelinePrompt].filter(Boolean);
      return {
        continue: true,
        message: `[AUTOPILOT - Pipeline]\n\n${detailParts.join("\n\n")}`,
      };
    }
    return { continue: true };
  }

  // Check phase and inject appropriate prompt
  const planConfig = loadPlanOutputConfig(state.project_path || directory);
  const context = {
    idea: state.originalIdea,
    specPath: state.expansion.spec_path || ".omc/autopilot/spec.md",
    planPath: state.planning.plan_path || resolveAutopilotPlanPath(planConfig),
    openQuestionsPath: resolveOpenQuestionsPlanPath(planConfig),
  };

  const phasePrompt = getPhasePrompt(state.phase, context);
  const runtimeInsight = formatAutopilotRuntimeInsight(directory, input.sessionId);

  if (phasePrompt || runtimeInsight) {
    const detailParts = [runtimeInsight, phasePrompt].filter(Boolean);
    return {
      continue: true,
      message: `[AUTOPILOT - Phase: ${state.phase.toUpperCase()}]\n\n${detailParts.join("\n\n")}`,
    };
  }

  return { continue: true };
}

/**
 * Cached parsed OMC_SKIP_HOOKS for performance (env vars don't change during process lifetime)
 */
let _cachedSkipHooks: string[] | null = null;
function getSkipHooks(): string[] {
  if (_cachedSkipHooks === null) {
    _cachedSkipHooks =
      process.env.OMC_SKIP_HOOKS?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) ?? [];
  }
  return _cachedSkipHooks;
}

/**
 * Reset the skip hooks cache (for testing only)
 */
export function resetSkipHooksCache(): void {
  _cachedSkipHooks = null;
}

/**
 * Main hook processor
 * Routes to specific hook handler based on type
 */
async function processHookImpl(
  hookType: HookType,
  rawInput: HookInput,
): Promise<HookOutput> {
  // Environment kill-switches for plugin coexistence
  if (process.env.DISABLE_OMC === "1" || process.env.DISABLE_OMC === "true") {
    return { continue: true };
  }
  const skipHooks = getSkipHooks();
  if (skipHooks.includes(hookType)) {
    return { continue: true };
  }

  // Normalize snake_case fields from Claude Code to camelCase
  const input = normalizeHookInput(rawInput, hookType) as HookInput;
  setJudgmentSessionId(input.sessionId);

  try {
    switch (hookType) {
      case "keyword-detector":
        return await processKeywordDetector(input);

      case "stop-continuation":
        return await processStopContinuation(input);

      case "ralph":
        // Ralph is now handled by the unified persistent-mode handler (issue #1058).
        return await processPersistentMode(input);

      case "persistent-mode":
        return await processPersistentMode(input);

      case "session-start":
        return await processSessionStart(input);

      case "pre-tool-use":
        return processPreToolUse(input);

      case "post-tool-use":
        return await processPostToolUse(input);

      case "autopilot":
        return await processAutopilot(input);

      // Lazy-loaded async hook types
      case "session-end": {
        if (
          !validateHookInput<SessionEndInput>(
            input,
            requiredKeysForHook("session-end"),
            "session-end",
          )
        ) {
          return { continue: true };
        }
        const { handleSessionEnd } = await import("./session-end/index.js");
        // De-normalize: SessionEndInput expects snake_case fields (session_id, cwd).
        // normalizeHookInput mapped session_id→sessionId and cwd→directory, so we
        // must reconstruct the snake_case shape before calling the handler.
        const rawSE = input as unknown as Record<string, unknown>;
        const sessionEndInput: SessionEndInput = {
          session_id: (rawSE.sessionId ?? rawSE.session_id) as string,
          cwd: (rawSE.directory ?? rawSE.cwd) as string,
          transcript_path: rawSE.transcript_path as string,
          permission_mode: (rawSE.permission_mode ?? "default") as string,
          hook_event_name: "SessionEnd",
          reason: (rawSE.reason as SessionEndInput["reason"]) ?? "other",
        };
        const result = await handleSessionEnd(sessionEndInput);
        return result;
      }

      case "subagent-start": {
        if (
          !validateHookInput<SubagentStartInput>(
            input,
            requiredKeysForHook("subagent-start"),
            "subagent-start",
          )
        ) {
          return { continue: true };
        }
        const { processSubagentStart } =
          await import("./subagent-tracker/index.js");
        // Reconstruct snake_case fields from normalized camelCase input.
        // normalizeHookInput maps cwd→directory and session_id→sessionId,
        // but SubagentStartInput expects the original snake_case field names.
        const normalized = input as unknown as Record<string, unknown>;
        const startInput: SubagentStartInput = {
          cwd: (normalized.directory ?? normalized.cwd) as string,
          session_id: (normalized.sessionId ?? normalized.session_id) as string,
          agent_id: normalized.agent_id as string,
          agent_type: normalized.agent_type as string,
          transcript_path: normalized.transcript_path as string,
          permission_mode: normalized.permission_mode as string,
          hook_event_name: "SubagentStart",
          prompt: normalized.prompt as string | undefined,
          model: normalized.model as string | undefined,
          name: normalized.name as string | undefined,
          description: normalized.description as string | undefined,
        };
        // recordAgentStart is already called inside processSubagentStart,
        // so we don't call it here to avoid duplicate session replay entries.
        return processSubagentStart(startInput);
      }

      case "subagent-stop": {
        if (
          !validateHookInput<SubagentStopInput>(
            input,
            requiredKeysForHook("subagent-stop"),
            "subagent-stop",
          )
        ) {
          return { continue: true };
        }
        const { handleSubagentStop } =
          await import("./subagent-tracker/index.js");
        // Reconstruct snake_case fields from normalized camelCase input.
        // Same normalization mismatch as subagent-start: cwd→directory, session_id→sessionId.
        const normalizedStop = input as unknown as Record<string, unknown>;
        const stopInput: SubagentStopInput = {
          cwd: (normalizedStop.directory ?? normalizedStop.cwd) as string,
          session_id: (normalizedStop.sessionId ??
            normalizedStop.session_id) as string,
          agent_id: normalizedStop.agent_id as string,
          agent_type: normalizedStop.agent_type as string,
          transcript_path: normalizedStop.transcript_path as string,
          agent_transcript_path: normalizedStop.agent_transcript_path as string | undefined,
          permission_mode: normalizedStop.permission_mode as string,
          hook_event_name: "SubagentStop",
          output: normalizedStop.output as string | undefined,
          success: normalizedStop.success as boolean | undefined,
          stop_hook_active: normalizedStop.stop_hook_active as boolean | undefined,
          last_assistant_message: normalizedStop.last_assistant_message as string | undefined,
        };
        // The background-job and agent_yield holds need the owned jobs and the yield flag, which only the script route
        // (scripts/subagent-tracker.mjs) passes to handleSubagentStop. This route holds report criteria only.
        // recordAgentStop is already called inside processSubagentStop,
        // so we don't call it here to avoid duplicate session replay entries.
        return handleSubagentStop(stopInput);
      }

      case "pre-compact": {
        if (
          !validateHookInput<PreCompactInput>(
            input,
            requiredKeysForHook("pre-compact"),
            "pre-compact",
          )
        ) {
          return { continue: true };
        }
        const { processPreCompact } = await import("./pre-compact/index.js");
        // De-normalize: PreCompactInput expects snake_case fields (session_id, cwd).
        const rawPC = input as unknown as Record<string, unknown>;
        const preCompactInput: PreCompactInput = {
          session_id: (rawPC.sessionId ?? rawPC.session_id) as string,
          cwd: (rawPC.directory ?? rawPC.cwd) as string,
          transcript_path: rawPC.transcript_path as string,
          permission_mode: (rawPC.permission_mode ?? "default") as string,
          hook_event_name: "PreCompact",
          trigger: (rawPC.trigger as "manual" | "auto") ?? "auto",
          custom_instructions: rawPC.custom_instructions as string | undefined,
        };
        return await processPreCompact(preCompactInput);
      }

      case "permission-request": {
        if (
          !validateHookInput<PermissionRequestInput>(
            input,
            requiredKeysForHook("permission-request"),
            "permission-request",
          )
        ) {
          return { continue: true };
        }
        const { handlePermissionRequest } =
          await import("./permission-handler/index.js");
        // De-normalize: PermissionRequestInput expects snake_case fields
        // (session_id, cwd, tool_name, tool_input).
        const rawPR = input as unknown as Record<string, unknown>;
        const permissionInput: PermissionRequestInput = {
          session_id: (rawPR.sessionId ?? rawPR.session_id) as string,
          cwd: (rawPR.directory ?? rawPR.cwd) as string,
          tool_name: (rawPR.toolName ?? rawPR.tool_name) as string,
          tool_input: (rawPR.toolInput ??
            rawPR.tool_input) as PermissionRequestInput["tool_input"],
          transcript_path: rawPR.transcript_path as string,
          permission_mode: (rawPR.permission_mode ?? "default") as string,
          hook_event_name: "PermissionRequest",
          tool_use_id: rawPR.tool_use_id as string,
        };
        return await handlePermissionRequest(permissionInput);
      }

      case "code-simplifier": {
        const directory = input.directory ?? process.cwd();
        const stateDir = join(getOmcRoot(directory), "state");
        const { processCodeSimplifier } =
          await import("./code-simplifier/index.js");
        const result = processCodeSimplifier(directory, stateDir);
        if (result.shouldBlock) {
          return { continue: false, message: result.message };
        }
        return { continue: true };
      }

      default:
        return { continue: true };
    }
  } catch (error) {
    // Log error but don't block execution
    console.error(`[hook-bridge] Error in ${hookType}:`, error);
    return { continue: true };
  }
}

/**
 * Main hook processor (epic #3698, issues #3707 + #3708).
 *
 * Thin wrapper over the legacy dispatcher: runs the legacy path unchanged,
 * then records shadow and cutover observations. Shadow mode is gated behind
 * OMC_HOOK_SHADOW; cutover dispatch telemetry is recorded boundedly per
 * event family (with advisory fail-open by default, hard only for approved
 * risk classes) and per-family rollback via OMC_HOOK_ROLLBACK /
 * OMC_HOOK_DISPATCHER_ROLLBACK. Unknown failures remain advisory.
 */
export async function processHook(
  hookType: HookType,
  rawInput: HookInput,
): Promise<HookOutput> {
  const legacyStarted = performance.now();
  const rawRecord =
    rawInput && typeof rawInput === "object"
      ? rawInput as unknown as Record<string, unknown>
      : {};
  const inputDirectory =
    typeof rawRecord.cwd === "string"
      ? rawRecord.cwd
      : typeof rawRecord.directory === "string"
        ? rawRecord.directory
        : undefined;
  const projectDirectory = resolveToWorktreeRoot(inputDirectory);
  const output = await processHookImpl(hookType, rawInput);
  // Cutover telemetry: one bounded privacy-preserving record per invocation
  // when the hook's family is cut over (event-family cutover, advisory default).
  try {
    const evt = (
      hookType === 'keyword-detector' ? 'UserPromptSubmit'
      : hookType === 'session-start' ? 'SessionStart'
      : hookType === 'pre-tool-use' ? 'PreToolUse'
      : hookType === 'permission-request' ? 'PermissionRequest'
      : hookType === 'post-tool-use' ? 'PostToolUse'
      : hookType === 'subagent-start' ? 'SubagentStart'
      : hookType === 'subagent-stop' ? 'SubagentStop'
      : hookType === 'pre-compact' ? 'PreCompact'
      : hookType === 'stop-continuation' || hookType === 'persistent-mode' || hookType === 'ralph' || hookType === 'code-simplifier' ? 'Stop'
      : hookType === 'session-end' ? 'SessionEnd'
      : null
    ) as unknown as string | null;
    if (evt && isFamilyCutoverEnabled(evt as never)) {
      const hard = evt === 'PermissionRequest' || evt === 'PreToolUse';
      const hasHardDecision = output.continue === false || hasHookProtocolDeny(output);
      const applied = hasHardDecision ? (hard ? 'hard' : 'advisory') : 'none';
      recordDispatchTelemetry({
        schemaVersion: 1,
        event: evt as never,
        hookType,
        appliedDecision: applied as never,
        durationMs: performance.now() - legacyStarted,
        recordedAt: new Date().toISOString(),
      }, projectDirectory);
    }
  } catch {
    // telemetry is bounded and advisory-only
  }
  if (isHookShadowEnabled()) {
    try {
      await runShadowObservation(
        hookType,
        output,
        performance.now() - legacyStarted,
        projectDirectory,
      );
    } catch {
      // Shadow observation is advisory and must never change hook behavior.
    }
  }
  return output;
}

/**
 * CLI entry point for shell script invocation
 * Reads JSON from stdin, processes hook, writes JSON to stdout
 */
export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const hookArg = args.find((a) => a.startsWith("--hook="));

  if (!hookArg) {
    console.error("Usage: node hook-bridge.mjs --hook=<type>");
    process.exit(1);
  }

  const hookTypeRaw = hookArg.slice("--hook=".length).trim();
  if (!hookTypeRaw) {
    console.error("Invalid hook argument format: missing hook type");
    process.exit(1);
  }
  const hookType = hookTypeRaw as HookType;

  // Read stdin
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  const inputStr = Buffer.concat(chunks).toString("utf-8");

  let input: HookInput;
  try {
    input = JSON.parse(inputStr);
  } catch {
    input = {};
  }

  // Process hook
  const output = await processHook(hookType, input);

  // Write output to stdout
  console.log(JSON.stringify(sanitizeHookOutputForSerialization(output)));
}

// Run if called directly (works in both ESM and bundled CJS)
// In CJS bundle, check if this is the main module by comparing with process.argv[1]
// In ESM, we can use import.meta.url comparison
function isMainModule(): boolean {
  // src/cli/index.ts already dispatches --hook and calls main(); no second run.
  if ((globalThis as unknown as Record<symbol, unknown>)[Symbol.for("omc.hookViaCli")]) {
    return false;
  }
  try {
    // First check: must have --hook=<type> argument, otherwise this is not a hook invocation
    const hasHookArg = process.argv.slice(2).some((a) => a.startsWith("--hook="));
    if (!hasHookArg) {
      return false;
    }

    const argvPath = process.argv[1];
    return isSameEntryRealpath(
      argvPath ? pathToFileURL(argvPath).href : undefined,
      import.meta.url,
    );
  } catch {
    // In CJS bundle, only run main() when loaded directly AND has hook arguments
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error("[hook-bridge] Fatal error:", err);
    process.exit(1);
  });
}
