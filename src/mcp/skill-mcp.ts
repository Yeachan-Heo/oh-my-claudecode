/**
 * MCP servers that a skill declares in its `mcp-servers` frontmatter. A server starts at its first call; the calls that
 * follow, and the calls that arrive together with the first one, share that connection. The idea comes from
 * oh-my-openagent's skill MCP manager; no code was copied.
 *
 * Declarations come from the builtin skills, from the user's skills (CLAUDE_CONFIG_DIR/skills) and from the project's
 * skills (.omc/skills, .claude/skills). A project skill is used only with OMC_TRUST_PROJECT_TOOLS=1 and project skills
 * trusted (OMC_TRUST_PROJECT_SKILLS not 0 or false). disableProjectSkills skips project skills even then, and disableRemoteMcp
 * refuses http and sse servers before they are dialed.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { getBuiltinSkill, parseSkillMcpServers } from '../features/builtin-skills/skills.js';
import { redactTokens } from '../notifications/redact.js';
import {
  AuthorizationRequired,
  LocalError,
  closeOAuthSessions,
  fetchSharingRefresh,
  oauthSessionFor,
} from './skill-mcp-oauth.js';
import type { SkillMcpConfig, SkillMcpServerConfig } from '../features/builtin-skills/types.js';
import { trustProjectSkills } from '../hooks/learner/constants.js';
import { getSecurityConfig, isRemoteMcpDisabled } from '../lib/security-config.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { childEnv } from '../utils/windows-search.js';
import { getProjectOmcDir } from '../lib/worktree-paths.js';
import { parseFrontmatter } from '../utils/frontmatter.js';
import { capToolText, frameUntrusted } from '../tools/tool-output.js';
import type { ToolDef } from './tool-registry.js';

type ToolResult = Awaited<ReturnType<ToolDef['handler']>>;

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const START_LIMIT_MS = 15_000;
const LIST_LIMIT_MS = 15_000;
const CALL_LIMIT_MS = 60_000;
/** A server that no call has used for this long is closed. The next call starts it again. */
const IDLE_LIMIT_MS = 5 * 60_000;
/** A server is started up to this many times, with a pause between the tries. */
const START_ATTEMPTS = 3;
const START_RETRY_DELAY_MS = 500;
/** A result of a skill server is cut to this many bytes, frame included. */
const RESULT_LIMIT_BYTES = 20 * 1024;

interface Connection {
  client: Client;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const connections = new Map<string, Connection>();
const starting = new Map<string, Promise<Client>>();
/** Clients whose connect is in progress. closeAllSkillMcp closes them, so a start cannot outlive the close. */
const launching = new Set<Client>();
/** Bumped by closeAllSkillMcp. A start that began in an earlier epoch does not spawn, retry or register its server. */
let closeEpoch = 0;
/** Set by the final close of the standalone server: no skill server starts again in this process. */
let closedForGood = false;

function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The text of an error with keys and tokens masked: each mask is shown as [REDACTED]. */
function redactSecrets(text: string): string {
  return redactTokens(text, { keyShapes: true }).split('****').join('[REDACTED]');
}

function failure(error: unknown, tool: string): ToolResult {
  // The authorization address is what the user needs, and it carries no secret: it is not masked and not framed.
  // A problem of this machine's setup (an unknown skill or server) is not from the server, so it is not framed either.
  if (error instanceof AuthorizationRequired || error instanceof LocalError) return errorResult(error.message);
  // The text of any other error may come from the server, so it is masked, framed and capped like a result.
  return errorResult(frameServerResult(redactSecrets(`Error: ${errorMessage(error)}`), tool));
}

function invalidArgs(error: z.ZodError): ToolResult {
  return errorResult(error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
}

/** The text of a result of a skill server: text parts as they are, other parts as a marker. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((part: { type?: unknown; text?: unknown }) =>
      part.type === 'text' && typeof part.text === 'string' ? part.text : `[${String(part.type)} content]`)
    .join('\n');
}

/** Caps and frames a result of a skill server: the frame's own bytes count against the limit. */
function frameServerResult(text: string, tool: string): string {
  const meta = { tool, source: 'skill-mcp' };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, RESULT_LIMIT_BYTES - overhead), meta);
}

function skillFileMetadata(dir: string, skill: string): Record<string, string> | undefined {
  const file = join(dir, skill, 'SKILL.md');
  if (!existsSync(file)) return undefined;
  return parseFrontmatter(readFileSync(file, 'utf-8')).metadata;
}

