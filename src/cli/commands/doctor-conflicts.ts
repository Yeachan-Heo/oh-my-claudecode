/**
 * Conflict diagnostic command
 * Scans for and reports plugin coexistence issues.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { isOmcHook } from '../../installer/index.js';
import { analyzeLegacyClaudeMd, decodeClaudeMdUtf8 } from '../../installer/claude-md-analysis.js';
import { isClaudeMdEnabledInConfig } from '../../installer/claude-md-transaction.js';
import { colors } from '../utils/formatting.js';
import { getSkillsDir, listBuiltinSkillNames } from '../../features/builtin-skills/skills.js';
import { inspectUnifiedMcpRegistrySync } from '../../installer/mcp-registry.js';
import { findWorkspaceRoot, WORKSPACE_MARKER } from '../../lib/worktree-paths.js';
import { evaluatePolicyState } from '../../policy/state.js';
import type { PolicyFinding } from '../../policy/types.js';

function hasActiveOmcPluginForDiagnostics(): boolean {
  if (process.env.CLAUDE_PLUGIN_ROOT?.trim()) return true;
  const settingsPath = join(getClaudeConfigDir(), 'settings.json');
  if (!existsSync(settingsPath)) return false;
  try {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    for (const candidate of [settings.enabledPlugins, settings.plugins]) {
      if (Array.isArray(candidate) && candidate.some((id) => typeof id === 'string' && id.toLowerCase().includes('oh-my-claudecode'))) return true;
      if (candidate && typeof candidate === 'object' && Object.entries(candidate as Record<string, unknown>).some(([id, value]) => id.toLowerCase().includes('oh-my-claudecode') && value !== false)) return true;
    }
  } catch { /* malformed settings are not proof of an active plugin */ }
  return false;
}

export interface WorkspaceMarkerStatus {
  /** Absolute path to the directory containing .omc-workspace, or null if absent. */
  markerRoot: string | null;
  /** True when OMC_STATE_DIR env var is set. */
  stateDirEnvSet: boolean;
  /** Value of OMC_STATE_DIR, or null when unset. */
  stateDirEnvValue: string | null;
  /** When both OMC_STATE_DIR and .omc-workspace are active, this is true (warn: OMC_STATE_DIR wins). */
  precedenceConflict: boolean;
}

export interface ConflictReport {
  hookConflicts: { event: string; command: string; isOmc: boolean }[];
  claudeMdStatus: {
    hasMarkers: boolean;
    hasUserContent: boolean;
    path: string;
    companionFile?: string;
    files: ClaudeMdFileStatus[];
    dirtyFiles: string[];
    exactLegacyPaths: string[];
    manualReviewPaths: string[];
    /** True when .omc-config.json sets claudeMdEnabled to false (OMC does not manage CLAUDE.md). */
    managementDisabled: boolean;
  } | null;
  legacySkills: { name: string; path: string }[];
  envFlags: { disableOmc: boolean; skipHooks: string[] };
  configIssues: { unknownFields: string[] };
  windowsUnsafePluginHooks: { pluginRoot: string; event: string; command: string }[];
  mcpRegistrySync: ReturnType<typeof inspectUnifiedMcpRegistrySync>;
  workspaceMarker: WorkspaceMarkerStatus;
  /** The findings of .omc/policy.jsonc, present only when OMC_POLICY=1. `missing` names a directory with no policy file, so nothing was checked; `error` names a policy file that cannot be read. */
  policy?: { findings: PolicyFinding[]; missing?: boolean; error?: string };
  hasConflicts: boolean;
}

export interface ClaudeMdFileStatus {
  path: string;
  hasMarkers: boolean;
  hasUserContent: boolean;
  markerState: 'none' | 'complete' | 'corrupt' | 'symlink' | 'unreadable' | 'invalid-utf8';
  exactLegacy: boolean;
  manualReview: boolean;
}
/**
 * Collect hook entries from a single settings.json file.
 */
function collectHooksFromSettings(settingsPath: string): ConflictReport['hookConflicts'] {
  const conflicts: ConflictReport['hookConflicts'] = [];

  if (!existsSync(settingsPath)) {
    return conflicts;
  }

  try {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    const hooks = settings.hooks || {};

    // Hook events to check
    const hookEvents = [
      'PreToolUse',
      'PostToolUse',
      'Stop',
      'SessionStart',
      'SessionEnd',
      'UserPromptSubmit'
    ];

    for (const event of hookEvents) {
      if (hooks[event] && Array.isArray(hooks[event])) {
        const eventHookGroups = hooks[event] as Array<{ hooks?: Array<{ type?: string; command?: string }> }>;
        for (const group of eventHookGroups) {
          if (!group.hooks || !Array.isArray(group.hooks)) continue;
          for (const hook of group.hooks) {
            if (hook.type === 'command' && hook.command) {
              conflicts.push({ event, command: hook.command, isOmc: isOmcHook(hook.command) });
            }
          }
        }
      }
    }
  } catch (_error) {
    // Ignore parse errors, will be reported separately
  }

  return conflicts;
}

