/**
 * `omc mcp servers`, `omc mcp tools` and `omc mcp call` - list the MCP servers of
 * the Claude config (user and local scope), the project .mcp.json (project scope) and the enabled plugins,
 * and call their tools from the shell.
 *
 * The client is the MCP TypeScript SDK. OMC keeps no OAuth tokens and does not use the
 * login of Claude Code: a server that answers 401 is reported with what to do instead.
 * `tools` and `call` start the server or connect to it, so they need OMC_MCP_CALL=1.
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Command } from 'commander';
import chalk from 'chalk';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { getClaudeMcpConfigPath } from '../../installer/mcp-registry.js';
import { isRemoteMcpDisabled } from '../../lib/security-config.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { isComputerDriverEntry, isComputerServer } from '../../../scripts/lib/computer-use.mjs';

/** A usage error: printed as is, the command exits 2 and connects to nothing. */
class McpUsageError extends Error {}

interface ServerEntry {
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** The variables Claude Code gives a stdio server of a plugin, and substitutes in its entry. */
interface PluginVariables {
  /** CLAUDE_PLUGIN_ROOT: the install path of the plugin. */
  root: string;
  /** CLAUDE_PLUGIN_DATA: <Claude config directory>/plugins/data/<id>, where <id> has every character outside [A-Za-z0-9_-] replaced by '-'. */
  data: string;
  /** CLAUDE_PROJECT_DIR: the working directory. */
  projectDir: string;
}

/** A server the command can run: a config entry, or an ad hoc --stdio or --url target. */
interface ServerTarget {
  name: string;
  entry: ServerEntry;
  adHoc?: true;
  /** Set for a plugin's server only. */
  pluginVariables?: PluginVariables;
}

interface ConfiguredServer extends ServerTarget {
  source: 'user' | 'project' | 'local' | 'plugin';
  /** Turned off for this project: listed in disabledMcpServers, rejected in disabledMcpjsonServers, a project server while a settings file cannot be read, or any server while the repository cannot be read. tools and call refuse it. */
  disabled: boolean;
}

export interface McpServersOptions {
  json?: boolean;
}

export interface McpTargetOptions {
  allowProjectServers?: boolean;
  stdio?: string;
  url?: string;
}

export interface McpToolsOptions extends McpTargetOptions {
  json?: boolean;
}

export interface McpCallOptions extends McpToolsOptions {
  args?: string;
}

type ResolvedTransport =
  | { kind: 'stdio'; command: string }
  | { kind: 'http' | 'sse'; url: string }
  | { kind: 'ws' };

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const ENVIRONMENT_HELP = `
Environment:
  OMC_MCP_CALL=1   Required for tools and call: they start the server or connect to its url`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a JSON file; a missing file is undefined. A UTF-8 byte order mark, which Windows editors write, is dropped. With blankIsMissing, a file that holds only whitespace is undefined too. The parser's message is left out: it can quote a fragment of the file, and the file holds secrets. */
function readJsonFile(path: string, options: { blankIsMissing?: boolean } = {}): unknown {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  if (options.blankIsMissing && text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Cannot read MCP config ${path}: the file is not valid JSON`);
  }
}

/** Prints a warning on stderr. It names the file or plugin that was skipped, never the content. */
function warn(message: string): void {
  console.error(chalk.yellow(`Warning: ${message}`));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads a file other than the Claude config: a broken one is skipped with a warning, so the command goes on without it. */
function readOptionalJson(path: string): unknown {
  try {
    return readJsonFile(path);
  } catch (error) {
    warn(errorMessage(error));
    return undefined;
  }
}

function mcpServersOf(parsed: unknown): Record<string, ServerEntry> {
  return isRecord(parsed) && isRecord(parsed.mcpServers) ? (parsed.mcpServers as Record<string, ServerEntry>) : {};
}

/** The servers of a plugin file: its mcpServers map, or the whole file as a flat map of name to entry, which plugin .mcp.json files often are. */
function serversInFile(parsed: unknown): Record<string, ServerEntry> {
  if (!isRecord(parsed)) return {};
  return 'mcpServers' in parsed ? mcpServersOf(parsed) : (parsed as Record<string, ServerEntry>);
}

/** Project keys are compared with forward slashes, so a Windows path matches a key written with either separator. */
function normalizeKey(path: string): string {
  return path.replace(/\\/g, '/');
}

/** The checkout that holds a directory, and the key under which Claude Code keeps the config of that directory. The root is the directory whose .git is a directory, or for a linked worktree (whose .git is a file) its main checkout; a worktree of a bare repository and a submodule stay their own root. The key is the root, except for a worktree of a bare repository, whose key is the bare repository's directory, as Claude Code keys the config of its worktrees. Undefined outside a repository. Throws when a file that names the root cannot be read. */
function repositoryOf(projectDir: string): { root: string; key: string } | undefined {
  let root = projectDir;
  while (!existsSync(join(root, '.git'))) {
    const parent = dirname(root);
    if (parent === root) return undefined;
    root = parent;
  }
  const marker = join(root, '.git');
  if (statSync(marker).isDirectory()) return { root, key: root };
  const shared = sharedDirOf(root, marker);
  if (shared === undefined) return { root, key: root };
  return basename(shared) === '.git' ? { root: dirname(shared), key: dirname(shared) } : { root, key: shared };
}

/** A linked worktree's .git file reads "gitdir: <dir>"; that dir's commondir names the shared directory. Undefined when there is no commondir, as for a submodule, which is its own repository. Only a missing commondir (ENOENT) means that: any other read error is thrown, so the repository is reported as unreadable rather than taken for a submodule. */
function sharedDirOf(worktreeRoot: string, marker: string): string | undefined {
  const gitdir = /^gitdir:[ \t]*(.+?)\s*$/m.exec(readFileSync(marker, 'utf8'))?.[1];
  if (gitdir === undefined) return undefined;
  const linkedDir = resolve(worktreeRoot, gitdir);
  let commondir: string;
  try {
    commondir = readFileSync(join(linkedDir, 'commondir'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return resolve(linkedDir, commondir.trim());
}

/** Where Claude Code keeps the config of a directory. root is the root of its checkout, where the local settings file lives (undefined outside a repository). keys are the keys that config is stored under: the repository's key, then the directory itself. pluginKeys are the projectPath values of a plugin install that apply here: the checkout root, then the directory itself. Undefined when the repository cannot be read: it warns, since what the repository holds is then unknown. */
interface ProjectScope {
  root: string | undefined;
  keys: string[];
  pluginKeys: string[];
}

function projectScopeOf(projectDir: string): ProjectScope | undefined {
  let repository: { root: string; key: string } | undefined;
  try {
    repository = repositoryOf(projectDir);
  } catch (error) {
    warn(`cannot read the repository of ${projectDir}: ${errorMessage(error)}`);
    return undefined;
  }
  if (repository === undefined) return { root: undefined, keys: [projectDir], pluginKeys: [projectDir] };
  const { root, key } = repository;
  return {
    root,
    keys: key === projectDir ? [projectDir] : [key, projectDir],
    pluginKeys: root === projectDir ? [projectDir] : [root, projectDir],
  };
}

/** A field of this project's entry in the Claude config (projects[<key>]), from the first of the project's keys that stores it. */
function projectSettingOf(parsed: unknown, keys: string[], field: string): unknown {
  const projects = isRecord(parsed) && isRecord(parsed.projects) ? parsed.projects : {};
  for (const key of keys) {
    const stored = Object.entries(projects).find(([path]) => normalizeKey(path) === normalizeKey(key))?.[1];
    if (isRecord(stored) && stored[field] !== undefined) return stored[field];
  }
  return undefined;
}

/** Local-scope servers: the mcpServers of this project in the Claude config. */
function localServersOf(parsed: unknown, keys: string[]): Record<string, ServerEntry> {
  const stored = projectSettingOf(parsed, keys, 'mcpServers');
  return isRecord(stored) ? (stored as Record<string, ServerEntry>) : {};
}

/** The servers the user turned off with /mcp for this project (disabledMcpServers). */
function disabledServersOf(parsed: unknown, keys: string[]): Set<string> {
  const stored = projectSettingOf(parsed, keys, 'disabledMcpServers');
  return new Set(Array.isArray(stored) ? stored.filter((name): name is string => typeof name === 'string') : []);
}

/** The scope order of an install record: a local install wins over a project one, which wins over a user one, as Claude Code resolves them. */
function scopeRankOf(record: Record<string, unknown>): number {
  if (record.scope === 'local') return 0;
  return record.scope === 'project' ? 1 : 2;
}

/** A user install applies in every directory; a project or local install only in the project it names. */
function appliesHere(record: Record<string, unknown>, keys: string[]): boolean {
  if (record.scope !== 'project' && record.scope !== 'local') return true;
  return typeof record.projectPath === 'string' && keys.includes(normalizeKey(record.projectPath));
}

/** Whether the root of a repository holds this project's local settings. Claude Code uses the root unless the repository is the home directory, the platform is Windows, or the root, its .git or its .claude is owned by another user. */
function rootLocalApplies(root: string): boolean {
  if (process.platform === 'win32' || root === homedir()) return false;
  const owned = (path: string): boolean => statSync(path).uid === process.getuid?.();
  try {
    return owned(root) && owned(join(root, '.git')) && (!existsSync(join(root, '.claude')) || owned(join(root, '.claude')));
  } catch {
    // A root whose files cannot be stat'ed is not this user's: the working directory's file is then the only one read.
    return false;
  }
}

/** The files that hold this project's local settings. Claude Code keeps them at the repository root when it started in a subdirectory of one. A file that an earlier version left in the working directory is read too, and the root file wins over it. */
function localSettingsPaths(projectDir: string, root: string | undefined): string[] {
  const paths = [join(projectDir, '.claude', 'settings.local.json')];
  if (root !== undefined && root !== projectDir && rootLocalApplies(root)) paths.push(join(root, '.claude', 'settings.local.json'));
  return paths;
}

/** The settings files that decide which plugins start and which project servers run, parsed, in the order they override each other: user, project shared, then local. Undefined when one of them cannot be read; its warning names it. */
function readSettings(configDir: string, projectDir: string, root: string | undefined): Array<Record<string, unknown>> | undefined {
  const settings: Array<Record<string, unknown>> = [];
  for (const path of [join(configDir, 'settings.json'), join(projectDir, '.claude', 'settings.json'), ...localSettingsPaths(projectDir, root)]) {
    let parsed: unknown;
    try {
      // A blank settings file holds nothing, the same as a missing one.
      parsed = readJsonFile(path, { blankIsMissing: true });
    } catch (error) {
      warn(errorMessage(error));
      return undefined;
    }
    if (isRecord(parsed)) settings.push(parsed);
  }
  return settings;
}

/** The enabledPlugins flags; each settings file overrides the ones before it. */
function enabledFlags(settings: Array<Record<string, unknown>>): Map<string, boolean> {
  const flags = new Map<string, boolean>();
  for (const file of settings) {
    const enabled = isRecord(file.enabledPlugins) ? file.enabledPlugins : {};
    for (const [id, flag] of Object.entries(enabled)) {
      if (typeof flag === 'boolean') flags.set(id, flag);
    }
  }
  return flags;
}

/** The project .mcp.json servers the user rejected: disabledMcpjsonServers in the settings files and in this project's entry of the Claude config. */
function rejectedProjectServers(settings: Array<Record<string, unknown>>, claudeConfig: unknown, keys: string[]): string[] {
  const names: string[] = [];
  const add = (value: unknown): void => {
    if (Array.isArray(value)) for (const name of value) if (typeof name === 'string') names.push(name);
  };
  for (const file of settings) add(file.disabledMcpjsonServers);
  add(projectSettingOf(claudeConfig, keys, 'disabledMcpjsonServers'));
  return names;
}

/** Claude Code's name match for a rejected server: a name that starts with plugin: must equal the other one exactly; any other pair is compared once every character outside [a-zA-Z0-9_-] is read as '_'. */
function sameServerName(a: string, b: string): boolean {
  if (a.startsWith('plugin:') || b.startsWith('plugin:')) return a === b;
  return serverNameKey(a) === serverNameKey(b);
}

function serverNameKey(name: string): string {
  const key = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  return name.startsWith('claude.ai ') ? key.replace(/_+/g, '_').replace(/^_|_$/g, '') : key;
}

/** A plugin with no enabledPlugins flag starts enabled, unless its manifest sets defaultEnabled to false. The marketplace entry's override is not read. A manifest that cannot be read leaves the plugin off: its state is unknown, so it is skipped with a warning. */
function defaultEnabledOf(id: string, installPath: string): boolean {
  try {
    const manifest = readJsonFile(join(installPath, '.claude-plugin', 'plugin.json'));
    return !(isRecord(manifest) && manifest.defaultEnabled === false);
  } catch (error) {
    warn(`skipped plugin ${id}: ${errorMessage(error)}`);
    return false;
  }
}

/** A URL in a warning is shown as its scheme and host only: its path, query or userinfo can hold a token. */
function shownOf(item: string): string {
  if (!/^[a-z]+:\/\//i.test(item)) return item;
  try {
    const url = new URL(item);
    return `${url.protocol}//${url.host}`;
  } catch {
    return 'a URL';
  }
}

/** The servers of a plugin: its .mcp.json, then the mcpServers of its manifest, which is a path to a file, an inline map, or an array of both. A later entry overrides an earlier one of the same name. An MCP bundle (.mcpb, .dxt) or a URL is not read; it is skipped with a warning. */
function pluginMcpServers(installPath: string): Record<string, ServerEntry> {
  const manifest = readJsonFile(join(installPath, '.claude-plugin', 'plugin.json'));
  const declared = isRecord(manifest) ? manifest.mcpServers : undefined;
  let servers = serversInFile(readJsonFile(join(installPath, '.mcp.json')));
  for (const item of Array.isArray(declared) ? declared : [declared]) {
    if (typeof item === 'string') {
      if (item.endsWith('.json') && !/^[a-z]+:\/\//i.test(item)) {
        const parsed = readJsonFile(join(installPath, item));
        if (parsed === undefined) warn(`skipped ${item} in ${installPath}: the file does not exist`);
        servers = { ...servers, ...serversInFile(parsed) };
      } else {
        warn(`skipped ${shownOf(item)} in ${installPath}: only .json server files are read`);
      }
    } else if (isRecord(item)) {
      servers = { ...servers, ...(item as Record<string, ServerEntry>) };
    } else if (item !== undefined) {
      warn(`skipped an mcpServers entry in ${installPath}: it is neither a path nor a map`);
    }
  }
  return servers;
}

/** The servers of one plugin. A plugin whose files cannot be read is skipped with a warning, so the other plugins and the config still load. */
function pluginMcpServersOrWarn(id: string, installPath: string): Record<string, ServerEntry> {
  try {
    return pluginMcpServers(installPath);
  } catch (error) {
    warn(`skipped plugin ${id}: ${errorMessage(error)}`);
    return {};
  }
}

/** The servers of the enabled plugins that apply here, named plugin:<plugin>:<server> as Claude Code names them, so they never share a name with a config entry. */
function pluginServers(configDir: string, projectDir: string, keys: string[], settings: Array<Record<string, unknown>>): Array<[string, ServerEntry, PluginVariables]> {
  const installed = readOptionalJson(join(configDir, 'plugins', 'installed_plugins.json'));
  const plugins = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : {};
  const flags = enabledFlags(settings);
  const normalizedKeys = keys.map(normalizeKey);
  const found: Array<[string, ServerEntry, PluginVariables]> = [];
  for (const [id, records] of Object.entries(plugins)) {
    if (!Array.isArray(records)) continue;
    const applying = records.filter((item): item is Record<string, unknown> =>
      isRecord(item) && typeof item.installPath === 'string' && appliesHere(item, normalizedKeys));
    const record = applying.sort((a, b) => scopeRankOf(a) - scopeRankOf(b))[0];
    if (record === undefined) continue;
    const installPath = record.installPath as string;
    if (!(flags.get(id) ?? defaultEnabledOf(id, installPath))) continue;
    const pluginName = id.split('@')[0] ?? id;
    const variables: PluginVariables = {
      root: installPath,
      data: join(configDir, 'plugins', 'data', id.replace(/[^A-Za-z0-9_-]/g, '-')),
      projectDir,
    };
    for (const [server, entry] of Object.entries(pluginMcpServersOrWarn(id, installPath))) {
      found.push([`plugin:${pluginName}:${server}`, entry, variables]);
    }
  }
  return found;
}

/** Servers by name from the Claude config (user scope, then this project's local scope), the project .mcp.json and the enabled plugins. Local overrides project, and project overrides user, as Claude Code resolves them. */
function configuredServers(projectDir: string): Map<string, ConfiguredServer> {
  const configDir = getClaudeConfigDir();
  const claudeConfig = readJsonFile(getClaudeMcpConfigPath());
  // Without the repository, the servers the user turned off here are unknown: every server of this project is off, and no plugin starts.
  const scope = projectScopeOf(projectDir);
  const settings = scope === undefined ? undefined : readSettings(configDir, projectDir, scope.root);
  // Without every settings file the enabled flags and the project servers the user rejected are unknown, so nothing that depends on them starts.
  if (scope !== undefined && settings === undefined) {
    warn('no plugin server starts, and no project server runs, until the settings file named above can be read');
  }
  const keys = scope?.keys ?? [];
  const disabled = scope === undefined ? new Set<string>() : disabledServersOf(claudeConfig, keys);
  const rejected = settings === undefined ? undefined : rejectedProjectServers(settings, claudeConfig, keys);
  const servers = new Map<string, ConfiguredServer>();
  const add = (
    source: ConfiguredServer['source'],
    found: Iterable<[string, ServerEntry, PluginVariables?]>,
    isDisabled: (name: string) => boolean,
  ): void => {
    for (const [name, entry, pluginVariables] of found) {
      servers.set(name, { name, entry, source, disabled: isDisabled(name), pluginVariables });
    }
  };
  const turnedOff = (name: string): boolean => scope === undefined || disabled.has(name);
  add('user', Object.entries(mcpServersOf(claudeConfig)), turnedOff);
  add(
    'project',
    Object.entries(mcpServersOf(readOptionalJson(join(projectDir, '.mcp.json')))),
    (name) => turnedOff(name) || rejected === undefined || rejected.some((item) => sameServerName(item, name)),
  );
  add('local', Object.entries(localServersOf(claudeConfig, keys)), turnedOff);
  add(
    'plugin',
    scope === undefined || settings === undefined ? [] : pluginServers(configDir, projectDir, scope.pluginKeys, settings),
    turnedOff,
  );
  return servers;
}

function resolveTransport(name: string, entry: ServerEntry): ResolvedTransport {
  if (!isRecord(entry)) throw new McpUsageError(`Server ${name} is not a server entry`);
  if (entry.type === 'ws') return { kind: 'ws' };
  // streamable-http is the MCP name of the http transport; configurations copied from server docs use it.
  const type = entry.type === 'streamable-http' ? 'http' : entry.type;
  const kind = type ?? (typeof entry.command === 'string' ? 'stdio' : 'http');
  if (kind === 'stdio' && typeof entry.command === 'string') return { kind, command: entry.command };
  if ((kind === 'http' || kind === 'sse') && typeof entry.url === 'string') return { kind, url: entry.url };
  throw new McpUsageError(`Server ${name} needs a command (stdio) or a url (http or sse)`);
}

/** The value of a plugin variable for a plugin's server; undefined for any other name. */
function pluginVariableOf(variable: string, pluginVariables: PluginVariables | undefined): string | undefined {
  switch (variable) {
    case 'CLAUDE_PLUGIN_ROOT':
      return pluginVariables?.root;
    case 'CLAUDE_PLUGIN_DATA':
      return pluginVariables?.data;
    case 'CLAUDE_PROJECT_DIR':
      return pluginVariables?.projectDir;
    default:
      return undefined;
  }
}

/** A ${VAR:-default} takes the default when VAR is unset or empty, as in POSIX shells. The plugin variables resolve for a plugin's server, and any other name from the environment. */
function expandVariables(name: string, value: string, pluginVariables: PluginVariables | undefined): string {
  return value.replace(VARIABLE, (_match, variable: string, fallback: string | undefined) => {
    const resolved = pluginVariableOf(variable, pluginVariables) ?? process.env[variable];
    if (fallback !== undefined && (resolved === undefined || resolved === '')) return fallback;
    if (resolved === undefined) {
      throw new McpUsageError(`Server ${name} uses \${${variable}}, which is not set`);
    }
    return resolved;
  });
}

function createTransport(name: string, entry: ServerEntry, pluginVariables: PluginVariables | undefined): Transport {
  const target = resolveTransport(name, entry);
  const expand = (value: string): string => expandVariables(name, value, pluginVariables);
  if (target.kind === 'ws') {
    throw new McpUsageError(`Server ${name} uses the ws transport, which omc mcp does not support; use stdio, http or sse`);
  }
  const headers = Object.fromEntries(Object.entries(entry.headers ?? {}).map(([key, value]) => [key, expand(value)]));
  if (target.kind === 'stdio') {
    const env = Object.fromEntries(Object.entries(entry.env ?? {}).map(([key, value]) => [key, expand(value)]));
    // Claude Code exports the plugin variables to a plugin's stdio server, overriding an env entry of the same name.
    const exported: Record<string, string> = pluginVariables === undefined ? {} : {
      CLAUDE_PLUGIN_ROOT: pluginVariables.root,
      CLAUDE_PLUGIN_DATA: pluginVariables.data,
      CLAUDE_PROJECT_DIR: pluginVariables.projectDir,
    };
    if (pluginVariables !== undefined) mkdirSync(pluginVariables.data, { recursive: true });
    return new StdioClientTransport({
      command: expand(target.command),
      args: (entry.args ?? []).map(expand),
      env: { ...getDefaultEnvironment(), ...env, ...exported },
    });
  }
  // The same switch that stops `omc mcp add`: a remote url is a connection out, so it is refused before any dial.
  if (isRemoteMcpDisabled()) {
    throw new McpUsageError(`Server ${name} is a remote url, and remote MCP servers are disabled (disableRemoteMcp); nothing was connected.`);
  }
  const address = expand(target.url);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new McpUsageError(`Server ${name} has an invalid url`);
  }
  // fetch refuses a URL with a user name or password, and its message quotes the whole URL: the token would reach stderr. Refused here, with no address in the message.
  if (url.username !== '' || url.password !== '') {
    throw new McpUsageError(`Server ${name} has a url with a user name or password in it; put the token in the headers instead. Nothing was connected.`);
  }
  const requestInit = { headers };
  return target.kind === 'sse'
    ? new SSEClientTransport(url, { requestInit })
    : new StreamableHTTPClientTransport(url, { requestInit });
}

