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
  /** The input field `target` comes from; null unless the entry is a tool_use with a target. */
  targetKey: string | null;
  /** The input object of a tool_use entry; null on other kinds. */
  input: Record<string, unknown> | null;
  /** The is_error flag: set on tool_result entries, null on the others. */
  isError: boolean | null;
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
  /** The last assistant text of the main session, or null when there is none. */
  lastAssistantText: string | null;
  /** The unique paths of the Write and Edit calls, in order of first use. */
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

export function readTranscript(file: string, options?: { agent?: string | null }): Promise<TranscriptRead>;
export function transcriptStats(file: string): Promise<TranscriptStats>;
