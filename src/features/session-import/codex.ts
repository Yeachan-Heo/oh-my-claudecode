/**
 * Codex CLI rollout parser (`rollout-*.jsonl`, one JSON record per line). Adapted from gajae-code (MIT),
 * packages/coding-agent/src/session-import/provider-codex.ts. Records that are not valid JSON or not a known
 * shape are quarantined with a digest and a redacted line, never dropped silently.
 */
import { createHash } from 'crypto';
import { redactImportedText } from './redact.js';
import type { ImportedMessage, ParsedImport, QuarantineRecord } from './types.js';
import { MAX_QUARANTINE_RECORDS } from './types.js';

const MAX_EVIDENCE_LINE_CHARS = 400;
const MAX_EVIDENCE_LINES = 100;
const MAX_EVIDENCE_BYTES = 8 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function boundEvidence(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length <= MAX_EVIDENCE_LINE_CHARS ? singleLine : `${singleLine.slice(0, MAX_EVIDENCE_LINE_CHARS - 1)}…`;
}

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

class Evidence {
  readonly lines: string[] = [];
  #bytes = 0;

  add(line: string): void {
    if (line.length === 0 || this.lines.length >= MAX_EVIDENCE_LINES || this.#bytes + line.length > MAX_EVIDENCE_BYTES) return;
    this.lines.push(line);
    this.#bytes += line.length;
  }
}

/** Parse a Codex rollout JSONL transcript. */
export function parseCodexRollout(text: string): ParsedImport {
  const messages: ImportedMessage[] = [];
  const quarantine: QuarantineRecord[] = [];
  let quarantined = 0;
  let mapped = 0;
  let redactions = 0;
  let sourceSessionId: string | undefined;
  let title: string | undefined;
  let cwd: string | undefined;
  let current: ImportedMessage | undefined;
  let evidence = new Evidence();

  const redact = (input: string): string => {
    const result = redactImportedText(input);
    redactions += result.redactions;
    return result.value;
  };

  const closeEvidence = (): void => {
    if (current && evidence.lines.length > 0) current.toolEvidence = [...(current.toolEvidence ?? []), ...evidence.lines];
    evidence = new Evidence();
  };

  const pushMessage = (role: 'user' | 'assistant', rawText: string): void => {
    const sanitized = redact(rawText).trim();
    if (role === 'user') {
      closeEvidence();
      current = undefined;
      if (!sanitized) return;
      current = { role, text: sanitized };
      messages.push(current);
      return;
    }
    if (!sanitized) return;
    if (current?.role === 'assistant') {
      current.text = current.text ? `${current.text}\n\n${sanitized}` : sanitized;
    } else {
      closeEvidence();
      current = { role, text: sanitized };
      messages.push(current);
    }
  };

  const quarantineRecord = (record: number, line: string, reason: QuarantineRecord['reason']): void => {
    quarantined++;
    if (quarantine.length < MAX_QUARANTINE_RECORDS) {
      quarantine.push({
        record,
        reason,
        byteLength: Buffer.byteLength(line, 'utf8'),
        sha256: sha256(line),
        line: redact(line),
      });
    }
  };

  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    const recordNumber = index + 1;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      quarantineRecord(recordNumber, line, 'invalid_json');
      continue;
    }
    if (!isRecord(record) || typeof record.type !== 'string') {
      quarantineRecord(recordNumber, line, 'invalid_json');
      continue;
    }

    switch (record.type) {
      case 'session_meta': {
        const payload = record.payload;
        if (!isRecord(payload)) {
          quarantineRecord(recordNumber, line, 'missing_fields');
          break;
        }
        if (typeof payload.id === 'string') sourceSessionId = redact(payload.id);
        if (typeof payload.cwd === 'string') cwd = redact(payload.cwd);
        if (typeof payload.title === 'string' && payload.title.trim()) title = redact(payload.title).trim();
        mapped++;
        break;
      }
      case 'response_item': {
        const payload = record.payload;
        if (!isRecord(payload) || typeof payload.type !== 'string') {
          quarantineRecord(recordNumber, line, 'missing_fields');
          break;
        }
        mapped++;
        switch (payload.type) {
          case 'message': {
            // Developer and system prompts are provider framing, not conversation.
            if (payload.role === 'user' || payload.role === 'assistant') pushMessage(payload.role, textFromContent(payload.content));
            break;
          }
          case 'reasoning':
            // Model-internal reasoning is never imported.
            break;
          case 'function_call':
          case 'custom_tool_call': {
            const name = redact(typeof payload.name === 'string' ? payload.name : 'tool');
            const argsText = payload.type === 'function_call' ? summarizeArguments(payload.arguments) : String(payload.input ?? '');
            const summary = redact(boundEvidence(argsText));
            evidence.add(summary ? `$ ${name} ${summary}` : `$ ${name}`);
            break;
          }
          case 'function_call_output':
          case 'custom_tool_call_output': {
            const output = isRecord(payload.output)
              ? JSON.stringify(payload.output)
              : typeof payload.output === 'string'
                ? payload.output
                : '';
            const summary = redact(boundEvidence(output));
            if (summary) evidence.add(`→ ${summary}`);
            break;
          }
          case 'local_shell_call': {
            const action = isRecord(payload.action) ? payload.action : undefined;
            const command = action && Array.isArray(action.command) ? action.command.join(' ') : '';
            const summary = redact(boundEvidence(command));
            evidence.add(summary ? `$ ${summary}` : '$ shell');
            break;
          }
          case 'web_search_call':
            evidence.add('[web search]');
            break;
          default:
            mapped--;
            quarantineRecord(recordNumber, line, 'unknown_record');
        }
        break;
      }
      case 'event_msg': {
        const payload = record.payload;
        if (!isRecord(payload) || typeof payload.type !== 'string') {
          quarantineRecord(recordNumber, line, 'missing_fields');
          break;
        }
        switch (payload.type) {
          case 'user_message':
            mapped++;
            pushMessage('user', typeof payload.message === 'string' ? payload.message : '');
            break;
          case 'agent_message':
            mapped++;
            pushMessage('assistant', typeof payload.message === 'string' ? payload.message : '');
            break;
          case 'agent_reasoning':
          case 'agent_reasoning_delta':
          case 'agent_reasoning_raw_content':
          case 'agent_reasoning_raw_content_delta':
          case 'agent_reasoning_section_break':
          case 'token_count':
            mapped++;
            break;
          default:
            quarantineRecord(recordNumber, line, 'unknown_record');
        }
        break;
      }
      case 'turn_context':
      case 'world_state':
        mapped++;
        break;
      default:
        quarantineRecord(recordNumber, line, 'unknown_record');
    }
  }
  closeEvidence();

  return {
    conversation: {
      provider: 'codex',
      format: 'codex-rollout-jsonl',
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(title ? { title } : {}),
      ...(cwd ? { cwd } : {}),
      messages,
    },
    quarantine,
    quarantined,
    mapped,
    redactions,
  };
}
