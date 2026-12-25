/**
 * Native tmux shell launch for omc
 * Launches Claude Code with tmux session management
 */

import { execFileSync, spawnSync } from 'child_process';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  copyFileSync,
  existsSync,
  lstatSync,
  linkSync,
  type Stats,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { createHash } from 'crypto';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../lib/file-lock.js';
import { resolvePluginDirArg } from '../lib/plugin-dir.js';
import {
  getClaudeJsonPathForConfigDir,
  getClaudeMcpConfigPath,
  isDefaultClaudeConfigDirPath,
  stripRetiredTeamMcpServers,
} from '../installer/mcp-registry.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { resolveLaunchProfileDir } from './commands/profile.js';
import {
  resolveLaunchPolicy,
  buildTmuxSessionName,
  buildTmuxShellCommand,
  buildTmuxShellCommandWithEnv,
  escapeForCmdSet,
  isNativeWindowsShell,
  wrapWithLoginShell,
  isClaudeAvailable,
  isTmuxAvailable,
  quoteShellArg,
  quoteForCmd,
  tmuxExec,
} from './tmux-utils.js';
import { configureTmuxClipboardForCurrentSession, configureTmuxClipboardForSession } from './tmux-clipboard.js';
import {
  ensureHerdrServer,
  herdrCreateWorkerTab,
  herdrCreateWorkspace,
  herdrCloseWorkspace,
  herdrClosePane,
  herdrRunPaneCommand,
} from '../team/herdr-session.js';
import { resolveTeamMultiplexer } from '../team/tmux-session.js';
import { OMC_PLUGIN_ROOT_ENV } from '../lib/env-vars.js';
import { OMC_CONFIG_FILE_REL } from '../lib/paths.js';
import { loadConfig } from '../config/loader.js';
import { listModelProfileNames } from '../config/model-profiles.js';
import { resolveHeadroomLaunch } from './commands/headroom.js';

// Flag mapping
const MADMAX_FLAG = '--madmax';
const YOLO_FLAG = '--yolo';
const CLAUDE_BYPASS_FLAG = '--dangerously-skip-permissions';
const NOTIFY_FLAG = '--notify';
const OPENCLAW_FLAG = '--openclaw';
const TELEGRAM_FLAG = '--telegram';
const DISCORD_FLAG = '--discord';
const SLACK_FLAG = '--slack';
const WEBHOOK_FLAG = '--webhook';
const MODEL_PROFILE_FLAG = '--model-profile';
const HEADROOM_FLAG = '--headroom';
const OMC_RUNTIME_DIRNAME = '.omc-launch';

function hasOmcMarkers(path: string): boolean {
  if (!existsSync(path)) return false;
  const content = readFileSync(path, 'utf-8');
  return content.includes('<!-- OMC:START -->') && content.includes('<!-- OMC:END -->');
}

function ensureMirroredPath(
  sourcePath: string,
  targetPath: string,
  options: { allowCopyFallback?: boolean } = {},
): void {
  if (!existsSync(sourcePath)) return;

  try {
    const sourceStat = statSync(sourcePath);
    const targetExists = existsSync(targetPath);
    if (targetExists) {
      const targetStat = lstatSync(targetPath);
      if (targetStat.isSymbolicLink()) {
        return;
      }
      rmSync(targetPath, { recursive: true, force: true });
    }

    if (sourceStat.isDirectory()) {
      symlinkSync(sourcePath, targetPath, process.platform === 'win32' ? 'junction' : 'dir');
      return;
    }

    symlinkSync(sourcePath, targetPath, 'file');
  } catch {
    if (options.allowCopyFallback === false) {
      return;
    }

    const sourceStat = statSync(sourcePath);
    if (sourceStat.isDirectory()) {
      // Resolve only the root: nested symlinks stay links, so a cycle cannot recurse.
      cpSync(realpathSync(sourcePath), targetPath, { recursive: true });
      return;
    }
    copyFileSync(sourcePath, targetPath);
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function jsonObjectField(value: Record<string, unknown> | null, key: string): Record<string, unknown> {
  const field = value?.[key];
  return isJsonObject(field) ? field : {};
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface OAuthCredentialCandidate {
  nested: boolean;
  expiresAt: number;
  fields: Record<string, unknown>;
}

interface CredentialFileInspection {
  exists: boolean;
  regularFile: boolean;
  readable: boolean;
  valid: boolean;
  parsed: Record<string, unknown> | null;
  candidate: OAuthCredentialCandidate | null;
  writePath: string | null;
}

const OAUTH_CREDENTIAL_FIELDS = [
  'accessToken',
  'refreshToken',
  'expiresAt',
  'scopes',
  'subscriptionType',
  'rateLimitTier',
  'organizationUuid',
  'accountUuid',
  'emailAddress',
  'email',
  'hasExtraUsageEnabled',
] as const;

function extractOAuthCandidate(parsed: Record<string, unknown>): OAuthCredentialCandidate | null {
  const inspect = (record: Record<string, unknown>, nested: boolean): OAuthCredentialCandidate | null => {
    const accessToken = record.accessToken;
    const expiresAt = record.expiresAt;
    if (typeof accessToken !== 'string' || accessToken.trim().length === 0) return null;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;

    const fields: Record<string, unknown> = {};
    for (const key of OAUTH_CREDENTIAL_FIELDS) {
      if (hasOwn(record, key)) fields[key] = record[key];
    }
    return { nested, expiresAt, fields };
  };

  if (isJsonObject(parsed.claudeAiOauth)) {
    const nestedCandidate = inspect(parsed.claudeAiOauth, true);
    if (nestedCandidate) return nestedCandidate;
  }
  return inspect(parsed, false);
}

function hasLinkableCredentials(inspection: CredentialFileInspection): boolean {
  if (inspection.candidate) return true;
  if (!inspection.parsed) return false;
  const source = isJsonObject(inspection.parsed.claudeAiOauth)
    ? inspection.parsed.claudeAiOauth
    : inspection.parsed;
  return typeof source.accessToken === 'string' && source.accessToken.trim().length > 0;
}

function resolveCredentialTarget(path: string): string | null {
  let current = resolve(path);
  const visited = new Set<string>();

  while (true) {
    if (visited.has(current)) throw new Error('Claude credential symlink chain contains a cycle');
    visited.add(current);

    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
    if (!stat.isSymbolicLink()) return current;
    const target = readlinkSync(current);
    current = isAbsolute(target) ? resolve(target) : resolve(dirname(current), target);
  }
}

function inspectCredentialFile(path: string): CredentialFileInspection {
  try {
    lstatSync(path);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return { exists: true, regularFile: false, readable: false, valid: false, parsed: null, candidate: null, writePath: null };
    }
    return { exists: false, regularFile: false, readable: false, valid: false, parsed: null, candidate: null, writePath: null };
  }

  let resolvedPath: string | null;
  try {
    resolvedPath = resolveCredentialTarget(path);
  } catch {
    return { exists: true, regularFile: false, readable: false, valid: false, parsed: null, candidate: null, writePath: null };
  }
  if (!resolvedPath) {
    return { exists: true, regularFile: false, readable: false, valid: false, parsed: null, candidate: null, writePath: null };
  }

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(resolvedPath);
  } catch {
    return { exists: true, regularFile: false, readable: false, valid: false, parsed: null, candidate: null, writePath: null };
  }
  if (!stat.isFile()) {
    return { exists: true, regularFile: false, readable: false, valid: false, parsed: null, candidate: null, writePath: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedPath, 'utf-8')) as unknown;
  } catch {
    return { exists: true, regularFile: true, readable: false, valid: false, parsed: null, candidate: null, writePath: resolvedPath };
  }

  if (!isJsonObject(parsed)) {
    return { exists: true, regularFile: true, readable: true, valid: false, parsed: null, candidate: null, writePath: resolvedPath };
  }

  return {
    exists: true,
    regularFile: true,
    readable: true,
    valid: true,
    parsed,
    candidate: extractOAuthCandidate(parsed),
    writePath: resolvedPath,
  };
}

function credentialExpiry(parsed: Record<string, unknown>): number | null {
  const source = isJsonObject(parsed.claudeAiOauth) ? parsed.claudeAiOauth : parsed;
  const expiresAt = source.expiresAt;
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : null;
}


/** True only when source and runtime can be proven to be the same account. */
function accountsProvenSame(
  sourceClaudeJson: Record<string, unknown> | null,
  runtimeClaudeJson: Record<string, unknown> | null,
): boolean {
  const sourceAccount = isJsonObject(sourceClaudeJson?.oauthAccount) ? sourceClaudeJson.oauthAccount : null;
  const runtimeAccount = isJsonObject(runtimeClaudeJson?.oauthAccount) ? runtimeClaudeJson.oauthAccount : null;
  if (!sourceAccount || !runtimeAccount) return false;

  const sourceUuid = typeof sourceAccount.accountUuid === 'string' ? sourceAccount.accountUuid.trim() : '';
  const runtimeUuid = typeof runtimeAccount.accountUuid === 'string' ? runtimeAccount.accountUuid.trim() : '';
  if (sourceUuid && runtimeUuid) return sourceUuid === runtimeUuid;

  let compared = false;
  for (const key of ['emailAddress', 'email'] as const) {
    const sourceValue = sourceAccount[key];
    const runtimeValue = runtimeAccount[key];
    const sourceEmail = typeof sourceValue === 'string' ? sourceValue.trim() : '';
    const runtimeEmail = typeof runtimeValue === 'string' ? runtimeValue.trim() : '';
    if (!sourceEmail || !runtimeEmail) continue;
    compared = true;
    if (sourceEmail.toLowerCase() !== runtimeEmail.toLowerCase()) return false;
  }
  return compared;
}

function credentialIdentitiesConflict(
  baseCandidate: OAuthCredentialCandidate | null,
  runtimeCandidate: OAuthCredentialCandidate,
): boolean {
  if (!baseCandidate) return false;

  const baseUuid = typeof baseCandidate.fields.accountUuid === 'string'
    ? baseCandidate.fields.accountUuid.trim()
    : '';
  const runtimeUuid = typeof runtimeCandidate.fields.accountUuid === 'string'
    ? runtimeCandidate.fields.accountUuid.trim()
    : '';
  if (baseUuid || runtimeUuid) {
    return !baseUuid || !runtimeUuid || baseUuid !== runtimeUuid;
  }

  for (const key of ['emailAddress', 'email'] as const) {
    const baseValue = baseCandidate.fields[key];
    const runtimeValue = runtimeCandidate.fields[key];
    const baseEmail = typeof baseValue === 'string' ? baseValue.trim() : '';
    const runtimeEmail = typeof runtimeValue === 'string' ? runtimeValue.trim() : '';
    if (!baseEmail && !runtimeEmail) continue;
    if (!baseEmail || !runtimeEmail) return true;
    if (baseEmail.toLowerCase() !== runtimeEmail.toLowerCase()) return true;
  }

  return false;
}

