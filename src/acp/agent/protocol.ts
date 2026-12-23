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
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import { ACP_PROTOCOL_VERSION } from './config.js';
import { type AgentEvent, AgentSession, type PermissionRequest } from './engine.js';
import { historyUpdates } from './history.js';
import { type AgentSessionRecord, findAgentSession, saveAgentSession } from './sessions.js';
import { AcpError, JsonRpcError, JsonRpcPeer, maxMessageBytes } from '../jsonrpc.js';

/** Modes an editor can pick (session/set_mode), mapped to the SDK permission modes. */
const MODES: readonly PermissionMode[] = ['default', 'acceptEdits', 'plan'];

/** Names of the modes, shown by the editor in session/new and session/load. */
const MODE_NAMES: Record<string, string> = { default: 'Default', acceptEdits: 'Accept Edits', plan: 'Plan' };

/** The mode state of a new or loaded session: the SDK starts every session in the default mode. */
function modeState(): unknown {
  return { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: MODE_NAMES[id] })) };
}

export interface AcpAgentIo {
  input: Readable;
  output: Writable;
  env?: NodeJS.ProcessEnv;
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
    const server = new AcpAgentServer(io.input, io.output, limit, (error) => {
      server.closeSessions();
      if (error.code === CLOSED) resolve();
      else reject(error);
    });
  });
}

/** A session running in this process: its conversation and its saved record. */
interface LiveSession {
  session: AgentSession;
  record: AgentSessionRecord;
}

class AcpAgentServer {
  private readonly peer: JsonRpcPeer;
  private readonly sessions = new Map<string, LiveSession>();
  /** Set when the connection ends: a session that finishes starting after this is closed at once. */
  private closed = false;

  constructor(input: Readable, output: Writable, limit: number, onFatal: (error: AcpError) => void) {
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

  /** Ends every conversation: a running turn is interrupted, then the prompt input closes so the SDK exits. */
  closeSessions(): void {
    this.closed = true;
    for (const { session } of this.sessions.values()) {
      void session.cancel().catch(() => undefined);
      session.close();
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize();
      case 'session/new':
        return this.newSession(params);
      case 'session/load':
        return this.loadSession(params);
      case 'session/prompt':
        return this.prompt(params);
      case 'session/set_mode':
        return this.setMode(params);
      default:
        throw new JsonRpcError(-32601, `method not found: ${method}`);
    }
  }

  private notification(method: string, params: unknown): void {
    if (method !== 'session/cancel') return;
    const sessionId = recordOf(params).sessionId;
    if (typeof sessionId === 'string') {
      this.sessions.get(sessionId)?.session.cancel().catch((error: unknown) => console.error(`session/cancel failed: ${String(error)}`));
    }
  }

  private initialize(): unknown {
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } },
      authMethods: [],
    };
  }

  private async newSession(params: unknown): Promise<unknown> {
    const cwd = absoluteCwd(params);
    const mcpServers = toSdkMcpServers(recordOf(params).mcpServers);
    const now = new Date().toISOString();
    const record: AgentSessionRecord = { id: randomUUID(), cwd, createdAt: now, updatedAt: now };
    await this.start(record, mcpServers);
    return { sessionId: record.id, modes: modeState() };
  }

  /**
   * session/load: continues the Claude session saved for this id and working directory. The saved
   * transcript is replayed as session/update; the turns are not run again.
   */
  private async loadSession(params: unknown): Promise<unknown> {
    const sessionId = requireString(params, 'sessionId');
    const cwd = absoluteCwd(params);
    const mcpServers = toSdkMcpServers(recordOf(params).mcpServers);
    const record = findAgentSession(cwd, sessionId);
    if (record?.sdkSessionId === undefined) throw new JsonRpcError(-32602, `unknown session: ${sessionId}`);
    if (record.cwd !== cwd) throw new JsonRpcError(-32602, 'the session was saved for another working directory');
    const previous = this.sessions.get(sessionId);
    if (previous) {
      previous.session.close();
      this.sessions.delete(sessionId);
    }
    await this.start(record, mcpServers, record.sdkSessionId);
    // Claude Code writes each transcript to projects/<encoded working directory>/<session id>.jsonl.
    const transcript = join(getClaudeConfigDir(), 'projects', encodeProjectPath(cwd), `${record.sdkSessionId}.jsonl`);
    if (existsSync(transcript)) {
      const { entries } = await readTranscript(transcript);
      for (const update of historyUpdates(entries)) this.peer.notify('session/update', { sessionId, update });
    }
    return { modes: modeState() };
  }

  /** Starts the conversation of a session and keeps its record current with the Claude session id. */
  private async start(record: AgentSessionRecord, mcpServers: Record<string, McpServerConfig>, resume?: string): Promise<void> {
    const session = await AgentSession.start({
      cwd: record.cwd,
      mcpServers,
      ...(resume !== undefined ? { resume } : {}),
      onSessionId: (sdkSessionId) => {
        record.sdkSessionId = sdkSessionId;
        record.updatedAt = new Date().toISOString();
        try {
          saveAgentSession(record);
        } catch (error) {
          console.error(`could not save the session record: ${String(error)}`);
        }
      },
    });
    if (this.closed) {
      session.close();
      throw new JsonRpcError(-32603, 'the agent is shutting down');
    }
    // Parallel session/load calls for one id can both finish starting: the later one replaces the earlier, which is closed here.
    this.sessions.get(record.id)?.session.close();
    this.sessions.set(record.id, { session, record });
    saveAgentSession(record);
  }

  private async prompt(params: unknown): Promise<unknown> {
    const sessionId = requireString(params, 'sessionId');
    const { session } = this.sessionFor(sessionId);
    const text = promptText(recordOf(params).prompt);
    const stopReason = await session.prompt(text, {
      onEvent: (event) => {
        const update = eventUpdate(event);
        if (update) this.peer.notify('session/update', { sessionId, update });
      },
      onPermission: (request) => this.requestPermission(sessionId, request),
    });
    return { stopReason };
  }

  private async setMode(params: unknown): Promise<unknown> {
    const sessionId = requireString(params, 'sessionId');
    const modeId = requireString(params, 'modeId');
    const mode = MODES.find((candidate) => candidate === modeId);
    if (mode === undefined) throw new JsonRpcError(-32602, `unknown mode: ${modeId}`);
    await this.sessionFor(sessionId).session.setMode(mode);
    return {};
  }

  /** Asks the editor (session/request_permission). Anything but allow_once, or no answer, denies the tool. */
  private async requestPermission(sessionId: string, request: PermissionRequest): Promise<boolean> {
    try {
      const response = await this.peer.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: request.toolUseId, title: request.toolName, rawInput: request.input, status: 'pending' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      });
      const outcome = recordOf(recordOf(response).outcome);
      return outcome.outcome === 'selected' && outcome.optionId === 'allow_once';
    } catch {
      return false;
    }
  }

  private sessionFor(sessionId: string): LiveSession {
    const live = this.sessions.get(sessionId);
    if (!live) throw new JsonRpcError(-32602, `unknown session: ${sessionId}`);
    return live;
  }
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
