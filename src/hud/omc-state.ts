/**
 * OMC HUD - State Readers
 *
 * Read ralph and PRD state from existing OMC files.
 * These are read-only functions that don't modify the state files.
 */


import { existsSync, readFileSync, statSync, readdirSync } from 'fs';
import { join } from 'path';
import { getOmcRoot } from '../lib/worktree-paths.js';
import type {
  RalphStateForHud,
  PrdStateForHud,
} from './types.js';
import type { AutopilotStateForHud } from './elements/autopilot.js';
import { validateNamedWorkflowStateStructure } from '../hooks/autopilot/named-workflow-resume-validator.js';
import type { AutopilotState } from '../hooks/autopilot/types.js';
import { getPrdStatus, readPrdFromPath } from '../hooks/ralph/prd.js';
import { parseJevCore } from '../hooks/jev/config.js';
import { jevEnvironment, jevEnvironmentFromSettings, readJevLiveState, readPointStates, type JevLiveState } from '../hooks/jev/live-state.js';
import { JEV_POINT_NAMES } from '../../scripts/lib/jev-points.mjs';

/**
 * Maximum age for state files to be considered "active".
 * Files older than this are treated as stale/abandoned.
 */
const MAX_STATE_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours

/**
 * Check if a state file is stale based on file modification time.
 */
function isStateFileStale(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    const age = Date.now() - stat.mtimeMs;
    return age > MAX_STATE_AGE_MS;
  } catch {
    return true; // Treat errors as stale
  }
}

/**
 * Resolve state file path with fallback chain:
 * 1. Session-scoped paths (.omc/state/sessions/{id}/{filename}) - newest first
 * 2. Standard path (.omc/state/{filename})
 * 3. Legacy path (.omc/{filename})
 *
 * Returns the most recently modified matching path, or null if none found.
 * This ensures the HUD displays state from any active session (Issue #456).
 */
function resolveStatePath(directory: string, filename: string, sessionId?: string): string | null {
  const omcRoot = getOmcRoot(directory);

  if (sessionId) {
    const sessionPath = join(omcRoot, 'state', 'sessions', sessionId, filename);
    return existsSync(sessionPath) ? sessionPath : null;
  }

  let bestPath: string | null = null;
  let bestMtime = 0;

  // Check session-scoped paths first (most likely location after Issue #456 fix)
  const sessionsDir = join(omcRoot, 'state', 'sessions');
  if (existsSync(sessionsDir)) {
    try {
      const entries = readdirSync(sessionsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const sessionFile = join(sessionsDir, entry.name, filename);
        if (existsSync(sessionFile)) {
          try {
            const mtime = statSync(sessionFile).mtimeMs;
            if (mtime > bestMtime) {
              bestMtime = mtime;
              bestPath = sessionFile;
            }
          } catch {
            // Skip on stat error
          }
        }
      }
    } catch {
      // Ignore readdir errors
    }
  }

  // Check standard path
  const newPath = join(omcRoot, 'state', filename);
  if (existsSync(newPath)) {
    try {
      const mtime = statSync(newPath).mtimeMs;
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestPath = newPath;
      }
    } catch {
      if (!bestPath) bestPath = newPath;
    }
  }

  // Check legacy path
  const legacyPath = join(omcRoot, filename);
  if (existsSync(legacyPath)) {
    try {
      const mtime = statSync(legacyPath).mtimeMs;
      if (mtime > bestMtime) {
        bestPath = legacyPath;
      }
    } catch {
      if (!bestPath) bestPath = legacyPath;
    }
  }

  return bestPath;
}

// ============================================================================
// Ralph State
// ============================================================================

interface RalphLoopState {
  active: boolean;
  iteration: number;
  max_iterations: number;
  prd_mode?: boolean;
  current_story_id?: string;
}

/**
 * Read Ralph Loop state for HUD display.
 * Returns null if no state file exists or on error.
 */
