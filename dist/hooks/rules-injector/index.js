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
import { homedir } from 'os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { findGitRoot, findProjectRoot, findRuleFiles } from './finder.js';
import { createContentHash, isDuplicateByContentHash, isDuplicateByRealPath, shouldApplyRule, } from './matcher.js';
import { parseRuleFrontmatter } from './parser.js';
import { packContext } from '../context-limit-notice.js';
import { clearInjectedRules, injectedRulesStoreKey, loadInjectedRules, saveInjectedRules, } from './storage.js';
import { isNativeDedupeEnabled, loadInstructionsLoadedRealPaths } from './instructions-loaded.js';
import { CONTENT_RULE_PROJECT_SUBDIRS, TRACKED_TOOLS } from './constants.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
// Re-export all submodules
export * from './types.js';
// The glob matcher of path rules; a `when` block's path key uses the same matching (scripts/lib/content-rule-when.mjs).
export { matchingGlob } from './matcher.js';
export * from './constants.js';
export * from './finder.js';
export * from './parser.js';
export * from './matcher.js';
export * from './storage.js';
export { clearInstructionsLoaded, recordInstructionsLoaded } from './instructions-loaded.js';
export { clearInjectedRules } from './storage.js';
// Media understanding (scripts/lib/media-understanding.mjs) gets its functions from this loader, see its loadBuilt(). The
// imports run only when that step asks: the hooks that load this module on every session do not pay for voice or frames.
export async function loadMediaUnderstanding() {
    const [stt, frames] = await Promise.all([import('../../voice/stt.js'), import('../../tools/media-frames.js')]);
    return {
        transcribeQueued: stt.transcribeQueued,
        mediaSettings: frames.mediaSettings,
        writeContactSheet: frames.writeContactSheet,
        extractAudio: frames.extractAudio,
        speechEnv: frames.speechEnv,
    };
}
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
    function processFilePathForRules(filePath, sessionId, agentId, maxChars, measure, scheduleCommit) {
        const resolved = resolveFilePath(filePath);
        if (!resolved || isInNodeModules(resolved))
            return '';
        const projectRoot = findProjectRoot(resolved);
        // The injected-rule record is per session, and per subagent within it. The InstructionsLoaded journal is per session only.
        const storeKey = injectedRulesStoreKey(sessionId, agentId);
        const cache = getSessionCache(storeKey);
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
                saveInjectedRules(storeKey, cache);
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
        processToolExecution: (toolName, filePath, sessionId, maxChars = Infinity, measure = text => text.length, scheduleCommit = commit => commit(), agentId = '') => {
            if (!TRACKED_TOOLS.includes(toolName.toLowerCase())) {
                return '';
            }
            return processFilePathForRules(filePath, sessionId, agentId, maxChars, measure, scheduleCommit);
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
 * Rule files that may carry a content condition: the working directory up to the git root (or, outside git, the nearest
 * project marker), and the user rule directories ([$CLAUDE_CONFIG_DIR|~/.claude]/rules and ~/.omc/rules). Content rules are
 * session policy, so the search does not stop at a sub-package's own package.json. The project root of a project rule is the
 * directory that holds its rule folder (the globs of the rule are relative to it, as the path rules' are to the project); a
 * user-level rule uses the nearest project marker of `cwd`. Single-file rules are not content rules.
 * The search starts at `cwd` (findRuleFiles searches from the directory of the file it is given).
 */
export function collectContentRuleFiles(startDir) {
    const cwd = resolve(startDir);
    const projectRoot = findProjectRoot(cwd);
    const searchRoot = findGitRoot(cwd) ?? projectRoot;
    const hostRuleDir = join(getClaudeConfigDir(), 'rules');
    const displayBase = searchRoot ?? cwd;
    // findRuleFiles walks up from cwd, so a candidate found `distance` levels up has its rule folder in that ancestor.
    const ownerDirOf = (distance) => {
        let dir = cwd;
        for (let step = 0; step < distance; step++)
            dir = dirname(dir);
        return dir;
    };
    return findRuleFiles(searchRoot, join(cwd, 'content-rule-search'), {
        subdirs: CONTENT_RULE_PROJECT_SUBDIRS,
        userDirs: [hostRuleDir, join(homedir(), '.omc', 'rules')],
        singleFiles: false,
    }).map((candidate) => {
        const rel = relative(displayBase, candidate.path);
        return {
            path: candidate.path,
            realPath: candidate.realPath,
            relativePath: rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : candidate.path,
            projectRoot: candidate.isGlobal ? projectRoot : ownerDirOf(candidate.distance),
            userLevel: candidate.isGlobal,
            // The host loads these directories itself and keeps every file in its context: a condition cannot hold back a file there.
            hostLoaded: /[\\/]\.claude[\\/]rules[\\/]/.test(candidate.path) || candidate.path.startsWith(hostRuleDir + sep),
        };
    });
}
/**
 * Read one content rule file. Returns null for a file without a `condition` or `when` (a path rule), a rule, or the reason the
 * file is skipped. A condition is checked here: a field with an invalid value, a pattern that does not compile, and a
 * pattern that `isSafe` refuses all skip the rule.
 */
export function loadContentRule(file, options = {}) {
    let raw;
    try {
        raw = readFileSync(file.path, 'utf-8');
    }
    catch {
        return { skip: 'unreadable' };
    }
    const { metadata, body } = parseRuleFrontmatter(raw);
    // A when map that does not parse leaves no when value, but its invalid field still makes the file a content rule that is skipped.
    const whenInvalid = metadata.invalidFields?.includes('when') ?? false;
    if (metadata.condition === undefined && metadata.when === undefined && !whenInvalid)
        return null;
    if (file.hostLoaded)
        return { skip: 'host-loaded-dir' };
    if (metadata.invalidFields?.length)
        return { skip: 'invalid-field' };
    // A judge answers the call after the deny check has to be final: a deny rule must not wait on a model.
    if (metadata.action === 'deny' && metadata.classifier !== undefined)
        return { skip: 'deny-with-judge' };
    if (metadata.condition !== undefined) {
        const skip = checkCondition(metadata.condition, metadata.conditionFlags ?? 'i', options);
        if (skip)
            return { skip };
    }
    const content = body.trim();
    // The state key of the rule: its file and everything that decides when it applies, not the body alone (two rule files can
    // share a body with different conditions, and a disabled condition must not disable the other rule).
    const stateKey = [
        file.path,
        metadata.condition,
        metadata.conditionFlags ?? 'i',
        metadata.on ?? 'tool-input',
        metadata.tools ?? null,
        metadata.action ?? 'remind',
        metadata.repeat ?? 'once',
        metadata.globs ?? null,
        content,
    ];
    // The when block and the classifier decide when the rule applies, so a change of either is a new rule. Each is added only when
    // set: the key of a rule without them stays the same.
    if (metadata.when !== undefined)
        stateKey.push(metadata.when);
    if (metadata.classifier !== undefined)
        stateKey.push(metadata.classifier);
    return {
        rule: {
            path: file.path,
            relativePath: file.relativePath,
            content,
            contentHash: createContentHash(JSON.stringify(stateKey)),
            metadata,
            projectRoot: file.projectRoot,
            userLevel: file.userLevel,
        },
    };
}
function checkCondition(condition, flags, options) {
    const patterns = Array.isArray(condition) ? condition : [condition];
    if (patterns.length === 0 || patterns.some((pattern) => pattern === ''))
        return 'invalid-condition';
    for (const pattern of patterns) {
        let regex;
        try {
            regex = new RegExp(pattern, flags);
        }
        catch {
            return 'invalid-condition';
        }
        if (options.isSafe && !options.isSafe(regex))
            return 'unsafe-condition';
    }
    return undefined;
}
/**
 * Get rules for a file path (simple utility function).
 */
export function getRulesForPath(filePath, workingDirectory) {
    const cwd = workingDirectory || process.cwd();
    const hook = createRulesInjectorHook(cwd);
    return hook.getRulesForFile(filePath);
}
