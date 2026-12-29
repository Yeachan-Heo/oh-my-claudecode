/**
 * Setup Hook Module
 *
 * Handles OMC initialization and maintenance tasks.
 * Triggers:
 * - init: Create directory structure, validate configs, set environment
 * - maintenance: Prune old state files, cleanup orphaned state, vacuum SQLite
 */
import { existsSync, mkdirSync, readdirSync, statSync, lstatSync, unlinkSync, readFileSync, readlinkSync, writeFileSync, appendFileSync, symlinkSync, copyFileSync, renameSync } from 'fs';
import { join } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { SESSION_END_MODE_STATE_FILES } from '../../lib/mode-names.js';
import { normalizeHooksDataForPlatform } from '../../../scripts/lib/hook-command-normalizer.mjs';
// ============================================================================
// Constants
// ============================================================================
const REQUIRED_DIRECTORIES = [
    '.omc/state',
    '.omc/logs',
    '.omc/notepads',
    '.omc/state/checkpoints',
    '.omc/plans',
];
const CONFIG_FILES = [
    '.omc-config.json',
];
const DEFAULT_STATE_MAX_AGE_DAYS = 7;
// ============================================================================
// Init Functions
// ============================================================================
/**
 * Ensure all required directories exist
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export function ensureDirectoryStructure(directory) {
    const created = [];
    for (const dir of REQUIRED_DIRECTORIES) {
        const fullPath = join(directory, dir);
        if (!existsSync(fullPath)) {
            try {
                mkdirSync(fullPath, { recursive: true });
                created.push(fullPath);
            }
            catch (_err) {
                // Will be reported in errors
            }
        }
    }
    return created;
}
/**
 * Validate that config files exist and are readable
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export function validateConfigFiles(directory) {
    const validated = [];
    for (const configFile of CONFIG_FILES) {
        const fullPath = join(directory, configFile);
        if (existsSync(fullPath)) {
            try {
                // Try to read to ensure it's valid
                readFileSync(fullPath, 'utf-8');
                validated.push(fullPath);
            }
            catch {
                // Silently skip if unreadable
            }
        }
    }
    return validated;
}
/**
 * Set environment variables for OMC initialization
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export function setEnvironmentVariables() {
    const envVars = [];
    // Check if CLAUDE_ENV_FILE is available
    if (process.env.CLAUDE_ENV_FILE) {
        try {
            const envContent = `export OMC_INITIALIZED=true\n`;
            appendFileSync(process.env.CLAUDE_ENV_FILE, envContent);
            envVars.push('OMC_INITIALIZED');
        }
        catch {
            // Silently fail if can't write
        }
    }
    return envVars;
}
/**
 * On Windows, rewrite hook invocations to `command: node` plus `args`.
 *
 * The sh->find-node.sh->node chain (v4.3.4, issue #892) is only needed on
 * Unix, where nvm/fnm may not expose `node` on PATH. On Windows that chain
 * triggers Claude Code UI bug #17088. The later shell string
 * `node "${CLAUDE_PLUGIN_ROOT}"/scripts/run.cjs ...` avoids #17088 and still
 * breaks under PowerShell: the shell splits the quoted root from `/scripts`,
 * and Node loads the plugin directory. Exec form spawns `node` with each
 * path as one argument and no shell (#4042, Grok on Windows).
 *
 * Input may be find-node.sh, the split shell string, or exec form. Exec form
 * is left unchanged. The file is written only when a command changed.
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export function patchHooksJsonForWindows(pluginRoot) {
    const hooksJsonPath = join(pluginRoot, 'hooks', 'hooks.json');
    if (!existsSync(hooksJsonPath))
        return;
    try {
        const content = readFileSync(hooksJsonPath, 'utf-8');
        const data = JSON.parse(content);
        if (!normalizeHooksDataForPlatform(data, 'win32'))
            return;
        writeFileSync(hooksJsonPath, JSON.stringify(data, null, 2) + '\n');
    }
    catch {
        // Non-fatal: hooks.json patching is best-effort
    }
}
/**
 * Ensure ~/.claude/hooks/lib/stdin.mjs points to the current plugin version.
 *
 * This fixes a silent breakage that occurs when OMC upgrades to a new version:
 * the symlink stays pointing at the old version's cache dir, so hooks that
 * import stdin.mjs fail with ERR_MODULE_NOT_FOUND.  Rebuilding the symlink on
 * every init keeps it in sync automatically.
 *
 * Safe replace strategy: we only remove the old destination AFTER successfully
 * creating the new symlink, so we never leave the setup in a broken state.
 * Falls back to copy if symlink is unavailable on the platform.
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export function ensureStdinSymlink(pluginRoot) {
    const libDstDir = join(getClaudeConfigDir(), 'hooks/lib');
    const libSrc = join(pluginRoot, 'scripts/lib');
    const stdinSrc = join(libSrc, 'stdin.mjs');
    const stdinDst = join(libDstDir, 'stdin.mjs');
    // Ensure destination directory exists
    if (!existsSync(libDstDir)) {
        mkdirSync(libDstDir, { recursive: true });
    }
    // Verify source exists before doing anything destructive
    if (!existsSync(stdinSrc)) {
        return; // Nothing to link or copy
    }
    // Check if already correct symlink using readlinkSync
    try {
        const currentTarget = readlinkSync(stdinDst);
        if (currentTarget === stdinSrc) {
            // Verify the target actually exists (not a dangling symlink)
            try {
                statSync(currentTarget);
                return; // Already pointing to correct source and target exists
            }
            catch {
                // Target doesn't exist - dangling symlink, proceed to fix
            }
        }
    }
    catch {
        // stdinDst doesn't exist or isn't a symlink - proceed to fix
    }
    // Safe replace: try to create a new symlink first, only remove old after success
    const tmpDst = stdinDst + '.tmp';
    try {
        // Remove any stale temp file first (e.g. from crash or failed previous run)
        try {
            unlinkSync(tmpDst);
        }
        catch { /* ignore if didn't exist */ }
        // Create new symlink with temp name first
        symlinkSync(stdinSrc, tmpDst);
        // New symlink created successfully - now atomically replace the old one
        // On POSIX rename is atomic. On Windows we just unlink+rename which is still safer
        // than deleting before creating.
        try {
            unlinkSync(stdinDst); // Remove old symlink or file
        }
        catch {
            // Ignore if didn't exist
        }
        // Use rename for atomic replacement
        renameSync(tmpDst, stdinDst);
    }
    catch {
        // Symlink creation failed (platform may not support symlinks, e.g. some Windows configs)
        // Use lstatSync to detect dangling symlinks (existsSync returns false for broken symlinks)
        try {
            const dstStat = lstatSync(stdinDst);
            if (dstStat.isSymbolicLink()) {
                // Remove dangling symlink and copy fresh
                unlinkSync(stdinDst);
            }
            // else: regular file - fall through to overwrite (user can re-symlink if needed)
        }
        catch {
            // Destination doesn't exist - safe to copy
        }
        // Always copy when symlink is unavailable (user hasn't chosen symlink over copy)
        try {
            copyFileSync(stdinSrc, stdinDst);
        }
        catch {
            // Non-fatal: older setups may have different permissions/structures
        }
    }
}
/**
 * Process setup init trigger
 *
 * @deprecated Use `processSetup({ trigger: 'init', ... })`; removed in the next major. See docs/MIGRATION.md.
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export async function processSetupInit(input) {
    const result = {
        directories_created: [],
        configs_validated: [],
        errors: [],
        env_vars_set: [],
    };
    // On Windows, patch hooks.json to use direct node invocation (no sh wrapper).
    // The sh->find-node.sh->node chain triggers Claude Code UI bug #17088 on
    // MSYS2/Git Bash, mislabeling every successful hook as an error (issue #899).
    // find-node.sh is only needed on Unix for nvm/fnm PATH discovery.
    const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    if (process.platform === 'win32') {
        if (pluginRoot) {
            patchHooksJsonForWindows(pluginRoot);
        }
    }
    // Always heal the stdin.mjs symlink so upgrades don't break hooks
    // Best-effort: non-fatal, don't block init if this fails
    if (pluginRoot) {
        try {
            ensureStdinSymlink(pluginRoot);
        }
        catch {
            // Non-fatal: stdin symlink healing is best-effort maintenance
        }
    }
    try {
        // Create directory structure
        result.directories_created = ensureDirectoryStructure(input.cwd);
        // Validate config files
        result.configs_validated = validateConfigFiles(input.cwd);
        // Set environment variables
        result.env_vars_set = setEnvironmentVariables();
    }
    catch (err) {
        result.errors.push(err instanceof Error ? err.message : String(err));
    }
    const context = [
        `OMC initialized:`,
        `- ${result.directories_created.length} directories created`,
        `- ${result.configs_validated.length} configs validated`,
        result.env_vars_set.length > 0 ? `- Environment variables set: ${result.env_vars_set.join(', ')}` : null,
        result.errors.length > 0 ? `- Errors: ${result.errors.length}` : null,
    ]
        .filter(Boolean)
        .join('\n');
    return {
        continue: true,
        hookSpecificOutput: {
            hookEventName: 'Setup',
            additionalContext: context,
        },
    };
}
// ============================================================================
// Maintenance Functions
// ============================================================================
/**
 * The v2 skill ledger (skill-active-state.json) has no top-level `active`. A workflow slot without
 * `completed_at` is live, and so is an active support skill.
 */
