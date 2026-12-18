/**
 * The actions of the debug tool. Each one returns the text for the model. A failure is thrown; the tool turns it into
 * an error result. Text that comes from the program or the adapter is cleaned, capped and framed as untrusted data.
 */
import { existsSync, statSync } from 'fs';
import { resolve } from 'path';
import { redactTokens } from '../../notifications/redact.js';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { getGlobalOmcConfigRoot } from '../../utils/paths.js';
import { capToolText, frameUntrusted, resolveToolFile } from '../tool-output.js';
import { DapTimeoutError, type DapSpawnSpec } from './dap-client.js';
import { loadAdapterConfig, resolveAdapter, type AdapterConfig, type ResolvedAdapter } from './adapters.js';
import {
  DebugSession,
  assertNoLiveSession,
  currentSession,
  endSession,
  requireSession,
  setActiveSession,
} from './session.js';
import type { DebugArgs } from './tool.js';

/** The most text one result carries, the untrusted frame included. */
const RESULT_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 30;
const MIN_TIMEOUT_SECONDS = 5;
const MAX_TIMEOUT_SECONDS = 300;
const TERMINATE_TIMEOUT_MS = 5_000;
const STOP_EVENTS = ['stopped', 'terminated'];

export async function runDebugAction(args: DebugArgs): Promise<string> {
  switch (args.action) {
    case 'launch':
      return launch(args);
    case 'continue':
      return resume(args);
    case 'terminate':
      return terminate();
    case 'sessions':
      return listSessions();
    case 'set_breakpoint':
      return setBreakpoint(args);
    case 'remove_breakpoint':
      return removeBreakpoint(args);
    case 'output':
      return adapterText(requireSession().outputText(), 'output');
  }
}

/** Text from the program or the adapter: no colour codes, secrets masked, capped, and framed as untrusted. */
function adapterText(text: string, source: string): string {
  const meta = { tool: 'debug', source };
  const cleaned = redactTokens(stripControl(text), { keyShapes: true });
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(cleaned, RESULT_BYTES - overhead), meta);
}

/** Drops escape sequences and control characters, keeping tab, newline and carriage return. */
export function stripControl(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x1b) {
      if (text[i + 1] === '[') {
        // CSI: parameters and intermediates, then one final byte from @ to ~.
        let j = i + 2;
        while (j < text.length && !/[@-~]/.test(text[j])) j++;
        i = j;
      } else {
        i++;
      }
      continue;
    }
    const isControl = (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
    if (!isControl) out += text[i];
  }
  return out;
}

/** The adapter config of this project and of the user, with the warnings printed on stderr. */
function loadDebugConfig(): AdapterConfig {
  const config = loadAdapterConfig(validateWorkingDirectory(), getGlobalOmcConfigRoot());
  for (const warning of config.warnings) console.error(`[debug] ${warning}`);
  return config;
}

function requireText(value: string | undefined, message: string): string {
  if (value === undefined || value.trim() === '') throw new Error(message);
  return value;
}

/** The time limit of an action in milliseconds: the timeout argument in seconds, clamped to 5 to 300. */
export function timeoutMs(args: DebugArgs): number {
  const seconds = Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, args.timeout ?? DEFAULT_TIMEOUT_SECONDS));
  return seconds * 1000;
}

function requireCapability(session: DebugSession, capability: string, label: string): void {
  if (session.capabilities[capability] !== true) {
    throw new Error(`Current adapter does not support ${label} (${capability}).`);
  }
}

function spawnSpec(adapter: ResolvedAdapter, cwd: string): DapSpawnSpec {
  return {
    name: adapter.name,
    command: adapter.executable,
    args: adapter.args,
    cwd,
    connectMode: adapter.connectMode,
  };
}

/** The program path, checked: it exists, and it is a file unless the adapter takes a directory. */
function resolveProgram(program: string, cwd: string, adapter: ResolvedAdapter): string {
  const path = resolve(cwd, program);
  if (!existsSync(path)) throw new Error(`launch program does not exist: ${path}`);
  const real = resolveToolFile(path, { insideProject: false });
  if (statSync(real).isDirectory() && !adapter.acceptsDirectoryProgram) {
    throw new Error(
      `launch program resolves to a directory: ${real}. Adapter ${adapter.name} does not accept a directory; name a file.`,
    );
  }
  return real;
}

/** initialize, then the launch or attach request, then configurationDone, as the DAP handshake asks. */
async function handshake(
  session: DebugSession,
  command: 'launch' | 'attach',
  requestArgs: Record<string, unknown>,
  limit: number,
): Promise<void> {
  const capabilities = await session.client.request(
    'initialize',
    {
      clientID: 'omc',
      clientName: 'OMC',
      adapterID: session.adapter,
      pathFormat: 'path',
      linesStartAt1: true,
      columnsStartAt1: true,
      supportsVariableType: true,
      supportsRunInTerminalRequest: false,
    },
    limit,
  );
  session.capabilities = (capabilities ?? {}) as Record<string, unknown>;
  const response = session.client.request(command, requestArgs, limit);
  // Adapters send `initialized` before they answer the launch; the handshake continues on whichever comes first.
  await Promise.race([session.client.waitForEvent(['initialized'], limit), response]);
  if (session.capabilities.supportsConfigurationDoneRequest === true) {
    await session.client.request('configurationDone', {}, limit);
  }
  await response;
}

