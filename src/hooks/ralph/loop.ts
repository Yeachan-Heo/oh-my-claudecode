/**
 * Ralph Hook
 *
 * Self-referential work loop that continues until cancelled via /oh-my-claudecode:cancel.
 * Named after the character who keeps working until the job is done.
 *
 * Enhanced with PRD (Product Requirements Document) support for structured task tracking.
 * When a prd.json exists, completion is based on all stories having passes: true.
 *
 * Ported from oh-my-opencode's ralph hook.
 */

import { execFileSync } from "child_process";
import { basename } from "path";
import {
  writeModeState,
  writeModeStateIfAbsent,
  readModeState,
  clearModeStateFile,
} from "../../lib/mode-state-io.js";
import {
  ensurePrdForStartup,
  findPrdPath,
  readPrd,
  getPrdStatus,
  formatNextStoryPrompt,
  formatPrdStatus,
  type PRDStatus,
  type UserStory,
} from "./prd.js";
import {
  detectStalePrd,
  formatStalePrdWarning,
  reconcileStalePrdForStartup,
} from "./stale-prd.js";
import {
  findProgressPath,
  getProgressContext,
  appendProgress,
  initProgress,
  addPattern,
} from "./progress.js";
import { readTeamPipelineState } from "../team-pipeline/state.js";
import type { TeamPipelinePhase } from "../team-pipeline/types.js";


export interface RalphLoopState {
  /** Whether the loop is currently active */
  active: boolean;
  /** Current iteration number */
  iteration: number;
  /** Maximum iterations before stopping */
  max_iterations: number;
  /** When the loop started */
  started_at: string;
  /** The original prompt/task */
  prompt: string;
  /** Session ID the loop is bound to */
  session_id?: string;
  /** Project path for isolation */
  project_path?: string;
  /** Whether PRD mode is active */
  prd_mode?: boolean;
  /** Current story being worked on */
  current_story_id?: string;
  /** Reviewer mode for Ralph completion verification */
  critic_mode?: RalphCriticMode;
}

export const RALPH_CRITIC_MODES = ['architect', 'critic', 'codex'] as const;
export type RalphCriticMode = typeof RALPH_CRITIC_MODES[number];

/**
 * The startup line that makes the feedback gate non-optional for executors
 * (#45). Skill text alone lost to executor improvisation in live smokes; this
 * notice is printed by `startLoop` where the stale-PRD warning already proves
 * reliable, and named here so its contract is testable without state IO.
 */
export function ralphFeedbackGateNotice(sessionId?: string): string {
  const session = sessionId ? ` --session ${sessionId}` : '';
  return (
    `[RALPH FEEDBACK GATE] Before the first story: run \`omc ralph verify --write-baseline${session}\` to record the feedback baseline. ` +
    `Every later gate (story verification, post-deslop re-verification): run \`omc ralph verify${session}\` — exit 0 = pass (baseline-only failures are warnings), exit 1 = new failures to fix. Never hand-roll the diff. ` +
    `If verify refuses repository-supplied feedbackCommands, it prints the commands, their source, an approval code, and the exact approval command (\`omc ralph verify --approve <code>\`, with the options of the refused call such as \`--write-baseline\` and \`--session <id>\`; run it exactly as printed). If this session wrote those exact commands into the PRD itself for the user's task, approve them by running that printed command. If they came with the repository or changed without this session doing it, show the user the commands and the PRD file and approve only after the user agrees. Never approve unseen commands. ` +
    `When you deliberately break something to prove a test catches it, first show the mutation landed (diff the change against the untouched copy) before trusting the red — a red from a change that never took is worth nothing.`
  );
}

export interface RalphLoopOptions {
  /** Maximum iterations (default: 10) */
  maxIterations?: number;
  /** Reviewer mode for Ralph completion verification */
  criticMode?: RalphCriticMode;
}

export interface RalphLoopHook {
  startLoop: (
    sessionId: string | undefined,
    prompt: string,
    options?: RalphLoopOptions,
  ) => boolean;
  cancelLoop: (sessionId: string) => boolean;
  getState: () => RalphLoopState | null;
}

