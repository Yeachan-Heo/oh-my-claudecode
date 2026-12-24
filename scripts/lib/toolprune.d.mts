/** Types of toolprune.mjs (the TypeScript command imports it). */

export type ToolPruneMode = 'off' | 'propose' | 'apply';

export interface ToolPruneThresholds {
  /** Sessions of the project looked back over. */
  sessions: number;
  /** Calls a session needs to count. */
  minCalls: number;
  /** Minutes without an active session of the project before SessionStart writes. */
  quietMinutes: number;
}

export interface ToolPruneStats {
  sessions: Record<string, unknown>;
}

export type ToolPruneQuiet = { ok: true } | { ok: false; message: string };

export type ToolPruneResult = { ok: true; added: string[] } | { ok: false; message: string };

/**
 * `unrecorded`: known rules that the settings deny while no record exists; restore leaves them in place. `legacy`: known rules that an
 * older project file lists and the settings still deny; restore leaves them in place too. A single directory returns both lists;
 * an array restores each directory and returns the removed rules, naming the first directory that refuses.
 */
export type ToolPruneRestore = { ok: true; removed: string[]; unrecorded: string[]; legacy: string[] } | { ok: false; message: string; removed?: string[] };

/** Every candidate tool: NotebookEdit, then the MCP candidates with their full names. */
export const TOOLPRUNE_CANDIDATES: readonly string[];

/** Tools never pruned, with full names: the built-in core and web tools, the guidance-named and mode-critical MCP tools, the task list. */
export const TOOLPRUNE_NEVER_PRUNED: readonly string[];

export const TOOLPRUNE_MCP_PREFIX: string;

/** 'off' unless OMC_TOOLPRUNE is 'propose' or 'apply'. */
export function toolPruneMode(env?: Record<string, string | undefined>): ToolPruneMode;

/**
 * The key of the statistics and of every file: the workspace root, else the git top level, else the directory itself, of
 * CLAUDE_PROJECT_DIR, else of the Claude Code process directory (CLAUDE_PID), else of `directory`.
 */
export function toolPruneProjectKey(directory: string, env?: Record<string, string | undefined>): string;

/** The directory of the session's settings file and state file: the session start directory, not its project root. */
export function toolPruneSettingsDir(directory: string, env?: Record<string, string | undefined>): string;

/** The directories restore looks in: the settings directory and its project root. */
export function toolPruneRestoreDirs(directory: string, env?: Record<string, string | undefined>): string[];

export function toolPruneThresholds(env?: Record<string, string | undefined>): ToolPruneThresholds;

/** The statistics written by the PostToolUse verifier; a missing or broken file reads as no sessions. */
export function readStats(statsFile?: string): ToolPruneStats;

export function proposeTools(stats: ToolPruneStats, project: string, thresholds: Pick<ToolPruneThresholds, 'sessions' | 'minCalls'>): string[];

export function quietCheck(
  stats: ToolPruneStats,
  project: string,
  options: { quietMinutes: number; nowSec?: number },
): ToolPruneQuiet;

export function applyTools(projectDir: string, tools: readonly string[]): ToolPruneResult;

export function restoreTools(projectDir: string): ToolPruneRestore;
export function restoreTools(projectDirs: readonly string[]): { ok: true; removed: string[] } | { ok: false; message: string; removed: string[] };

/** The file that records the deny rules applied for one project (under the state root, one file per project). */
export function toolPruneRecordPath(projectDir: string): string;

/** SessionStart: the one-line notice when mode apply wrote the proposal, otherwise null. */
export function applyToolPruneAtSessionStart(
  projectDir: string,
  options?: { env?: Record<string, string | undefined>; statsFile?: string; nowSec?: number },
): string | null;
