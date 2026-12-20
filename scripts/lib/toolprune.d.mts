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

export type ToolPruneRestore = { ok: true; removed: string[] } | { ok: false; message: string };

/** Every candidate tool: NotebookEdit, then the MCP candidates with their full names. */
export const TOOLPRUNE_CANDIDATES: readonly string[];

/** Tools never pruned, with full names: the built-in core and web tools, the guidance-named and mode-critical MCP tools, the task list. */
export const TOOLPRUNE_NEVER_PRUNED: readonly string[];

export const TOOLPRUNE_MCP_PREFIX: string;

/** 'off' unless OMC_TOOLPRUNE is 'propose' or 'apply'. */
export function toolPruneMode(env?: Record<string, string | undefined>): ToolPruneMode;

export function toolPruneThresholds(env?: Record<string, string | undefined>): ToolPruneThresholds;

/** The statistics written by the PostToolUse verifier; a missing or broken file reads as no sessions. */
export function readStats(statsFile?: string): ToolPruneStats;

export function proposeTools(stats: ToolPruneStats, project: string, thresholds: Pick<ToolPruneThresholds, 'sessions' | 'minCalls'>): string[];

export function quietCheck(
  stats: ToolPruneStats,
  project: string,
  options: { quietMinutes: number; nowSec?: number },
): ToolPruneQuiet;

/** The project root of a directory: the workspace or git root above it, else the directory itself. */
export function pruneProjectRoot(directory: string, env?: Record<string, string | undefined>): string;

/** The record file of a project's deny rules under the state root. */
export function pruneRecordFile(stateRoot: string, projectDir: string): string;

export function applyTools(projectDir: string, tools: readonly string[], options: { stateRoot: string }): ToolPruneResult;

export function restoreTools(projectDir: string, options: { stateRoot: string }): ToolPruneRestore;

/** SessionStart: the one-line notice when mode apply wrote the proposal, otherwise null. */
export function applyToolPruneAtSessionStart(
  projectDir: string,
  options: { env?: Record<string, string | undefined>; statsFile?: string; nowSec?: number; stateRoot: string },
): string | null;
