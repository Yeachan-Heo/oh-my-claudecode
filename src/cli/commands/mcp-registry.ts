/**
 * `omc mcp` - find MCP servers in the Smithery registry, add them, and list
 *   and call the servers configured for Claude Code (mcp-call.ts).
 *
 * Thin CLI adapter: the registry client lives in src/lib/smithery-registry.ts,
 * the OMC registry write in src/installer/mcp-registry.ts.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Command, Option } from 'commander';
import chalk from 'chalk';
import {
  buildSmitheryStdioConfig,
  getSmitheryServer,
  hasUrlPassword,
  isValidSmitheryQualifiedName,
  searchSmitheryRegistry,
  toConfigName,
  type SmitheryRequiredInput,
  type SmitheryServerConfig,
  type SmitherySearchResult,
} from '../../lib/smithery-registry.js';
import { isRemoteMcpDisabled } from '../../lib/security-config.js';
import { windowsReadableByOthers } from '../../lib/windows-acl.js';
import {
  addUnifiedMcpRegistryEntry,
  claudeMcpConfigHasServer,
  findUnifiedMcpEntryLocations,
  getClaudeMcpConfigPath,
  getCodexConfigPath,
  getUnifiedMcpRegistryPath,
  hasUnifiedMcpRegistryEntry,
  removeUnifiedMcpRegistryEntry,
  type UnifiedMcpRegistryEntry,
  type UnifiedMcpRegistrySyncResult,
} from '../../installer/mcp-registry.js';
import { integerOption } from '../utils/integer-option.js';
import { addMcpCallCommands } from './mcp-call.js';

const execFileAsync = promisify(execFile);

export interface McpSearchOptions {
  json?: boolean;
  limit?: number;
}

export type McpServerScope = 'user' | 'project';

export interface McpAddOptions {
  scope?: McpServerScope;
  input?: string[];
  yes?: boolean;
}

export interface McpAddIo {
  confirm?: (question: string) => Promise<boolean>;
  /** Longest wait for the Claude CLI in project scope. */
  claudeTimeoutMs?: number;
}

type InputValue = string | number | boolean;

/** A user-facing failure: printed as is, the command exits 1 and writes nothing. */
class McpCommandError extends Error {}

/** Longest wait for `claude mcp add-json`; a hung Claude CLI must not hold the command forever. */
const CLAUDE_MCP_TIMEOUT_MS = 60_000;
/** The exit status cmd.exe gives when the command is not found. */
const CMD_COMMAND_NOT_FOUND = 9009;

function readSmitheryApiKey(): string | undefined {
  return process.env.OMC_SMITHERY_API_KEY?.trim() || undefined;
}

function formatResult(result: SmitherySearchResult): string[] {
  const lines = [
    `${chalk.bold(result.name)}  uses=${result.useCount}  connection=${result.display.connectionType}${result.display.verified ? '  verified' : ''}`,
    `  ${result.display.description}`,
  ];
  for (const input of result.requiredInputs) {
    const flags = [input.required ? 'required' : 'optional', input.sensitive ? 'sensitive' : null].filter(Boolean);
    lines.push(`  input: ${input.key} (${flags.join(', ')})`);
  }
  for (const warning of result.warnings) {
    lines.push(chalk.yellow(`  warning: ${warning}`));
  }
  return lines;
}

/** Prints search results; returns the process exit code. */
export async function runMcpSearch(keyword: string, options: McpSearchOptions): Promise<number> {
  let results: SmitherySearchResult[];
  try {
    results = await searchSmitheryRegistry(keyword, {
      limit: options.limit,
      apiKey: readSmitheryApiKey(),
      onDetailError: (identity, message) => {
        console.error(chalk.yellow(`Skipped ${identity}: ${message}`));
      },
    });
  } catch (error) {
    console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
    return 1;
  }

  if (options.json) {
    console.log(JSON.stringify(results, null, 2));
    return 0;
  }
  if (results.length === 0) {
    console.log(`No Smithery servers match "${keyword}".`);
    return 0;
  }
  for (const result of results) {
    for (const line of formatResult(result)) console.log(line);
  }
  return 0;
}

