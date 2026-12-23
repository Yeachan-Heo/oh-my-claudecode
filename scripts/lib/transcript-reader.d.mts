export type TranscriptKind = 'user' | 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image' | 'compaction' | 'meta' | 'notification';

export interface TranscriptEntry {
  ts: string | null;
  role: string | null;
  model: string | null;
  kind: TranscriptKind;
  tool: string | null;
  toolUseId: string | null;
  target: string | null;
  command: string | null;
  input: Record<string, unknown> | null;
  /** The input field `target` comes from; null unless the entry is a tool_use with a target. */
  targetKey: string | null;
  text: string | null;
  chars: number;
  /** The is_error flag of a tool_result entry (a failed tool call); null on other kinds. */
  isError: boolean | null;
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

export function readTranscript(file: string, options?: { agent?: string | null }): Promise<TranscriptRead>;
export function readBashCalls(file: string, options?: { agent?: string | null }): Promise<BashCall[]>;
export function transcriptStats(file: string): Promise<TranscriptStats>;
