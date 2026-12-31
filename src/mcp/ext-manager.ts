/**
 * Extension manager, behind OMC_EXT_MANAGER=1 (default off). Servers that the MCP registry marks `dormant: true` stay out
 * of the host config. The model can start one with ext_enable: its tools are then offered by this server as
 * `ext__<server>__<tool>`, and every call goes through this server. ext_disable stops the server again.
 * The idea comes from goose's extension manager (Apache-2.0); no code was copied.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { loadUnifiedMcpRegistry, type UnifiedMcpRegistryEntry } from '../installer/mcp-registry.js';
import { capToolText, frameUntrusted } from '../tools/tool-output.js';
import type { ToolDef } from './tool-registry.js';

/** A proxied tool result, in bytes (UTF-8), frame included. */
const RESULT_LIMIT_BYTES = 64 * 1024;
/** A proxied call that runs longer than this is answered with an error. */
const CALL_LIMIT_MS = 60_000;
/** Connecting to a started server, and listing its tools, may take this long unless the registry entry sets a timeout. */
const START_LIMIT_MS = 15_000;
/** The largest start limit a registry timeout can set. A larger one (a millisecond value copied from .mcp.json) would overflow setTimeout. */
const START_LIMIT_MAX_MS = 600_000;
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface ActiveServer {
  client: Client;
  tools: ToolDef[];
  skipped: string[];
}

interface ExtConfig {
  /** Called after the tool list changed, so the host can fetch it again. */
  onChange: () => void;
  log: (line: string) => void;
}

const active = new Map<string, ActiveServer>();
/** Names whose server is starting: a second enable of the same name is refused until the first one ends. */
const starting = new Set<string>();
let config: ExtConfig = { onChange: () => undefined, log: () => undefined };

/** Sets the host notification and the log sink. Called once by the standalone server when it starts. */
export function configureExtManager(next: ExtConfig): void {
  config = next;
}

/** The tools of the servers enabled now. */
export function getExtTools(): ToolDef[] {
  return [...active.values()].flatMap((server) => server.tools);
}

type ToolResult = Awaited<ReturnType<ToolDef['handler']>>;

function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * What ext_search shows of a registry entry, and matches: the file name of its command, or the host of its URL. The
 * arguments and the rest of a URL (userinfo, path, query) are never shown, so a query cannot find a secret in them.
 * A command with a space in it shows no file name: its text may carry arguments or secrets, so only the registry name
 * finds it. A URL that does not parse shows nothing. A URL with an '@' shows only its scheme and <masked>, and only when '://' follows the scheme: the URL parser
 * takes the host from before the '@' when a '#', '?' or '/' comes first in the userinfo, so that host can be a secret.
 */
function describeEntry(entry: UnifiedMcpRegistryEntry): string {
  // Both separators, so a Windows command path also gives its file name.
  if (entry.command) return /\s/.test(entry.command) ? '' : (entry.command.split(/[\\/]/).pop() ?? '');
  const url = entry.url ?? '';
  if (url.includes('@')) {
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
    return scheme ? `${scheme[1]}://<masked>` : '';
  }
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function invalidArgs(error: z.ZodError): ToolResult {
  return errorResult(error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The text of a proxied result: text parts and the text of embedded resources as they are, other parts as a marker.
 * A result with no text part carries its structured content as JSON.
 */
function contentText(result: { content?: unknown; structuredContent?: unknown }): string {
  const parts: Array<{ type?: unknown; text?: unknown; resource?: { text?: unknown } }> = Array.isArray(result.content)
    ? result.content
    : [];
  const texts: string[] = [];
  let hasText = false;
  for (const part of parts) {
    if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text);
      hasText = true;
    } else if (part.type === 'resource' && typeof part.resource?.text === 'string') {
      texts.push(part.resource.text);
      hasText = true;
    } else {
      texts.push(`[${String(part.type)} content]`);
    }
  }
  if (!hasText && result.structuredContent !== undefined) texts.push(JSON.stringify(result.structuredContent));
  return texts.join('\n');
}

/** Caps and frames a proxied result: the frame's own bytes count against the limit. */
function frameProxiedResult(text: string, tool: string): string {
  const meta = { tool, source: 'ext' };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, RESULT_LIMIT_BYTES - overhead), meta);
}

/** An error that came from a server (a call or a start): framed and capped like a result, and still an error. */
function frameError(text: string, tool: string): ToolResult {
  return { content: [{ type: 'text', text: frameProxiedResult(text, tool) }], isError: true };
}

