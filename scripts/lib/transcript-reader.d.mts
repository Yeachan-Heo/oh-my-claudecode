export type TranscriptKind = 'user' | 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image' | 'compaction' | 'meta';

export interface TranscriptEntry {
  ts: string | null;
  role: string | null;
  model: string | null;
  kind: TranscriptKind;
  tool: string | null;
  toolUseId: string | null;
  target: string | null;
  input: string | null;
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

export interface TranscriptRead {
  entries: TranscriptEntry[];
  skipped: number;
  duplicates: number;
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
  options?: { agent?: string | null; dedupeUserPrompts?: boolean },
): Promise<TranscriptRead>;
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
