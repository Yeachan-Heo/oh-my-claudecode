/**
 * `omc mcp servers`, `omc mcp tools` and `omc mcp call` - list the MCP servers of
 * the Claude config (user and local scope), the project .mcp.json (project scope) and the enabled plugins,
 * and call their tools from the shell.
 *
 * The client is the MCP TypeScript SDK. OMC keeps no OAuth tokens and does not use the
 * login of Claude Code: a server that answers 401 is reported with what to do instead.
 * `tools` and `call` start the server or connect to it, so they need OMC_MCP_CALL=1.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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

/** A server the command can run: a config entry, or an ad hoc --stdio or --url target. */
interface ServerTarget {
  name: string;
  entry: ServerEntry;
  adHoc?: true;
}

interface ConfiguredServer extends ServerTarget {
  source: 'user' | 'project' | 'local' | 'plugin';
  /** Listed in the project's disabledMcpServers: Claude Code connects to none of these, so tools and call refuse it. */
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

/** Reads a JSON file; a missing file is undefined. A UTF-8 byte order mark, which Windows editors write, is dropped. The parser's message is left out: it can quote a fragment of the file, and the file holds secrets. */
function readJsonFile(path: string): unknown {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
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

/** The root of the repository that holds a directory: the directory whose .git is a directory, or for a linked worktree (whose .git is a file) its main checkout. Undefined outside a repository. */
function repositoryRootOf(projectDir: string): string | undefined {
  let root = projectDir;
  while (!existsSync(join(root, '.git'))) {
    const parent = dirname(root);
    if (parent === root) return undefined;
    root = parent;
  }
  const marker = join(root, '.git');
  return statSync(marker).isDirectory() ? root : mainCheckoutOf(root, marker);
}

/** A linked worktree's .git file reads "gitdir: <dir>"; that dir's commondir names the shared .git directory, whose parent is the main checkout. A submodule has no commondir and stays its own root. */
function mainCheckoutOf(worktreeRoot: string, marker: string): string {
  const gitdir = /^gitdir:[ \t]*(.+?)\s*$/m.exec(readFileSync(marker, 'utf8'))?.[1];
  if (gitdir === undefined) return worktreeRoot;
  const linkedDir = resolve(worktreeRoot, gitdir);
  const commondir = join(linkedDir, 'commondir');
  if (!existsSync(commondir)) return worktreeRoot;
  return dirname(resolve(linkedDir, readFileSync(commondir, 'utf8').trim()));
}

/** The keys under which Claude Code keeps the config of a directory: the root of its repository (the main checkout for a linked worktree), then the directory itself. */
function projectKeys(projectDir: string): string[] {
  const root = repositoryRootOf(projectDir);
  return root === undefined || root === projectDir ? [projectDir] : [root, projectDir];
}

/** A field of this project's entry in the Claude config (projects[<key>]), from the first of the project's keys that stores it. */
function projectSettingOf(parsed: unknown, projectDir: string, field: string): unknown {
  const projects = isRecord(parsed) && isRecord(parsed.projects) ? parsed.projects : {};
  for (const key of projectKeys(projectDir)) {
    const stored = Object.entries(projects).find(([path]) => normalizeKey(path) === normalizeKey(key))?.[1];
    if (isRecord(stored) && stored[field] !== undefined) return stored[field];
  }
  return undefined;
}

/** Local-scope servers: the mcpServers of this project in the Claude config. */
function localServersOf(parsed: unknown, projectDir: string): Record<string, ServerEntry> {
  const stored = projectSettingOf(parsed, projectDir, 'mcpServers');
  return isRecord(stored) ? (stored as Record<string, ServerEntry>) : {};
}

/** The servers the user turned off with /mcp for this project (disabledMcpServers). */
function disabledServersOf(parsed: unknown, projectDir: string): Set<string> {
  const stored = projectSettingOf(parsed, projectDir, 'disabledMcpServers');
  return new Set(Array.isArray(stored) ? stored.filter((name): name is string => typeof name === 'string') : []);
}

/** Plugins with an enabledPlugins flag of true: the user settings, then the project settings, which override them. */
function enabledPluginIds(configDir: string, projectDir: string): Set<string> {
  const flags = new Map<string, boolean>();
  for (const path of [
    join(configDir, 'settings.json'),
    join(projectDir, '.claude', 'settings.json'),
    join(projectDir, '.claude', 'settings.local.json'),
  ]) {
    const settings = readOptionalJson(path);
    const enabled = isRecord(settings) && isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {};
    for (const [id, flag] of Object.entries(enabled)) {
      if (typeof flag === 'boolean') flags.set(id, flag);
    }
  }
  return new Set([...flags.entries()].filter(([, on]) => on).map(([id]) => id));
}

/** A user install applies in every directory; a project or local install only in the project it names. */
function appliesHere(record: Record<string, unknown>, keys: string[]): boolean {
  if (record.scope !== 'project' && record.scope !== 'local') return true;
  return typeof record.projectPath === 'string' && keys.includes(normalizeKey(record.projectPath));
}

/** The servers of a plugin: its .mcp.json, then the mcpServers of its manifest (a path to a file, or the servers inline), which overrides a file entry of the same name. */
function pluginMcpServers(installPath: string): Record<string, ServerEntry> {
  const manifest = readJsonFile(join(installPath, '.claude-plugin', 'plugin.json'));
  const declared = isRecord(manifest) ? manifest.mcpServers : undefined;
  const servers = serversInFile(readJsonFile(join(installPath, '.mcp.json')));
  if (typeof declared === 'string') return { ...servers, ...serversInFile(readJsonFile(join(installPath, declared))) };
  return isRecord(declared) ? { ...servers, ...(declared as Record<string, ServerEntry>) } : servers;
}

/** Claude Code substitutes ${CLAUDE_PLUGIN_ROOT} with the install path of the plugin; so does this, in every string field of the entry. */
function withPluginRoot(entry: ServerEntry, root: string): ServerEntry {
  if (!isRecord(entry)) return entry;
  const variable = '${CLAUDE_PLUGIN_ROOT}';
  const replace = (value: string): string => value.split(variable).join(root);
  const replaceAll = (record: Record<string, string> | undefined): Record<string, string> | undefined =>
    record && Object.fromEntries(Object.entries(record).map(([key, value]) => [key, typeof value === 'string' ? replace(value) : value]));
  return {
    ...entry,
    command: typeof entry.command === 'string' ? replace(entry.command) : entry.command,
    args: Array.isArray(entry.args) ? entry.args.map((arg) => (typeof arg === 'string' ? replace(arg) : arg)) : entry.args,
    url: typeof entry.url === 'string' ? replace(entry.url) : entry.url,
    env: replaceAll(entry.env),
    headers: replaceAll(entry.headers),
  };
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
function pluginServers(configDir: string, projectDir: string): Array<[string, ServerEntry]> {
  const installed = readOptionalJson(join(configDir, 'plugins', 'installed_plugins.json'));
  const plugins = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : {};
  const enabled = enabledPluginIds(configDir, projectDir);
  const keys = projectKeys(projectDir).map(normalizeKey);
  const found: Array<[string, ServerEntry]> = [];
  for (const [id, records] of Object.entries(plugins)) {
    if (!enabled.has(id) || !Array.isArray(records)) continue;
    const record = records.find((item): item is Record<string, unknown> =>
      isRecord(item) && typeof item.installPath === 'string' && appliesHere(item, keys));
    if (record === undefined) continue;
    const installPath = record.installPath as string;
    const pluginName = id.split('@')[0] ?? id;
    for (const [server, entry] of Object.entries(pluginMcpServersOrWarn(id, installPath))) {
      found.push([`plugin:${pluginName}:${server}`, withPluginRoot(entry, installPath)]);
    }
  }
  return found;
}

/** Servers by name from the Claude config (user scope, then this project's local scope), the project .mcp.json and the enabled plugins. Local overrides project, and project overrides user, as Claude Code resolves them. */
function configuredServers(projectDir: string): Map<string, ConfiguredServer> {
  const claudeConfig = readJsonFile(getClaudeMcpConfigPath());
  const disabled = disabledServersOf(claudeConfig, projectDir);
  const servers = new Map<string, ConfiguredServer>();
  const add = (source: ConfiguredServer['source'], found: Iterable<[string, ServerEntry]>): void => {
    for (const [name, entry] of found) servers.set(name, { name, entry, source, disabled: disabled.has(name) });
  };
  add('user', Object.entries(mcpServersOf(claudeConfig)));
  add('project', Object.entries(mcpServersOf(readOptionalJson(join(projectDir, '.mcp.json')))));
  add('local', Object.entries(localServersOf(claudeConfig, projectDir)));
  add('plugin', pluginServers(getClaudeConfigDir(), projectDir));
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

/** A ${VAR:-default} takes the default when VAR is unset or empty, as in POSIX shells. */
function expandVariables(name: string, value: string): string {
  return value.replace(VARIABLE, (_match, variable: string, fallback: string | undefined) => {
    const resolved = process.env[variable];
    if (fallback !== undefined && (resolved === undefined || resolved === '')) return fallback;
    if (resolved === undefined) {
      throw new McpUsageError(`Server ${name} uses \${${variable}}, which is not set`);
    }
    return resolved;
  });
}

function createTransport(name: string, entry: ServerEntry): Transport {
  const target = resolveTransport(name, entry);
  const expand = (value: string): string => expandVariables(name, value);
  if (target.kind === 'ws') {
    throw new McpUsageError(`Server ${name} uses the ws transport, which omc mcp does not support; use stdio, http or sse`);
  }
  const headers = Object.fromEntries(Object.entries(entry.headers ?? {}).map(([key, value]) => [key, expand(value)]));
  if (target.kind === 'stdio') {
    const env = Object.fromEntries(Object.entries(entry.env ?? {}).map(([key, value]) => [key, expand(value)]));
    return new StdioClientTransport({
      command: expand(target.command),
      args: (entry.args ?? []).map(expand),
      env: { ...getDefaultEnvironment(), ...env },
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
    throw new McpUsageError(`Server ${name} is turned off for this project (disabledMcpServers); turn it on with /mcp in Claude Code`);
  }
  if (JSON.stringify(configured.entry).includes('${user_config.')) {
    throw new McpUsageError(`Server ${name} uses a \${user_config.X} value, which omc mcp cannot fill in; nothing was started`);
  }
  if (configured.source === 'project' && !options.allowProjectServers) {
    throw new McpUsageError(`Server ${name} is defined in the project .mcp.json; pass --allow-project-servers to run it`);
  }
  return configured;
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
    await client.connect(createTransport(target.name, target.entry));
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
