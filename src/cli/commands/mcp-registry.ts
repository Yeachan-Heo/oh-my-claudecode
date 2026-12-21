/**
 * `omc mcp` - find MCP servers in the Smithery registry and add them.
 *
 * Thin CLI adapter: the registry client lives in src/lib/smithery-registry.ts,
 * the OMC registry write in src/installer/mcp-registry.ts.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Command, Option } from 'commander';
import chalk from 'chalk';
import {
  buildSmitheryStdioConfig,
  getSmitheryServer,
  searchSmitheryRegistry,
  toConfigName,
  type SmitheryRequiredInput,
  type SmitheryServerConfig,
  type SmitherySearchResult,
} from '../../lib/smithery-registry.js';
import { isRemoteMcpDisabled } from '../../lib/security-config.js';
import {
  addUnifiedMcpRegistryEntry,
  claudeMcpConfigHasServer,
  getClaudeMcpConfigPath,
  getUnifiedMcpRegistryEntry,
  hasUnifiedMcpRegistryEntry,
  removeUnifiedMcpRegistryEntry,
  type UnifiedMcpRegistryEntry,
} from '../../installer/mcp-registry.js';
import { integerOption } from '../utils/integer-option.js';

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
}

type InputValue = string | number | boolean;

/** A user-facing failure: printed as is, the command exits 1 and writes nothing. */
class McpCommandError extends Error {}

const QUALIFIED_NAME = /^@?[^/\s]+\/[^/\s]+$/;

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
  if ('url' in config) return config;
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

async function addToClaudeProjectScope(name: string, config: UnifiedMcpRegistryEntry): Promise<void> {
  try {
    await execFileAsync('claude', ['mcp', 'add-json', '--scope', 'project', name, JSON.stringify(config)]);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === 'ENOENT') {
      throw new McpCommandError('claude CLI was not found on PATH; nothing was added.');
    }
    const stderr = (failure.stderr ?? '').trim();
    throw new McpCommandError(`claude mcp add-json failed${stderr ? `: ${stderr}` : '.'}`);
  }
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
  const sync = addUnifiedMcpRegistryEntry(name, config);
  return `${replaces ? 'Replaced' : 'Added'} ${name} in the OMC MCP registry (${sync.registryPath}) and synced Claude and Codex config.`;
}

/** Removes one server entry from the scope it was written to and returns the line to print. */
export async function removeMcpServer(scope: McpServerScope, name: string): Promise<string> {
  if (scope === 'project') {
    try {
      await execFileAsync('claude', ['mcp', 'remove', '--scope', 'project', name]);
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string };
      if (failure.code === 'ENOENT') {
        throw new McpCommandError('claude CLI was not found on PATH; nothing was removed.');
      }
      const stderr = (failure.stderr ?? '').trim();
      throw new McpCommandError(`claude mcp remove failed${stderr ? `: ${stderr}` : '.'}`);
    }
    return `Removed ${name} from the Claude Code project scope.`;
  }
  const sync = removeUnifiedMcpRegistryEntry(name);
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
    if (!QUALIFIED_NAME.test(trimmed)) {
      throw new McpCommandError(`Expected a qualified server name like @owner/server, got "${qualifiedName}".`);
    }

    const server = await getSmitheryServer(trimmed, { apiKey: readSmitheryApiKey() });
    if (!server) {
      throw new McpCommandError(`Smithery has no usable server named ${trimmed}; nothing was added.`);
    }

    const values = collectInputValues(server, options.input ?? []);
    const sensitiveKeys = new Set(server.requiredInputs.filter((input) => input.sensitive).map((input) => input.key));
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
    // A user-scope add writes over an entry with the same name; the user is told before any write.
    const replaces = scope === 'user' && getUnifiedMcpRegistryEntry(name) !== undefined;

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
    if (replaces) {
      console.log(chalk.yellow(`Warning: this replaces existing entry ${name} in the OMC MCP registry.`));
    }

    if (!options.yes) {
      const question = replaces
        ? `Replace existing entry ${name} with this configuration? [y/N] `
        : `Add ${name} with this configuration? [y/N] `;
      const confirmed = await (io.confirm ?? askConfirm)(question);
      if (!confirmed) {
        console.log('Not added.');
        return 1;
      }
    }

    console.log(await writeMcpServer(scope, name, config, replaces));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(`Error: ${message}`));
    return 1;
  }
}

export function mcpCommand(): Command {
  const mcp = new Command('mcp').description('Find and add MCP servers from the Smithery registry');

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

  return mcp;
}