/** An ad hoc target from --stdio "<command line>" or --url; the command line is split on spaces. */
function adHocTarget(name: string, options: McpTargetOptions): ServerTarget | undefined {
  if (options.stdio !== undefined && options.url !== undefined) {
    throw new McpUsageError('--stdio and --url cannot be combined');
  }
  if (options.url !== undefined) return { name, entry: { url: options.url }, adHoc: true };
  if (options.stdio === undefined) return undefined;
  const [command, ...args] = options.stdio.trim().split(/\s+/);
  if (!command) throw new McpUsageError('--stdio needs a command');
  return { name, entry: { command, args }, adHoc: true };
}

function resolveTarget(name: string, options: McpTargetOptions): ServerTarget {
  const adHoc = adHocTarget(name, options);
  if (adHoc) return adHoc;
  const configured = configuredServers(process.cwd()).get(name);
  if (!configured) {
    throw new McpUsageError(
      `No MCP server named ${name} in the Claude config (user or local scope), the project .mcp.json or an enabled plugin. Run omc mcp servers, or pass --stdio or --url`,
    );
  }
  if (configured.disabled) {
    throw new McpUsageError(`Server ${name} is turned off for this project, or the settings that say so cannot be read (see the warnings); nothing was started`);
  }
  if (JSON.stringify(configured.entry).includes('${user_config.')) {
    throw new McpUsageError(`Server ${name} uses a \${user_config.X} value, which omc mcp cannot fill in; nothing was started`);
  }
  if (configured.source === 'project' && !options.allowProjectServers) {
    throw new McpUsageError(`Server ${name} is defined in the project .mcp.json; pass --allow-project-servers to run it`);
  }
  return configured;
}

