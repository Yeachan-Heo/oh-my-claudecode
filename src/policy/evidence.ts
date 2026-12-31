/**
 * Evidence for the policy checks: the settings files and the MCP server definitions that Claude Code reads for this
 * repository, each with the path that names it in a finding (`ocPath`, `<source>:<dotted path>`).
 *
 * Sources, highest precedence first: managed settings (`managed-settings.d/*.json` in reverse name order, then
 * `managed-settings.json`), local (`.claude/settings.local.json`), project (`.claude/settings.json`), user
 * (`<config dir>/settings.json`). MCP servers come from `.mcp.json` (project), `~/.claude.json` (the local scope under
 * the project's key, and the user scope at the top level) and `managed-mcp.json`. The managed locations are the
 * platform ones documented in managed-settings.md.
 *
 * A file that exists but is not valid JSON makes the evidence unreadable: `collectEvidence` throws `PolicyEvidenceError`
 * and names the file. A missing file is no source.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { platform } from 'os';
import { basename, join, resolve } from 'path';
import { getClaudeJsonPathForConfigDir } from '../installer/mcp-registry.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';

export class PolicyEvidenceError extends Error {}

export type JsonObject = Record<string, unknown>;

/** Settings of one source. `label` is the `<source>` part of an `ocPath`, such as `settings.local`. */
export interface SettingsSource {
  label: string;
  file: string;
  data: JsonObject;
}

/** One MCP server definition as written. `label` is `mcp-json`, `claude-json.local`, `claude-json.user` or `managed-mcp`. */
export interface McpServerEvidence {
  name: string;
  label: string;
  file: string;
  config: JsonObject;
  ocPath: string;
}

export interface PolicyEvidence {
  /** The repository directory the evidence was read for. */
  cwd: string;
  /** Settings sources, highest precedence first. */
  settings: SettingsSource[];
  mcpServers: McpServerEvidence[];
}

export interface EvidenceOptions {
  /** Repository directory; the current directory by default. */
  cwd?: string;
  /** Claude Code configuration directory; `getClaudeConfigDir()` by default. */
  claudeConfigDir?: string;
  /** Path of `.claude.json`; `~/.claude.json` by default. */
  claudeJsonPath?: string;
  /** Directory of the managed settings; the platform location by default. */
  managedRoot?: string;
}

/** The platform directory of the managed settings (managed-settings.md). */
export function defaultManagedRoot(): string {
  switch (platform()) {
    case 'darwin':
      return '/Library/Application Support/ClaudeCode';
    case 'win32':
      return 'C:\\Program Files\\ClaudeCode';
    default:
      return '/etc/claude-code';
  }
}