function compareOnboardingVersion(left: unknown, right: unknown): number | null {
  const toParts = (value: unknown): number[] | null => {
    if (typeof value === 'number') return Number.isFinite(value) ? [value] : null;
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    const parts = value.trim().split(/[.+-]/).map((part) => {
      if (part.length === 0 || !/^\d+$/.test(part)) return Number.NaN;
      return Number(part);
    });
    if (parts.some((part) => !Number.isFinite(part))) return null;
    return parts;
  };

  const leftParts = toParts(left);
  const rightParts = toParts(right);
  if (!leftParts || !rightParts) return null;
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const a = leftParts[index] ?? 0;
    const b = rightParts[index] ?? 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

function mcpServerNames(json: Record<string, unknown> | null): string[] {
  const servers = json?.mcpServers;
  return isJsonObject(servers) ? Object.keys(servers) : [];
}

function refreshRuntimeClaudeJson(
  baseConfigDir: string,
  runtimeClaudeJsonPath: string,
  sourceClaudeJson = readJsonObject(getClaudeJsonPathForConfigDir(baseConfigDir)),
  mcpServersSourceJson = readJsonObject(getClaudeMcpConfigPath(baseConfigDir)),
  previousMcpServerNames: readonly string[] | null = [],
  previousProjectSha256: Record<string, unknown> | null = null,
): void {
  if (!sourceClaudeJson && !mcpServersSourceJson) return;

  const runtimeClaudeJson = readJsonObject(runtimeClaudeJsonPath) ?? {};
  let changed = false;

  if (sourceClaudeJson?.hasCompletedOnboarding === true && runtimeClaudeJson.hasCompletedOnboarding !== true) {
    runtimeClaudeJson.hasCompletedOnboarding = true;
    changed = true;
  }

  const sourceVersion = sourceClaudeJson?.lastOnboardingVersion;
  if (typeof sourceVersion === 'string' || typeof sourceVersion === 'number') {
    const runtimeHasVersion = hasOwn(runtimeClaudeJson, 'lastOnboardingVersion');
    const compared = compareOnboardingVersion(sourceVersion, runtimeClaudeJson.lastOnboardingVersion);
    if (!runtimeHasVersion || (compared !== null && compared > 0)) {
      runtimeClaudeJson.lastOnboardingVersion = sourceVersion;
      changed = true;
    }
  }

  if (sourceClaudeJson && hasOwn(sourceClaudeJson, 'oauthAccount')) {
    const sourceAccount = sourceClaudeJson.oauthAccount;
    if (sourceAccount === null || sourceAccount === undefined) {
      if (hasOwn(runtimeClaudeJson, 'oauthAccount')) {
        delete runtimeClaudeJson.oauthAccount;
        changed = true;
      }
    } else if (!hasOwn(runtimeClaudeJson, 'oauthAccount')) {
      runtimeClaudeJson.oauthAccount = sourceAccount;
      changed = true;
    } else if (!accountsProvenSame(sourceClaudeJson, runtimeClaudeJson)) {
      // Prefer source account metadata when identities cannot be proven equal.
      runtimeClaudeJson.oauthAccount = sourceAccount;
      changed = true;
    }
  }


  const sourceMcpServers = mcpServersSourceJson?.mcpServers;
  if (isJsonObject(sourceMcpServers)) {
    // Servers the session added survive. A base server wins over a runtime server with the same name, and a server
    // the base dropped since the last start is removed rather than kept from the runtime copy.
    const runtimeMcpServers = isJsonObject(runtimeClaudeJson.mcpServers) ? runtimeClaudeJson.mcpServers : {};
    const sessionMcpServers = Object.fromEntries(
      Object.entries(runtimeMcpServers).filter(([name]) => previousMcpServerNames !== null && !previousMcpServerNames.includes(name)),
    );
    runtimeClaudeJson.mcpServers = { ...sessionMcpServers, ...sourceMcpServers };
    changed = true;
  }

  // A project entry the session changed survives while the base entry is the one the last start took. A base entry
  // changed since then, or new in the base, wins. Project paths only the session has are kept as they are.
  const sourceProjects = jsonObjectField(sourceClaudeJson, 'projects');
  if (Object.keys(sourceProjects).length > 0) {
    const mergedProjects: Record<string, unknown> = { ...jsonObjectField(runtimeClaudeJson, 'projects') };
    for (const [projectPath, baseEntry] of Object.entries(sourceProjects)) {
      // A profile without sourceProjectSha256 has no record of what the last start took, so session entries stay.
      if (previousProjectSha256 === null) {
        if (!hasOwn(mergedProjects, projectPath)) mergedProjects[projectPath] = baseEntry;
        continue;
      }
      if (previousProjectSha256[projectPath] === sha256Json(baseEntry)) continue;
      mergedProjects[projectPath] = baseEntry;
    }
    runtimeClaudeJson.projects = mergedProjects;
    changed = true;
  }

  if (changed) {
    writeFileSync(runtimeClaudeJsonPath, JSON.stringify(runtimeClaudeJson, null, 2));
  }
}

function ensureMirroredCredentials(
  sourcePath: string,
  targetPath: string,
  hasEligibleSourceCredentials: boolean,
): void {
  if (!existsSync(sourcePath)) return;

  const removeExistingTarget = (): void => {
    try {
      lstatSync(targetPath);
      rmSync(targetPath, { recursive: true, force: true });
    } catch {
      // A missing target is expected in a fresh staged directory.
    }
  };

  removeExistingTarget();
  try {
    symlinkSync(sourcePath, targetPath, 'file');
    return;
  } catch {
    removeExistingTarget();
  }

  try {
    linkSync(sourcePath, targetPath);
    return;
  } catch {
    removeExistingTarget();
    if (hasEligibleSourceCredentials) {
      throw new Error('Unable to mirror Claude credentials without copying credential content');
    }
  }
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// The first login of a session writes .credentials.json into the runtime dir, which the swap deletes. When the base has
// no credentials file, the runtime file moves to the base dir here, as 0600, so the next start links it. A base file
// is never replaced by this step.
function adoptRuntimeCredentials(
  baseConfigDir: string,
  runtimeCredentialsPath: string,
  sourceClaudeJson: Record<string, unknown> | null,
  preservedRuntimeClaudeJson: Record<string, unknown> | null,
): void {
  if (!lstatOrNull(runtimeCredentialsPath)?.isFile()) return;
  const baseCredentialsPath = join(baseConfigDir, '.credentials.json');
  if (lstatOrNull(baseCredentialsPath)) return;
  // A base that names an account takes the runtime login only for the same account. Otherwise the base login stays and
  // the runtime login is dropped with the old runtime dir.
  if (isJsonObject(sourceClaudeJson?.oauthAccount) && !accountsProvenSame(sourceClaudeJson, preservedRuntimeClaudeJson)) {
    console.error('[omc] A session login belongs to another account than the base config; the base login is kept.');
    return;
  }
  const tempPath = `${baseCredentialsPath}.${process.pid}.tmp`;
  rmSync(tempPath, { force: true });
  try {
    writeFileSync(tempPath, readFileSync(runtimeCredentialsPath), { mode: 0o600 });
    renameSync(tempPath, baseCredentialsPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
  rmSync(runtimeCredentialsPath, { force: true });
}

function reconcileRuntimeCredentials(
  baseConfigDir: string,
  runtimeCredentialsPath: string,
  sourceClaudeJson: Record<string, unknown> | null,
  preservedRuntimeClaudeJson: Record<string, unknown> | null,
): void {
  const runtimeInspection = inspectCredentialFile(runtimeCredentialsPath);
  const runtimeCandidate = runtimeInspection.candidate;
  if (!runtimeCandidate) return;

  const baseCredentialsPath = join(baseConfigDir, '.credentials.json');
  const baseInspection = inspectCredentialFile(baseCredentialsPath);
  if (!baseInspection.exists) return;

  if (!baseInspection.readable || !baseInspection.valid || !baseInspection.parsed) {
    if (runtimeInspection.regularFile) {
      throw new Error('Unable to read or parse base Claude credentials');
    }
    return;
  }

  const baseExpiresAt = credentialExpiry(baseInspection.parsed);
  if (baseExpiresAt === null || runtimeCandidate.expiresAt <= baseExpiresAt) return;
  // Fail closed unless both sides prove the same account identity.
  if (!accountsProvenSame(sourceClaudeJson, preservedRuntimeClaudeJson)) return;
  // Credential fields may veto promotion but cannot establish account identity.
  if (credentialIdentitiesConflict(baseInspection.candidate, runtimeCandidate)) return;

  const mergedBaseCredentials = { ...baseInspection.parsed };
  if (hasOwn(baseInspection.parsed, 'claudeAiOauth') || runtimeCandidate.nested) {
    const existingNested = isJsonObject(baseInspection.parsed.claudeAiOauth)
      ? baseInspection.parsed.claudeAiOauth
      : {};
    mergedBaseCredentials.claudeAiOauth = { ...existingNested, ...runtimeCandidate.fields };
  } else {
    Object.assign(mergedBaseCredentials, runtimeCandidate.fields);
  }

  atomicWriteJsonSync(baseInspection.writePath ?? baseCredentialsPath, mergedBaseCredentials, undefined, undefined, true);
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function sameFileContent(left: string, right: string): boolean {
  try {
    return readFileSync(left).equals(readFileSync(right));
  } catch {
    return false;
  }
}

// Entries prepare links from the base dir into each runtime dir.
const OMC_MIRRORED_ENTRIES = [
  'agents',
  'commands',
  'hooks',
  'hud',
  'plugins',
  'projects',
  'rules',
  'skills',
  'themes',
  OMC_CONFIG_FILE_REL,
  '.omc-version.json',
  '.omc-silent-update.json',
  'keybindings.json',
  'settings.json',
  'settings.local.json',
];

// Session state Claude Code keeps in its config dir. It lives in the base dir and the runtime dir links to it, so
// the swap of the runtime dir never deletes it.
const OMC_SESSION_DATA_ENTRIES = [
  { name: 'history.jsonl', kind: 'file' },
  { name: 'file-history', kind: 'dir' },
  { name: 'projects', kind: 'dir' },
  { name: 'tasks', kind: 'dir' },
  { name: 'todos', kind: 'dir' },
  { name: 'session-env', kind: 'dir' },
  { name: 'shell-snapshots', kind: 'dir' },
  { name: 'paste-cache', kind: 'dir' },
  { name: 'plans', kind: 'dir' },
  { name: 'image-cache', kind: 'dir' },
  { name: 'usage-data', kind: 'dir' },
] as const;

// Top-level entries launch.ts writes into the runtime dir itself. They are never moved to the base dir from an old runtime
// dir: .claude.json (preserved copy merged on each start), CLAUDE.md (copy of CLAUDE-omc.md), .omc-launch-profile.json
// (launch record), and .credentials.json (linked, and promoted by adoptRuntimeCredentials and reconcileRuntimeCredentials).
// Mirrored entries (OMC_MIRRORED_ENTRIES, including settings.json and .omc-version.json) and session entries
// (OMC_SESSION_DATA_ENTRIES) are excluded by name in keepUnknownRuntimeEntries.
const OMC_LAUNCH_WRITTEN_ENTRIES = [
  '.claude.json',
  'CLAUDE.md',
  '.omc-launch-profile.json',
  '.credentials.json',
] as const;

// Every top-level name launch.ts owns or manages as a session entry. Nothing else is moved to the base dir.
const OMC_KNOWN_TOP_LEVEL_NAMES: ReadonlySet<string> = new Set<string>([
  ...OMC_MIRRORED_ENTRIES.map((entry) => basename(entry)),
  ...OMC_SESSION_DATA_ENTRIES.map(({ name }) => name),
  ...OMC_LAUNCH_WRITTEN_ENTRIES,
]);

// Names an earlier start moved to the base dir, read from the launch record. Only plain names count, so an edited record
// cannot point a link outside the base dir or at an entry launch.ts manages.
function storedKeptSessionEntries(profile: Record<string, unknown> | null): string[] {
  const value = profile?.keptSessionEntries;
  if (!Array.isArray(value)) return [];
  return value.filter(
    (name): name is string =>
      typeof name === 'string' &&
      name !== '' &&
      name !== '.' &&
      name !== '..' &&
      name === basename(name) &&
      !OMC_KNOWN_TOP_LEVEL_NAMES.has(name),
  );
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

function fileSha256(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

// Copies what the target lacks. It never overwrites or deletes, so nothing is written through a link into the base
// dir. A link inside a session dir is moved as a link (see copyMissingLink). A file or dir that vanishes mid-copy is skipped alone; the rest is still copied.
function copyMissingEntry(
  source: string,
  sourceStat: Stats,
  target: string,
  unmovedLinks: string[],
): void {
  if (!sourceStat.isDirectory()) {
    copyMissingFile(source, sourceStat, target);
    return;
  }
  const targetStat = lstatOrNull(target);
  if (!targetStat) mkdirSync(target);
  else if (!targetStat.isDirectory()) return;
  let children: string[];
  try {
    children = readdirSync(source);
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  for (const child of children) {
    const childSource = join(source, child);
    const childStat = lstatOrNull(childSource);
    if (!childStat) continue;
    const childTarget = join(target, child);
    if (childStat.isSymbolicLink()) copyMissingLink(childSource, childTarget, unmovedLinks);
    else copyMissingEntry(childSource, childStat, childTarget, unmovedLinks);
  }
}

// A link a session made inside a session dir moves to the base dir as a link, so the base never gets a copy of what it
// points to. A link the base already has is kept as it is. A link that cannot be made (Windows without privilege) is
// recorded in unmovedLinks and does not stop the launch.
function copyMissingLink(source: string, target: string, unmovedLinks: string[]): void {
  if (lstatOrNull(target)) return;
  try {
    const isDirectory = statSync(source, { throwIfNoEntry: false })?.isDirectory() ?? false;
    symlinkSync(readlinkSync(source), target, isDirectory ? 'dir' : 'file');
  } catch (error) {
    if (!isEnoent(error)) unmovedLinks.push(source);
  }
}

// The copy goes to a temp name in the target dir and is renamed into place, so an interrupted copy never leaves a
// truncated file under the entry name. The lock around the migration keeps a second start from creating the target.
function copyMissingFile(source: string, sourceStat: Stats, target: string): void {
  if (lstatOrNull(target)) return;
  const tempPath = `${target}.${process.pid}.tmp`;
  try {
    copyFileSync(source, tempPath);
    utimesSync(tempPath, sourceStat.atime, sourceStat.mtime);
    renameSync(tempPath, target);
  } catch (error) {
    if (!isEnoent(error)) throw error;
  } finally {
    rmSync(tempPath, { force: true });
  }
}

// A base session dir that is a link (e.g. projects on another disk) takes the session data where the link points.
// A dangling link stays as it is.
function linkedSessionDir(path: string): string {
  if (!lstatOrNull(path)?.isSymbolicLink()) return path;
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? realpathSync(path) : path;
}

// history.jsonl holds one record per line, so the base gets the lines it lacks and keeps its own otherwise.
function appendMissingLines(sourcePath: string, targetPath: string): void {
  const targetText = readFileSync(targetPath, 'utf-8');
  const known = new Set(targetText.split('\n'));
  const missing: string[] = [];
  for (const line of readFileSync(sourcePath, 'utf-8').split('\n')) {
    if (line === '' || known.has(line)) continue;
    known.add(line);
    missing.push(line);
  }
  if (missing.length === 0) return;
  const separator = targetText === '' || targetText.endsWith('\n') ? '' : '\n';
  appendFileSync(targetPath, `${separator}${missing.join('\n')}\n`);
}

// A base entry that is a link to nothing has no target for session data to land in.
function danglingLinkTarget(path: string): string | null {
  if (!lstatOrNull(path)?.isSymbolicLink()) return null;
  if (statSync(path, { throwIfNoEntry: false })) return null;
  return resolve(dirname(path), readlinkSync(path));
}

// A top-level link in the old runtime dir is recreated in the base dir when the base has no entry there. The link keeps
// its target, resolved from the old dir so a relative link still points at the same place. A base entry is never replaced.
// A link whose target is the base entry itself, or that points at nothing, is not recreated: a link to basePath would
// point at itself, and a dangling link has nothing for the session to keep.
function recreateTopLink(sourcePath: string, basePath: string, unmovedLinks: string[]): void {
  if (lstatOrNull(basePath)) return;
  const linkTarget = resolve(dirname(sourcePath), readlinkSync(sourcePath));
  if (linkTarget === basePath) return;
  const targetStat = linkTargetStat(sourcePath);
  if (!targetStat) return;
  try {
    symlinkSync(linkTarget, basePath, targetStat.isDirectory() ? 'dir' : 'file');
  } catch (error) {
    if (!isEnoent(error)) unmovedLinks.push(sourcePath);
  }
}

// A symlink loop has no target, so it is reported like a missing one.
function linkTargetStat(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ELOOP') return undefined;
    throw error;
  }
}

// Whether a runtime session entry holds anything to move: a file with a non-blank line, or a dir with an entry.
function hasSessionData(sourcePath: string, kind: 'file' | 'dir'): boolean {
  if (kind === 'file') return readFileSync(sourcePath, 'utf-8').trim() !== '';
  return readdirSync(sourcePath).length > 0;
}

// Moves session data an older runtime dir holds into the base dir. Only the missing part is copied; later starts find
// links in the runtime dir and copy nothing.
// Returns the session links that could not be moved into the base dir.
function migrateSessionData(runtimeConfigDir: string, baseConfigDir: string): string[] {
  const unmovedLinks: string[] = [];
  // An unfinished swap leaves the previous dir behind; read it only when the runtime dir is gone.
  const fromDir = pathExists(runtimeConfigDir) ? runtimeConfigDir : `${runtimeConfigDir}.prev`;
  for (const { name, kind } of OMC_SESSION_DATA_ENTRIES) {
    try {
      const sourcePath = join(fromDir, name);
      const sourceStat = lstatOrNull(sourcePath);
      if (!sourceStat) continue;
      const basePath = join(baseConfigDir, name);
      if (sourceStat.isSymbolicLink()) {
        recreateTopLink(sourcePath, basePath, unmovedLinks);
        continue;
      }
      const linkTarget = danglingLinkTarget(basePath);
      // Stops before the swap, so the runtime dir and its session data stay where they are.
      if (linkTarget !== null && hasSessionData(sourcePath, kind)) {
        throw new Error(`Cannot move session data from ${sourcePath}: ${basePath} links to ${linkTarget}, which does not exist. Nothing was deleted; fix or remove the link and start again.`);
      }
      const targetPath = kind === 'dir' ? linkedSessionDir(basePath) : basePath;
      // A dir cannot be merged into a base entry that is not a dir. Stops before the swap, like the dangling-link guard.
      const targetStat = lstatOrNull(targetPath);
      if (sourceStat.isDirectory() && targetStat && !targetStat.isDirectory() && hasSessionData(sourcePath, 'dir')) {
        throw new Error(`Cannot move session data from ${sourcePath}: ${targetPath} exists and is not a directory. Nothing was deleted; fix or remove the entry and start again.`);
      }
      if (kind === 'file' && lstatOrNull(targetPath)) appendMissingLines(sourcePath, targetPath);
      else copyMissingEntry(sourcePath, sourceStat, targetPath, unmovedLinks);
    } catch (error) {
      // An entry the session removed mid-copy is not data to keep.
      if (!isEnoent(error)) throw error;
    }
  }
  return unmovedLinks;
}

// A session file is linked symbolically, then by hard link, which needs no privilege on Windows. When neither works
// the base content is copied; the next start appends what the session wrote to the base.
function linkSessionFile(source: string, target: string): void {
  try {
    symlinkSync(source, target, 'file');
  } catch {
    try {
      linkSync(source, target);
    } catch {
      copyFileSync(source, target);
    }
  }
}

// Links the next runtime dir to session data in the base dir, the way base entries are linked. An entry the base
// lacks is created there first, so the session has somewhere to write and launch never deletes it.
function linkSessionData(nextConfigDir: string, baseConfigDir: string, keptNames: readonly string[]): void {
  for (const { name, kind } of OMC_SESSION_DATA_ENTRIES) {
    const source = join(baseConfigDir, name);
    if (!lstatOrNull(source)) {
      if (kind === 'dir') mkdirSync(source, { recursive: true });
      else writeFileSync(source, '');
    }
    const target = join(nextConfigDir, name);
    if (kind === 'file') linkSessionFile(source, target);
    // No copy fallback for dirs: a copied dir would be copied again on every start.
    else ensureMirroredPath(source, target, { allowCopyFallback: false });
  }
  // Entries an earlier start moved to the base dir are linked back, so the session sees them again on every start.
  for (const name of keptNames) {
    const source = join(baseConfigDir, name);
    const sourceStat = lstatOrNull(source);
    if (!sourceStat || sourceStat.isSymbolicLink()) continue;
    const target = join(nextConfigDir, name);
    if (sourceStat.isDirectory()) ensureMirroredPath(source, target, { allowCopyFallback: false });
    else if (sourceStat.isFile()) linkSessionFile(source, target);
  }
}

// A session may replace a mirrored file with its own regular file (an atomic save swaps the symlink out). Such a
// file survives the swap only while the base file is unchanged since the last start; otherwise the base file wins.
function carrySessionFileWrites(
  runtimeConfigDir: string,
  nextConfigDir: string,
  baseConfigDir: string,
  previousFileHashes: unknown,
): void {
  const previous: Record<string, unknown> = isJsonObject(previousFileHashes) ? previousFileHashes : {};
  for (const entry of OMC_MIRRORED_ENTRIES) {
    const name = basename(entry);
    const sourceStat = lstatOrNull(join(runtimeConfigDir, name));
    if (!sourceStat?.isFile()) continue;
    const basePath = join(baseConfigDir, entry);
    if (sameFileContent(join(runtimeConfigDir, name), basePath)) continue;
    if ((previous[entry] ?? null) !== fileSha256(basePath)) continue;
    rmSync(join(nextConfigDir, name), { recursive: true, force: true });
    cpSync(join(runtimeConfigDir, name), join(nextConfigDir, name), { preserveTimestamps: true });
  }
}

// Merges a session dir into the base dir of the same name. The base keeps its own entries: a child the base lacks is
// copied, identical content counts as already there, and a child of different content is copied beside the base child
// under a session-copy name.
function mergeSessionDir(source: string, target: string, unmovedLinks: string[]): void {
  for (const child of readdirSync(source)) {
    const childSource = join(source, child);
    const childStat = lstatOrNull(childSource);
    if (!childStat) continue;
    const childTarget = join(target, child);
    const targetStat = lstatOrNull(childTarget);
    if (childStat.isSymbolicLink()) {
      if (!targetStat) copyMissingLink(childSource, childTarget, unmovedLinks);
      else if (!targetStat.isSymbolicLink() || readlinkSync(childTarget) !== readlinkSync(childSource)) {
        copyMissingLink(childSource, sessionCopyPath(childTarget), unmovedLinks);
      }
      continue;
    }
    if (!childStat.isFile() && !childStat.isDirectory()) continue;
    if (!targetStat) {
      copyMissingEntry(childSource, childStat, childTarget, unmovedLinks);
    } else if (childStat.isDirectory() && targetStat.isDirectory()) {
      mergeSessionDir(childSource, childTarget, unmovedLinks);
    } else if (!(childStat.isFile() && targetStat.isFile() && sameFileContent(childSource, childTarget))) {
      copyMissingEntry(childSource, childStat, sessionCopyPath(childTarget), unmovedLinks);
    }
  }
}

// A base name a session copy goes to while the base entry of that name stays: name.session-copy-<timestamp>, with a counter
// when that name is taken too.
function sessionCopyPath(basePath: string): string {
  const stem = `${basePath}.session-copy-${Date.now()}`;
  let candidate = stem;
  for (let counter = 1; lstatOrNull(candidate); counter++) candidate = `${stem}-${counter}`;
  return candidate;
}

// Replaces a base file with the session's content through a temp file, so an interrupted write leaves the old file.
function replaceFileWithSessionContent(sourcePath: string, targetPath: string): void {
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  try {
    copyFileSync(sourcePath, tempPath);
    renameSync(tempPath, targetPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

// Session entries the base dir lacks move there under their own name. Where the base already has the name: identical
// content counts as already moved; a dir is merged (see mergeSessionDir); a kept file the session rewrote while the base
// copy is unchanged since the last start replaces the base copy; any other difference keeps the base entry and copies
// the session entry beside it under a session-copy name. Only regular files and dirs move; links are left to the swap.
// Returns the names now in the base dir under their own name; links it could not make go to unmovedLinks.
function keepUnknownRuntimeEntries(
  runtimeConfigDir: string,
  baseConfigDir: string,
  unmovedLinks: string[],
  keptBefore: readonly string[],
  keptFileSha256: Record<string, unknown>,
): string[] {
  // An unfinished swap leaves the previous dir behind; read it only when the runtime dir is gone.
  const fromDir = pathExists(runtimeConfigDir) ? runtimeConfigDir : `${runtimeConfigDir}.prev`;
  if (!pathExists(fromDir)) return [];
  const movedNames: string[] = [];
  for (const name of readdirSync(fromDir)) {
    // Lock and temp names are transient; moving one would link a lock that can never be released.
    if (OMC_KNOWN_TOP_LEVEL_NAMES.has(name) || name.endsWith('.lock') || name.endsWith('.tmp')) continue;
    const sourcePath = join(fromDir, name);
    const sourceStat = lstatOrNull(sourcePath);
    if (!sourceStat || sourceStat.isSymbolicLink() || !(sourceStat.isFile() || sourceStat.isDirectory())) continue;
    const basePath = join(baseConfigDir, name);
    const baseStat = lstatOrNull(basePath);
    if (!baseStat) {
      copyMissingEntry(sourcePath, sourceStat, basePath, unmovedLinks);
      if (lstatOrNull(basePath)) movedNames.push(name);
      continue;
    }
    if (sourceStat.isFile() && baseStat.isFile()) {
      if (sameFileContent(sourcePath, basePath)) {
        movedNames.push(name);
      } else if (keptBefore.includes(name) && keptFileSha256[name] === fileSha256(basePath)) {
        replaceFileWithSessionContent(sourcePath, basePath);
        movedNames.push(name);
      } else {
        copyMissingEntry(sourcePath, sourceStat, sessionCopyPath(basePath), unmovedLinks);
      }
      continue;
    }
    if (sourceStat.isDirectory() && baseStat.isDirectory()) {
      mergeSessionDir(sourcePath, basePath, unmovedLinks);
      movedNames.push(name);
      continue;
    }
    copyMissingEntry(sourcePath, sourceStat, sessionCopyPath(basePath), unmovedLinks);
  }
  return movedNames;
}

function swapRuntimeConfigDir(runtimeConfigDir: string, nextConfigDir: string): void {
  const previousConfigDir = `${runtimeConfigDir}.prev`;
  let movedPrevious = false;
  try {
    rmSync(previousConfigDir, { recursive: true, force: true });
    if (pathExists(runtimeConfigDir)) {
      renameSync(runtimeConfigDir, previousConfigDir);
      movedPrevious = true;
    }
    renameSync(nextConfigDir, runtimeConfigDir);
  } catch (error) {
    try {
      if (movedPrevious && !pathExists(runtimeConfigDir) && pathExists(previousConfigDir)) {
        renameSync(previousConfigDir, runtimeConfigDir);
      }
    } catch {
      // Keep the original swap error; the previous directory remains available for recovery.
    }
    rmSync(nextConfigDir, { recursive: true, force: true });
    throw error;
  }

  try {
    rmSync(previousConfigDir, { recursive: true, force: true });
  } catch {
    // Best effort cleanup; the new runtime directory is already active.
  }
}

export function prepareOmcLaunchConfigDir(baseConfigDir = getClaudeConfigDir()): string {
  const companionPath = join(baseConfigDir, 'CLAUDE-omc.md');
  if (!hasOmcMarkers(companionPath)) {
    return baseConfigDir;
  }

  const runtimeConfigDir = join(baseConfigDir, OMC_RUNTIME_DIRNAME);
  const nextConfigDir = `${runtimeConfigDir}.next`;
  const runtimeClaudeJsonPath = join(runtimeConfigDir, '.claude.json');
  const runtimeCredentialsPath = join(runtimeConfigDir, '.credentials.json');
  const sourceClaudeJsonPath = getClaudeJsonPathForConfigDir(baseConfigDir);
  // User-scoped MCP servers come from the file `omc setup` syncs the registry
  // into: CLAUDE_MCP_CONFIG_PATH when set, otherwise the .claude.json Claude Code
  // reads for this config dir (a CLAUDE_CONFIG_DIR profile's own file, or for the
  // default ~/.claude the same ~/.claude.json as sourceClaudeJsonPath).
  const mcpServersSourcePath = getClaudeMcpConfigPath(baseConfigDir);
  const lifecycleLockPath = lockPathFor(join(baseConfigDir, '.omc-launch.prepare.lock'));

  return withFileLockSync(lifecycleLockPath, () => {
    const preservedClaudeJson = pathExists(runtimeClaudeJsonPath)
      ? readFileSync(runtimeClaudeJsonPath)
      : null;
    const preservedRuntimeClaudeJson = readJsonObject(runtimeClaudeJsonPath);
    const sourceClaudeJson = readJsonObject(sourceClaudeJsonPath);
    // The previous launch profile records what the last start took from the base, so a base change can be told apart from a session change.
    const previousProfile = readJsonObject(join(runtimeConfigDir, '.omc-launch-profile.json'));
    const previousFileHashes = previousProfile?.mirroredFileSha256;
    const storedMcpNames = previousProfile?.sourceMcpServerNames;
    const storedProjectSha256 = previousProfile?.sourceProjectSha256;
    const previousProjectSha256: Record<string, unknown> | null = isJsonObject(storedProjectSha256) ? storedProjectSha256 : null;
    // A profile written before sourceMcpServerNames existed does not record the base servers. Then null tells the
    // refresh that the base map replaces every runtime server, instead of the runtime servers counting as session servers.
    let previousMcpServerNames: string[] | null = [];
    if (Array.isArray(storedMcpNames)) {
      previousMcpServerNames = storedMcpNames.filter((name): name is string => typeof name === 'string');
    } else if (previousProfile) {
      previousMcpServerNames = null;
    }
    const mcpServersSourceJson = mcpServersSourcePath === sourceClaudeJsonPath
      ? sourceClaudeJson
      : readJsonObject(mcpServersSourcePath);

    adoptRuntimeCredentials(baseConfigDir, runtimeCredentialsPath, sourceClaudeJson, preservedRuntimeClaudeJson);
    reconcileRuntimeCredentials(
      baseConfigDir,
      runtimeCredentialsPath,
      sourceClaudeJson,
      preservedRuntimeClaudeJson,
    );

    rmSync(nextConfigDir, { recursive: true, force: true });
    let unmovedSessionLinks: string[] = [];
    try {
      mkdirSync(nextConfigDir, { recursive: true });
      const nextClaudeJsonPath = join(nextConfigDir, '.claude.json');
      if (preservedClaudeJson) {
        writeFileSync(nextClaudeJsonPath, preservedClaudeJson);
      }
      refreshRuntimeClaudeJson(
        baseConfigDir,
        nextClaudeJsonPath,
        sourceClaudeJson,
        mcpServersSourceJson,
        previousMcpServerNames,
        previousProjectSha256,
      );
      copyFileSync(companionPath, join(nextConfigDir, 'CLAUDE.md'));

      for (const entry of OMC_MIRRORED_ENTRIES) {
        ensureMirroredPath(
          join(baseConfigDir, entry),
          join(nextConfigDir, basename(entry)),
        );
      }

      const baseCredentialsPath = join(baseConfigDir, '.credentials.json');
      const baseCredentialInspection = inspectCredentialFile(baseCredentialsPath);
      ensureMirroredCredentials(
        baseCredentialsPath,
        join(nextConfigDir, '.credentials.json'),
        hasLinkableCredentials(baseCredentialInspection),
      );

      carrySessionFileWrites(runtimeConfigDir, nextConfigDir, baseConfigDir, previousFileHashes);
      unmovedSessionLinks = migrateSessionData(runtimeConfigDir, baseConfigDir);
      const storedKept = storedKeptSessionEntries(previousProfile);
      const previousKeptFileSha256 = previousProfile?.keptSessionFileSha256;
      const keptSessionEntries = Array.from(
        new Set([
          ...storedKept,
          ...keepUnknownRuntimeEntries(
            runtimeConfigDir,
            baseConfigDir,
            unmovedSessionLinks,
            storedKept,
            isJsonObject(previousKeptFileSha256) ? previousKeptFileSha256 : {},
          ),
        ]),
      );
      linkSessionData(nextConfigDir, baseConfigDir, keptSessionEntries);

      const runtimeSettingsPath = join(nextConfigDir, 'settings.json');
      if (existsSync(runtimeSettingsPath)) {
        try {
          const rawSettings = JSON.parse(readFileSync(runtimeSettingsPath, 'utf-8')) as Record<string, unknown>;
          const repaired = stripRetiredTeamMcpServers(rawSettings);
          if (repaired.changed) {
            writeFileSync(runtimeSettingsPath, JSON.stringify(repaired.settings, null, 2));
          }
        } catch {
          // Best-effort compatibility repair; launch must continue even if a legacy
          // settings file cannot be parsed or rewritten.
        }
      }

      writeFileSync(
        join(nextConfigDir, '.omc-launch-profile.json'),
        JSON.stringify({
          sourceConfigDir: baseConfigDir,
          sourceClaudeMd: companionPath,
          keptSessionEntries,
          keptSessionFileSha256: Object.fromEntries(
            keptSessionEntries
              .filter((name) => lstatOrNull(join(baseConfigDir, name))?.isFile())
              .map((name) => [name, fileSha256(join(baseConfigDir, name))] as const),
          ),
          sourceMcpServerNames: mcpServerNames(mcpServersSourceJson),
          sourceProjectSha256: Object.fromEntries(
            Object.entries(jsonObjectField(sourceClaudeJson, 'projects')).map(([path, entry]) => [path, sha256Json(entry)]),
          ),
          mirroredFileSha256: Object.fromEntries(
            OMC_MIRRORED_ENTRIES.map((entry) => [entry, fileSha256(join(baseConfigDir, entry))]),
          ),
        }, null, 2),
      );
    } catch (error) {
      rmSync(nextConfigDir, { recursive: true, force: true });
      throw error;
    }

    swapRuntimeConfigDir(runtimeConfigDir, nextConfigDir);
    if (unmovedSessionLinks.length > 0) {
      console.error(`[omc] Could not move ${unmovedSessionLinks.length} session symlink(s) to ${baseConfigDir}; they are not kept.`);
    }
    return runtimeConfigDir;
  }, { timeoutMs: 5000, retryDelayMs: 50 });
}

/**
 * Extract the OMC-specific --notify flag from launch args.
 * --notify false  → disable notifications (OMC_NOTIFY=0)
 * --notify true   → enable notifications (default)
 * This flag must be stripped before passing args to Claude CLI.
 */
export function extractNotifyFlag(args: string[]): {
  notifyEnabled: boolean;
  notifyFlagPresent: boolean;
  remainingArgs: string[];
} {
  let notifyEnabled = true;
  let notifyFlagPresent = false;
  const remainingArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === NOTIFY_FLAG) {
      notifyFlagPresent = true;
      notifyEnabled = true;
      const next = args[i + 1];
      if (next !== undefined) {
        const lowered = next.toLowerCase();
        if (lowered === 'true' || lowered === 'false' || lowered === '1' || lowered === '0') {
          notifyEnabled = lowered !== 'false' && lowered !== '0';
          i++; // skip explicit value token
        }
      }
    } else if (arg.startsWith(`${NOTIFY_FLAG}=`)) {
      notifyFlagPresent = true;
      const val = arg.slice(NOTIFY_FLAG.length + 1).toLowerCase();
      notifyEnabled = val !== 'false' && val !== '0';
    } else {
      remainingArgs.push(arg);
    }
  }

  return { notifyEnabled, notifyFlagPresent, remainingArgs };
}

/**
 * Extract the OMC-specific --headroom flag from launch args (presence-based, like --madmax).
 * It routes the session through the local Headroom proxy (resolveHeadroomLaunch); the flag
 * must be stripped before passing args to Claude CLI.
 */
export function extractHeadroomFlag(args: string[]): { headroomEnabled: boolean; remainingArgs: string[] } {
  const remainingArgs = args.filter((arg) => arg !== HEADROOM_FLAG);
  return { headroomEnabled: remainingArgs.length !== args.length, remainingArgs };
}

/**
 * Extract the OMC-specific --openclaw flag from launch args.
 * Purely presence-based (like --madmax/--yolo):
 *   --openclaw        -> enable OpenClaw (OMC_OPENCLAW=1)
 *   --openclaw=true   -> enable OpenClaw
 *   --openclaw=false  -> disable OpenClaw
 *   --openclaw=1      -> enable OpenClaw
 *   --openclaw=0      -> disable OpenClaw
 *
 * Does NOT consume the next positional arg (no space-separated value).
 * This flag is stripped before passing args to Claude CLI.
 */
export function extractOpenClawFlag(args: string[]): { openclawEnabled: boolean | undefined; remainingArgs: string[] } {
  let openclawEnabled: boolean | undefined = undefined;
  const remainingArgs: string[] = [];

  for (const arg of args) {
    if (arg === OPENCLAW_FLAG) {
      // Bare --openclaw means enabled (does NOT consume next arg)
      openclawEnabled = true;
      continue;
    }

    if (arg.startsWith(`${OPENCLAW_FLAG}=`)) {
      const val = arg.slice(OPENCLAW_FLAG.length + 1).toLowerCase();
      openclawEnabled = val !== 'false' && val !== '0';
      continue;
    }

    remainingArgs.push(arg);
  }

  return { openclawEnabled, remainingArgs };
}

/**
 * Extract the OMC-specific --telegram flag from launch args.
 * Purely presence-based:
 *   --telegram        -> enable Telegram notifications (OMC_TELEGRAM=1)
 *   --telegram=true   -> enable
 *   --telegram=false  -> disable
 *   --telegram=1      -> enable
 *   --telegram=0      -> disable
 *
 * Does NOT consume the next positional arg (no space-separated value).
 * This flag is stripped before passing args to Claude CLI.
 */
export function extractTelegramFlag(args: string[]): { telegramEnabled: boolean | undefined; remainingArgs: string[] } {
  let telegramEnabled: boolean | undefined = undefined;
  const remainingArgs: string[] = [];
  for (const arg of args) {
    if (arg === TELEGRAM_FLAG) { telegramEnabled = true; continue; }
    if (arg.startsWith(`${TELEGRAM_FLAG}=`)) {
      const val = arg.slice(TELEGRAM_FLAG.length + 1).toLowerCase();
      telegramEnabled = val !== 'false' && val !== '0';
      continue;
    }
    remainingArgs.push(arg);
  }
  return { telegramEnabled, remainingArgs };
}

/**
 * Extract the OMC-specific --discord flag from launch args.
 * Purely presence-based:
 *   --discord        -> enable Discord notifications (OMC_DISCORD=1)
 *   --discord=true   -> enable
 *   --discord=false  -> disable
 *   --discord=1      -> enable
 *   --discord=0      -> disable
 *
 * Does NOT consume the next positional arg (no space-separated value).
 * This flag is stripped before passing args to Claude CLI.
 */
export function extractDiscordFlag(args: string[]): { discordEnabled: boolean | undefined; remainingArgs: string[] } {
  let discordEnabled: boolean | undefined = undefined;
  const remainingArgs: string[] = [];
  for (const arg of args) {
    if (arg === DISCORD_FLAG) { discordEnabled = true; continue; }
    if (arg.startsWith(`${DISCORD_FLAG}=`)) {
      const val = arg.slice(DISCORD_FLAG.length + 1).toLowerCase();
      discordEnabled = val !== 'false' && val !== '0';
      continue;
    }
    remainingArgs.push(arg);
  }
  return { discordEnabled, remainingArgs };
}

/**
 * Extract the OMC-specific --profile <name> (or --profile=<name>, -P <name>) flag.
 * Selects the omc profile directory for this launch and is stripped before Claude CLI.
 * Throws when the flag has no value. Stops at the `--` terminator: it and every argument after it
 * pass through unchanged, so task text after `--` is never read as an OMC option.
 */
export function extractProfileFlag(args: string[]): { profileName: string | undefined; remainingArgs: string[] } {
  let profileName: string | undefined = undefined;
  const remainingArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      remainingArgs.push(...args.slice(i));
      break;
    }
    if (arg === '--profile' || arg === '-P') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) throw new Error(`${arg} needs a profile name`);
      profileName = value;
      i++;
      continue;
    }
    if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      if (!value) throw new Error('--profile needs a profile name');
      profileName = value;
      continue;
    }
    remainingArgs.push(arg);
  }
  return { profileName, remainingArgs };
}

/**
 * Extract the OMC-specific --slack flag from launch args.
 * Purely presence-based:
 *   --slack        -> enable Slack notifications (OMC_SLACK=1)
 *   --slack=true   -> enable
 *   --slack=false  -> disable
 *   --slack=1      -> enable
 *   --slack=0      -> disable
 *
 * Does NOT consume the next positional arg (no space-separated value).
 * This flag is stripped before passing args to Claude CLI.
 */
export function extractSlackFlag(args: string[]): { slackEnabled: boolean | undefined; remainingArgs: string[] } {
  let slackEnabled: boolean | undefined = undefined;
  const remainingArgs: string[] = [];
  for (const arg of args) {
    if (arg === SLACK_FLAG) { slackEnabled = true; continue; }
    if (arg.startsWith(`${SLACK_FLAG}=`)) {
      const val = arg.slice(SLACK_FLAG.length + 1).toLowerCase();
      slackEnabled = val !== 'false' && val !== '0';
      continue;
    }
    remainingArgs.push(arg);
  }
  return { slackEnabled, remainingArgs };
}

/**
 * Extract the OMC-specific --webhook flag from launch args.
 * Purely presence-based:
 *   --webhook        -> enable Webhook notifications (OMC_WEBHOOK=1)
 *   --webhook=true   -> enable
 *   --webhook=false  -> disable
 *   --webhook=1      -> enable
 *   --webhook=0      -> disable
 *
 * Does NOT consume the next positional arg (no space-separated value).
 * This flag is stripped before passing args to Claude CLI.
 */
export function extractWebhookFlag(args: string[]): { webhookEnabled: boolean | undefined; remainingArgs: string[] } {
  let webhookEnabled: boolean | undefined = undefined;
  const remainingArgs: string[] = [];
  for (const arg of args) {
    if (arg === WEBHOOK_FLAG) { webhookEnabled = true; continue; }
    if (arg.startsWith(`${WEBHOOK_FLAG}=`)) {
      const val = arg.slice(WEBHOOK_FLAG.length + 1).toLowerCase();
      webhookEnabled = val !== 'false' && val !== '0';
      continue;
    }
    remainingArgs.push(arg);
  }
  return { webhookEnabled, remainingArgs };
}

/**
 * Extract the OMC-specific --model-profile <name> flag (or --model-profile=<name>).
 * Consumes the profile name. A missing name (end of args, a following flag, or an
 * empty value) sets missingName and does not consume the next flag.
 */
export function extractModelProfileFlag(args: string[]): {
  modelProfile: string | undefined;
  missingName: boolean;
  remainingArgs: string[];
} {
  let modelProfile: string | undefined = undefined;
  let missingName = false;
  const remainingArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === MODEL_PROFILE_FLAG) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        i++;
        if (next.trim()) modelProfile = next.trim();
        else missingName = true;
      } else {
        missingName = true;
      }
      continue;
    }
    if (arg.startsWith(`${MODEL_PROFILE_FLAG}=`)) {
      const value = arg.slice(MODEL_PROFILE_FLAG.length + 1).trim();
      if (value) modelProfile = value;
      else missingName = true;
      continue;
    }
    remainingArgs.push(arg);
  }
  return { modelProfile, missingName, remainingArgs };
}

