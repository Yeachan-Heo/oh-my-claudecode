/**
 * OMC Orchestrator Hook
 *
 * Enforces orchestrator behavior - delegation over direct implementation.
 * When an orchestrator agent tries to directly modify files outside .omc/,
 * this hook injects reminders to delegate to subagents instead.
 *
 * Adapted from oh-my-opencode's omc-orchestrator hook for shell-based hooks.
 */
import * as path from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { existsSync, readFileSync, realpathSync } from 'fs';
import { HOOK_NAME, ALLOWED_PATH_PATTERNS, WARNED_EXTENSIONS, WRITE_EDIT_TOOLS, STRICT_ONLY_WRITE_EDIT_TOOLS, DIRECT_WORK_REMINDER, ORCHESTRATOR_DELEGATION_REQUIRED, BOULDER_CONTINUATION_PROMPT, VERIFICATION_REMINDER, SINGLE_TASK_DIRECTIVE, } from './constants.js';
import { readBoulderState, getPlanProgress, } from '../../features/boulder-state/index.js';
import { addWorkingMemoryEntry, setPriorityContext, } from '../notepad/index.js';
import { logAuditEntry } from './audit.js';
// Re-export constants
export * from './constants.js';
// Config caching (30s TTL)
let enforcementCache = null;
const CACHE_TTL_MS = 30_000; // 30 seconds
/**
 * Clear enforcement level cache (for testing)
 * @internal
 */
export function clearEnforcementCache() {
    enforcementCache = null;
}
/**
 * Read enforcement level from config.
 * Checks: .omc/config.json → [$CLAUDE_CONFIG_DIR|~/.claude]/.omc-config.json → default (warn)
 */
