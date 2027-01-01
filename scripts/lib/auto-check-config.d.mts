// Types of lib/auto-check-config.mjs for the TypeScript feature panel and tests. Only the exports they use are declared.

/** The command to start for one argv: the program and its arguments, or why it cannot start on this platform. */
export type SpawnSpec =
  | { command: string; args: string[]; windowsVerbatimArguments: boolean }
  | { missing: string }
  | { refused: string };

/** The Stop budget from OMC_AUTO_CHECK_STOP_BUDGET_MS: kept between 1000 and 115000 ms; a missing or non-positive value gives 115000. */
export function stopBudgetMs(raw: unknown): number;

/** How to start an argv on this platform. Windows shims are started through cmd.exe. */
export function spawnSpecFor(argv: string[], platform?: string, comspec?: string, pathEnv?: string): SpawnSpec;

/** The working tree of `dir` and the repository it belongs to: `root` is the directory with the `.git` entry (or `dir` outside git), `key` the main repository of that tree. `unresolved` is true when its git link cannot be read. */
export function repoOf(dir: string): { root: string; key: string; unresolved: boolean };

/** Whether the user config has at least one repository entry under `autoCheck.repos`. */
export function hasAutoCheckEntries(): boolean;

/** A lint preset name: the linter that detectAutoCheck can suggest for a repository. */
export type AutoCheckPreset = 'eslint' | 'ruff' | 'golangci-lint' | 'rubocop';

/** The `autoCheck` settings of one repository, with defaults applied. */
export interface AutoCheckConfig {
  lint: Record<string, { argv: string[]; bin?: string }>;
  test: string[] | null;
  testTimeoutMs: number;
  maxFixRounds: number;
}

/** The working tree of `dir` (the directory with its `.git` entry) and the key its settings are saved under: the main repository of a worktree. `unresolved` is true when its git link cannot be read. */
export function repoOf(dir: string): { root: string; key: string; unresolved: boolean };

/** The `autoCheck` settings of the repository `key` (from repoOf), or null when the user config has no entry for it. */
export function readAutoCheckConfig(key: string): AutoCheckConfig | null;

/** The lint preset and the test command that the files of the repository at `root` suggest. */
export function detectAutoCheck(root: string): { preset: AutoCheckPreset | null; test: string[] | null };
