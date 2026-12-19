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

/** An event_msg that carries a user or assistant message: the mirror of a response item message. */
const isEventMessage = (record: Record<string, unknown>): boolean =>
  record.type === 'event_msg' &&
  isRecord(record.payload) &&
  (record.payload.type === 'user_message' || record.payload.type === 'agent_message');

/**
 * Parse a Codex rollout JSONL transcript. Some Codex versions write each message twice, as a response item and as an
 * event_msg mirror. The messages of a file come from one record family only: the event messages when the file has any,
 * otherwise the response item messages.
 */
export function parseCodexRollout(text: string): ParsedImport {
  const builder = new ConversationBuilder();
  let sourceSessionId: string | undefined;
  let title: string | undefined;
  let cwd: string | undefined;

  const rows = readRolloutLines(text);
  const useEventMessages = rows.some(({ record }) => record !== undefined && isEventMessage(record));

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
            // Developer and system prompts are provider framing, not conversation. With event messages in the file, the
            // response item messages are their mirror and are not read again.
            const role = payload.role;
            if (!useEventMessages && (role === 'user' || role === 'assistant')) {
              const messageText = textFromContent(payload.content);
              const preamble = role === 'user' && isCodexPreamble(messageText);
              if (!preamble) builder.pushMessage(role, messageText);
            }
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
            builder.mapped++;
            builder.pushMessage('user', typeof payload.message === 'string' ? payload.message : '');
            break;
          case 'agent_message':
            builder.mapped++;
            builder.pushMessage('assistant', typeof payload.message === 'string' ? payload.message : '');
            break;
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
