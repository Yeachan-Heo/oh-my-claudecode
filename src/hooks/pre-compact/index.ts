/**
 * PreCompact Hook - State Preservation Before Context Compaction
 *
 * Creates checkpoints before compaction to preserve critical state including:
 * - Active mode states (autopilot, ralph, ultraqa)
 * - TODO summary
 * - Wisdom from notepads
 *
 * This ensures no critical information is lost during context window compaction.
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  statSync,
} from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { readModeState } from '../../lib/mode-state-io.js';
import { initJobDb, getActiveJobs, getRecentJobs, getJobStats } from '../../lib/job-state-db.js';
import type { AutopilotState } from '../autopilot/types.js';
import type { RalphLoopState } from '../ralph/loop.js';
import { findPrdPath, getPrdStatus, readPrdFromPath } from '../ralph/prd.js';
import { readBoulderState, getPlanProgress } from '../../features/boulder-state/index.js';
import { loadContextText } from '../../../scripts/lib/context-text-loader.mjs';

// ============================================================================
// Types
// ============================================================================

export interface PreCompactInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: "PreCompact";
  trigger: "manual" | "auto";
  custom_instructions?: string;
}

export interface CompactCheckpoint {
  created_at: string;
  session_id?: string;
  trigger: "manual" | "auto";
  active_modes: {
    autopilot?: { phase: string; originalIdea: string };
    ralph?: { iteration: number; prompt: string };
  };
  todo_summary: {
    pending: number;
    in_progress: number;
    completed: number;
  };
  wisdom_exported: boolean;
  background_jobs?: {
    active: Array<{ jobId: string; provider: string; model: string; agentRole: string; spawnedAt: string }>;
    recent: Array<{ jobId: string; provider: string; status: string; agentRole: string; completedAt?: string }>;
    stats: { total: number; active: number; completed: number; failed: number } | null;
  };
  /**
   * Durable plan anchors captured at compaction time (issue #3730).
   *
   * These are references to already-persisted OMC plan artifacts — a PRD
   * (ralph PRD mode) and/or the boulder plan — plus bounded counts. They are
   * pointers, not a copy of plan content, and never conversation data.
   */
  plan_refs?: {
    prd?: {
      path: string;
      title: string;
      status: string;
      stories_total: number;
      stories_completed: number;
    };
    boulder?: {
      active_plan: string;
      plan_name: string;
      progress: { total: number; completed: number; isComplete: boolean };
    };
  };
}

export interface HookOutput {
  continue: boolean;
  /** System message for context injection (Claude Code compatible) */
  systemMessage?: string;
}

// ============================================================================
// Constants
// ============================================================================

const CHECKPOINT_DIR = "checkpoints";

// ============================================================================
// Compaction Mutex - prevents concurrent compaction for the same directory
// ============================================================================

/**
 * Per-directory in-flight compaction promises.
 * Callers in the same session share the result. Other sessions wait for
 * it to settle before producing their own checkpoint.
 * This prevents race conditions when multiple subagent results
 * arrive simultaneously (ultrawork/team).
 */
const inflightCompactions = new Map<string, { sessionId: string; promise: Promise<HookOutput> }>();

/**
 * Queue depth counter per directory for diagnostics.
 * Tracks how many callers are waiting on an in-flight compaction.
 */
const compactionQueueDepth = new Map<string, number>();

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Get the checkpoint directory path
 */
export function getCheckpointPath(directory: string): string {
  const checkpointDir = join(getOmcRoot(directory), "state", CHECKPOINT_DIR);
  if (!existsSync(checkpointDir)) {
    mkdirSync(checkpointDir, { recursive: true });
  }
  return checkpointDir;
}

/**
 * Export wisdom from notepads to checkpoint
 */
