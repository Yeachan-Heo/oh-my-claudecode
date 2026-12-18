import { readHostAgents, type HostAgent } from './agents.js';
import { startSession, stopSession } from './start.js';
import { readEvents, watchEvents } from './events.js';
import { isCoordinatorKey } from '../../scripts/lib/coordinator-events.mjs';
import { CoordinatorError, failResult, failureFrom, okResult, type CoordinatorResult } from './envelope.js';
import { findEntry, readRegistry, type RegistryEntry } from './registry.js';

/**
 * The tool surface of the session coordinator. Read tools are always listed; change tools are listed and run only
 * when OMC_COORDINATOR_MCP_MUTATIONS=1 (the adapter passes `mutations`). Every tool returns the result envelope.
 */

export interface CoordinatorToolOptions {
  env?: NodeJS.ProcessEnv;
  /** Whether change tools may run. Default: OMC_COORDINATOR_MCP_MUTATIONS=1 in the environment. */
  mutations?: boolean;
}

export interface CoordinatorToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

type Handler = (args: Record<string, unknown>, env: NodeJS.ProcessEnv) => unknown;

interface ToolSpec {
  kind: 'read' | 'change';
  definition: CoordinatorToolDefinition;
  handler: Handler;
}

const SESSION_PROP = { type: 'string', description: 'Session: the registry key, the short id, or the full session id' };

const starterOf = (env: NodeJS.ProcessEnv): string => env.OMC_JEV_SESSION_STARTER?.trim() || 'claude';

function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value.trim() === '') throw new CoordinatorError(`${name}_required`, `${name} is required`);
  return value;
}

function numberArg(args: Record<string, unknown>, name: string, fallback: number, max: number): number {
  const value = args[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new CoordinatorError(`${name}_invalid`, `${name} must be a number of 0 or more`);
  return Math.min(Math.floor(value), max);
}

/** The event-log key of a session: its registry key, or a key the caller names that the registry does not hold (a hook's key). */
function sessionKeyOf(session: string): string {
  const entry = findEntry(readRegistry(), session);
  if (entry) return entry.key;
  if (isCoordinatorKey(session)) return session;
  throw new CoordinatorError('session_not_found', `no registered session ${session}`);
}

function findHostRow(rows: HostAgent[], session: string): HostAgent | undefined {
  return rows.find((row) => row.id === session || row.sessionId === session);
}

function registeredFlag(entries: RegistryEntry[], row: HostAgent): boolean {
  return findEntry(entries, String(row.id ?? '')) !== undefined || (row.sessionId !== undefined && findEntry(entries, String(row.sessionId)) !== undefined);
}

const SPECS: Record<string, ToolSpec> = {
  list_sessions: {
    kind: 'read',
    definition: {
      name: 'omc_coordinator_list_sessions',
      description: 'List the sessions the host reports (claude agents --json). `registered` tells whether the coordinator knows the session.',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: (_args, env) => {
      const rows = readHostAgents(starterOf(env), env);
      const entries = readRegistry();
      return { sessions: rows.map((row) => ({ ...row, registered: registeredFlag(entries, row) })) };
    },
  },
  read_status: {
    kind: 'read',
    definition: {
      name: 'omc_coordinator_read_status',
      description: 'Read one session: its host row and whether the coordinator knows it.',
      inputSchema: { type: 'object', properties: { session: SESSION_PROP }, required: ['session'] },
    },
    handler: (args, env) => {
      const session = requireString(args, 'session');
      const row = findHostRow(readHostAgents(starterOf(env), env), session);
      if (!row) throw new CoordinatorError('session_not_found', `no session ${session} on the host`);
      const entries = readRegistry();
      return { session: { ...row, registered: registeredFlag(entries, row) } };
    },
  },
  start_session: {
    kind: 'change',
    definition: {
      name: 'omc_coordinator_start_session',
      description: 'Start a background session in a directory under OMC_COORDINATOR_MCP_ROOTS. Needs a prompt; the permission mode is one of default, acceptEdits, plan, auto, dontAsk.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Absolute directory under an allowed root' },
          prompt: { type: 'string', description: 'The first prompt (required)' },
          name: { type: 'string', description: 'Session name' },
          model: { type: 'string', description: 'Model for the session' },
          profile: { type: 'string', description: 'Named model profile (sets OMC_MODEL_PROFILE and its main model)' },
          permission_mode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'] },
          deny_instead_of_prompting: { type: 'boolean', description: 'Deny permission prompts instead of waiting for a decision' },
          idempotency_key: { type: 'string', description: 'A repeated call with this key returns the same session' },
          worktree: { description: 'true for a generated git worktree, or the worktree name' },
        },
        required: ['cwd', 'prompt'],
      },
    },
    handler: (args, env) => startSession(args, env),
  },
  stop_session: {
    kind: 'change',
    definition: {
      name: 'omc_coordinator_stop_session',
      description: 'Stop a registered session (claude stop <short id>).',
      inputSchema: { type: 'object', properties: { session: SESSION_PROP }, required: ['session'] },
    },
    handler: (args, env) => stopSession(requireString(args, 'session'), env),
  },
  read_events: {
    kind: 'read',
    definition: {
      name: 'omc_coordinator_read_events',
      description: 'Read the event log of a session after a sequence number (seq is the row number).',
      inputSchema: {
        type: 'object',
        properties: {
          session: SESSION_PROP,
          after_seq: { type: 'number', description: 'Rows after this sequence number (default 0)' },
          limit: { type: 'number', description: 'At most this many rows (default 100, max 500)' },
        },
        required: ['session'],
      },
    },
    handler: (args) => {
      const key = sessionKeyOf(requireString(args, 'session'));
      return { events: readEvents(key, numberArg(args, 'after_seq', 0, Number.MAX_SAFE_INTEGER), numberArg(args, 'limit', 100, 500)) };
    },
  },
  watch_events: {
    kind: 'read',
    definition: {
      name: 'omc_coordinator_watch_events',
      description: 'Wait for the first event after a sequence number; returns at once with rows, or with timed_out after timeout_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          session: SESSION_PROP,
          after_seq: { type: 'number', description: 'Wait for rows after this sequence number (default 0)' },
          timeout_ms: { type: 'number', description: 'Wait at most this long (default 30000, max 3600000)' },
        },
        required: ['session'],
      },
    },
    handler: (args) => {
      const key = sessionKeyOf(requireString(args, 'session'));
      return watchEvents(key, numberArg(args, 'after_seq', 0, Number.MAX_SAFE_INTEGER), numberArg(args, 'timeout_ms', 30_000, 3_600_000));
    },
  },

};

