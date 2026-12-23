export type TranscriptKind = 'user' | 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image' | 'compaction' | 'meta' | 'notification';

export interface TranscriptEntry {
  ts: string | null;
  role: string | null;
  model: string | null;
  kind: TranscriptKind;
  tool: string | null;
  toolUseId: string | null;
  target: string | null;
  targetKey: string | null;
  // Set on tool_result entries only.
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
