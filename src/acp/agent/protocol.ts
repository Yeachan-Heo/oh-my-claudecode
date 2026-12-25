/**
 * OMC as an ACP agent: JSON-RPC 2.0 over stdio, one JSON object per line. The editor is the client.
 * Everything except protocol messages goes to stderr, so stdout stays a clean protocol stream.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { McpServerConfig, PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { readTranscript } from '../../../scripts/lib/transcript-reader.mjs';
import type { ProfilePermissionMode } from '../../shared/types.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import type { GraphDescriptor } from '../../graph/types.js';
import { ACP_PROTOCOL_VERSION } from './config.js';
import { type AgentEvent, AgentSession, type PermissionRequest } from './engine.js';
import { runGraphPrompt } from './graph.js';
import { historyUpdates } from './history.js';
import type { SessionProfile } from './profile.js';
import { type AgentSessionRecord, findAgentSession, listAgentSessions, saveAgentSession } from './sessions.js';
import { AcpError, JsonRpcError, JsonRpcPeer, maxMessageBytes } from '../jsonrpc.js';

/** Modes an editor can pick (session/set_mode), mapped to the SDK permission modes. */
const MODES: readonly PermissionMode[] = ['default', 'acceptEdits', 'plan'];

/** Names of the modes, shown by the editor in the mode state of a session. */
const MODE_NAMES: Record<string, string> = {
  default: 'Default',
  acceptEdits: 'Accept Edits',
  plan: 'Plan',
  dontAsk: "Don't Ask",
};

/**
 * The mode state of a session with a conversation. It starts in the permission mode of its profile, default without one.
 * dontAsk is listed only as the current mode, because session/set_mode does not take it.
 */
function modeState(profileMode: ProfilePermissionMode | undefined): unknown {
  const current = profileMode ?? 'default';
  const ids: string[] = current === 'dontAsk' ? [...MODES, 'dontAsk'] : [...MODES];
  return { currentModeId: current, availableModes: ids.map((id) => ({ id, name: MODE_NAMES[id] })) };
}

export interface AcpAgentIo {
  input: Readable;
  output: Writable;
  env?: NodeJS.ProcessEnv;
  /** Model, permission mode and role of every session (`omc acp agent --profile`). */
  profile?: SessionProfile;
  /** Graph mode (`omc acp agent --graph`): each prompt runs this graph once, with the prompt as its goal. */
  graph?: GraphDescriptor;
}

/** The code JsonRpcPeer reports when its input ends. That is a normal stop, not an error. */
const CLOSED = 'ACP_CLOSED';

/**
 * Serves one editor connection until its input ends. Resolves on a normal end; rejects with an
 * AcpError on a fatal protocol error (for example ACP_MESSAGE_TOO_LARGE).
 */
export function runAcpAgent(io: AcpAgentIo): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const limit = maxMessageBytes(io.env ?? process.env);
    const server = new AcpAgentServer(io.input, io.output, limit, { profile: io.profile, graph: io.graph }, (error) => {
      server.closeSessions();
      if (error.code === CLOSED) resolve();
      else reject(error);
    });
  });
}

/** The Claude session a saved record continues: resumed, or forked into a new session. */
interface Conversation {
  resume: string;
  forkSession?: boolean;
}

/** A session running in this process: its conversation, its saved record and its remembered answers. */
interface LiveSession {
  /** The Claude conversation. Absent in graph mode, where each prompt runs the graph instead. */
  session: AgentSession | undefined;
  record: AgentSessionRecord;
  /** allow_always and reject_always answers for this thread, per tool name. */
  remembered: Map<string, boolean>;
  /** Aborts the graph run of a prompt that is running (graph mode only). */
  abort?: AbortController;
}

class AcpAgentServer {
  private readonly peer: JsonRpcPeer;
  private readonly sessions = new Map<string, LiveSession>();
  /** Set when the connection ends: a session that finishes starting after this is closed at once. */
  private closed = false;
  private readonly settings: { profile?: SessionProfile; graph?: GraphDescriptor };
  /** Set by initialize: the editor reads files (fs/read_text_file), so sessions get editor_read. */
  private readsFiles = false;

  constructor(
    input: Readable,
    output: Writable,
    limit: number,
    settings: { profile?: SessionProfile; graph?: GraphDescriptor },
    onFatal: (error: AcpError) => void,
  ) {
    this.settings = settings;
    this.peer = new JsonRpcPeer(
      input,
      output,
      {
        onRequest: (method, params) => this.dispatch(method, params),
        onNotification: (method, params) => this.notification(method, params),
        onFatal,
      },
      limit,
    );
  }

