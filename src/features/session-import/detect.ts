/**
 * Format detection for an explicit transcript or export file. Ported in spirit from gajae-code (MIT),
 * packages/coding-agent/src/session-import/detect.ts. Detection never guesses: a source that matches no
 * supported envelope is `unsupported_format`.
 */
import { SessionImportError, type ImportFormat, type ImportProvider, type ImportProviderOption } from './types.js';

export interface DetectedFormat {
  provider: ImportProvider;
  format: ImportFormat;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Scans every line until both providers have shown a signal: a long Claude session can open with many bookkeeping
 * records, so a line cap would decide the format on the wrong evidence.
 */
function detectJsonl(text: string): DetectedFormat | undefined {
  let sawCodex = false;
  let sawClaude = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // A malformed early line does not decide detection; the parser quarantines it.
      continue;
    }
    if (!isRecord(value)) continue;
    if (value.type === 'session_meta' && isRecord(value.payload)) return { provider: 'codex', format: 'codex-rollout-jsonl' };
    if (value.type === 'response_item' || value.type === 'turn_context' || value.type === 'event_msg') sawCodex = true;
    // A Claude Code summary record (`{type:'summary', summary, leafUuid}`) has no session id; its text is the signal.
    if (value.type === 'summary' && typeof value.summary === 'string') sawClaude = true;
    if (
      (value.type === 'user' || value.type === 'assistant' || value.type === 'summary' || value.type === 'system') &&
      (value.sessionId !== undefined || value.parentUuid !== undefined || isRecord(value.message))
    ) {
      sawClaude = true;
    }
    if (sawCodex && sawClaude) break;
  }
  if (sawCodex && !sawClaude) return { provider: 'codex', format: 'codex-rollout-jsonl' };
  if (sawClaude && !sawCodex) return { provider: 'claude', format: 'claude-code-jsonl' };
  return undefined;
}

function isClaudeExport(value: unknown): boolean {
  const conversations = Array.isArray(value) ? value : [value];
  if (conversations.length === 0 || !conversations.every(isRecord)) return false;
  return conversations.every((conversation) => {
    if (!Array.isArray(conversation.chat_messages)) return false;
    const senders = conversation.chat_messages.slice(0, 8);
    return (
      typeof conversation.uuid === 'string' ||
      senders.some((message) => isRecord(message) && (message.sender === 'human' || message.sender === 'assistant'))
    );
  });
}

/**
 * Detect the provider and format of `text`. `requested` narrows the choice; a source that matches another
 * provider fails with `format_mismatch`.
 */
export function detectSessionFormat(text: string, requested: ImportProviderOption | undefined): DetectedFormat {
  let detected: DetectedFormat | undefined;
  let whole: unknown;
  let isWhole = false;
  try {
    whole = JSON.parse(text);
    isWhole = true;
  } catch {
    isWhole = false;
  }
  if (isWhole && isClaudeExport(whole)) detected = { provider: 'claude', format: 'claude-export-json' };
  if (!detected) detected = detectJsonl(text);
  if (!detected) {
    throw new SessionImportError(
      'unsupported_format',
      'Could not detect a supported transcript. Supported: Codex rollout JSONL (codex), Claude Code transcript JSONL (claude), and claude.ai data export conversations.json (claude-ai).',
    );
  }
  const accepted =
    requested === undefined ||
    (requested === 'codex' && detected.provider === 'codex') ||
    (requested === 'claude' && detected.provider === 'claude') ||
    (requested === 'claude-ai' && detected.format === 'claude-export-json');
  if (!accepted) {
    throw new SessionImportError(
      'format_mismatch',
      `The source looks like a ${detected.provider} transcript (${detected.format}) but --provider ${requested} was requested.`,
    );
  }
  return detected;
}