const DEFAULT_MAX_ITERATIONS = 10;
const DEFAULT_RALPH_CRITIC_MODE: RalphCriticMode = 'architect';

/**
 * Read Ralph Loop state from disk
 */
export function readRalphState(
  directory: string,
  sessionId?: string,
): RalphLoopState | null {
  const state = readModeState<RalphLoopState>("ralph", directory, sessionId);

  // Validate session identity
  if (
    state &&
    sessionId &&
    state.session_id &&
    state.session_id !== sessionId
  ) {
    return null;
  }

  return state;
}

/**
 * Write Ralph Loop state to disk
 */
export function writeRalphState(
  directory: string,
  state: RalphLoopState,
  sessionId?: string,
): boolean {
  return writeModeState(
    "ralph",
    state as unknown as Record<string, unknown>,
    directory,
    sessionId,
  );
}

export function restoreRalphStateIfAbsent(
  directory: string,
  state: RalphLoopState,
  sessionId?: string,
): boolean {
  return writeModeStateIfAbsent('ralph', state as unknown as Record<string, unknown>, directory, sessionId);
}

/**
 * Clear Ralph Loop state (includes ghost-legacy cleanup)
 */
export function clearRalphState(
  directory: string,
  sessionId?: string,
  expectedState?: RalphLoopState,
): boolean {
  return clearModeStateFile("ralph", directory, sessionId, expectedState as Record<string, unknown> | undefined);
}

/**
 * Increment Ralph Loop iteration
 */
export function incrementRalphIteration(
  directory: string,
  sessionId?: string,
): RalphLoopState | null {
  const state = readRalphState(directory, sessionId);

  if (!state || !state.active) {
    return null;
  }

  state.iteration += 1;

  if (writeRalphState(directory, state, sessionId)) {
    return state;
  }

  return null;
}

// ============================================================================
// PRD Flag Helpers
// ============================================================================

/**
 * Detect if prompt contains --no-prd flag (case-insensitive)
 */
export function detectNoPrdFlag(prompt: string): boolean {
  return /(^|\s)--no-prd(?=\s|$)/i.test(prompt);
}

/**
 * Strip --no-prd flag from prompt text and trim whitespace
 */