function getEnforcementLevel(directory) {
    const now = Date.now();
    // Return cached value if valid
    if (enforcementCache &&
        enforcementCache.directory === directory &&
        (now - enforcementCache.timestamp) < CACHE_TTL_MS) {
        return enforcementCache.level;
    }
    const localConfig = path.join(getOmcRoot(directory), 'config.json');
    const globalConfig = path.join(getClaudeConfigDir(), '.omc-config.json');
    let level = 'warn'; // Default
    for (const configPath of [localConfig, globalConfig]) {
        if (existsSync(configPath)) {
            try {
                const content = readFileSync(configPath, 'utf-8');
                const config = JSON.parse(content);
                const configLevel = config.delegationEnforcementLevel ?? config.enforcementLevel;
                if (['off', 'warn', 'strict'].includes(configLevel)) {
                    level = configLevel;
                    break; // Found valid level, stop searching
                }
            }
            catch {
                // Continue to next config
            }
        }
    }
    // Update cache
    enforcementCache = { level, directory, timestamp: now };
    return level;
}
const TEMP_ROOTS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'];
const TEMP_VARS = ['TMPDIR', 'TMP', 'TEMP'];
const WINDOWS_TEMP = [/^[a-z]:\/windows\/temp(?:\/|$)/i, /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(?:\/|$)/i];
function portablePath(value) {
    const input = String(value || '').trim().replace(/\\/g, '/');
    if (/^[a-z]:(?:\/|$)/i.test(input))
        return `${input[0].toUpperCase()}:${path.posix.normalize(`/${input.slice(3)}`)}`;
    const unc = input.match(/^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
    if (unc) {
        const rest = unc[3] ? path.posix.normalize(`/${unc[3]}`).slice(1) : '';
        return `//${unc[1]}/${unc[2]}${rest ? `/${rest}` : ''}`;
    }
    return path.posix.normalize(input);
}
function absolutePortable(value) {
    const clean = portablePath(value);
    return clean.startsWith('/') || /^[a-z]:\//i.test(clean) ? clean : portablePath(path.resolve(value));
}
function isWindowsPath(value) { return /^([a-z]:\/|\/\/)/i.test(portablePath(value)); }
function isAbsolutePath(value) { return portablePath(value).startsWith('/') || /^[a-z]:\//i.test(portablePath(value)); }
function withinPath(target, root) {
    const t = portablePath(target), r = portablePath(root);
    if (!isAbsolutePath(t) || !isAbsolutePath(r))
        return false;
    const fold = isWindowsPath(t) || isWindowsPath(r);
    const a = fold ? t.toLowerCase() : t, b = fold ? r.toLowerCase() : r;
    return a === b || a.startsWith(b.endsWith('/') ? b : `${b}/`);
}
function canonicalPath(value) {
    const clean = portablePath(value);
    if (!isAbsolutePath(clean) || isWindowsPath(clean) !== (process.platform === 'win32'))
        return clean;
    const raw = String(value);
    const parsed = path.parse(raw);
    const parts = raw.slice(parsed.root.length).split(path.sep);
    let resolved = parsed.root;
    for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (!part || part === '.')
            continue;
        if (part === '..') {
            resolved = path.dirname(resolved);
            continue;
        }
        const candidate = path.join(resolved, part);
        try {
            resolved = realpathSync(candidate);
        }
        catch {
            return portablePath(path.resolve(resolved, ...parts.slice(i)));
        }
    }
    return portablePath(resolved);
}
function nearestGitRoot(directory) {
    let probe = canonicalPath(absolutePortable(directory));
    if (!isAbsolutePath(probe) || isWindowsPath(probe) !== (process.platform === 'win32'))
        return null;
    try {
        const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
            cwd: probe,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
            timeout: 5000,
        }).trim();
        if (root)
            return canonicalPath(root);
    }
    catch { /* fall back to bounded ancestor probing */ }
    while (true) {
        if (existsSync(path.join(probe, '.git')))
            return probe;
        const parent = path.dirname(probe);
        if (parent === probe)
            return null;
        probe = parent;
    }
}
function projectRoots(directory) {
    const start = absolutePortable(directory || process.cwd()), git = nearestGitRoot(start);
    return [...new Set([start, git].filter((value) => Boolean(value)))];
}
function hasGitAncestor(value) {
    if (!isAbsolutePath(value) || isWindowsPath(value) !== (process.platform === 'win32'))
        return false;
    let probe = path.dirname(canonicalPath(value));
    while (true) {
        if (existsSync(path.join(probe, '.git')))
            return true;
        const parent = path.dirname(probe);
        if (parent === probe)
            return false;
        probe = parent;
    }
}
function approvedTempRoots() {
    const roots = [...TEMP_ROOTS, ...TEMP_VARS.map(name => process.env[name]).filter((value) => Boolean(value))];
    try {
        roots.push(tmpdir());
    }
    catch { /* use the fixed roots */ }
    return [...new Set(roots.map(portablePath).filter(value => isAbsolutePath(value) && value !== '/' && !/^[a-z]:\/$/i.test(value)))];
}
export function isTempOrScratchpadPath(filePath, directory) {
    const target = portablePath(filePath);
    if (!filePath || !isAbsolutePath(target))
        return false;
    const hostIsWindows = process.platform === 'win32';
    if (isWindowsPath(target) !== hostIsWindows)
        return false;
    const canonical = canonicalPath(filePath), roots = projectRoots(directory);
    if (roots.some(root => withinPath(target, root) || withinPath(canonical, canonicalPath(root))) || hasGitAncestor(canonical))
        return false;
    const temps = approvedTempRoots(), canonicalTemps = temps.map(canonicalPath);
    const lexical = temps.some(root => withinPath(target, root)) || (hostIsWindows && WINDOWS_TEMP.some(pattern => pattern.test(target)));
    const resolved = canonicalTemps.some(root => withinPath(canonical, root)) || (hostIsWindows && WINDOWS_TEMP.some(pattern => pattern.test(canonical)));
    return lexical && resolved;
}
/**
 * Check if a file path is allowed for direct orchestrator modification
 */