export async function exportWisdomToNotepad(
  directory: string,
): Promise<{ wisdom: string; exported: boolean }> {
  const notepadsDir = join(getOmcRoot(directory), "notepads");

  if (!existsSync(notepadsDir)) {
    return { wisdom: "", exported: false };
  }

  const wisdomParts: string[] = [];
  let hasWisdom = false;

  try {
    // Read all plan directories
    const planDirs = readdirSync(notepadsDir).filter((name) => {
      const path = join(notepadsDir, name);
      return statSync(path).isDirectory();
    });

    for (const planDir of planDirs) {
      const planPath = join(notepadsDir, planDir);
      const wisdomFiles = [
        "learnings.md",
        "decisions.md",
        "issues.md",
        "problems.md",
      ];

      for (const wisdomFile of wisdomFiles) {
        const wisdomPath = join(planPath, wisdomFile);
        if (existsSync(wisdomPath)) {
          const content = readFileSync(wisdomPath, "utf-8").trim();
          if (content) {
            wisdomParts.push(`### ${planDir}/${wisdomFile}\n${content}`);
            hasWisdom = true;
          }
        }
      }
    }
  } catch (error) {
    console.error("[PreCompact] Error reading wisdom files:", error);
  }

  const wisdom =
    wisdomParts.length > 0
      ? `## Plan Wisdom\n\n${wisdomParts.join("\n\n")}`
      : "";

  return { wisdom, exported: hasWisdom };
}

/**
 * Save summary of active modes
 */
export async function saveModeSummary(
  directory: string,
  sessionId?: string,
): Promise<Record<string, unknown>> {
  const modes: CompactCheckpoint["active_modes"] = {};
  const autopilot = readModeState<AutopilotState>("autopilot", directory, sessionId, (error) => {
    console.error("[PreCompact] Error reading autopilot-state.json:", error);
  });
  if (autopilot?.active) {
    modes.autopilot = {
      phase: autopilot.phase || autopilot.current_phase || "unknown",
      originalIdea: autopilot.originalIdea || "",
    };
  }

  const ralph = readModeState<RalphLoopState & { originalPrompt?: string }>(
    "ralph",
    directory,
    sessionId,
    (error) => console.error("[PreCompact] Error reading ralph-state.json:", error),
  );
  if (ralph?.active) {
    modes.ralph = {
      iteration: ralph.iteration || 0,
      prompt: ralph.originalPrompt || ralph.prompt || "",
    };
  }

  return modes;
}

/**
 * Read TODO counts from todos.json
 */
function readTodoSummary(directory: string): {
  pending: number;
  in_progress: number;
  completed: number;
} {
  const todoPaths = [
    join(directory, ".claude", "todos.json"),
    join(getOmcRoot(directory), "state", "todos.json"),
  ];

  for (const todoPath of todoPaths) {
    if (existsSync(todoPath)) {
      try {
        const content = readFileSync(todoPath, "utf-8");
        const todos = JSON.parse(content);

        if (Array.isArray(todos)) {
          return {
            pending: todos.filter((t: any) => t.status === "pending").length,
            in_progress: todos.filter((t: any) => t.status === "in_progress")
              .length,
            completed: todos.filter((t: any) => t.status === "completed")
              .length,
          };
        }
      } catch {
        // Continue to next path
      }
    }
  }

  return { pending: 0, in_progress: 0, completed: 0 };
}

/**
 * Get summary of active and recent background jobs from SQLite DB
 * Queries .omc/state/jobs.db for Codex/Gemini job statuses
 */
async function getActiveJobsSummary(directory: string): Promise<{
  activeJobs: Array<{ jobId: string; provider: string; model: string; agentRole: string; spawnedAt: string }>;
  recentJobs: Array<{ jobId: string; provider: string; status: string; agentRole: string; completedAt?: string }>;
  stats: { total: number; active: number; completed: number; failed: number } | null;
}> {
  try {
    const dbReady = await initJobDb(directory);
    if (!dbReady) {
      return { activeJobs: [], recentJobs: [], stats: null };
    }

    const active = getActiveJobs(undefined, directory);
    const recent = getRecentJobs(undefined, 5 * 60 * 1000, directory); // Last 5 minutes

    // Filter recent to only completed/failed (not active ones which are already listed)
    const recentCompleted = recent.filter(j => j.status === 'completed' || j.status === 'failed');

    const stats = getJobStats(directory);

    return {
      activeJobs: active.map(j => ({
        jobId: j.jobId,
        provider: j.provider,
        model: j.model,
        agentRole: j.agentRole,
        spawnedAt: j.spawnedAt,
      })),
      recentJobs: recentCompleted.slice(0, 10).map(j => ({
        jobId: j.jobId,
        provider: j.provider,
        status: j.status,
        agentRole: j.agentRole,
        completedAt: j.completedAt,
      })),
      stats,
    };
  } catch (error) {
    console.error('[PreCompact] Error reading job state DB:', error);
    return { activeJobs: [], recentJobs: [], stats: null };
  }
}