/** A ${NAME} or ${NAME:-default} reference: a name of letters, digits and underscores, and a default with no closing brace. */
const ENV_REFERENCE_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Expands the ${VAR} and ${VAR:-default} references of a registry value from this process's environment, as Claude Code does
 * for its own config. A variable that is unset or empty takes the default. Without a default, an unset variable is an error
 * that names the variable; its value never appears in a message.
 */
function expandEnvReferences(text: string): string {
  return text.replace(ENV_REFERENCE_PATTERN, (_reference, name: string, fallback: string | undefined) => {
    const value = process.env[name];
    if (value) return value;
    if (fallback !== undefined) return fallback;
    if (value === undefined) throw new Error(`environment variable ${name} is not set and has no default`);
    return '';
  });
}

/** The registry entry with its references expanded in the command, the arguments and the env values. */
function expandEntry(entry: UnifiedMcpRegistryEntry): UnifiedMcpRegistryEntry {
  return {
    ...entry,
    command: expandEnvReferences(entry.command as string),
    args: (entry.args ?? []).map((arg) => expandEnvReferences(arg)),
    ...(entry.env
      ? { env: Object.fromEntries(Object.entries(entry.env).map(([key, value]) => [key, expandEnvReferences(value)])) }
      : {}),
  };
}

/** Whether a registry entry has a ${ reference in its command, its arguments or its env values. */
function hasEnvReference(entry: UnifiedMcpRegistryEntry): boolean {
  const values = [entry.command ?? '', ...(entry.args ?? []), ...Object.values(entry.env ?? {})];
  return values.some((value) => value.includes('${'));
}

/**
 * The reason a server did not start. A spawn error repeats the command it was given, and a command with a space may carry
 * arguments or secrets. A server's refusal or a timeout can repeat anything too. An entry with a space in its command, or
 * with a ${VAR} reference, may carry such a secret, so for it only the error code is given, never the message.
 */
function startFailure(entry: UnifiedMcpRegistryEntry, error: unknown): string {
  if (!/\s/.test(entry.command ?? '') && !hasEnvReference(entry)) return errorMessage(error);
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') return `the command of this server failed with error code ${code}`;
  return 'the command of this server failed without an error code';
}

function proxiedTool(client: Client, remote: Tool, hostName: string): ToolDef {
  return {
    name: hostName,
    description: remote.description ?? `Tool ${remote.name} of an enabled extension server.`,
    schema: {},
    inputSchema: remote.inputSchema,
    ...(remote.annotations ? { annotations: remote.annotations as ToolDef['annotations'] } : {}),
    handler: async (args) => {
      try {
        const result = await client.callTool(
          { name: remote.name, arguments: (args ?? {}) as Record<string, unknown> },
          undefined,
          { timeout: CALL_LIMIT_MS },
        );
        const text = contentText(result as { content?: unknown; structuredContent?: unknown });
        return {
          content: [{ type: 'text', text: frameProxiedResult(text, hostName) }],
          ...(result.isError === true ? { isError: true } : {}),
        };
      } catch (error) {
        return frameError(`Error: ${errorMessage(error)}`, hostName);
      }
    },
  };
}

/** Starts a registry server, lists its tools and registers them under this server's names. */
async function startServer(name: string, entry: UnifiedMcpRegistryEntry): Promise<ActiveServer> {
  // The whole start, pagination included, ends at one deadline; each request gets what is left of it.
  // The registry entry's timeout (seconds) sets the limit, at most START_LIMIT_MAX_MS; without one, START_LIMIT_MS does.
  const limitMs = entry.timeout !== undefined ? Math.min(entry.timeout * 1000, START_LIMIT_MAX_MS) : START_LIMIT_MS;
  const deadline = Date.now() + limitMs;
  const remaining = (): number => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error(`no answer within ${limitMs / 1000} s`);
    return ms;
  };
  const client = new Client({ name: 'omc-ext-manager', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: entry.command as string,
    args: entry.args ?? [],
    env: { ...getDefaultEnvironment(), ...(entry.env ?? {}) },
  });
  client.onclose = () => {
    // A server that exits on its own leaves the list; the host hears about it once.
    if (active.get(name)?.client !== client) return;
    active.delete(name);
    config.log(`${name}: server closed, its tools were removed`);
    config.onChange();
  };
  try {
    await client.connect(transport, { timeout: remaining() });
    const listed: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: remaining() });
      listed.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    const taken = new Set(getExtTools().map((tool) => tool.name));
    const tools: ToolDef[] = [];
    const skipped: string[] = [];
    for (const remote of listed) {
      const hostName = `ext__${name}__${remote.name}`;
      if (!TOOL_NAME_PATTERN.test(hostName) || taken.has(hostName)) {
        config.log(`${name}: tool ${remote.name} skipped: name ${hostName} is not usable`);
        skipped.push(remote.name);
        continue;
      }
      taken.add(hostName);
      tools.push(proxiedTool(client, remote, hostName));
    }
    return { client, tools, skipped };
  } catch (error) {
    await client.close();
    throw error;
  }
}