/**
 * Add `--model <main>` for the profile's main model, unless the call already
 * names a model. Without a main model the args are returned unchanged. The flag
 * goes before a bare `--`: claude reads everything after it as positional text.
 */
export function withProfileMainModel(args: string[], main: string | undefined): string[] {
  if (!main) return args;
  const end = args.indexOf('--');
  const flags = end === -1 ? args : args.slice(0, end);
  if (flags.some((arg) => arg === '--model' || arg.startsWith('--model='))) return args;
  const at = end === -1 ? args.length : end;
  return [...args.slice(0, at), '--model', main, ...args.slice(at)];
}

/**
 * Normalize Claude launch arguments
 * Maps --madmax/--yolo to --dangerously-skip-permissions
 * All other flags pass through unchanged
 */
export function normalizeClaudeLaunchArgs(args: string[]): string[] {
  const normalized: string[] = [];
  let wantsBypass = false;
  let hasBypass = false;

  for (const arg of args) {
    if (arg === MADMAX_FLAG || arg === YOLO_FLAG) {
      wantsBypass = true;
      continue;
    }

    if (arg === CLAUDE_BYPASS_FLAG) {
      wantsBypass = true;
      if (!hasBypass) {
        normalized.push(arg);
        hasBypass = true;
      }
      continue;
    }

    normalized.push(arg);
  }

  if (wantsBypass && !hasBypass) {
    normalized.push(CLAUDE_BYPASS_FLAG);
  }

  return normalized;
}