function convertInputValue(input: SmitheryRequiredInput, text: string): InputValue {
  if (input.type === 'number') {
    const value = Number(text);
    if (text.trim() === '' || !Number.isFinite(value)) {
      throw new McpCommandError(`Input ${input.key} must be a number`);
    }
    return value;
  }
  if (input.type === 'boolean') {
    if (text !== 'true' && text !== 'false') {
      throw new McpCommandError(`Input ${input.key} must be true or false`);
    }
    return text === 'true';
  }
  return text;
}

/** Parses repeated `--input key=value` entries against the server's declared inputs. */
function collectInputValues(server: SmitherySearchResult, entries: readonly string[]): Record<string, InputValue> {
  const declared = new Map(server.requiredInputs.map((input) => [input.key, input]));
  const raw = new Map<string, string>();
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    if (separator <= 0) {
      // The entry itself is not echoed: a value given without its key is often a secret.
      throw new McpCommandError('--input expects key=value (an entry without a key was given)');
    }
    const key = entry.slice(0, separator);
    if (!declared.has(key)) {
      const known = [...declared.keys()].join(', ') || '(none)';
      throw new McpCommandError(`Unknown input "${key}". Declared inputs: ${known}`);
    }
    raw.set(key, entry.slice(separator + 1));
  }

  const missing = server.requiredInputs.filter((input) => input.required && !raw.has(input.key)).map((input) => input.key);
  if (missing.length > 0) {
    throw new McpCommandError(`Missing required input: ${missing.join(', ')}. Pass each as --input key=value.`);
  }

  const values: Record<string, InputValue> = {};
  for (const [key, text] of raw) {
    const input = declared.get(key);
    if (input) values[key] = convertInputValue(input, text);
  }
  return values;
}

/** The config as shown to the user: sensitive input values are replaced, never printed. */
function describeConfig(
  config: SmitheryServerConfig,
  values: Record<string, InputValue>,
  sensitiveKeys: ReadonlySet<string>,
): SmitheryServerConfig {
  const shown = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, sensitiveKeys.has(key) ? '<redacted>' : value]),
  );
  return {
    ...config,
    args: config.args.map((arg, index) => (config.args[index - 1] === '--config' ? JSON.stringify(shown) : arg)),
  };
}

function askConfirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.on('close', () => {
      if (!answered) resolve(false);
    });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

/** A sensitive value: a URL with a password in it, whatever the input key is called. */
function hasSecretValue(value: InputValue | undefined): boolean {
  return typeof value === 'string' && hasUrlPassword(value);
}

/**
 * The files among `paths` that other local users can read. On Windows the ACL is checked by SID. A file that does not exist
 * yet is judged by the ACL of the nearest existing folder above it (`inheritsAclFrom`). A file whose ACL cannot be read is
 * returned with `unreadable` set to the reason, because whether others can read it is then unknown.
 */
function readableByOthers(paths: readonly string[]): { path: string; inheritsAclFrom?: string; unreadable?: string }[] {
  return paths.flatMap((path) => {
    if (process.platform === 'win32') {
      const checked = nearestExistingPath(path);
      if (!checked) return [];
      const inheritsAclFrom = checked === path ? undefined : checked;
      try {
        return windowsReadableByOthers(checked) ? [{ path, inheritsAclFrom }] : [];
      } catch (error) {
        return [{ path, inheritsAclFrom, unreadable: error instanceof Error ? error.message : String(error) }];
      }
    }
    try {
      return existsSync(path) && (statSync(path).mode & 0o044) !== 0 ? [{ path }] : [];
    } catch {
      return [];
    }
  });
}

/** How to restrict an access the warning names. A file that does not exist yet has no ACL of its own to change: its folder's ACL decides. */
function restrictText(access: { path: string; inheritsAclFrom?: string }): string {
  if (process.platform !== 'win32') return 'its mode is kept. Run chmod 600 on it to restrict it.';
  return access.inheritsAclFrom
    ? `it does not exist yet and takes the ACL of ${access.inheritsAclFrom}; remove the other accounts from that folder's ACL to restrict it.`
    : 'its ACL is kept; remove the other accounts from it to restrict it.';
}