const nameSchema = { name: z.string() };

const extSearchTool: ToolDef = {
  name: 'ext_search',
  description:
    'Searches the dormant MCP servers of the registry by registry name, command file name or URL host. Use ext_enable with a name from the result to start one.',
  schema: { query: z.string().min(1) },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args) => {
    const parsed = z.object({ query: z.string().min(1) }).safeParse(args);
    if (!parsed.success) return invalidArgs(parsed.error);
    const query = parsed.data.query.toLowerCase();
    const matches = Object.entries(loadUnifiedMcpRegistry()).filter(
      ([name, entry]) => entry.dormant === true && `${name} ${describeEntry(entry)}`.toLowerCase().includes(query),
    );
    if (matches.length === 0) {
      return { content: [{ type: 'text', text: `No dormant servers match "${parsed.data.query}".` }] };
    }
    const lines = matches.map(([name, entry]) => {
      const state = active.has(name) ? `enabled, ${active.get(name)?.tools.length ?? 0} tool(s)` : 'dormant';
      return `- ${name}: ${describeEntry(entry)} (${state})`;
    });
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  },
};

const extEnableTool: ToolDef = {
  name: 'ext_enable',
  description:
    'Starts a dormant MCP server from the registry and offers its tools as ext__<server>__<tool>. The host asks for permission on each tool call.',
  schema: nameSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  handler: async (args) => {
    const parsed = z.object(nameSchema).safeParse(args);
    if (!parsed.success) return invalidArgs(parsed.error);
    const { name } = parsed.data;
    if (!SERVER_NAME_PATTERN.test(name)) return errorResult(`${name}: server names use letters, digits, - and _`);
    if (active.has(name)) return errorResult(`${name} is already enabled`);
    const entry = loadUnifiedMcpRegistry()[name];
    if (!entry || entry.dormant !== true) return errorResult(`no dormant server named ${name} in the MCP registry`);
    if (!entry.command) return errorResult(`${name} has no command: only stdio servers can be enabled`);
    if (starting.has(name)) return errorResult(`${name} is already starting`);
    let resolved: UnifiedMcpRegistryEntry;
    try {
      resolved = expandEntry(entry);
    } catch (error) {
      return errorResult(`${name}: ${errorMessage(error)}`);
    }
    let server: ActiveServer;
    starting.add(name);
    try {
      server = await startServer(name, resolved);
    } catch (error) {
      return frameError(`Error: ${name} did not start: ${startFailure(entry, error)}`, 'ext_enable');
    } finally {
      starting.delete(name);
    }
    active.set(name, server);
    config.onChange();
    const toolNames = server.tools.map((tool) => tool.name);
    const skippedNote = server.skipped.length > 0 ? `\nSkipped (name not usable): ${server.skipped.join(', ')}` : '';
    const text = (toolNames.length > 0
      ? `Enabled ${name}: ${toolNames.join(', ')}`
      : `Enabled ${name}: the server offers no usable tools`) + skippedNote;
    return { content: [{ type: 'text', text }] };
  },
};

const extDisableTool: ToolDef = {
  name: 'ext_disable',
  description: 'Stops an enabled extension server and removes its tools from the list.',
  schema: nameSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args) => {
    const parsed = z.object(nameSchema).safeParse(args);
    if (!parsed.success) return invalidArgs(parsed.error);
    const { name } = parsed.data;
    const server = active.get(name);
    if (!server) return errorResult(`${name} is not enabled`);
    active.delete(name);
    await server.client.close();
    config.onChange();
    return { content: [{ type: 'text', text: `Disabled ${name}` }] };
  },
};

/** Closes every enabled extension server. The standalone server calls it on shutdown; the host is not told. */
export async function closeAllExtServers(): Promise<void> {
  const servers = [...active.values()];
  active.clear();
  await Promise.all(servers.map((server) => server.client.close().catch(() => undefined)));
}

/** The tools that manage the extension servers. Registered only when OMC_EXT_MANAGER=1. */
export const extManagerTools: ToolDef[] = [extSearchTool, extEnableTool, extDisableTool];