/**
 * preLaunch: Prepare environment before Claude starts
 * Currently a placeholder - can be extended for:
 * - Session state initialization
 * - Environment setup
 * - Pre-launch checks
 */
export async function preLaunch(_cwd: string, _sessionId: string): Promise<void> {
  // Placeholder for future pre-launch logic
  // e.g., session state, environment prep, etc.
}

/**
 * Check if args contain --print or -p flag.
 * When in print mode, Claude outputs to stdout and must not be wrapped in tmux
 * (which would capture stdout and prevent piping to the parent process).
 */
export function isPrintMode(args: string[]): boolean {
  return args.some((arg) => arg === '--print' || arg === '-p');
}

/**
 * Detect raw --madmax / --yolo tokens in launch args. Used before
 * normalizeClaudeLaunchArgs strips them so we can apply OMC-specific
 * launch contracts (e.g. tmux-mandatory on macOS).
 */
export function hasMadmaxFlag(args: string[]): boolean {
  return args.some((arg) => arg === MADMAX_FLAG || arg === YOLO_FLAG);
}

class MadmaxTmuxRequiredError extends Error {
  constructor(public readonly reason: 'missing' | 'launch-failed') {
    super(`madmax requires tmux: ${reason}`);
    this.name = 'MadmaxTmuxRequiredError';
  }
}