export function readRalphStateForHud(directory: string, sessionId?: string): RalphStateForHud | null {
  const stateFile = resolveStatePath(directory, 'ralph-state.json', sessionId);

  if (!stateFile) {
    return null;
  }

  // Check for stale state file (abandoned session)
  if (isStateFileStale(stateFile)) {
    return null;
  }

  try {
    const content = readFileSync(stateFile, 'utf-8');
    const state = JSON.parse(content) as RalphLoopState;

    if (!state.active) {
      return null;
    }

    return {
      active: state.active,
      iteration: state.iteration,
      maxIterations: state.max_iterations,
      prdMode: state.prd_mode,
      currentStoryId: state.current_story_id,
    };
  } catch {
    return null;
  }
}

// ============================================================================
// PRD State
// ============================================================================

interface UserStory {
  id: string;
  passes: boolean;
  priority: number;
  architectVerified?: boolean;
}

interface PRD {
  userStories: UserStory[];
}

/**
 * Read PRD state for HUD display.
 * Checks both root prd.json and .omc/prd.json.
 *
 * Completion is judged with the same predicate Ralph uses (`getPrdStatus`):
 * a story counts only when its `passes` claim is revision-bound and the
 * architect has approved it. Otherwise the HUD shows a run as finished while
 * the loop is still waiting for reviewer sign-off.
 *
 * PRDs that do not satisfy the Ralph schema still render through the tolerant
 * read below, so display-only usage (a hand-written task list) keeps working.
 */
