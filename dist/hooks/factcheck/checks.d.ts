/**
 * Factcheck Guard - Individual Check Functions
 *
 * Each function validates a specific aspect of the claims payload and
 * returns a list of mismatches. Ported from factcheck.py.
 */
import type { FactcheckPolicy, Mismatch, FactcheckMode } from './types.js';
/**
 * Check for missing required top-level fields.
 */
export declare function checkMissingFields(claims: Record<string, unknown>): string[];
/**
 * Check for missing required gates.
 */
export declare function checkMissingGates(claims: Record<string, unknown>): string[];
/**
 * Get required gates that are false.
 */
export declare function getFalseGates(claims: Record<string, unknown>): string[];
/**
 * Count source files (modified + created).
 */
export declare function sourceFileCount(claims: Record<string, unknown>): number;
/**
 * Check file paths for forbidden prefixes/substrings and existence.
 * Relative paths are resolved against runtimeCwd (default: process.cwd()).
 * Deleted paths get the forbidden checks but no existence check.
 */
export declare function checkPaths(claims: Record<string, unknown>, policy: FactcheckPolicy, runtimeCwd?: string): Mismatch[];
/**
 * The command with each project directory cut out where a word starts with it and ends at a word boundary, so `<project>/.omc/x`
 * reads as `/.omc/x` and `git -C <project> status` names no .omc path. A run of separators in the command matches a single separator
 * of the directory, so `//server/share/...` is cut as `/server/share/...`. The filesystem root is never cut. A word whose path leaves
 * the project once its `..` segments are resolved is not cut, so `<project>/../x` keeps the .omc/ that the project sits in, while
 * `<project>/src/../x` is cut as a path of the project. The tail is read both as a path word and as the shell reads it, so
 * `<project>/src/../..;true` or `(<project>/src/../..)` is not cut either. A quoted word's tail runs to its closing quote, so a space
 * inside the quotes does not end the path.
 */
export declare function cutProjectDirs(text: string, projectDirs: string[]): string;
/**
 * Check executed commands for forbidden mutating operations.
 */
export declare function checkCommands(claims: Record<string, unknown>, policy: FactcheckPolicy, runtimeCwd?: string): Mismatch[];
/**
 * Check that claims.cwd matches the runtime working directory.
 */
export declare function checkCwdParity(claimsCwd: string, runtimeCwd: string, mode: FactcheckMode, policy: FactcheckPolicy): Mismatch | null;