export function isAllowedPath(filePath, directory) {
    if (!filePath)
        return true;
    const normalized = portablePath(filePath);
    // Reject explicit traversal that escapes (e.g. "../foo")
    if (normalized.startsWith('../') || normalized === '..')
        return false;
    // Fast path: check relative patterns
    if (ALLOWED_PATH_PATTERNS.some(pattern => pattern.test(normalized)))
        return true;
    // Temp and scratchpad paths are allowed only under bounded, canonical roots.
    if (isTempOrScratchpadPath(filePath, directory))
        return true;
    // Absolute path: strip worktree root, then re-check
    if (isAbsolutePath(normalized)) {
        if (withinPath(normalized, absolutePortable(getClaudeConfigDir()))) {
            return true;
        }
        for (const root of projectRoots(directory)) {
            if (!withinPath(normalized, root))
                continue;
            const rel = normalized.slice(portablePath(root).length).replace(/^\/+/, '');
            return ALLOWED_PATH_PATTERNS.some(pattern => pattern.test(rel));
        }
    }
    return false;
}
/**
 * Check if a file path is a source file that should trigger delegation warning
 */
export function isSourceFile(filePath) {
    if (!filePath)
        return false;
    const ext = path.extname(filePath).toLowerCase();
    return WARNED_EXTENSIONS.includes(ext);
}
/**
 * Check if a tool is a write/edit tool
 */
export function isWriteEditTool(toolName) {
    return WRITE_EDIT_TOOLS.includes(toolName) || STRICT_ONLY_WRITE_EDIT_TOOLS.includes(toolName);
}
function isDelegationToolName(toolName) {
    const normalizedToolName = toolName.toLowerCase();
    return normalizedToolName === 'task' || normalizedToolName === 'agent';
}
/**
 * Get git diff statistics for the working directory
 */
export function getGitDiffStats(directory) {
    try {
        const output = execFileSync('git', ['diff', '--numstat', 'HEAD'], {
            cwd: directory,
            encoding: 'utf-8',
            timeout: 5000,
            windowsHide: true,
        }).trim();
        if (!output)
            return [];
        // Only trim the end: a leading space is the index column of the first entry.
        const statusOutput = execFileSync('git', ['status', '--porcelain'], {
            cwd: directory,
            encoding: 'utf-8',
            timeout: 5000,
            windowsHide: true,
        }).trimEnd();
        const statusMap = new Map();
        for (const line of statusOutput.split('\n')) {
            if (!line)
                continue;
            const status = line.substring(0, 2).trim();
            const filePath = line.substring(3);
            if (status === 'A' || status === '??') {
                statusMap.set(filePath, 'added');
            }
            else if (status === 'D') {
                statusMap.set(filePath, 'deleted');
            }
            else {
                statusMap.set(filePath, 'modified');
            }
        }
        const stats = [];
        for (const line of output.split('\n')) {
            const parts = line.split('\t');
            if (parts.length < 3)
                continue;
            const [addedStr, removedStr, path] = parts;
            const added = addedStr === '-' ? 0 : parseInt(addedStr, 10);
            const removed = removedStr === '-' ? 0 : parseInt(removedStr, 10);
            stats.push({
                path,
                added,
                removed,
                status: statusMap.get(path) ?? 'modified',
            });
        }
        return stats;
    }
    catch {
        return [];
    }
}
/**
 * Format file changes for display
 */
export function formatFileChanges(stats) {
    if (stats.length === 0)
        return '[FILE CHANGES SUMMARY]\nNo file changes detected.\n';
    const modified = stats.filter((s) => s.status === 'modified');
    const added = stats.filter((s) => s.status === 'added');
    const deleted = stats.filter((s) => s.status === 'deleted');
    const lines = ['[FILE CHANGES SUMMARY]'];
    if (modified.length > 0) {
        lines.push('Modified files:');
        for (const f of modified) {
            lines.push(`  ${f.path}  (+${f.added}, -${f.removed})`);
        }
        lines.push('');
    }
    if (added.length > 0) {
        lines.push('Created files:');
        for (const f of added) {
            lines.push(`  ${f.path}  (+${f.added})`);
        }
        lines.push('');
    }
    if (deleted.length > 0) {
        lines.push('Deleted files:');
        for (const f of deleted) {
            lines.push(`  ${f.path}  (-${f.removed})`);
        }
        lines.push('');
    }
    return lines.join('\n');
}
/**
 * Build verification reminder with session context
 */
