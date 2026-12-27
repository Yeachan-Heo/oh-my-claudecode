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
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  statSync,
} from "fs";
import { createHash } from "crypto";
import { join, relative } from "path";
import { getOmcRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { readModeState } from '../../lib/mode-state-io.js';
import type { AutopilotState } from '../autopilot/types.js';
import type { RalphLoopState } from '../ralph/loop.js';
import { findPrdPath, getPrdStatus, readPrdFromPath } from '../ralph/prd.js';
import { readBoulderState, getPlanProgress } from '../../features/boulder-state/index.js';
import { loadContextText } from '../../../scripts/lib/context-text-loader.mjs';
import { maskJevState } from '../../../scripts/lib/jev-state-mask.mjs';
import { readAgentList } from '../../lib/task-list-read.js';
import { isTaskIncomplete, readTaskFiles } from '../todo-continuation/index.js';
import { dispatchNotificationInBackground } from '../background-notifications.js';
import { getNotificationConfig, isCompactionEventSwitchedOn } from '../../notifications/config.js';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';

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
    ralplan?: { phase: string };
    ultragoal?: { cycle: number; story: string; artifact: string };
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
  /**
   * Current work at compaction time, read from the transcript tail. Written only with OMC_JEV_CHECKPOINT=active;
   * the restore reader reads these fields.
   */
  current_work?: {
    last_user_message?: string;
    last_tool_call?: { tool: string; where?: string };
    recent_files?: string[];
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
  const checkpointDir = join(getOmcRoot(resolveSessionStateAnchor(directory)), "state", CHECKPOINT_DIR);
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
  const notepadsDir = join(getOmcRoot(resolveSessionStateAnchor(directory)), "notepads");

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

  // Opt-in (OMC_PRECOMPACT_MODES=1): the ralplan phase and the ultragoal story join the checkpoint. Off by default, so the
  // checkpoint, its restore block and the state reads at PreCompact stay as they were.
  if (process.env.OMC_PRECOMPACT_MODES === "1") {
    const ralplan = readModeState<{ active?: boolean; current_phase?: string; phase?: string }>(
      "ralplan",
      directory,
      sessionId,
      (error) => console.error("[PreCompact] Error reading ralplan-state.json:", error),
    );
    if (ralplan?.active) {
      modes.ralplan = { phase: ralplan.current_phase || ralplan.phase || "unknown" };
    }

    const ultragoal = await activeUltragoalMode(directory, sessionId);
    if (ultragoal) modes.ultragoal = ultragoal;
  }

  return modes;
}

/**
 * The ultragoal mode of a checkpoint, for the session that runs the ultragoal: its session ultragoal state must be active, and
 * then the plan's active story (activeGoalId) and artifact are recorded. The plan itself is project-wide, so without this
 * session check every session of the project would be checkpointed into a story it never started. The cycle count is the
 * consecutive stop blocks without progress that the session counted (stopProgress.blocks, kept with OMC_JEV_STOP_PROGRESS=1; 0 otherwise).
 */
async function activeUltragoalMode(
  directory: string,
  sessionId?: string,
): Promise<CompactCheckpoint["active_modes"]["ultragoal"] | undefined> {
  if (!sessionId) return undefined;
  const state = readModeState<{ active?: boolean; stopProgress?: { blocks?: unknown } }>("ultragoal", directory, sessionId);
  if (!state?.active) return undefined;
  // Loaded here, not at the top of the module: the ultragoal module imports the subagent tracker, and this runs only with
  // OMC_PRECOMPACT_MODES=1.
  const { readUltragoalPlan, resolveActivePlanId, ultragoalGoalsPath } = await import("../../ultragoal/artifacts.js");
  let plan: Awaited<ReturnType<typeof readUltragoalPlan>>;
  try {
    plan = await readUltragoalPlan(directory, await resolveActivePlanId(directory));
  } catch {
    return undefined;
  }
  if (!plan.activeGoalId) return undefined;
  const cycle = typeof state.stopProgress?.blocks === "number" ? state.stopProgress.blocks : 0;
  // goals.json is project data: control characters become spaces, so the restore line stays one line.
  const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, " ");
  // The artifact is the plan file as seen from the cwd (the same file a restore at the git root reads). From a git subdirectory
  // it is the absolute path, so a restore from any directory reads the same file.
  const goalsFile = ultragoalGoalsPath(directory, plan.planId);
  const artifact = resolveSessionStateAnchor(directory) === directory
    ? relative(directory, goalsFile).split("\\").join("/")
    : goalsFile;
  return { cycle, story: oneLine(plan.activeGoalId), artifact: oneLine(artifact) };
}