function readJsonObject(file: string): JsonObject | null {
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new PolicyEvidenceError(`cannot parse ${basename(file)}: not valid JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PolicyEvidenceError(`cannot read ${basename(file)}: the document is not a JSON object`);
  }
  return parsed as JsonObject;
}

function serversOf(document: JsonObject | null): JsonObject {
  const servers = document?.mcpServers;
  return servers !== null && typeof servers === 'object' && !Array.isArray(servers) ? (servers as JsonObject) : {};
}

/** The managed settings sources of a root, highest precedence first. Only these: a check of the managed settings reads no other file. */
export function managedSettingsSources(root: string): SettingsSource[] {
  const sources: SettingsSource[] = [];
  const dropInDir = join(root, 'managed-settings.d');
  if (existsSync(dropInDir) && statSync(dropInDir).isDirectory()) {
    const names = readdirSync(dropInDir).filter((name) => name.endsWith('.json')).sort((a, b) => b.localeCompare(a));
    for (const name of names) {
      const file = join(dropInDir, name);
      const data = readJsonObject(file);
      if (data) sources.push({ label: 'settings.managed', file, data });
    }
  }
  const base = join(root, 'managed-settings.json');
  const data = readJsonObject(base);
  if (data) sources.push({ label: 'settings.managed', file: base, data });
  return sources;
}

/** Reads every policy input for `cwd`. Throws `PolicyEvidenceError` for an unreadable file. */
export function collectEvidence(options: EvidenceOptions = {}): PolicyEvidence {
  const cwd = resolve(options.cwd ?? process.cwd());
  const configDir = options.claudeConfigDir ?? getClaudeConfigDir();
  const managedRoot = options.managedRoot ?? defaultManagedRoot();
  // Claude Code reads .claude.json from CLAUDE_CONFIG_DIR when it is set, so the file follows the config dir.
  const claudeJsonPath = options.claudeJsonPath ?? getClaudeJsonPathForConfigDir(configDir);

  const settings: SettingsSource[] = managedSettingsSources(managedRoot);
  const local = join(cwd, '.claude', 'settings.local.json');
  const project = join(cwd, '.claude', 'settings.json');
  const user = join(configDir, 'settings.json');
  for (const [label, file] of [
    ['settings.local', local],
    ['settings.project', project],
    ['settings.user', user],
  ] as const) {
    const data = readJsonObject(file);
    if (data) settings.push({ label, file, data });
  }

  const mcpServers: McpServerEvidence[] = [];
  const addServers = (label: string, file: string, servers: JsonObject): void => {
    for (const [name, config] of Object.entries(servers)) {
      const entry = config !== null && typeof config === 'object' && !Array.isArray(config) ? (config as JsonObject) : {};
      mcpServers.push({ name, label, file, config: entry, ocPath: `${label}:mcpServers.${name}` });
    }
  };
  const mcpJsonPath = join(cwd, '.mcp.json');
  addServers('mcp-json', mcpJsonPath, serversOf(readJsonObject(mcpJsonPath)));

  const claudeJson = readJsonObject(claudeJsonPath);
  const projects = claudeJson?.projects;
  // Claude Code writes the project key as the path it launched in; the key may spell the same path with other separators.
  const projectKey = (path: string) => {
    const normal = path.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? normal.toLowerCase() : normal;
  };
  const wanted = projectKey(cwd);
  const projectEntry = projects !== null && typeof projects === 'object' && !Array.isArray(projects)
    ? Object.entries(projects as JsonObject).find(([key]) => projectKey(key) === wanted)?.[1]
    : undefined;
  if (projectEntry !== null && typeof projectEntry === 'object') {
    addServers('claude-json.local', claudeJsonPath, serversOf(projectEntry as JsonObject));
  }
  addServers('claude-json.user', claudeJsonPath, serversOf(claudeJson));

  const managedMcpPath = join(managedRoot, 'managed-mcp.json');
  addServers('managed-mcp', managedMcpPath, serversOf(readJsonObject(managedMcpPath)));

  return { cwd, settings, mcpServers };
}

/** The value at a dotted path inside a settings object, or undefined. */
export function valueAt(data: unknown, path: readonly string[]): unknown {
  let current: unknown = data;
  for (const key of path) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as JsonObject)[key];
  }
  return current;
}

/** The value a setting takes under Claude Code's precedence, with the source that sets it. */
export function effectiveSetting(
  evidence: PolicyEvidence,
  path: readonly string[],
): { value: unknown; source: SettingsSource } | null {
  for (const source of evidence.settings) {
    const value = valueAt(source.data, path);
    if (value !== undefined) return { value, source };
  }
  return null;
}

/** Every source that sets a path, highest precedence first (for lists that merge across sources). */
export function settingValues(
  evidence: PolicyEvidence,
  path: readonly string[],
): { value: unknown; source: SettingsSource }[] {
  return evidence.settings.flatMap((source) => {
    const value = valueAt(source.data, path);
    return value === undefined ? [] : [{ value, source }];
  });
}

/** The `ocPath` of a dotted setting in a source: `<source label>:<dotted path>`. */
export function ocPathOf(source: { label: string }, path: readonly string[]): string {
  return `${source.label}:${path.join('.')}`;
}
