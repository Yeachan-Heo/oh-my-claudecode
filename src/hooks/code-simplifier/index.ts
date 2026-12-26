/**
 * Code Simplifier Stop Hook
 *
 * Intercepts Stop events to automatically delegate recently modified files
 * to the code-simplifier agent for cleanup and simplification.
 *
 * Opt-in via global OMC config.json (XDG-aware on Linux/Unix, legacy ~/.omc fallback)
 * Default: disabled (opt-in only)
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { getGlobalOmcConfigCandidates } from '../../utils/paths.js';
import { recordSimplifierTriggerShadow } from './jev-shadow.js';

/** Config shape for the code-simplifier feature */
export interface CodeSimplifierConfig {
  enabled: boolean;
  /** File extensions to include (default: common source extensions) */
  extensions?: string[];
  /** Maximum number of files to simplify per stop event (default: 10) */
  maxFiles?: number;
}

/** Global OMC config shape (subset relevant to code-simplifier) */
interface OmcGlobalConfig {
  codeSimplifier?: CodeSimplifierConfig;
}

/** Result returned to the Stop hook dispatcher */
export interface CodeSimplifierHookResult {
  shouldBlock: boolean;
  message: string;
}

const DEFAULT_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs'];
const DEFAULT_MAX_FILES = 10;

/** Marker filename used to prevent re-triggering within the same turn cycle */
export const TRIGGER_MARKER_FILENAME = 'code-simplifier-triggered.marker';

/**
 * Read the global OMC config from the XDG-aware location, with legacy
 * ~/.omc/config.json fallback for backward compatibility.
 * Returns null if the file does not exist or cannot be parsed.
 */
export function readOmcConfig(): OmcGlobalConfig | null {
  for (const configPath of getGlobalOmcConfigCandidates('config.json')) {
    if (!existsSync(configPath)) {
      continue;
    }

    try {
      return JSON.parse(readFileSync(configPath, 'utf-8')) as OmcGlobalConfig;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Check whether the code-simplifier feature is enabled in config.
 * Disabled by default — requires explicit opt-in.
 */
export function isCodeSimplifierEnabled(): boolean {
  const config = readOmcConfig();
  return config?.codeSimplifier?.enabled === true;
}

/**
 * Get list of recently modified source files via `git diff HEAD --name-only`. Deleted files are left out
 * (--diff-filter=d) and paths are printed unquoted (core.quotepath=false), so non-ASCII names match the extensions.
 * Returns an empty array if git is unavailable or no files are modified.
 */
export function getModifiedFiles(
  cwd: string,
  extensions: string[] = DEFAULT_EXTENSIONS,
  maxFiles: number = DEFAULT_MAX_FILES,
): string[] {
  try {
    const output = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--name-only', '--diff-filter=d'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });

    return output
      .trim()
      .split('\n')
      .filter((file) => file.trim().length > 0)
      .filter((file) => extensions.some((ext) => file.endsWith(ext)))
      .slice(0, maxFiles);
  } catch {
    return [];
  }
}

/**
 * Check whether the code-simplifier was already triggered this turn
 * (marker file present in the state directory).
 */
export function isAlreadyTriggered(stateDir: string): boolean {
  return existsSync(join(stateDir, TRIGGER_MARKER_FILENAME));
}

/**
 * Write the trigger marker to prevent re-triggering in the same turn cycle.
 */
export function writeTriggerMarker(stateDir: string): void {
  try {
    if (!existsSync(stateDir)) {
      mkdirSync(stateDir, { recursive: true });
    }
    writeFileSync(join(stateDir, TRIGGER_MARKER_FILENAME), new Date().toISOString(), 'utf-8');
  } catch {
    // Ignore write errors — marker is best-effort
  }
}

/**
 * Clear the trigger marker after a completed simplification round,
 * allowing the hook to trigger again on the next turn.
 */
export function clearTriggerMarker(stateDir: string): void {
  try {
    const markerPath = join(stateDir, TRIGGER_MARKER_FILENAME);
    if (existsSync(markerPath)) {
      unlinkSync(markerPath);
    }
  } catch {
    // Ignore removal errors
  }
}

/**
 * Build the message injected into Claude's context when code-simplifier triggers.
 */
export function buildSimplifierMessage(files: string[]): string {
  const fileList = files.map((f) => `  - ${f}`).join('\n');
  const fileArgs = files.join('\\n');

  return `[CODE SIMPLIFIER] Recently modified files detected. Delegate to the code-simplifier agent to simplify the following files for clarity, consistency, and maintainability (without changing behavior):

${fileList}

Use: Task(subagent_type="oh-my-claudecode:code-simplifier", prompt="Simplify the recently modified files:\\n${fileArgs}")`;
}

/**
 * Process the code-simplifier stop hook.
 *
 * Logic:
 * 1. Return early (no block) if the feature is disabled
 * 2. If already triggered this turn (marker present), clear marker and allow stop
 * 3. Get modified files via git diff HEAD
 * 4. Return early if no relevant files are modified
 * 5. Write trigger marker and inject the simplifier delegation message
 *
 * @deprecated No API replacement; removed in the next major. The hook in scripts/code-simplifier.mjs is unchanged. See docs/MIGRATION.md.
 */
export function processCodeSimplifier(
  cwd: string,
  stateDir: string,
): CodeSimplifierHookResult {
  if (!isCodeSimplifierEnabled()) {
    return { shouldBlock: false, message: '' };
  }

  // If already triggered this turn, clear marker and allow stop
  if (isAlreadyTriggered(stateDir)) {
    clearTriggerMarker(stateDir);
    return { shouldBlock: false, message: '' };
  }

  const config = readOmcConfig();
  const extensions = config?.codeSimplifier?.extensions ?? DEFAULT_EXTENSIONS;
  const maxFiles = config?.codeSimplifier?.maxFiles ?? DEFAULT_MAX_FILES;
  const files = getModifiedFiles(cwd, extensions, maxFiles);

  if (files.length === 0) {
    return { shouldBlock: false, message: '' };
  }

  // Jev advisory point "simplifier-trigger" (ticket 12): record the fire-once
  // heuristic vs Jev's Noul in shadow mode. Fire-and-forget and twin-decided —
  // the returned block/message below is unchanged with or without a Jev key.
  void recordSimplifierTriggerShadow({
    cwd,
    stateDir,
    files,
    shouldBlock: true,
  }).catch(() => {});

  writeTriggerMarker(stateDir);

  return {
    shouldBlock: true,
    message: buildSimplifierMessage(files),
  };
}