/**
 * Read TODO counts. The main list of the task list (items without a task id, OMC_TASK_LIST=1) and the native task store of the
 * session count first: a native task is completed, or pending or in progress while it is incomplete. Without any task, the
 * todos.json files count.
 */
async function readTodoSummary(directory: string, sessionId?: string): Promise<{
  pending: number;
  in_progress: number;
  completed: number;
}> {
  const summary = { pending: 0, in_progress: 0, completed: 0 };
  if (sessionId) {
    const record = await readAgentList(directory, sessionId);
    for (const item of record?.items ?? []) {
      if (item.id !== undefined) continue; // a mirror of a native task: counted from the store below
      if (item.status === 'pending') summary.pending++;
      else if (item.status === 'in_progress') summary.in_progress++;
      else if (item.status === 'completed') summary.completed++;
    }
    for (const task of readTaskFiles(sessionId)) {
      if (task.status === 'completed') summary.completed++;
      else if (isTaskIncomplete(task)) {
        if (task.status === 'pending') summary.pending++;
        else summary.in_progress++;
      }
    }
    if (summary.pending + summary.in_progress + summary.completed > 0) return summary;
  }

  const todoPaths = [
    join(directory, ".claude", "todos.json"),
    join(getOmcRoot(resolveSessionStateAnchor(directory)), "state", "todos.json"),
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

// OMC_JEV_CHECKPOINT=active: the current work of the checkpoint, read from the tail of the transcript: the last user request, the last tool
// call and up to five recent file paths. Every text goes through maskJevState, the mask of the Jev points; a text it cannot mask completely is
// dropped (fail closed).
const CURRENT_WORK_CHARS = 200;
const CURRENT_WORK_WHERE_CHARS = 120;
const CURRENT_WORK_FILES = 5;
const CURRENT_WORK_TAIL_BYTES = 64 * 1024;
const CURRENT_WORK_FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "Read"]);

interface TranscriptBlock {
  type?: unknown;
  text?: unknown;
  name?: unknown;
  input?: unknown;
}

interface TranscriptEntry {
  isMeta?: unknown;
  message?: { role?: unknown; content?: unknown };
}

const currentWorkMeta = (text: string): boolean =>
  /^(<system-reminder>|<task-notification>|\[SYSTEM NOTIFICATION)/i.test(text.trim());

const currentWorkClip = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
};

// The Jev state mask of one text; "" when it cannot mask the text completely (it throws), so the text is left out.
function currentWorkMask(text: string): string {
  try {
    const masked = maskJevState(text);
    return typeof masked === "string" ? masked : "";
  } catch {
    return "";
  }
}

function currentWorkPathOf(input: Record<string, unknown>): string | undefined {
  if (typeof input.file_path === "string" && input.file_path) return input.file_path;
  if (typeof input.notebook_path === "string" && input.notebook_path) return input.notebook_path;
  return undefined;
}

/**
 * Read the current work from the last 64 KiB of the transcript (OMC_JEV_CHECKPOINT=active).
 */