/**
 * Check for hook conflicts in profile settings (~/.claude/settings.json),
 * project settings (./.claude/settings.json), and project-local settings
 * (./.claude/settings.local.json).
 */
export function checkHookConflicts(): ConflictReport['hookConflicts'] {
  const profileSettingsPath = join(getClaudeConfigDir(), 'settings.json');
  const projectSettingsPath = join(process.cwd(), '.claude', 'settings.json');
  const localSettingsPath = join(process.cwd(), '.claude', 'settings.local.json');

  const profileHooks = collectHooksFromSettings(profileSettingsPath);
  const projectHooks = collectHooksFromSettings(projectSettingsPath);
  const localHooks = collectHooksFromSettings(localSettingsPath);

  // Deduplicate by event+command (same hook in multiple files should appear once)
  const seen = new Set<string>();
  const merged: ConflictReport['hookConflicts'] = [];

  for (const hook of [...localHooks, ...projectHooks, ...profileHooks]) {
    const key = `${hook.event}::${hook.command}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(hook);
    }
  }

  return merged;
}

function isWindowsUnsafePluginHookCommand(command: string): boolean {
  return command.includes('find-node.sh')
    || command.includes('/bin/sh')
    || /^sh\s/.test(command);
}

/**
 * Native Windows cannot execute plugin hooks that still route through sh/find-node.
 * Detect stale cache manifests so doctor can point users at setup/update repair
 * instead of reporting a generic hook conflict.
 */
export function checkWindowsUnsafePluginHooks(): ConflictReport['windowsUnsafePluginHooks'] {
  if (process.platform !== 'win32') {
    return [];
  }

  const roots = [process.env.CLAUDE_PLUGIN_ROOT, ...readInstalledPluginRoots()]
    .filter((root): root is string => typeof root === 'string' && root.length > 0);
  const seenRoots = new Set<string>();
  const unsafe: ConflictReport['windowsUnsafePluginHooks'] = [];

  for (const pluginRoot of roots) {
    if (seenRoots.has(pluginRoot)) continue;
    seenRoots.add(pluginRoot);

    const hooksJsonPath = join(pluginRoot, 'hooks', 'hooks.json');
    if (!existsSync(hooksJsonPath)) continue;

    try {
      const parsed = JSON.parse(readFileSync(hooksJsonPath, 'utf-8')) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string; args?: unknown }> }>>;
      };

      for (const [event, groups] of Object.entries(parsed.hooks ?? {})) {
        for (const group of groups) {
          for (const hook of group.hooks ?? []) {
            if (hook.type !== 'command' || typeof hook.command !== 'string') continue;
            const argText = Array.isArray(hook.args)
              ? hook.args.filter((item): item is string => typeof item === 'string').join(' ')
              : '';
            const invocation = `${hook.command} ${argText}`.trim();
            if (isWindowsUnsafePluginHookCommand(invocation)) {
              unsafe.push({ pluginRoot, event, command: invocation });
            }
          }
        }
      }
    } catch {
      // Ignore unreadable manifests; doctor should remain best-effort.
    }
  }

  return unsafe;
}

interface ClaudeMdReadResult {
  status: ClaudeMdFileStatus;
  references: string[];
}

function hasOutsideUserContent(
  content: string,
  outsideRanges: readonly { start: number; end: number }[],
  excludedRanges: readonly { start: number; end: number }[] = [],
): boolean {
  for (const outside of outsideRanges) {
    let remaining = [outside];
    for (const excluded of excludedRanges) {
      const next: { start: number; end: number }[] = [];
      for (const range of remaining) {
        if (excluded.end <= range.start || excluded.start >= range.end) {
          next.push(range);
          continue;
        }
        if (range.start < excluded.start) next.push({ start: range.start, end: excluded.start });
        if (excluded.end < range.end) next.push({ start: excluded.end, end: range.end });
      }
      remaining = next;
    }
    if (remaining.some(range => content.slice(range.start, range.end).trim().length > 0)) return true;
  }
  return false;
}

function directClaudeMdReferences(content: string, configDir: string): string[] {
  const references = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    if (/^@CLAUDE-[A-Za-z0-9][A-Za-z0-9_-]*\.md$/i.test(line)) {
      references.add(join(configDir, line.slice(1)));
    }
  }
  return [...references].sort();
}
function pathExistsWithoutFollowingSymlinks(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}


function inspectClaudeMdFile(filePath: string, configDir: string, isMain: boolean): ClaudeMdReadResult {
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch {
    return {
      status: { path: filePath, hasMarkers: false, hasUserContent: false, markerState: 'unreadable', exactLegacy: false, manualReview: false },
      references: []
    };
  }
  if (stats.isSymbolicLink()) {
    return {
      status: { path: filePath, hasMarkers: false, hasUserContent: false, markerState: 'symlink', exactLegacy: false, manualReview: false },
      references: []
    };
  }
  if (!stats.isFile()) {
    return {
      status: { path: filePath, hasMarkers: false, hasUserContent: false, markerState: 'unreadable', exactLegacy: false, manualReview: false },
      references: []
    };
  }

  let bytes: Buffer;
  try {
    bytes = readFileSync(filePath);
  } catch {
    return {
      status: { path: filePath, hasMarkers: false, hasUserContent: false, markerState: 'unreadable', exactLegacy: false, manualReview: false },
      references: []
    };
  }

  let content: string;
  try {
    content = decodeClaudeMdUtf8(bytes, filePath);
  } catch {
    return {
      status: { path: filePath, hasMarkers: false, hasUserContent: false, markerState: 'invalid-utf8', exactLegacy: false, manualReview: false },
      references: []
    };
  }

  const analysis = analyzeLegacyClaudeMd(content);
  const corrupt = analysis.markers.state === 'corrupt';
  return {
    status: {
      path: filePath,
      hasMarkers: analysis.markers.state === 'complete',
      hasUserContent: corrupt
        ? content.trim().length > 0
        : hasOutsideUserContent(content, analysis.markers.outsideRanges, analysis.exactMatches),
      markerState: analysis.markers.state,
      exactLegacy: analysis.exactMatches.length > 0,
      manualReview: corrupt || analysis.manualFindings.length > 0
    },
    references: isMain ? directClaudeMdReferences(content, configDir) : []
  };
}

function genericClaudeMdFiles(configDir: string): string[] {
  try {
    return readdirSync(configDir)
      .filter(name => /^CLAUDE-.+\.md$/i.test(name) && name.toLowerCase() !== 'claude-omc.md')
      .sort()
      .map(name => join(configDir, name));
  } catch {
    return [];
  }
}

/** Analyze main and companion CLAUDE files without following symlinks. */
export function checkClaudeMdStatus(): ConflictReport['claudeMdStatus'] {
  const configDir = getClaudeConfigDir();
  const claudeMdPath = join(configDir, 'CLAUDE.md');
  const activePath = join(configDir, 'CLAUDE-omc.md');
  const genericPaths = genericClaudeMdFiles(configDir);
  const mainExists = pathExistsWithoutFollowingSymlinks(claudeMdPath);
  const managementDisabled = !isClaudeMdEnabledInConfig(configDir);
  if (!mainExists && !pathExistsWithoutFollowingSymlinks(activePath) && genericPaths.length === 0) {
    // No guide on disk: stay silent unless the user deliberately opted out, so the opt-out stays visible.
    return managementDisabled
      ? { hasMarkers: false, hasUserContent: false, path: claudeMdPath, files: [], dirtyFiles: [], exactLegacyPaths: [], manualReviewPaths: [], managementDisabled }
      : null;
  }

  const main = mainExists ? inspectClaudeMdFile(claudeMdPath, configDir, true) : null;
  const candidatePaths: string[] = [...(mainExists ? [claudeMdPath] : []), activePath, ...(main?.references ?? []), ...genericPaths];
  const seen = new Set<string>();
  const files: ClaudeMdFileStatus[] = [];
  for (const filePath of candidatePaths) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    if (filePath !== claudeMdPath && !pathExistsWithoutFollowingSymlinks(filePath)) continue;
    files.push(filePath === claudeMdPath ? main!.status : inspectClaudeMdFile(filePath, configDir, false).status);
  }

  const markerFile = files.find(file => file.hasMarkers);
  const companionFile = markerFile
    ? markerFile.path === claudeMdPath ? undefined : markerFile.path
    : main?.references[0];
  return {
    hasMarkers: markerFile !== undefined,
    hasUserContent: files.some(file => file.hasUserContent),
    path: claudeMdPath,
    companionFile,
    files,
    dirtyFiles: files.filter(file => file.hasUserContent).map(file => file.path),
    exactLegacyPaths: files.filter(file => file.exactLegacy).map(file => file.path),
    manualReviewPaths: files.filter(file => file.manualReview || file.markerState === 'symlink' || file.markerState === 'unreadable' || file.markerState === 'invalid-utf8').map(file => file.path),
    managementDisabled
  };
}

/**
 * Check environment flags that affect OMC behavior
 */
export function checkEnvFlags(): ConflictReport['envFlags'] {
  const disableOmc = process.env.DISABLE_OMC === 'true' || process.env.DISABLE_OMC === '1';
  const skipHooks: string[] = [];

  if (process.env.OMC_SKIP_HOOKS) {
    skipHooks.push(...process.env.OMC_SKIP_HOOKS.split(',').map(h => h.trim()).filter(Boolean));
  }

  return { disableOmc, skipHooks };
}

const SETUP_FALLBACK_SKILL_NAMES = new Set(['omc-reference', 'wiki']);

function parseSemverLikeVersion(version: string): number[] | null {
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    return null;
  }

  return version.split(/[+-]/, 1)[0].split('.').map(part => Number.parseInt(part, 10));
}

function compareSemverLikeVersions(a: string, b: string): number {
  const parsedA = parseSemverLikeVersion(a);
  const parsedB = parseSemverLikeVersion(b);
  if (!parsedA || !parsedB) {
    return 0;
  }

  for (let index = 0; index < 3; index += 1) {
    const delta = parsedA[index] - parsedB[index];
    if (delta !== 0) {
      return delta;
    }
  }

  return 0;
}

function isValidSetupPluginRoot(pluginRoot: string): boolean {
  return existsSync(join(pluginRoot, 'docs', 'CLAUDE.md'));
}

function readInstalledPluginRoots(): string[] {
  const installedPluginsPath = join(getClaudeConfigDir(), 'plugins', 'installed_plugins.json');
  if (!existsSync(installedPluginsPath)) {
    return [];
  }

  try {
    const parsed = JSON.parse(readFileSync(installedPluginsPath, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [];
    }

    const plugins = 'plugins' in parsed
      && parsed.plugins
      && typeof parsed.plugins === 'object'
      && !Array.isArray(parsed.plugins)
      ? parsed.plugins as Record<string, unknown>
      : parsed as Record<string, unknown>;

    return Object.entries(plugins)
      .filter(([key]) => key.startsWith('oh-my-claudecode'))
      .flatMap(([, value]) => Array.isArray(value) ? value : [])
      .map(entry => entry && typeof entry === 'object' && 'installPath' in entry
        ? (entry as { installPath?: unknown }).installPath
        : null)
      .filter((installPath): installPath is string => typeof installPath === 'string' && installPath.length > 0);
  } catch {
    return [];
  }
}

function findLatestSiblingPluginRoot(pluginRoot: string): string | null {
  const cacheBase = dirname(pluginRoot);
  if (!existsSync(cacheBase)) {
    return null;
  }

  try {
    return readdirSync(cacheBase)
      .filter(entry => parseSemverLikeVersion(entry))
      .map(entry => join(cacheBase, entry))
      .filter(isValidSetupPluginRoot)
      .sort((a, b) => compareSemverLikeVersions(basename(b), basename(a)))[0] || null;
  } catch {
    return null;
  }
}

function getSetupFallbackCanonicalSkillPaths(baseName: string): string[] {
  const currentSkillsDir = getSkillsDir();
  const currentPluginRoot = dirname(currentSkillsDir);
  const roots = [
    currentPluginRoot,
    process.env.CLAUDE_PLUGIN_ROOT,
    ...readInstalledPluginRoots(),
  ].filter((root): root is string => typeof root === 'string' && root.length > 0);

  for (const root of [...roots]) {
    const latestSibling = findLatestSiblingPluginRoot(root);
    if (latestSibling) {
      roots.push(latestSibling);
    }
  }

  const seen = new Set<string>();
  return [
    join(currentSkillsDir, baseName, 'SKILL.md'),
    ...roots.flatMap(root => [join(root, 'skills', baseName, 'SKILL.md')]),
  ]
    .filter(path => {
      if (seen.has(path)) {
        return false;
      }
      seen.add(path);
      return true;
    });
}

function isSupportedSetupFallbackSkill(legacySkillsDir: string, entry: string, baseName: string): boolean {
  if (!SETUP_FALLBACK_SKILL_NAMES.has(baseName)) {
    return false;
  }

  // setup-claude-md.sh may sync the raw bundled wiki skill as a CLI fallback.
  // Keep the retired omc-reference fallback for already-installed 4.x upgrades.
  // Suppress only an exact byte-for-byte copy so real legacy collisions and
  // user-edited fallback copies still surface, even with the plugin active.
  if (entry.toLowerCase() !== baseName) {
    return false;
  }

  const installedSkillPath = join(legacySkillsDir, entry, 'SKILL.md');
  if (!existsSync(installedSkillPath)) {
    return false;
  }

  try {
    const installedContent = readFileSync(installedSkillPath);
    return getSetupFallbackCanonicalSkillPaths(baseName).some(canonicalSkillPath => (
      existsSync(canonicalSkillPath)
      && installedContent.equals(readFileSync(canonicalSkillPath))
    ));
  } catch {
    return false;
  }
}

const OMC_MANAGED_SKILL_MARKER = '.omc-managed';

function isVerifiedStandaloneManagedSkill(legacySkillsDir: string, entry: string, baseName: string): boolean {
  if (hasActiveOmcPluginForDiagnostics()) {
    return false;
  }
  if (entry.toLowerCase().endsWith('.md')) {
    return false;
  }

  const skillDir = join(legacySkillsDir, entry);
  const markerPath = join(skillDir, OMC_MANAGED_SKILL_MARKER);
  const installedSkillPath = join(skillDir, 'SKILL.md');
  if (!existsSync(markerPath) || !existsSync(installedSkillPath)) {
    return false;
  }

  const canonicalNames = new Set<string>([baseName]);
  if (baseName.startsWith('omc-')) {
    canonicalNames.add(baseName.slice('omc-'.length));
  }
  const canonicalPaths = Array.from(canonicalNames).flatMap((name: string) => getSetupFallbackCanonicalSkillPaths(name));
  try {
    const installedContent = readFileSync(installedSkillPath, 'utf-8');
    return canonicalPaths.some((canonicalSkillPath: string) => (
      existsSync(canonicalSkillPath)
      && installedContent === readFileSync(canonicalSkillPath, 'utf-8')
    ));
  } catch {
    return false;
  }
}

/**
 * Check for legacy curl-installed skills that collide with plugin skill names.
 * Only flags skills whose names match actual installed plugin skills, avoiding
 * false positives for user's custom skills.
 */
export function checkLegacySkills(): ConflictReport['legacySkills'] {
  const legacySkillsDir = join(getClaudeConfigDir(), 'skills');
  if (!existsSync(legacySkillsDir)) return [];

  const collisions: ConflictReport['legacySkills'] = [];
  try {
    const pluginSkillNames = new Set(
      listBuiltinSkillNames({ includeAliases: true }).map(n => n.toLowerCase())
    );
    const entries = readdirSync(legacySkillsDir);
    for (const entry of entries) {
      // Match .md files or directories whose name collides with a plugin skill
      const baseName = entry.replace(/\.md$/i, '').toLowerCase();
      if (pluginSkillNames.has(baseName)) {
        if (isVerifiedStandaloneManagedSkill(legacySkillsDir, entry, baseName)) {
          continue;
        }
        if (isSupportedSetupFallbackSkill(legacySkillsDir, entry, baseName)) {
          continue;
        }
        collisions.push({ name: baseName, path: join(legacySkillsDir, entry) });
      }
    }
  } catch {
    // Ignore read errors
  }
  return collisions;
}

/**
 * Check for unknown fields in config files
 */
export function checkConfigIssues(): ConflictReport['configIssues'] {
  const unknownFields: string[] = [];
  const configPath = join(getClaudeConfigDir(), '.omc-config.json');

  if (!existsSync(configPath)) {
    return { unknownFields };
  }

  try {
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));

    // Known top-level fields from the current config surfaces:
    // - PluginConfig (src/shared/types.ts)
    // - OMCConfig (src/features/auto-update.ts)
    // - direct .omc-config.json readers/writers (notifications, auto-invoke,
    //   delegation enforcement, omc-setup team config)
    // - preserved legacy compatibility keys that still appear in user configs
    const knownFields = new Set([
      // PluginConfig fields
      'agents',
      'features',
      'mcpServers',
      'permissions',
      'magicKeywords',
      'routing',
      // OMCConfig fields (from auto-update.ts / omc-setup)
      'silentAutoUpdate',
      'configuredAt',
      'configVersion',
      'taskTool',
      'taskToolConfig',
      // 'defaultExecutionMode' intentionally NOT known: ultrawork and the
      // generic execution-mode routing were removed in 5.0.0 and no runtime
      // reads this key. A persisted value is stale and should surface here.
      'bashHistory',
      'agentTiers',
      'setupCompleted',
      'setupVersion',
      'pendingLegacyMigration',
      'stopHookCallbacks',
      'notifications',
      'notificationProfiles',
      'notificationConsent',
      'hudEnabled',
      'starReminder',
      'claudeMdEnabled',
      'autoUpgradePrompt',
      'nodeBinary',
      // Direct config readers / writers outside OMCConfig
      'customIntegrations',
      'delegationEnforcementLevel',
      'enforcementLevel',
      'autoInvoke',
      'team',
    ]);

    for (const field of Object.keys(config)) {
      if (!knownFields.has(field)) {
        unknownFields.push(field);
      }
    }
  } catch (_error) {
    // Ignore parse errors
  }

  return { unknownFields };
}

/**
 * Check for .omc-workspace marker presence and OMC_STATE_DIR precedence.
 *
 * Reports:
 *  - Whether a .omc-workspace marker was found (and where).
 *  - Whether OMC_STATE_DIR is set.
 *  - When both are set, emits a precedenceConflict flag (OMC_STATE_DIR wins per
 *    the resolution-order principle: OMC_STATE_DIR > .omc-workspace > git > cwd).
 */
export function checkWorkspaceMarker(): WorkspaceMarkerStatus {
  const markerRoot = findWorkspaceRoot();
  const stateDirEnvValue = process.env.OMC_STATE_DIR && process.env.OMC_STATE_DIR.trim()
    ? process.env.OMC_STATE_DIR.trim()
    : null;
  const stateDirEnvSet = stateDirEnvValue !== null;
  const precedenceConflict = stateDirEnvSet && markerRoot !== null;

  return { markerRoot, stateDirEnvSet, stateDirEnvValue, precedenceConflict };
}

/** The findings of the policy file of the working directory; a file that cannot be read is reported as `error`, and a directory without one as `missing`. */
function policyForReport(): NonNullable<ConflictReport['policy']> {
  try {
    const state = evaluatePolicyState(process.cwd());
    return state === null ? { findings: [], missing: true } : { findings: state.findings };
  } catch (error) {
    return { findings: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Run complete conflict check
 */
export function runConflictCheck(): ConflictReport {
  const hookConflicts = checkHookConflicts();
  const claudeMdStatus = checkClaudeMdStatus();
  const legacySkills = checkLegacySkills();
  const envFlags = checkEnvFlags();
  const configIssues = checkConfigIssues();
  const windowsUnsafePluginHooks = checkWindowsUnsafePluginHooks();
  const mcpRegistrySync = inspectUnifiedMcpRegistrySync();
  const workspaceMarker = checkWorkspaceMarker();
  // Policy findings join the report only when OMC_POLICY is 1; they are then conflicts like the others.
  const policy = process.env.OMC_POLICY === '1' ? policyForReport() : undefined;

  // Determine if there are actual conflicts
  const hasConflicts =
    hookConflicts.some(h => !h.isOmc) || // Non-OMC hooks present
    (policy !== undefined && (policy.findings.length > 0 || policy.error !== undefined)) || // The policy file has findings or cannot be read
    legacySkills.length > 0 || // Legacy skills colliding with plugin
    envFlags.disableOmc || // OMC is disabled
    envFlags.skipHooks.length > 0 || // Hooks are being skipped
    configIssues.unknownFields.length > 0 || // Unknown config fields
    windowsUnsafePluginHooks.length > 0 || // Stale plugin hooks still use sh/find-node on Windows
    mcpRegistrySync.claudeMissing.length > 0 ||
    mcpRegistrySync.claudeMismatched.length > 0 ||
    mcpRegistrySync.codexMissing.length > 0 ||
    mcpRegistrySync.codexMismatched.length > 0 ||
    (claudeMdStatus !== null && (claudeMdStatus.exactLegacyPaths.length > 0 || claudeMdStatus.manualReviewPaths.length > 0));
    // Note: Missing OMC markers is informational (normal for fresh install), not a conflict
    // Note: workspaceMarker.precedenceConflict is a WARN, not a hard conflict

  return {
    hookConflicts,
    claudeMdStatus,
    legacySkills,
    envFlags,
    configIssues,
    windowsUnsafePluginHooks,
    mcpRegistrySync,
    workspaceMarker,
    ...(policy === undefined ? {} : { policy }),
    hasConflicts
  };
}

/**
 * Format report for display
 */
export function formatReport(report: ConflictReport, json: boolean): string {
  if (json) {
    return JSON.stringify(report, null, 2);
  }

  // Human-readable format
  const lines: string[] = [];

  lines.push('');
  lines.push(colors.bold('🔍 Oh-My-ClaudeCode Conflict Diagnostic'));
  lines.push(colors.gray('━'.repeat(60)));
  lines.push('');

  // Hook conflicts
  if (report.hookConflicts.length > 0) {
    lines.push(colors.bold('📌 Hook Configuration'));
    lines.push('');
    for (const hook of report.hookConflicts) {
      const status = hook.isOmc ? colors.green('✓ OMC') : colors.yellow('⚠ Other');
      lines.push(`  ${hook.event.padEnd(20)} ${status}`);
      lines.push(`    ${colors.gray(hook.command)}`);
    }
    lines.push('');
  } else {
    lines.push(colors.bold('📌 Hook Configuration'));
    lines.push(`  ${colors.gray('No hooks configured')}`);
    lines.push('');
  }

  // CLAUDE.md status
  if (report.claudeMdStatus) {
    lines.push(colors.bold('📄 CLAUDE.md Status'));
    lines.push('');

    if (report.claudeMdStatus.hasMarkers) {
      if (report.claudeMdStatus.managementDisabled) {
        lines.push(`  ${colors.blue('ℹ')} Global CLAUDE.md management is disabled (claudeMdEnabled is false in .omc-config.json)`);
      }
      if (report.claudeMdStatus.companionFile) {
        lines.push(`  ${colors.green('✓')} OMC markers found in companion file`);
        lines.push(`    ${colors.gray(`Companion: ${report.claudeMdStatus.companionFile}`)}`);
      } else {
        lines.push(`  ${colors.green('✓')} OMC markers present`);
      }
      if (report.claudeMdStatus.dirtyFiles.length > 0) {
        lines.push(`  ${colors.green('✓')} User content outside managed ranges: ${report.claudeMdStatus.dirtyFiles.join(', ')}`);
      }
    } else if (report.claudeMdStatus.managementDisabled) {
      lines.push(`  ${colors.blue('ℹ')} No OMC markers found (claudeMdEnabled is false in .omc-config.json; OMC does not manage CLAUDE.md)`);
    } else {
      lines.push(`  ${colors.yellow('⚠')} No OMC markers found`);
      lines.push(`    ${colors.gray('Run /oh-my-claudecode:omc-setup to add markers to the selected guide')}`);
      if (report.claudeMdStatus.dirtyFiles.length > 0) {
        lines.push(`  ${colors.blue('ℹ')} User content present: ${report.claudeMdStatus.dirtyFiles.join(', ')}`);
      }
    }
    lines.push(`  ${colors.gray(`Path: ${report.claudeMdStatus.path}`)}`);
    if (report.claudeMdStatus.exactLegacyPaths.length > 0) {
      lines.push(`  ${colors.yellow('⚠')} Exact legacy guide content: ${report.claudeMdStatus.exactLegacyPaths.join(', ')}`);
      if (report.claudeMdStatus.managementDisabled) {
        lines.push(`    ${colors.gray('Setup cleanup is skipped while claudeMdEnabled is false: re-enable claudeMdEnabled in .omc-config.json, or remove the legacy content manually.')}`);
      } else {
        lines.push(`    ${colors.gray('Run /oh-my-claudecode:omc-setup for coordinator-backed cleanup with a verified backup.')}`);
      }
    }
    if (report.claudeMdStatus.manualReviewPaths.length > 0) {
      lines.push(`  ${colors.yellow('⚠')} Inspection-only review required: ${report.claudeMdStatus.manualReviewPaths.join(', ')}`);
      lines.push(`    ${colors.gray('Manual, corrupt, symlinked, unreadable, or invalid UTF-8 files are never deleted automatically.')}`);
    }
    lines.push('');
  } else {
    lines.push(colors.bold('📄 CLAUDE.md Status'));
    lines.push(`  ${colors.gray('No CLAUDE.md found')}`);
    lines.push('');
  }

  // Environment flags
  lines.push(colors.bold('🔧 Environment Flags'));
  lines.push('');
  if (report.envFlags.disableOmc) {
    lines.push(`  ${colors.red('✗')} DISABLE_OMC is set - OMC is disabled`);
  } else {
    lines.push(`  ${colors.green('✓')} DISABLE_OMC not set`);
  }

  if (report.envFlags.skipHooks.length > 0) {
    lines.push(`  ${colors.yellow('⚠')} OMC_SKIP_HOOKS: ${report.envFlags.skipHooks.join(', ')}`);
  } else {
    lines.push(`  ${colors.green('✓')} No hooks are being skipped`);
  }
  lines.push('');

  // Legacy skills
  if (report.legacySkills.length > 0) {
    lines.push(colors.bold('📦 Legacy Skills'));
    lines.push('');
    lines.push(`  ${colors.yellow('⚠')} Skills colliding with plugin skill names:`);
    for (const skill of report.legacySkills) {
      lines.push(`    - ${skill.name} ${colors.gray(`(${skill.path})`)}`);
    }
    lines.push(`    ${colors.gray('These legacy files shadow plugin skills. Remove them or rename to avoid conflicts.')}`);
    lines.push('');
  }

  // Windows plugin hook portability
  if (report.windowsUnsafePluginHooks.length > 0) {
    lines.push(colors.bold('🪟 Windows Plugin Hooks'));
    lines.push('');
    lines.push(`  ${colors.yellow('⚠')} Plugin hooks still route through sh/find-node on native Windows:`);
    for (const hook of report.windowsUnsafePluginHooks) {
      lines.push(`    - ${hook.event} ${colors.gray(`(${hook.pluginRoot})`)}`);
      lines.push(`      ${colors.gray(hook.command)}`);
    }
    lines.push(`    ${colors.gray('Run /oh-my-claudecode:omc-setup or update/reinstall the plugin to rewrite hooks to direct node run.cjs commands.')}`);
    lines.push('');
  }

  // Config issues
  if (report.configIssues.unknownFields.length > 0) {
    lines.push(colors.bold('⚙️  Configuration Issues'));
    lines.push('');
    lines.push(`  ${colors.yellow('⚠')} Unknown fields in .omc-config.json:`);
    for (const field of report.configIssues.unknownFields) {
      lines.push(`    - ${field}`);
    }
    lines.push('');
  }

  // Unified MCP registry sync
  lines.push(colors.bold('🧩 Unified MCP Registry'));
  lines.push('');
  if (!report.mcpRegistrySync.registryExists) {
    lines.push(`  ${colors.gray('No unified MCP registry found')}`);
    lines.push(`    ${colors.gray(`Expected path: ${report.mcpRegistrySync.registryPath}`)}`);
  } else if (report.mcpRegistrySync.serverNames.length === 0) {
    lines.push(`  ${colors.gray('Registry exists but has no MCP servers')}`);
    lines.push(`    ${colors.gray(`Path: ${report.mcpRegistrySync.registryPath}`)}`);
  } else {
    lines.push(`  ${colors.green('✓')} Registry servers: ${report.mcpRegistrySync.serverNames.join(', ')}`);
    lines.push(`    ${colors.gray(`Registry: ${report.mcpRegistrySync.registryPath}`)}`);
    lines.push(`    ${colors.gray(`Claude MCP: ${report.mcpRegistrySync.claudeConfigPath}`)}`);
    lines.push(`    ${colors.gray(`Codex: ${report.mcpRegistrySync.codexConfigPath}`)}`);

    if (report.mcpRegistrySync.claudeMissing.length > 0) {
      lines.push(`  ${colors.yellow('⚠')} Missing from Claude MCP config: ${report.mcpRegistrySync.claudeMissing.join(', ')}`);
    } else if (report.mcpRegistrySync.claudeMismatched.length > 0) {
      lines.push(`  ${colors.yellow('⚠')} Mismatched in Claude MCP config: ${report.mcpRegistrySync.claudeMismatched.join(', ')}`);
    } else {
      lines.push(`  ${colors.green('✓')} Claude MCP config is in sync`);
    }

    if (report.mcpRegistrySync.codexMissing.length > 0) {
      lines.push(`  ${colors.yellow('⚠')} Missing from Codex config.toml: ${report.mcpRegistrySync.codexMissing.join(', ')}`);
    } else if (report.mcpRegistrySync.codexMismatched.length > 0) {
      lines.push(`  ${colors.yellow('⚠')} Mismatched in Codex config.toml: ${report.mcpRegistrySync.codexMismatched.join(', ')}`);
    } else {
      lines.push(`  ${colors.green('✓')} Codex config.toml is in sync`);
    }
  }
  lines.push('');

  // Workspace marker
  lines.push(colors.bold('🗂  Workspace Marker (.omc-workspace)'));
  lines.push('');
  const wm = report.workspaceMarker;
  if (wm.markerRoot) {
    lines.push(`  ${colors.green('✓')} ${WORKSPACE_MARKER} found`);
    lines.push(`    ${colors.gray(`Marker root: ${wm.markerRoot}`)}`);
  } else {
    lines.push(`  ${colors.gray('ℹ')} No ${WORKSPACE_MARKER} marker found (single-repo mode)`);
  }
  if (wm.stateDirEnvSet) {
    lines.push(`  ${colors.green('✓')} OMC_STATE_DIR is set: ${wm.stateDirEnvValue}`);
  } else {
    lines.push(`  ${colors.gray('ℹ')} OMC_STATE_DIR not set`);
  }
  if (wm.precedenceConflict) {
    lines.push(`  ${colors.yellow('⚠')} Both OMC_STATE_DIR and ${WORKSPACE_MARKER} are active.`);
    lines.push(`    ${colors.gray('OMC_STATE_DIR takes precedence (resolution order: OMC_STATE_DIR > .omc-workspace > git > cwd).')}`);
    lines.push(`    ${colors.gray('If you intended .omc-workspace to anchor state, unset OMC_STATE_DIR.')}`);
  }
  lines.push('');

  // Policy findings (OMC_POLICY=1)
  if (report.policy) {
    lines.push(colors.bold('📋 Policy (.omc/policy.jsonc)'));
    lines.push('');
    if (report.policy.error) {
      lines.push(`  ${colors.red('✗')} ${report.policy.error}`);
    } else if (report.policy.missing) {
      lines.push(`  ${colors.blue('ℹ')} No .omc/policy.jsonc in this directory, so nothing was checked`);
    } else if (report.policy.findings.length === 0) {
      lines.push(`  ${colors.green('✓')} No policy findings`);
    } else {
      for (const finding of report.policy.findings) {
        lines.push(`  ${colors.yellow('⚠')} ${finding.checkId} ${finding.ocPath}: ${finding.message}`);
      }
    }
    lines.push('');
  }

  // Summary
  lines.push(colors.gray('━'.repeat(60)));
  if (report.hasConflicts) {
    lines.push(`${colors.yellow('⚠')} Potential conflicts detected`);
    lines.push(`${colors.gray('Review the issues above and run /oh-my-claudecode:omc-setup if needed')}`);
  } else {
    lines.push(`${colors.green('✓')} No conflicts detected`);
    lines.push(`${colors.gray('OMC is properly configured')}`);
  }
  lines.push('');

  return lines.join('\n');
}

/**
 * Doctor conflicts command
 */
export async function doctorConflictsCommand(options: { json?: boolean }): Promise<number> {
  const report = runConflictCheck();
  console.log(formatReport(report, options.json ?? false));
  return report.hasConflicts ? 1 : 0;
}