function abortMadmaxRequiresTmux(reason: 'missing' | 'launch-failed'): never {
  if (reason === 'missing') {
    console.error('[omc] Error: --madmax/--yolo on macOS requires tmux, but tmux is not installed.');
    console.error('  Install it with: brew install tmux');
  } else {
    console.error('[omc] Error: --madmax/--yolo on macOS requires tmux, but launching tmux failed.');
    console.error('  Verify tmux works: tmux -V && tmux new-session -d -s _omc_probe \\; kill-session -t _omc_probe');
  }
  process.exit(1);
  // process.exit may be intercepted by tests; throwing guarantees the caller
  // stops and prevents accidental fall-through to a direct claude launch.
  throw new MadmaxTmuxRequiredError(reason);
}

/**
 * Sanitize a tmux session name into a Herdr workspace label. Herdr labels are
 * free-form, but the launch label reuses the tmux session identity
 * (buildTmuxSessionName) so the same project maps to a recognizable name in
 * either multiplexer. Characters outside the conservative label alphabet are
 * collapsed to dashes.
 */
export function sanitizeHerdrWorkspaceLabel(sessionName: string): string {
  const sanitized = sessionName
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return sanitized.length > 0 ? sanitized : 'omc-claude';
}

/**
 * Launch Claude as a tab in a fresh Herdr workspace (multiplexer=herdr).
 *
 * Unlike the tmux paths there is nothing to attach to from this process: the
 * Herdr server owns the pane, so we print attach guidance for the Herdr TUI
 * and return immediately. Env forwarding (export prefix plus the
 * sensitive-env file transport) rides the same shell command the tmux paths
 * build, so credentials never reach a command line.
 */