export function stripNoPrdFlag(prompt: string): string {
  return prompt
    .replace(/(^|\s)--no-prd(?=\s|$)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize a Ralph critic mode flag value.
 */
export function normalizeRalphCriticMode(value: string | null | undefined): RalphCriticMode | null {
  if (!value) {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  return (RALPH_CRITIC_MODES as readonly string[]).includes(normalized)
    ? normalized as RalphCriticMode
    : null;
}

// Group 1: value of the --critic=<value> form (any value, validated by the caller).
// Group 2: mode of the space form, accepted only when it is a known critic mode.
const CRITIC_MODE_FLAG_PATTERN = /(?:^|\s)--critic(?:=(\S+)|\s+(architect|critic|codex)(?=\s|$))/gi;
// Strip removes the flag word and, when present, its value. A space-form word that is
// not a mode stays in the task text ("--critic fix login bug" -> "fix login bug").
const CRITIC_FLAG_STRIP_PATTERN = /(?:^|\s)--critic(?:=\S+|\s+(?:architect|critic|codex))?(?=\s|$)/gi;

/**
 * Detect --critic=<mode> flag (case-insensitive).
 */
export function detectCriticModeFlag(prompt: string): RalphCriticMode | null {
  for (const match of prompt.matchAll(CRITIC_MODE_FLAG_PATTERN)) {
    const mode = normalizeRalphCriticMode(match[1] ?? match[2]);
    if (mode) {
      return mode;
    }
  }
  return null;
}

/**
 * Strip --critic=<mode> flag from prompt text and trim whitespace.
 */
export function stripCriticModeFlag(prompt: string): string {
  return prompt
    .replace(CRITIC_FLAG_STRIP_PATTERN, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Create a Ralph Loop hook instance
 */
export function createRalphLoopHook(directory: string): RalphLoopHook {
  const startLoop = (
    sessionId: string | undefined,
    prompt: string,
    options?: RalphLoopOptions,
  ): boolean => {
    const now = new Date().toISOString();
    const normalizedPrompt = stripCriticModeFlag(stripNoPrdFlag(prompt));

    let branchName = "ralph/task";
    try {
      const head = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: directory,
        encoding: "utf-8",
        timeout: 5000,
        windowsHide: true,
      }).trim();
      // A detached HEAD has no branch name; the PRD records none, as stale-prd.ts reads it.
      branchName = head === "HEAD" ? "" : head;
    } catch {
      // Fallback outside git repos.
    }

    const startupPrd = ensurePrdForStartup(
      directory,
      basename(directory),
      branchName,
      normalizedPrompt,
      undefined,
      sessionId,
    );

    if (!startupPrd.ok) {
      console.error(`[RALPH PRD REQUIRED] ${startupPrd.error}`);
      return false;
    }

    // Stale-state reconciliation (#3669): if the active PRD was left unfinished
    // by an abnormal/non-Step 8 exit, reconcile it from configured observable
    // evidence (bounded: content checks only, never PR/merge status) and
    // surface any remaining divergence at the moment it is cheapest to fix.
    const staleReconcile = reconcileStalePrdForStartup(directory, sessionId);
    if (staleReconcile.warning) {
      console.error(staleReconcile.warning);
    }

    // Feedback-gate contract (#45). Skill text alone did not make headless
    // executors call `omc ralph verify` — a live smoke watched one check that
    // omc existed and then hand-roll `npm test` judgment anyway. The command
    // output below lands where the stale-PRD warning already proves reliable.
    console.error(ralphFeedbackGateNotice(sessionId));

    if (!findProgressPath(directory)) {
      initProgress(directory);
    }

    const state: RalphLoopState = {
      active: true,
      iteration: 1,
      max_iterations: options?.maxIterations ?? DEFAULT_MAX_ITERATIONS,
      started_at: now,
      prompt: normalizedPrompt,
      session_id: sessionId,
      project_path: directory,
      critic_mode: options?.criticMode ?? detectCriticModeFlag(prompt) ?? DEFAULT_RALPH_CRITIC_MODE,
      prd_mode: true,
    };

    const prdCompletion = getPrdCompletionStatus(directory, sessionId);
    if (prdCompletion.nextStory) {
      state.current_story_id = prdCompletion.nextStory.id;
    }

    return writeRalphState(directory, state, sessionId);
  };

  const cancelLoop = (sessionId: string): boolean => {
    const state = readRalphState(directory, sessionId);

    if (!state || state.session_id !== sessionId) {
      return false;
    }

    return clearRalphState(directory, sessionId);
  };

  const getState = (sessionId?: string): RalphLoopState | null => {
    return readRalphState(directory, sessionId);
  };

  return {
    startLoop,
    cancelLoop,
    getState,
  };
}

// ============================================================================
// PRD Integration
// ============================================================================

/**
 * Check if PRD mode is available (prd.json exists)
 */
export function hasPrd(directory: string, sessionId?: string): boolean {
  const prd = readPrd(directory, sessionId);
  return prd !== null;
}

/**
 * Get PRD completion status for ralph
 */
export function getPrdCompletionStatus(directory: string, sessionId?: string): {
  hasPrd: boolean;
  allComplete: boolean;
  status: PRDStatus | null;
  nextStory: UserStory | null;
} {
  const prd = readPrd(directory, sessionId);

  if (!prd) {
    return {
      hasPrd: false,
      allComplete: false,
      status: null,
      nextStory: null,
    };
  }

  const status = getPrdStatus(prd);

  return {
    hasPrd: true,
    allComplete: status.allComplete,
    status,
    nextStory: status.nextStory,
  };
}

/**
 * Get context injection for ralph continuation
 * Includes PRD current story and progress memory
 */
export function getRalphContext(directory: string, sessionId?: string): string {
  const parts: string[] = [];

  // Feedback-gate contract (#45): the gate command must run at every loop
  // iteration. Skill text alone lost to executor improvisation in live smokes,
  // so the instruction rides the same injection that carries the stale warning
  // into every continuation prompt.
  parts.push(`<feedback-gate>\n${ralphFeedbackGateNotice(sessionId)}\n</feedback-gate>\n`);

  // Add stale-unfinished-PRD warning (#3669): the live loop excludes the
  // active-ralph-state signal (it is the normal case here) and only reports
  // divergence backed by age / stale-pointer signals.
  const staleDetection = detectStalePrd(directory, sessionId, { includeAbnormalExit: false });
  if (staleDetection?.stale) {
    parts.push(`<stale-prd-warning>\n${formatStalePrdWarning(staleDetection)}\n</stale-prd-warning>\n`);
  }

  // Add progress context (patterns, learnings)
  const progressContext = getProgressContext(directory);
  if (progressContext) {
    parts.push(progressContext);
  }

  // Add current story from PRD
  const prdStatus = getPrdCompletionStatus(directory, sessionId);
  if (prdStatus.hasPrd && prdStatus.nextStory) {
    parts.push(formatNextStoryPrompt(prdStatus.nextStory, findPrdPath(directory, sessionId) ?? undefined));
  }

  // Add PRD status summary
  if (prdStatus.status) {
    parts.push(
      `<prd-status>\n${formatPrdStatus(prdStatus.status)}\n</prd-status>\n`,
    );
  }

  return parts.join("\n");
}

/**
 * Update ralph state with current story
 */
export function setCurrentStory(directory: string, storyId: string, sessionId?: string): boolean {
  const state = readRalphState(directory, sessionId);
  if (!state) {
    return false;
  }

  state.current_story_id = storyId;
  return writeRalphState(directory, state, sessionId);
}

/**
 * Enable PRD mode in ralph state
 */
export function enablePrdMode(directory: string, sessionId?: string): boolean {
  const state = readRalphState(directory, sessionId);
  if (!state) {
    return false;
  }

  state.prd_mode = true;

  // Initialize progress.txt if it doesn't exist
  initProgress(directory);

  return writeRalphState(directory, state, sessionId);
}

/**
 * Record progress after completing a story
 */
export function recordStoryProgress(
  directory: string,
  storyId: string,
  implementation: string[],
  filesChanged: string[],
  learnings: string[],
): boolean {
  return appendProgress(directory, {
    storyId,
    implementation,
    filesChanged,
    learnings,
  });
}

/**
 * Add a codebase pattern discovered during work
 */
export function recordPattern(directory: string, pattern: string): boolean {
  return addPattern(directory, pattern);
}

/**
 * Check if an active team pipeline should influence ralph loop continuation.
 * Returns:
 *  - 'continue' if team is in a phase where ralph should keep looping (team-verify, team-fix, team-exec)
 *  - 'complete' if team reached a terminal state (complete, failed)
 *  - null if no team state is active (ralph operates independently)
 */
export function getTeamPhaseDirective(
  directory: string,
  sessionId?: string,
): "continue" | "complete" | null {
  const teamState = readTeamPipelineState(directory, sessionId);
  if (!teamState || !teamState.active) {
    // Check terminal states even when active=false
    if (teamState) {
      const terminalPhases: TeamPipelinePhase[] = ["complete", "failed"];
      if (terminalPhases.includes(teamState.phase)) {
        return "complete";
      }
    }
    return null;
  }

  const continuePhases: TeamPipelinePhase[] = [
    "team-verify",
    "team-fix",
    "team-exec",
    "team-plan",
    "team-prd",
  ];
  if (continuePhases.includes(teamState.phase)) {
    return "continue";
  }

  return null;
}

/**
 * Check if ralph should complete based on PRD status
 */
export function shouldCompleteByPrd(directory: string, sessionId?: string): boolean {
  const status = getPrdCompletionStatus(directory, sessionId);
  return status.hasPrd && status.allComplete;
}

// Re-export PRD types for convenience
export type { PRD, PRDStatus, UserStory } from "./prd.js";
