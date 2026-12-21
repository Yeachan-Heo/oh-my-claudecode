/**
 * Codex CLI rollout parser (`rollout-*.jsonl`, one JSON record per line). Adapted from gajae-code (MIT),
 * packages/coding-agent/src/session-import/provider-codex.ts. Records that are not valid JSON or not a known
 * shape are quarantined with a digest and a redacted line, never dropped silently.
 */
import { boundEvidence, ConversationBuilder, isRecord } from './builder.js';
import type { ParsedImport } from './types.js';

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && typeof block.text === 'string' && ['output_text', 'input_text', 'text'].includes(String(block.type))) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function summarizeArguments(args: unknown): string {
  if (typeof args !== 'string' || args.length === 0) return '';
  const trimmed = args.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const { command, cmd, path, file_path: filePath, input, query } = parsed;
      if (Array.isArray(command) && command.every((part) => typeof part === 'string')) return command.join(' ');
      if (typeof command === 'string') return command;
      for (const value of [cmd, path, filePath, input, query]) if (typeof value === 'string') return value;
    }
  } catch {
    // Not JSON: the bounded raw form is the evidence.
  }
  return trimmed;
}

/** Codex framing that a user-role response item carries ahead of the first turn: context the provider adds, not conversation. */
const CODEX_PREAMBLE_PREFIXES = ['# AGENTS.md instructions', '<environment_context>'];