/** The path itself when it exists, else the nearest existing folder above it: a new file takes the ACL of its folder. Undefined when there is none. */
function nearestExistingPath(path: string): string | undefined {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return current;
}

/**
 * One argument in the MSVCRT rules that node and claude read on Windows: each quote is escaped with a backslash and the
 * backslashes before it are doubled, so JSON inside JSON arrives unchanged. Quoted when empty or when it holds a space,
 * a tab or a quote; otherwise bare. The caller keeps cmd.exe characters out of the argument: cmd.exe has no escape for `%` or `!`.
 */
export function quoteMsvcrtArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) throw new Error('A Windows command argument cannot contain NUL, CR or LF characters');
  if (arg.length > 0 && !/[ \t"]/.test(arg)) return arg;
  let quoted = '"';
  let backslashes = 0;
  for (const char of arg) {
    if (char === '\\') {
      backslashes += 1;
      continue;
    }
    quoted += char === '"' ? '\\'.repeat(backslashes * 2 + 1) + '"' : '\\'.repeat(backslashes) + char;
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

/**
 * The config as the JSON argument of `claude mcp add-json`. Each cmd.exe character (`& | < > ( ) ^ % !`) is written as a JSON
 * `\uXXXX` escape. Such a character can only sit inside a JSON string, so the escape parses back to the same text and the
 * config is unchanged, while cmd.exe, which reads the line twice on Windows, never sees it.
 */
export function jsonArgument(config: unknown): string {
  return JSON.stringify(config).replace(/[&|<>()^%!]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * The command line for `cmd /d /s /c`: the arguments quoted for the MSVCRT rules. No cmd.exe character may remain anywhere on
 * the line, not even inside quotes, because the .cmd shim makes cmd.exe read the expanded line a second time. A line that
 * still carries one is refused before cmd.exe starts.
 */
export function buildWindowsCmdLine(command: string, args: readonly string[]): string {
  const line = [command, ...args.map(quoteMsvcrtArg)].join(' ');
  if (/[&|<>()^%!]/.test(line)) {
    throw new Error('A Windows command line cannot carry the cmd.exe characters & | < > ( ) ^ % !; nothing was added.');
  }
  return line;
}

/** The `claude mcp` subcommands this file runs, with the word that ends their failure message. */
const CLAUDE_MCP_OUTCOME = { 'add-json': 'added', remove: 'removed' } as const;

/**
 * Runs `claude mcp <subcommand> <args>` with a time limit. On Windows claude is an npm .cmd shim that execFile cannot start,
 * so cmd.exe runs it, as the other launchers do. A missing or hung claude is refused with the outcome named, so the user is
 * told that nothing changed.
 */
async function runClaudeMcp(
  subcommand: keyof typeof CLAUDE_MCP_OUTCOME,
  args: readonly string[],
  timeoutMs: number,
): Promise<void> {
  const claudeArgs = ['mcp', subcommand, ...args];
  // Built before the try: a refused command line is not a failed claude call.
  const windowsCommandLine = process.platform === 'win32' ? buildWindowsCmdLine('claude', claudeArgs) : undefined;
  const outcome = CLAUDE_MCP_OUTCOME[subcommand];
  try {
    if (windowsCommandLine !== undefined) {
      const comspec = process.env.COMSPEC || 'cmd.exe';
      await execFileAsync(comspec, ['/d', '/s', '/c', windowsCommandLine], {
        timeout: timeoutMs,
        windowsVerbatimArguments: true,
        windowsHide: true,
      });
    } else {
      await execFileAsync('claude', claudeArgs, { timeout: timeoutMs, windowsHide: true });
    }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    const code: unknown = failure.code;
    if (code === 'ENOENT' || code === CMD_COMMAND_NOT_FOUND) {
      throw new McpCommandError(`claude CLI was not found on PATH; nothing was ${outcome}.`);
    }
    if (failure.killed) {
      // On Windows only cmd.exe is killed, so a removal may still complete after the timeout: the user checks the list instead.
      if (subcommand === 'remove') {
        throw new McpCommandError(`claude mcp remove did not finish within ${timeoutMs / 1000} s; the removal may have completed, so check \`claude mcp list\`.`);
      }
      throw new McpCommandError(`claude mcp ${subcommand} did not finish within ${timeoutMs / 1000} s; nothing was ${outcome}.`);
    }
    const stderr = (failure.stderr ?? '').trim();
    throw new McpCommandError(`claude mcp ${subcommand} failed${stderr ? `: ${stderr}` : '.'}`);
  }
}

async function addToClaudeProjectScope(
  name: string,
  config: UnifiedMcpRegistryEntry,
  timeoutMs: number = CLAUDE_MCP_TIMEOUT_MS,
): Promise<void> {
  await runClaudeMcp('add-json', ['--scope', 'project', name, jsonArgument(config)], timeoutMs);
}

/** Project-scope servers are kept in .mcp.json at the project root (the working directory). */
function projectMcpServers(): Record<string, unknown> {
  const path = join(process.cwd(), '.mcp.json');
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new McpCommandError(`${path} is not valid JSON; nothing was changed.`);
  }
  const servers = parsed && typeof parsed === 'object' ? (parsed as { mcpServers?: unknown }).mcpServers : undefined;
  return servers && typeof servers === 'object' && !Array.isArray(servers) ? servers as Record<string, unknown> : {};
}

/** Whether the scope already holds a server with this name. */
export function hasMcpServer(scope: McpServerScope, name: string): boolean {
  return scope === 'user' ? hasUnifiedMcpRegistryEntry(name) : Object.hasOwn(projectMcpServers(), name);
}

/**
 * Writes one server entry in the scope, replacing the entry with this name when `replaces` is set. A project entry is
 * removed before its replacement is added, so the previous entry is added back when the new one cannot be added.
 */
export async function setMcpServer(
  scope: McpServerScope,
  name: string,
  config: UnifiedMcpRegistryEntry,
  replaces: boolean,
): Promise<string> {
  if (scope === 'user' || !replaces) return writeMcpServer(scope, name, config, replaces);
  const previous = projectMcpServers()[name] as UnifiedMcpRegistryEntry | undefined;
  await removeMcpServer('project', name);
  try {
    await addToClaudeProjectScope(name, config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (previous === undefined) throw error;
    try {
      await addToClaudeProjectScope(name, previous);
    } catch {
      throw new McpCommandError(`${message} The previous ${name} entry was removed and could not be restored; add it again by hand.`);
    }
    throw new McpCommandError(`${message} The previous ${name} entry was restored.`);
  }
  return `Replaced ${name} in the Claude Code project scope.`;
}

/**
 * The sync targets that did not get this name: a file the sync could not read (left unchanged), or the manual Codex table of
 * the same name, which Codex keeps in place of the entry. Empty when every target was synced.
 */
function unsyncedTargets(sync: UnifiedMcpRegistrySyncResult, name: string): string[] {
  return [
    ...sync.unreadablePaths.map((path) => `${path}: not valid JSON, left unchanged`),
    ...sync.codexSkippedNames
      .filter((skipped) => skipped === name)
      .map((skipped) => `${sync.codexConfigPath}: manual [mcp_servers.${skipped}] table kept, no entry written`),
  ];
}

/** The failure of a user-scope write whose registry entry is written but whose sync missed a target: the command exits 1. */
function notSyncedError(action: string, name: string, sync: UnifiedMcpRegistrySyncResult, targets: readonly string[]): McpCommandError {
  return new McpCommandError(
    `${action} ${name} in the OMC MCP registry (${sync.registryPath}), but NOT synced to:\n${targets.map((target) => `  ${target}`).join('\n')}`,
  );
}

/** Writes one server entry in the scope and returns the line to print. */
export async function writeMcpServer(
  scope: McpServerScope,
  name: string,
  config: UnifiedMcpRegistryEntry,
  replaces = false,
): Promise<string> {
  if (scope === 'project') {
    await addToClaudeProjectScope(name, config);
    return `Added ${name} to the Claude Code project scope.`;
  }
  const verb = replaces ? 'Replaced' : 'Added';
  const sync = addUnifiedMcpRegistryEntry(name, config);
  const targets = unsyncedTargets(sync, name);
  if (targets.length > 0) throw notSyncedError(verb, name, sync, targets);
  return `${verb} ${name} in the OMC MCP registry (${sync.registryPath}) and synced Claude and Codex config.`;
}

/** Removes one server entry from the scope it was written to and returns the line to print. */
export async function removeMcpServer(
  scope: McpServerScope,
  name: string,
  timeoutMs: number = CLAUDE_MCP_TIMEOUT_MS,
): Promise<string> {
  if (scope === 'project') {
    await runClaudeMcp('remove', ['--scope', 'project', name], timeoutMs);
    return `Removed ${name} from the Claude Code project scope.`;
  }
  const sync = removeUnifiedMcpRegistryEntry(name);
  const targets = unsyncedTargets(sync, name);
  if (targets.length > 0) throw notSyncedError('Removed', name, sync, targets);
  const line = `Removed ${name} from the OMC MCP registry (${sync.registryPath}) and synced Claude and Codex config.`;
  if (!claudeMcpConfigHasServer(name)) return line;
  return `${line}\n${name} is still in the Claude config (${getClaudeMcpConfigPath()}). OMC does not manage it, so remove it there by hand.`;
}

/** Adds a Smithery server to the user scope (OMC registry) or the project scope (Claude Code); returns the exit code. */
export async function runMcpAdd(qualifiedName: string, options: McpAddOptions, io: McpAddIo = {}): Promise<number> {
  const scope = options.scope ?? 'user';
  try {
    if (isRemoteMcpDisabled()) {
      throw new McpCommandError('Remote MCP servers are disabled (disableRemoteMcp); nothing was added.');
    }
    const trimmed = qualifiedName.trim();
    if (!isValidSmitheryQualifiedName(trimmed)) {
      throw new McpCommandError(`Expected a qualified server name like @owner/server, got "${qualifiedName}".`);
    }

    const server = await getSmitheryServer(trimmed, { apiKey: readSmitheryApiKey() });
    if (!server) {
      throw new McpCommandError(`Smithery has no usable server named ${trimmed}; nothing was added.`);
    }

    const values = collectInputValues(server, options.input ?? []);
    const sensitiveKeys = new Set(
      server.requiredInputs
        .filter((input) => input.sensitive || hasSecretValue(values[input.key]))
        .map((input) => input.key),
    );
    const sensitiveGiven = Object.keys(values).filter((key) => sensitiveKeys.has(key));
    // claude mcp add-json takes the whole config as an argument and writes project scope to the repo's .mcp.json,
    // so a secret there would be in ps output and in a file meant to be committed. Refused before anything is printed.
    if (scope === 'project' && sensitiveGiven.length > 0) {
      throw new McpCommandError(`Sensitive input ${sensitiveGiven.join(', ')} cannot be used with --scope project: it would be written to the repository's .mcp.json and onto the claude command line. Use --scope user; nothing was added.`);
    }
    const config = server.requiredInputs.length === 0
      ? server.config
      : buildSmitheryStdioConfig(server.name, values);
    const name = toConfigName(server.name);
    // A user-scope add overwrites an entry with the same name in the OMC registry and the Claude config; the user is told
    // which files before any write. A manual Codex table of that name is kept, so the add does not reach Codex.
    const locations = scope === 'user' ? findUnifiedMcpEntryLocations(name) : [];
    const overwritten = locations.filter((location) => location.target !== 'codex');
    const replaces = overwritten.length > 0;

    console.log(`Server: ${server.name} (${server.display.displayName})`);
    console.log(`Scope: ${scope}`);
    console.log(`Config: ${JSON.stringify(describeConfig(config, values, sensitiveKeys))}`);
    for (const input of server.requiredInputs) {
      const flags = [input.required ? 'required' : 'optional', input.sensitive ? 'sensitive' : null].filter(Boolean);
      console.log(`Input ${input.key}: ${flags.join(', ')}`);
    }
    for (const warning of server.warnings) {
      console.log(chalk.yellow(`Warning: ${warning}`));
    }
    for (const location of locations) {
      console.log(chalk.yellow(location.target === 'codex'
        ? `Warning: ${location.path} has a manual [mcp_servers.${name}] table; Codex keeps it and gets no entry from this add.`
        : `Warning: this replaces existing entry ${name} in ${location.path}.`));
    }
    if (sensitiveGiven.length > 0) {
      const inputs = sensitiveGiven.join(', ');
      // On Windows the OMC registry gets the same value, so it is checked too; its POSIX mode is always 0600.
      const sensitivePaths = process.platform === 'win32'
        ? [getUnifiedMcpRegistryPath(), getClaudeMcpConfigPath(), getCodexConfigPath()]
        : [getClaudeMcpConfigPath(), getCodexConfigPath()];
      for (const access of readableByOthers(sensitivePaths)) {
        console.log(chalk.yellow(access.unreadable
          ? `Warning: sensitive input ${inputs} will be written to ${access.path}, and its permissions cannot be read (${access.unreadable}), so it is not known whether other local users can read it.`
          : `Warning: sensitive input ${inputs} will be written to ${access.path}, which other local users can read; ${restrictText(access)}`));
      }
    }

    if (!options.yes) {
      const question = replaces
        ? `Replace existing entry ${name} in ${overwritten.map((location) => location.path).join(', ')} with this configuration? [y/N] `
        : `Add ${name} with this configuration? [y/N] `;
      const confirmed = await (io.confirm ?? askConfirm)(question);
      if (!confirmed) {
        console.log('Not added.');
        return 1;
      }
    }

    if (scope === 'project') {
      await addToClaudeProjectScope(name, config, io.claudeTimeoutMs ?? CLAUDE_MCP_TIMEOUT_MS);
      console.log(`Added ${name} to the Claude Code project scope.`);
      return 0;
    }
    const sync = addUnifiedMcpRegistryEntry(name, config);
    // The registry entry is written in any case; a target the sync could not write is reported by name, and the command fails.
    // Only the added name makes the sync fail. A manual Codex table of another name is not this add's concern, so it is information.
    const notSynced = unsyncedTargets(sync, name);
    for (const skipped of sync.codexSkippedNames) {
      if (skipped !== name) console.log(`Info: ${sync.codexConfigPath} keeps its manual [mcp_servers.${skipped}] table; ${skipped} is not changed by this add.`);
    }
    const verb = replaces ? 'Replaced' : 'Added';
    if (notSynced.length > 0) {
      console.log(`${verb} ${name} in the OMC MCP registry (${sync.registryPath}), but NOT synced to:`);
      for (const line of notSynced) console.error(chalk.red(`  ${line}`));
      return 1;
    }
    console.log(`${verb} ${name} in the OMC MCP registry (${sync.registryPath}) and synced Claude and Codex config.`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(`Error: ${message}`));
    return 1;
  }
}

export function mcpCommand(): Command {
  const mcp = new Command('mcp').description('Find, add, list and call MCP servers');

  mcp
    .command('search <keyword>')
    .description('Search the Smithery MCP registry by server name')
    .option('--json', 'Print results as JSON')
    .option('--limit <n>', 'Maximum number of results, 1-100', integerOption(1, 100))
    .addHelpText('after', `
Environment:
  OMC_SMITHERY_API_KEY   Optional Smithery API key, sent as a Bearer token`)
    .action(async (keyword: string, options: McpSearchOptions) => {
      process.exitCode = await runMcpSearch(keyword, options);
    });

  mcp
    .command('add <qualifiedName>')
    .description('Add a Smithery server (for example @owner/server) after showing its configuration')
    .addOption(new Option('--scope <scope>', 'user: OMC MCP registry, synced to Claude and Codex; project: Claude Code project scope').choices(['user', 'project']).default('user'))
    .option('--input <key=value>', 'Value for a server input; repeat for each input', (value: string, previous: string[] = []) => [...previous, value])
    .option('--yes', 'Add without asking for confirmation')
    .addHelpText('after', `
Required inputs declared by the server must be given with --input; sensitive values are never printed.
Environment:
  OMC_SMITHERY_API_KEY   Optional Smithery API key, sent as a Bearer token`)
    .action(async (qualifiedName: string, options: McpAddOptions) => {
      process.exitCode = await runMcpAdd(qualifiedName, options);
    });

  addMcpCallCommands(mcp);

  return mcp;
}
