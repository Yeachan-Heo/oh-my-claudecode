export const COMPRESS_MIN_INPUT_BYTES: number;
export const COMPRESS_MIN_SAVED_BYTES: number;
export const COMPRESS_MIN_SAVED_RATIO: number;
export const COMPRESS_BUDGET_MS: number;

export interface CutToolOutput {
  text: string;
  savedBytes: number;
  kind: 'log' | 'search' | 'diff' | 'json';
}

export function utf8Bytes(text: string): number;

export function cutToolOutput(input: {
  toolName: string;
  text: string;
  minSavedBytes?: number;
  budgetMs?: number;
  storeText?: ((text: string) => string) | null;
}): CutToolOutput | null;

export function compressedMarker(input: {
  originalBytes: number;
  compressedBytes: number;
  kind: string;
  path: string;
  sha12?: string | null;
}): string;

export function isCompressedOutput(text: string): boolean;
