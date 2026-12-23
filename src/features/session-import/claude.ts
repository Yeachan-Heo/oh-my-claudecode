/**
 * Claude parsers. Adapted from gajae-code (MIT), packages/coding-agent/src/session-import/claude.ts:
 * - Claude Code session transcripts (`<session-uuid>.jsonl`), read with the history search's own text extraction;
 * - the claude.ts data export (`conversations.json`), an array of conversations or a single one.
 */
import { extractTranscriptTexts } from '../session-history-search/index.js';
import { stripAnsi } from '../../utils/string-width.js';
import { ConversationBuilder, isRecord } from './builder.js';
import { redactImportedText } from './redact.js';
import { SessionImportError, type ParsedImport } from './types.js';

const LISTED_CONVERSATIONS_MAX = 20;
const LISTED_TEXT_MAX_CHARS = 80;

interface ClaudeTranscriptLine {
  recordNumber: number;
  line: string;
  record: Record<string, unknown> | undefined;
}

/**
 * The `uuid` values on the active branch of a Claude Code transcript: the chain from the last user or assistant record
 * back through `parentUuid`, or through `logicalParentUuid` at a compaction boundary. Fork and rewind records that were left
 * in the file are not on that chain. A link to a record missing from the file (a damaged line) continues from the nearest
 * earlier turn. Returns null for a transcript with no parent links, where every record is read in file order.
 */
function activeTranscriptUuids(records: Record<string, unknown>[]): Set<string> | null {
  const indexByUuid = new Map<string, number>();
  let hasParentLink = false;
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (typeof record.uuid === 'string' && record.uuid) indexByUuid.set(record.uuid, index);
    if (typeof record.parentUuid === 'string' && record.parentUuid) hasParentLink = true;
  }
  if (!hasParentLink) return null;
  let leaf: number | undefined;
  for (let index = records.length - 1; index >= 0; index--) {
    if (isConversationTurn(records[index]!)) {
      leaf = index;
      break;
    }
  }
  if (leaf === undefined) return null;
  const chain = new Set<string>();
  let current: number | undefined = leaf;
  while (current !== undefined) {
    const record = records[current]!;
    chain.add(record.uuid as string);
    const parent = parentLinkOf(record);
    if (parent === undefined) break;
    const parentIndex = indexByUuid.get(parent);
    current = parentIndex !== undefined && !chain.has(parent) ? parentIndex : nearestEarlierTurn(records, current, chain);
  }
  return chain;
}

/** A conversation turn: a user or assistant record with a uuid, outside sidechains and meta entries. */
function isConversationTurn(record: Record<string, unknown>): boolean {
  return (
    (record.type === 'user' || record.type === 'assistant') &&
    typeof record.uuid === 'string' &&
    record.uuid !== '' &&
    record.isMeta !== true &&
    record.isSidechain !== true
  );
}

/**
 * The uuid a record links to: `parentUuid`, or for a compaction boundary (`parentUuid: null`) the `logicalParentUuid` it
 * replaced. Undefined for a root record.
 */
function parentLinkOf(record: Record<string, unknown>): string | undefined {
  if (typeof record.parentUuid === 'string' && record.parentUuid) return record.parentUuid;
  if (typeof record.logicalParentUuid === 'string' && record.logicalParentUuid) return record.logicalParentUuid;
  return undefined;
}

/**
 * The nearest conversation turn before `index` in file order that is not on the chain yet. It is where the chain continues
 * when a link points at a record that is not in the file, so the history before the damaged line is kept.
 */
function nearestEarlierTurn(records: Record<string, unknown>[], index: number, chain: Set<string>): number | undefined {
  for (let earlier = index - 1; earlier >= 0; earlier--) {
    const record = records[earlier]!;
    if (isConversationTurn(record) && !chain.has(record.uuid as string)) return earlier;
  }
  return undefined;
}