/**
 * Collect durable plan anchors (issue #3730).
 *
 * Captures references to already-persisted plan artifacts so a restored
 * checkpoint can point the post-compaction session back at its plan:
 * - the active PRD (ralph PRD mode), via findPrdPath
 * - the active boulder plan (OMC orchestrator)
 *
 * Only pointers and bounded counts are recorded. Plan file contents are
 * never copied into the checkpoint.
 */
export function collectPlanRefs(
  directory: string,
  sessionId?: string,
): CompactCheckpoint["plan_refs"] {
  const refs: NonNullable<CompactCheckpoint["plan_refs"]> = {};

  // PRD (ralph structured task tracking)
  try {
    const prdPath = findPrdPath(directory, sessionId);
    if (prdPath) {
      const read = readPrdFromPath(prdPath);
      const prd = read?.prd;
      if (prd) {
        // Use the same completion predicate as Ralph itself. Counting bare
        // `passes` here told a resumed session "8/8 done" while every story
        // still awaited architect approval.
        const status = getPrdStatus(prd);
        refs.prd = {
          path: prdPath,
          title: typeof prd.project === "string" ? prd.project : "untitled",
          status: status.allComplete ? "done" : "in_progress",
          stories_total: status.total,
          stories_completed: status.completed,
        };
      }
    }
  } catch (error) {
    console.error("[PreCompact] Error collecting PRD anchor:", error);
  }

  // Boulder plan (OMC orchestrator)
  // readBoulderState resolves {directory}/.omc/boulder.json itself, so pass
  // the project directory, not the already-resolved .omc root.
  try {
    const boulder = readBoulderState(directory);
    if (boulder && boulder.active) {
      refs.boulder = {
        active_plan: boulder.active_plan,
        plan_name: boulder.plan_name,
        progress: getPlanProgress(boulder.active_plan),
      };
    }
  } catch (error) {
    console.error("[PreCompact] Error collecting boulder anchor:", error);
  }

  return Object.keys(refs).length > 0 ? refs : undefined;
}

/**
 * Create a compact checkpoint
 */
export async function createCompactCheckpoint(
  directory: string,
  trigger: "manual" | "auto",
  sessionId?: string,
): Promise<CompactCheckpoint> {
  const activeModes = await saveModeSummary(directory, sessionId);
  const todoSummary = readTodoSummary(directory);
  const jobsSummary = await getActiveJobsSummary(directory);
  const planRefs = collectPlanRefs(directory, sessionId);

  return {
    created_at: new Date().toISOString(),
    session_id: sessionId,
    trigger,
    active_modes: activeModes as CompactCheckpoint["active_modes"],
    todo_summary: todoSummary,
    wisdom_exported: false,
    background_jobs: {
      active: jobsSummary.activeJobs,
      recent: jobsSummary.recentJobs,
      stats: jobsSummary.stats,
    },
    plan_refs: planRefs,
  };
}

/**
 * The writer of the text cleaning module (scripts/lib/context-text-sanitize.mjs) that the summary uses when the
 * caller passes it, for the prompts of the active modes that it quotes from their state files.
 */
export interface SummaryCleaner {
  cleanHostText(value: unknown, max?: number): string;
}

// With the cleaning writer a quoted mode prompt is one cleaned line of at most this many characters.
const MAX_MODE_PROMPT_CHARS = 500;