export function buildVerificationReminder(sessionId) {
    let reminder = VERIFICATION_REMINDER;
    if (sessionId) {
        reminder += `

---

**If ANY verification fails, resume the subagent with the fix:**
Task tool with resume="${sessionId}", prompt="fix: [describe the specific failure]"`;
    }
    return reminder;
}
/**
 * Build orchestrator reminder with plan progress
 */
export function buildOrchestratorReminder(planName, progress, sessionId) {
    const remaining = progress.total - progress.completed;
    return `
---

**State:** Plan: ${planName} | ${progress.completed}/${progress.total} done, ${remaining} left

---

${buildVerificationReminder(sessionId)}

ALL pass? → commit atomic unit, mark \`[x]\`, next task.`;
}
/**
 * Build boulder continuation message
 */
export function buildBoulderContinuation(planName, remaining, total) {
    return BOULDER_CONTINUATION_PROMPT.replace(/{PLAN_NAME}/g, planName) +
        `\n\n[Status: ${total - remaining}/${total} completed, ${remaining} remaining]`;
}
/**
 * Detect and process <remember> tags from agent output
 * <remember>content</remember> -> Working Memory
 * <remember priority>content</remember> -> Priority Context
 */
function processRememberTags(output, directory) {
    // Match priority remember tags
    const priorityMatches = output.matchAll(/<remember\s+priority>([\s\S]*?)<\/remember>/gi);
    for (const match of priorityMatches) {
        const content = match[1].trim();
        if (content) {
            setPriorityContext(directory, content);
        }
    }
    // Match regular remember tags
    const regularMatches = output.matchAll(/<remember>([\s\S]*?)<\/remember>/gi);
    for (const match of regularMatches) {
        const content = match[1].trim();
        if (content) {
            addWorkingMemoryEntry(directory, content);
        }
    }
}
/**
 * Suggest agent based on file extension
 */
function suggestAgentForFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const suggestions = {
        '.ts': 'executor (use model="haiku" for simple changes)',
        '.tsx': 'designer (use model="haiku" for simple changes)',
        '.js': 'executor',
        '.jsx': 'designer',
        '.py': 'executor (use model="haiku" for simple changes)',
        '.vue': 'designer',
        '.svelte': 'designer',
        '.css': 'designer',
        '.scss': 'designer',
        '.md': 'writer',
        '.json': 'executor',
    };
    return suggestions[ext] || 'executor';
}
/**
 * Process pre-tool-use hook for orchestrator
 * Returns warning message if orchestrator tries to modify non-allowed paths
 */
export function processOrchestratorPreTool(input) {
    const { toolName, toolInput, sessionId } = input;
    const directory = input.directory || process.cwd();
    const enforcementLevel = getEnforcementLevel(directory);
    // Early exit if enforcement is off
    if (enforcementLevel === 'off') {
        return { continue: true };
    }
    // Only check write/edit tools
    if (!isWriteEditTool(toolName)) {
        return { continue: true };
    }
    // NotebookEdit and MultiEdit are checked only under strict enforcement
    if (STRICT_ONLY_WRITE_EDIT_TOOLS.includes(toolName) && enforcementLevel !== 'strict') {
        return { continue: true };
    }
    // Extract file path from tool input.
    // Claude Code sends file_path (snake_case) for Write/Edit tools and notebook_path for NotebookEdit.
    // toolInput is the tool's own parameter object, NOT normalized by normalizeHookInput.
    const filePath = (toolInput?.file_path ?? toolInput?.filePath ?? toolInput?.path ?? toolInput?.file ?? toolInput?.notebook_path);
    // Allow if path is in allowed prefix
    if (!filePath || isAllowedPath(filePath, directory)) {
        // Log allowed operation
        if (filePath) {
            logAuditEntry({
                tool: toolName,
                filePath,
                decision: 'allowed',
                reason: 'allowed_path',
                enforcementLevel,
                sessionId,
            });
        }
        return { continue: true };
    }
    // Log warned/blocked operation
    const isSource = isSourceFile(filePath);
    logAuditEntry({
        tool: toolName,
        filePath,
        decision: enforcementLevel === 'strict' ? 'blocked' : 'warned',
        reason: isSource ? 'source_file' : 'other',
        enforcementLevel,
        sessionId,
    });
    // Build warning with agent suggestion
    const agentSuggestion = suggestAgentForFile(filePath);
    const warning = ORCHESTRATOR_DELEGATION_REQUIRED.replace('$FILE_PATH', filePath) +
        `\n\nSuggested agent: ${agentSuggestion}`;
    // Block if strict mode, warn otherwise
    if (enforcementLevel === 'strict') {
        return {
            continue: false,
            reason: 'DELEGATION_REQUIRED',
            message: warning,
        };
    }
    else {
        return {
            continue: true,
            message: warning,
        };
    }
}
/**
 * Process post-tool-use hook for orchestrator
 * Adds reminders after file modifications and Task delegations
 */