/** Short names of the tools whose effect changes state; they need OMC_COORDINATOR_MCP_MUTATIONS=1. */
export const CHANGE_TOOL_NAMES: readonly string[] = [
  'start_session',
  'stop_session',
  'send_prompt',
  'submit_answer',
  'decide_permission',
  'report_status',
  'register_session',
  'delegate_plan',
  'delegate_execute',
];

const toolName = (key: string): string => SPECS[key]?.definition.name ?? key;

/** The tools to list. Change tools are listed only with mutations enabled. */
export function coordinatorToolDefinitions({ mutations }: { mutations: boolean }): CoordinatorToolDefinition[] {
  return Object.values(SPECS)
    .filter((spec) => spec.kind === 'read' || mutations)
    .map((spec) => spec.definition);
}

/** Runs one tool by its short name (list_sessions) or its listed name (omc_coordinator_list_sessions). Never throws. */
export async function callCoordinatorTool(name: string, args: Record<string, unknown> = {}, options: CoordinatorToolOptions = {}): Promise<CoordinatorResult> {
  const env = options.env ?? process.env;
  const key = Object.keys(SPECS).find((candidate) => candidate === name || toolName(candidate) === name)
    ?? CHANGE_TOOL_NAMES.find((candidate) => candidate === name || `omc_coordinator_${candidate}` === name);
  const operation = key ?? name;
  const mutations = options.mutations ?? env.OMC_COORDINATOR_MCP_MUTATIONS === '1';
  if (key && CHANGE_TOOL_NAMES.includes(key) && !mutations) {
    return failResult(operation, 'mutations_disabled', 'this tool changes state; set OMC_COORDINATOR_MCP_MUTATIONS=1 to use it');
  }
  const spec = SPECS[key ?? ''];
  if (!spec) return failResult(operation, 'unknown_tool', `unknown tool ${name}`);
  try {
    return okResult(operation, await spec.handler(args, env));
  } catch (error) {
    return failureFrom(operation, error);
  }
}
