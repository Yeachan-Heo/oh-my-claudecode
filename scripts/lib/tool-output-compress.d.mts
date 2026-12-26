export const COMPRESS_MIN_INPUT_BYTES: number;
export const COMPRESS_MAX_INPUT_BYTES: number;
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
export function compressSessionDir(stateRoot: string, session: string): string;

export function compressedMarker(input: {
  originalBytes: number;
  compressedBytes: number;
  kind: string;
  path: string;
  sha12?: string | null;
}): string;

export const OUTPUT_INDEX_NAME: 'output';
export const OUTPUT_RETENTION_DAYS: number;

/** Indexes the original text in the output index; returns its sha12, or null when the index is unavailable. */
export function indexOriginal(
  stateRoot: string,
  input: { session: string; agent: string | null; toolName: string; text: string },
): string | null;

export function isCompressedOutput(text: string): boolean;
