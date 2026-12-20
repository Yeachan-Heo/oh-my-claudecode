/**
 * Factcheck Guard - Individual Check Functions
 *
 * Each function validates a specific aspect of the claims payload and
 * returns a list of mismatches. Ported from factcheck.py.
 */

import { existsSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, resolve, sep } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type {
  FactcheckPolicy,
  Mismatch,
  FactcheckMode,
} from './types.js';
import { REQUIRED_FIELDS, REQUIRED_GATES } from './types.js';

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

/**
 * Check for missing required top-level fields.
 */
export function checkMissingFields(claims: Record<string, unknown>): string[] {
  const missing: string[] = [];
  for (const field of REQUIRED_FIELDS) {
    if (!(field in claims)) {
      missing.push(field);
    }
  }
  return missing.sort();
}

/**
 * The gates object; any other shape (missing, primitive, array) counts as no gates.
 */
function gatesOf(claims: Record<string, unknown>): Record<string, unknown> {
  const gates = claims.gates;
  if (typeof gates === 'object' && gates !== null && !Array.isArray(gates)) {
    return gates as Record<string, unknown>;
  }
  return {};
}

/**
 * Check for missing required gates.
 */
export function checkMissingGates(claims: Record<string, unknown>): string[] {
  const gates = gatesOf(claims);
  const missing: string[] = [];
  for (const gate of REQUIRED_GATES) {
    if (!(gate in gates)) {
      missing.push(gate);
    }
  }
  return missing.sort();
}

// ---------------------------------------------------------------------------
// Gate checks
// ---------------------------------------------------------------------------

/**
 * Get required gates that are false.
 */
export function getFalseGates(claims: Record<string, unknown>): string[] {
  const gates = gatesOf(claims);
  const falseGates: string[] = [];
  for (const gate of REQUIRED_GATES) {
    if (gate in gates && gates[gate] !== true) {
      falseGates.push(gate);
    }
  }
  return falseGates.sort();
}

/**
 * Count source files (modified + created).
 */
export function sourceFileCount(claims: Record<string, unknown>): number {
  const modified = (claims.files_modified as string[]) ?? [];
  const created = (claims.files_created as string[]) ?? [];
  return modified.length + created.length;
}

// ---------------------------------------------------------------------------
// Path checks
// ---------------------------------------------------------------------------

/**
 * Absolute path with symlinks followed in its longest existing ancestor, so a
 * path that no longer exists still resolves through the links above it.
 */
function realPathOf(absPath: string): string {
  let existing = absPath;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absPath;
    rest.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...rest);
}

/**
 * Forms a claimed path is matched in: as written, resolved against the runtime
 * cwd, and with symlinks followed.
 */
function pathForms(pathStr: string, baseDir: string): string[] {
  const resolved = resolve(baseDir, pathStr);
  return [pathStr, resolved, realPathOf(resolved)];
}

/**
 * Prefix match on the resolved prefix and on its symlink-followed form. A
 * prefix matches the directory itself and what is below it, never a sibling
 * that only shares its name.
 */