  /** Ends every conversation: a running turn or graph run is stopped, then the prompt input closes so the SDK exits. */
  closeSessions(): void {
    this.closed = true;
    for (const { session, abort } of this.sessions.values()) {
      void session?.cancel().catch(() => undefined);
      session?.close();
      abort?.abort();
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'session/new':
        return this.newSession(params);
      case 'session/load':
        return this.loadSession(params);
      case 'session/resume':
        return this.resumeSession(params);
      case 'session/fork':
        return this.forkSession(params);
      case 'session/close':
        return this.closeSession(params);
      case 'session/list':
        return this.listSessions(params);
      case 'session/prompt':
        return this.prompt(params);
      case 'session/set_mode':
        return this.setMode(params);
      case 'session/set_model':
        return this.setModel(params);
      case 'session/set_config_option':
        return this.setConfigOption(params);
      default:
        throw new JsonRpcError(-32601, `method not found: ${method}`);
    }
  }

  private notification(method: string, params: unknown): void {
    if (method !== 'session/cancel') return;
    const sessionId = recordOf(params).sessionId;
    if (typeof sessionId === 'string') {
      const live = this.sessions.get(sessionId);
      live?.session?.cancel().catch((error: unknown) => console.error(`session/cancel failed: ${String(error)}`));
      live?.abort?.abort();
    }
  }

