/**
 * Rules Injector Hook
 *
 * Automatically injects relevant rule files when Claude accesses files.
 * Supports project-level (.claude/rules, .github/instructions) and
 * user-level rules under [$CLAUDE_CONFIG_DIR|~/.claude].
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
import { readFileSync, realpathSync } from 'fs';
import { isAbsolute, relative, resolve } from 'path';
import { findProjectRoot, findRuleFiles } from './finder.js';
import { createContentHash, isDuplicateByContentHash, isDuplicateByRealPath, shouldApplyRule, } from './matcher.js';
import { parseRuleFrontmatter } from './parser.js';
import { packContext } from '../context-limit-notice.js';
import { clearInjectedRules, loadInjectedRules, saveInjectedRules, } from './storage.js';
import { isNativeDedupeEnabled, loadInstructionsLoadedRealPaths } from './instructions-loaded.js';
import { TRACKED_TOOLS } from './constants.js';
// Re-export all submodules
export * from './types.js';
export * from './constants.js';
export * from './finder.js';
export * from './parser.js';
export * from './matcher.js';
export * from './storage.js';
export { clearInstructionsLoaded, recordInstructionsLoaded } from './instructions-loaded.js';
/**
 * Resolve symlinks safely with fallback to original path.
 */
function safeRealpath(path) {
    try {
        return realpathSync(path);
    }
    catch {
        return path;
    }
}
/**
 * Create a rules injector hook for Claude Code.
 *
 * @param workingDirectory - The working directory for resolving paths
 * @returns Hook handlers for tool execution
 */
