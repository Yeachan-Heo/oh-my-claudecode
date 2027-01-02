/**
 * Factcheck Guard - Individual Check Functions
 *
 * Each function validates a specific aspect of the claims payload and
 * returns a list of mismatches. Ported from factcheck.py.
 */

import { existsSync, lstatSync, readlinkSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getWorktreeRoot } from '../../lib/worktree-paths.js';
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
  const modified = claimedStrings(claims.files_modified);
  const created = claimedStrings(claims.files_created);
  return modified.length + created.length;
}

// ---------------------------------------------------------------------------
// Path checks
// ---------------------------------------------------------------------------

/** Symlink hops followed for one path; past this the walk uses the parent as before. */
const MAX_SYMLINK_HOPS = 40;

function isSymlink(absPath: string): boolean {
  try {
    return lstatSync(absPath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Absolute path with symlinks followed in its longest existing ancestor, so a
 * path that no longer exists still resolves through the links above it. A
 * dangling link is followed to its target, not replaced by its parent.
 * The path is given without a trailing separator; the caller adds it back.
 */
function realPathOf(absPath: string, hops = 0): string {
  let existing = absPath;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    if (hops < MAX_SYMLINK_HOPS && isSymlink(existing)) {
      const target = resolve(dirname(existing), readlinkSync(existing));
      return realPathOf(join(target, ...rest), hops + 1);
    }
    const parent = dirname(existing);
    if (parent === existing) return absPath;
    rest.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...rest);
}

/**
 * Forms a claimed path is matched in: as written (an absolute one resolved first, so its doubled or `/./` separators are normalised
 * before it is compared), with `~` and `$HOME` spellings expanded and resolved against the runtime cwd, and with symlinks followed.
 */
function pathForms(pathStr: string, baseDir: string): string[] {
  const absolute = resolve(baseDir, expandSpellings(pathStr));
  const resolved = keepTrailingSep(absolute, pathStr);
  const written = isAbsolute(pathStr) ? keepTrailingSep(resolve(pathStr), pathStr) : pathStr;
  return [written, resolved, keepTrailingSep(realPathOf(absolute), pathStr)];
}

/**
 * `resolve` drops a trailing separator. A claimed path that names a directory (ends with a separator) keeps one in every form,
 * so `.omc/` still reads as a directory after it is resolved against the runtime cwd.
 */
function keepTrailingSep(resolved: string, claimed: string): string {
  const namesDir = claimed.endsWith('/') || claimed.endsWith(sep);
  return namesDir && !resolved.endsWith(sep) ? resolved + sep : resolved;
}

/**
 * The absolute and symlink-followed forms of a forbidden prefix, computed once per check.
 * A relative prefix is resolved against baseDir, as claimed paths are.
 */
function prefixForms(prefix: string, baseDir: string): string[] {
  const base = resolve(baseDir, expandSpellings(prefix));
  return [base, realPathOf(base)];
}

/**
 * Prefix match on the prefix forms. A prefix matches the directory itself and
 * what is below it, never a sibling that only shares its name.
 */
function matchesPrefix(candidate: string, dirs: string[]): boolean {
  return dirs.some(dir =>
    candidate === dir || candidate.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`),
  );
}

/**
 * The project directory and its symlink-followed form: a path or a command inside one of them is read relative to it.
 * A directory under .omc/ (a run from its state directory) names the project by its git root instead, so the .omc/ of
 * the project still counts. Without a .omc/ segment git is not asked.
 */
function projectDirsOf(baseDir: string): string[] {
  const dir = resolve(baseDir);
  const root = dir.split(sep).includes('.omc') ? (getWorktreeRoot(dir) ?? dir) : dir;
  return [root, realPathOf(root)];
}

/**
 * Where `\` is the separator (Windows), backslashes read as forward slashes, so a Windows spelling matches the `/`-spelled fragments.
 * On POSIX a backslash is an ordinary name character and is left as it is.
 */
function forwardSlashes(text: string): string {
  return sep === '\\' ? text.replace(/\\/g, '/') : text;
}

/**
 * The text a path fragment is matched in. A path inside the project is cut down to its path relative to the project root, with a
 * leading separator, so `/.omc/` still names a .omc directory of the project while the place of the project does not count (a
 * worktree lives under .omc/). Any other path is kept whole.
 */
function fragmentSubject(form: string, projectDirs: string[]): string {
  for (const dir of projectDirs) {
    if (form === dir) return sep;
    const within = dir.endsWith(sep) ? dir : `${dir}${sep}`;
    if (form.startsWith(within)) return sep + form.slice(within.length);
  }
  return form;
}

/**
 * Claimed list as strings: null or missing is empty, a single value is a list of
 * one, and a malformed entry is reported, never thrown on.
 */
function claimedStrings(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const list: unknown[] = Array.isArray(value) ? value : [value];
  return list.map(String);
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

  const prefixDirs = policy.forbidden_path_prefixes.map(prefix => prefixForms(prefix, baseDir));
  const projectDirs = projectDirsOf(baseDir);

  for (const pathStr of allPaths) {
    const forms = pathForms(pathStr, baseDir);

    const prefixBlocked = prefixDirs.some(dirs =>
      forms.some(form => matchesPrefix(form, dirs)),
    );
    if (prefixBlocked) {
      out.push({ check: 'H', severity: 'FAIL', detail: `Forbidden path prefix: ${pathStr}` });
    } else if (policy.forbidden_path_substrings.some(fragment =>
      forms.some(form => forwardSlashes(fragmentSubject(form, projectDirs)).includes(fragment)),
    )) {
      out.push({ check: 'H', severity: 'FAIL', detail: `Forbidden path fragment: ${pathStr}` });
    }

    // forms[1] is the path with ~ and $HOME expanded, resolved against baseDir.
    if (!deleted.has(pathStr) && !existsSync(forms[1])) {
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
const SAFE_REDIRECTION = /\s*\d?>\s*\/dev\/null(?=\s|$)|\s*\d?>&[12](?=\s|$)/g;

/** `find` actions that delete, run a command or write a file. */
const FIND_MUTATING_ACTIONS = new Set([
  '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls',
]);

/**
 * Expands `~`, `$HOME`, `${HOME}`, `$CLAUDE_CONFIG_DIR` and `${CLAUDE_CONFIG_DIR}`
 * in a command or a claimed path.
 */
function expandSpellings(text: string): string {
  const home = homedir();
  return text
    .replace(/\$\{HOME\}|\$HOME\b/g, () => home)
    .replace(/\$\{CLAUDE_CONFIG_DIR\}|\$CLAUDE_CONFIG_DIR\b/g, () => getClaudeConfigDir())
    .replace(/(^|[\s'"=:])~(?=\/|\s|$)/g, (_, before: string) => `${before}${home}`);
}

/** The command with its spellings expanded, and a second form with repeated and `/./` separators collapsed. */
function commandForms(cmd: string): string[] {
  const expanded = expandSpellings(cmd);
  return [expanded, expanded.replace(/\/{2,}/g, '/').replace(/\/(?:\.\/)+/g, '/')];
}

/** A character that continues a name; any other character after a prefix ends the match. */
const NAME_CHAR = /[A-Za-z0-9._-]/;

/** Whether text contains needle not followed by a name character (end, separator, glob, brace, quote). */
function containsAtBoundary(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const next = text.charAt(at + needle.length);
    if (next === '' || !NAME_CHAR.test(next)) return true;
  }
  return false;
}

/**
 * Whether the path tail that follows a project dir leaves the project once its `..` segments are resolved. A tail that does not
 * continue as a path (no leading slash) stays with the project.
 */
function leavesProject(projectDir: string, tail: string): boolean {
  if (!tail.startsWith('/')) return false;
  const root = posix.normalize(projectDir).replace(/\/+$/, '');
  const resolved = posix.normalize(root + tail);
  return resolved !== root && !resolved.startsWith(root + '/');
}

/** Substitution commands whose output is a project dir or a listing of it, so a project dir they name is cut. */
const SUBSTITUTION_KEEPS_DIR = new Set(['echo', 'ls']);

/**
 * The command word of the `$(` or backtick substitution that the text ends inside, or null outside one. An empty word is a
 * substitution that opens with the path itself.
 */
function substitutionCommand(head: string): string | null {
  const opener = /(?:\$\(|`)\s*([^\s()`]*)[^()`]*$/.exec(head);
  return opener ? opener[1] : null;
}

/**
 * The word the shell reads after a path: the closer of a substitution (`)` or a backtick) continues the path as a separator. Quotes
 * are read to their closing quote (none: the word runs to the end), a backslash takes the next character as it is, and an unquoted
 * separator, whitespace or redirection ends the word. `open` is the quote the path already opened with, or ''.
 */
function shellWordTail(after: string, open: string): string {
  const text = after.replace(/[)`]/g, '/');
  let word = '';
  let quote = open;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote !== '') {
      if (ch === quote) quote = '';
      else if (quote === '"' && ch === '\\' && /["\\$`]/.test(text.charAt(i + 1))) word += text.charAt(++i);
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '\\') {
      word += text.charAt(++i);
    } else if (/[\s;&|<>(]/.test(ch)) {
      break;
    } else {
      word += ch;
    }
  }
  return word;
}

/**
 * The command with each project directory cut out where a word starts with it and ends at a word boundary, so `<project>/.omc/x`
 * reads as `/.omc/x` and `git -C <project> status` names no .omc path. A run of separators in the command matches a single separator
 * of the directory, so `//server/share/...` is cut as `/server/share/...`. The filesystem root is never cut. A word whose path leaves
 * the project once its `..` segments are resolved is not cut, so `<project>/../x` keeps the .omc/ that the project sits in, while
 * `<project>/src/../x` is cut as a path of the project. The tail is read both as a path word and as the shell reads it, so
 * `<project>/src/../..;true` or `(<project>/src/../..)` is not cut either. A space inside quotes or after a backslash does not end
 * the word, so `"<project>/a b"/../..` and `<project>/a\ b/../..` are judged by the path they name. A project dir inside a `$(` or
 * backtick substitution is cut only when that substitution runs `ls` or `echo`: `$(dirname <project>)` yields another directory,
 * so it is not cut.
 */
export function cutProjectDirs(text: string, projectDirs: string[]): string {
  let out = text;
  for (const dir of projectDirs) {
    if (dir.length <= 1) continue;
    const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\/+/g, '/+');
    const word = new RegExp('(^|[\\s\'"=:(])' + escaped + '(?=$|[\\s\'":/;&|<>`)])', 'g');
    out = out.replace(word, (match: string, before: string, offset: number, whole: string) => {
      const after = whole.slice(offset + match.length);
      const tail = /^[^\s'"]*/.exec(after)?.[0] ?? '';
      const command = substitutionCommand(whole.slice(0, offset + before.length));
      const opaque = command !== null && !SUBSTITUTION_KEEPS_DIR.has(command);
      const quote = before === '"' || before === "'" ? before : '';
      return opaque || leavesProject(dir, tail) || leavesProject(dir, shellWordTail(after, quote))
        ? match
        : `${before}${sep}`;
    });
  }
  return out;
}

/**
 * Whether a command names a forbidden prefix or fragment. Matching is textual:
 * symlinks and globs are not followed. A fragment is also tried without its
 * leading slash, so a relative `.omc/` counts. Fragments are matched with the
 * project directory cut out, so the place of the project does not count.
 */
function referencesForbiddenPath(cmd: string, policy: FactcheckPolicy, projectDirs: string[]): boolean {
  const forms = commandForms(cmd);
  if (forms.some(form => policy.forbidden_path_prefixes.some(prefix =>
    containsAtBoundary(form, prefix.replace(/[\\/]+$/, '')),
  ))) {
    return true;
  }
  // Project dirs are cut from the command with the same separators as the command, so a Windows project path is cut too.
  const dirs = projectDirs.map(forwardSlashes);
  return forms.some(form => {
    const subject = forwardSlashes(cutProjectDirs(forwardSlashes(form), dirs));
    return policy.forbidden_path_substrings.some(fragment =>
      subject.includes(fragment) || subject.includes(fragment.replace(/^\//, '')),
    );
  });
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
 * Pipeline stages: the text split on `|` outside quotes. Null when the quotes do
 * not balance or a `|` sits inside quotes, so such a command is never readonly.
 */
function pipelineStages(cmd: string): string[] | null {
  const stages: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === '|') return null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '|') {
      stages.push(cmd.slice(start, i));
      start = i + 1;
    }
  }
  if (quote !== null) return null;
  stages.push(cmd.slice(start));
  return stages;
}

/**
 * Whether a command is a readonly pipeline: no shell control or redirection
 * apart from SAFE_REDIRECTION, and every stage is a readonly command.
 */
function isReadOnlyCommand(cmd: string, policy: FactcheckPolicy): boolean {
  const simple = cmd.trim().replace(/^\(/, '').replace(SAFE_REDIRECTION, '');
  if (SHELL_CONTROL.test(simple)) return false;
  const stages = pipelineStages(simple);
  return stages !== null && stages.every(stage => isReadOnlyStage(stage.trim(), policy));
}

/**
 * Check executed commands for forbidden mutating operations.
 */
export function checkCommands(
  claims: Record<string, unknown>,
  policy: FactcheckPolicy,
  runtimeCwd?: string,
): Mismatch[] {
  const out: Mismatch[] = [];
  const commands = claimedStrings(claims.commands_executed);
  const projectDirs = projectDirsOf(runtimeCwd ?? process.cwd());

  for (const cmd of commands) {
    if (!referencesForbiddenPath(cmd, policy, projectDirs)) continue;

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