/**
 * omc mcp call never runs the computer-control server: its tools are for an MCP session where the computer-use guard runs.
 * The command and the arguments are checked as written and as expanded from their ${VAR}, the values the server starts with.
 */
function refuseComputerServer(name: string, entry: ServerEntry, pluginVariables: PluginVariables | undefined): void {
  if (isComputerServer(name) || isComputerDriverEntry(entry.command, entry.args)) throw computerServerRefusal(name);
  const expand = (value: string): string => expandVariables(name, value, pluginVariables);
  const command = typeof entry.command === 'string' ? expand(entry.command) : undefined;
  if (isComputerDriverEntry(command, entry.args?.map(expand))) throw computerServerRefusal(name);
}

function computerServerRefusal(name: string): McpUsageError {
  return new McpUsageError(
    `Server ${name} controls the desktop. Use its tools only as MCP tools in a session where the computer-use guard runs; omc mcp call does not run them, and nothing was started`,
  );
}

function requireCallSwitch(): void {
  if (process.env.OMC_MCP_CALL !== '1') {
    throw new McpUsageError('Connecting to MCP servers from the shell is off. Set OMC_MCP_CALL=1 to run omc mcp tools or omc mcp call.');
  }
}

/** Values that parse as JSON keep their type (3, true, {"a":1}); anything else is text. An integer beyond 2^53 is text too, since JSON.parse would round its digits. */
function parseValue(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  return typeof parsed === 'number' && !Number.isSafeInteger(parsed) && /^-?\d+$/.test(text) ? text : parsed;
}

