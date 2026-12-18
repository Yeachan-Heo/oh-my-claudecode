/**
 * Rules Matcher
 *
 * Matches rules against file paths using glob patterns.
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */

import { createHash } from 'crypto';
import { relative } from 'path';
import vm from 'vm';
import type { ContentRule, RuleMetadata, MatchResult } from './types.js';

/**
 * Simple glob pattern matcher.
 * Supports basic patterns like *.ts, **\/*.js, src/**\/*.py
 *
 * `*` stays within one path segment, `**\/` matches zero or more directories
 * (so `**\/*.py` also matches `main.py`), and a bare `**` matches anything.
 * `{a,b}` is brace alternation (see expandBraces). Other regex
 * metacharacters are literal path characters, except `[...]`, which stays a
 * character class as in other glob dialects, and `\X`, which is a literal X.
 */
function matchGlob(pattern: string, filePath: string): boolean {
  const expanded = expandBraces(pattern);
  return expanded !== null && expanded.some((candidate) => matchExpandedGlob(candidate, filePath));
}

/** Upper bound on alternatives one glob may expand to (guards `{a,b}{c,d}...`). */
const MAX_BRACE_EXPANSIONS = 256;
/** Bounds nested and recursive group processing for pathological brace patterns. */
const MAX_BRACE_DEPTH = 256;

/**
 * Expand `{a,b}` alternation into one pattern per alternative, e.g.
 * `src/**\/*.{ts,tsx}` -> [`src/**\/*.ts`, `src/**\/*.tsx`]. Braces nest, `\{`
 * stays literal, and a brace group without a comma (or without a closing
 * brace) is left as literal text so paths like `app/{id}/page.tsx` still match.
 * Expansion keeps at most 256 alternatives and rejects patterns deeper than
 * 256 groups to bound memory, stack use, and work.
 */
function expandBraces(pattern: string, from = 0, expansionDepth = 0): string[] | null {
  for (let i = from; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      i++;
      continue;
    }
    if (pattern[i] !== '{') continue;

    const parts: string[] = [];
    let depth = 0;
    let start = i + 1;
    let end = -1;
    for (let j = i + 1; j < pattern.length; j++) {
      const c = pattern[j];
      if (c === '\\') {
        j++;
      } else if (c === '{') {
        depth++;
        if (depth > MAX_BRACE_DEPTH) return null;
      } else if (c === '}') {
        if (depth === 0) {
          end = j;
          break;
        }
        depth--;
      } else if (c === ',' && depth === 0) {
        if (parts.length < MAX_BRACE_EXPANSIONS) {
          parts.push(pattern.slice(start, j));
        }
        start = j + 1;
      }
    }
    if (end === -1 || parts.length === 0) continue;
    if (expansionDepth >= MAX_BRACE_DEPTH) return null;

    if (parts.length < MAX_BRACE_EXPANSIONS) {
      parts.push(pattern.slice(start, end));
    }
    const prefix = pattern.slice(0, i);
    const suffix = pattern.slice(end + 1);
    const expanded: string[] = [];
    for (const part of parts) {
      const alternatives = expandBraces(prefix + part + suffix, i, expansionDepth + 1);
      if (alternatives === null) return null;
      for (const alternative of alternatives) {
        expanded.push(alternative);
        if (expanded.length >= MAX_BRACE_EXPANSIONS) return expanded;
      }
    }
    return expanded;
  }
  return [pattern];
}

function matchExpandedGlob(pattern: string, filePath: string): boolean {
  let regexStr = '';
  let inCharacterClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (!inCharacterClass && ch === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') {
          i++;
          regexStr += '(?:.*/)?';  // **/ matches zero or more directories
        } else {
          regexStr += '.*';        // ** matches anything including /
        }
      } else {
        regexStr += '[^/]*';       // * matches any characters except /
      }
    } else if (ch === '\\' && i + 1 < pattern.length) {
      i++;                         // \X is a literal X
      regexStr += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (!inCharacterClass && ch === '[') {
      inCharacterClass = true;
      regexStr += ch;
    } else if (inCharacterClass && ch === ']') {
      inCharacterClass = false;
      regexStr += ch;
    } else if (!inCharacterClass && ch === '?') {
      regexStr += '.';             // ? matches single character
    } else if (!inCharacterClass && ch === '^') {
      regexStr += '\\^';          // ^ is literal outside a character class
    } else {
      regexStr += ch.replace(/[.+$(){}|]/g, '\\$&');
    }
  }

  try {
    const regex = new RegExp(`^${regexStr}$`);
    return regex.test(filePath);
  } catch {
    return false;
  }
}

/**
 * The first glob of `globs` that matches the file, as `glob: <pattern>`, or undefined when none does.
 */
export function matchingGlob(globs: string | string[], currentFilePath: string, projectRoot: string | null): string | undefined {
  const patterns = Array.isArray(globs) ? globs : [globs];
  if (patterns.length === 0) return undefined;

  const relativePath = projectRoot
    ? relative(projectRoot, currentFilePath)
    : currentFilePath;

  // Normalize path separators to forward slashes for matching
  const normalizedPath = relativePath.replace(/\\/g, '/');

  for (const pattern of patterns) {
    if (matchGlob(pattern, normalizedPath)) {
      return `glob: ${pattern}`;
    }
  }
  return undefined;
}

