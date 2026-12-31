export type TranscriptKind = 'user' | 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image' | 'compaction' | 'meta' | 'notification' | 'hook';

export interface TranscriptEntry {
  ts: string | null;
  role: string | null;
  model: string | null;
  kind: TranscriptKind;
  tool: string | null;
  toolUseId: string | null;
  target: string | null;
  input: Record<string, unknown> | null;
  /** The serialized input of a tool call, kept only when the read asks for it (`withInput`), otherwise null. */
  inputJson: string | null;
  command: string | null;
  /** The input field `target` comes from; null unless the entry is a tool_use with a target. */
  targetKey: string | null;
  /** Set on tool_result entries: the is_error flag of the block. */
  isError?: boolean;
  text: string | null;
  chars: number;
  usage: Record<string, unknown> | null;
  messageId: string | null;
  isSidechain: boolean;
  agent: string | null;
  line: number;
  origin: Record<string, unknown> | null;
  entrypoint: string | null;
  isMeta: boolean;
  sessionId: string | null;
  cwd: string | null;
}

/** The usage of one record (`message.usage`), kept whatever its content blocks are. */
export interface UsageRow {
  usage: Record<string, unknown>;
  ts: string | null;
  model: string | null;
  messageId: string | null;
  sessionId: string | null;
  cwd: string | null;
  agent: string | null;
  line: number;
}

export interface TranscriptRead {
  entries: TranscriptEntry[];
  skipped: number;
  records: number;
  /** User entries left out by `dedupeUserPrompts`. */
  duplicates: number;
  lastAssistantText: string | null;
  filesTouched: string[];
}

export interface TranscriptStats {
  lines: number;
  skipped: number;
  usageRows: number;
  repeatedMessageIds: number;
  sidechainRows: number;
  compactBoundaries: number;
  usageKeys: string[];
}

export interface BashCall {
  command: string;
  resultBytes: number;
  isError: boolean;
  agent: string | null;
  ts: string | null;
}

export interface TranscriptListing {
  file: string;
  source: 'claude' | 'codex';
  mtimeMs: number;
}

export interface OwnerStats {
  file: string;
  skipped: number;
  users: number;
  origin: Record<string, number>;
  entrypoints: Record<string, number>;
  isMeta: number;
  isSidechain: number;
}

export function readTranscript(
  file: string,
  options?: { agent?: string | null; dedupeUserPrompts?: boolean; withInput?: boolean; withHooks?: boolean },
): Promise<TranscriptRead>;
export function forEachTranscriptEntry(
  file: string,
  visit: (entry: TranscriptEntry) => void,
  options?: { agent?: string | null; withInput?: boolean; withHooks?: boolean },
): Promise<{ skipped: number; records: number }>;
/** The entries of one parsed record (one JSONL line); `line` is set only by forEachTranscriptEntry. */
export function entriesOf(
  record: Record<string, unknown>,
  agent?: string | null,
  withInput?: boolean,
  withHooks?: boolean,
): Array<Omit<TranscriptEntry, 'line'>>;

export function forEachTranscriptUsage(
  file: string,
  visit: (row: UsageRow) => void,
  options?: { agent?: string | null },
): Promise<{ skipped: number; records: number }>;
export function isHookAttachment(record: Record<string, unknown>): boolean;
/** The entries of the last `maxBytes` of a transcript; the line the cut falls in is dropped. Throws when the file cannot be read. */
export function readTranscriptTail(
  file: string,
  options?: { maxBytes?: number },
): Promise<{ entries: TranscriptEntry[]; skipped: number; records: number; truncated: boolean }>;
export function readBashCalls(file: string, options?: { agent?: string | null }): Promise<BashCall[]>;
export function transcriptStats(file: string): Promise<TranscriptStats>;
export function listTranscripts(options?: {
  days?: number;
  since?: string | number | Date;
  until?: string | number | Date;
  claudeDir?: string | null;
  codexDir?: string | null;
  includeSubagents?: boolean;
  now?: number;
}): Promise<TranscriptListing[]>;
export function ownerStats(file: string): Promise<OwnerStats>;
