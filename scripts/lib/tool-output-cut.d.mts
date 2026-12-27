export const COMPRESS_MIN_INPUT_BYTES: number;
export const COMPRESS_MAX_INPUT_BYTES: number;
export const COMPRESS_MIN_SAVED_BYTES: number;
export const COMPRESS_MIN_SAVED_RATIO: number;
export const COMPRESS_BUDGET_MS: number;

export interface CutToolOutput {
  text: string;
  savedBytes: number;
  kind: 'log' | 'search' | 'diff' | 'json';
}

export function cutToolOutput(input: {
  toolName: string;
  text: string;
  minSavedBytes?: number;
  budgetMs?: number;
  original?: { pathOf: (text: string) => string; write: (text: string) => void } | null;
  json: {
    compressJson: typeof import('./tool-output-compress-json.mjs').compressJson;
    parseJsonDocument: typeof import('./tool-output-compress-json.mjs').parseJsonDocument;
  };
}): CutToolOutput | null;

export function compressedMarker(input: {
  originalBytes: number;
  compressedBytes: number;
  kind: string;
  path: string;
  sha12?: string | null;
  removedLines?: number | null;
}): string;

export function isErrorOrSummary(line: string): boolean;

export function isCompressedOutput(text: string): boolean;