function hasLiveSkillSlot(state) {
    const slots = Object.values(state.active_skills ?? {});
    return slots.some((slot) => !!slot && !slot.completed_at) || state.support_skill?.active === true;
}
/**
 * Prune old state files from .omc/state directory
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export function pruneOldStateFiles(directory, maxAgeDays = DEFAULT_STATE_MAX_AGE_DAYS) {
    const stateDir = join(getOmcRoot(directory), 'state');
    if (!existsSync(stateDir)) {
        return 0;
    }
    const cutoffTime = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    let deletedCount = 0;
    try {
        const files = readdirSync(stateDir);
        for (const file of files) {
            const filePath = join(stateDir, file);
            try {
                const stats = statSync(filePath);
                // Skip directories
                if (stats.isDirectory()) {
                    continue;
                }
                // Check file age
                if (stats.mtimeMs < cutoffTime) {
                    // Persistent user preferences are not runtime state; age-based pruning must not reset them.
                    if (file === 'work-context.json') {
                        continue;
                    }
                    // Only JSON state files are pruned. SQLite databases and lock files
                    // (e.g. .state-mutation-locks.db) may be in use and are never deleted here.
                    if (!file.endsWith('.json')) {
                        continue;
                    }
                    // For mode state files, only skip if the mode is still active.
                    // Inactive (cancelled/completed) mode states should be pruned
                    // to prevent stale state reuse across sessions (issue #609).
                    const modeStateFiles = [
                        ...SESSION_END_MODE_STATE_FILES.map((entry) => entry.file),
                        'ultrawork-state.json',
                    ];
                    if (modeStateFiles.includes(file)) {
                        try {
                            const content = readFileSync(filePath, 'utf-8');
                            const state = JSON.parse(content);
                            if (state.active === true || (file === 'skill-active-state.json' && hasLiveSkillSlot(state))) {
                                continue; // Skip active mode states
                            }
                            // Inactive + old → safe to prune
                        }
                        catch {
                            // If we can't parse the file, it's safe to prune
                        }
                    }
                    unlinkSync(filePath);
                    deletedCount++;
                }
            }
            catch {
                // Skip files we can't read/delete
            }
        }
    }
    catch {
        // Directory doesn't exist or can't be read
    }
    return deletedCount;
}
/**
 * Clean up orphaned state files (state files without corresponding active sessions)
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export function cleanupOrphanedState(directory) {
    const stateDir = join(getOmcRoot(directory), 'state');
    if (!existsSync(stateDir)) {
        return 0;
    }
    let cleanedCount = 0;
    try {
        const files = readdirSync(stateDir);
        // Look for session-specific state files (pattern: *-session-*.json)
        const sessionFilePattern = /-session-[a-f0-9-]+\.json$/;
        for (const file of files) {
            if (sessionFilePattern.test(file)) {
                const filePath = join(stateDir, file);
                try {
                    // Check if file is older than 24 hours (likely orphaned)
                    const stats = statSync(filePath);
                    const fileAge = Date.now() - stats.mtimeMs;
                    const oneDayMs = 24 * 60 * 60 * 1000;
                    if (fileAge > oneDayMs) {
                        unlinkSync(filePath);
                        cleanedCount++;
                    }
                }
                catch {
                    // Skip files we can't access
                }
            }
        }
    }
    catch {
        // Directory doesn't exist or can't be read
    }
    return cleanedCount;
}
/**
 * Process setup maintenance trigger
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export async function processSetupMaintenance(input) {
    const result = {
        directories_created: [],
        configs_validated: [],
        errors: [],
        env_vars_set: [],
    };
    let prunedFiles = 0;
    let orphanedCleaned = 0;
    try {
        // Prune old state files
        prunedFiles = pruneOldStateFiles(input.cwd, DEFAULT_STATE_MAX_AGE_DAYS);
        // Cleanup orphaned state
        orphanedCleaned = cleanupOrphanedState(input.cwd);
    }
    catch (err) {
        result.errors.push(err instanceof Error ? err.message : String(err));
    }
    const context = [
        `OMC maintenance completed:`,
        prunedFiles > 0 ? `- ${prunedFiles} old state files pruned` : null,
        orphanedCleaned > 0 ? `- ${orphanedCleaned} orphaned state files cleaned` : null,
        result.errors.length > 0 ? `- Errors: ${result.errors.length}` : null,
        prunedFiles === 0 && orphanedCleaned === 0 && result.errors.length === 0
            ? '- No maintenance needed'
            : null,
    ]
        .filter(Boolean)
        .join('\n');
    return {
        continue: true,
        hookSpecificOutput: {
            hookEventName: 'Setup',
            additionalContext: context,
        },
    };
}
// ============================================================================
// Main Entry Point
// ============================================================================
/**
 * Process setup hook based on trigger type
 */
/** @deprecated Removed in the next major release. The setup hooks no longer run. */
export async function processSetup(input) {
    if (input.trigger === 'init') {
        return processSetupInit(input);
    }
    else if (input.trigger === 'maintenance') {
        return processSetupMaintenance(input);
    }
    else {
        return {
            continue: true,
            hookSpecificOutput: {
                hookEventName: 'Setup',
                additionalContext: `Unknown trigger: ${input.trigger}`,
            },
        };
    }
}
