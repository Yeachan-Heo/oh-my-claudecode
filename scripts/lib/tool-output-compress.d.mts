export const COMPRESS_MIN_INPUT_BYTES: number;
export const COMPRESS_MIN_SAVED_BYTES: number;
export const COMPRESS_MIN_SAVED_RATIO: number;

export interface CompressLimits {
  budgetMs?: number;
  minSavedBytes?: number;
}

export interface CompressedToolOutput {
  text: string;
  savedBytes: number;
  kind: 'log' | 'search' | 'diff' | 'json';
  sha: string;
}

export function compressToolOutput(input: {
  toolName: string;
  text: string;
  toolInput?: unknown;
  limits?: CompressLimits;
  store?: { stateRoot: string; session: string; dryRun?: boolean } | null;
}): CompressedToolOutput | null;

export function originalPath(stateRoot: string, session: string, text: string): string;

export function storeOriginal(stateRoot: string, session: string, text: string): { path: string; sha12: string };

export function compressedMarker(input: { originalBytes: number; compressedBytes: number; kind: string; path: string }): string;

export function isCompressedOutput(text: string): boolean;