function userSkillsDir(): string {
  return join(getClaudeConfigDir(), 'skills');
}

function projectSkillsDirs(cwd: string): string[] {
  return [join(getProjectOmcDir(cwd), 'skills'), join(cwd, '.claude', 'skills')];
}

/**
 * The MCP servers that a skill declares. A project skill is skipped unless it is trusted; when only a skipped project skill
 * has the name, the error says so.
 */
export function skillMcpServers(skill: string, cwd: string = process.cwd()): SkillMcpConfig {
  const projectTrusted = process.env.OMC_TRUST_PROJECT_TOOLS === '1' && trustProjectSkills(cwd);
  let skippedProject = false;
  for (const dir of projectSkillsDirs(cwd)) {
    const metadata = skillFileMetadata(dir, skill);
    if (!metadata) continue;
    if (!projectTrusted) {
      if (metadata['mcp-servers']) skippedProject = true;
      continue;
    }
    const servers = parseSkillMcpServers(skill, metadata['mcp-servers']);
    if (servers) return servers;
  }
  const userMetadata = skillFileMetadata(userSkillsDir(), skill);
  const userServers = parseSkillMcpServers(skill, userMetadata?.['mcp-servers']);
  if (userServers) return userServers;
  const builtinServers = getBuiltinSkill(skill)?.mcpConfig;
  if (builtinServers) return builtinServers;
  if (skippedProject) {
    throw new LocalError(
      getSecurityConfig(cwd).disableProjectSkills
        ? `project skill not used: ${skill} (disableProjectSkills is set)`
        : `project skill not trusted: ${skill} (set OMC_TRUST_PROJECT_TOOLS=1 to use the MCP servers of project skills)`,
    );
  }
  throw new LocalError(`no skill named ${skill} declares MCP servers`);
}

function resolveServer(skill: string, server: string): SkillMcpServerConfig {
  const servers = skillMcpServers(skill);
  if (!Object.hasOwn(servers, server)) throw new LocalError(`skill ${skill} has no MCP server ${server}`);
  const config = servers[server];
  // A http or sse server is a connection out, so it is refused here, before any transport is created.
  if (config.type !== 'stdio' && isRemoteMcpDisabled()) {
    throw new LocalError(
      `skill ${skill} server ${server} is a remote ${config.type} server, and remote MCP servers are disabled (disableRemoteMcp); nothing was connected.`,
    );
  }
  return config;
}

/** The environment of a stdio server: only PATH and HOME from this process, then the variables the skill lists. */
function childEnvironment(extra: Record<string, string> | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

/**
 * The SDK transport of a server: a stdio child process, a streamable HTTP endpoint, or an HTTP+SSE endpoint, which has no
 * OAuth. The child's environment goes through childEnv(), which keeps the Windows executable search off in the child.
 */
function createTransport(config: SkillMcpServerConfig, authProvider: OAuthClientProvider | undefined): Transport {
  if (config.type === 'stdio') {
    return new StdioClientTransport({
      command: config.command,
      args: config.args ?? [],
      env: childEnv(childEnvironment(config.env)),
    });
  }
  const requestInit = config.headers ? { headers: config.headers } : undefined;
  if (config.type === 'sse') return new SSEClientTransport(new URL(config.url), { requestInit });
  return new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit,
    authProvider,
    fetch: fetchSharingRefresh,
  });
}

/**
 * Connects a client within the limit, which covers the transport's start and the initialize request. The SDK's start has no
 * limit of its own, so a server that never sends its endpoint would hold the start forever. A server that misses the limit
 * is closed, so its stream or child process does not stay open.
 */