/** Builds the tool arguments from --args (a JSON object) and key=value pairs; a key given twice is a usage error. */
export function buildToolArguments(pairs: readonly string[], argsJson: string | undefined): Record<string, unknown> {
  const args = new Map<string, unknown>();
  if (argsJson !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(argsJson);
    } catch {
      throw new McpUsageError('--args must be valid JSON');
    }
    if (!isRecord(parsed)) throw new McpUsageError('--args must be a JSON object');
    for (const [key, value] of Object.entries(parsed)) args.set(key, value);
  }
  for (const pair of pairs) {
    const separator = pair.indexOf('=');
    if (separator <= 0) throw new McpUsageError(`Expected key=value, got "${pair}"`);
    const key = pair.slice(0, separator);
    if (args.has(key)) throw new McpUsageError(`Argument ${key} is given more than once`);
    args.set(key, parseValue(pair.slice(separator + 1)));
  }
  return Object.fromEntries(args);
}

function isUnauthorized(error: unknown): boolean {
  if (error instanceof UnauthorizedError) return true;
  return error instanceof Error && 'code' in error && error.code === 401;
}

/** The 401 message names the way out: OMC has no login of its own, so a configured server needs a token in its headers. */
function unauthorizedMessage(target: ServerTarget): string {
  const reason = 'omc mcp does not use the login of Claude Code and keeps no OAuth tokens';
  if (target.adHoc) {
    return `${target.name} answered 401 Unauthorized. An ad hoc --url sends no credentials, and ${reason}. Call the server from a Claude Code session, or add it to the Claude config with a token in its headers.`;
  }
  return `${target.name} answered 401 Unauthorized. ${reason}. Put a token in the server's headers in the Claude config or .mcp.json, or make the call from a Claude Code session.`;
}

