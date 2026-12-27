/** Provider selection on the command line. `claude-ai` is the claude.ts data export only. */
export type ImportProviderOption = 'codex' | 'claude' | 'claude-ai';

export type ImportProvider = 'codex' | 'claude';

export type ImportFormat = 'codex-rollout-jsonl' | 'claude-code-jsonl' | 'claude-export-json';

/** One conversational turn. Tool evidence is bounded and already redacted. */
export interface ImportedMessage {
  role: 'user' | 'assistant';
  text: string;
  toolEvidence?: string[];
}

export interface ImportedConversation {
  provider: ImportProvider;
  format: ImportFormat;
  sourceSessionId?: string;
  title?: string;
  cwd?: string;
  messages: ImportedMessage[];
}

/** A source record that could not be mapped. `line` is the redacted text of the record. */
export interface QuarantineRecord {
  record: number;
  reason: 'invalid_json' | 'unknown_record' | 'missing_fields';
  byteLength: number;
  sha256: string;
  line: string;
}

export interface ParsedImport {
  conversation: ImportedConversation;
  /** Quarantined records kept in `quarantine` (capped at MAX_QUARANTINE_RECORDS). */
  quarantine: QuarantineRecord[];
  /** Every quarantined record, including those past the cap. */
  quarantined: number;
  mapped: number;
  redactions: number;
}

export type SessionImportErrorCode =
  | 'invalid_request'
  | 'source_not_found'
  | 'content_too_large'
  | 'unsupported_format'
  | 'format_mismatch'
  | 'conversation_required'
  | 'no_messages'
  | 'pointer_too_long'
  | 'unreadable_source'
  | 'write_failed';

export class SessionImportError extends Error {
  readonly code: SessionImportErrorCode;

  constructor(code: SessionImportErrorCode, message: string) {
    super(message);
    this.name = 'SessionImportError';
    this.code = code;
  }
}

/** Limits from the gajae-code session import (MIT), kept as the bounds of the imported document. */
export const SOURCE_MAX_BYTES = 64 * 1024 * 1024;
export const MAX_MESSAGES = 5000;
export const MAX_MESSAGE_CHARS = 16000;
export const MAX_DOCUMENT_HEAD_CHARS = 20000;
export const MAX_DOCUMENT_TAIL_CHARS = 100000;
export const MAX_QUARANTINE_RECORDS = 512;
