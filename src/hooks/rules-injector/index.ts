/**
 * Rules Injector Hook
 *
 * Automatically injects relevant rule files when Claude accesses files.
 * Supports project-level (.claude/rules, .github/instructions) and
 * user-level rules under [$CLAUDE_CONFIG_DIR|~/.claude].
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */

import { readFileSync } from 'fs';
import { isAbsolute, relative, resolve } from 'path';
import { findProjectRoot, findRuleFiles } from './finder.js';
import {
  createContentHash,
  isDuplicateByContentHash,
  isDuplicateByRealPath,
  shouldApplyRule,
} from './matcher.js';
import { parseRuleFrontmatter } from './parser.js';
import { skippedContextNotice } from '../context-limit-notice.js';
import {
  clearInjectedRules,
  loadInjectedRules,
  saveInjectedRules,
} from './storage.js';
import { TRACKED_TOOLS } from './constants.js';
import type { RuleToInject } from './types.js';

// Re-export all submodules
export * from './types.js';
export * from './constants.js';
export * from './finder.js';
export * from './parser.js';
export * from './matcher.js';
export * from './storage.js';

/**
 * Session cache for injected rules.
 */
interface SessionCache {
  contentHashes: Set<string>;
  realPaths: Set<string>;
}

/**
 * Create a rules injector hook for Claude Code.
 *
 * @param workingDirectory - The working directory for resolving paths
 * @returns Hook handlers for tool execution
 */
export function createRulesInjectorHook(workingDirectory: string) {
  const sessionCaches = new Map<string, SessionCache>();

  function getSessionCache(sessionId: string): SessionCache {
    if (!sessionCaches.has(sessionId)) {
      sessionCaches.set(sessionId, loadInjectedRules(sessionId));
    }
    return sessionCaches.get(sessionId)!;
  }

  function resolveFilePath(filePath: string): string | null {
    if (!filePath) return null;
    if (isAbsolute(filePath)) return filePath;
    return resolve(workingDirectory, filePath);
  }

  /**
   * Process a file path and return the rules to inject within maxChars, and the paths of the rules that did not fit.
   * A rule that does not fit is not marked as injected, so a later tool call can still inject it.
   */
  function processFilePathForRules(
    filePath: string,
    sessionId: string,
    maxChars: number
  ): { rules: RuleToInject[]; skipped: string[] } {
    const resolved = resolveFilePath(filePath);
    if (!resolved) return { rules: [], skipped: [] };

    const projectRoot = findProjectRoot(resolved);
    const cache = getSessionCache(sessionId);

    const ruleFileCandidates = findRuleFiles(projectRoot, resolved);
    const relativePathOf = (path: string) => (projectRoot ? relative(projectRoot, path) : path);
    const pending = new Map<string, { rule: RuleToInject; realPath: string }>();

    for (const candidate of ruleFileCandidates) {
      if (isDuplicateByRealPath(candidate.realPath, cache.realPaths)) continue;

      try {
        const rawContent = readFileSync(candidate.path, 'utf-8');
        const { metadata, body } = parseRuleFrontmatter(rawContent);

        let matchReason: string;
        if (candidate.isSingleFile) {
          matchReason = 'copilot-instructions (always apply)';
        } else {
          const matchResult = shouldApplyRule(metadata, resolved, projectRoot);
          if (!matchResult.applies) continue;
          matchReason = matchResult.reason ?? 'matched';
        }

        const contentHash = createContentHash(body);
        if (isDuplicateByContentHash(contentHash, cache.contentHashes) || pending.has(contentHash)) continue;

        const relativePath = relativePathOf(candidate.path);
        const rule: RuleToInject = {
          relativePath,
          matchReason,
          content: body,
          distance: candidate.distance,
        };
        pending.set(contentHash, { rule, realPath: candidate.realPath });
      } catch {
        // Skip files that can't be read
      }
    }

    // Only applicable, unseen rules can appear in the skipped-files notice.
    const paths = Array.from(pending.values(), ({ rule }) => rule.relativePath);
    let remaining = maxChars - skippedContextNotice(paths, maxChars).length;
    const toInject: RuleToInject[] = [];
    const skipped: string[] = [];
    for (const [contentHash, { rule, realPath }] of pending) {
      const size = formatRule(rule).length;
      if (size > remaining) {
        skipped.push(rule.relativePath);
        continue;
      }
      remaining -= size;
      toInject.push(rule);
      cache.realPaths.add(realPath);
      cache.contentHashes.add(contentHash);
    }

    if (toInject.length > 0) {
      // Sort by distance (closest first)
      toInject.sort((a, b) => a.distance - b.distance);
      saveInjectedRules(sessionId, cache);
    }

    return { rules: toInject, skipped };
  }

  function formatRule(rule: RuleToInject): string {
    return `\n\n[Rule: ${rule.relativePath}]\n[Match: ${rule.matchReason}]\n${rule.content}`;
  }

  /**
   * Format rules for injection into output.
   */
  function formatRulesForInjection(rules: RuleToInject[]): string {
    return rules.map(formatRule).join('');
  }

  return {
    /**
     * Process a tool execution and inject rules if relevant.
     */
    processToolExecution: (
      toolName: string,
      filePath: string,
      sessionId: string,
      maxChars: number = Infinity
    ): string => {
      if (!TRACKED_TOOLS.includes(toolName.toLowerCase())) {
        return '';
      }

      const { rules, skipped } = processFilePathForRules(filePath, sessionId, maxChars);
      const text = formatRulesForInjection(rules);
      return text + skippedContextNotice(skipped, maxChars - text.length);
    },

    /**
     * Get rules for a specific file without marking as injected.
     */
    getRulesForFile: (filePath: string): RuleToInject[] => {
      const resolved = resolveFilePath(filePath);
      if (!resolved) return [];

      const projectRoot = findProjectRoot(resolved);

      const ruleFileCandidates = findRuleFiles(projectRoot, resolved);
      const rules: RuleToInject[] = [];

      for (const candidate of ruleFileCandidates) {
        try {
          const rawContent = readFileSync(candidate.path, 'utf-8');
          const { metadata, body } = parseRuleFrontmatter(rawContent);

          let matchReason: string;
          if (candidate.isSingleFile) {
            matchReason = 'copilot-instructions (always apply)';
          } else {
            const matchResult = shouldApplyRule(metadata, resolved, projectRoot);
            if (!matchResult.applies) continue;
            matchReason = matchResult.reason ?? 'matched';
          }

          const relativePath = projectRoot
            ? relative(projectRoot, candidate.path)
            : candidate.path;

          rules.push({
            relativePath,
            matchReason,
            content: body,
            distance: candidate.distance,
          });
        } catch {
          // Skip files that can't be read
        }
      }

      return rules.sort((a, b) => a.distance - b.distance);
    },

    /**
     * Clear session cache when session ends.
     */
    clearSession: (sessionId: string): void => {
      sessionCaches.delete(sessionId);
      clearInjectedRules(sessionId);
    },

    /**
     * Check if a tool triggers rule injection.
     */
    isTrackedTool: (toolName: string): boolean => {
      return TRACKED_TOOLS.includes(toolName.toLowerCase());
    },
  };
}

/**
 * Get rules for a file path (simple utility function).
 */
export function getRulesForPath(filePath: string, workingDirectory?: string): RuleToInject[] {
  const cwd = workingDirectory || process.cwd();
  const hook = createRulesInjectorHook(cwd);
  return hook.getRulesForFile(filePath);
}
