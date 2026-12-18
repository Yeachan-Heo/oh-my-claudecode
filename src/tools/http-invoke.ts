/**
 * HTTP tool invoke endpoint. invokeTool decides whether a registry tool may run for a request and runs it; the local
 * server (startToolsHttpServer) and `omc tools call` both go through it, so they answer alike.
 *
 * Policy: a tool runs when it is read-only (annotations.readOnlyHint, outside the opt-in groups), when it is named in
 * the fixed read-only list, or when OMC_TOOLS_HTTP_ALLOW names it. python_repl and the secrets group never run here.
 * A tool whose group is off in OMC_DISABLE_TOOLS answers 404, the same as a tool that is not registered.
 */

import { OPT_IN_GROUPS } from '../../scripts/lib/tool-groups.mjs';
import { getEnabledTools, type ToolDef } from '../mcp/tool-registry.js';

/** Read-only tools reachable by default; their handlers set no readOnlyHint. */
export const READ_ONLY_TOOL_NAMES: readonly string[] = ['notepad_read'];

/** Never reachable over HTTP, even when named in OMC_TOOLS_HTTP_ALLOW. */
const HARD_DENY_TOOL_NAMES: ReadonlySet<string> = new Set(['python_repl']);
const HARD_DENY_CATEGORIES: ReadonlySet<string> = new Set(['secrets']);
/** Opt-in groups need an explicit OMC_TOOLS_HTTP_ALLOW entry, even for read-only tools. */
const OPT_IN_CATEGORIES: ReadonlySet<string> = new Set(OPT_IN_GROUPS);

export type ToolResult = Awaited<ReturnType<ToolDef['handler']>>;

export interface InvokeRequest {
  tool: string;
  args: Record<string, unknown>;
  sessionId?: string;
  idempotencyKey?: string;
}

export interface InvokePolicy {
  /** The registry the endpoint serves, built with the same environment as the server. */
  tools: readonly ToolDef[];
  /** OMC_DISABLE_TOOLS value: disabled groups answer 404. */
  disableEnv?: string;
  /** Names from OMC_TOOLS_HTTP_ALLOW. */
  allow: ReadonlySet<string>;
}

export type InvokeOutcome =
  | { status: 200; body: { ok: true; result: ToolResult } }
  | { status: 400 | 403 | 404 | 500; body: { ok: false; error: string } };

/** The names listed in OMC_TOOLS_HTTP_ALLOW, trimmed; empty entries are ignored. */
export function parseAllowList(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map((name) => name.trim()).filter((name) => name !== ''));
}

export function policyFromEnv(env: NodeJS.ProcessEnv, tools: readonly ToolDef[]): InvokePolicy {
  return { tools, disableEnv: env.OMC_DISABLE_TOOLS, allow: parseAllowList(env.OMC_TOOLS_HTTP_ALLOW) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function parseRequest(body: unknown): { request: InvokeRequest } | { error: string } {
  if (!isPlainObject(body)) return { error: 'request body must be a JSON object' };
  const tool = body.tool;
  if (typeof tool !== 'string' || tool === '') return { error: 'tool must be a non-empty string' };
  const args = body.args ?? {};
  if (!isPlainObject(args)) return { error: 'args must be a JSON object' };
  const { sessionId, idempotencyKey } = body;
  if (!isOptionalString(sessionId)) return { error: 'sessionId must be a string' };
  if (!isOptionalString(idempotencyKey)) return { error: 'idempotencyKey must be a string' };
  return { request: { tool, args, sessionId, idempotencyKey } };
}

function isAllowed(tool: ToolDef, allow: ReadonlySet<string>): boolean {
  if (allow.has(tool.name) || READ_ONLY_TOOL_NAMES.includes(tool.name)) return true;
  const opted = tool.category !== undefined && OPT_IN_CATEGORIES.has(tool.category);
  return tool.annotations?.readOnlyHint === true && !opted;
}

/** Runs the tool named in `body` if the policy allows it. `body` is the parsed JSON request, not yet validated. */
export async function invokeTool(body: unknown, policy: InvokePolicy): Promise<InvokeOutcome> {
  const parsed = parseRequest(body);
  if (!('request' in parsed)) return { status: 400, body: { ok: false, error: parsed.error } };
  const { request } = parsed;

  const tool = policy.tools.find((candidate) => candidate.name === request.tool);
  if (!tool) return { status: 404, body: { ok: false, error: `tool not found: ${request.tool}` } };
  if (HARD_DENY_TOOL_NAMES.has(tool.name) || (tool.category !== undefined && HARD_DENY_CATEGORIES.has(tool.category))) {
    return { status: 403, body: { ok: false, error: `tool is not reachable over HTTP: ${tool.name}` } };
  }
  const enabled = getEnabledTools(policy.disableEnv, [tool]).length > 0;
  if (!enabled || !isAllowed(tool, policy.allow)) {
    return { status: 404, body: { ok: false, error: `tool not found: ${request.tool}` } };
  }

  try {
    const result = await tool.handler(request.args);
    return { status: 200, body: { ok: true, result } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { ok: false, error: `tool failed: ${message}` } };
  }
}
