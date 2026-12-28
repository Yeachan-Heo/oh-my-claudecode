/**
 * Installer Module
 *
 * Handles installation of OMC agents, commands, and configuration
 * into the Claude Code config directory (~/.claude/).
 *
 * Cross-platform support via Node.js-based hook scripts (.mjs).
 * Bash hook scripts were removed in v3.9.0.
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, chmodSync, readdirSync, cpSync, unlinkSync, rmSync, realpathSync, statSync, lstatSync, renameSync, openSync, closeSync, fstatSync } from 'fs';
import { createHash, randomUUID } from 'crypto';
import { join, dirname, resolve, isAbsolute, basename, relative, sep } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { compareVersions } from '../utils/semver-compare.js';
import { execSync } from 'child_process';
import { isWindows, HOOKS_SETTINGS_CONFIG_NODE, } from './hooks.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { MIN_NODE_VERSION } from '../utils/node-version.js';
import { resolveNodeBinary } from '../utils/resolve-node.js';
import { parseFrontmatter, stripLeadingUtf8Bom } from '../utils/frontmatter.js';
import { isSkininthegamebrosUser } from '../utils/skininthegamebros-user.js';
import { syncUnifiedMcpRegistryTargets } from './mcp-registry.js';
import { OMC_CONFIG_FILE_REL } from '../lib/paths.js';
import { buildHudWrapper } from '../lib/hud-wrapper-template.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { syncOmcLearnedUserSkillsForClaudeCode } from '../utils/user-skill-compat.js';
import { OMC_PLUGIN_ROOT_ENV } from '../lib/env-vars.js';
import { atomicReplaceUserFileSync, atomicWriteFileSync, userFileWriteTarget } from '../lib/atomic-write.js';
import { applyExtraDisallowedToolsToMarkdown, getExtraDisallowedTools, isPlainYamlToken } from '../agents/utils.js';
import { renderPlaybookSelector } from '../agents/native-guidance.js';
import { loadPlaybookCatalog } from '../features/builtin-skills/playbooks.js';
import { executeClaudeMdTransaction, isClaudeMdEnabledInConfig } from './claude-md-transaction.js';
import { HISTORICAL_AGENT_OWNERSHIP } from './historical-agent-ownership.js';
import entitlementManifest from '../config/builtin-skill-entitlements.json' with { type: 'json' };
import { parseHookInvocation } from '../../scripts/lib/hook-command-normalizer.mjs';
import { hookIntegrityMode, integrityStateDir, readBaseline, storeBaseline } from '../../scripts/lib/hook-integrity.mjs';
import { buildStatusLineCommand as buildSharedStatusLineCommand, isOmcStatusLine } from '../../scripts/lib/hud-statusline.mjs';
/** Claude Code configuration directory */
export const CLAUDE_CONFIG_DIR = getClaudeConfigDir();
export const AGENTS_DIR = join(CLAUDE_CONFIG_DIR, 'agents');
export const COMMANDS_DIR = join(CLAUDE_CONFIG_DIR, 'commands');
export const SKILLS_DIR = join(CLAUDE_CONFIG_DIR, 'skills');
export const HOOKS_DIR = join(CLAUDE_CONFIG_DIR, 'hooks');
export const HUD_DIR = join(CLAUDE_CONFIG_DIR, 'hud');
export const SETTINGS_FILE = join(CLAUDE_CONFIG_DIR, 'settings.json');
export const VERSION_FILE = join(CLAUDE_CONFIG_DIR, '.omc-version.json');
const OMC_MANAGED_SKILL_MARKER = '.omc-managed';
const PLUGIN_FULL_SKILL_BODIES_DIR = 'skill-bodies';
const PLUGIN_COMPACT_SKILL_SHIM_MARKER = '<!-- OMC:COMPACT-PLUGIN-SKILL -->';
/** Current version */
export const VERSION = getRuntimePackageVersion();
const OMC_VERSION_MARKER_PATTERN = /<!-- OMC:VERSION:([^\s]+) -->/;
const CC_NATIVE_COMMANDS = new Set([
    'review',
    'plan',
    'security-review',
    'init',
    'doctor',
    'help',
    'config',
    'clear',
    'compact',
    'memory',
]);
const SKININTHEGAMEBROS_ONLY_SKILLS = new Set(entitlementManifest.skininthegamebrosOnlySkills.map((skill) => skill.trim().toLowerCase()));
function isSafeAgentFilename(filename) {
    return /^[a-z0-9-]+\.md$/.test(filename);
}
function isValidHistoricalAgent(record) {
    if (!record || typeof record !== 'object')
        return false;
    const candidate = record;
    return typeof candidate.filename === 'string'
        && isSafeAgentFilename(candidate.filename)
        && Number.isSafeInteger(candidate.byteLength)
        && candidate.byteLength > 0
        && typeof candidate.sha256 === 'string'
        && /^[a-f0-9]{64}$/.test(candidate.sha256)
        && typeof candidate.gitBlob === 'string'
        && /^[a-f0-9]{40}$/.test(candidate.gitBlob)
        && typeof candidate.firstReleaseTag === 'string'
        && /^v4\.\d+\.\d+$/.test(candidate.firstReleaseTag)
        && typeof candidate.lastReleaseTag === 'string'
        && /^v4\.\d+\.\d+$/.test(candidate.lastReleaseTag);
}
const HISTORICAL_AGENT_HASHES_BY_FILENAME = new Map();
for (const record of HISTORICAL_AGENT_OWNERSHIP) {
    if (!isValidHistoricalAgent(record))
        continue;
    const hashes = HISTORICAL_AGENT_HASHES_BY_FILENAME.get(record.filename) ?? new Set();
    hashes.add(`${record.byteLength}:${record.sha256}`);
    HISTORICAL_AGENT_HASHES_BY_FILENAME.set(record.filename, hashes);
}
function hasAuthenticatedHistoricalAgentBytes(filename, content) {
    const hashes = HISTORICAL_AGENT_HASHES_BY_FILENAME.get(filename);
    return hashes?.has(`${content.length}:${createHash('sha256').update(content).digest('hex')}`) ?? false;
}
function readRegularAgentFile(filepath) {
    try {
        const stat = lstatSync(filepath);
        if (!stat.isFile())
            return null;
        return { content: readFileSync(filepath), dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
    }
    catch {
        return null;
    }
}
function hasUnchangedRegularAgentFile(filepath, previous) {
    const current = readRegularAgentFile(filepath);
    return current !== null
        && current.dev === previous.dev
        && current.ino === previous.ino
        && current.size === previous.size
        && current.mtimeMs === previous.mtimeMs
        && current.content.equals(previous.content);
}
function currentAgentsDir() {
    return join(getClaudeConfigDir(), 'agents');
}
function currentSkillsDir() {
    return join(getClaudeConfigDir(), 'skills');
}
/**
 * Detects the newest installed OMC version from persistent metadata or
 * existing CLAUDE.md markers so an older CLI package cannot overwrite a
 * newer installation during `omc setup`.
 */
function isComparableVersion(version) {
    return !!version && /^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version);
}
function extractOmcVersionMarker(content) {
    const match = content.match(OMC_VERSION_MARKER_PATTERN);
    return match?.[1] ?? null;
}
function getNewestInstalledVersionHint() {
    const candidates = [];
    if (existsSync(VERSION_FILE)) {
        try {
            const metadata = JSON.parse(readFileSync(VERSION_FILE, 'utf-8'));
            if (isComparableVersion(metadata.version)) {
                candidates.push(metadata.version);
            }
        }
        catch {
            // Ignore unreadable metadata and fall back to CLAUDE.md markers.
        }
    }
    const claudeCandidates = [
        join(CLAUDE_CONFIG_DIR, 'CLAUDE.md'),
        join(homedir(), 'CLAUDE.md'),
    ];
    for (const candidatePath of claudeCandidates) {
        if (!existsSync(candidatePath))
            continue;
        try {
            const detectedVersion = extractOmcVersionMarker(readFileSync(candidatePath, 'utf-8'));
            if (isComparableVersion(detectedVersion)) {
                candidates.push(detectedVersion);
            }
        }
        catch {
            // Ignore unreadable CLAUDE.md candidates.
        }
    }
    if (candidates.length === 0) {
        return null;
    }
    return candidates.reduce((highest, candidate) => compareVersions(candidate, highest) > 0 ? candidate : highest);
}
function normalizePath(value) {
    return value.replace(/\\/g, '/').replace(/\/+$/, '');
}
function canonicalizeExistingPath(value) {
    try {
        return normalizePath(realpathSync.native(value));
    }
    catch {
        return normalizePath(resolve(value));
    }
}
function isDefaultClaudeConfigDirPath(configDir) {
    return normalizePath(configDir) === normalizePath(join(homedir(), '.claude'));
}
export function buildStatusLineCommand(nodeBin, hudScriptPath, findNodePath, cacheWrapperPath) {
    return buildSharedStatusLineCommand({
        windows: isWindows(),
        defaultConfigDir: isDefaultClaudeConfigDirPath(CLAUDE_CONFIG_DIR),
        nodeBin,
        hudScriptPath,
        findNodePath,
        cacheWrapperPath,
    });
}
/**
 * Read hudEnabled from .omc-config.json without importing auto-update
 * (avoids circular dependency since auto-update imports from installer)
 */
export function isHudEnabledInConfig() {
    const configPath = join(CLAUDE_CONFIG_DIR, OMC_CONFIG_FILE_REL);
    if (!existsSync(configPath)) {
        return true; // default: enabled
    }
    try {
        const content = readFileSync(configPath, 'utf-8');
        const config = JSON.parse(content);
        // Only disable if explicitly set to false
        return config.hudEnabled !== false;
    }
    catch {
        return true; // default: enabled on parse error
    }
}
// Shared with scripts/hud-setup.mjs. Custom (non-OMC) statusLine configurations
// stay unchanged during forced updates because isOmcStatusLine() is false for them.
export { isOmcStatusLine };
/**
 * Known OMC hook script filenames installed into .claude/hooks/.
 * Must be kept in sync with HOOKS_SETTINGS_CONFIG_NODE command entries.
 */
const OMC_HOOK_FILENAMES = new Set([
    'keyword-detector.mjs',
    'skill-state-expansion.mjs',
    'session-start.mjs',
    'session-end.mjs',
    'pre-tool-use.mjs',
    'post-tool-use.mjs',
    'post-tool-use-failure.mjs',
    'persistent-mode.mjs',
    'code-simplifier.mjs',
    'stop-continuation.mjs',
    'workflow-drift-guard.mjs',
]);
/**
 * Shared helpers copied from scripts/lib/ into the standalone hooks/lib directory.
 * state-lock.mjs is not listed: the installer provisions it as a bridge.
 */
export const STANDALONE_HOOK_LIB_FILES = [
    'atomic-write.mjs',
    'beads-detect.mjs',
    'bounded-git-timeout.mjs',
    'cache-occupancy.mjs',
    'completion-claim.mjs',
    'conflict-scan.mjs',
    'config-dir.mjs',
    'context-text-sanitize.mjs',
    'discipline.mjs',
    'end-gates.mjs',
    'finalize-config.mjs',
    'finalize-receipts.mjs',
    'finalize-verdict.mjs',
    'kernel-path.mjs',
    'effect-accept.mjs',
    'edit-apply.mjs',
    'edit-file-targets.mjs',
    'effect-guard.mjs',
    'model-routing-override-message.mjs',
    'patch-targets.mjs',
    'precompact-publisher.mjs',
    'precompact-restore.mjs',
    'private-tags.mjs',
    'regular-file.mjs',
    'research-gate.mjs',
    'session-guard.mjs',
    'skill-curator-lock.mjs',
    'shell-options.mjs',
    'shell-parse.mjs',
    'shell-wrappers.mjs',
    'skill-entitlements.mjs',
    'skill-state-gates.mjs',
    'skill-states.mjs',
    'state-root.mjs',
    'stdin.mjs',
    'tool-groups.mjs',
    'utf8-bom.mjs',
    'windows-search.mjs',
    'wishlist.mjs',
    'whats-new-manifest.mjs',
    'whats-new-notice.mjs',
    'work-context.mjs',
    'workflow-profile-runtime.mjs',
    'workflow-stage-prompts.mjs',
];
/**
 * Helpers that an earlier standalone install copied and this one no longer ships. The legacy prune removes a copy that
 * still matches the shipped file. plan-turn-guard.mjs is plugin-only: no standalone hook records its state.
 */
const RETIRED_STANDALONE_HOOK_LIB_FILES = ['plan-turn-guard.mjs'];
function listStandaloneHookLibPayloadFilenames() {
    return new Set([...STANDALONE_HOOK_LIB_FILES, ...RETIRED_STANDALONE_HOOK_LIB_FILES, 'config-dir.sh', 'escalation-start.mjs', 'state-lock.mjs']);
}
const OMC_HOOK_EXTRA_FILENAMES = new Set([
    'find-node.sh',
]);
function hashFileContents(path) {
    try {
        return createHash('sha256').update(readFileSync(path)).digest('hex');
    }
    catch {
        return null;
    }
}
function getShippedStandaloneHookPayloadPath(filename, location) {
    const packageDir = getPackageDir();
    if (location === 'hooks') {
        // These two ship from scripts/: templates/hooks does not carry them.
        if (filename === 'find-node.sh' || filename === 'workflow-drift-guard.mjs') {
            return join(packageDir, 'scripts', filename);
        }
        if (OMC_HOOK_FILENAMES.has(filename)) {
            return join(packageDir, 'templates', 'hooks', filename);
        }
        return null;
    }
    if (!listStandaloneHookLibPayloadFilenames().has(filename)) {
        return null;
    }
    return join(packageDir, 'scripts', 'lib', filename);
}
function isShippedStandaloneHookPayload(targetPath, filename, location) {
    const shippedPath = getShippedStandaloneHookPayloadPath(filename, location);
    if (!shippedPath || !existsSync(shippedPath)) {
        return false;
    }
    const targetHash = hashFileContents(targetPath);
    const shippedHash = hashFileContents(shippedPath);
    return targetHash !== null && shippedHash !== null && targetHash === shippedHash;
}
/**
 * Detect whether a hook command belongs to oh-my-claudecode.
 *
 * Recognition strategy (any match is sufficient):
 * 1. Command path contains "omc" as a path/word segment (e.g. `omc-hook.mjs`, `/omc/`)
 * 2. Command path contains "oh-my-claudecode"
 * 3. Command references a known OMC hook filename inside .claude/hooks/
 *
 * @param command - The hook command string
 * @returns true if the command belongs to OMC
 */
