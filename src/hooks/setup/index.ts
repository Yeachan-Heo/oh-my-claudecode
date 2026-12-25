/**
 * Setup Hook Module
 *
 * Handles the OMC maintenance trigger: prunes old state files and removes
 * orphaned session state.
 */

import { existsSync, readdirSync, statSync, unlinkSync, readFileSync } from 'fs';
import { join } from 'path';

import { getOmcRoot } from '../../lib/worktree-paths.js';
import { SESSION_END_MODE_STATE_FILES } from '../../lib/mode-names.js';

// ============================================================================
// Types
// ============================================================================

export interface SetupInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: 'Setup';
  trigger: 'maintenance';
}

export interface SetupResult {
  directories_created: string[];
  configs_validated: string[];
  errors: string[];
  env_vars_set: string[];
}

export interface HookOutput {
  continue: boolean;
  hookSpecificOutput: {
    hookEventName: 'Setup';
    additionalContext: string;
  };
}

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_STATE_MAX_AGE_DAYS = 7;

// ============================================================================
// Maintenance Functions
// ============================================================================

/**
 * The v2 skill ledger (skill-active-state.json) has no top-level `active`. A workflow slot without
 * `completed_at` is live, and so is an active support skill.
 */
function hasLiveSkillSlot(state: any): boolean {
  const slots = Object.values(state.active_skills ?? {}) as Array<{ completed_at?: string | null } | null>;
  return slots.some((slot) => !!slot && !slot.completed_at) || state.support_skill?.active === true;
}

/**
 * Prune old state files from .omc/state directory
 */
export function pruneOldStateFiles(directory: string, maxAgeDays: number = DEFAULT_STATE_MAX_AGE_DAYS): number {
  const stateDir = join(getOmcRoot(directory), 'state');
  if (!existsSync(stateDir)) {
    return 0;
  }

  const cutoffTime = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  let deletedCount = 0;

  try {
    const files = readdirSync(stateDir);

    for (const file of files) {
      const filePath = join(stateDir, file);

      try {
        const stats = statSync(filePath);

        // Skip directories
        if (stats.isDirectory()) {
          continue;
        }

        // Check file age
        if (stats.mtimeMs < cutoffTime) {
          // Persistent user preferences are not runtime state; age-based pruning must not reset them.
          if (file === 'work-context.json') {
            continue;
          }

          // Only JSON state files are pruned. SQLite databases and lock files
          // (e.g. .state-mutation-locks.db) may be in use and are never deleted here.
          if (!file.endsWith('.json')) {
            continue;
          }

          // For mode state files, only skip if the mode is still active.
          // Inactive (cancelled/completed) mode states should be pruned
          // to prevent stale state reuse across sessions (issue #609).
          const modeStateFiles = [
            ...SESSION_END_MODE_STATE_FILES.map((entry) => entry.file),
            'ultrawork-state.json',
          ];
          if (modeStateFiles.includes(file)) {
            try {
              const content = readFileSync(filePath, 'utf-8');
              const state = JSON.parse(content);
              if (state.active === true || (file === 'skill-active-state.json' && hasLiveSkillSlot(state))) {
                continue; // Skip active mode states
              }
              // Inactive + old → safe to prune
            } catch {
              // If we can't parse the file, it's safe to prune
            }
          }

          unlinkSync(filePath);
          deletedCount++;
        }
      } catch {
        // Skip files we can't read/delete
      }
    }
  } catch {
    // Directory doesn't exist or can't be read
  }

  return deletedCount;
}

/**
 * Clean up orphaned state files (state files without corresponding active sessions)
 */
export function cleanupOrphanedState(directory: string): number {
  const stateDir = join(getOmcRoot(directory), 'state');
  if (!existsSync(stateDir)) {
    return 0;
  }

  let cleanedCount = 0;

  try {
    const files = readdirSync(stateDir);

    // Look for session-specific state files (pattern: *-session-*.json)
    const sessionFilePattern = /-session-[a-f0-9-]+\.json$/;

    for (const file of files) {
      if (sessionFilePattern.test(file)) {
        const filePath = join(stateDir, file);

        try {
          // Check if file is older than 24 hours (likely orphaned)
          const stats = statSync(filePath);
          const fileAge = Date.now() - stats.mtimeMs;
          const oneDayMs = 24 * 60 * 60 * 1000;

          if (fileAge > oneDayMs) {
            unlinkSync(filePath);
            cleanedCount++;
          }
        } catch {
          // Skip files we can't access
        }
      }
    }
  } catch {
    // Directory doesn't exist or can't be read
  }

  return cleanedCount;
}

/**
 * Process setup maintenance trigger
 */
export async function processSetupMaintenance(input: SetupInput): Promise<HookOutput> {
  const result: SetupResult = {
    directories_created: [],
    configs_validated: [],
    errors: [],
    env_vars_set: [],
  };

  let prunedFiles = 0;
  let orphanedCleaned = 0;

  try {
    // Prune old state files
    prunedFiles = pruneOldStateFiles(input.cwd, DEFAULT_STATE_MAX_AGE_DAYS);

    // Cleanup orphaned state
    orphanedCleaned = cleanupOrphanedState(input.cwd);
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : String(err));
  }

  const context = [
    `OMC maintenance completed:`,
    prunedFiles > 0 ? `- ${prunedFiles} old state files pruned` : null,
    orphanedCleaned > 0 ? `- ${orphanedCleaned} orphaned state files cleaned` : null,
    result.errors.length > 0 ? `- Errors: ${result.errors.length}` : null,
    prunedFiles === 0 && orphanedCleaned === 0 && result.errors.length === 0
      ? '- No maintenance needed'
      : null,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'Setup',
      additionalContext: context,
    },
  };
}