function isCodexPreamble(text: string): boolean {
  const trimmed = text.trimStart();
  return CODEX_PREAMBLE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

interface RolloutLine {
  number: number;
  line: string;
  /** Undefined when the line is not a JSON object with a string `type`. */
  record: Record<string, unknown> | undefined;
}

/** Split the text into its non-empty lines and parse each once. */
function readRolloutLines(text: string): RolloutLine[] {
  const rows: RolloutLine[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    rows.push({ number: index + 1, line, record: isRecord(parsed) && typeof parsed.type === 'string' ? parsed : undefined });
  }
  return rows;
}

type MessageRole = 'user' | 'assistant';

interface RolloutMessage {
  role: MessageRole;
  text: string;
}

/** A response item's conversation message, or undefined for a non-message item, another role, or a user preamble. */
function responseMessage(record: Record<string, unknown>): RolloutMessage | undefined {
  const payload = record.payload;
  if (!isRecord(payload) || payload.type !== 'message') return undefined;
  const role = payload.role;
  if (role !== 'user' && role !== 'assistant') return undefined;
  const text = textFromContent(payload.content);
  if (role === 'user' && isCodexPreamble(text)) return undefined;
  return { role, text };
}

/** The conversation message of a `user_message` or `agent_message` event, or undefined for another event type. */
function eventMessage(payload: Record<string, unknown>): RolloutMessage | undefined {
  if (payload.type !== 'user_message' && payload.type !== 'agent_message') return undefined;
  return {
    role: payload.type === 'user_message' ? 'user' : 'assistant',
    text: typeof payload.message === 'string' ? payload.message : '',
  };
}

/**
 * Some Codex versions write each message twice, as a response item and as an event_msg mirror; a file can also mix
 * mirrored turns with turns recorded in only one family. The two copies of a message carry the same role and text, so
 * count each family per role and trimmed text and keep as many occurrences as the larger count. Reading the first
 * occurrence keeps unmirrored turns from either family while importing each mirrored message once.
 */
function messageQuotas(rows: RolloutLine[]): Map<string, number> {
  const responseCounts = new Map<string, number>();
  const eventCounts = new Map<string, number>();
  const add = (counts: Map<string, number>, message: RolloutMessage): void => {
    const key = `${message.role}\u0000${message.text.trim()}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  for (const { record } of rows) {
    if (!record) continue;
    if (record.type === 'response_item') {
      const message = responseMessage(record);
      if (message) add(responseCounts, message);
    } else if (record.type === 'event_msg' && isRecord(record.payload)) {
      const message = eventMessage(record.payload);
      if (message) add(eventCounts, message);
    }
  }
  const quotas = new Map<string, number>();
  for (const key of new Set([...responseCounts.keys(), ...eventCounts.keys()])) {
    quotas.set(key, Math.max(responseCounts.get(key) ?? 0, eventCounts.get(key) ?? 0));
  }
  return quotas;
}

/** Parse a Codex rollout JSONL transcript. See `messageQuotas` for how response items and event_msg mirrors are joined. */
export function parseCodexRollout(text: string): ParsedImport {
  const builder = new ConversationBuilder();
  let sourceSessionId: string | undefined;
  let title: string | undefined;
  let cwd: string | undefined;

  const rows = readRolloutLines(text);
  const quotas = messageQuotas(rows);
  const claimMessage = (message: RolloutMessage): boolean => {
    const key = `${message.role}\u0000${message.text.trim()}`;
    const remaining = quotas.get(key) ?? 0;
    if (remaining <= 0) return false;
    quotas.set(key, remaining - 1);
    return true;
  };

  for (const { number: recordNumber, line, record } of rows) {
    if (!record) {
      builder.quarantineRecord(recordNumber, line, 'invalid_json');
      continue;
    }

    switch (record.type) {
      case 'session_meta': {
        const payload = record.payload;
        if (!isRecord(payload)) {
          builder.quarantineRecord(recordNumber, line, 'missing_fields');
          break;
        }
        // Kept as written, like the Claude session id: see claude.ts.
        if (typeof payload.id === 'string') sourceSessionId = payload.id;
        if (typeof payload.cwd === 'string') cwd = builder.redact(payload.cwd);
        if (typeof payload.title === 'string' && payload.title.trim()) title = builder.redact(payload.title).trim();
        builder.mapped++;
        break;
      }
      case 'response_item': {
        const payload = record.payload;
        if (!isRecord(payload) || typeof payload.type !== 'string') {
          builder.quarantineRecord(recordNumber, line, 'missing_fields');
          break;
        }
        builder.mapped++;
        switch (payload.type) {
          case 'message': {
            // Developer and system prompts are provider framing, not conversation. A mirrored message is emitted once,
            // and a response item with no event_msg counterpart still contributes its turn.
            const message = responseMessage(record);
            if (message && claimMessage(message)) builder.pushMessage(message.role, message.text);
            break;
          }
          case 'reasoning':
            // Model-internal reasoning is never imported.
            break;
          case 'function_call':
          case 'custom_tool_call': {
            const name = builder.redact(typeof payload.name === 'string' ? payload.name : 'tool');
            const argsText = payload.type === 'function_call' ? summarizeArguments(payload.arguments) : String(payload.input ?? '');
            const summary = boundEvidence(builder.redact(argsText));
            builder.addEvidence(summary ? `$ ${name} ${summary}` : `$ ${name}`);
            break;
          }
          case 'function_call_output':
          case 'custom_tool_call_output': {
            const output = isRecord(payload.output)
              ? JSON.stringify(payload.output)
              : typeof payload.output === 'string'
                ? payload.output
                : '';
            const summary = boundEvidence(builder.redact(output));
            if (summary) builder.addEvidence(`→ ${summary}`);
            break;
          }
          case 'local_shell_call': {
            const action = isRecord(payload.action) ? payload.action : undefined;
            const command = action && Array.isArray(action.command) ? action.command.join(' ') : '';
            const summary = boundEvidence(builder.redact(command));
            builder.addEvidence(summary ? `$ ${summary}` : '$ shell');
            break;
          }
          case 'web_search_call':
            builder.addEvidence('[web search]');
            break;
          case 'ghost_snapshot':
          case 'compaction':
            // Workspace snapshots and compaction state are provider bookkeeping, not conversation.
            break;
          default:
            builder.mapped--;
            builder.quarantineRecord(recordNumber, line, 'unknown_record');
        }
        break;
      }
      case 'event_msg': {
        const payload = record.payload;
        if (!isRecord(payload) || typeof payload.type !== 'string') {
          builder.quarantineRecord(recordNumber, line, 'missing_fields');
          break;
        }
        switch (payload.type) {
          case 'user_message':
          case 'agent_message': {
            builder.mapped++;
            const message = eventMessage(payload);
            if (message && claimMessage(message)) builder.pushMessage(message.role, message.text);
            break;
          }
          case 'agent_reasoning':
          case 'agent_reasoning_delta':
          case 'agent_reasoning_raw_content':
          case 'agent_reasoning_raw_content_delta':
          case 'agent_reasoning_section_break':
          case 'token_count':
          case 'task_started':
          case 'task_complete':
          case 'turn_aborted':
          case 'context_compacted':
          case 'exec_command_begin':
          case 'exec_command_output_delta':
          case 'exec_command_end':
          case 'patch_apply_begin':
          case 'patch_apply_end':
          case 'mcp_tool_call_begin':
          case 'mcp_tool_call_end':
          case 'web_search_end':
          case 'view_image_tool_call':
          case 'turn_diff':
          case 'plan_update':
          case 'background_event':
          case 'stream_error':
            builder.mapped++;
            break;
          default:
            builder.quarantineRecord(recordNumber, line, 'unknown_record');
        }
        break;
      }
      case 'turn_context':
      case 'world_state':
      case 'compacted':
        builder.mapped++;
        break;
      default:
        builder.quarantineRecord(recordNumber, line, 'unknown_record');
    }
  }

  return {
    conversation: {
      provider: 'codex',
      format: 'codex-rollout-jsonl',
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(title ? { title } : {}),
      ...(cwd ? { cwd } : {}),
      messages: builder.finish(),
    },
    quarantine: builder.quarantine,
    quarantined: builder.quarantined,
    mapped: builder.mapped,
    redactions: builder.redactions,
  };
}