async function runClaudeInHerdrWorkspace(cwd: string, args: string[]): Promise<void> {
  const label = sanitizeHerdrWorkspaceLabel(buildTmuxSessionName(cwd));
  let launch: TmuxClaudeLaunch;
  try {
    launch = buildTmuxClaudeLaunch(args, { useExec: false, preflight: '', inTmux: false });
  } catch (error) {
    console.error(`[omc] Error: unable to prepare Claude launch: ${error instanceof Error ? error.message : error}`);
    throw error;
  }

  let allocatedWorkspaceId: string | undefined;
  let allocatedPaneId: string | undefined;
  try {
    await ensureHerdrServer();
    allocatedWorkspaceId = await herdrCreateWorkspace(cwd, label);
    const tab = await herdrCreateWorkerTab(allocatedWorkspaceId, cwd, 'claude');
    allocatedPaneId = tab.paneId;
    await herdrRunPaneCommand(tab.paneId, launch.command);
    console.log(`[omc] Claude launched in Herdr workspace "${label}" (pane ${tab.paneId}).`);
    console.log('[omc] Attach with the Herdr TUI: run `herdr` and open the workspace.');
  } catch (error) {
    // Close the allocated pane before closing the workspace
    if (allocatedPaneId) {
      try {
        await herdrClosePane(allocatedPaneId);
      } catch {
        // Pane cleanup failure is non-fatal; continue with workspace cleanup
      }
    }
    // Clean up the allocated Herdr workspace before falling back
    if (allocatedWorkspaceId) {
      try {
        await herdrCloseWorkspace(allocatedWorkspaceId);
      } catch {
        // Workspace cleanup failed, but continue with artifact cleanup
      }
    }
    // The pane shell never consumed the transport; remove its artifacts.
    launch.cleanup();
    throw error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * runClaude: Launch Claude CLI (blocks until exit)
 * Handles 3 scenarios:
 * 1. inside-tmux: Launch claude in current pane
 * 2. outside-tmux: Create new tmux session with claude
 * 3. direct: tmux not available, run claude directly
 *
 * When the team multiplexer setting resolves to 'herdr', Claude instead runs
 * as a tab in a Herdr workspace (runClaudeInHerdrWorkspace) and both tmux
 * paths are bypassed; a Herdr failure falls back to the default flow below so
 * an outage never prevents Claude from starting.
 *
 * When --print/-p is present, always runs direct to preserve stdout piping.
 *
 * On macOS, `--madmax` (and its `--yolo` alias) require tmux: if tmux is not
 * installed we exit with a brew install hint rather than silently launching
 * direct. Inside an existing tmux session the current pane is reused. If
 * tmux is installed but new-session/attach-session fails, we surface the
 * error instead of silently demoting to direct mode. A successful herdr
 * launch also satisfies this requirement (the Herdr server, not this
 * process, owns the Claude pane).
 */
export async function runClaude(
  cwd: string,
  args: string[],
  sessionId: string,
  options: { madmaxRequested?: boolean } = {},
): Promise<void> {
  // Print mode must bypass tmux so stdout flows to the parent process (issue #1665)
  if (isPrintMode(args)) {
    runClaudeDirect(cwd, args);
    return;
  }

  if (resolveTeamMultiplexer() === 'herdr') {
    try {
      await runClaudeInHerdrWorkspace(cwd, args);
      return;
    } catch (error) {
      console.error(`[omc] Error: Herdr launch failed: ${error instanceof Error ? error.message : error}`);
      console.error('[omc] Falling back to the default tmux/direct launch path.');
      // fall through to the standard tmux/direct policy below
    }
  }

  const requireTmux = process.platform === 'darwin' && (options.madmaxRequested ?? hasMadmaxFlag(args));
  try {
    if (requireTmux && !process.env.TMUX && !isTmuxAvailable()) {
      abortMadmaxRequiresTmux('missing');
    }

    const policy = resolveLaunchPolicy(process.env, args, { requireTmux });

    switch (policy) {
      case 'inside-tmux':
        runClaudeInsideTmux(cwd, args);
        break;
      case 'outside-tmux':
        runClaudeOutsideTmux(cwd, args, sessionId, { requireTmux });
        break;
      case 'direct':
        if (requireTmux) {
          abortMadmaxRequiresTmux('missing');
        }
        runClaudeDirect(cwd, args);
        break;
    }
  } catch (err) {
    if (err instanceof MadmaxTmuxRequiredError) {
      // Already reported via stderr + process.exit(1); swallow so test harnesses
      // that mock process.exit do not see the synthetic throw escape runClaude.
      return;
    }
    throw err;
  }
}

/**
 * Run Claude inside existing tmux session
 * Launches Claude in current pane
 */
function runClaudeInsideTmux(cwd: string, args: string[]): void {
  // Resolve and authenticate the invoking pane before any tmux option writes.
  // A stale-but-live TMUX_PANE must never be allowed to steer -k at another
  // pane, and an invalid invocation must not mutate tmux's implicit target.
  const currentPaneId = resolveInvokingTmuxPaneId();
  if (!currentPaneId) {
    console.error('[omc] Error: unable to identify the invoking tmux pane; refusing to respawn Claude.');
    process.exit(1);
    return;
  }

  // Enable OSC 52 clipboard forwarding and mouse scrolling in the current tmux session (non-fatal if unsupported).
  try {
    configureTmuxClipboardForCurrentSession({ stdio: 'ignore' });
  } catch { /* non-fatal — user's tmux may not support these options */ }

  try {
    tmuxExec(['set-option', 'mouse', 'on'], { stdio: 'ignore' });
  } catch { /* non-fatal — user's tmux may not support these options */ }

  // Replace the pane's current process instead of keeping this node process as
  // the pane foreground while Claude runs as its child.  respawn-pane kills the
  // the launcher process and starts the quoted shell command in the same pane.
  // Never let tmux choose its active pane implicitly: -k would otherwise kill
  // an unrelated pane when TMUX_PANE is missing or stale.
  const nativeWindows = isNativeWindowsShell();
  const respawnArgs = ['respawn-pane', '-k', '-t', currentPaneId, '-c', cwd];
  if (nativeWindows) {
    // psmux treats a command immediately following respawn-pane options as a
    // target/session argument. Its command must follow the literal separator.
    respawnArgs.push('--');
  }
  let launch: TmuxClaudeLaunch;
  try {
    launch = buildTmuxClaudeLaunch(args, { useExec: true, preflight: '', inTmux: true });
  } catch (error) {
    console.error(`[omc] Error: unable to prepare Claude launch: ${error instanceof Error ? error.message : error}`);
    throw error;
  }
  respawnArgs.push(launch.command);

  try {
    tmuxExec(respawnArgs, { stdio: 'inherit' });
  } catch (error) {
    launch.cleanup();
    const err = error as NodeJS.ErrnoException & { status?: number | null };
    if (err.code === 'ENOENT') {
      console.error('[omc] Error: unable to respawn Claude in the current tmux pane.');
      process.exit(1);
    }
    process.exit(typeof err.status === 'number' ? err.status : 1);
  }
}

function resolveInvokingTmuxPaneId(): string | null {
  const paneId = process.env.TMUX_PANE?.trim();
  if (!paneId || !/^%\d+$/.test(paneId)) return null;

  try {
    // Do not pass the untrusted pane id back to tmux as the query target.
    // With -t, display-message merely echoes a live target and cannot prove
    // that it is the pane belonging to this invoking client. Without -t,
    // tmux resolves the pane from the client's own tty/context instead.
    const resolvedPaneId = tmuxExec(
      ['display-message', '-p', '#{pane_id}'],
      { stdio: 'pipe' },
    ).trim();
    return resolvedPaneId === paneId ? paneId : null;
  } catch {
    return null;
  }
}

/**
 * Env vars that must be forwarded into tmux sessions.
 * tmux new-session inherits the *server's* environment, not the calling
 * process's, so vars set on process.env (e.g. CLAUDE_CONFIG_DIR at launch)
 * are silently lost.  We inject them as `export` statements into the shell
 * command that runs inside the tmux pane, *after* .zshrc/.bashrc sourcing
 * so our values take precedence.
 */
export const TMUX_ENV_FORWARD = [
  // Explicit non-prefix names in the supported launch surface. Prefix-based
  // provider/configuration matching below keeps new supported vars flowing.
  'CLAUDE_CONFIG_DIR',
  'OMC_STATE_DIR',
  'DISABLE_OMC',
  'OMC_NOTIFY',
  'OMC_OPENCLAW',
  'OMC_TELEGRAM',
  'OMC_DISCORD',
  'OMC_SLACK',
  'OMC_WEBHOOK',
  OMC_PLUGIN_ROOT_ENV,
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_MODEL',
  'ANTHROPIC_MODEL',
  'KIMI_API_KEY',
  'ZAI_API_KEY',
  'MINIMAX_API_KEY',
  'AWS_PROFILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_SDK_LOAD_CONFIG',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CA_BUNDLE',
  'PATH',
  'HOME',
  'USERPROFILE',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
];

/**
 * Credential-shaped variables must never reach a command line.
 * `buildEnvExportPrefix` output is handed to tmux as an argument, so anything
 * it interpolates is readable through `/proc/<pid>/cmdline` (world-readable by
 * default on Linux) and through `#{pane_start_command}`. Pattern-matched
 * rather than enumerated so a newly supported provider key is contained by
 * default instead of leaking until someone remembers to add it.
 */
export function isSensitiveTmuxEnvironmentVariable(name: string, value?: string): boolean {
  return /(?:_API_KEY|_AUTH_TOKEN|_SESSION_TOKEN|_ACCESS_KEY_ID|SECRET|PASSWORD|PASSWD|_CREDENTIALS?|_TOKEN)$/i.test(name)
    // Secret segments may sit mid-name (OMC_WEBHOOK_SECRET_V2, ANTHROPIC_API_KEY_BACKUP).
    || /(?:^|_)(?:API_KEY|AUTH_TOKEN|SESSION_TOKEN|ACCESS_KEY_ID|SECRET|PASSWORD|PASSWD|CREDENTIALS?|TOKEN)(?:_|$)/i.test(name)
    // Webhook URLs and custom headers carry credentials in their values.
    || /_(?:WEBHOOK_URL|CUSTOM_HEADERS)$/i.test(name)
    || /^(?:AWS_SECRET_ACCESS_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$/i.test(name)
    // A proxy URL with userinfo (scheme://user:pass@host) carries credentials.
    || (/^(?:HTTP|HTTPS|ALL)_PROXY$/.test(name) && value !== undefined && /:\/\/[^/?#\s]*@/.test(value));
}

function normalizeTmuxEnvironmentName(name: string): string {
  return process.platform === 'win32' ? name.toUpperCase() : name;
}

function getProcessEnvironmentValue(name: string): string | undefined {
  if (process.platform !== 'win32') return process.env[name];

  // Windows environment names are case-insensitive even though Object.keys
  // can expose the live PATH entry as `Path`. Prefer the enumerated matching
  // entry so a casing-only difference cannot drop the launcher's PATH.
  const normalizedName = name.toUpperCase();
  const matchingEntries = Object.entries(process.env)
    .filter(([entryName, value]) => value !== undefined && entryName.toUpperCase() === normalizedName);
  if (matchingEntries.length > 0) return matchingEntries.at(-1)?.[1];
  return process.env[name];
}

export function buildEnvExportPrefix(vars: string[]): string {
  const parts: string[] = [];
  for (const name of vars) {
    const value = getProcessEnvironmentValue(name);
    // A variable missing from this shell is unset in the pane, or the value of an old tmux server would stay.
    if (value === undefined) {
      parts.push(`unset ${name}`);
      continue;
    }
    if (isSensitiveTmuxEnvironmentVariable(name, value)) continue;
    parts.push(`export ${name}=${quoteShellArg(value)}`);
  }
  return parts.length > 0 ? parts.join('; ') + '; ' : '';
}

export interface SensitiveEnvTransport {
  /** Shell fragment that loads the credentials and schedules artifact cleanup. */
  prefix: string;
  /** The secret-bearing file and its private parent directory. */
  paths: string[];
  /** Remove all artifacts immediately; safe to call more than once. */
  cleanup(): void;
}

function emptySensitiveEnvTransport(): SensitiveEnvTransport {
  return { prefix: '', paths: [], cleanup: () => undefined };
}

function removeSensitiveEnvArtifacts(file: string | undefined, dir: string | undefined): void {
  if (file) {
    try {
      rmSync(file, { force: true });
    } catch {
      // Best effort cleanup must not hide the launch error that triggered it.
    }
  }
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup must not hide the launch error that triggered it.
    }
  }
}

/**
 * Forward credential-shaped variables through a private temporary transport.
 * The returned shell prefix contains only artifact paths; the credential
 * values are written to the transport file and loaded immediately before the
 * Claude command. Callers must invoke cleanup() whenever launch preparation or
 * tmux execution fails before the child shell can consume the prefix.
 *
 * POSIX shells source a 0600 `env.sh` file. Native Windows shells `call` a
 * 0600-equivalent `env.cmd` fragment; its parent temp directory and file are
 * removed by the command and by cleanup() on pre-execution failures. Windows
 * values retain the existing percent escaping and NUL/CR/LF rejection.
 */
export function buildSensitiveEnvFilePrefix(vars: string[]): SensitiveEnvTransport {
  const sensitive = vars.filter((name) => {
    const value = getProcessEnvironmentValue(name);
    return value !== undefined && isSensitiveTmuxEnvironmentVariable(name, value);
  });
  if (sensitive.length === 0) return emptySensitiveEnvTransport();

  const nativeWindows = isNativeWindowsShell();
  let dir: string | undefined;
  let file: string | undefined;
  try {
    // Validate and encode Windows values before creating any artifacts. This
    // preserves the command-safety contract without leaving a partial temp
    // directory when a credential contains a rejected control character.
    const values = sensitive.map((name) => ({
      name,
      value: getProcessEnvironmentValue(name) as string,
      encoded: nativeWindows ? escapeForCmdSet(getProcessEnvironmentValue(name) as string) : null,
    }));

    dir = mkdtempSync(join(tmpdir(), 'omc-launch-env-'));
    file = join(dir, nativeWindows ? 'env.cmd' : 'env.sh');
    const body = nativeWindows
      ? `@echo off\r\n${values.map(({ name, encoded }) => `set "${name}=${encoded as string}"`).join('\r\n')}\r\n`
      : `${values.map(({ name, value }) => `export ${name}=${quoteShellArg(value)}`).join('\n')}\n`;
    writeFileSync(file, body, { mode: 0o600 });

    // mkdtempSync is private on POSIX by default, but set both modes
    // explicitly. Windows may ignore POSIX mode bits, so retain the
    // per-user temp ACL and treat chmod as best effort there rather than
    // shelling out to icacls from the launcher.
    try {
      chmodSync(dir, 0o700);
      chmodSync(file, 0o600);
    } catch (error) {
      if (!nativeWindows) throw error;
    }

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      removeSensitiveEnvArtifacts(file, dir);
    };

    const prefix = nativeWindows
      ? `call ${quoteForCmd(file)} & del /f /q ${quoteForCmd(file)} >nul 2>nul & rmdir /s /q ${quoteForCmd(dir)} >nul 2>nul & `
      : `. ${quoteShellArg(file)}; rm -f ${quoteShellArg(file)}; rmdir ${quoteShellArg(dir)} 2>/dev/null; `;
    return { prefix, paths: [file, dir], cleanup };
  } catch (error) {
    removeSensitiveEnvArtifacts(file, dir);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`[omc] Unable to prepare secure credential transport: ${message}`);
  }
}

const TMUX_SESSION_ENV_VARS = new Set(['TMUX', 'TMUX_PANE', 'PSMUX_SESSION', 'CLAUDECODE']);
const TMUX_SHELL_JUNK_ENV_VARS = new Set(['_', 'OLDPWD', 'SHLVL']);

function canonicalTmuxEnvironmentName(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  const normalizedName = normalizeTmuxEnvironmentName(name);
  if (TMUX_SESSION_ENV_VARS.has(normalizedName) || TMUX_SHELL_JUNK_ENV_VARS.has(normalizedName)) return null;

  // Explicit names retain their canonical spelling (notably PATH) while
  // Windows matching remains case-insensitive.
  const explicitName = TMUX_ENV_FORWARD.find(
    (candidate) => normalizeTmuxEnvironmentName(candidate) === normalizedName,
  );
  if (explicitName) return explicitName;

  // Keep newly introduced supported provider/configuration variables from
  // regressing at this boundary. Values still come from this launcher's
  // process.env; the prefixes only classify the supported surface.
  if (normalizedName.startsWith('ANTHROPIC_') || normalizedName.startsWith('CLAUDE_') || normalizedName.startsWith('OMC_')) {
    return normalizedName;
  }
  if (/^(?:HTTP|HTTPS|ALL|NO)_PROXY$/.test(normalizedName)) return normalizedName;
  if (
    normalizedName === 'NODEFAULTCURRENTDIRECTORYINEXEPATH'
    || normalizedName === 'NODE_EXTRA_CA_CERTS'
    || normalizedName === 'NODE_TLS_REJECT_UNAUTHORIZED'
    || normalizedName.startsWith('SSL_CERT_')
    || normalizedName.endsWith('_CA_BUNDLE')
  ) return normalizedName;
  return null;
}

/**
 * Capture the launcher's effective environment instead of relying on the
 * tmux server snapshot. The launcher may receive provider credentials,
 * routing/model overrides, state paths, proxy settings, and TLS configuration
 * after the server was started; forwarding the current values preserves the
 * direct-launch contract across respawn-pane.
 */
function getEffectiveTmuxEnvironment(): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const canonicalName = canonicalTmuxEnvironmentName(name);
    if (canonicalName) forwarded[canonicalName] = value;
  }
  return forwarded;
}