/**
 * Check if a rule should apply to the current file based on metadata.
 * A rule with a content `condition` or a `when` block is never a path rule: it is matched by matchContentRules.
 */
export function shouldApplyRule(
  metadata: RuleMetadata,
  currentFilePath: string,
  projectRoot: string | null
): MatchResult {
  if (metadata.condition !== undefined || metadata.when !== undefined) {
    return { applies: false };
  }

  if (metadata.alwaysApply === true) {
    return { applies: true, reason: 'alwaysApply' };
  }

  const globs = metadata.globs;
  if (!globs) {
    return { applies: false };
  }

  const reason = matchingGlob(globs, currentFilePath, projectRoot);
  return reason ? { applies: true, reason } : { applies: false };
}

/** Characters of the text a content condition reads; a longer text is cut before matching. */
export const CONTENT_TEXT_LIMIT = 65536;
/** Time one condition may take on one text. A condition that takes longer is timed out and its rule is disabled. */
export const CONTENT_RULE_TIMEOUT_MS = 100;
/** Time all conditions of one call may take together. */
export const CONTENT_CALL_TIMEOUT_MS = 500;

export interface ContentMatchInput {
  /** The text the rules read: tool input, tool output or the final assistant text */
  on: 'tool-input' | 'tool-output' | 'final-text';
  /** Name of the tool of the call (empty for a final-text match) */
  toolName: string;
  /** The file the call names (tool input `file_path`), for rules with globs */
  filePath?: string;
  /** The text the conditions are matched against */
  text: string;
}

export interface ContentMatchResult {
  /** Rules whose conditions matched, in the order given */
  matches: ContentRule[];
  /** Rules whose condition did not finish within CONTENT_RULE_TIMEOUT_MS */
  timedOut: ContentRule[];
}

function toolListMatches(tools: string[] | undefined, toolName: string): boolean {
  if (!tools) return true;
  const name = toolName.toLowerCase();
  return tools.some((tool) => tool.toLowerCase() === name);
}

/**
 * 'match', 'no' or 'timeout' for one condition (a string or a list of strings: any one matches) on one text. The regular
 * expression runs inside node:vm, so its backtracking can be cut by the timeout; `sandbox` is one context per call.
 */
function conditionOutcome(
  metadata: RuleMetadata,
  sandbox: vm.Context,
  timeoutMs: number,
): 'match' | 'no' | 'timeout' {
  // A rule with only a `when` block has no condition on the text: its `when` block decides, after this match.
  if (metadata.condition === undefined) return 'match';
  const conditions = Array.isArray(metadata.condition) ? metadata.condition : [metadata.condition];
  const flags = metadata.conditionFlags ?? 'i';
  for (const condition of conditions) {
    let regex: RegExp;
    try {
      regex = new RegExp(condition, flags);
    } catch {
      continue; // an invalid condition is skipped when its rule is loaded; a match cannot use it
    }
    sandbox.re = regex;
    try {
      if (vm.runInContext('re.test(text)', sandbox, { timeout: timeoutMs })) return 'match';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return 'timeout';
      throw error;
    }
  }
  return 'no';
}

/**
 * Match content rules against the text of one call or response. A rule applies when its `on` is the given event, its
 * `tools` list holds the tool (when it has one), its globs (when it has any) match `filePath`, and its condition matches
 * the text. Each condition has CONTENT_RULE_TIMEOUT_MS and all of them together CONTENT_CALL_TIMEOUT_MS; a rule that
 * times out is reported in `timedOut`, and the rules after the call budget ran out are not evaluated.
 */
export function matchContentRules(rules: ContentRule[], input: ContentMatchInput): ContentMatchResult {
  const matches: ContentRule[] = [];
  const timedOut: ContentRule[] = [];
  const text = input.text.length > CONTENT_TEXT_LIMIT ? input.text.slice(0, CONTENT_TEXT_LIMIT) : input.text;
  const sandbox = vm.createContext({ re: null as RegExp | null, text });
  let spentMs = 0;

  for (const rule of rules) {
    const { metadata } = rule;
    if ((metadata.on ?? 'tool-input') !== input.on) continue;
    if (!toolListMatches(metadata.tools, input.toolName)) continue;
    if (metadata.globs !== undefined && (!input.filePath || !matchingGlob(metadata.globs, input.filePath, rule.projectRoot))) continue;

    const budgetMs = Math.min(CONTENT_RULE_TIMEOUT_MS, CONTENT_CALL_TIMEOUT_MS - spentMs);
    if (budgetMs < 1) break;
    const started = Date.now();
    const outcome = conditionOutcome(metadata, sandbox, Math.floor(budgetMs));
    spentMs += Math.max(Date.now() - started, 1);
    if (outcome === 'timeout') timedOut.push(rule);
    else if (outcome === 'match') matches.push(rule);
  }
  return { matches, timedOut };
}

/**
 * Check if realPath already exists in cache (symlink deduplication).
 */
export function isDuplicateByRealPath(realPath: string, cache: Set<string>): boolean {
  return cache.has(realPath);
}

/**
 * Create SHA-256 hash of content, truncated to 16 chars.
 */
export function createContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/**
 * Check if content hash already exists in cache.
 */
export function isDuplicateByContentHash(hash: string, cache: Set<string>): boolean {
  return cache.has(hash);
}
