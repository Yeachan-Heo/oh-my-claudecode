/** Types of tdd-guard.mjs (the TypeScript sources import the init writer). */

/** One file of `omc tdd-guard init`: its path, and whether this run created it (false when it was kept). */
export interface TddGuardDefaultFile {
  path: string;
  created: boolean;
}

/**
 * Writes the default rules.json and instructions.md under the rules root of the project (resolveTddRulesRoot in
 * scripts/lib/state-root.mjs: the state root inside git or a workspace, else the .omc of the directory). A file that exists is kept.
 */
export function writeTddGuardDefaults(projectDir: string): Promise<TddGuardDefaultFile[]>;

/** The test command of a Bash call: true when the command runs a test suite (see tdd-guard.mjs). */
export function isTestCommand(command: string): boolean;

/** The first write of a tool call or a Bash command that the TDD hardening refuses, as `{what, path}`, or null (see tdd-guard.mjs). */
export function tddStateTarget(
  toolName: string,
  data: { tool_input?: Record<string, unknown> },
  cwd: string,
  options: { rulesDir: string; stateRoot: string },
): { what: string; path: string } | null;
