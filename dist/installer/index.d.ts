/**
 * Installer Module
 *
 * Handles installation of OMC agents, commands, and configuration
 * into the Claude Code config directory (~/.claude/).
 *
 * Cross-platform support via Node.js-based hook scripts (.mjs).
 * Bash hook scripts were removed in v3.9.0.
 */
import { isOmcStatusLine } from '../../scripts/lib/hud-statusline.mjs';
/** Claude Code configuration directory */
export declare const CLAUDE_CONFIG_DIR: string;
export declare const AGENTS_DIR: string;
export declare const COMMANDS_DIR: string;
export declare const SKILLS_DIR: string;
export declare const HOOKS_DIR: string;
export declare const HUD_DIR: string;
export declare const SETTINGS_FILE: string;
export declare const VERSION_FILE: string;
/** Current version */
export declare const VERSION: string;
export declare function buildStatusLineCommand(nodeBin: string, hudScriptPath: string, findNodePath?: string, cacheWrapperPath?: string): string;
/** Installation result */
export interface InstallResult {
    success: boolean;
    message: string;
    installedAgents: string[];
    installedCommands: string[];
    installedSkills: string[];
    hooksConfigured: boolean;
    hookConflicts: Array<{
        eventType: string;
        existingCommand: string;
    }>;
    errors: string[];
}
/** Installation options */
export interface InstallOptions {
    force?: boolean;
    version?: string;
    verbose?: boolean;
    skipClaudeCheck?: boolean;
    forceHooks?: boolean;
    /** Leave hooks alone: no hook scripts are written and settings.json hooks are not touched. */
    skipHooks?: boolean;
    refreshHooksInPlugin?: boolean;
    skipHud?: boolean;
    noPlugin?: boolean;
    /** Skip payload repair only when update reconciliation already copied it. */
    skipPluginPayloadSync?: boolean;
    /**
     * Dev plugin-dir mode: skip copying agents and bundled skills into
     * `<configDir>` because the user is launching OMC via
     * `claude --plugin-dir <path>` (or `omc --plugin-dir <path>`) and the
     * plugin already provides them at runtime. HUD, hooks, CLAUDE.md, and
     * `.omc-config.json` are still installed. Mutually exclusive with
     * `noPlugin` (the CLI gives `noPlugin` precedence).
     */
    pluginDirMode?: boolean;
}
/**
 * Read hudEnabled from .omc-config.json without importing auto-update
 * (avoids circular dependency since auto-update imports from installer)
 */
export declare function isHudEnabledInConfig(): boolean;
export { isOmcStatusLine };
/**
 * Shared helpers copied from scripts/lib/ into the standalone hooks/lib directory.
 * state-lock.mjs is not listed: the installer provisions it as a bridge.
 */
export declare const STANDALONE_HOOK_LIB_FILES: readonly ["agent-model-config.mjs", "atomic-write.mjs", "beads-detect.mjs", "bounded-git-timeout.mjs", "cache-occupancy.mjs", "completion-claim.mjs", "conflict-scan.mjs", "config-dir.mjs", "context-text-sanitize.mjs", "discipline.mjs", "end-gates.mjs", "failure-series-state.mjs", "finalize-config.mjs", "finalize-receipts.mjs", "finalize-verdict.mjs", "jev-failure-series.mjs", "jev-failure-signature.mjs", "jev-mask.mjs", "kernel-path.mjs", "effect-accept.mjs", "edit-apply.mjs", "edit-file-targets.mjs", "effect-guard.mjs", "model-routing-override-message.mjs", "off-record-gate.mjs", "onepassword.mjs", "patch-targets.mjs", "precompact-publisher.mjs", "precompact-restore.mjs", "private-tags.mjs", "regular-file.mjs", "research-gate.mjs", "sandbox-guard.mjs", "secret-audit.mjs", "secret-command.cjs", "secret-hook.mjs", "secret-literals.mjs", "secret-mask.mjs", "secret-store.mjs", "secret-substitute.mjs", "session-guard.mjs", "skill-curator-lock.mjs", "shell-options.mjs", "shell-parse.mjs", "shell-wrappers.mjs", "skill-entitlements.mjs", "skill-state-gates.mjs", "skill-states.mjs", "state-root.mjs", "stdin.mjs", "tool-groups.mjs", "tool-output-redact.mjs", "utf8-bom.mjs", "windows-search.mjs", "wishlist.mjs", "whats-new-manifest.mjs", "whats-new-notice.mjs", "work-context.mjs", "workflow-profile-runtime.mjs", "workflow-stage-prompts.mjs"];
/**
 * Detect whether a hook command belongs to oh-my-claudecode.
 *
 * Recognition strategy (any match is sufficient):
 * 1. Command path contains "oh-my-claudecode"
 * 2. Command references a known OMC hook filename inside .claude/hooks/
 *
 * @param command - The hook command string
 * @returns true if the command belongs to OMC
 */
export declare function isOmcHook(command: string): boolean;
/**
 * Check if the current Node.js version meets the minimum requirement
 */
export declare function checkNodeVersion(): {
    valid: boolean;
    current: number;
    required: number;
};
/**
 * Check if Claude Code is installed
 * Uses 'where' on Windows, 'which' on Unix
 */
