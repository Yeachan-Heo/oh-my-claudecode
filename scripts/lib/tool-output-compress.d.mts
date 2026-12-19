export interface CompressLimits {
  budgetMs?: number;
  minSavedBytes?: number;
}

export interface CompressedToolOutput {
  text: string;
  savedBytes: number;
  kind: 'log' | 'search' | 'diff';
  sha: string;
}

export function compressToolOutput(input: {
  toolName: string;
  text: string;
  toolInput?: unknown;
  limits?: CompressLimits;
}): CompressedToolOutput | null;

export function storeOriginal(stateRoot: string, session: string, text: string): { path: string; sha12: string };

export function compressedMarker(input: { originalBytes: number; compressedBytes: number; kind: string; path: string }): string;

export function isCompressedOutput(text: string): boolean;