async function launch(args: DebugArgs): Promise<string> {
  assertNoLiveSession();
  const program = requireText(args.program, 'program is required for launch');
  const cwd = resolve(args.cwd ?? process.cwd());
  const adapter = resolveAdapter(
    requireText(args.adapter, 'launch requires an adapter name'),
    cwd,
    loadDebugConfig(),
  );
  const programPath = resolveProgram(program, cwd, adapter);
  const session = await DebugSession.open(spawnSpec(adapter, cwd));
  setActiveSession(session);
  try {
    await handshake(
      session,
      'launch',
      { ...adapter.launchDefaults, program: programPath, args: args.args ?? [], cwd },
      timeoutMs(args),
    );
  } catch (error) {
    endSession(session);
    throw error;
  }
  return `Debug session ${session.id} launched with adapter ${adapter.name}: ${programPath}`;
}

async function threadFor(session: DebugSession, limit: number): Promise<number> {
  if (session.stoppedThreadId !== undefined) return session.stoppedThreadId;
  const body = (await session.client.request('threads', {}, limit)) as { threads?: Array<{ id: number }> } | undefined;
  const first = body?.threads?.[0];
  if (!first) throw new Error('Debugger reported no threads.');
  return first.id;
}

/** Waits for the next stop or termination. A limit that passes is a result (timeout), not an error. */
async function waitForStop(session: DebugSession, limit: number): Promise<'stopped' | 'terminated' | 'timeout'> {
  try {
    const event = await session.client.waitForEvent(STOP_EVENTS, limit);
    return event.event === 'stopped' ? 'stopped' : 'terminated';
  } catch (error) {
    if (error instanceof DapTimeoutError) return 'timeout';
    throw error;
  }
}

function stopReport(session: DebugSession, outcome: 'stopped' | 'terminated' | 'timeout'): string {
  if (outcome === 'stopped') {
    return `state: stopped\nreason: ${session.stopReason ?? 'unknown'}\nthread: ${session.stoppedThreadId ?? 'unknown'}\ntimedOut: false`;
  }
  if (outcome === 'terminated') return 'state: terminated\ntimedOut: false';
  return `state: ${session.state}\ntimedOut: true`;
}

async function resume(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const limit = timeoutMs(args);
  const threadId = await threadFor(session, limit);
  session.client.discardEvents(STOP_EVENTS);
  await session.client.request('continue', { threadId }, limit);
  return stopReport(session, await waitForStop(session, limit));
}

async function terminate(): Promise<string> {
  const session = requireSession();
  if (!session.client.isClosed) {
    // Errors from the adapter while it is being shut down do not matter; the session is closed either way.
    await session.client.request('disconnect', { terminateDebuggee: true }, TERMINATE_TIMEOUT_MS).catch(() => undefined);
  }
  endSession(session);
  return `Debug session ${session.id} terminated.`;
}

function listSessions(): string {
  const session = currentSession();
  if (!session) return 'No debug sessions.';
  return `Session ${session.id} adapter=${session.adapter} state=${session.state}`;
}

async function sendSourceBreakpoints(session: DebugSession, path: string, limit: number): Promise<void> {
  const list = session.sourceBreakpoints.get(path) ?? [];
  await session.client.request(
    'setBreakpoints',
    {
      source: { path },
      breakpoints: list.map((bp) => ({ line: bp.line, ...(bp.condition !== undefined ? { condition: bp.condition } : {}) })),
    },
    limit,
  );
  if (list.length === 0) session.sourceBreakpoints.delete(path);
}

async function sendFunctionBreakpoints(session: DebugSession, limit: number): Promise<void> {
  await session.client.request(
    'setFunctionBreakpoints',
    {
      breakpoints: session.functionBreakpoints.map((bp) => ({
        name: bp.name,
        ...(bp.condition !== undefined ? { condition: bp.condition } : {}),
      })),
    },
    limit,
  );
}

async function setBreakpoint(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const limit = timeoutMs(args);
  const line = args.line;
  if (args.file !== undefined && line !== undefined) {
    const path = resolve(session.cwd, args.file);
    const list = (session.sourceBreakpoints.get(path) ?? []).filter((bp) => bp.line !== line);
    list.push({ line, ...(args.condition !== undefined ? { condition: args.condition } : {}) });
    session.sourceBreakpoints.set(path, list);
    await sendSourceBreakpoints(session, path, limit);
    return `Breakpoints in ${path}: lines ${list.map((bp) => bp.line).join(', ')}`;
  }
  const name = args.function;
  if (name !== undefined) {
    requireCapability(session, 'supportsFunctionBreakpoints', 'function breakpoints');
    session.functionBreakpoints = session.functionBreakpoints
      .filter((bp) => bp.name !== name)
      .concat([{ name, ...(args.condition !== undefined ? { condition: args.condition } : {}) }]);
    await sendFunctionBreakpoints(session, limit);
    return `Function breakpoints: ${session.functionBreakpoints.map((bp) => bp.name).join(', ')}`;
  }
  throw new Error('set_breakpoint requires file+line or function');
}

async function removeBreakpoint(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const limit = timeoutMs(args);
  const line = args.line;
  if (args.file !== undefined && line !== undefined) {
    const path = resolve(session.cwd, args.file);
    session.sourceBreakpoints.set(
      path,
      (session.sourceBreakpoints.get(path) ?? []).filter((bp) => bp.line !== line),
    );
    await sendSourceBreakpoints(session, path, limit);
    const remaining = session.sourceBreakpoints.get(path) ?? [];
    return `Breakpoints in ${path}: lines ${remaining.map((bp) => bp.line).join(', ') || 'none'}`;
  }
  const name = args.function;
  if (name !== undefined) {
    session.functionBreakpoints = session.functionBreakpoints.filter((bp) => bp.name !== name);
    await sendFunctionBreakpoints(session, limit);
    return `Function breakpoints: ${session.functionBreakpoints.map((bp) => bp.name).join(', ') || 'none'}`;
  }
  throw new Error('remove_breakpoint requires file+line or function');
}