export declare function isClaudeInstalled(): boolean;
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
export declare function isRunningAsPlugin(): boolean;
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
export declare function isProjectScopedPlugin(): boolean;
export type HookEntry = {
    type: string;
    command: string;
};
export type HookGroup = {
    matcher?: string;
    hooks: HookEntry[];
};
export declare const STANDALONE_HOOK_TEMPLATE_FILES: readonly ["keyword-detector.mjs", "session-start.mjs", "session-end.mjs", "pre-tool-use.mjs", "post-tool-use.mjs", "post-tool-use-failure.mjs", "persistent-mode.mjs", "code-simplifier.mjs", "skill-state-expansion.mjs"];
export declare function provisionStandaloneStateLockBridge(packageDir: string, targetPath: string): void;
export declare function provisionStandaloneEscalationStartBridge(packageDir: string, targetPath: string): void;
export declare function provisionStandaloneOpenClawWakeBridge(packageDir: string, targetPath: string): void;
export declare function mergeHookGroups(eventType: string, existingGroups: HookGroup[], newOmcGroups: HookGroup[], options: {
    force?: boolean;
    forceHooks?: boolean;
    allowPluginHookRefresh?: boolean;
}, log: (msg: string) => void, result: InstallResult): HookGroup[];
/**
 * Remove stale OMC agents only when their exact raw bytes match the bounded,
 * release-authenticated historical inventory and their basename is absent from
 * both the resolved active payload and the current package. All uncertain ownership
 * and filesystem states preserve.
 */
export declare function cleanupStaleAgents(log: (msg: string) => void): string[];
/**
 * Remove standalone plugin duplicates only when an active payload still exposes
 * the basename and the standalone file exactly matches authenticated history.
 */
export declare function prunePluginDuplicateAgents(log: (msg: string) => void): string[];
/**
 * Remove stale OMC-created skill directories from the config skills directory.
 *
 * Similar to cleanupStaleAgents but for skill directories. Removes directories
 * that contain a SKILL.md with OMC frontmatter but are no longer shipped by
 * the current package version. User-created skills are preserved.
 */
export declare function cleanupStaleSkills(log: (msg: string) => void, options?: {
    safeStandaloneNames?: boolean;
}): string[];
/**
 * Remove standalone skill directories that duplicate plugin-provided skills.
 *
 * When the plugin is the canonical skill source, standalone copies in
 * ~/.claude/skills/ from a prior `omc setup` cause every command to appear
 * twice (#2252). This function removes standalone copies whose SKILL.md
 * content-hashes match any installed plugin version, preserving user-authored
 * skills that happen to share a name.
 */
export declare function prunePluginDuplicateSkills(log: (msg: string) => void): string[];
export declare function getInstalledOmcPluginRoots(): string[];
export declare function validatePluginCachePayload(root: string): {
    valid: boolean;
    errors: string[];
};
/**
 * `totalBytes` counts every compacted shim; `contextBytes` counts only the shims
 * of model-invocable skills, which are the ones that enter model context.
 */
export declare function compactPluginSkillPayload(targetRoot: string): {
    compacted: number;
    totalBytes: number;
    contextBytes: number;
    errors: string[];
};
export declare function copyPluginSyncPayload(sourceRoot: string, targetRoots: string[]): {
    synced: boolean;
    errors: string[];
};
export declare function syncInstalledPluginPayload(): {
    synced: boolean;
    errors: string[];
    sourceRoot: string | null;
    targetRoots: string[];
};
/**
 * Detect whether an installed Claude Code plugin already provides OMC agent
 * markdown files, so the legacy ~/.claude/agents copy can be skipped.
 */
export declare function hasPluginProvidedAgentFiles(): boolean;
export declare function hasPluginProvidedSkillFiles(): boolean;
export declare function hasPluginProvidedHookFiles(): boolean;
export declare function hasEnabledOmcPlugin(): boolean;
/** Digests OMC may own in a skill directory: the marker's records and the digests of the bundled skill's files. */
export declare function ownedSkillSums(skillDir: string, sourceDir: string | null): Set<string>;
/**
 * Extract the embedded OMC version from a CLAUDE.md file.
 *
 * Primary source of truth is the injected `<!-- OMC:VERSION:x.y.z -->` marker.
 * Falls back to legacy headings that may include a version string inline.
 */
export declare function extractOmcVersionFromClaudeMd(content: string): string | null;
/**
 * Keep persisted setup metadata in sync with the installed OMC runtime version.
 *
 * This intentionally updates only already-configured users by default so
 * installer/reconciliation flows do not accidentally mark fresh installs as if
 * the interactive setup wizard had been completed.
 */
export declare function syncPersistedSetupVersion(options?: {
    configPath?: string;
    claudeMdPath?: string;
    version?: string;
    onlyIfConfigured?: boolean;
}): boolean;
/**
 * Install OMC agents, commands, skills, and hooks
 */
export declare function install(options?: InstallOptions): InstallResult;
/**
 * Check if OMC is already installed
 */
export declare function isInstalled(): boolean;
/**
 * Get installation info
 */
export declare function getInstallInfo(): {
    version: string;
    installedAt: string;
    method: string;
} | null;