export function readPrdStateForHud(directory: string): PrdStateForHud | null {
  // Check root first
  let prdPath = join(directory, 'prd.json');

  if (!existsSync(prdPath)) {
    // Check .omc
    prdPath = join(getOmcRoot(directory), 'prd.json');

    if (!existsSync(prdPath)) {
      return null;
    }
  }

  const strict = readPrdFromPath(prdPath);
  if (strict.prd) {
    const status = getPrdStatus(strict.prd);
    return {
      currentStoryId: status.nextStory?.id ?? null,
      completed: status.completed,
      total: status.total,
    };
  }

  // Tolerant fallback for PRDs the Ralph schema rejects: keep the display but
  // never count a story the PRD explicitly marks as unverified.
  try {
    const content = readFileSync(prdPath, 'utf-8');
    const prd = JSON.parse(content) as PRD;

    if (!prd.userStories || !Array.isArray(prd.userStories)) {
      return null;
    }

    const stories = prd.userStories;
    const isComplete = (story: UserStory) => story.passes === true && story.architectVerified !== false;
    const completed = stories.filter(isComplete).length;
    const total = stories.length;

    // Find current story (first incomplete, sorted by priority)
    const incomplete = stories
      .filter((s) => !isComplete(s))
      .sort((a, b) => a.priority - b.priority);

    return {
      currentStoryId: incomplete[0]?.id || null,
      completed,
      total,
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Autopilot State
// ============================================================================

interface WorkflowDescriptor {
  descriptorVersion: number;
  workflowName: string;
  profileVersion: number;
  stages: string[];
  profileHash: string;
}

interface AutopilotStateFile {
  active: boolean;
  phase?: string;
  current_phase?: string;
  iteration: number;
  max_iterations: number;
  workflow?: WorkflowDescriptor;
  pipelineTracking?: {
    stages?: Array<{ id?: string; status?: string }>;
    currentStageIndex?: number;
    trackingRevision?: number;
    activationBoundary?: { transcriptPath?: string; byteOffset?: number } | null;
    completionObservations?: unknown[];
  };
  execution?: {
    tasks_completed?: number;
    tasks_total?: number;
    files_created?: string[];
  };
}


function hasNamedWorkflowMarker(state: AutopilotStateFile): boolean {
  const record = state as unknown as Record<string, unknown>;
  return ['workflow', 'workflowRunId', 'pipelineTracking'].some((marker) => (
    Object.prototype.hasOwnProperty.call(record, marker)
  ));
}

function getWorkflowHudState(state: AutopilotStateFile): AutopilotStateForHud['workflow'] | undefined {
  if (!hasNamedWorkflowMarker(state)) {
    return undefined;
  }
  const record = state as unknown as Record<string, unknown>;
  const sessionId = typeof record.session_id === 'string'
    ? record.session_id
    : undefined;
  if (!sessionId || !validateNamedWorkflowStateStructure(state as unknown as AutopilotState, sessionId)) {
    return { invalid: true };
  }

  const workflow = state.workflow!;
  const pipelineTracking = state.pipelineTracking!;
  const currentStageIndex = pipelineTracking.currentStageIndex!;
  const currentStage = pipelineTracking.stages![currentStageIndex]?.id;
  return {
    name: workflow.workflowName,
    version: workflow.profileVersion,
    shortHash: workflow.profileHash.slice(0, 12),
    currentStage: currentStage ?? 'complete',
    currentStageIndex: Math.min(currentStageIndex + 1, workflow.stages.length),
    stagesTotal: workflow.stages.length,
  };
}


/**
 * Read Autopilot state for HUD display.
 * Returns shape matching AutopilotStateForHud from elements/autopilot.ts.
 */
export function readAutopilotStateForHud(directory: string, sessionId?: string): AutopilotStateForHud | null {
  const stateFile = resolveStatePath(directory, 'autopilot-state.json', sessionId);

  if (!stateFile) {
    return null;
  }

  // Check for stale state file (abandoned session)
  if (isStateFileStale(stateFile)) {
    return null;
  }

  try {
    const content = readFileSync(stateFile, 'utf-8');
    const state = JSON.parse(content) as AutopilotStateFile;

    if (!state.active) {
      return null;
    }

    const phase = state.phase ?? state.current_phase;
    if (!phase) {
      return null;
    }

    return {
      active: state.active,
      phase,
      iteration: state.iteration,
      maxIterations: state.max_iterations,
      tasksCompleted: state.execution?.tasks_completed,
      tasksTotal: state.execution?.tasks_total,
      filesCreated: state.execution?.files_created?.length,
      workflow: getWorkflowHudState(state),
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Combined State Check
// ============================================================================

/**
 * Check if any OMC mode is currently active
 */
export function isAnyModeActive(directory: string, sessionId?: string): boolean {
  const ralph = readRalphStateForHud(directory, sessionId);
  const autopilot = readAutopilotStateForHud(directory, sessionId);

  return (ralph?.active ?? false) || (autopilot?.active ?? false);
}

/**
 * Get active skill names for display
 */
export function getActiveSkills(directory: string, sessionId?: string): string[] {
  const skills: string[] = [];

  const autopilot = readAutopilotStateForHud(directory, sessionId);
  if (autopilot?.active) {
    skills.push('autopilot');
  }

  const ralph = readRalphStateForHud(directory, sessionId);
  if (ralph?.active) {
    skills.push('ralph');
  }

  return skills;
}

/**
 * The Jev state for the HUD, read the way `omc jev status` reads it: the environment (settings env block included),
 * the points and, only while a point runs, the breaker file. Null while no judgment point runs. Never throws: a failed
 * read shows nothing. `settings` is the settings.json object the HUD has already read; without it the file is read here.
 * `projectRoot` is the project root the HUD already resolved: its project file decides the external LLM ban, as it does for the hooks.
 */
export function readJevStateForHud(
  processEnv: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  settings?: unknown,
  projectRoot?: string,
): JevLiveState | null {
  try {
    const env = settings === undefined ? jevEnvironment(processEnv).env : jevEnvironmentFromSettings(processEnv, settings);
    const config = parseJevCore(env, projectRoot);
    if (readPointStates(config, JEV_POINT_NAMES).every((point) => point.state === 'off')) return null;
    return readJevLiveState(env, config, JEV_POINT_NAMES, now);
  } catch {
    return null;
  }
}

// Re-export for convenience
export type { AutopilotStateForHud } from './elements/autopilot.js';
