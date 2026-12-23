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
import {
  loadAdapterConfig,
  resolveAdapter,
  resolveAdapterForProgram,
  selectAttachAdapter,
  type AdapterConfig,
  type ResolvedAdapter,
} from './adapters.js';
import {
  DebugSession,
  assertNoLiveSession,
  beginSessionStart,
  currentSession,
  endSession,
  releaseSessionStart,
  requireSession,
  setActiveSession,
} from './session.js';
import type { DebugArgs } from './tool.js';

/** The most text one result carries, the untrusted frame included. */
const RESULT_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 30;
const MIN_TIMEOUT_SECONDS = 5;
const MAX_TIMEOUT_SECONDS = 300;
const STOP_EVENTS = ['stopped', 'terminated'];

/** The text of a thrown error. The adapter's messages carry program-controlled text, so they are framed like the rest of the output. */
export function errorText(error: unknown): string {
  return adapterText(error instanceof Error ? error.message : String(error), 'error');
}

export async function runDebugAction(args: DebugArgs): Promise<string> {
  switch (args.action) {
    case 'launch':
      return launch(args);
    case 'continue':
      return runUntilStop(args, 'continue');
    case 'step_over':
      return runUntilStop(args, 'next');
    case 'step_in':
      return runUntilStop(args, 'stepIn');
    case 'step_out':
      return runUntilStop(args, 'stepOut');
    case 'pause':
      return runUntilStop(args, 'pause');
    case 'threads':
      return threadList(args);
    case 'stack_trace':
      return stackTrace(args);
    case 'scopes':
      return scopes(args);
    case 'variables':
      return variables(args);
    case 'evaluate':
      return evaluate(args);
    case 'set_instruction_breakpoint':
      return setInstructionBreakpoint(args);
    case 'remove_instruction_breakpoint':
      return removeInstructionBreakpoint(args);
    case 'data_breakpoint_info':
      return dataBreakpointInfo(args);
    case 'set_data_breakpoint':
      return setDataBreakpoint(args);
    case 'remove_data_breakpoint':
      return removeDataBreakpoint(args);
    case 'disassemble':
      return disassemble(args);
    case 'read_memory':
      return readMemory(args);
    case 'write_memory':
      return writeMemory(args);
    case 'modules':
      return modules(args);
    case 'loaded_sources':
      return loadedSources(args);
    case 'custom_request':
      return customRequest(args);
    case 'attach':
      return attach(args);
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

// A short value from the program or the adapter that goes on one line of a report: no colour codes, secrets masked, capped.
function reportText(text: string): string {
  return capToolText(redactTokens(stripControl(text), { keyShapes: true }).replace(/[\r\n]+/g, ' '), 200);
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

/** The launch program, resolved against cwd. It must exist. */
function resolveProgramPath(program: string, cwd: string): string {
  const path = resolve(cwd, program);
  if (!existsSync(path)) throw new Error(`launch program does not exist: ${path}`);
  return resolveToolFile(path, { insideProject: false });
}

/** A directory is launched only by an adapter that takes one (dlv for a Go package). */
function checkProgramKind(programPath: string, adapter: ResolvedAdapter): void {
  if (statSync(programPath).isDirectory() && !adapter.acceptsDirectoryProgram) {
    throw new Error(
      `launch program resolves to a directory: ${programPath}. Adapter ${adapter.name} does not accept a directory; name a file.`,
    );
  }
}

/**
 * initialize, then the launch or attach request, then configurationDone, as the DAP handshake asks. With no command
 * (an adapter that skips the attach request) only the initialize and configurationDone steps run.
 */
async function handshake(
  session: DebugSession,
  command: 'launch' | 'attach' | undefined,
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
  const response = command === undefined ? undefined : session.client.request(command, requestArgs, limit);
  // Adapters send `initialized` before they answer the launch; the handshake continues on whichever comes first.
  const initialized = session.client.waitForEvent(['initialized'], limit);
  await (response === undefined ? initialized : Promise.race([initialized, response]));
  if (session.capabilities.supportsConfigurationDoneRequest === true) {
    await session.client.request('configurationDone', {}, limit);
  }
  await response;
}

async function launch(args: DebugArgs): Promise<string> {
  assertNoLiveSession();
  const program = requireText(args.program, 'program is required for launch');
  const cwd = resolve(args.cwd ?? process.cwd());
  const programPath = resolveProgramPath(program, cwd);
  const config = loadDebugConfig();
  const adapter =
    args.adapter !== undefined && args.adapter.trim() !== ''
      ? resolveAdapter(args.adapter, cwd, config)
      : resolveAdapterForProgram(programPath, cwd, config);
  checkProgramKind(programPath, adapter);
  const reservation = beginSessionStart();
  const session = await DebugSession.open(spawnSpec(adapter, cwd)).catch((error: unknown) => {
    releaseSessionStart(reservation);
    throw error;
  });
  setActiveSession(reservation, session);
  try {
    await handshake(
      session,
      'launch',
      { ...adapter.launchDefaults, program: programPath, args: args.args ?? [], cwd },
      timeoutMs(args),
    );
  } catch (error) {
    await endSession(session).catch(() => undefined);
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
    const reason = session.stopReason === undefined ? 'unknown' : reportText(session.stopReason);
    return `state: stopped\nreason: ${reason}\nthread: ${session.stoppedThreadId ?? 'unknown'}\ntimedOut: false`;
  }
  if (outcome === 'terminated') return 'state: terminated\ntimedOut: false';
  return `state: ${session.state}\ntimedOut: true`;
}

/** A request that runs the program (continue, a step, or pause), then waits for the next stop or termination. */
async function runUntilStop(
  args: DebugArgs,
  command: 'continue' | 'next' | 'stepIn' | 'stepOut' | 'pause',
): Promise<string> {
  const session = requireSession();
  const limit = timeoutMs(args);
  const threadId = await threadFor(session, limit);
  // The program runs from here until the next stop event. DAP sends no 'continued' after a continue or a step request, so the
  // stop of the last run is forgotten now; the previous state comes back if the request itself fails.
  const previous = { state: session.state, frames: session.frames, stoppedThreadId: session.stoppedThreadId, stopReason: session.stopReason };
  session.state = 'running';
  session.frames = [];
  session.stoppedThreadId = undefined;
  session.stopReason = undefined;
  session.client.discardEvents(STOP_EVENTS);
  try {
    await session.client.request(command, { threadId }, limit);
  } catch (error) {
    Object.assign(session, previous);
    throw error;
  }
  return stopReport(session, await waitForStop(session, limit));
}

async function threadList(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const body = (await session.client.request('threads', {}, timeoutMs(args))) as
    | { threads?: Array<{ id: number; name: string }> }
    | undefined;
  const lines = (body?.threads ?? []).map((thread) => `#${thread.id} ${thread.name}`);
  return adapterText(lines.join('\n') || 'No threads.', 'threads');
}

interface StackFrameBody {
  id: number;
  name: string;
  line: number;
  source?: { name?: string; path?: string };
  instructionPointerReference?: string;
}

/** The top frames of the stopped thread; the session keeps their ids for the frame-based actions. */
async function loadFrames(session: DebugSession, limit: number): Promise<StackFrameBody[]> {
  const threadId = await threadFor(session, limit);
  const body = (await session.client.request(
    'stackTrace',
    { threadId, startFrame: 0, levels: 20 },
    limit,
  )) as { stackFrames?: StackFrameBody[] } | undefined;
  const frames = body?.stackFrames ?? [];
  session.frames = frames.map((frame) => ({
    id: frame.id,
    ...(frame.instructionPointerReference !== undefined
      ? { instructionPointerReference: frame.instructionPointerReference }
      : {}),
  }));
  return frames;
}

async function stackTrace(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const frames = await loadFrames(session, timeoutMs(args));
  const lines = frames.map(
    (frame) => `#${frame.id} ${frame.name} ${frame.source?.path ?? frame.source?.name ?? '?'}:${frame.line}`,
  );
  return adapterText(lines.join('\n') || 'No frames.', 'stack_trace');
}

async function scopes(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const frameId = args.frame_id ?? (session.frames.length > 0 ? session.frames[0].id : undefined);
  if (frameId === undefined) {
    throw new Error('No active stack frame. Run stack_trace first or supply frame_id.');
  }
  const body = (await session.client.request('scopes', { frameId }, timeoutMs(args))) as
    | { scopes?: Array<{ name: string; variablesReference: number }> }
    | undefined;
  const lines = (body?.scopes ?? []).map((scope) => `${scope.name} scope_id=${scope.variablesReference}`);
  return adapterText(lines.join('\n') || 'No scopes.', 'scopes');
}

async function variables(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const reference = args.variable_ref ?? args.scope_id;
  if (reference === undefined) throw new Error('variables requires variable_ref or scope_id');
  const body = (await session.client.request('variables', { variablesReference: reference }, timeoutMs(args))) as
    | { variables?: Array<{ name: string; value: string; type?: string; variablesReference: number }> }
    | undefined;
  const lines = (body?.variables ?? []).map((variable) => {
    const type = variable.type !== undefined ? ` (${variable.type})` : '';
    const nested = variable.variablesReference > 0 ? ` [variable_ref=${variable.variablesReference}]` : '';
    return `${variable.name} = ${variable.value}${type}${nested}`;
  });
  return adapterText(lines.join('\n') || 'No variables.', 'variables');
}

async function evaluate(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const expression = requireText(args.expression, 'evaluate requires expression');
  const frameId = args.frame_id ?? (session.frames.length > 0 ? session.frames[0].id : undefined);
  const body = (await session.client.request(
    'evaluate',
    { expression, context: 'repl', ...(frameId !== undefined ? { frameId } : {}) },
    timeoutMs(args),
  )) as { result?: string } | undefined;
  return adapterText(body?.result ?? '', 'evaluate');
}

/** Ends the session. Its dispose sends the one disconnect: a launched program ends with it, an attached process keeps running. */
async function terminate(): Promise<string> {
  const session = requireSession();
  await endSession(session);
  return `Debug session ${session.id} terminated.`;
}

function listSessions(): string {
  const session = currentSession();
  if (!session) return 'No debug sessions.';
  return `Session ${session.id} adapter=${session.adapter} state=${session.state}`;
}

type BreakpointReplies = { breakpoints?: Array<{ verified?: boolean; message?: string }> } | undefined;

/** One line per breakpoint the adapter did not verify, with its message. `labels` names the breakpoints in request order. */
function unverifiedNotes(body: BreakpointReplies, labels: string[]): string[] {
  const notes: string[] = [];
  (body?.breakpoints ?? []).forEach((reply, index) => {
    if (reply.verified === false && labels[index] !== undefined) {
      const message = reply.message !== undefined ? ` (${reportText(reply.message)})` : '';
      notes.push(`${labels[index]}: not verified${message}`);
    }
  });
  return notes;
}

/** Sends the breakpoints of one file. Returns a line per breakpoint the adapter did not verify, with its message. */
async function sendSourceBreakpoints(session: DebugSession, path: string, limit: number): Promise<string[]> {
  const list = session.sourceBreakpoints.get(path) ?? [];
  const body = (await session.client.request(
    'setBreakpoints',
    {
      source: { path },
      breakpoints: list.map((bp) => ({ line: bp.line, ...(bp.condition !== undefined ? { condition: bp.condition } : {}) })),
    },
    limit,
  )) as BreakpointReplies;
  if (list.length === 0) session.sourceBreakpoints.delete(path);
  return unverifiedNotes(body, list.map((bp) => `line ${bp.line}`));
}

/** Sends the function breakpoints. Returns a line per one the adapter did not verify, with its message. */
async function sendFunctionBreakpoints(session: DebugSession, limit: number): Promise<string[]> {
  const list = session.functionBreakpoints;
  const body = (await session.client.request(
    'setFunctionBreakpoints',
    {
      breakpoints: list.map((bp) => ({
        name: bp.name,
        ...(bp.condition !== undefined ? { condition: bp.condition } : {}),
      })),
    },
    limit,
  )) as BreakpointReplies;
  return unverifiedNotes(body, list.map((bp) => `function ${bp.name}`));
}

async function setBreakpoint(args: DebugArgs): Promise<string> {
  const session = requireSession();
  if (args.condition !== undefined) {
    requireCapability(session, 'supportsConditionalBreakpoints', 'conditional breakpoints');
  }
  const limit = timeoutMs(args);
  const line = args.line;
  if (args.file !== undefined && line !== undefined) {
    const path = resolve(session.cwd, args.file);
    const list = (session.sourceBreakpoints.get(path) ?? []).filter((bp) => bp.line !== line);
    list.push({ line, ...(args.condition !== undefined ? { condition: args.condition } : {}) });
    session.sourceBreakpoints.set(path, list);
    const notes = await sendSourceBreakpoints(session, path, limit);
    const summary = `Breakpoints in ${path}: lines ${list.map((bp) => bp.line).join(', ')}`;
    return notes.length > 0 ? `${summary}\n${notes.join('\n')}` : summary;
  }
  const name = args.function;
  if (name !== undefined) {
    requireCapability(session, 'supportsFunctionBreakpoints', 'function breakpoints');
    session.functionBreakpoints = session.functionBreakpoints
      .filter((bp) => bp.name !== name)
      .concat([{ name, ...(args.condition !== undefined ? { condition: args.condition } : {}) }]);
    const notes = await sendFunctionBreakpoints(session, limit);
    const summary = `Function breakpoints: ${session.functionBreakpoints.map((bp) => bp.name).join(', ')}`;
    return notes.length > 0 ? `${summary}\n${notes.join('\n')}` : summary;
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

/** Sends the instruction breakpoints. Returns a line per one the adapter did not verify, with its message. */
async function sendInstructionBreakpoints(session: DebugSession, limit: number): Promise<string[]> {
  const list = session.instructionBreakpoints;
  const body = (await session.client.request(
    'setInstructionBreakpoints',
    {
      breakpoints: list.map((bp) => ({
        instructionReference: bp.instructionReference,
        ...(bp.condition !== undefined ? { condition: bp.condition } : {}),
      })),
    },
    limit,
  )) as BreakpointReplies;
  return unverifiedNotes(body, list.map((bp) => `instruction ${bp.instructionReference}`));
}

async function setInstructionBreakpoint(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsInstructionBreakpoints', 'instruction breakpoints');
  const reference = requireText(args.memory_reference, 'memory_reference is required for set_instruction_breakpoint');
  session.instructionBreakpoints = session.instructionBreakpoints
    .filter((bp) => bp.instructionReference !== reference)
    .concat([
      { instructionReference: reference, ...(args.condition !== undefined ? { condition: args.condition } : {}) },
    ]);
  const notes = await sendInstructionBreakpoints(session, timeoutMs(args));
  const summary = `Instruction breakpoints: ${session.instructionBreakpoints.map((bp) => bp.instructionReference).join(', ')}`;
  return notes.length > 0 ? `${summary}\n${notes.join('\n')}` : summary;
}

async function removeInstructionBreakpoint(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsInstructionBreakpoints', 'instruction breakpoints');
  const reference = requireText(args.memory_reference, 'memory_reference is required for remove_instruction_breakpoint');
  session.instructionBreakpoints = session.instructionBreakpoints.filter((bp) => bp.instructionReference !== reference);
  await sendInstructionBreakpoints(session, timeoutMs(args));
  return `Instruction breakpoints: ${session.instructionBreakpoints.map((bp) => bp.instructionReference).join(', ') || 'none'}`;
}

async function dataBreakpointInfo(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsDataBreakpoints', 'data breakpoints');
  const name = requireText(args.name, 'name is required for data_breakpoint_info');
  const body = (await session.client.request(
    'dataBreakpointInfo',
    {
      name,
      ...(args.variable_ref !== undefined ? { variablesReference: args.variable_ref } : {}),
      ...(args.frame_id !== undefined ? { frameId: args.frame_id } : {}),
    },
    timeoutMs(args),
  )) as { dataId?: string | null; description?: string; accessTypes?: string[] } | undefined;
  if (!body?.dataId) {
    return adapterText(body?.description ?? 'The adapter gave no data id for this name.', 'data_breakpoint_info');
  }
  session.dataAccessTypes.set(body.dataId, body.accessTypes ?? []);
  const access = (body.accessTypes ?? []).join(', ');
  return adapterText(`dataId: ${body.dataId}\n${body.description ?? ''}\naccessTypes: ${access}`, 'data_breakpoint_info');
}

/** Sends the data breakpoints. Returns a line per one the adapter did not verify, with its message. */
async function sendDataBreakpoints(session: DebugSession, limit: number): Promise<string[]> {
  const list = session.dataBreakpoints;
  const body = (await session.client.request(
    'setDataBreakpoints',
    {
      breakpoints: list.map((bp) => ({
        dataId: bp.dataId,
        accessType: bp.accessType,
        ...(bp.condition !== undefined ? { condition: bp.condition } : {}),
      })),
    },
    limit,
  )) as BreakpointReplies;
  return unverifiedNotes(body, list.map((bp) => `data ${bp.dataId}`));
}

/** Data breakpoints stop on writes; the access type is not an argument of the tool. */
async function setDataBreakpoint(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsDataBreakpoints', 'data breakpoints');
  const dataId = requireText(args.data_id, 'data_id is required for set_data_breakpoint');
  const listed = session.dataAccessTypes.get(dataId);
  if (listed !== undefined && listed.length > 0 && !listed.includes('write')) {
    throw new Error(`data breakpoint ${dataId} cannot stop on writes: the adapter lists ${listed.join(', ')}`);
  }
  session.dataBreakpoints = session.dataBreakpoints
    .filter((bp) => bp.dataId !== dataId)
    .concat([{ dataId, accessType: 'write', ...(args.condition !== undefined ? { condition: args.condition } : {}) }]);
  const notes = await sendDataBreakpoints(session, timeoutMs(args));
  const summary = `Data breakpoints: ${session.dataBreakpoints.map((bp) => bp.dataId).join(', ')}`;
  return notes.length > 0 ? `${summary}\n${notes.join('\n')}` : summary;
}

async function removeDataBreakpoint(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsDataBreakpoints', 'data breakpoints');
  const dataId = requireText(args.data_id, 'data_id is required for remove_data_breakpoint');
  session.dataBreakpoints = session.dataBreakpoints.filter((bp) => bp.dataId !== dataId);
  await sendDataBreakpoints(session, timeoutMs(args));
  return `Data breakpoints: ${session.dataBreakpoints.map((bp) => bp.dataId).join(', ') || 'none'}`;
}

async function disassemble(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsDisassembleRequest', 'disassembly');
  const count = args.instruction_count;
  if (count === undefined) throw new Error('instruction_count is required for disassemble');
  if (count < 1) throw new Error('instruction_count must be at least 1');
  const limit = timeoutMs(args);
  let memoryReference = args.memory_reference;
  if (memoryReference === undefined) {
    if (session.frames.length === 0) await loadFrames(session, limit);
    memoryReference = session.frames.length > 0 ? session.frames[0].instructionPointerReference : undefined;
  }
  if (memoryReference === undefined) {
    throw new Error(
      'disassemble requires memory_reference unless the current stop location has an instruction pointer reference',
    );
  }
  const body = (await session.client.request(
    'disassemble',
    { memoryReference, instructionCount: count, resolveSymbols: true },
    limit,
  )) as { instructions?: Array<{ address: string; instruction: string }> } | undefined;
  const lines = (body?.instructions ?? []).map((item) => `${item.address} ${item.instruction}`);
  return adapterText(lines.join('\n') || 'No instructions.', 'disassemble');
}

async function readMemory(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsReadMemoryRequest', 'memory reads');
  const memoryReference = requireText(args.memory_reference, 'memory_reference is required for read_memory');
  if (args.count === undefined) throw new Error('count is required for read_memory');
  const body = (await session.client.request(
    'readMemory',
    { memoryReference, count: args.count },
    timeoutMs(args),
  )) as { address?: string; unreadableBytes?: number; data?: string } | undefined;
  const text = `address: ${body?.address ?? 'unknown'}\nunreadable: ${body?.unreadableBytes ?? 0}\ndata: ${body?.data ?? ''}`;
  return adapterText(text, 'read_memory');
}

async function writeMemory(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsWriteMemoryRequest', 'memory writes');
  const memoryReference = requireText(args.memory_reference, 'memory_reference is required for write_memory');
  const data = requireText(args.data, 'data is required for write_memory');
  const body = (await session.client.request(
    'writeMemory',
    { memoryReference, data },
    timeoutMs(args),
  )) as { bytesWritten?: number } | undefined;
  return `bytes written: ${body?.bytesWritten ?? Buffer.from(data, 'base64').length}`;
}

async function modules(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsModulesRequest', 'modules');
  const body = (await session.client.request(
    'modules',
    {
      ...(args.start_module !== undefined ? { startModule: args.start_module } : {}),
      ...(args.module_count !== undefined ? { moduleCount: args.module_count } : {}),
    },
    timeoutMs(args),
  )) as { modules?: Array<{ id: number | string; name: string; path?: string }> } | undefined;
  const lines = (body?.modules ?? []).map(
    (item) => `${item.id} ${item.name}${item.path !== undefined ? ` ${item.path}` : ''}`,
  );
  return adapterText(lines.join('\n') || 'No modules.', 'modules');
}

async function loadedSources(args: DebugArgs): Promise<string> {
  const session = requireSession();
  requireCapability(session, 'supportsLoadedSourcesRequest', 'loaded sources');
  const body = (await session.client.request('loadedSources', {}, timeoutMs(args))) as
    | { sources?: Array<{ name?: string; path?: string }> }
    | undefined;
  const lines = (body?.sources ?? []).map((source) => source.path ?? source.name ?? '?');
  return adapterText(lines.join('\n') || 'No sources.', 'loaded_sources');
}

/** The requests that a debug action sends with its own session bookkeeping. custom_request does not send them. */
const ACTION_OWNED_REQUESTS = new Set([
  'launch',
  'attach',
  'configurationDone',
  'disconnect',
  'terminate',
  'continue',
  'next',
  'stepIn',
  'stepOut',
  'pause',
  'setBreakpoints',
  'setFunctionBreakpoints',
  'setInstructionBreakpoints',
  'setDataBreakpoints',
]);

/** Any DAP request by name that a debug action does not send itself. The result is the response body as JSON. */
async function customRequest(args: DebugArgs): Promise<string> {
  const session = requireSession();
  const command = requireText(args.command, 'command is required for custom_request');
  if (ACTION_OWNED_REQUESTS.has(command)) {
    throw new Error(`${command} is sent by its own debug action; custom_request does not send it`);
  }
  let requestArgs: unknown;
  if (args.arguments !== undefined) {
    try {
      requestArgs = JSON.parse(args.arguments) as unknown;
    } catch {
      throw new Error('arguments must be a JSON value');
    }
  }
  const body = await session.client.request(command, requestArgs, timeoutMs(args));
  return adapterText(JSON.stringify(body ?? null, null, 2), 'custom_request');
}

const LOOPBACK = '127.0.0.1';

/** Attaches to a process (pid) or to a port of a running adapter target (port). */
async function attach(args: DebugArgs): Promise<string> {
  assertNoLiveSession();
  if (args.pid === undefined && args.port === undefined) throw new Error('attach requires pid or port');
  const cwd = resolve(args.cwd ?? process.cwd());
  const config = loadDebugConfig();
  const adapter =
    args.adapter !== undefined && args.adapter.trim() !== ''
      ? resolveAdapter(args.adapter, cwd, config)
      : selectAttachAdapter({ pid: args.pid, port: args.port, host: LOOPBACK }, cwd, config);
  const target = adapter.attachArguments({ pid: args.pid, port: args.port, host: LOOPBACK });
  const reservation = beginSessionStart();
  const session = await DebugSession.open(spawnSpec(adapter, cwd)).catch((error: unknown) => {
    releaseSessionStart(reservation);
    throw error;
  });
  session.mode = 'attached';
  setActiveSession(reservation, session);
  try {
    await handshake(
      session,
      adapter.skipAttachRequest ? undefined : 'attach',
      { ...adapter.attachDefaults, ...target },
      timeoutMs(args),
    );
  } catch (error) {
    await endSession(session).catch(() => undefined);
    throw error;
  }
  const what = args.pid !== undefined ? `pid ${args.pid}` : `port ${args.port}`;
  return `Debug session ${session.id} attached with adapter ${adapter.name}: ${what}`;
}