function matchesPrefix(candidate: string, prefix: string): boolean {
  const base = resolve(prefix);
  return [base, realPathOf(base)].some(dir =>
    candidate === dir || candidate.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`),
  );
}

/** Claimed list entries as strings; a malformed entry is reported, never thrown on. */
function claimedStrings(value: unknown): string[] {
  return Array.from((value ?? []) as ArrayLike<unknown>, String);
}

/**
 * Check file paths for forbidden prefixes/substrings and existence.
 * Relative paths are resolved against runtimeCwd (default: process.cwd()).
 * Deleted paths get the forbidden checks but no existence check.
 */
export function checkPaths(
  claims: Record<string, unknown>,
  policy: FactcheckPolicy,
  runtimeCwd?: string,
): Mismatch[] {
  const out: Mismatch[] = [];
  const baseDir = runtimeCwd ?? process.cwd();

  const deletedPaths = claimedStrings(claims.files_deleted);
  const deleted = new Set(deletedPaths);
  const allPaths = new Set<string>([
    ...claimedStrings(claims.files_modified),
    ...claimedStrings(claims.files_created),
    ...claimedStrings(claims.artifacts_expected),
    ...deletedPaths,
  ]);

  for (const pathStr of allPaths) {
    const forms = pathForms(pathStr, baseDir);

    const prefixBlocked = policy.forbidden_path_prefixes.some(prefix =>
      forms.some(form => matchesPrefix(form, prefix)),
    );
    if (prefixBlocked) {
      out.push({ check: 'H', severity: 'FAIL', detail: `Forbidden path prefix: ${pathStr}` });
    } else if (policy.forbidden_path_substrings.some(fragment =>
      forms.some(form => form.includes(fragment)),
    )) {
      out.push({ check: 'H', severity: 'FAIL', detail: `Forbidden path fragment: ${pathStr}` });
    }

    if (!deleted.has(pathStr) && !existsSync(resolve(baseDir, pathStr))) {
      out.push({ check: 'C', severity: 'FAIL', detail: `File not found: ${pathStr}` });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Command checks
// ---------------------------------------------------------------------------

/** Shell control, redirection and substitution: such a command is not one simple read. */
const SHELL_CONTROL = /[;&<>`\r\n]|\$\(/;

/** Redirections that cannot write a file: to /dev/null, or stderr into stdout. */
const SAFE_REDIRECTION = /\s*\d?>\s*\/dev\/null(?=\s|$)|\s*\d?>&\d(?=\s|$)/g;

/** `find` actions that delete, run a command or write a file. */
const FIND_MUTATING_ACTIONS = new Set([
  '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls',
]);

/**
 * The command text in the spellings a forbidden path may take: `~`, `$HOME`,
 * `${HOME}`, `$CLAUDE_CONFIG_DIR` and `${CLAUDE_CONFIG_DIR}` are expanded, and
 * repeated and `/./` separators are collapsed in a second form.
 */
function commandForms(cmd: string): string[] {
  const home = homedir();
  const expanded = cmd
    .replace(/\$\{HOME\}|\$HOME\b/g, () => home)
    .replace(/\$\{CLAUDE_CONFIG_DIR\}|\$CLAUDE_CONFIG_DIR\b/g, () => getClaudeConfigDir())
    .replace(/(^|[\s'"=:])~(?=\/|\s|$)/g, (_, before: string) => `${before}${home}`);
  return [expanded, expanded.replace(/\/{2,}/g, '/').replace(/\/\.\//g, '/')];
}

/** Whether text contains needle followed by the end, a separator or a shell delimiter. */
function containsAtBoundary(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const next = text.charAt(at + needle.length);
    if (next === '' || /[\s/\\'"`;&|<>()]/.test(next)) return true;
  }
  return false;
}

/**
 * Whether a command names a forbidden prefix or fragment. Matching is textual:
 * symlinks and globs are not followed. A fragment is also tried without its
 * leading slash, so a relative `.omc/` counts.
 */
function referencesForbiddenPath(cmd: string, policy: FactcheckPolicy): boolean {
  return commandForms(cmd).some(form =>
    policy.forbidden_path_prefixes.some(prefix =>
      containsAtBoundary(form, prefix.replace(/[\\/]+$/, '')),
    ) ||
    policy.forbidden_path_substrings.some(fragment =>
      form.includes(fragment) || form.includes(fragment.replace(/^\//, '')),
    ),
  );
}

/** One pipeline stage: a readonly prefix and no mutating `find` action. */
function isReadOnlyStage(stage: string, policy: FactcheckPolicy): boolean {
  if (!policy.readonly_command_prefixes.some(prefix => stage.startsWith(prefix))) {
    return false;
  }
  if (/^find\s/.test(stage) && stage.split(/\s+/).some(t => FIND_MUTATING_ACTIONS.has(t))) {
    return false;
  }
  return true;
}

/**
 * Whether a command is a readonly pipeline: no shell control or redirection
 * apart from SAFE_REDIRECTION, and every stage is a readonly command.
 */
function isReadOnlyCommand(cmd: string, policy: FactcheckPolicy): boolean {
  const simple = cmd.trim().replace(/^\(/, '').replace(SAFE_REDIRECTION, '');
  if (SHELL_CONTROL.test(simple)) return false;
  return simple.split('|').every(stage => isReadOnlyStage(stage.trim(), policy));
}

/**
 * Check executed commands for forbidden mutating operations.
 */
export function checkCommands(
  claims: Record<string, unknown>,
  policy: FactcheckPolicy,
): Mismatch[] {
  const out: Mismatch[] = [];
  const commands = ((claims.commands_executed as string[]) ?? []).map(String);

  for (const cmd of commands) {
    if (!referencesForbiddenPath(cmd, policy)) continue;

    if (!isReadOnlyCommand(cmd, policy)) {
      out.push({ check: 'H', severity: 'FAIL', detail: `Forbidden mutating command: ${cmd}` });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// CWD parity check
// ---------------------------------------------------------------------------

/**
 * Check that claims.cwd matches the runtime working directory.
 */
export function checkCwdParity(
  claimsCwd: string,
  runtimeCwd: string,
  mode: FactcheckMode,
  policy: FactcheckPolicy,
): Mismatch | null {
  const enforceCwd = policy.warn_on_cwd_mismatch && (
    mode !== 'quick' || policy.enforce_cwd_parity_in_quick
  );

  if (!enforceCwd) return null;

  if (!claimsCwd) {
    // An empty cwd cannot match the runtime cwd; strict mode refuses it.
    return mode === 'strict'
      ? { check: 'argv_parity', severity: 'FAIL', detail: 'claims.cwd is empty' }
      : null;
  }

  const claimsCwdCanonical = resolve(claimsCwd);
  const runtimeCwdCanonical = resolve(runtimeCwd);

  if (claimsCwdCanonical !== runtimeCwdCanonical) {
    const severity = mode === 'strict' ? 'FAIL' : 'WARN';
    return {
      check: 'argv_parity',
      severity,
      detail: `claims.cwd=${claimsCwdCanonical} runtime.cwd=${runtimeCwdCanonical}`,
    };
  }

  return null;
}