/** Parse a Claude Code session transcript (JSONL). */
export function parseClaudeCodeTranscript(text: string): ParsedImport {
  const builder = new ConversationBuilder();
  let sourceSessionId: string | undefined;
  let title: string | undefined;
  let cwd: string | undefined;

  const lines = text.split('\n');
  const entries: ClaudeTranscriptLine[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    const recordNumber = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    entries.push({
      recordNumber,
      line,
      record: isRecord(parsed) && typeof parsed.type === 'string' ? parsed : undefined,
    });
  }
  const activeUuids = activeTranscriptUuids(
    entries.map((entry) => entry.record).filter((record): record is Record<string, unknown> => record !== undefined),
  );

  for (const { recordNumber, line, record } of entries) {
    if (!record) {
      builder.quarantineRecord(recordNumber, line, 'invalid_json');
      continue;
    }
    // Identifiers are kept as written: the masking rules would turn a UUID into *** and every conversation into one file.
    if (typeof record.sessionId === 'string' && !sourceSessionId) sourceSessionId = record.sessionId;
    if (typeof record.cwd === 'string' && !cwd) cwd = builder.redact(record.cwd);

    switch (record.type) {
      case 'summary':
        if (typeof record.summary === 'string' && record.summary.trim()) title = builder.redact(record.summary).trim();
        builder.mapped++;
        break;
      case 'user':
      case 'assistant': {
        if (!isRecord(record.message)) {
          builder.quarantineRecord(recordNumber, line, 'missing_fields');
          break;
        }
        builder.mapped++;
        // Sidechain and meta entries are command or subagent bookkeeping, not this conversation, and a fork or rewind
        // leaves abandoned branches in the file: only the active parent chain is conversation.
        if (record.isMeta === true || record.isSidechain === true) break;
        if (activeUuids && (typeof record.uuid !== 'string' || !activeUuids.has(record.uuid))) break;
        // A compaction summary restates the history before its boundary. When that history is in the file, it is a repeat.
        if (record.isCompactSummary === true && builder.messages.length > 0) break;
        const visible = extractTranscriptTexts(record, { visibleTextOnly: true }).join('\n\n');
        if (visible.trim()) builder.pushMessage(record.type, visible);
        break;
      }
      case 'system':
      case 'file-history-snapshot':
      case 'file-history-delta':
      case 'queue-operation':
      case 'attachment':
      case 'progress':
      case 'permission-mode':
      case 'mode':
      case 'ai-title':
      case 'custom-title':
      case 'agent-name':
      case 'agent-setting':
      case 'last-prompt':
      case 'pr-link':
      case 'session-owner':
      case 'atis-latch':
      case 'bridge-session':
      case 'relocated':
      case 'worktree-state':
      case 'cost-state':
      case 'tools-used':
      case 'derived-from':
      case 'api-request':
      case 'api-request-blob':
      case 'api-request-route':
      case 'api-request-shape':
      case 'data-flow-records':
      case 'data-flow-incomplete':
        // Provider hooks, request metadata and bookkeeping are not conversation content.
        builder.mapped++;
        break;
      default:
        builder.quarantineRecord(recordNumber, line, 'unknown_record');
    }
  }

  return {
    conversation: {
      provider: 'claude',
      format: 'claude-code-jsonl',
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

/** The conversations of a claude.ts export: an array, or one conversation object. */
export function claudeExportConversations(text: string): Record<string, unknown>[] {
  const parsed: unknown = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter(isRecord);
}

function exportMessageText(message: Record<string, unknown>): string {
  if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const block of message.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return typeof message.text === 'string' ? message.text : '';
}

/** A text of an error message: control characters become spaces and it is cut to a fixed length. */
function listedText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, LISTED_TEXT_MAX_CHARS);
}

/**
 * The conversations of an export as lines for an error message: the first 20, then a count of the rest. Escape sequences
 * are removed before the name is masked: a sequence glued to a secret (`\x1b[31msk-...`) would hide its start from the
 * masking rules. The id is not masked: the masking would turn a UUID into `***`, and the id is what `--conversation` takes.
 */
function conversationList(conversations: Record<string, unknown>[]): string {
  const shown = conversations.slice(0, LISTED_CONVERSATIONS_MAX).map((conversation) => {
    const count = Array.isArray(conversation.chat_messages) ? conversation.chat_messages.length : 0;
    const name = typeof conversation.name === 'string' ? redactImportedText(stripAnsi(conversation.name)).value : 'untitled';
    const id = listedText(String(conversation.uuid ?? '(no id)'));
    return `  ${id} (${listedText(name)}, ${count} messages)`;
  });
  const more = conversations.length - shown.length;
  if (more > 0) shown.push(`  … and ${more} more; see conversations.json`);
  return shown.join('\n');
}

/**
 * Parse one conversation of a claude.ts export. A file with several conversations needs `conversationId`; without it
 * the error lists them so the caller can choose.
 */
export function parseClaudeExport(text: string, conversationId: string | undefined): ParsedImport {
  let conversations: Record<string, unknown>[];
  try {
    conversations = claudeExportConversations(text);
  } catch {
    throw new SessionImportError('unsupported_format', 'The claude.ts export is not valid JSON.');
  }
  if (conversationId === undefined && conversations.length > 1) {
    throw new SessionImportError(
      'conversation_required',
      `This export holds ${conversations.length} conversations. Choose one with --conversation <id>:\n${conversationList(conversations)}`,
    );
  }
  const selected =
    conversationId === undefined ? conversations[0] : conversations.find((conversation) => conversation.uuid === conversationId);
  if (!selected) {
    throw new SessionImportError('invalid_request', `No conversation with id ${listedText(conversationId ?? '')} in this export. Available:\n${conversationList(conversations)}`);
  }

  const builder = new ConversationBuilder();
  let sourceSessionId: string | undefined;
  let title: string | undefined;
  if (typeof selected.uuid === 'string') sourceSessionId = selected.uuid;
  if (typeof selected.name === 'string' && selected.name.trim()) title = builder.redact(selected.name).trim();
  const chatMessages = Array.isArray(selected.chat_messages) ? selected.chat_messages : [];
  for (let index = 0; index < chatMessages.length; index++) {
    const message = chatMessages[index];
    const recordNumber = index + 1;
    if (!isRecord(message)) {
      builder.quarantineRecord(recordNumber, JSON.stringify(message ?? null), 'missing_fields');
      continue;
    }
    if (message.sender !== 'human' && message.sender !== 'assistant') {
      builder.quarantineRecord(recordNumber, JSON.stringify(message), 'unknown_record');
      continue;
    }
    builder.mapped++;
    builder.pushMessage(message.sender === 'human' ? 'user' : 'assistant', exportMessageText(message));
  }

  return {
    conversation: {
      provider: 'claude',
      format: 'claude-export-json',
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(title ? { title } : {}),
      messages: builder.finish(),
    },
    quarantine: builder.quarantine,
    quarantined: builder.quarantined,
    mapped: builder.mapped,
    redactions: builder.redactions,
  };
}
