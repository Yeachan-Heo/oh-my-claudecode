export type TranscriptKind = 'user' | 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image' | 'compaction' | 'meta' | 'notification';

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

export function readTranscript(
  file: string,
  options?: { agent?: string | null; dedupeUserPrompts?: boolean; withInput?: boolean },
): Promise<TranscriptRead>;
export function transcriptStats(file: string): Promise<TranscriptStats>;
