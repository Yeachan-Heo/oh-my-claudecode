/**
 * Rules Finder
 *
 * Finds rule files in project directories and [$CLAUDE_CONFIG_DIR|~/.claude].
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
import { existsSync, readdirSync, realpathSync, statSync, } from 'fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { GITHUB_INSTRUCTIONS_PATTERN, PROJECT_MARKERS, PROJECT_RULE_FILES, PROJECT_RULE_SUBDIRS, RULE_EXTENSIONS, } from './constants.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
/**
 * Check if a directory is a GitHub instructions directory.
 */
function isGitHubInstructionsDir(dir) {
    // path.join() uses backslashes on Windows
    return dir.replace(/\\/g, '/').includes('.github/instructions');
}
/**
 * Check if a file is a valid rule file.
 */
function isValidRuleFile(fileName, dir) {
    if (isGitHubInstructionsDir(dir)) {
        return GITHUB_INSTRUCTIONS_PATTERN.test(fileName);
    }
    return RULE_EXTENSIONS.some((ext) => fileName.endsWith(ext));
}
/** The directory a walk up from startPath begins in: startPath itself when it is a directory, otherwise its parent. */
function walkStart(startPath) {
    const absolute = resolve(startPath);
    try {
        const stat = statSync(absolute);
        return stat.isDirectory() ? absolute : dirname(absolute);
    }
    catch {
        return dirname(absolute);
    }
}
/** True when dir is root or lies inside it. Both paths must be resolved. */
function isWithin(dir, root) {
    const rel = relative(root, dir);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
/** Symlinks in rule directories are followed, and bounded by real path, only when OMC_RULES_FOLLOW_SYMLINKS=1. */
function followsRuleSymlinks() {
    return process.env.OMC_RULES_FOLLOW_SYMLINKS === '1';
}
/**
 * Find project root by walking up from startPath.
 * Checks for PROJECT_MARKERS (.git, package.json, etc.)
 */
export function findProjectRoot(startPath) {
    let current = walkStart(startPath);
    while (true) {
        for (const marker of PROJECT_MARKERS) {
            const markerPath = join(current, marker);
            if (existsSync(markerPath)) {
                return current;
            }
        }
        const parent = dirname(current);
        if (parent === current) {
            return null;
        }
        current = parent;
    }
}
/**
 * Find the git root by walking up from startPath: the nearest directory with a `.git` entry (a directory, or a file in a
 * worktree or submodule). Unlike findProjectRoot it ignores package markers, so a walk does not end in a sub-package.
 */
export function findGitRoot(startPath) {
    let current = walkStart(startPath);
    while (true) {
        if (existsSync(join(current, '.git')))
            return current;
        const parent = dirname(current);
        if (parent === current)
            return null;
        current = parent;
    }
}
/**
 * Recursively find all rule files in a directory.
 * In a project walk (projectRealRoot set) a symlink is followed only when its real path lies inside the project root, and
 * a rule directory whose real path lies outside it is not walked at all. Any other link is skipped, so a link in a cloned
 * project cannot bring a file from outside it into the model context. Without a project root (user rules) the bound is
 * the real path of the directory the walk started in (walkRealRoot). Unless OMC_RULES_FOLLOW_SYMLINKS=1, a link entry is
 * skipped and no real-path bound applies; a rule directory that is itself a link is read as on dev.
 */
function findRuleFilesRecursive(dir, results, projectRealRoot, walkRealRoot = safeRealpathSync(dir), visited = new Set()) {
    if (!existsSync(dir))
        return;
    const follow = followsRuleSymlinks();
    if (follow) {
        // A symlink can lead back to a directory already walked; each real directory is walked once.
        const realDir = safeRealpathSync(dir);
        if (visited.has(realDir))
            return;
        // The walk start is not a trusted bound: a rule directory that is itself a link out of the project is skipped.
        if (projectRealRoot && !isWithin(realDir, projectRealRoot))
            return;
        visited.add(realDir);
    }
    const bounds = projectRealRoot ? [projectRealRoot] : [walkRealRoot];
    try {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = join(dir, entry.name);
            let isDirectory = entry.isDirectory();
            let isFile = entry.isFile();
            // A symlink's Dirent is neither a file nor a directory: follow it when its target is within bounds.
            // A broken link, or a link that points outside bounds, is skipped.
            if (follow && entry.isSymbolicLink()) {
                try {
                    const stat = statSync(fullPath);
                    const target = realpathSync(fullPath);
                    if (!bounds.some((bound) => isWithin(target, bound)))
                        continue;
                    isDirectory = stat.isDirectory();
                    isFile = stat.isFile();
                }
                catch {
                    continue;
                }
            }
            if (isDirectory) {
                findRuleFilesRecursive(fullPath, results, projectRealRoot, walkRealRoot, visited);
            }
            else if (isFile) {
                if (isValidRuleFile(entry.name, dir)) {
                    results.push(fullPath);
                }
            }
        }
    }
    catch {
        // Permission denied or other errors - silently skip
    }
}
/**
 * Resolve symlinks safely with fallback to original path.
 */