/** Prints a failure and returns its exit code: 2 for a usage error, 1 for anything that went wrong while connecting or calling. */
function reportFailure(error: unknown, target?: ServerTarget): number {
  if (error instanceof McpUsageError) {
    console.error(chalk.red(`Error: ${error.message}`));
    return 2;
  }
  if (target !== undefined && isUnauthorized(error)) {
    console.error(chalk.red(`Error: ${unauthorizedMessage(target)}`));
    return 1;
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(chalk.red(`Error: ${message}`));
  return 1;
}

async function withClient<T>(target: ServerTarget, action: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'omc', version: getRuntimePackageVersion() });
  try {
    await client.connect(createTransport(target.name, target.entry, target.pluginVariables));
    return await action(client);
  } finally {
    await client.close();
  }
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? undefined : { cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return tools;
}

function printResult(result: unknown, json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const content = (result as { content?: Array<{ type?: unknown; text?: unknown }> }).content ?? [];
  for (const item of content) {
    console.log(item.type === 'text' && typeof item.text === 'string' ? item.text : JSON.stringify(item));
  }
}

/** The transport of a listed server; an entry that names no usable transport is listed as unsupported, so one bad entry does not hide the rest. */
function transportOf(server: ConfiguredServer): string {
  try {
    return resolveTransport(server.name, server.entry).kind;
  } catch {
    return 'unsupported';
  }
}