  private initialize(params: unknown): unknown {
    this.readsFiles = recordOf(recordOf(recordOf(params).clientCapabilities).fs).readTextFile === true;
    // A graph session keeps no Claude session, so there is nothing to load, list, resume or fork.
    const graph = this.settings.graph !== undefined;
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: !graph,
        sessionCapabilities: graph ? { close: {} } : { list: {}, fork: {}, resume: {}, close: {} },
        // Graph mode starts no conversation, so it neither uses the mcpServers an editor sends nor advertises mcpCapabilities.
        ...(graph ? {} : { mcpCapabilities: { http: true, sse: true } }),
      },
      authMethods: [],
    };
  }

  private async newSession(params: unknown): Promise<unknown> {
    const cwd = absoluteCwd(params);
    const mcpServers = toSdkMcpServers(recordOf(params).mcpServers);
    const now = new Date().toISOString();
    const record: AgentSessionRecord = { id: randomUUID(), cwd, createdAt: now, updatedAt: now };
    await this.start(record, mcpServers);
    return { sessionId: record.id, ...this.modesOf() };
  }

  /** The modes of a session with a conversation. A graph session has no conversation, so it reports no modes. */
  private modesOf(): Record<string, unknown> {
    if (this.settings.graph !== undefined) return {};
    return { modes: modeState(this.settings.profile?.permissionMode) };
  }

  /**
   * session/load: continues the Claude session saved for this id and working directory. The saved
   * transcript is replayed as session/update; the turns are not run again.
   */
  private async loadSession(params: unknown): Promise<unknown> {
    const { record, resume, mcpServers } = this.savedSession(params);
    await this.reopen(record, mcpServers, resume);
    // Claude Code writes each transcript to projects/<encoded working directory>/<session id>.jsonl.
    const transcript = join(getClaudeConfigDir(), 'projects', encodeProjectPath(record.cwd), `${resume}.jsonl`);
    if (existsSync(transcript)) {
      const { entries } = await readTranscript(transcript);
      for (const update of historyUpdates(entries)) this.peer.notify('session/update', { sessionId: record.id, update });
    }
    return this.modesOf();
  }

  /** session/resume: continues the saved Claude session like session/load, without replaying its transcript. */
  private async resumeSession(params: unknown): Promise<unknown> {
    const { record, resume, mcpServers } = this.savedSession(params);
    await this.reopen(record, mcpServers, resume);
    return this.modesOf();
  }

  /** session/fork: a new session that starts from the saved Claude session and leaves the original as it is. */
  private async forkSession(params: unknown): Promise<unknown> {
    const { record: source, resume, mcpServers } = this.savedSession(params);
    const now = new Date().toISOString();
    const record: AgentSessionRecord = { id: randomUUID(), cwd: source.cwd, createdAt: now, updatedAt: now };
    await this.start(record, mcpServers, { resume, forkSession: true });
    return { sessionId: record.id, ...this.modesOf() };
  }

  /** session/close: cancels a running turn and ends the live session. The saved record stays, so it can be loaded again. */
  private async closeSession(params: unknown): Promise<unknown> {
    const sessionId = requireString(params, 'sessionId');
    const live = this.sessionFor(sessionId);
    this.sessions.delete(sessionId);
    try {
      await live.session?.cancel();
    } finally {
      live.session?.close();
      live.abort?.abort();
    }
    return {};
  }

  /** session/list: the sessions saved for a working directory, most recently updated first. */
  private listSessions(params: unknown): unknown {
    const cwd = absoluteCwd(params);
    const sessions = listAgentSessions(cwd).map((record) => ({ sessionId: record.id, cwd: record.cwd, updatedAt: record.updatedAt }));
    return { sessions };
  }

  /** The saved record a session/load, session/resume or session/fork refers to; its Claude session id is required. */
  private savedSession(params: unknown): { record: AgentSessionRecord; resume: string; mcpServers: Record<string, McpServerConfig> } {
    const sessionId = requireString(params, 'sessionId');
    const cwd = absoluteCwd(params);
    const mcpServers = toSdkMcpServers(recordOf(params).mcpServers);
    const record = findAgentSession(cwd, sessionId);
    const resume = record?.sdkSessionId;
    if (record === undefined || resume === undefined) throw new JsonRpcError(-32602, `unknown session: ${sessionId}`);
    if (record.cwd !== cwd) throw new JsonRpcError(-32602, 'the session was saved for another working directory');
    return { record, resume, mcpServers };
  }

  /**
   * Replaces a live session with a new conversation that continues the saved Claude session. A turn still running in
   * the old conversation is cancelled first, so two conversations never write to the same record.
   */
  private async reopen(record: AgentSessionRecord, mcpServers: Record<string, McpServerConfig>, resume: string): Promise<void> {
    const previous = this.sessions.get(record.id)?.session;
    await previous?.cancel();
    previous?.close();
    this.sessions.delete(record.id);
    await this.start(record, mcpServers, { resume });
  }

  /**
   * Starts the conversation of a session and keeps its record current with the Claude session id. In graph mode a
   * session has no conversation: each prompt runs the graph.
   */
  private async start(record: AgentSessionRecord, mcpServers: Record<string, McpServerConfig>, conversation?: Conversation): Promise<void> {
    const session =
      this.settings.graph !== undefined
        ? undefined
        : await AgentSession.start({
            cwd: record.cwd,
            mcpServers,
            ...(conversation ?? {}),
            ...(this.settings.profile === undefined ? {} : { profile: this.settings.profile }),
            ...(this.readsFiles ? { readEditorFile: (path: string) => this.readEditorFile(record.id, path) } : {}),
            onSessionId: (sdkSessionId) => {
              record.sdkSessionId = sdkSessionId;
              this.touch(record);
            },
            onCommands: (names) =>
              this.peer.notify('session/update', {
                sessionId: record.id,
                update: { sessionUpdate: 'available_commands_update', availableCommands: commandsOf(names) },
              }),
          });
    if (this.closed) {
      session?.close();
      throw new JsonRpcError(-32603, 'the agent is shutting down');
    }
    // Parallel session/load calls for one id can both finish starting: the later one replaces the earlier, which is closed here.
    this.sessions.get(record.id)?.session?.close();
    this.sessions.set(record.id, { session, record, remembered: new Map() });
    saveAgentSession(record);
  }

  /**
   * Graph mode: the prompt is the goal of one run of the graph, and the response is the output the run recorded for its
   * last node. A failed run is an error of the prompt.
   */
  private async graphPrompt(live: LiveSession, text: string): Promise<unknown> {
    const graph = this.settings.graph;
    if (graph === undefined) throw new JsonRpcError(-32603, 'no graph is configured');
    const abort = new AbortController();
    live.abort = abort;
    try {
      const response = await runGraphPrompt({ graph, cwd: live.record.cwd, prompt: text, signal: abort.signal });
      if (response !== '') {
        this.peer.notify('session/update', { sessionId: live.record.id, update: eventUpdate({ type: 'text', text: response }) });
      }
      return { stopReason: 'end_turn' };
    } catch (error) {
      if (abort.signal.aborted) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      live.abort = undefined;
    }
  }

  private async prompt(params: unknown): Promise<unknown> {
    const sessionId = requireString(params, 'sessionId');
    const live = this.sessionFor(sessionId);
    const text = promptText(recordOf(params).prompt);
    try {
      if (live.session === undefined) return await this.graphPrompt(live, text);
      const stopReason = await live.session.prompt(text, {
        onEvent: (event) => {
          const update = eventUpdate(event);
          if (update) this.peer.notify('session/update', { sessionId, update });
        },
        onPermission: (request) => this.requestPermission(sessionId, request),
      });
      return { stopReason };
    } finally {
      this.touch(live.record);
    }
  }

  /** Marks the record as used now and saves it, so session/list orders the sessions by their last prompt. */
  private touch(record: AgentSessionRecord): void {
    record.updatedAt = new Date().toISOString();
    try {
      saveAgentSession(record);
    } catch (error) {
      console.error(`could not save the session record: ${String(error)}`);
    }
  }

  private async setMode(params: unknown): Promise<unknown> {
    const sessionId = requireString(params, 'sessionId');
    const modeId = requireString(params, 'modeId');
    const mode = MODES.find((candidate) => candidate === modeId);
    if (mode === undefined) throw new JsonRpcError(-32602, `unknown mode: ${modeId}`);
    await this.agentOf(sessionId).setMode(mode);
    return {};
  }

  /** session/set_model: the model for the following turns (the id the SDK accepts, for example a model alias). */
  private async setModel(params: unknown): Promise<unknown> {
    const sessionId = requireString(params, 'sessionId');
    const modelId = requireString(params, 'modelId');
    await this.agentOf(sessionId).setModel(modelId);
    return {};
  }

  /**
   * session/set_config_option: `model` selects the model, `thinking` sets the thinking budget in tokens
   * (a positive integer, or `default` for the SDK default).
   */
  private async setConfigOption(params: unknown): Promise<unknown> {
    const sessionId = requireString(params, 'sessionId');
    const configId = requireString(params, 'configId');
    const value = requireString(params, 'value');
    const session = this.agentOf(sessionId);
    switch (configId) {
      case 'model':
        await session.setModel(value);
        return {};
      case 'thinking':
        await session.setThinkingTokens(thinkingTokens(value));
        return {};
      default:
        throw new JsonRpcError(-32602, `unknown config option: ${configId}`);
    }
  }

  /**
   * Asks the editor (session/request_permission). allow_always and reject_always are kept for the rest
   * of the thread. A cancelled request, no answer or a closed connection denies the tool.
   */
  private async requestPermission(sessionId: string, request: PermissionRequest): Promise<boolean> {
    const live = this.sessions.get(sessionId);
    const remembered = live?.remembered.get(request.toolName);
    if (remembered !== undefined) return remembered;
    try {
      const response = await this.peer.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: request.toolUseId, title: request.toolName, rawInput: request.input, status: 'pending' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
          { optionId: 'allow_always', name: `Always allow ${request.toolName} in this thread`, kind: 'allow_always' },
          { optionId: 'reject_always', name: `Always reject ${request.toolName} in this thread`, kind: 'reject_always' },
        ],
      });
      const outcome = recordOf(recordOf(response).outcome);
      if (outcome.outcome !== 'selected') return false;
      const allowed = outcome.optionId === 'allow_once' || outcome.optionId === 'allow_always';
      if (outcome.optionId === 'allow_always' || outcome.optionId === 'reject_always') {
        live?.remembered.set(request.toolName, allowed);
      }
      return allowed;
    } catch {
      return false;
    }
  }

  /** The text of a file as the editor has it (fs/read_text_file, unsaved changes included). */
  private async readEditorFile(sessionId: string, path: string): Promise<string> {
    if (!isAbsolute(path)) throw new Error(`editor_read needs an absolute path (got ${path})`);
    const content = recordOf(await this.peer.request('fs/read_text_file', { sessionId, path })).content;
    if (typeof content !== 'string') throw new Error(`the editor returned no text for ${path}`);
    return content;
  }

  private sessionFor(sessionId: string): LiveSession {
    const live = this.sessions.get(sessionId);
    if (!live) throw new JsonRpcError(-32602, `unknown session: ${sessionId}`);
    return live;
  }

  /** The Claude conversation of a session. Graph mode has none, so it has no model or mode to set. */
  private agentOf(sessionId: string): AgentSession {
    const session = this.sessionFor(sessionId).session;
    if (session === undefined) {
      throw new JsonRpcError(-32601, 'this session runs a graph (omc acp agent --graph) and has no model or mode to set');
    }
    return session;
  }
}