export function collectCurrentWork(transcriptPath: string | undefined): CompactCheckpoint["current_work"] {
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return undefined;
    const stat = statSync(transcriptPath);
    if (!stat.isFile() || stat.size <= 0) return undefined;

    const fd = openSync(transcriptPath, "r");
    let tail: string;
    try {
      const size = Math.min(stat.size, CURRENT_WORK_TAIL_BYTES);
      const buf = Buffer.alloc(size);
      const read = readSync(fd, buf, 0, size, stat.size - size);
      tail = buf.toString("utf8", 0, read);
    } finally {
      closeSync(fd);
    }

    const rows = tail.split("\n").filter((row) => row.length > 0).reverse();
    let lastUserMessage: string | undefined;
    let lastToolCall: { tool: string; where?: string } | undefined;
    const recentFiles: string[] = [];
    for (const row of rows) {
      if (lastUserMessage !== undefined && lastToolCall !== undefined && recentFiles.length >= CURRENT_WORK_FILES) break;
      let entry: TranscriptEntry | null;
      try {
        entry = JSON.parse(row) as TranscriptEntry | null;
      } catch {
        continue;
      }
      const message = entry?.message;
      const content = message?.content;
      const blocks: TranscriptBlock[] =
        typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];

      if (lastUserMessage === undefined && entry?.isMeta !== true && message?.role === "user") {
        const text = blocks
          .flatMap((b) => (b?.type === "text" && typeof b.text === "string" && b.text.length > 0 && !currentWorkMeta(b.text) ? [b.text] : []))
          .join(" ")
          .trim();
        if (text) lastUserMessage = currentWorkClip(currentWorkMask(text), CURRENT_WORK_CHARS);
      }

      if (Array.isArray(content)) {
        // Rows are read newest first; the blocks inside a row must be too.
        for (const block of [...blocks].reverse()) {
          if (block?.type !== "tool_use" || !block.name) continue;
          const name = String(block.name);
          const input = (block.input && typeof block.input === "object" ? block.input : {}) as Record<string, unknown>;
          const file = currentWorkPathOf(input);
          if (lastToolCall === undefined) {
            const raw = file ?? String(input.command ?? input.pattern ?? input.url ?? "");
            const where = currentWorkClip(currentWorkMask(raw), CURRENT_WORK_WHERE_CHARS);
            lastToolCall = { tool: name, ...(where ? { where } : {}) };
          }
          if (file !== undefined && CURRENT_WORK_FILE_TOOLS.has(name) && recentFiles.length < CURRENT_WORK_FILES) {
            const path = currentWorkMask(file);
            if (path && !recentFiles.includes(path)) recentFiles.push(path);
          }
        }
      }
    }

    const work: NonNullable<CompactCheckpoint["current_work"]> = {};
    if (lastUserMessage) work.last_user_message = lastUserMessage;
    if (lastToolCall !== undefined) work.last_tool_call = lastToolCall;
    if (recentFiles.length > 0) work.recent_files = recentFiles;
    return Object.keys(work).length > 0 ? work : undefined;
  } catch (error) {
    console.error("[PreCompact] Error collecting current work:", error);
    return undefined;
  }
}

/**
 * Create a compact checkpoint
 * `extra.currentWorkActive` adds the current_work block read from `extra.transcriptPath` (OMC_JEV_CHECKPOINT=active).
 */
export async function createCompactCheckpoint(
  directory: string,
  trigger: "manual" | "auto",
  sessionId?: string,
  extra?: { transcriptPath?: string; currentWorkActive?: boolean },
): Promise<CompactCheckpoint> {
  const activeModes = await saveModeSummary(directory, sessionId);
  const todoSummary = await readTodoSummary(directory, sessionId);
  const planRefs = collectPlanRefs(directory, sessionId);

  const checkpoint: CompactCheckpoint = {
    created_at: new Date().toISOString(),
    session_id: sessionId,
    trigger,
    active_modes: activeModes as CompactCheckpoint["active_modes"],
    todo_summary: todoSummary,
    wisdom_exported: false,
    plan_refs: planRefs,
  };
  if (extra?.currentWorkActive) checkpoint.current_work = collectCurrentWork(extra.transcriptPath);
  return checkpoint;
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
  const checkpoint = await createCompactCheckpoint(directory, input.trigger, input.session_id, {
    transcriptPath: input.transcript_path,
    currentWorkActive: process.env.OMC_JEV_CHECKPOINT === "active",
  });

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

  // Notify the start of the compaction. Off by default: the switch is checked here, so with it off no
  // child is spawned. The child keeps this hook's output empty. An off-record session sends nothing.
  if (
    process.env.OMC_NOTIFY !== "0" &&
    !offRecordMarkedSync(input.session_id) &&
    isCompactionEventSwitchedOn(getNotificationConfig(), "compact-start")
  ) {
    dispatchNotificationInBackground("compact-start", {
      sessionId: input.session_id,
      projectPath: directory,
      profileName: process.env.OMC_NOTIFY_PROFILE,
      compactTrigger: input.trigger,
    });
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