export async function connectWithLimit(
  client: Client,
  transport: Transport,
  limitMs: number = START_LIMIT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`MCP server did not answer within ${limitMs} ms`)), limitMs);
  });
  try {
    await Promise.race([client.connect(transport, { timeout: limitMs }), limit]);
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function startConnection(key: string, config: SkillMcpServerConfig, epoch: number): Promise<Client> {
  const session = config.type === 'http' ? await oauthSessionFor(key, config.url) : undefined;
  if (session) session.provider.pendingUrl = undefined;
  // closeAllSkillMcp may have run during the await above: nothing is spawned or connected after it.
  if (epoch !== closeEpoch) throw closedWhileStarting(key);
  const client = new Client({ name: 'omc-skill-mcp', version: '1.0.0' });
  const transport = createTransport(config, session?.provider);
  launching.add(client);
  try {
    await connectWithLimit(client, transport);
  } catch (error) {
    if (error instanceof UnauthorizedError && session?.provider.pendingUrl) {
      throw new AuthorizationRequired(key, session.provider.pendingUrl, session.redirect);
    }
    throw error;
  } finally {
    launching.delete(client);
  }
  return client;
}

/** Restarts the idle timer of a running server; the timer does not keep the process alive. */
function touch(key: string): void {
  const connection = connections.get(key);
  if (!connection) return;
  if (connection.idleTimer) clearTimeout(connection.idleTimer);
  connection.idleTimer = setTimeout(() => {
    if (connections.get(key) !== connection) return;
    connections.delete(key);
    connection.client.close().catch(() => undefined);
  }, IDLE_LIMIT_MS);
  connection.idleTimer.unref();
}

/** The error of a start that closeAllSkillMcp overtook: the server is neither started nor registered. */
function closedWhileStarting(key: string): Error {
  return new Error(`MCP server ${key} was closed while starting`);
}

/** Starts a server, trying again after a failed start, up to START_ATTEMPTS times. A close ends the tries. */
async function startWithRetries(key: string, config: SkillMcpServerConfig): Promise<Client> {
  const epoch = closeEpoch;
  let lastError: unknown;
  for (let attempt = 1; attempt <= START_ATTEMPTS && epoch === closeEpoch; attempt += 1) {
    try {
      return await startConnection(key, config, epoch);
    } catch (error) {
      // An authorization that is pending is not retried: a new try would replace the flow the user is about to complete.
      if (error instanceof AuthorizationRequired || error instanceof LocalError) throw error;
      lastError = error;
      if (attempt < START_ATTEMPTS && epoch === closeEpoch) {
        await new Promise((resolve) => setTimeout(resolve, START_RETRY_DELAY_MS));
      }
    }
  }
  if (epoch !== closeEpoch) throw closedWhileStarting(key);
  throw new Error(`MCP server ${key} did not start after ${START_ATTEMPTS} attempts: ${errorMessage(lastError)}`);
}

/** The client of a skill server: the running one, the one that is starting, or a new one. */
function connectionClient(key: string, config: SkillMcpServerConfig): Promise<Client> {
  if (closedForGood) {
    return Promise.reject(new Error(`MCP server ${key} was not started: the standalone server is shutting down`));
  }
  const existing = connections.get(key);
  if (existing) return Promise.resolve(existing.client);
  let pending = starting.get(key);
  if (!pending) {
    const epoch = closeEpoch;
    pending = startWithRetries(key, config)
      .then((client) => {
        // A client that connected before closeAllSkillMcp ran is closed here and never registered.
        if (epoch !== closeEpoch) {
          client.close().catch(() => undefined);
          throw closedWhileStarting(key);
        }
        connections.set(key, { client });
        client.onclose = () => {
          if (connections.get(key)?.client === client) connections.delete(key);
        };
        return client;
      })
      .finally(() => {
        starting.delete(key);
      });
    starting.set(key, pending);
  }
  return pending;
}

/** The client of a server that a skill declares, started if it is not running. Each use restarts its idle timer. */
async function serverClient(skill: string, server: string): Promise<Client> {
  const key = `${skill}:${server}`;
  const client = await connectionClient(key, resolveServer(skill, server));
  touch(key);
  return client;
}

/** Closes a running connection and removes it from the map, unless the map already holds another one. */
function dropConnection(key: string, client: Client): void {
  const connection = connections.get(key);
  if (!connection || connection.client !== client) return;
  connections.delete(key);
  if (connection.idleTimer) clearTimeout(connection.idleTimer);
  client.close().catch(() => undefined);
}

/**
 * Runs a request on a skill server. A 404 from a streamable HTTP server means its session is gone (the server restarted or
 * expired it), and a 401 that the SDK could not answer with tokens returns the authorization address. Both drop the
 * connection, so the next call starts a fresh one.
 */
async function withServer<T>(skill: string, server: string, request: (client: Client) => Promise<T>): Promise<T> {
  const key = `${skill}:${server}`;
  const client = await serverClient(skill, server);
  try {
    return await request(client);
  } catch (error) {
    if (error instanceof StreamableHTTPError && error.code === 404) {
      dropConnection(key, client);
      // The SDK's message carries the server's body, not the status, so the status is named here.
      throw new Error(`HTTP 404: session of ${key} is gone; the next call starts a new one. ${errorMessage(error)}`);
    }
    if (!(error instanceof UnauthorizedError)) throw error;
    dropConnection(key, client);
    const config = resolveServer(skill, server);
    if (config.type !== 'http') throw error;
    const session = await oauthSessionFor(key, config.url);
    if (!session.provider.pendingUrl) throw error;
    throw new AuthorizationRequired(key, session.provider.pendingUrl, session.redirect);
  }
}

async function callSkillTool(
  skill: string,
  server: string,
  tool: string,
  args: Record<string, unknown> | undefined,
): Promise<ToolResult> {
  const result = await withServer(skill, server, (client) =>
    client.callTool({ name: tool, arguments: args ?? {} }, undefined, { timeout: CALL_LIMIT_MS }),
  );
  const raw = contentText((result as { content?: unknown }).content);
  // An error result carries text from the server that may hold a key, so it is masked as an error is.
  const text = result.isError === true ? redactSecrets(raw) : raw;
  return {
    content: [{ type: 'text', text: frameServerResult(text, tool) }],
    ...(result.isError === true ? { isError: true } : {}),
  };
}

const nameSchema = z.string().regex(NAME_PATTERN);

const callSchema = {
  skill: nameSchema,
  server: nameSchema,
  tool: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
};

const skillMcpListTool: ToolDef = {
  name: 'skill_mcp_list',
  description: 'Lists the tools of an MCP server that a skill declares in its mcp-servers frontmatter.',
  schema: { skill: nameSchema, server: nameSchema },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  handler: async (args) => {
    const parsed = z.object({ skill: nameSchema, server: nameSchema }).safeParse(args);
    if (!parsed.success) return invalidArgs(parsed.error);
    const { skill, server } = parsed.data;
    try {
      const tools = await withServer(skill, server, async (client) => {
        // The listing budget starts once the connection is ready, so startup retries do not consume it.
        const deadline = Date.now() + LIST_LIMIT_MS;
        const remaining = (): number => {
          const ms = deadline - Date.now();
          if (ms <= 0) throw new Error(`no answer within ${LIST_LIMIT_MS / 1000} s`);
          return ms;
        };
        const listed: Array<{ name: string; description?: string; inputSchema: unknown }> = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout: remaining() });
          listed.push(...page.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
          cursor = page.nextCursor;
          if (cursor) {
            if (seenCursors.has(cursor)) throw new Error('listTools returned a repeated cursor');
            seenCursors.add(cursor);
          }
        } while (cursor);
        return listed;
      });
      const text = JSON.stringify({ tools }, null, 2);
      return { content: [{ type: 'text', text: frameServerResult(text, 'skill_mcp_list') }] };
    } catch (error) {
      return failure(error, 'skill_mcp_list');
    }
  },
};