/** The thinking budget an editor sends: `default` for the SDK default, otherwise a positive token count. */
function thinkingTokens(value: string): number | null {
  if (value === 'default') return null;
  if (!/^[1-9]\d*$/.test(value)) throw new JsonRpcError(-32602, 'thinking must be default or a positive token count');
  return Number(value);
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** The working directory as a real path, so a symlink and its target name the same session store and record. */
function absoluteCwd(params: unknown): string {
  const cwd = requireString(params, 'cwd');
  if (!isAbsolute(cwd)) throw new JsonRpcError(-32602, 'cwd must be an absolute path');
  return existsSync(cwd) ? realpathSync(cwd) : cwd;
}

function requireString(params: unknown, key: string): string {
  const value = recordOf(params)[key];
  if (typeof value !== 'string' || value === '') throw new JsonRpcError(-32602, `${key} must be a non-empty string`);
  return value;
}

/** The text of a prompt in block order: text blocks as they are, resource_link blocks as name and uri. */
function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) throw new JsonRpcError(-32602, 'prompt must be an array of content blocks');
  const parts: string[] = [];
  for (const block of prompt) {
    const content = recordOf(block);
    if (content.type === 'text' && typeof content.text === 'string') parts.push(content.text);
    else if (content.type === 'resource_link' && typeof content.name === 'string' && typeof content.uri === 'string') {
      parts.push(`Resource ${content.name}: ${content.uri}`);
    }
  }
  const text = parts.join('\n');
  if (text === '') throw new JsonRpcError(-32602, 'prompt must contain a text or resource_link block');
  return text;
}