/** Lists the servers of the Claude config, the project .mcp.json and the enabled plugins; reads config and plugin files only, starts nothing. */
export async function runMcpServers(options: McpServersOptions): Promise<number> {
  try {
    const servers = [...configuredServers(process.cwd()).values()].map((server) => ({
      name: server.name,
      source: server.source,
      transport: transportOf(server),
      disabled: server.disabled || undefined,
    }));
    if (options.json) {
      console.log(JSON.stringify(servers, null, 2));
      return 0;
    }
    if (servers.length === 0) {
      console.log('No MCP servers configured.');
      return 0;
    }
    for (const server of servers) console.log(`${server.name}  ${server.source}  ${server.transport}${server.disabled ? '  disabled' : ''}`);
    return 0;
  } catch (error) {
    return reportFailure(error);
  }
}

export async function runMcpTools(name: string, options: McpToolsOptions): Promise<number> {
  let target: ServerTarget | undefined;
  try {
    requireCallSwitch();
    target = resolveTarget(name, options);
    const tools = await withClient(target, listAllTools);
    if (options.json) {
      console.log(JSON.stringify(tools, null, 2));
      return 0;
    }
    if (tools.length === 0) console.log('No tools.');
    for (const tool of tools) console.log(tool.description ? `${tool.name}  ${tool.description}` : tool.name);
    return 0;
  } catch (error) {
    return reportFailure(error, target);
  }
}