const skillMcpCallTool: ToolDef = {
  name: 'skill_mcp_call',
  description:
    'Calls a tool of an MCP server that a skill declares in its mcp-servers frontmatter. The server starts at the first call.',
  schema: callSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  handler: async (args) => {
    const parsed = z.object(callSchema).safeParse(args);
    if (!parsed.success) return invalidArgs(parsed.error);
    const { skill, server, tool, arguments: toolArgs } = parsed.data;
    try {
      return await callSkillTool(skill, server, tool, toolArgs);
    } catch (error) {
      return failure(error, tool);
    }
  },
};

/** The tools of the skill MCP servers. Registered by the tool registry. */
export const skillMcpTools: ToolDef[] = [skillMcpListTool, skillMcpCallTool];

/**
 * Closes every connection of a skill server. Called when the standalone server shuts down. `final` also refuses any later
 * start, because the process is about to exit.
 */
export async function closeAllSkillMcp(options: { final?: boolean } = {}): Promise<void> {
  if (options.final) closedForGood = true;
  closeEpoch += 1;
  const closing = [...connections.values()];
  connections.clear();
  // Clients still connecting are closed too: their connect fails, and the start does not try again.
  const connecting = [...launching];
  await Promise.all([
    ...closing.map((connection) => {
      if (connection.idleTimer) clearTimeout(connection.idleTimer);
      return connection.client.close().catch(() => undefined);
    }),
    ...connecting.map((client) => client.close().catch(() => undefined)),
  ]);
  await closeOAuthSessions();
}