/**
 * Build the command that respawn-pane runs for an in-tmux Claude launch.
 *
 * On POSIX shells, the explicit final `exec` is required because this command
 * replaces the launcher node process in the existing pane, leaving Claude as
 * the pane's foreground process after any login-shell setup and env exports.
 */
interface TmuxClaudeLaunch {
  command: string;
  cleanup(): void;
}

// Basics a shell needs stay out of the unset list, so a pane keeps PATH, HOME and the like.
const TMUX_ENV_NEVER_UNSET = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TMP', 'TEMP',
]);

// Names the tmux server exports to panes, from the session and the global scope.
// A failed query contributes no names, and the launch continues.
function tmuxServerEnvironmentNames(): string[] {
  const names: string[] = [];
  for (const args of [['show-environment'], ['show-environment', '-g']]) {
    try {
      for (const line of tmuxExec(args, { stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')) {
        const separator = line.indexOf('=');
        if (separator > 0) names.push(line.slice(0, separator));
      }
    } catch {
      // No tmux server or no session: this scope contributes no names to unset.
    }
  }
  return names;
}

// Supported variables this launcher's shell does not set, as they may still sit in a reused pane.
function tmuxEnvironmentNamesToUnset(): string[] {
  const names = new Set(TMUX_ENV_FORWARD);
  for (const name of tmuxServerEnvironmentNames()) {
    const canonicalName = canonicalTmuxEnvironmentName(name);
    if (canonicalName) names.add(canonicalName);
  }
  // The Windows launch sets NoDefaultCurrentDirectoryInExePath itself before the unsets run; unsetting it here would clear that guard.
  return [...names].filter((name) => (
    !TMUX_ENV_NEVER_UNSET.has(normalizeTmuxEnvironmentName(name))
    && normalizeTmuxEnvironmentName(name) !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH'
    && getProcessEnvironmentValue(name) === undefined
  ));
}

function withoutSensitiveEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([name, value]) => !isSensitiveTmuxEnvironmentVariable(name, value)),
  );
}

function buildTmuxClaudeLaunch(
  args: string[],
  options: { useExec: boolean; preflight: string; inTmux: boolean },
): TmuxClaudeLaunch {
  const forwardedEnv = getEffectiveTmuxEnvironment();
  const forwardedEnvNames = Object.keys(forwardedEnv);
  // Supported variables this shell lacks are unset in a tmux pane; a reused pane would keep their stale values.
  // Only a command that goes to tmux reads the tmux server environment.
  const unsetNames = options.inTmux ? tmuxEnvironmentNamesToUnset() : [];
  const nativeWindows = isNativeWindowsShell();
  const transport = buildSensitiveEnvFilePrefix(forwardedEnvNames);
  try {
    const rawClaudeCmd = nativeWindows
      ? buildTmuxShellCommandWithEnv('claude', args, withoutSensitiveEnv(forwardedEnv))
      : buildTmuxShellCommand('claude', args);
    const envPrefix = nativeWindows
      ? transport.prefix
      : `${buildEnvExportPrefix(forwardedEnvNames)}${transport.prefix}`;
    // On Windows, the cmd wrapper runs NoDefaultCurrentDirectoryInExePath=1 first, then the unsets, then the
    // 'where claude' check. The wrapper is needed because the pane shell may be PowerShell, where a bare `&` is invalid.
    const windowsSecurityPrefix = nativeWindows
      ? 'set "NoDefaultCurrentDirectoryInExePath=1" && '
      : '';
    const windowsUnsetPrefix = nativeWindows
      ? unsetNames.map((name) => `set "${name}=" & `).join('')
      : '';
    const missingBinaryGuard = nativeWindows
      ? '(where claude >nul 2>nul || (echo [omc] Error: claude CLI not found in PATH. 1>&2 & exit /b 1)) && '
      : "command -v claude >/dev/null 2>&1 || { echo '[omc] Error: claude CLI not found in PATH.' >&2; exit 127; }; ";
    // Unix unsets run in the login shell's exec line, before the RC files, so RC values survive.
    const command = wrapWithLoginShell(
      `${windowsSecurityPrefix}${windowsUnsetPrefix}${envPrefix}${options.preflight}${missingBinaryGuard}${options.useExec ? 'exec ' : ''}${rawClaudeCmd}`,
      nativeWindows ? [] : unsetNames,
    );
    return { command, cleanup: transport.cleanup };
  } catch (error) {
    transport.cleanup();
    throw error;
  }
}

export function buildTmuxClaudeCommand(args: string[]): string {
  return buildTmuxClaudeLaunch(args, { useExec: true, preflight: '', inTmux: true }).command;
}

/**
 * Run Claude outside tmux - create new session.
 *
 * `requireTmux=true` (set by --madmax on macOS) turns the tmux launch
 * failures from silent demotions into hard errors with a remediation hint.
 */