/**
 * Claude Code commands that open a terminal screen (a picker, a settings dialog or a login flow). An
 * editor cannot show that screen, so these commands are not offered to it.
 */
const TERMINAL_COMMANDS: ReadonlySet<string> = new Set([
  'agents',
  'bug',
  'config',
  'doctor',
  'help',
  'hooks',
  'ide',
  'login',
  'logout',
  'mcp',
  'memory',
  'model',
  'permissions',
  'resume',
  'terminal-setup',
  'theme',
  'vim',
]);

/** The commands an editor can offer, in the ACP available_commands shape. */
function commandsOf(names: readonly string[]): Array<{ name: string; description: string }> {
  return names.filter((name) => !TERMINAL_COMMANDS.has(name)).map((name) => ({ name, description: '' }));
}

/** ACP session/update payload for one engine event. */
function eventUpdate(event: AgentEvent): Record<string, unknown> | undefined {
  switch (event.type) {
    case 'text':
      return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: event.text } };
    case 'tool_call':
      return { sessionUpdate: 'tool_call', toolCallId: event.id, title: event.name, status: 'in_progress', rawInput: event.input };
    case 'tool_call_update':
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: event.id,
        status: event.status,
        ...(event.output !== undefined ? { content: [{ type: 'content', content: { type: 'text', text: event.output } }] } : {}),
      };
    case 'steer_dropped':
      // Only the HTTP serve layer steers an AgentSession, so ACP sessions never receive this event.
      return undefined;
  }
}

/** ACP mcpServers (stdio, http or sse) mapped to the SDK's server configs. */
export function toSdkMcpServers(list: unknown): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {};
  if (list === undefined) return servers;
  if (!Array.isArray(list)) throw new JsonRpcError(-32602, 'mcpServers must be an array');
  for (const entry of list) {
    const server = recordOf(entry);
    if (typeof server.name !== 'string' || server.name === '') throw new JsonRpcError(-32602, 'mcpServers entries need a name');
    if (typeof server.url === 'string') {
      const type = server.type === 'sse' ? 'sse' : 'http';
      servers[server.name] = { type, url: server.url, headers: pairs(server.headers) };
    } else if (typeof server.command === 'string') {
      const args = Array.isArray(server.args) ? (server.args as string[]) : [];
      servers[server.name] = { type: 'stdio', command: server.command, args, env: pairs(server.env) };
    } else {
      throw new JsonRpcError(-32602, `mcpServers.${server.name} needs a command or a url`);
    }
  }
  return servers;
}

function pairs(list: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!Array.isArray(list)) return result;
  for (const pair of list) {
    const { name, value } = recordOf(pair);
    if (typeof name === 'string' && typeof value === 'string') result[name] = value;
  }
  return result;
}