/**
 * Format checkpoint summary for context injection
 * Without `cleaner` the summary quotes the mode prompts as they are.
 */
export function formatCompactSummary(
  checkpoint: CompactCheckpoint,
  cleaner?: SummaryCleaner | null,
): string {
  const quote = (text: string): string =>
    cleaner ? cleaner.cleanHostText(text, MAX_MODE_PROMPT_CHARS) : text;

  const lines: string[] = [
    "# PreCompact Checkpoint",
    "",
    `Created: ${checkpoint.created_at}`,
    `Trigger: ${checkpoint.trigger}`,
    "",
  ];

  // Active modes
  const modeCount = Object.keys(checkpoint.active_modes).length;
  if (modeCount > 0) {
    lines.push("## Active Modes");
    lines.push("");

    if (checkpoint.active_modes.autopilot) {
      const ap = checkpoint.active_modes.autopilot;
      lines.push(`- **Autopilot** (Phase: ${ap.phase})`);
      lines.push(`  Original Idea: ${quote(ap.originalIdea)}`);
    }

    if (checkpoint.active_modes.ralph) {
      const ralph = checkpoint.active_modes.ralph;
      lines.push(`- **Ralph** (Iteration: ${ralph.iteration})`);
      lines.push(`  Prompt: ${quote(ralph.prompt)}`);
    }


    lines.push("");
  }

  // TODO summary
  const total =
    checkpoint.todo_summary.pending +
    checkpoint.todo_summary.in_progress +
    checkpoint.todo_summary.completed;

  if (total > 0) {
    lines.push("## TODO Summary");
    lines.push("");
    lines.push(`- Pending: ${checkpoint.todo_summary.pending}`);
    lines.push(`- In Progress: ${checkpoint.todo_summary.in_progress}`);
    lines.push(`- Completed: ${checkpoint.todo_summary.completed}`);
    lines.push("");
  }

  // Background jobs
  const jobs = checkpoint.background_jobs;
  if (jobs && (jobs.active.length > 0 || jobs.recent.length > 0)) {
    lines.push("## Background Jobs (Codex/Gemini)");
    lines.push("");

    if (jobs.active.length > 0) {
      lines.push("### Currently Running");
      for (const job of jobs.active) {
        const age = Math.round((Date.now() - new Date(job.spawnedAt).getTime()) / 1000);
        lines.push(`- **${job.jobId}** ${job.provider}/${job.model} (${job.agentRole}) - ${age}s ago`);
      }
      lines.push("");
    }

    if (jobs.recent.length > 0) {
      lines.push("### Recently Completed");
      for (const job of jobs.recent) {
        const icon = job.status === 'completed' ? 'OK' : 'FAIL';
        lines.push(`- **${job.jobId}** [${icon}] ${job.provider} (${job.agentRole})`);
      }
      lines.push("");
    }

    if (jobs.stats) {
      lines.push(`**Job Stats:** ${jobs.stats.active} active, ${jobs.stats.completed} completed, ${jobs.stats.failed} failed (${jobs.stats.total} total)`);
      lines.push("");
    }
  }

  // Plan anchors (issue #3730)
  const refs = checkpoint.plan_refs;
  if (refs?.prd || refs?.boulder) {
    lines.push("## Plan References");
    lines.push("");

    if (refs.prd) {
      const prd = refs.prd;
      lines.push(`- **PRD:** ${prd.title} (${prd.stories_completed}/${prd.stories_total} stories, status: ${prd.status})`);
      lines.push(`  - File: ${prd.path}`);
    }

    if (refs.boulder) {
      const boulder = refs.boulder;
      lines.push(`- **Boulder plan:** ${boulder.plan_name} (${boulder.progress.completed}/${boulder.progress.total} steps)`);
      lines.push(`  - File: ${boulder.active_plan}`);
    }

    lines.push("");
  }

  // Wisdom status
  if (checkpoint.wisdom_exported) {
    lines.push("## Wisdom");
    lines.push("");
    lines.push("Plan wisdom has been preserved in checkpoint.");
    lines.push("");
  }

  lines.push("---");
  lines.push(
    "**Note:** This checkpoint preserves critical state before compaction and is restored automatically after compaction via SessionStart (source: compact).",
  );
  lines.push("Review active modes and plan references above to ensure continuity after compaction.");

  return lines.join("\n");
}