function safeRealpathSync(filePath) {
    try {
        return realpathSync(filePath);
    }
    catch {
        return filePath;
    }
}
/**
 * Calculate directory distance between a rule file and current file.
 */
export function calculateDistance(rulePath, currentFile, projectRoot) {
    if (!projectRoot) {
        return 9999;
    }
    try {
        const ruleDir = dirname(rulePath);
        const currentDir = dirname(currentFile);
        const ruleRel = relative(projectRoot, ruleDir);
        const currentRel = relative(projectRoot, currentDir);
        // Handle paths outside project root
        if (ruleRel.startsWith('..') || currentRel.startsWith('..')) {
            return 9999;
        }
        // Split by both forward and back slashes for cross-platform compatibility
        const ruleParts = ruleRel ? ruleRel.split(/[/\\]/) : [];
        const currentParts = currentRel ? currentRel.split(/[/\\]/) : [];
        // Find common prefix length
        let common = 0;
        for (let i = 0; i < Math.min(ruleParts.length, currentParts.length); i++) {
            if (ruleParts[i] === currentParts[i]) {
                common++;
            }
            else {
                break;
            }
        }
        // Distance is how many directories up from current file to common ancestor
        return currentParts.length - common;
    }
    catch {
        return 9999;
    }
}
/**
 * Find all rule files for a given context.
 * Searches from currentFile upward to projectRoot for rule directories,
 * then [$CLAUDE_CONFIG_DIR|~/.claude]/rules.
 */
export function findRuleFiles(projectRoot, currentFile, options = {}) {
    const subdirs = options.subdirs ?? PROJECT_RULE_SUBDIRS;
    const userDirs = options.userDirs ?? [join(getClaudeConfigDir(), 'rules')];
    const singleFiles = options.singleFiles ?? true;
    const candidates = [];
    const seenRealPaths = new Set();
    // Search from current file's directory up to project root
    const root = projectRoot ? resolve(projectRoot) : null;
    const realRoot = root ? safeRealpathSync(root) : null;
    let currentDir = dirname(resolve(currentFile));
    let distance = 0;
    while (true) {
        // A directory outside the project root is never in scope: the walk stops before it.
        if (root && !isWithin(currentDir, root))
            break;
        // Search rule directories in current directory
        for (const [parent, subdir] of subdirs) {
            const ruleDir = join(currentDir, parent, subdir);
            const files = [];
            findRuleFilesRecursive(ruleDir, files, realRoot);
            for (const filePath of files) {
                const realPath = safeRealpathSync(filePath);
                if (seenRealPaths.has(realPath))
                    continue;
                seenRealPaths.add(realPath);
                candidates.push({
                    path: filePath,
                    realPath,
                    isGlobal: false,
                    distance,
                });
            }
        }
        // Without a project root, only the current file's own directory is in
        // scope. Ascending further would let unrelated ancestor .cursor/rules,
        // .claude/rules, or .github/instructions masquerade as project rules.
        if (!projectRoot)
            break;
        // Stop at project root or filesystem root
        if (root && currentDir === root)
            break;
        const parentDir = dirname(currentDir);
        if (parentDir === currentDir)
            break;
        currentDir = parentDir;
        distance++;
    }
    // Check for single-file rules at project root
    if (projectRoot && singleFiles) {
        for (const ruleFile of PROJECT_RULE_FILES) {
            const filePath = join(projectRoot, ruleFile);
            if (existsSync(filePath)) {
                try {
                    const stat = statSync(filePath);
                    if (stat.isFile()) {
                        const realPath = safeRealpathSync(filePath);
                        // A single-file rule that is a symlink to a target outside the project is not project context
                        if (realRoot && !isWithin(realPath, realRoot))
                            continue;
                        if (!seenRealPaths.has(realPath)) {
                            seenRealPaths.add(realPath);
                            candidates.push({
                                path: filePath,
                                realPath,
                                isGlobal: false,
                                distance: 0,
                                isSingleFile: true,
                            });
                        }
                    }
                }
                catch {
                    // Skip if file can't be read
                }
            }
        }
    }
    // Search user-level rule directories
    for (const userRuleDir of userDirs) {
        const userFiles = [];
        findRuleFilesRecursive(userRuleDir, userFiles, null);
        for (const filePath of userFiles) {
            const realPath = safeRealpathSync(filePath);
            if (seenRealPaths.has(realPath))
                continue;
            seenRealPaths.add(realPath);
            candidates.push({
                path: filePath,
                realPath,
                isGlobal: true,
                distance: 9999, // Global rules always have max distance
            });
        }
    }
    // Sort by distance (closest first, then global rules last)
    candidates.sort((a, b) => {
        if (a.isGlobal !== b.isGlobal) {
            return a.isGlobal ? 1 : -1;
        }
        return a.distance - b.distance;
    });
    return candidates;
}