export function processOrchestratorPostTool(input, output) {
    const { toolName, toolInput, directory } = input;
    const workDir = directory || process.cwd();
    // Handle write/edit tools; NotebookEdit and MultiEdit only under strict enforcement
    if (isWriteEditTool(toolName) &&
        (!STRICT_ONLY_WRITE_EDIT_TOOLS.includes(toolName) || getEnforcementLevel(workDir) === 'strict')) {
        const filePath = (toolInput?.file_path ?? toolInput?.filePath ?? toolInput?.path ?? toolInput?.file ?? toolInput?.notebook_path);
        if (filePath && !isAllowedPath(filePath, workDir)) {
            return {
                continue: true,
                modifiedOutput: output + DIRECT_WORK_REMINDER,
            };
        }
    }
    // Handle delegation tool completion
    if (isDelegationToolName(toolName)) {
        // Check for background task launch
        const isBackgroundLaunch = output.includes('Background task launched') || output.includes('Background task resumed');
        if (isBackgroundLaunch) {
            return { continue: true };
        }
        // Process <remember> tags from agent output
        processRememberTags(output, workDir);
        // Get git stats and build enhanced output
        const gitStats = getGitDiffStats(workDir);
        const fileChanges = formatFileChanges(gitStats);
        // Check for boulder state
        const boulderState = readBoulderState(workDir);
        if (boulderState) {
            const progress = getPlanProgress(boulderState.active_plan);
            const enhancedOutput = `
## SUBAGENT WORK COMPLETED

${fileChanges}
<system-reminder>
${buildOrchestratorReminder(boulderState.plan_name, progress)}
</system-reminder>`;
            return {
                continue: true,
                modifiedOutput: enhancedOutput,
            };
        }
        // No boulder state - add standalone verification reminder
        return {
            continue: true,
            modifiedOutput: output + `\n<system-reminder>\n${buildVerificationReminder()}\n</system-reminder>`,
        };
    }
    return { continue: true };
}
/**
 * Check if boulder has incomplete tasks and build continuation prompt
 */
export function checkBoulderContinuation(directory) {
    const boulderState = readBoulderState(directory);
    if (!boulderState) {
        return { shouldContinue: false };
    }
    const progress = getPlanProgress(boulderState.active_plan);
    if (progress.isComplete) {
        return { shouldContinue: false };
    }
    const remaining = progress.total - progress.completed;
    return {
        shouldContinue: true,
        message: buildBoulderContinuation(boulderState.plan_name, remaining, progress.total),
    };
}
/**
 * Create omc orchestrator hook handlers
 */
export function createOmcOrchestratorHook(directory) {
    return {
        /**
         * Hook name identifier
         */
        name: HOOK_NAME,
        /**
         * Pre-tool execution handler
         */
        preTool: (toolName, toolInput) => {
            return processOrchestratorPreTool({
                toolName,
                toolInput,
                directory,
            });
        },
        /**
         * Post-tool execution handler
         */
        postTool: (toolName, toolInput, output) => {
            return processOrchestratorPostTool({ toolName, toolInput, directory }, output);
        },
        /**
         * Check for boulder continuation on session idle
         */
        checkContinuation: () => {
            return checkBoulderContinuation(directory);
        },
        /**
         * Get single task directive for subagent prompts
         */
        getSingleTaskDirective: () => SINGLE_TASK_DIRECTIVE,
    };
}