export async function runMcpCall(name: string, tool: string, pairs: readonly string[], options: McpCallOptions): Promise<number> {
  let target: ServerTarget | undefined;
  try {
    requireCallSwitch();
    const args = buildToolArguments(pairs, options.args);
    target = resolveTarget(name, options);
    refuseComputerServer(name, target.entry, target.pluginVariables);
    const result = await withClient(target, (client) => client.callTool({ name: tool, arguments: args }));
    printResult(result, options.json);
    return (result as { isError?: boolean }).isError === true ? 1 : 0;
  } catch (error) {
    return reportFailure(error, target);
  }
}

/** Registers the servers, tools and call subcommands on the `omc mcp` group. */
export function addMcpCallCommands(mcp: Command): void {
  mcp
    .command('servers')
    .description('List the MCP servers of the Claude config, the project .mcp.json and the enabled plugins')
    .option('--json', 'Print the list as JSON, without env or header values')
    .action(async (options: McpServersOptions) => {
      process.exitCode = await runMcpServers(options);
    });

  mcp
    .command('tools <server>')
    .description('List the tools of an MCP server')
    .option('--json', 'Print the tools as JSON')
    .option('--stdio <command>', 'Ad hoc stdio server: a command line, split on spaces; not saved')
    .option('--url <url>', 'Ad hoc streamable HTTP server; not saved (for SSE, use a configured server with type sse)')
    .option('--allow-project-servers', 'Run a server defined in the project .mcp.json')
    .addHelpText('after', ENVIRONMENT_HELP)
    .action(async (server: string, options: McpToolsOptions) => {
      process.exitCode = await runMcpTools(server, options);
    });

  mcp
    .command('call <server> <tool> [arguments...]')
    .description('Call a tool of an MCP server with key=value arguments')
    .option('--args <json>', 'Arguments as a JSON object; a key may not also be given as key=value')
    .option('--json', 'Print the full tool result as JSON')
    .option('--stdio <command>', 'Ad hoc stdio server: a command line, split on spaces; not saved')
    .option('--url <url>', 'Ad hoc streamable HTTP server; not saved (for SSE, use a configured server with type sse)')
    .option('--allow-project-servers', 'Run a server defined in the project .mcp.json')
    .addHelpText('after', ENVIRONMENT_HELP)
    .action(async (server: string, tool: string, pairs: string[] | undefined, options: McpCallOptions) => {
      process.exitCode = await runMcpCall(server, tool, pairs ?? [], options);
    });
}