export function isOmcHook(command) {
    const lowerCommand = command.toLowerCase();
    // Match "omc" as a path segment or word boundary
    // Matches: /omc/, /omc-, omc/, -omc, _omc, omc_
    const omcPattern = /(?:^|[\/\\_-])omc(?:$|[\/\\_-])/;
    const fullNamePattern = /oh-my-claudecode/;
    if (omcPattern.test(lowerCommand) || fullNamePattern.test(lowerCommand)) {
        return true;
    }
    // Check for known OMC hook filenames in a Claude config hooks directory.
    const containsHooksDir = isClaudeHooksDirCommand(lowerCommand);
    const hookFilenameMatch = lowerCommand.match(/([a-z0-9-]+\.mjs)(?:$|["'\s])/);
    if (containsHooksDir && hookFilenameMatch && OMC_HOOK_FILENAMES.has(hookFilenameMatch[1])) {
        return true;
    }
    return isShippedOmcHookPayloadCommand(command);
}
/**
 * True when a hook command runs an absolute `<dir>/hooks/<OMC filename>` whose
 * file is byte-identical to the shipped payload. This covers a config directory
 * whose name has no `claude` segment, which HOOKS_DIR and the `claude*` check miss.
 * A file with the same name and other content stays a user hook.
 */
function isShippedOmcHookPayloadCommand(command) {
    const match = command.replace(/\\/g, '/').match(/(?:^|["'\s])((?:[a-z]:)?\/[^"']*\/hooks\/([a-z0-9-]+\.mjs))(?=["'\s]|$)/i);
    if (!match || !OMC_HOOK_FILENAMES.has(match[2].toLowerCase())) {
        return false;
    }
    return isShippedStandaloneHookPayload(match[1], match[2].toLowerCase(), 'hooks');
}
/**
 * True when a hook command points into a Claude config hooks directory: the
 * resolved HOOKS_DIR, or a `claude*` config directory such as `.claude` or
 * `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`. A bare `hooks/` segment is not enough,
 * so a project's own hooks/ directory is not taken for OMC's.
 * Handles both Unix and Windows separators.
 */
function isClaudeHooksDirCommand(lowerCommand) {
    const forwardCommand = lowerCommand.replace(/\\/g, '/');
    return forwardCommand.includes(normalizePath(HOOKS_DIR).toLowerCase())
        || /claude[^/]*\/hooks\//.test(forwardCommand);
}
function isStandaloneOmcHookCommand(command) {
    const lowerCommand = command.toLowerCase();
    const containsHooksDir = isClaudeHooksDirCommand(lowerCommand);
    const hookFilenameMatch = lowerCommand.match(/([a-z0-9-]+\.mjs)(?:$|["'\s])/);
    return !!(containsHooksDir && hookFilenameMatch && OMC_HOOK_FILENAMES.has(hookFilenameMatch[1]))
        || isShippedOmcHookPayloadCommand(command);
}
function getStandaloneOmcHookFilename(command) {
    if (!isStandaloneOmcHookCommand(command)) {
        return null;
    }
    const hookFilenameMatch = command.toLowerCase().match(/([a-z0-9-]+\.mjs)(?:$|["'\s])/);
    return hookFilenameMatch?.[1] ?? null;
}
function collectActiveStandaloneOmcHookFilenames(hooks) {
    const active = new Set();
    for (const groups of Object.values(hooks)) {
        if (!Array.isArray(groups)) {
            continue;
        }
        for (const group of groups) {
            if (!Array.isArray(group.hooks)) {
                continue;
            }
            for (const hook of group.hooks) {
                if (hook.type !== 'command' || typeof hook.command !== 'string') {
                    continue;
                }
                const filename = getStandaloneOmcHookFilename(hook.command);
                if (filename) {
                    active.add(filename);
                }
            }
        }
    }
    return active;
}
/**
 * Check if the current Node.js version meets the minimum requirement
 */
export function checkNodeVersion() {
    const current = parseInt(process.versions.node.split('.')[0], 10);
    return {
        valid: current >= MIN_NODE_VERSION,
        current,
        required: MIN_NODE_VERSION
    };
}
/**
 * Check if Claude Code is installed
 * Uses 'where' on Windows, 'which' on Unix
 */
export function isClaudeInstalled() {
    try {
        const command = isWindows() ? 'where claude' : 'which claude';
        execSync(command, { encoding: 'utf-8', stdio: 'pipe' });
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Check if we're running in Claude Code plugin context
 *
 * When installed as a plugin, we should NOT copy files to ~/.claude/
 * because the plugin system already handles file access via ${CLAUDE_PLUGIN_ROOT}.
 *
 * Detection method:
 * - Check if CLAUDE_PLUGIN_ROOT environment variable is set (primary method)
 * - This env var is set by the Claude Code plugin system when running plugin hooks
 *
 * @returns true if running in plugin context, false otherwise
 */
export function isRunningAsPlugin() {
    // Check for CLAUDE_PLUGIN_ROOT env var (set by plugin system)
    // This is the most reliable indicator that we're running as a plugin
    return !!process.env.CLAUDE_PLUGIN_ROOT;
}
/**
 * Check if we're running as a project-scoped plugin (not global)
 *
 * Project-scoped plugins are installed in the project's .claude/plugins/ directory,
 * while global plugins are installed in ~/.claude/plugins/.
 *
 * When project-scoped, we should NOT modify global settings (like ~/.claude/settings.json)
 * because the user explicitly chose project-level installation.
 *
 * @returns true if running as a project-scoped plugin, false otherwise
 */
export function isProjectScopedPlugin() {
    const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    if (!pluginRoot) {
        return false;
    }
    // Global plugins are installed under ~/.claude/plugins/
    const globalPluginBase = join(CLAUDE_CONFIG_DIR, 'plugins');
    // The lexical path decides first (resolving '..', on a path-segment boundary), so a
    // symlinked plugin root such as cache/<ver> -> a dev checkout stays global.
    // A sibling such as plugins-project/ is still not mistaken for a global plugin.
    const lexicalPluginRoot = normalizePath(resolve(pluginRoot));
    const lexicalGlobalBase = normalizePath(resolve(globalPluginBase));
    if (lexicalPluginRoot === lexicalGlobalBase || lexicalPluginRoot.startsWith(`${lexicalGlobalBase}/`)) {
        return false;
    }
    // Otherwise the canonical paths (resolving symlinks) can still prove the root is inside.
    const canonicalPluginRoot = canonicalizeExistingPath(pluginRoot);
    const canonicalGlobalBase = canonicalizeExistingPath(globalPluginBase);
    return !(canonicalPluginRoot === canonicalGlobalBase || canonicalPluginRoot.startsWith(`${canonicalGlobalBase}/`));
}
function isObjectRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
/** Same script, whether the manifest still uses a shell string or exec `args`. */
function installedHookIdentity(entry) {
    if (typeof entry.command !== 'string')
        return '';
    const parsed = parseHookInvocation(entry);
    if (!parsed)
        return entry.command;
    const tail = parsed.extra.length > 0 ? ` ${parsed.extra.join(' ')}` : '';
    return `omc:${parsed.script}${tail}`;
}
function filterSettingsPluginDuplicateHooks(hooks, commandsByEvent) {
    const filteredHooks = Object.create(null);
    const removedByEvent = new Map();
    let removed = 0;
    for (const [eventType, groups] of Object.entries(hooks)) {
        if (!Array.isArray(groups)) {
            filteredHooks[eventType] = groups;
            continue;
        }
        const eventCommands = commandsByEvent.get(eventType);
        const filteredGroups = [];
        for (const group of groups) {
            if (!isObjectRecord(group) || !Array.isArray(group.hooks)) {
                filteredGroups.push(group);
                continue;
            }
            const groupHooks = group.hooks;
            const survivingHooks = groupHooks.filter(entry => {
                if (!eventCommands || !isObjectRecord(entry))
                    return true;
                const hook = entry;
                const isDuplicate = hook.type === 'command'
                    && typeof hook.command === 'string'
                    && eventCommands.has(installedHookIdentity(hook));
                if (isDuplicate) {
                    removed++;
                    removedByEvent.set(eventType, (removedByEvent.get(eventType) ?? 0) + 1);
                }
                return !isDuplicate;
            });
            if (survivingHooks.length === 0)
                continue;
            filteredGroups.push(survivingHooks.length === groupHooks.length
                ? group
                : { ...group, hooks: survivingHooks });
        }
        if (filteredGroups.length > 0) {
            filteredHooks[eventType] = filteredGroups;
        }
    }
    return { hooks: filteredHooks, removed, removedByEvent };
}
function pruneLegacyStandaloneHookScripts(log, activeStandaloneOmcHookFilenames = new Set()) {
    if (!existsSync(HOOKS_DIR)) {
        return;
    }
    let removed = 0;
    for (const filename of readdirSync(HOOKS_DIR)) {
        if (!OMC_HOOK_FILENAMES.has(filename) && !OMC_HOOK_EXTRA_FILENAMES.has(filename)) {
            continue;
        }
        const targetPath = join(HOOKS_DIR, filename);
        try {
            if (!activeStandaloneOmcHookFilenames.has(filename)
                && statSync(targetPath).isFile()
                && isShippedStandaloneHookPayload(targetPath, filename, 'hooks')) {
                unlinkSync(targetPath);
                removed++;
            }
        }
        catch {
            // Best-effort cleanup only; do not fail installs because stale hook files
            // disappeared concurrently or have unexpected permissions.
        }
    }
    const hooksLibDir = join(HOOKS_DIR, 'lib');
    const preserveSharedHookLibPayload = activeStandaloneOmcHookFilenames.size > 0;
    if (existsSync(hooksLibDir) && !preserveSharedHookLibPayload) {
        for (const filename of readdirSync(hooksLibDir)) {
            if (!listStandaloneHookLibPayloadFilenames().has(filename)) {
                continue;
            }
            const targetPath = join(hooksLibDir, filename);
            try {
                if (statSync(targetPath).isFile() && isShippedStandaloneHookPayload(targetPath, filename, 'hooks/lib')) {
                    unlinkSync(targetPath);
                    removed++;
                }
            }
            catch {
                // Best-effort cleanup only.
            }
        }
        try {
            if (readdirSync(hooksLibDir).length === 0) {
                rmSync(hooksLibDir, { recursive: true, force: true });
            }
        }
        catch {
            // Preserve the directory if it cannot be inspected/removed safely.
        }
    }
    if (removed > 0) {
        log(`  Removed ${removed} legacy hook script file${removed === 1 ? '' : 's'} from ${basename(CLAUDE_CONFIG_DIR)}/hooks`);
    }
}
function configureInstallerSettings(baseSettings, context) {
    let settings = { ...baseSettings };
    if (context.options.skipHooks) {
        context.log('  Skipping hooks (--skip-hooks)');
    }
    else {
        let existingHooks = { ...(settings.hooks || {}) };
        const enabledOmcPlugin = context.runningAsPlugin || isOmcPluginEnabledInSettings(settings);
        const pluginHandlesHooks = context.pluginProvidesHookFiles && enabledOmcPlugin;
        if (pluginHandlesHooks) {
            const snapshot = collectPluginHookManifestSnapshot();
            if (snapshot.valid) {
                const filtered = filterSettingsPluginDuplicateHooks(existingHooks, snapshot.commandsByEvent);
                existingHooks = filtered.hooks;
                if (filtered.removed > 0) {
                    context.log(`  Removed ${filtered.removed} stale plugin duplicate hook entr${filtered.removed === 1 ? 'y' : 'ies'} from settings.json (events: ${[...filtered.removedByEvent.keys()].sort().join(', ')})`);
                }
            }
            else {
                for (const diagnostic of snapshot.diagnostics) {
                    context.log(`  Skipped plugin duplicate-hook cleanup: ${diagnostic}`);
                }
            }
        }
        const shouldConfigureSettingsHooks = (!context.runningAsPlugin || !!context.allowPluginHookRefresh) && !pluginHandlesHooks;
        const isLegacyGroup = (group) => isObjectRecord(group)
            && Array.isArray(group.hooks)
            && group.hooks.length > 0
            && group.hooks.every(h => h.type === 'command'
                && typeof h.command === 'string'
                && isStandaloneOmcHookCommand(h.command));
        let legacyRemoved = 0;
        for (const [eventType, groups] of Object.entries(existingHooks)) {
            if (!Array.isArray(groups))
                continue;
            const groupList = groups;
            // When settings hooks are configured and the event holds only non-OMC groups,
            // keep the legacy OMC group: mergeHookGroups skips such an event and would
            // otherwise leave it without OMC's own hook.
            const remainingGroups = groupList.filter(group => !isLegacyGroup(group));
            const keepLegacyGroups = shouldConfigureSettingsHooks
                && remainingGroups.length > 0
                && remainingGroups.every(group => !(isObjectRecord(group) && Array.isArray(group.hooks) && group.hooks.some(h => h.type === 'command' && typeof h.command === 'string' && isOmcHook(h.command))));
            const filtered = groupList.filter(group => {
                if (keepLegacyGroups)
                    return true;
                const isLegacy = isLegacyGroup(group);
                if (isLegacy)
                    legacyRemoved++;
                return !isLegacy;
            });
            if (filtered.length === 0) {
                delete existingHooks[eventType];
            }
            else {
                existingHooks[eventType] = filtered;
            }
        }
        if (legacyRemoved > 0) {
            context.log(`  Cleaned up ${legacyRemoved} legacy hook entries from settings.json`);
        }
        if (pluginHandlesHooks) {
            const activeStandaloneOmcHookFilenames = collectActiveStandaloneOmcHookFilenames(existingHooks);
            pruneLegacyStandaloneHookScripts(context.log, activeStandaloneOmcHookFilenames);
        }
        if (shouldConfigureSettingsHooks) {
            const desiredHooks = HOOKS_SETTINGS_CONFIG_NODE.hooks;
            for (const [eventType, newOmcGroups] of Object.entries(desiredHooks)) {
                const currentGroups = existingHooks[eventType] ?? [];
                existingHooks[eventType] = mergeHookGroups(eventType, currentGroups, newOmcGroups, { ...context.options, allowPluginHookRefresh: context.allowPluginHookRefresh }, context.log, context.result);
            }
        }
        settings.hooks = Object.keys(existingHooks).length > 0 ? existingHooks : undefined;
        context.result.hooksConfigured = true;
    }
    if (context.hudScriptPath) {
        const nodeBin = resolveNodeBinary();
        const absoluteCommand = '"' + nodeBin + '" "' + context.hudScriptPath.replace(/\\/g, '/') + '"';
        try {
            const configDirHelperMjsSrc = join(getPackageDir(), 'scripts', 'lib', 'config-dir.mjs');
            const hudLibDir = join(HUD_DIR, 'lib');
            const configDirHelperMjsDest = join(hudLibDir, 'config-dir.mjs');
            if (!existsSync(hudLibDir)) {
                mkdirSync(hudLibDir, { recursive: true });
            }
            copyFileSync(configDirHelperMjsSrc, configDirHelperMjsDest);
        }
        catch {
            // Keep HUD installation best-effort if helper copy fails unexpectedly.
        }
        let statusLineCommand = absoluteCommand;
        if (!isWindows()) {
            try {
                const findNodeSrc = join(getPackageDir(), 'scripts', 'find-node.sh');
                const findNodeDest = join(HUD_DIR, 'find-node.sh');
                const cacheWrapperSrc = join(getPackageDir(), 'scripts', 'lib', 'hud-cache-wrapper.sh');
                const cacheWrapperDest = join(HUD_DIR, 'omc-hud-cache.sh');
                const configDirHelperSrc = join(getPackageDir(), 'scripts', 'lib', 'config-dir.sh');
                const hudLibDir = join(HUD_DIR, 'lib');
                const configDirHelperDest = join(hudLibDir, 'config-dir.sh');
                if (!existsSync(hudLibDir)) {
                    mkdirSync(hudLibDir, { recursive: true });
                }
                copyFileSync(findNodeSrc, findNodeDest);
                copyFileSync(cacheWrapperSrc, cacheWrapperDest);
                copyFileSync(configDirHelperSrc, configDirHelperDest);
                chmodSync(findNodeDest, 0o755);
                chmodSync(cacheWrapperDest, 0o755);
                chmodSync(configDirHelperDest, 0o755);
                statusLineCommand = buildStatusLineCommand(nodeBin, context.hudScriptPath, findNodeDest, cacheWrapperDest);
            }
            catch {
                statusLineCommand = buildStatusLineCommand(nodeBin, context.hudScriptPath);
            }
        }
        else {
            statusLineCommand = buildStatusLineCommand(nodeBin, context.hudScriptPath);
        }
        const needsMigration = typeof settings.statusLine === 'string'
            && isOmcStatusLine(settings.statusLine);
        if (!settings.statusLine || needsMigration) {
            settings.statusLine = {
                type: 'command',
                command: statusLineCommand
            };
            context.log(needsMigration
                ? '  Migrated statusLine from legacy string to object format'
                : '  Configured statusLine');
        }
        else if (context.options.force && isOmcStatusLine(settings.statusLine)) {
            settings.statusLine = {
                type: 'command',
                command: statusLineCommand
            };
            context.log('  Updated statusLine (--force)');
        }
        else if (context.options.force) {
            context.log('  statusLine owned by another tool, preserving (use manual edit to override)');
        }
        else {
            context.log('  statusLine already configured, skipping (use --force to override)');
        }
    }
    const mcpSync = syncUnifiedMcpRegistryTargets(settings);
    settings = mcpSync.settings;
    if (mcpSync.result.bootstrappedFromClaude) {
        context.log(`  Bootstrapped unified MCP registry: ${mcpSync.result.registryPath}`);
    }
    for (const unreadablePath of mcpSync.result.unreadablePaths) {
        context.log(`  Skipped MCP sync, unreadable JSON (left untouched): ${unreadablePath}`);
    }
    if (mcpSync.result.claudeChanged) {
        context.log(`  Synced ${mcpSync.result.serverNames.length} MCP server(s) into Claude MCP config: ${mcpSync.result.claudeConfigPath}`);
    }
    if (mcpSync.result.codexChanged) {
        context.log(`  Synced ${mcpSync.result.serverNames.length} MCP server(s) into Codex config: ${mcpSync.result.codexConfigPath}`);
    }
    return settings;
}
const STANDALONE_HOOK_TEMPLATE_FILES = [
    'keyword-detector.mjs',
    'session-start.mjs',
    'session-end.mjs',
    'pre-tool-use.mjs',
    'post-tool-use.mjs',
    'post-tool-use-failure.mjs',
    'persistent-mode.mjs',
    'code-simplifier.mjs',
    'skill-state-expansion.mjs',
];
function readStandalonePackageIdentity(packageDir) {
    let root;
    try {
        root = realpathSync(packageDir);
    }
    catch {
        throw new Error('Standalone state-lock provisioning requires a canonical package root');
    }
    const packagePath = join(root, 'package.json');
    const helperPath = join(root, 'scripts', 'lib', 'state-lock.mjs');
    try {
        if (!lstatSync(root).isDirectory() || !lstatSync(packagePath).isFile() || !lstatSync(helperPath).isFile())
            throw new Error();
        if (realpathSync(packagePath) !== packagePath)
            throw new Error();
        const helperReal = realpathSync(helperPath);
        const helperRelative = relative(root, helperReal);
        if (isAbsolute(helperRelative) || helperRelative === '..' || helperRelative.startsWith(`..${sep}`))
            throw new Error();
    }
    catch {
        throw new Error('Standalone state-lock provisioning requires a regular package root, package.json, and scripts/lib/state-lock.mjs');
    }
    let manifest;
    try {
        manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
    }
    catch {
        throw new Error('Standalone state-lock provisioning requires a valid package.json');
    }
    if (!manifest || typeof manifest !== 'object' || manifest.name !== 'oh-my-claude-sisyphus' || manifest.version !== VERSION) {
        throw new Error(`Standalone state-lock provisioning requires package oh-my-claude-sisyphus version ${VERSION}`);
    }
    return { root, name: 'oh-my-claude-sisyphus', version: VERSION, helperPath };
}
function standaloneStateLockBridge(packageDir) {
    const identity = readStandalonePackageIdentity(packageDir);
    return `import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
const PACKAGE_ROOT = ${JSON.stringify(identity.root)};
const EXPECTED_PACKAGE_NAME = ${JSON.stringify(identity.name)};
const EXPECTED_PACKAGE_VERSION = ${JSON.stringify(identity.version)};
const PACKAGE_JSON = join(PACKAGE_ROOT, 'package.json');
const HELPER_PATH = join(PACKAGE_ROOT, 'scripts', 'lib', 'state-lock.mjs');
function samePath(left, right) {
  return resolve(left) === resolve(right);
}
function validatePackageOwnedHelper() {
  if (!lstatSync(PACKAGE_ROOT).isDirectory() || !samePath(realpathSync(PACKAGE_ROOT), PACKAGE_ROOT) || !lstatSync(PACKAGE_JSON).isFile() || !lstatSync(HELPER_PATH).isFile()) throw new Error('OMC state-lock bridge package root is unavailable');
  if (!samePath(realpathSync(PACKAGE_JSON), PACKAGE_JSON)) throw new Error('OMC state-lock bridge manifest identity changed');
  const helperReal = realpathSync(HELPER_PATH);
  const helperRelative = relative(PACKAGE_ROOT, helperReal);
  if (isAbsolute(helperRelative) || helperRelative === '..' || helperRelative.startsWith('..' + sep)) throw new Error('OMC state-lock bridge helper escapes package root');
  let manifest;
  try { manifest = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')); } catch { throw new Error('OMC state-lock bridge package manifest is invalid'); }
  if (!manifest || manifest.name !== EXPECTED_PACKAGE_NAME || manifest.version !== EXPECTED_PACKAGE_VERSION) throw new Error('OMC state-lock bridge package identity mismatch');
}
validatePackageOwnedHelper();
const canonical = await import(pathToFileURL(HELPER_PATH).href);
export const processStartIdentity = canonical.processStartIdentity;
export const isStateFileLockingSupported = canonical.isStateFileLockingSupported;
export const isExclusiveStateLockingAvailable = canonical.isExclusiveStateLockingAvailable;
export const getStateFileLockDiagnostic = canonical.getStateFileLockDiagnostic;
export const getStateFileLockFailureMessage = canonical.getStateFileLockFailureMessage;
export const getStateFileLockFailureKind = canonical.getStateFileLockFailureKind;
export const acquireStateFileLockSync = canonical.acquireStateFileLockSync;
export const acquireStateFileLockAtPathSync = canonical.acquireStateFileLockAtPathSync;
export const releaseStateFileLockSync = canonical.releaseStateFileLockSync;
export const withStateFileLockSync = canonical.withStateFileLockSync;
export const withStateFileLockAtPathSync = canonical.withStateFileLockAtPathSync;
export const acquireRecoveryClaim = canonical.acquireRecoveryClaim;
export const readRecoveryClaim = canonical.readRecoveryClaim;
export const releaseRecoveryClaim = canonical.releaseRecoveryClaim;
export const sameRecoveryClaim = canonical.sameRecoveryClaim;
export const isEmergencyOwnerLive = canonical.isEmergencyOwnerLive;
`;
}
function writeStandaloneHookModule(targetPath, content) {
    mkdirSync(dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
    const fd = openSync(tempPath, 'wx', 0o755);
    let closed = false;
    try {
        writeFileSync(fd, content);
        closeSync(fd);
        closed = true;
        renameSync(tempPath, targetPath);
    }
    catch (error) {
        if (!closed)
            closeSync(fd);
        if (existsSync(tempPath))
            unlinkSync(tempPath);
        throw error;
    }
}
export function provisionStandaloneStateLockBridge(packageDir, targetPath) {
    writeStandaloneHookModule(targetPath, standaloneStateLockBridge(packageDir));
}
// The escalation helper is pinned to the package root so its detached re-escalation child can resolve dist/notifications/index.js
// without CLAUDE_PLUGIN_ROOT, which standalone hook installs do not set.
function standaloneEscalationStartBridge(packageDir) {
    const identity = readStandalonePackageIdentity(packageDir);
    const helperPath = join(identity.root, 'scripts', 'lib', 'escalation-start.mjs');
    if (!lstatSync(helperPath).isFile()) {
        throw new Error('Standalone escalation-start provisioning requires scripts/lib/escalation-start.mjs');
    }
    return `import { pathToFileURL } from 'node:url';
const canonical = await import(pathToFileURL(${JSON.stringify(helperPath)}).href);
export const escalationStartContext = canonical.escalationStartContext;
`;
}
export function provisionStandaloneEscalationStartBridge(packageDir, targetPath) {
    writeStandaloneHookModule(targetPath, standaloneEscalationStartBridge(packageDir));
}
function ensureStandaloneHookScripts(log) {
    const packageDir = getPackageDir();
    const templatesDir = join(packageDir, 'templates', 'hooks');
    const hooksLibDir = join(HOOKS_DIR, 'lib');
    if (!existsSync(HOOKS_DIR)) {
        mkdirSync(HOOKS_DIR, { recursive: true });
    }
    if (!existsSync(hooksLibDir)) {
        mkdirSync(hooksLibDir, { recursive: true });
    }
    const stateLockDest = join(hooksLibDir, 'state-lock.mjs');
    provisionStandaloneStateLockBridge(packageDir, stateLockDest);
    if (!isWindows())
        chmodSync(stateLockDest, 0o755);
    const escalationStartDest = join(hooksLibDir, 'escalation-start.mjs');
    provisionStandaloneEscalationStartBridge(packageDir, escalationStartDest);
    if (!isWindows())
        chmodSync(escalationStartDest, 0o755);
    // Hook entrypoints import ./lib/*.mjs at module load time. Reconcile the
    // helper payload before replacing entrypoints so an interrupted update cannot
    // leave fresh hooks pointing at a stale or partial hooks/lib directory.
    for (const filename of STANDALONE_HOOK_LIB_FILES) {
        const sourcePath = join(packageDir, 'scripts', 'lib', filename);
        const targetPath = join(hooksLibDir, filename);
        // The plugin setup hook links stdin.mjs into a versioned plugin cache that
        // later disappears; copying through that link fails or mutates the cache.
        if (lstatSync(targetPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
            unlinkSync(targetPath);
        }
        copyFileSync(sourcePath, targetPath);
        if (!isWindows()) {
            chmodSync(targetPath, 0o755);
        }
    }
    if (!isWindows()) {
        const findNodeSrc = join(packageDir, 'scripts', 'find-node.sh');
        const findNodeDest = join(HOOKS_DIR, 'find-node.sh');
        const configDirHelperSrc = join(packageDir, 'scripts', 'lib', 'config-dir.sh');
        const configDirHelperDest = join(hooksLibDir, 'config-dir.sh');
        copyFileSync(findNodeSrc, findNodeDest);
        copyFileSync(configDirHelperSrc, configDirHelperDest);
        chmodSync(findNodeDest, 0o755);
        chmodSync(configDirHelperDest, 0o755);
    }
    for (const filename of STANDALONE_HOOK_TEMPLATE_FILES) {
        const sourcePath = join(templatesDir, filename);
        const targetPath = join(HOOKS_DIR, filename);
        copyFileSync(sourcePath, targetPath);
        if (!isWindows()) {
            chmodSync(targetPath, 0o755);
        }
    }
    log('  Installed standalone hook scripts');
    // A standalone directory has no hooks.json, so its baseline names the files the installer just copied (read back by
    // `omc hook-integrity verify --root`). Nothing is created unless OMC_HOOK_INTEGRITY is warn or enforce. A baseline left by an
    // earlier opt-in install is refreshed on every install: otherwise it still names the old bytes and verify reports Tampered.
    // A failed store (an unwritable state directory) only skips the baseline: the hooks are already in place and the switch stays opt-in.
    const integrityMode = hookIntegrityMode();
    if (integrityMode || readBaseline(integrityStateDir(), HOOKS_DIR) !== null) {
        try {
            storeBaseline(HOOKS_DIR, integrityStateDir(), [
                ...STANDALONE_HOOK_TEMPLATE_FILES,
                ...STANDALONE_HOOK_LIB_FILES.map((filename) => `lib/${filename}`),
                'find-node.sh',
                'lib/config-dir.sh',
                'lib/state-lock.mjs',
                'lib/escalation-start.mjs',
            ], VERSION);
            log(integrityMode ? '  Stored standalone hook integrity baseline' : '  Refreshed standalone hook integrity baseline');
        }
        catch (error) {
            log(`  Standalone hook integrity baseline not stored: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
export function mergeHookGroups(eventType, existingGroups, newOmcGroups, options, log, result) {
    const nonOmcGroups = existingGroups.filter(group => group.hooks.some(h => h.type === 'command' && !isOmcHook(h.command)));
    const hasNonOmcHook = nonOmcGroups.length > 0;
    const nonOmcCommand = hasNonOmcHook
        ? nonOmcGroups[0].hooks.find(h => h.type === 'command' && !isOmcHook(h.command))?.command ?? ''
        : '';
    if (options.forceHooks && !options.allowPluginHookRefresh) {
        if (hasNonOmcHook) {
            log(`  Warning: Overwriting non-OMC ${eventType} hook with --force-hooks: ${nonOmcCommand}`);
            result.hookConflicts.push({ eventType, existingCommand: nonOmcCommand });
        }
        log(`  Updated ${eventType} hook (--force-hooks)`);
        return newOmcGroups;
    }
    if (options.force) {
        if (hasNonOmcHook) {
            log(`  Merged ${eventType} hooks (updated OMC hooks, preserved non-OMC hook: ${nonOmcCommand})`);
            result.hookConflicts.push({ eventType, existingCommand: nonOmcCommand });
        }
        else {
            log(`  Updated ${eventType} hook (--force)`);
        }
        // Keep every non-OMC entry (http, prompt and agent hooks included) and drop
        // only the OMC entries, so a mixed group is not duplicated by newOmcGroups.
        const preservedGroups = existingGroups.flatMap((group) => {
            const userHooks = group.hooks.filter(h => h.type !== 'command' || !isOmcHook(h.command));
            if (userHooks.length === group.hooks.length)
                return [group];
            return userHooks.length > 0 ? [{ ...group, hooks: userHooks }] : [];
        });
        return [...preservedGroups, ...newOmcGroups];
    }
    // Nothing is registered for this event yet, so this is a first-time install
    // rather than an "already configured" state. Without this branch the empty
    // array that was passed in is returned unchanged, which writes an empty hook
    // list into settings.json while the log claims the event was already set up.
    if (existingGroups.length === 0) {
        log(`  Installed ${eventType} hook`);
        return newOmcGroups;
    }
    if (hasNonOmcHook) {
        log(`  Warning: ${eventType} hook has non-OMC hook. Skipping. Use --force-hooks to override.`);
        result.hookConflicts.push({ eventType, existingCommand: nonOmcCommand });
    }
    else {
        log(`  ${eventType} hook already configured, skipping`);
    }
    return existingGroups;
}
function readActiveAgentWitnesses(agentsDir) {
    let entries;
    try {
        entries = readdirSync(agentsDir, { withFileTypes: true });
    }
    catch {
        return null;
    }
    const witnesses = new Map();
    for (const entry of entries) {
        if (!isSafeAgentFilename(entry.name))
            continue;
        if (!entry.isFile())
            return null;
        const witness = readRegularAgentFile(join(agentsDir, entry.name));
        if (!witness || witness.content.length === 0)
            return null;
        witnesses.set(entry.name, witness.content);
    }
    return witnesses.size > 0 ? witnesses : null;
}
function equalAgentWitnesses(left, right) {
    return left.size === right.size
        && [...left].every(([filename, content]) => right.get(filename)?.equals(content));
}
function getActiveAgentFiles() {
    const pluginRootResolution = resolveInstalledOmcPluginRoots();
    if (pluginRootResolution.mode === 'unknown' || !pluginRootResolution.cleanupAllowed)
        return null;
    const roots = pluginRootResolution.mode === 'legacy'
        ? [getPackageDir()]
        : pluginRootResolution.roots;
    let activeWitnesses = null;
    for (const root of roots) {
        if (pluginRootResolution.mode === 'plugin' && !hasCompletePluginPayload(root))
            return null;
        const witnesses = readActiveAgentWitnesses(join(root, 'agents'));
        if (!witnesses || (activeWitnesses && !equalAgentWitnesses(activeWitnesses, witnesses)))
            return null;
        activeWitnesses = witnesses;
    }
    return activeWitnesses ? new Set(activeWitnesses.keys()) : null;
}
function listAgentDirectoryEntries(agentsDir) {
    try {
        return readdirSync(agentsDir, { withFileTypes: true });
    }
    catch {
        return null;
    }
}
/**
 * Remove stale OMC agents only when their exact raw bytes match the bounded,
 * release-authenticated historical inventory and their basename is absent from
 * both the resolved active payload and the current package. All uncertain ownership
 * and filesystem states preserve.
 */
export function cleanupStaleAgents(log) {
    const agentsDir = currentAgentsDir();
    if (!existsSync(agentsDir))
        return [];
    const activeAgentFiles = getActiveAgentFiles();
    if (!activeAgentFiles)
        return [];
    const currentPackageAgentWitnesses = readActiveAgentWitnesses(join(getPackageDir(), 'agents'));
    if (!currentPackageAgentWitnesses)
        return [];
    const currentPackageAgentFiles = new Set(currentPackageAgentWitnesses.keys());
    const agentEntries = listAgentDirectoryEntries(agentsDir);
    if (!agentEntries)
        return [];
    const removed = [];
    for (const entry of agentEntries) {
        const file = entry.name;
        if (!entry.isFile() || file === 'AGENTS.md' || !isSafeAgentFilename(file) || activeAgentFiles.has(file) || currentPackageAgentFiles.has(file))
            continue;
        const filepath = join(agentsDir, file);
        const candidate = readRegularAgentFile(filepath);
        if (!candidate || !hasAuthenticatedHistoricalAgentBytes(file, candidate.content))
            continue;
        try {
            if (!hasUnchangedRegularAgentFile(filepath, candidate))
                continue;
            unlinkSync(filepath);
            removed.push(file);
            log(`  Removed stale agent: ${file}`);
        }
        catch {
            // Preserve candidates when they cannot be revalidated or removed.
        }
    }
    return removed;
}
/**
 * Remove standalone plugin duplicates only when an active payload still exposes
 * the basename and the standalone file exactly matches authenticated history.
 */
export function prunePluginDuplicateAgents(log) {
    const agentsDir = currentAgentsDir();
    if (!existsSync(agentsDir))
        return [];
    const activeAgentFiles = getActiveAgentFiles();
    if (!activeAgentFiles)
        return [];
    const agentEntries = listAgentDirectoryEntries(agentsDir);
    if (!agentEntries)
        return [];
    const removed = [];
    for (const entry of agentEntries) {
        const file = entry.name;
        if (!entry.isFile() || file === 'AGENTS.md' || !isSafeAgentFilename(file) || !activeAgentFiles.has(file))
            continue;
        const filepath = join(agentsDir, file);
        const candidate = readRegularAgentFile(filepath);
        if (!candidate || !hasAuthenticatedHistoricalAgentBytes(file, candidate.content))
            continue;
        try {
            if (!hasUnchangedRegularAgentFile(filepath, candidate))
                continue;
            unlinkSync(filepath);
            removed.push(file);
            log(`  Pruned plugin-duplicate agent: ${file}`);
        }
        catch {
            // Preserve candidates when they cannot be revalidated or removed.
        }
    }
    return removed;
}
/**
 * Remove stale OMC-created skill directories from the config skills directory.
 *
 * Similar to cleanupStaleAgents but for skill directories. Removes directories
 * that contain a SKILL.md with OMC frontmatter but are no longer shipped by
 * the current package version. User-created skills are preserved.
 */
export function cleanupStaleSkills(log, options) {
    const skillsDir = currentSkillsDir();
    if (!existsSync(skillsDir))
        return [];
    const packageSkillsDir = join(getPackageDir(), 'skills');
    const currentSkillNames = new Set();
    // The keep-set must contain only the directory names the *current* install
    // mode actually writes. Holding both the raw and `omc-`prefixed variants
    // stranded the pre-rename copy whenever a skill collided with a Claude Code
    // native command (e.g. `plan` -> `omc-plan`), leaving both installed.
    const usesSafeNames = options?.safeStandaloneNames === true;
    if (existsSync(packageSkillsDir)) {
        for (const entry of readdirSync(packageSkillsDir, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (!usesSafeNames) {
                    currentSkillNames.add(entry.name);
                    continue;
                }
                const skillMdPath = join(packageSkillsDir, entry.name, 'SKILL.md');
                let rawName = entry.name;
                if (existsSync(skillMdPath)) {
                    const content = readFileSync(skillMdPath, 'utf-8');
                    const { metadata } = parseFrontmatter(content);
                    if (typeof metadata.name === 'string' && metadata.name.trim().length > 0) {
                        rawName = metadata.name;
                    }
                }
                currentSkillNames.add(toSafeStandaloneSkillName(rawName));
            }
        }
    }
    const removed = [];
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        if (currentSkillNames.has(entry.name))
            continue;
        if (entry.name === 'omc-learned')
            continue;
        const skillDir = join(skillsDir, entry.name);
        const skillMdPath = join(skillDir, 'SKILL.md');
        if (!existsSync(skillMdPath))
            continue;
        if (!isOmcManagedSkillDir(skillDir))
            continue;
        try {
            rmSync(skillDir, { recursive: true, force: true });
            removed.push(entry.name);
            log(`  Removed stale skill: ${entry.name}/`);
        }
        catch {
            // Skip directories that can't be removed
        }
    }
    return removed;
}
/**
 * Remove standalone skill directories that duplicate plugin-provided skills.
 *
 * When the plugin is the canonical skill source, standalone copies in
 * ~/.claude/skills/ from a prior `omc setup` cause every command to appear
 * twice (#2252). This function removes standalone copies whose SKILL.md
 * content-hashes match any installed plugin version, preserving user-authored
 * skills that happen to share a name.
 */
export function prunePluginDuplicateSkills(log) {
    const skillsDir = currentSkillsDir();
    if (!existsSync(skillsDir))
        return [];
    const packageSkillsDir = join(getPackageDir(), 'skills');
    if (!existsSync(packageSkillsDir))
        return [];
    // Build set of plugin-provided skill names (both dir name and safe standalone name)
    const pluginSkillNames = new Set();
    // Build map of skill name → content hash from the package for safety comparison
    const pluginSkillHashes = new Map();
    for (const entry of readdirSync(packageSkillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        pluginSkillNames.add(entry.name);
        const skillMdPath = join(packageSkillsDir, entry.name, 'SKILL.md');
        if (existsSync(skillMdPath)) {
            const content = readFileSync(skillMdPath, 'utf-8');
            const { metadata } = parseFrontmatter(content);
            let safeStandaloneName = null;
            if (typeof metadata.name === 'string' && metadata.name.trim().length > 0) {
                safeStandaloneName = toSafeStandaloneSkillName(metadata.name);
                pluginSkillNames.add(safeStandaloneName);
            }
            // Store a simple content hash for safety comparison
            pluginSkillHashes.set(entry.name, content.trim());
            if (safeStandaloneName !== null) {
                pluginSkillHashes.set(safeStandaloneName, content.trim());
            }
        }
    }
    const removed = [];
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        if (entry.name === 'omc-learned' || entry.name === '.omc-trash')
            continue;
        // Only prune skills whose name matches a plugin-provided skill
        if (!pluginSkillNames.has(entry.name))
            continue;
        const skillMdPath = join(skillsDir, entry.name, 'SKILL.md');
        if (!existsSync(skillMdPath))
            continue;
        try {
            const standaloneContent = readFileSync(skillMdPath, 'utf-8').trim();
            // Safety check: only remove if the standalone content exactly matches the
            // plugin's copy, OR the directory is explicitly marked as OMC-owned via the
            // .omc-managed marker file. Frontmatter structure alone is not a reliable
            // ownership signal — user skills routinely use the same ---/name: format.
            const pluginContent = pluginSkillHashes.get(entry.name);
            const skillDir = join(skillsDir, entry.name);
            if (pluginContent === standaloneContent || isOmcManagedSkillDir(skillDir)) {
                rmSync(skillDir, { recursive: true, force: true });
                removed.push(entry.name);
                log(`  Pruned plugin-duplicate skill: ${entry.name}/`);
            }
        }
        catch {
            // Skip directories that can't be read
        }
    }
    return removed;
}
function directoryHasMarkdownFiles(directory) {
    if (!existsSync(directory)) {
        return false;
    }
    try {
        return readdirSync(directory, { withFileTypes: true }).some(entry => entry.isFile() && entry.name.endsWith('.md'));
    }
    catch {
        return false;
    }
}
function isRegularFile(path) {
    try {
        return statSync(path).isFile();
    }
    catch {
        return false;
    }
}
function directoryHasSkillDefinitions(directory) {
    if (!existsSync(directory)) {
        return false;
    }
    try {
        return readdirSync(directory, { withFileTypes: true }).some(entry => entry.isDirectory() && existsSync(join(directory, entry.name, 'SKILL.md')));
    }
    catch {
        return false;
    }
}
const OMC_PLUGIN_IDS = new Set(['oh-my-claudecode', 'oh-my-claudecode@omc', 'oh-my-claudecode@oh-my-claudecode']);
const OMC_PLUGIN_MANIFEST_NAME = 'oh-my-claudecode';
function isOfficialOmcPluginId(pluginId) {
    return OMC_PLUGIN_IDS.has(pluginId.toLowerCase());
}
function isOmcPluginLookalike(pluginId) {
    return pluginId.toLowerCase().includes(OMC_PLUGIN_MANIFEST_NAME);
}
function resolveInstalledOmcPluginRoots() {
    // --plugin-dir is the lifecycle source of truth. Claude's hook context is
    // equivalent when it is the only explicit root. An explicit root is never
    // supplemented by registry candidates: validation failure must preserve.
    const omcPluginRoot = process.env[OMC_PLUGIN_ROOT_ENV]?.trim();
    const claudePluginRoot = process.env.CLAUDE_PLUGIN_ROOT?.trim();
    if (omcPluginRoot && claudePluginRoot && resolve(omcPluginRoot) !== resolve(claudePluginRoot)) {
        return { mode: 'unknown', roots: [], cleanupAllowed: false };
    }
    const explicitRoot = omcPluginRoot || claudePluginRoot;
    if (explicitRoot) {
        return { mode: 'plugin', roots: [explicitRoot], cleanupAllowed: true };
    }
    const installedPluginsPath = join(CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json');
    if (!existsSync(installedPluginsPath)) {
        return { mode: 'legacy', roots: [], cleanupAllowed: true };
    }
    try {
        const raw = JSON.parse(readFileSync(installedPluginsPath, 'utf-8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { mode: 'unknown', roots: [], cleanupAllowed: false };
        }
        const registry = raw;
        const plugins = registry.plugins ?? raw;
        if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) {
            return { mode: 'unknown', roots: [], cleanupAllowed: false };
        }
        const pluginRoots = new Set();
        let ambiguous = false;
        for (const [pluginId, entries] of Object.entries(plugins)) {
            const official = isOfficialOmcPluginId(pluginId);
            if (!Array.isArray(entries) || entries.length === 0) {
                ambiguous = true;
                continue;
            }
            if (!official) {
                if (isOmcPluginLookalike(pluginId))
                    ambiguous = true;
                continue;
            }
            for (const entry of entries) {
                if (!entry || typeof entry !== 'object' || typeof entry.installPath !== 'string') {
                    ambiguous = true;
                    continue;
                }
                const installPath = entry.installPath.trim();
                if (!installPath) {
                    ambiguous = true;
                    continue;
                }
                pluginRoots.add(installPath);
            }
        }
        if (pluginRoots.size === 0) {
            return ambiguous
                ? { mode: 'unknown', roots: [], cleanupAllowed: false }
                : { mode: 'legacy', roots: [], cleanupAllowed: true };
        }
        return { mode: 'plugin', roots: [...pluginRoots], cleanupAllowed: !ambiguous };
    }
    catch {
        return { mode: 'unknown', roots: [], cleanupAllowed: false };
    }
}
export function getInstalledOmcPluginRoots() {
    const resolution = resolveInstalledOmcPluginRoots();
    return resolution.mode === 'plugin' ? resolution.roots : [];
}
const PLUGIN_SYNC_PAYLOAD = [
    'dist',
    'bridge',
    'bin',
    'hooks',
    'scripts',
    'skills',
    'agents',
    'commands',
    'templates',
    'docs',
    '.claude-plugin',
    '.mcp.json',
    'README.md',
    'LICENSE',
    // The ported skill scripts are Apache-2.0 files, so their notice and the license text travel with them.
    'NOTICE-qwen-code.md',
    'LICENSES',
    'package.json',
];
const REQUIRED_PLUGIN_PAYLOAD_FILES = [
    '.claude-plugin/plugin.json',
    'package.json',
    'dist/hooks/skill-bridge.cjs',
    'bridge/claude-md-coordinator.cjs',
    'bridge/cli.cjs',
    'hooks/hooks.json',
];
function readPluginManifest(root) {
    const manifestPath = join(root, '.claude-plugin', 'plugin.json');
    if (!existsSync(manifestPath)) {
        return { manifest: null, errors: [] };
    }
    try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { manifest: null, errors: ['Invalid plugin manifest: .claude-plugin/plugin.json must be a JSON object'] };
        }
        return { manifest: parsed, errors: [] };
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { manifest: null, errors: [`Invalid plugin manifest: .claude-plugin/plugin.json: ${message}`] };
    }
}
function normalizePluginRelPath(value) {
    return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}
function isSafePluginRelPath(value) {
    const normalized = normalizePluginRelPath(value);
    return normalized.length > 0
        && !isAbsolute(value)
        && !/^[A-Za-z]:[\\/]/.test(value)
        && !normalized.split('/').includes('..');
}
function validatePluginManifestSchema(root, manifest) {
    const errors = [];
    if (!manifest) {
        return errors;
    }
    if (manifest.name !== OMC_PLUGIN_MANIFEST_NAME) {
        errors.push(`Invalid plugin manifest: .claude-plugin/plugin.json name must be ${OMC_PLUGIN_MANIFEST_NAME}`);
    }
    if (typeof manifest.commands !== 'string' || manifest.commands.trim().length === 0) {
        errors.push('Invalid plugin manifest: .claude-plugin/plugin.json commands must be a non-empty relative path');
    }
    else if (!isSafePluginRelPath(manifest.commands)) {
        errors.push('Invalid plugin manifest: .claude-plugin/plugin.json commands must stay inside the plugin root');
    }
    else if (!directoryHasMarkdownFiles(join(root, normalizePluginRelPath(manifest.commands)))) {
        errors.push(`Missing declared plugin command markdown files in ${normalizePluginRelPath(manifest.commands)}/`);
    }
    if (manifest.skills !== undefined && (!Array.isArray(manifest.skills) || manifest.skills.length === 0)) {
        errors.push('Invalid plugin manifest: .claude-plugin/plugin.json skills must be a non-empty array');
    }
    return errors;
}
function validateDeclaredPluginSkills(root, manifest) {
    const errors = [];
    const declaredSkills = manifest?.skills;
    if (!Array.isArray(declaredSkills)) {
        return errors;
    }
    for (const declaredSkill of declaredSkills) {
        if (typeof declaredSkill !== 'string' || declaredSkill.trim().length === 0) {
            errors.push('Invalid plugin skill declaration in .claude-plugin/plugin.json');
            continue;
        }
        if (!isSafePluginRelPath(declaredSkill)) {
            errors.push(`Invalid plugin skill declaration outside plugin root: ${declaredSkill}`);
            continue;
        }
        const relPath = normalizePluginRelPath(declaredSkill);
        const skillPath = relPath.endsWith('/SKILL.md') ? relPath : `${relPath}/SKILL.md`;
        if (!isRegularFile(join(root, skillPath))) {
            errors.push(`Missing declared plugin skill file: ${skillPath}`);
        }
    }
    return errors;
}
function validatePluginSyncPayload(root) {
    const errors = [];
    for (const relPath of REQUIRED_PLUGIN_PAYLOAD_FILES) {
        if (!isRegularFile(join(root, relPath))) {
            errors.push(`Missing required plugin payload file: ${relPath}`);
        }
    }
    if (!directoryHasMarkdownFiles(join(root, 'commands'))) {
        errors.push('Missing required plugin command markdown files in commands/');
    }
    if (!directoryHasSkillDefinitions(join(root, 'skills'))) {
        errors.push('Missing required plugin skill definitions in skills/');
    }
    const manifestResult = readPluginManifest(root);
    errors.push(...manifestResult.errors);
    errors.push(...validatePluginManifestSchema(root, manifestResult.manifest));
    errors.push(...validateDeclaredPluginSkills(root, manifestResult.manifest));
    return errors;
}
export function validatePluginCachePayload(root) {
    const errors = validatePluginSyncPayload(root);
    return { valid: errors.length === 0, errors };
}
function hasCompletePluginPayload(root) {
    return validatePluginSyncPayload(root).length === 0;
}
function collectPluginHookManifestSnapshot() {
    const resolution = resolveInstalledOmcPluginRoots();
    if (resolution.mode !== 'plugin' || !resolution.cleanupAllowed) {
        return {
            valid: false,
            commandsByEvent: new Map(),
            diagnostics: [`plugin root resolution is ${resolution.mode} (cleanupAllowed=${resolution.cleanupAllowed}, roots=${resolution.mode === 'plugin' ? resolution.roots.join(',') : 'none'})`],
        };
    }
    const snapshots = [];
    for (const root of resolution.roots) {
        if (!hasCompletePluginPayload(root)) {
            return {
                valid: false,
                commandsByEvent: new Map(),
                diagnostics: [`${root}: incomplete plugin payload`],
            };
        }
        let raw;
        try {
            raw = JSON.parse(readFileSync(join(root, 'hooks', 'hooks.json'), 'utf-8'));
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                valid: false,
                commandsByEvent: new Map(),
                diagnostics: [`${root}: invalid hooks/hooks.json: ${message}`],
            };
        }
        if (!isObjectRecord(raw) || !isObjectRecord(raw.hooks)) {
            return {
                valid: false,
                commandsByEvent: new Map(),
                diagnostics: [`${root}: hooks/hooks.json must contain a hooks object`],
            };
        }
        const commandsByEvent = new Map();
        for (const [eventType, groups] of Object.entries(raw.hooks)) {
            if (!Array.isArray(groups)) {
                return {
                    valid: false,
                    commandsByEvent: new Map(),
                    diagnostics: [`${root}: hooks.${eventType} must be an array`],
                };
            }
            const commands = new Set();
            for (const group of groups) {
                if (!isObjectRecord(group) || !Array.isArray(group.hooks)) {
                    return {
                        valid: false,
                        commandsByEvent: new Map(),
                        diagnostics: [`${root}: hooks.${eventType} contains an invalid hook group`],
                    };
                }
                for (const entry of group.hooks) {
                    if (!isObjectRecord(entry)) {
                        return {
                            valid: false,
                            commandsByEvent: new Map(),
                            diagnostics: [`${root}: hooks.${eventType} contains an invalid hook entry`],
                        };
                    }
                    if (entry.type !== 'command')
                        continue;
                    if (typeof entry.command !== 'string') {
                        return {
                            valid: false,
                            commandsByEvent: new Map(),
                            diagnostics: [`${root}: hooks.${eventType} contains a command hook without a string command`],
                        };
                    }
                    commands.add(installedHookIdentity(entry));
                }
            }
            if (commands.size > 0)
                commandsByEvent.set(eventType, commands);
        }
        snapshots.push(commandsByEvent);
    }
    const normalizeSnapshot = (snapshot) => JSON.stringify([...snapshot.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([eventType, commands]) => [eventType, [...commands].sort()]));
    const expected = snapshots[0];
    if (!expected) {
        return { valid: false, commandsByEvent: new Map(), diagnostics: ['no plugin roots resolved'] };
    }
    const expectedNormalized = normalizeSnapshot(expected);
    if (snapshots.some(snapshot => normalizeSnapshot(snapshot) !== expectedNormalized)) {
        return {
            valid: false,
            commandsByEvent: new Map(),
            diagnostics: [`installed plugin hook manifests disagree: ${resolution.roots.join(', ')}`],
        };
    }
    return { valid: true, commandsByEvent: expected, diagnostics: [] };
}
function countPluginSyncPayloadEntries(root) {
    let score = 0;
    for (const entry of PLUGIN_SYNC_PAYLOAD) {
        if (existsSync(join(root, entry))) {
            score += 1;
        }
    }
    return score;
}
function getKnownMarketplaceInstallRoots() {
    const knownMarketplacesPath = join(CLAUDE_CONFIG_DIR, 'plugins', 'known_marketplaces.json');
    if (!existsSync(knownMarketplacesPath)) {
        return [];
    }
    try {
        const raw = JSON.parse(readFileSync(knownMarketplacesPath, 'utf-8'));
        const roots = new Set();
        for (const [marketplaceId, entry] of Object.entries(raw)) {
            const isOmcMarketplace = marketplaceId.toLowerCase().includes('omc')
                || marketplaceId.toLowerCase().includes('oh-my-claudecode');
            if (!isOmcMarketplace) {
                continue;
            }
            if (typeof entry?.installLocation === 'string' && entry.installLocation.trim().length > 0) {
                roots.add(entry.installLocation.trim());
            }
            if (typeof entry?.source?.path === 'string' && entry.source.path.trim().length > 0) {
                roots.add(entry.source.path.trim());
            }
        }
        return Array.from(roots);
    }
    catch {
        return [];
    }
}
function getGlobalInstalledPackageRoot() {
    try {
        const npmRoot = String(execSync('npm root -g', {
            encoding: 'utf-8',
            stdio: 'pipe',
            timeout: 10000,
            ...(process.platform === 'win32' ? { windowsHide: true } : {}),
        }) ?? '').trim();
        if (!npmRoot) {
            return null;
        }
        const globalPackageRoot = join(npmRoot, 'oh-my-claude-sisyphus');
        return existsSync(globalPackageRoot) ? globalPackageRoot : null;
    }
    catch {
        return null;
    }
}
function isCacheInstalledPluginRoot(root) {
    const normalizedRoot = normalizePath(root);
    const cacheBase = normalizePath(join(CLAUDE_CONFIG_DIR, 'plugins', 'cache'));
    if (!(normalizedRoot === cacheBase || normalizedRoot.startsWith(`${cacheBase}/`))) {
        return false;
    }
    const canonicalRoot = canonicalizeExistingPath(root);
    const canonicalCacheBase = canonicalizeExistingPath(cacheBase);
    return canonicalRoot === canonicalCacheBase || canonicalRoot.startsWith(`${canonicalCacheBase}/`);
}
function resolveBestPluginSyncSource(targetRoots) {
    const excludedRoots = new Set(targetRoots.map(normalizePath));
    const excludedCanonicalRoots = new Set(targetRoots.map(canonicalizeExistingPath));
    const seen = new Set();
    const globalPackageRoot = getGlobalInstalledPackageRoot();
    const candidates = [
        ...getKnownMarketplaceInstallRoots(),
        ...(globalPackageRoot ? [globalPackageRoot] : []),
        getRuntimePackageRoot(),
    ];
    let bestRoot = null;
    const errors = [];
    let bestScore = -1;
    let bestOrder = Number.POSITIVE_INFINITY;
    for (const [order, candidate] of candidates.entries()) {
        const normalizedCandidate = normalizePath(candidate);
        if (seen.has(normalizedCandidate) || excludedRoots.has(normalizedCandidate) || !existsSync(candidate)) {
            continue;
        }
        const canonicalCandidate = canonicalizeExistingPath(candidate);
        if (seen.has(canonicalCandidate) || excludedCanonicalRoots.has(canonicalCandidate)) {
            continue;
        }
        seen.add(normalizedCandidate);
        seen.add(canonicalCandidate);
        const sourceValidationErrors = validatePluginSyncPayload(candidate);
        if (sourceValidationErrors.length > 0) {
            errors.push(...sourceValidationErrors.map(error => `${candidate}: ${error}`));
            continue;
        }
        const score = countPluginSyncPayloadEntries(candidate);
        if (score === 0) {
            continue;
        }
        if (score > bestScore || (score === bestScore && order < bestOrder)) {
            bestRoot = candidate;
            bestScore = score;
            bestOrder = order;
        }
    }
    return { sourceRoot: bestRoot, errors: bestRoot ? [] : errors };
}
function extractFrontmatterBlock(content) {
    const match = stripLeadingUtf8Bom(content).match(/^---\r?\n([\s\S]*?)\r?\n---/);
    return match?.[1] ?? null;
}
function getFrontmatterStringValue(metadata, key) {
    const value = metadata[key];
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
function normalizeCompactSkillDescription(description) {
    const normalized = description.replace(/\s+/g, ' ').trim();
    if (normalized.length <= 240) {
        return normalized;
    }
    return `${normalized.slice(0, 237).trimEnd()}...`;
}
function upsertYamlStringField(frontmatter, key, value) {
    const escaped = JSON.stringify(value);
    const line = `${key}: ${escaped}`;
    // The pattern also consumes indented continuation lines (block scalars such as
    // `description: >`) and the blank lines between them, and the replacer function
    // keeps `$&`-style sequences literal.
    const pattern = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:.*(?:\\r?\\n(?:[ \\t]*\\r?\\n)*[ \\t]+.*)*$`, 'm');
    if (pattern.test(frontmatter)) {
        return frontmatter.replace(pattern, () => line);
    }
    return `${frontmatter.trimEnd()}\n${line}`;
}
function renderCompactPluginSkillShim(skillDirName, content, selector) {
    const parsed = parseFrontmatter(content);
    let frontmatter = extractFrontmatterBlock(content) ?? `name: ${skillDirName}`;
    const rawDescription = getFrontmatterStringValue(parsed.metadata, 'short_description')
        ?? getFrontmatterStringValue(parsed.metadata, 'description')
        ?? `Invoke the ${skillDirName} OMC skill.`;
    const description = normalizeCompactSkillDescription(rawDescription);
    const fullBodyRelPath = `../../${PLUGIN_FULL_SKILL_BODIES_DIR}/${skillDirName}/SKILL.md`;
    frontmatter = upsertYamlStringField(frontmatter, 'description', description);
    frontmatter = upsertYamlStringField(frontmatter, 'omc-full-body', fullBodyRelPath);
    // The shim names the session id only when the skill uses the placeholder. Claude Code fills it in for the loaded skill; the full
    // body, read as a file, keeps the placeholder as it is.
    const placeholder = '${CLAUDE_SESSION_ID}';
    const sessionLine = content.includes(placeholder) ? `Current session id: ${placeholder}\n` : '';
    const selectorBlock = selector ? `\n${selector}\n` : '';
    return `---\n${frontmatter.trim()}\n---\n\n${PLUGIN_COMPACT_SKILL_SHIM_MARKER}\nRead and follow the full skill body at \`${'${CLAUDE_PLUGIN_ROOT:-${OMC_PLUGIN_ROOT}}'}/${PLUGIN_FULL_SKILL_BODIES_DIR}/${skillDirName}/SKILL.md\`.\nPlugin root: parent of \`skills/\` and \`${PLUGIN_FULL_SKILL_BODIES_DIR}/\`; not \`skills/${skillDirName}/\`.\n${sessionLine}${selectorBlock}`;
}
/** Keep the shared bounded selector only for catalog-owning skills. */
function renderCompactPlaybookSelector(catalog, skillDirName) {
    if (!catalog)
        return '';
    const owner = skillDirName.trim().toLowerCase().replace(/^omc-(plan|review)$/, '$1');
    return renderPlaybookSelector(owner, catalog);
}
/** Manual-only skills (`disable-model-invocation: true`) are not listed to the model, so their shim costs no model context. */
function isModelInvocableSkill(content) {
    return parseFrontmatter(content).metadata['disable-model-invocation'] !== 'true';
}
/**
 * `totalBytes` counts every compacted shim; `contextBytes` counts only the shims
 * of model-invocable skills, which are the ones that enter model context.
 */
export function compactPluginSkillPayload(targetRoot) {
    const skillsDir = join(targetRoot, 'skills');
    const fullBodiesDir = join(targetRoot, PLUGIN_FULL_SKILL_BODIES_DIR);
    const errors = [];
    let compacted = 0;
    let totalBytes = 0;
    let contextBytes = 0;
    if (!existsSync(skillsDir)) {
        return { compacted, totalBytes, contextBytes, errors };
    }
    try {
        mkdirSync(fullBodiesDir, { recursive: true });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { compacted, totalBytes, contextBytes, errors: [`Failed to create ${fullBodiesDir}: ${message}`] };
    }
    const skillEntries = (() => {
        try {
            return readdirSync(skillsDir, { withFileTypes: true });
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            errors.push(`Failed to read plugin skills from ${skillsDir}: ${message}`);
            return null;
        }
    })();
    if (!skillEntries) {
        return { compacted, totalBytes, contextBytes, errors };
    }
    // Validate an existing catalog once, before rewriting any skills. Payloads
    // without a catalog still receive compact shims without selectors.
    let catalog;
    const catalogPath = join(skillsDir, 'map', 'playbooks', 'index.json');
    if (existsSync(catalogPath)) {
        try {
            catalog = loadPlaybookCatalog(skillsDir);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { compacted, totalBytes, contextBytes, errors: [`Failed to read the bundled playbook catalog at ${catalogPath}: ${message}`] };
        }
    }
    for (const entry of skillEntries) {
        if (!entry.isDirectory())
            continue;
        const skillDir = join(skillsDir, entry.name);
        const skillPath = join(skillDir, 'SKILL.md');
        if (!existsSync(skillPath))
            continue;
        try {
            const content = readFileSync(skillPath, 'utf-8');
            // An already compacted skill keeps its archived full body; archiving the shim would overwrite it.
            let shim = content;
            if (!content.includes(PLUGIN_COMPACT_SKILL_SHIM_MARKER)) {
                const archivedSkillDir = join(fullBodiesDir, entry.name);
                rmSync(archivedSkillDir, { recursive: true, force: true });
                cpSync(skillDir, archivedSkillDir, { recursive: true, force: true });
                shim = renderCompactPluginSkillShim(entry.name, content, renderCompactPlaybookSelector(catalog, entry.name));
                writeFileSync(skillPath, shim);
            }
            const shimBytes = Buffer.byteLength(shim, 'utf-8');
            totalBytes += shimBytes;
            if (isModelInvocableSkill(content))
                contextBytes += shimBytes;
            compacted += 1;
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            errors.push(`Failed to compact plugin skill ${entry.name}: ${message}`);
        }
    }
    return { compacted, totalBytes, contextBytes, errors };
}
export function copyPluginSyncPayload(sourceRoot, targetRoots) {
    if (targetRoots.length === 0) {
        return { synced: false, errors: [] };
    }
    const sourceValidationErrors = validatePluginSyncPayload(sourceRoot);
    if (sourceValidationErrors.length > 0) {
        return {
            synced: false,
            errors: sourceValidationErrors.map(error => `${sourceRoot}: ${error}`),
        };
    }
    let synced = false;
    const errors = [];
    const canonicalSourceRoot = canonicalizeExistingPath(sourceRoot);
    for (const targetRoot of targetRoots) {
        if (canonicalizeExistingPath(targetRoot) === canonicalSourceRoot) {
            continue;
        }
        const errorCountBeforeTarget = errors.length;
        let copiedToTarget = false;
        let copiedSkills = false;
        for (const entry of PLUGIN_SYNC_PAYLOAD) {
            const sourcePath = join(sourceRoot, entry);
            if (!existsSync(sourcePath)) {
                continue;
            }
            try {
                cpSync(sourcePath, join(targetRoot, entry), {
                    recursive: true,
                    force: true,
                });
                copiedToTarget = true;
                copiedSkills = copiedSkills || entry === 'skills';
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                errors.push(`Failed to sync ${entry} to ${targetRoot}: ${message}`);
            }
        }
        if (copiedSkills) {
            const compactResult = compactPluginSkillPayload(targetRoot);
            errors.push(...compactResult.errors);
        }
        if (copiedToTarget) {
            const targetValidationErrors = validatePluginSyncPayload(targetRoot);
            errors.push(...targetValidationErrors.map(error => `${targetRoot}: ${error}`));
        }
        // Any error raised for this target (copy, compaction or validation) blocks synced.
        synced = synced || (copiedToTarget && errors.length === errorCountBeforeTarget);
    }
    return { synced, errors };
}
export function syncInstalledPluginPayload() {
    const targetRoots = getInstalledOmcPluginRoots()
        .filter(root => existsSync(root) && isCacheInstalledPluginRoot(root));
    if (targetRoots.length === 0) {
        return { synced: false, errors: [], sourceRoot: null, targetRoots: [] };
    }
    const sourceResolution = resolveBestPluginSyncSource(targetRoots);
    const sourceRoot = sourceResolution.sourceRoot;
    if (!sourceRoot) {
        if (targetRoots.every(root => validatePluginSyncPayload(root).length === 0)) {
            return { synced: false, errors: [], sourceRoot: null, targetRoots };
        }
        return {
            synced: false,
            errors: [
                'Unable to find a complete OMC package source to repair installed plugin roots',
                ...sourceResolution.errors,
            ],
            sourceRoot: null,
            targetRoots,
        };
    }
    const result = copyPluginSyncPayload(sourceRoot, targetRoots);
    return { ...result, sourceRoot, targetRoots };
}
/**
 * Detect whether an installed Claude Code plugin already provides OMC agent
 * markdown files, so the legacy ~/.claude/agents copy can be skipped.
 */
export function hasPluginProvidedAgentFiles() {
    return getInstalledOmcPluginRoots().some(pluginRoot => hasCompletePluginPayload(pluginRoot) && directoryHasMarkdownFiles(join(pluginRoot, 'agents')));
}
export function hasPluginProvidedSkillFiles() {
    return getInstalledOmcPluginRoots().some(pluginRoot => hasCompletePluginPayload(pluginRoot) && directoryHasSkillDefinitions(join(pluginRoot, 'skills')));
}
export function hasPluginProvidedHookFiles() {
    return getInstalledOmcPluginRoots().some(pluginRoot => hasCompletePluginPayload(pluginRoot) && existsSync(join(pluginRoot, 'hooks', 'hooks.json')));
}
/**
 * True when `enabledPlugins` has an OMC entry and every OMC entry is set to false.
 * Such an explicit answer must not fall back to the legacy `plugins` field.
 */
function isOmcExplicitlyDisabledInEnabledPlugins(enabledPlugins) {
    if (!enabledPlugins || typeof enabledPlugins !== 'object' || Array.isArray(enabledPlugins)) {
        return false;
    }
    const omcValues = Object.entries(enabledPlugins)
        .filter(([pluginId]) => pluginId.toLowerCase().includes('oh-my-claudecode'))
        .map(([, value]) => value);
    return omcValues.length > 0 && omcValues.every(value => value === false);
}
export function hasEnabledOmcPlugin() {
    if (process.env.CLAUDE_PLUGIN_ROOT?.trim()) {
        return true;
    }
    if (!existsSync(SETTINGS_FILE)) {
        return false;
    }
    try {
        const settings = JSON.parse(readFileSync(SETTINGS_FILE, 'utf-8'));
        if (isOmcExplicitlyDisabledInEnabledPlugins(settings.enabledPlugins)) {
            return false;
        }
        // Prefer `enabledPlugins` (modern), fall back to `plugins` (legacy).
        // Returning on the first hit short-circuits the check whenever we find
        // an enabled OMC plugin entry in either field.
        for (const candidate of [settings.enabledPlugins, settings.plugins]) {
            if (Array.isArray(candidate)) {
                if (candidate.some(plugin => typeof plugin === 'string' && plugin.toLowerCase().includes('oh-my-claudecode'))) {
                    return true;
                }
            }
            else if (candidate && typeof candidate === 'object') {
                if (Object.entries(candidate).some(([pluginId, value]) => pluginId.toLowerCase().includes('oh-my-claudecode') && value !== false)) {
                    return true;
                }
            }
        }
    }
    catch {
        // Ignore unreadable settings and treat plugin mode as disabled.
    }
    return false;
}
function isOmcPluginEnabledInSettings(settings) {
    if (isOmcExplicitlyDisabledInEnabledPlugins(settings.enabledPlugins)) {
        return false;
    }
    for (const candidate of [settings.enabledPlugins, settings.plugins]) {
        if (Array.isArray(candidate)) {
            if (candidate.some(plugin => typeof plugin === 'string' && plugin.toLowerCase().includes('oh-my-claudecode'))) {
                return true;
            }
        }
        else if (candidate && typeof candidate === 'object') {
            if (Object.entries(candidate).some(([pluginId, value]) => pluginId.toLowerCase().includes('oh-my-claudecode') && value !== false)) {
                return true;
            }
        }
    }
    return false;
}
/**
 * Get the package root directory.
 * Works for both ESM (dist/installer/) and CJS bundles (bridge/).
 * When esbuild bundles to CJS, import.meta is replaced with {} so we
 * fall back to __dirname which is natively available in CJS.
 */
function getPackageDir() {
    const resolveFromDir = (baseDir) => {
        const candidates = [
            join(baseDir, '..'),
            join(baseDir, '..', '..'),
            join(baseDir, '..', '..', '..'),
        ];
        for (const candidate of candidates) {
            if (existsSync(join(candidate, 'package.json'))) {
                return candidate;
            }
        }
        return candidates[0];
    };
    // CJS bundle path (bridge/cli.cjs) and test/dev source imports.
    if (typeof __dirname !== 'undefined') {
        return resolveFromDir(__dirname);
    }
    // ESM path (works in dev via ts/dist)
    try {
        const __filename = fileURLToPath(import.meta.url);
        const currentDir = dirname(__filename);
        return resolveFromDir(currentDir);
    }
    catch {
        // import.meta.url unavailable — last resort
        return process.cwd();
    }
}
export function getRuntimePackageRoot() {
    return getPackageDir();
}
/**
 * Load agent definitions from /agents/*.md files
 */
function loadAgentDefinitions() {
    const agentsDir = join(getPackageDir(), 'agents');
    const definitions = {};
    if (!existsSync(agentsDir)) {
        console.error(`FATAL: agents directory not found: ${agentsDir}`);
        process.exit(1);
    }
    for (const file of readdirSync(agentsDir)) {
        if (file.endsWith('.md')) {
            definitions[file] = readFileSync(join(agentsDir, file), 'utf-8');
        }
    }
    return definitions;
}
function toSafeStandaloneSkillName(name) {
    const normalized = name.trim();
    return CC_NATIVE_COMMANDS.has(normalized.toLowerCase())
        ? `omc-${normalized}`
        : normalized;
}
function getManagedSkillMarkerPath(skillDir) {
    return join(skillDir, OMC_MANAGED_SKILL_MARKER);
}
function markSkillAsOmcManaged(skillDir) {
    writeFileSync(getManagedSkillMarkerPath(skillDir), 'omc-managed\n');
}
function isOmcManagedSkillDir(skillDir) {
    return existsSync(getManagedSkillMarkerPath(skillDir));
}
// Skill scripts import shared helpers with `../../../scripts/lib/<file>.mjs`. In the plugin layout that resolves inside
// the package, but a standalone install copies a skill into `<config>/skills/<skill>/`, where the same relative path is
// `<config>/scripts/lib/`. Provision those helpers beside the standalone skills so the copied scripts remain runnable.
const STANDALONE_SKILL_SCRIPT_LIB_FILES = [
    'atomic-write.mjs',
    'citations.mjs',
    'config-dir.mjs',
    'crash-sanitize.mjs',
    'glob.mjs',
    'jev-key-check.mjs',
    'jev-mask.mjs',
    'jev-private-paths.mjs',
    'pr-protected-paths.mjs',
    'project-registers.mjs',
    'regular-file.mjs',
    'secret-mask.mjs',
    'state-lock.mjs',
    'state-root.mjs',
    'transcript-reader.mjs',
    'windows-search.mjs',
];
// The installed package root, read by copied skill scripts whose plan inventory lives in the package's dist/. A copied skill
// cannot reach it from its own location, and the plugin root variables are not set in a standalone install.
const STANDALONE_PACKAGE_ROOT_FILE = 'omc-package-root.json';
function ensureStandaloneSkillScriptHelpers() {
    const packageLibDir = join(getPackageDir(), 'scripts', 'lib');
    const targetDir = join(CLAUDE_CONFIG_DIR, 'scripts', 'lib');
    mkdirSync(targetDir, { recursive: true });
    for (const filename of STANDALONE_SKILL_SCRIPT_LIB_FILES) {
        const sourcePath = join(packageLibDir, filename);
        const targetPath = join(targetDir, filename);
        if (lstatSync(targetPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
            unlinkSync(targetPath);
        }
        copyFileSync(sourcePath, targetPath);
    }
    const packageRootRecord = join(targetDir, STANDALONE_PACKAGE_ROOT_FILE);
    if (lstatSync(packageRootRecord, { throwIfNoEntry: false })?.isSymbolicLink()) {
        unlinkSync(packageRootRecord);
    }
    writeFileSync(packageRootRecord, `${JSON.stringify({ packageRoot: getPackageDir() }, null, 2)}\n`);
}
function syncBundledSkillDefinitions(log, options) {
    const skillsDir = join(getPackageDir(), 'skills');
    const installedSkills = [];
    if (!existsSync(skillsDir)) {
        return installedSkills;
    }
    ensureStandaloneSkillScriptHelpers();
    const seenTargetDirs = new Set();
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        if (SKININTHEGAMEBROS_ONLY_SKILLS.has(entry.name.toLowerCase()) && !isSkininthegamebrosUser()) {
            continue;
        }
        const sourceDir = join(skillsDir, entry.name);
        const sourceSkillPath = join(sourceDir, 'SKILL.md');
        if (!existsSync(sourceSkillPath))
            continue;
        let targetDirName = entry.name;
        if (options?.safeStandaloneNames) {
            const content = readFileSync(sourceSkillPath, 'utf-8');
            const { metadata } = parseFrontmatter(content);
            const rawName = typeof metadata.name === 'string' && metadata.name.trim().length > 0
                ? metadata.name
                : entry.name;
            targetDirName = toSafeStandaloneSkillName(rawName);
        }
        const dedupeKey = targetDirName.toLowerCase();
        if (seenTargetDirs.has(dedupeKey))
            continue;
        seenTargetDirs.add(dedupeKey);
        const relativePath = join(targetDirName, 'SKILL.md');
        const targetDir = join(SKILLS_DIR, targetDirName);
        let targetStat = null;
        try {
            targetStat = lstatSync(targetDir);
        }
        catch (error) {
            if (error.code !== 'ENOENT') {
                log(`  Warning: Could not safely inspect ${targetDir}; treating it as a user-managed entry, so the bundled skill was not installed. Remove or rename it to enable OMC's version.`);
                continue;
            }
        }
        if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isDirectory())) {
            log(`  Warning: ${targetDir} is a user-managed entry; the bundled skill was not installed. Remove or rename it to enable OMC's version.`);
            continue;
        }
        cpSync(sourceDir, targetDir, { recursive: true, force: true });
        markSkillAsOmcManaged(targetDir);
        installedSkills.push(relativePath.replace(/\\/g, '/'));
        log(`  Synced ${relativePath}`);
    }
    return installedSkills;
}
function syncUserSkillCompatShims(log) {
    const synced = syncOmcLearnedUserSkillsForClaudeCode();
    for (const skillName of synced) {
        log(`  Synced user skill compatibility shim: ${join(skillName, 'SKILL.md').replace(/\\/g, '/')}`);
    }
    return synced;
}
/**
 * Extract the embedded OMC version from a CLAUDE.md file.
 *
 * Primary source of truth is the injected `<!-- OMC:VERSION:x.y.z -->` marker.
 * Falls back to legacy headings that may include a version string inline.
 */
export function extractOmcVersionFromClaudeMd(content) {
    const versionMarkerMatch = content.match(/<!--\s*OMC:VERSION:([^\s]+)\s*-->/i);
    if (versionMarkerMatch?.[1]) {
        const markerVersion = versionMarkerMatch[1].trim();
        return markerVersion.startsWith('v') ? markerVersion : `v${markerVersion}`;
    }
    const headingMatch = content.match(/^#\s+oh-my-claudecode.*?\b(v?\d+\.\d+\.\d+(?:[-+][^\s]+)?)\b/m);
    if (headingMatch?.[1]) {
        const headingVersion = headingMatch[1].trim();
        return headingVersion.startsWith('v') ? headingVersion : `v${headingVersion}`;
    }
    return null;
}
/**
 * Keep persisted setup metadata in sync with the installed OMC runtime version.
 *
 * This intentionally updates only already-configured users by default so
 * installer/reconciliation flows do not accidentally mark fresh installs as if
 * the interactive setup wizard had been completed.
 */
export function syncPersistedSetupVersion(options) {
    const configPath = options?.configPath ?? join(CLAUDE_CONFIG_DIR, OMC_CONFIG_FILE_REL);
    let config = {};
    if (existsSync(configPath)) {
        const rawConfig = readFileSync(configPath, 'utf-8').trim();
        if (rawConfig.length > 0) {
            config = JSON.parse(rawConfig);
        }
    }
    const onlyIfConfigured = options?.onlyIfConfigured ?? true;
    const isConfigured = typeof config.setupCompleted === 'string' || typeof config.setupVersion === 'string';
    if (onlyIfConfigured && !isConfigured) {
        return false;
    }
    let detectedVersion = options?.version?.trim();
    if (!detectedVersion) {
        const claudeMdPath = options?.claudeMdPath ?? join(CLAUDE_CONFIG_DIR, 'CLAUDE.md');
        if (existsSync(claudeMdPath)) {
            detectedVersion = extractOmcVersionFromClaudeMd(readFileSync(claudeMdPath, 'utf-8')) ?? undefined;
        }
    }
    const normalizedVersion = (() => {
        const candidate = (detectedVersion && detectedVersion !== 'unknown') ? detectedVersion : VERSION;
        return candidate.startsWith('v') ? candidate : `v${candidate}`;
    })();
    if (config.setupVersion === normalizedVersion) {
        return false;
    }
    // Runtime reconciliation can run repeatedly before the next interactive welcome.
    if (/^v?[2-4](\.|$)/.test(String(config.setupVersion)) ||
        (config.setupCompleted && (!config.setupVersion || config.setupVersion === 'unknown'))) {
        config.pendingLegacyMigration = true;
    }
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ ...config, setupVersion: normalizedVersion }, null, 2));
    return true;
}
/** Read a user file; `null` when it does not exist. */
function readUserFileSync(filePath) {
    let fd;
    try {
        fd = openSync(filePath, 'r');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return null;
        throw error;
    }
    try {
        const stats = fstatSync(fd, { bigint: true });
        const text = readFileSync(fd, 'utf-8');
        return { text, snapshot: { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs } };
    }
    finally {
        closeSync(fd);
    }
}
/** Replace a user file read by readUserFileSync, or create it when it did not exist. */
function replaceUserFileSync(filePath, text, base, options) {
    if (base === null) {
        atomicWriteFileSync(userFileWriteTarget(filePath), text);
    }
    else {
        atomicReplaceUserFileSync(filePath, text, base.snapshot, undefined, options);
    }
}
/**
 * Write settings.json, keeping the bytes it had before in settings.json.bak when they change.
 * A backup that cannot be created is a warning: the settings are still written, in place when
 * settings.json is a single file mounted into a container or sits in a directory without write permission.
 */
function writeSettingsFileSync(settings, base) {
    const text = JSON.stringify(settings, null, 2);
    if (base !== null && base.text !== text) {
        try {
            atomicWriteFileSync(`${SETTINGS_FILE}.bak`, base.text);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`  Warning: Could not back up settings.json to settings.json.bak: ${message}`);
        }
    }
    replaceUserFileSync(SETTINGS_FILE, text, base, { allowInPlace: true });
}
/** True when a user file changed between its read and its replace; reading again can resolve that. */
function isUserFileChangedError(error) {
    return error instanceof Error && /target was (?:replaced|modified after it was read)/.test(error.message);
}
/**
 * Install OMC agents, commands, skills, and hooks
 */
export function install(options = {}) {
    const result = {
        success: false,
        message: '',
        installedAgents: [],
        installedCommands: [],
        installedSkills: [],
        hooksConfigured: false,
        hookConflicts: [],
        errors: []
    };
    const log = (msg) => {
        if (options.verbose) {
            console.log(msg);
        }
    };
    // Check Node.js version (required for Node.js hooks)
    const nodeCheck = checkNodeVersion();
    if (!nodeCheck.valid) {
        result.errors.push(`Node.js ${nodeCheck.required}+ is required. Found: ${nodeCheck.current}`);
        result.message = `Installation failed: Node.js ${nodeCheck.required}+ required`;
        return result;
    }
    // Stored version metadata never carries a leading 'v'; compareVersions ignores it.
    const targetVersion = (options.version ?? VERSION).replace(/^v/, '');
    const installedVersionHint = getNewestInstalledVersionHint();
    if (isComparableVersion(targetVersion)
        && isComparableVersion(installedVersionHint)
        && compareVersions(targetVersion, installedVersionHint) < 0) {
        const message = `Skipping install: installed OMC ${installedVersionHint} is newer than CLI package ${targetVersion}. Run "omc update" to update the CLI package, then rerun "omc setup".`;
        log(message);
        result.success = true;
        result.message = message;
        return result;
    }
    // Log platform info
    log(`Platform: ${process.platform} (Node.js hooks)`);
    // Check if running as a plugin
    const runningAsPlugin = isRunningAsPlugin();
    const projectScoped = isProjectScopedPlugin();
    if (!options.skipPluginPayloadSync) {
        const pluginPayloadSync = syncInstalledPluginPayload();
        if (pluginPayloadSync.errors.length > 0) {
            for (const error of pluginPayloadSync.errors) {
                log(`Plugin cache sync error: ${error}`);
            }
            if (pluginPayloadSync.targetRoots.length > 0) {
                result.errors.push(...pluginPayloadSync.errors.map(error => `Plugin cache sync failed: ${error}`));
                result.message = 'Installation failed: OMC plugin cache is incomplete and could not be repaired';
                return result;
            }
        }
        if (pluginPayloadSync.synced) {
            const targetSummary = pluginPayloadSync.targetRoots.length > 0
                ? pluginPayloadSync.targetRoots.join(', ')
                : 'installed plugin roots';
            const sourceSummary = pluginPayloadSync.sourceRoot ?? 'unknown source';
            log(`Repaired installed OMC plugin payload from ${sourceSummary} -> ${targetSummary}`);
        }
    }
    const pluginProvidesAgentFiles = hasPluginProvidedAgentFiles();
    const pluginProvidesSkillFiles = hasPluginProvidedSkillFiles();
    const pluginProvidesHookFiles = hasPluginProvidedHookFiles();
    const enabledOmcPlugin = hasEnabledOmcPlugin();
    // Dev plugin-dir mode: user launched OMC via `claude --plugin-dir <path>` or
    // `omc --plugin-dir <path>`. The plugin already exposes agents/skills at runtime,
    // so skip copying them into <configDir>. Auto-detected via OMC_PLUGIN_ROOT in CLI.
    // `noPlugin` still wins (CLI enforces precedence and warns), so we ignore
    // `pluginDirMode` whenever `noPlugin` is set.
    const pluginDirMode = options.pluginDirMode === true && options.noPlugin !== true;
    if (pluginDirMode) {
        log('Dev plugin-dir mode: skipping agent/skill sync (plugin provides them via --plugin-dir)');
    }
    const shouldInstallLegacyAgents = !runningAsPlugin && !pluginProvidesAgentFiles && !pluginDirMode;
    const shouldInstallBundledSkills = !pluginDirMode && (options.noPlugin === true || !enabledOmcPlugin || !pluginProvidesSkillFiles);
    const allowPluginHookRefresh = runningAsPlugin && options.refreshHooksInPlugin && !projectScoped;
    if (runningAsPlugin) {
        log('Detected Claude Code plugin context - skipping agent/command file installation');
        log('Plugin files are managed by Claude Code plugin system');
        if (projectScoped) {
            log('Detected project-scoped plugin - skipping global HUD/settings modifications');
        }
        else {
            log('Will still install HUD statusline...');
            if (allowPluginHookRefresh) {
                log('Will refresh global hooks/settings for plugin runtime reconciliation');
            }
        }
        // Don't return early - continue to install HUD (unless project-scoped)
    }
    else if (pluginProvidesAgentFiles) {
        log('Detected installed OMC plugin agent definitions - skipping legacy ~/.claude/agents sync');
    }
    // Check Claude installation (optional)
    if (!options.skipClaudeCheck && !isClaudeInstalled()) {
        log('Warning: Claude Code not found. Install it first:');
        if (isWindows()) {
            log('  Visit https://docs.anthropic.com/claude-code for Windows installation');
        }
        else {
            log('  curl -fsSL https://claude.ai/install.sh | bash');
        }
        // Continue anyway - user might be installing ahead of time
    }
    try {
        // Ensure base config directory exists (skip for project-scoped plugins)
        if ((!projectScoped || shouldInstallBundledSkills) && !existsSync(CLAUDE_CONFIG_DIR)) {
            mkdirSync(CLAUDE_CONFIG_DIR, { recursive: true });
        }
        if (shouldInstallBundledSkills && !existsSync(SKILLS_DIR)) {
            mkdirSync(SKILLS_DIR, { recursive: true });
        }
        // Skip agent/command/hook file installation when running as plugin
        // Plugin system handles these via ${CLAUDE_PLUGIN_ROOT}
        if (!runningAsPlugin) {
            // Create directories
            log('Creating directories...');
            if (shouldInstallLegacyAgents && !existsSync(AGENTS_DIR)) {
                mkdirSync(AGENTS_DIR, { recursive: true });
            }
            // NOTE: COMMANDS_DIR creation removed - commands/ deprecated in v4.1.16 (#582)
            if (shouldInstallBundledSkills && !existsSync(SKILLS_DIR)) {
                mkdirSync(SKILLS_DIR, { recursive: true });
            }
            if (!options.skipHooks && !existsSync(HOOKS_DIR)) {
                mkdirSync(HOOKS_DIR, { recursive: true });
            }
            // Install agents
            if (shouldInstallLegacyAgents) {
                log('Installing agent definitions...');
                const extraDisallowedTools = getExtraDisallowedTools();
                for (const token of extraDisallowedTools) {
                    if (!isPlainYamlToken(token)) {
                        log(`  Skipping extra disallowed tool ${JSON.stringify(token)} (not a plain YAML value)`);
                    }
                }
                for (const [filename, rawContent] of Object.entries(loadAgentDefinitions())) {
                    const content = applyExtraDisallowedToolsToMarkdown(rawContent, extraDisallowedTools);
                    const filepath = join(AGENTS_DIR, filename);
                    if (existsSync(filepath) && !options.force) {
                        log(`  Skipping ${filename} (already exists)`);
                    }
                    else {
                        writeFileSync(filepath, content);
                        result.installedAgents.push(filename);
                        log(`  Installed ${filename}`);
                    }
                }
            }
            else {
                log('Skipping legacy agent file installation (plugin-provided agents are available)');
                // Remove standalone copies that duplicate plugin-provided agents (#2252)
                const prunedAgents = prunePluginDuplicateAgents(log);
                if (prunedAgents.length > 0) {
                    log(`Pruned ${prunedAgents.length} duplicate standalone agent(s)`);
                }
            }
            // Clean up stale OMC-created agents from previous versions
            if (existsSync(AGENTS_DIR)) {
                const removedAgents = cleanupStaleAgents(log);
                if (removedAgents.length > 0) {
                    log(`Cleaned up ${removedAgents.length} stale agent(s)`);
                }
            }
            // Skip command installation - all commands are now plugin-scoped skills
            // Commands are accessible via the plugin system (${CLAUDE_PLUGIN_ROOT}/commands/)
            // and are managed by Claude Code's skill discovery mechanism.
            log('Skipping slash command installation (all commands are now plugin-scoped skills)');
            // Standalone installs still need ~/.claude/hooks/* scripts because their
            // settings.json hook entries execute those local paths directly. Plugin installs
            // keep using hooks/hooks.json + scripts/ under CLAUDE_PLUGIN_ROOT.
            // Skip when the plugin already provides hooks AND is enabled to prevent
            // duplicate firing (#2252). If the plugin is disabled, standalone scripts
            // are still needed for settings.json hook entries to work at runtime.
            if (options.skipHooks) {
                log('Skipping hook scripts (--skip-hooks)');
            }
            else if (!(pluginProvidesHookFiles && enabledOmcPlugin)) {
                ensureStandaloneHookScripts(log);
            }
            else {
                log('Skipping standalone hook scripts (plugin-provided hooks are available)');
            }
            if (!options.skipHooks) {
                result.hooksConfigured = true; // Will be set properly after consolidated settings.json write
            }
        }
        else {
            log('Skipping agent/command/hook files (managed by plugin system)');
        }
        // Single source of truth for the installed-directory naming mode: stale
        // cleanup must evaluate the same mode the sync used, or a renamed skill
        // leaves its pre-rename directory behind.
        const useSafeStandaloneSkillNames = !enabledOmcPlugin || options.noPlugin === true;
        if (shouldInstallBundledSkills) {
            log(options.noPlugin
                ? 'Installing bundled skills from local package (--no-plugin)...'
                : !enabledOmcPlugin
                    ? 'Installing bundled skills from local package (no enabled OMC plugin detected)...'
                    : 'Installing bundled skills from local package (enabled plugin skill files not found)...');
            result.installedSkills.push(...syncBundledSkillDefinitions(log, {
                safeStandaloneNames: useSafeStandaloneSkillNames,
            }));
        }
        else if (pluginProvidesSkillFiles) {
            log('Skipping bundled skill installation (plugin-provided skills are available). Use --no-plugin to force local skill sync.');
            // Remove standalone copies that duplicate plugin-provided skills (#2252)
            const prunedSkills = prunePluginDuplicateSkills(log);
            if (prunedSkills.length > 0) {
                log(`Pruned ${prunedSkills.length} duplicate standalone skill(s)`);
            }
        }
        else if (runningAsPlugin) {
            log('Skipping bundled skill installation (managed by plugin system)');
        }
        // Clean up stale OMC-created skills from previous versions
        if (existsSync(SKILLS_DIR)) {
            const removedSkills = cleanupStaleSkills(log, {
                safeStandaloneNames: useSafeStandaloneSkillNames,
            });
            if (removedSkills.length > 0) {
                log(`Cleaned up ${removedSkills.length} stale skill(s)`);
            }
        }
        if (existsSync(SKILLS_DIR)) {
            const syncedUserSkillCompat = syncUserSkillCompatShims(log);
            if (syncedUserSkillCompat.length > 0) {
                log(`Synced ${syncedUserSkillCompat.length} user skill compatibility shim(s)`);
            }
        }
        // Keep the public installer on the same raw-byte transaction path as setup.
        // The public string merger remains exported for callers that use it directly.
        // claudeMdEnabled=false in .omc-config.json opts out of every global CLAUDE.md write.
        const claudeMdDisabledByConfig = !projectScoped && !isClaudeMdEnabledInConfig(CLAUDE_CONFIG_DIR);
        if (claudeMdDisabledByConfig) {
            log('Skipping CLAUDE.md (claudeMdEnabled is false in .omc-config.json)');
        }
        if (!projectScoped && !claudeMdDisabledByConfig) {
            const transaction = executeClaudeMdTransaction({
                mode: 'global-overwrite',
                root: CLAUDE_CONFIG_DIR,
                source: join(getPackageDir(), 'docs', 'CLAUDE.md'),
                sourceRoot: getPackageDir(),
                version: targetVersion,
            });
            if (!transaction.ok)
                throw new Error(transaction.error ?? 'CLAUDE.md transaction failed');
            for (const backupPath of transaction.backups)
                log(`Backed up existing CLAUDE.md to ${backupPath}`);
            // The transaction drops writes whose bytes already match, so a missing
            // CLAUDE.md write op means the existing file was left untouched.
            const claudeMdWrite = transaction.operations.find(operation => operation.type === 'write' && basename(operation.path) === 'CLAUDE.md');
            log(!claudeMdWrite
                ? 'CLAUDE.md already up to date'
                : claudeMdWrite.existedBefore
                    ? 'Updated CLAUDE.md (merged with existing content)'
                    : 'Created CLAUDE.md');
        }
        // Install HUD statusline (skip for project-scoped plugins, skipHud option, or hudEnabled config)
        let hudScriptPath = null;
        const hudDisabledByOption = options.skipHud === true;
        const hudDisabledByConfig = !isHudEnabledInConfig();
        const skipHud = projectScoped || hudDisabledByOption || hudDisabledByConfig;
        if (projectScoped) {
            log('Skipping HUD statusline (project-scoped plugin should not modify global settings)');
        }
        else if (hudDisabledByOption) {
            log('Skipping HUD statusline (user opted out)');
        }
        else if (hudDisabledByConfig) {
            log('Skipping HUD statusline (hudEnabled is false in .omc-config.json)');
        }
        else {
            log('Installing HUD statusline...');
        }
        if (!skipHud)
            try {
                if (!existsSync(HUD_DIR)) {
                    mkdirSync(HUD_DIR, { recursive: true });
                }
                // Build the HUD script content (compiled from src/hud/index.ts).
                // The wrapper body is read by buildHudWrapper() in src/lib/hud-wrapper-template.ts —
                // the single TS source of truth; the plugin path copies the same .txt in scripts/hud-setup.mjs.
                hudScriptPath = join(HUD_DIR, 'omc-hud.mjs').replace(/\\/g, '/');
                const hudScript = buildHudWrapper(getPackageDir());
                writeFileSync(hudScriptPath, hudScript);
                if (!isWindows()) {
                    chmodSync(hudScriptPath, 0o755);
                }
                log('  Installed omc-hud.mjs');
            }
            catch (_e) {
                log('  Warning: Could not install HUD statusline script (non-fatal)');
                hudScriptPath = null;
            }
        // Consolidated settings.json write (atomic: read once, modify, write once)
        // Skip for project-scoped plugins to avoid affecting global settings
        if (projectScoped) {
            log('Skipping settings.json configuration (project-scoped plugin)');
        }
        else {
            log('Configuring settings.json...');
        }
        if (!projectScoped)
            try {
                const configure = (settings, quiet) => configureInstallerSettings(settings, {
                    allowPluginHookRefresh: !!allowPluginHookRefresh,
                    hudScriptPath,
                    log: quiet ? () => { } : log,
                    options,
                    pluginProvidesHookFiles,
                    result,
                    runningAsPlugin,
                });
                const parseSettings = (read) => read === null ? {} : JSON.parse(read.text);
                let settingsRead = readUserFileSync(SETTINGS_FILE);
                const initialSettingsSnapshot = JSON.stringify(parseSettings(settingsRead));
                let existingSettings = configure(parseSettings(settingsRead), false);
                // 3. Persist the detected node binary path into .omc-config.json so that
                //    find-node.sh can locate it at hook runtime on Unix, where a published
                //    cache rewrites hooks to the sh bootstrap (nvm/fnm, issue #892).
                //    The shipped hooks.json spawns node directly and does not call it.
                try {
                    const configPath = join(CLAUDE_CONFIG_DIR, OMC_CONFIG_FILE_REL);
                    const configRead = readUserFileSync(configPath);
                    const omcConfig = configRead === null ? {} : JSON.parse(configRead.text);
                    const detectedNode = resolveNodeBinary();
                    if (detectedNode !== 'node') {
                        omcConfig.nodeBinary = detectedNode;
                        replaceUserFileSync(configPath, JSON.stringify(omcConfig, null, 2), configRead);
                        log(`  Saved node binary path to .omc-config.json: ${detectedNode}`);
                    }
                }
                catch {
                    log('  Warning: Could not save node binary path (non-fatal)');
                }
                // Re-read settings.json: a concurrent change made while configuring is merged in.
                settingsRead = readUserFileSync(SETTINGS_FILE);
                if (JSON.stringify(parseSettings(settingsRead)) !== initialSettingsSnapshot) {
                    existingSettings = configure(parseSettings(settingsRead), true);
                }
                // 5. Single atomic write
                try {
                    writeSettingsFileSync(existingSettings, settingsRead);
                }
                catch (error) {
                    if (!isUserFileChangedError(error))
                        throw error;
                    // settings.json changed after it was read: configure the fresh content once more and write once more.
                    settingsRead = readUserFileSync(SETTINGS_FILE);
                    existingSettings = configure(parseSettings(settingsRead), true);
                    writeSettingsFileSync(existingSettings, settingsRead);
                }
                log('  settings.json updated');
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                console.warn(`  Warning: Could not configure settings.json (non-fatal): ${message}`);
                result.hooksConfigured = false;
            }
        // Save version metadata (skip for project-scoped plugins)
        if (!projectScoped) {
            const versionMetadata = {
                version: targetVersion,
                installedAt: new Date().toISOString(),
                installMethod: 'npm',
                lastCheckAt: new Date().toISOString()
            };
            writeFileSync(VERSION_FILE, JSON.stringify(versionMetadata, null, 2));
            log('Saved version metadata');
            // Write workspace-level template-version stamp for drift detection in session-start
            try {
                const omcRoot = getOmcRoot();
                mkdirSync(omcRoot, { recursive: true });
                const templateVersionStamp = {
                    version: targetVersion,
                    installedAt: new Date().toISOString(),
                    pluginRoot: process.env.CLAUDE_PLUGIN_ROOT ?? null
                };
                writeFileSync(join(omcRoot, 'template-version.json'), JSON.stringify(templateVersionStamp, null, 2));
                log('Saved template-version stamp');
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                log(`  Warning: Could not write template-version stamp (non-fatal): ${message}`);
            }
        }
        else {
            log('Skipping version metadata (project-scoped plugin)');
        }
        try {
            const setupVersionSynced = syncPersistedSetupVersion({
                version: options.version ?? VERSION,
                onlyIfConfigured: true,
            });
            if (setupVersionSynced) {
                log('Updated persisted setupVersion');
            }
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log(`  Warning: Could not refresh setupVersion metadata (non-fatal): ${message}`);
        }
        result.success = true;
        result.message = `Successfully installed ${result.installedAgents.length} agents, ${result.installedCommands.length} commands, ${result.installedSkills.length} skills`;
    }
    catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        result.errors.push(errorMessage);
        result.message = `Installation failed: ${errorMessage}`;
    }
    return result;
}
/**
 * Check if OMC is already installed
 */
export function isInstalled() {
    return existsSync(VERSION_FILE) && (existsSync(AGENTS_DIR) || hasPluginProvidedAgentFiles());
}
/**
 * Get installation info
 */
export function getInstallInfo() {
    if (!existsSync(VERSION_FILE)) {
        return null;
    }
    try {
        const content = readFileSync(VERSION_FILE, 'utf-8');
        const data = JSON.parse(content);
        return {
            version: data.version,
            installedAt: data.installedAt,
            method: data.installMethod
        };
    }
    catch {
        return null;
    }
}