export function createRulesInjectorHook(workingDirectory) {
    const sessionCaches = new Map();
    function getSessionCache(sessionId) {
        if (!sessionCaches.has(sessionId)) {
            sessionCaches.set(sessionId, loadInjectedRules(sessionId));
        }
        return sessionCaches.get(sessionId);
    }
    function resolveFilePath(filePath) {
        if (!filePath)
            return null;
        if (isAbsolute(filePath))
            return filePath;
        return resolve(workingDirectory, filePath);
    }
    /**
     * True when `candidate` lies under `base` and has a `node_modules` segment in between. Segment matching is
     * case-insensitive on every platform.
     */
    function hasNodeModulesSegment(base, candidate) {
        return relative(base, candidate)
            .split(/[\\/]/)
            .some(segment => segment.toLowerCase() === 'node_modules');
    }
    /**
     * True when the path has a `node_modules` directory below the working directory. Files there belong to a dependency,
     * so the rules shipped with them are not project rules. The path is checked as given, then its realpath is checked
     * against the real working directory, so a symlinked working directory does not make ancestors count as below it.
     */
    function isInNodeModules(path) {
        if (hasNodeModulesSegment(workingDirectory, path))
            return true;
        try {
            return hasNodeModulesSegment(safeRealpath(workingDirectory), realpathSync(path));
        }
        catch {
            return false;
        }
    }
    /**
     * Process a file path and return the rules to inject within maxChars, and the paths of the rules that did not fit.
     * A rule that does not fit is not marked as injected, so a later tool call can still inject it.
     */
    function processFilePathForRules(filePath, sessionId, maxChars, measure, scheduleCommit) {
        const resolved = resolveFilePath(filePath);
        if (!resolved || isInNodeModules(resolved))
            return '';
        const projectRoot = findProjectRoot(resolved);
        const cache = getSessionCache(sessionId);
        // Files that Claude Code loaded natively are not injected again. Kept apart from cache.realPaths, which is
        // persisted: a compaction clears the journal, and the files must then be injectable again.
        const nativeRealPaths = isNativeDedupeEnabled() ? loadInstructionsLoadedRealPaths(sessionId) : new Set();
        const ruleFileCandidates = findRuleFiles(projectRoot, resolved);
        const relativePathOf = (path) => (projectRoot ? relative(projectRoot, path) : path);
        const pending = new Map();
        for (const candidate of ruleFileCandidates) {
            if (isDuplicateByRealPath(candidate.realPath, cache.realPaths))
                continue;
            if (nativeRealPaths.has(candidate.realPath))
                continue;
            try {
                const rawContent = readFileSync(candidate.path, 'utf-8');
                const { metadata, body } = parseRuleFrontmatter(rawContent);
                let matchReason;
                if (candidate.isSingleFile) {
                    matchReason = 'copilot-instructions (always apply)';
                }
                else {
                    const matchResult = shouldApplyRule(metadata, resolved, projectRoot);
                    if (!matchResult.applies)
                        continue;
                    matchReason = matchResult.reason ?? 'matched';
                }
                const contentHash = createContentHash(body);
                if (isDuplicateByContentHash(contentHash, cache.contentHashes))
                    continue;
                const relativePath = relativePathOf(candidate.path);
                const rule = {
                    relativePath,
                    matchReason,
                    content: body,
                    distance: candidate.distance,
                };
                // Mirrored rules share a body, but their rendered paths and match headers can differ in size.
                const previous = pending.get(contentHash);
                if (previous && measure(formatRule(previous.rule)) <= measure(formatRule(rule)))
                    continue;
                pending.set(contentHash, { rule, realPath: candidate.realPath });
            }
            catch {
                // Skip files that can't be read
            }
        }
        const ordered = [...pending].sort((a, b) => a[1].rule.distance - b[1].rule.distance);
        const entries = ordered.map(([contentHash, { rule, realPath }]) => ({
            contentHash, path: realPath, block: formatRule(rule),
        }));
        const { text, accepted } = packContext(entries, maxChars, measure);
        if (accepted.length) {
            scheduleCommit(() => {
                for (const entry of accepted) {
                    cache.realPaths.add(entry.path);
                    cache.contentHashes.add(entry.contentHash);
                }
                saveInjectedRules(sessionId, cache);
            });
        }
        return text;
    }
    function formatRule(rule) {
        return `\n\n[Rule: ${rule.relativePath}]\n[Match: ${rule.matchReason}]\n${rule.content}`;
    }
    return {
        /**
         * Process a tool execution and inject rules if relevant.
         */
        processToolExecution: (toolName, filePath, sessionId, maxChars = Infinity, measure = text => text.length, scheduleCommit = commit => commit()) => {
            if (!TRACKED_TOOLS.includes(toolName.toLowerCase())) {
                return '';
            }
            return processFilePathForRules(filePath, sessionId, maxChars, measure, scheduleCommit);
        },
        /**
         * Get rules for a specific file without marking as injected.
         */
        getRulesForFile: (filePath) => {
            const resolved = resolveFilePath(filePath);
            if (!resolved || isInNodeModules(resolved))
                return [];
            const projectRoot = findProjectRoot(resolved);
            const ruleFileCandidates = findRuleFiles(projectRoot, resolved);
            const rules = [];
            for (const candidate of ruleFileCandidates) {
                try {
                    const rawContent = readFileSync(candidate.path, 'utf-8');
                    const { metadata, body } = parseRuleFrontmatter(rawContent);
                    let matchReason;
                    if (candidate.isSingleFile) {
                        matchReason = 'copilot-instructions (always apply)';
                    }
                    else {
                        const matchResult = shouldApplyRule(metadata, resolved, projectRoot);
                        if (!matchResult.applies)
                            continue;
                        matchReason = matchResult.reason ?? 'matched';
                    }
                    const relativePath = projectRoot
                        ? relative(projectRoot, candidate.path)
                        : candidate.path;
                    rules.push({
                        realPath: candidate.realPath,
                        relativePath,
                        matchReason,
                        content: body,
                        distance: candidate.distance,
                    });
                }
                catch {
                    // Skip files that can't be read
                }
            }
            return rules.sort((a, b) => a.distance - b.distance);
        },
        /**
         * Clear session cache when session ends.
         */
        clearSession: (sessionId) => {
            sessionCaches.delete(sessionId);
            clearInjectedRules(sessionId);
        },
        /**
         * Check if a tool triggers rule injection.
         */
        isTrackedTool: (toolName) => {
            return TRACKED_TOOLS.includes(toolName.toLowerCase());
        },
    };
}
/**
 * Get rules for a file path (simple utility function).
 */
export function getRulesForPath(filePath, workingDirectory) {
    const cwd = workingDirectory || process.cwd();
    const hook = createRulesInjectorHook(cwd);
    return hook.getRulesForFile(filePath);
}