function runClaudeOutsideTmux(
  cwd: string,
  args: string[],
  _sessionId: string,
  options: { requireTmux?: boolean } = {},
): void {
  // Drain any pending terminal Device Attributes (DA1) response from stdin.
  // When tmux attach-session sends a DA1 query, the terminal replies with
  // \e[?6c which lands in the pty buffer before Claude reads input.
  // A short sleep lets the response arrive, then tcflush discards it.
  // Wrap in login shell so .bashrc/.zshrc are sourced (PATH, nvm, etc.)
  // Env exports are injected after RC sourcing so they override stale tmux server env.
  const preflight = isNativeWindowsShell()
    ? ''
    : `sleep 0.3; perl -e 'use POSIX;tcflush(0,TCIFLUSH)' 2>/dev/null; `;
  const sessionName = buildTmuxSessionName(cwd);
  let launch: TmuxClaudeLaunch;
  try {
    launch = buildTmuxClaudeLaunch(args, { useExec: false, preflight, inTmux: true });
  } catch (error) {
    console.error(`[omc] Error: unable to prepare Claude launch: ${error instanceof Error ? error.message : error}`);
    throw error;
  }
  const claudeCmd = launch.command;

  try {
    tmuxExec(['new-session', '-d', '-s', sessionName, '-c', cwd, claudeCmd], { stripTmux: true, stdio: 'inherit' });
  } catch {
    launch.cleanup();
    if (options.requireTmux) {
      abortMadmaxRequiresTmux('launch-failed');
    }
    runClaudeDirect(cwd, args);
    return;
  }

  try {
    configureTmuxClipboardForSession(sessionName, { stripTmux: true, stdio: 'ignore' });
  } catch {
    /* non-fatal — user's tmux may not support these options */
  }

  try {
    tmuxExec(['set-option', '-t', sessionName, 'mouse', 'on'], { stripTmux: true, stdio: 'ignore' });
  } catch {
    /* non-fatal — user's tmux may not support these options */
  }

  try {
    tmuxExec(['attach-session', '-t', sessionName], { stripTmux: true, stdio: 'inherit' });
  } catch {
    if (options.requireTmux) {
      abortMadmaxRequiresTmux('launch-failed');
    }
    // If the detached session still exists, preserve it so interrupted
    // attach paths (SSH disconnect, terminal drop, etc.) do not kill or
    // duplicate a valid Claude session.
    try {
      tmuxExec(['has-session', '-t', sessionName], { stripTmux: true, stdio: 'ignore' });
      return;
    } catch {
      // The detached command may have exited before sourcing its transport;
      // there is no remaining child shell that can perform its in-command
      // cleanup, so remove artifacts before the direct fallback.
      launch.cleanup();
      runClaudeDirect(cwd, args);
    }
  }
}

/**
 * Run Claude directly (no tmux)
 * Fallback when tmux is not available
 */
function runClaudeDirect(cwd: string, args: string[]): void {
  try {
    if (process.platform === 'win32') {
      const comspec = process.env.COMSPEC || 'cmd.exe';
      const commandLine = ['claude', ...args].map(quoteForCmd).join(' ');
      const result = spawnSync(comspec, ['/d', '/s', '/c', commandLine], {
        cwd,
        stdio: 'inherit',
        windowsVerbatimArguments: true,
      });
      // Handle cmd.exe not found (ENOENT) or command not recognized (exit 9009)
      const spawnError = result.error as NodeJS.ErrnoException | undefined;
      if (spawnError?.code === 'ENOENT' || result.status === 9009) {
        console.error('[omc] Error: claude CLI not found in PATH.');
        process.exit(1);
      }
      // Propagate Claude's exit code so omc does not swallow failures
      if (result.status !== 0) {
        process.exit(result.status ?? 1);
      }
    } else {
      execFileSync('claude', args, {
        cwd,
        stdio: 'inherit',
      });
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number | null };
    if (err.code === 'ENOENT') {
      console.error('[omc] Error: claude CLI not found in PATH.');
      process.exit(1);
    }
    // Propagate Claude's exit code so omc does not swallow failures
    process.exit(typeof err.status === 'number' ? err.status : 1);
  }
}

/**
 * postLaunch: Cleanup after Claude exits
 * Currently a placeholder - can be extended for:
 * - Session cleanup
 * - State finalization
 * - Post-launch reporting
 */
export async function postLaunch(_cwd: string, _sessionId: string): Promise<void> {
  // Placeholder for future post-launch logic
  // e.g., cleanup, finalization, etc.
}

/**
 * Main launch command entry point
 * Orchestrates the 3-phase launch: preLaunch -> run -> postLaunch
 */
/**
 * Parse `--plugin-dir <path>` / `--plugin-dir=<path>` from launch args (non-consuming).
 *
 * Returns the resolved absolute path if found, or null. The flag is NOT removed
 * from `args` — it must still forward to Claude Code's plugin loader untouched.
 */
export function parsePluginDirArg(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--plugin-dir') {
      const next = args[i + 1];
      if (typeof next === 'string' && next.length > 0) {
        return resolvePluginDirArg(next);
      }
    } else if (typeof a === 'string' && a.startsWith('--plugin-dir=')) {
      const value = a.slice('--plugin-dir='.length);
      if (value.length > 0) {
        return resolvePluginDirArg(value);
      }
    }
  }
  return null;
}

export async function launchCommand(args: string[]): Promise<void> {
  // Capture --plugin-dir <path> so the HUD wrapper (and any other env-aware
  // child of Claude Code) can resolve the active plugin root via OMC_PLUGIN_ROOT.
  // Non-consuming: the flag still flows through to Claude Code untouched.
  const pluginDir = parsePluginDirArg(args);
  if (pluginDir) {
    process.env[OMC_PLUGIN_ROOT_ENV] = pluginDir;
  }

  // Extract OMC-specific --notify flag before passing remaining args to Claude CLI
  const { notifyEnabled, notifyFlagPresent, remainingArgs } = extractNotifyFlag(args);
  if (!notifyEnabled) {
    process.env.OMC_NOTIFY = '0';
  } else if (notifyFlagPresent) {
    // An explicit --notify true overrides an inherited OMC_NOTIFY=0.
    process.env.OMC_NOTIFY = '1';
  }

  // Extract OMC-specific --openclaw flag (presence-based, no value consumption)
  const { openclawEnabled, remainingArgs: argsAfterOpenclaw } = extractOpenClawFlag(remainingArgs);
  if (openclawEnabled === true) {
    process.env.OMC_OPENCLAW = '1';
  } else if (openclawEnabled === false) {
    process.env.OMC_OPENCLAW = '0';
  }

  // Extract OMC-specific --telegram flag (presence-based)
  const { telegramEnabled, remainingArgs: argsAfterTelegram } = extractTelegramFlag(argsAfterOpenclaw);
  if (telegramEnabled === true) {
    process.env.OMC_TELEGRAM = '1';
  } else if (telegramEnabled === false) {
    process.env.OMC_TELEGRAM = '0';
  }

  // Extract OMC-specific --discord flag (presence-based)
  const { discordEnabled, remainingArgs: argsAfterDiscord } = extractDiscordFlag(argsAfterTelegram);
  if (discordEnabled === true) {
    process.env.OMC_DISCORD = '1';
  } else if (discordEnabled === false) {
    process.env.OMC_DISCORD = '0';
  }

  // Extract OMC-specific --slack flag (presence-based)
  const { slackEnabled, remainingArgs: argsAfterSlack } = extractSlackFlag(argsAfterDiscord);
  if (slackEnabled === true) {
    process.env.OMC_SLACK = '1';
  } else if (slackEnabled === false) {
    process.env.OMC_SLACK = '0';
  }

  // Extract OMC-specific --webhook flag (presence-based)
  const { webhookEnabled, remainingArgs: argsAfterWebhook } = extractWebhookFlag(argsAfterSlack);
  if (webhookEnabled === true) {
    process.env.OMC_WEBHOOK = '1';
  } else if (webhookEnabled === false) {
    process.env.OMC_WEBHOOK = '0';
  }

  let profileFlag: { profileName: string | undefined; remainingArgs: string[] };
  try {
    profileFlag = extractProfileFlag(argsAfterWebhook);
  } catch (err) {
    console.error(`[omc] Error: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  // Extract OMC-specific --headroom flag: the session goes through the local Headroom proxy.
  // Nothing is written to settings.json; the variables reach tmux panes via TMUX_ENV_FORWARD.
  const { headroomEnabled, remainingArgs: argsAfterHeadroom } = extractHeadroomFlag(profileFlag.remainingArgs);
  if (headroomEnabled) {
    const headroom = await resolveHeadroomLaunch(process.env);
    if (!headroom.ok) {
      console.error(`[omc] ${headroom.message}`);
      process.exit(1);
    }
    Object.assign(process.env, headroom.env);
    console.error(`[omc] ${headroom.notice}`);
  }

  const cwd = process.cwd();

  // Pre-flight: check for nested session
  if (process.env.CLAUDECODE) {
    console.error('[omc] Error: Already inside a Claude Code session. Nested launches are not supported.');
    process.exit(1);
  }

  // Pre-flight: check claude CLI availability
  if (!isClaudeAvailable()) {
    console.error('[omc] Error: claude CLI not found. Install Claude Code first:');
    console.error('  https://code.claude.com/docs/en/setup');
    process.exit(1);
  }

  let profileDir: string | undefined;
  try {
    profileDir = resolveLaunchProfileDir(profileFlag.profileName);
  } catch (err) {
    console.error(`[omc] Error: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  const launchConfigDir = prepareOmcLaunchConfigDir(profileDir);
  if (isDefaultClaudeConfigDirPath(launchConfigDir)) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = launchConfigDir;
  }

  // --model-profile selects the profile for this launch; its main model fills --model
  const { modelProfile, missingName, remainingArgs: argsAfterProfile } = extractModelProfileFlag(argsAfterHeadroom);
  if (missingName) {
    console.error('[omc] Error: --model-profile requires a profile name.');
    process.exit(1);
  }
  let launchArgs = argsAfterProfile;
  if (modelProfile) {
    // The environment names the profile before the config loads: the loader then takes this name, so a stale
    // activeModelProfile in the file (a profile deleted by hand) does not stop the launch that is meant to pass it.
    const envBefore = process.env.OMC_MODEL_PROFILE;
    process.env.OMC_MODEL_PROFILE = modelProfile;
    // A name that no config defines is refused here: the loader only warns about an unknown name it is given by the environment,
    // and the launch would then run on the default models without the user noticing.
    const config = loadConfig(process.cwd());
    const defined = listModelProfileNames(config);
    if (!defined.includes(modelProfile)) {
      if (envBefore === undefined) delete process.env.OMC_MODEL_PROFILE;
      else process.env.OMC_MODEL_PROFILE = envBefore;
      console.error(`[omc] Error: model profile "${modelProfile}" is not defined. Defined: ${defined.join(', ') || 'none'}`);
      process.exit(1);
    }
    launchArgs = withProfileMainModel(argsAfterProfile, config.modelProfiles?.[modelProfile]?.main);
  }

  // Read the raw flag before normalization maps --madmax/--yolo away.
  const madmaxRequested = hasMadmaxFlag(launchArgs);
  const normalizedArgs = normalizeClaudeLaunchArgs(launchArgs);
  const sessionId = `omc-${Date.now()}-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;

  // Phase 1: preLaunch
  try {
    await preLaunch(cwd, sessionId);
  } catch (err) {
    // preLaunch errors must NOT prevent Claude from starting
    console.error(`[omc] preLaunch warning: ${err instanceof Error ? err.message : err}`);
  }

  // Phase 2: run
  try {
    await runClaude(cwd, normalizedArgs, sessionId, { madmaxRequested });
  } finally {
    // Phase 3: postLaunch
    await postLaunch(cwd, sessionId);
  }
}