/**
 * Internal compaction logic (unserialized).
 * Callers must go through processPreCompact which enforces the mutex.
 */
async function doProcessPreCompact(
  input: PreCompactInput,
): Promise<HookOutput> {
  const directory = input.cwd;

  // Create checkpoint
  const checkpoint = await createCompactCheckpoint(directory, input.trigger, input.session_id);

  // Export wisdom
  const { wisdom, exported } = await exportWisdomToNotepad(directory);
  checkpoint.wisdom_exported = exported;

  // Save checkpoint
  const checkpointPath = getCheckpointPath(directory);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  // Keep different sessions' snapshots distinct even when saved in the same millisecond.
  const stamp = input.session_id
    ? `${timestamp}-${createHash("sha256").update(input.session_id).digest("hex").slice(0, 16)}`
    : timestamp;
  const checkpointFile = join(checkpointPath, `checkpoint-${stamp}.json`);

  try {
    writeFileSync(checkpointFile, JSON.stringify(checkpoint, null, 2), "utf-8");
  } catch (error) {
    console.error("[PreCompact] Error saving checkpoint:", error);
  }

  // Save wisdom separately if exported
  if (exported && wisdom) {
    const wisdomFile = join(checkpointPath, `wisdom-${stamp}.md`);
    try {
      writeFileSync(wisdomFile, wisdom, "utf-8");
    } catch (error) {
      console.error("[PreCompact] Error saving wisdom:", error);
    }
  }

  // Format summary for context injection. The cleaning module is loaded only with OMC_CONTEXT_TEXT_SANITIZE on.
  const summary = formatCompactSummary(checkpoint, await loadContextText());

  // Note: hookSpecificOutput only supports PreToolUse, UserPromptSubmit, PostToolUse
  // Use systemMessage for custom hook events like PreCompact
  return {
    continue: true,
    systemMessage: summary,
  };
}

/**
 * Main handler for PreCompact hook.
 *
 * Uses a per-directory mutex to prevent concurrent compaction.
 * Overlapping calls in a single session share the first result (issue #453).
 * Each other session waits its turn to write and receive its own snapshot.
 */
export async function processPreCompact(
  input: PreCompactInput,
): Promise<HookOutput> {
  const directory = input.cwd;

  const inflight = inflightCompactions.get(directory);
  if (inflight) {
    const depth = (compactionQueueDepth.get(directory) ?? 0) + 1;
    compactionQueueDepth.set(directory, depth);
    try {
      if (inflight.sessionId === input.session_id) {
        return await inflight.promise;
      }
      // A different session's failed compaction does not block this one.
      await inflight.promise.catch(() => {});
    } finally {
      const current = compactionQueueDepth.get(directory) ?? 1;
      if (current <= 1) {
        compactionQueueDepth.delete(directory);
      } else {
        compactionQueueDepth.set(directory, current - 1);
      }
    }
    return processPreCompact(input);
  }

  // No in-flight compaction — run it and register the promise
  const compactionPromise = doProcessPreCompact(input);
  inflightCompactions.set(directory, { sessionId: input.session_id, promise: compactionPromise });

  try {
    return await compactionPromise;
  } finally {
    inflightCompactions.delete(directory);
  }
}

/**
 * Check if compaction is currently in progress for a directory.
 * Useful for diagnostics and testing.
 */
export function isCompactionInProgress(directory: string): boolean {
  return inflightCompactions.has(directory);
}

/**
 * Get the number of callers queued behind an in-flight compaction.
 * Returns 0 if no compaction is in progress.
 */
export function getCompactionQueueDepth(directory: string): number {
  return compactionQueueDepth.get(directory) ?? 0;
}

// ============================================================================
// Exports
// ============================================================================

export default processPreCompact;
